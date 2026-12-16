// W2b-31 (v3:393): "Exited but durable same session: Resume only if the owner enabled it, an installed/verifiable supervisor can
// start that exact session, the saved generation is confirmed, permit/cost still valid." Every refusal is typed and happens before
// the runner is invoked. The destination reserves the permit on the Store's one effect ledger (src/w2-effects.mjs); these tests
// pin each clause through the resume destination itself, not the ledger alone.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createDestinations, parseDelivery } from '../src/destinations/index.mjs';
import { createW2Effects, migrateW2Effects } from '../src/w2-effects.mjs';
import { migrateW2Installation } from '../src/w2-installation.mjs';
import { migrateW2OwnerPolicy } from '../src/w2-owner-policy.mjs';

const time={now:1000};
const route='resume:fixture:session-100', home='/fixture/bridge-home', offeredAt=1000;
const started={attempt_id:'attempt-100'};
const item={id:'notification-100',request_id:'request-100',kind:'t3'};
const command=['/fixture/never-start','{session_id}','{prompt}','{effect_id}'];
const parent=(over={})=>JSON.stringify({harness:'fixture',session_id:'session-100',bridge_home:home,offered_at:offeredAt,...over});

function fixture({masterEnabled=true,sessionMax=null,ready=()=>offeredAt,clock=()=>time.now,parentGeneration=parent(),target,resumeBridgeHome=home}={}) {
  time.now=offeredAt;
  const db=new DatabaseSync(':memory:');
  migrateW2Effects(db); migrateW2OwnerPolicy(db); migrateW2Installation(db);
  db.exec('CREATE TABLE continuing_subagent_jobs(subagent_id TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE)'); // the resume prompt reads it
  const effects=createW2Effects({db,clock,rootOf:id=>id,readyOf:ready,gates:{check:()=>null}});
  effects.bind({owner:'owner',kind:'continue',route:'harness:claude',enabled:masterEnabled,maxUnitCost:1});
  if(sessionMax!==null) effects.bind({owner:'owner',kind:'continue',route:`resume:fixture:session-100`,enabled:true,maxUnitCost:sessionMax});
  const transaction=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  const calls=[], held=new Map(), entries=new Set();
  const row={request_id:item.request_id,status:'finished',delivery_mode:route,thread_id:null,created_at:new Date(offeredAt+1).toISOString(),
    environment_id:null,target_worker:'fixture-worker',parent_generation:parentGeneration,report:{outcome:'completed',summary:'Test result.'}};
  const store={get:()=>row,paused:()=>false,deliveryAttemptIsCurrent:()=>true,db,w2Effects:effects,transaction,
    holdDelivery:(id,reason)=>held.set(id,reason),quietDelivery(){},heldDeliveries:()=>[],retireHeld(){},releaseHeld:()=>true};
  const ackLedger={key:(...a)=>JSON.stringify(a),has:k=>entries.has(k),record:k=>entries.add(k)};
  const active={state:'active',harness:'fixture',sessionId:'session-100',bridgeHome:home,createdAt:900,sessionClass:'terminal',nativeFollower:false};
  const deps={store,ackLedger,resumeBridgeHome,resumeCommands:{fixture:command},now:()=>offeredAt,
    inspectResumeSession:async()=>target?target(active):active,runResume:async args=>{calls.push(args);return {state:'delivered'};}};
  const dest=()=>createDestinations(deps).for(parseDelivery(route));
  return {dest,calls,held,db,row,effects};
}
const effectRows=f=>f.db.prepare('SELECT state,reason FROM w2_effects').all().map(r=>({...r}));

test('owner has not enabled wake: refused binding_disabled, nothing reserved, runner never invoked (v3:393 clause 1)',async()=>{
  const f=fixture({masterEnabled:false}), out=await (await f.dest()).send(item,{started});
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:binding_disabled']);
  assert.equal(f.calls.length,0); assert.deepEqual(effectRows(f),[]);
});

test('no confirmed saved generation: none, garbage, or another session is held before any start (clause 3)',async()=>{
  for(const parentGeneration of [null,'not json',parent({session_id:'session-999'}),parent({offered_at:'x'}),parent({bridge_home:'relative'})]) {
    const f=fixture({parentGeneration}), out=await (await f.dest()).send(item,{started});
    assert.equal(out.state,'pending',String(parentGeneration));
    assert.match(f.held.get(item.id),/resume generation unavailable|resume binding changed/,String(parentGeneration));
    assert.equal(f.calls.length,0); assert.deepEqual(effectRows(f),[]);
  }
});

test('the saved generation must equal the current one: another bridge home or a session recreated after the offer is held (clause 3)',async()=>{
  let f=fixture({resumeBridgeHome:'/fixture/other-home'});
  assert.equal((await (await f.dest()).send(item,{started})).state,'pending');
  assert.equal(f.held.get(item.id),'resume binding changed'); assert.equal(f.calls.length,0);
  f=fixture({target:a=>({...a,createdAt:offeredAt+1})});
  assert.equal((await (await f.dest()).send(item,{started})).state,'pending');
  assert.equal(f.held.get(item.id),'resume binding changed'); assert.equal(f.calls.length,0);
  f=fixture({target:a=>({...a,createdAt:undefined})});
  assert.equal((await (await f.dest()).canAdmitContinuation(f.row)).reason,'resume generation unavailable');
  f=fixture({target:a=>({...a,createdAt:offeredAt})}); // equal is the same generation
  assert.equal((await (await f.dest()).send(item,{started})).state,'delivered');
});

test('permit cost: a session binding whose unit cost is below the wake cost is held cost_unbounded; the runner never starts (clause 4)',async()=>{
  const f=fixture({sessionMax:0}), out=await (await f.dest()).send(item,{started});
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:cost_unbounded']);
  assert.equal(f.calls.length,0); assert.deepEqual(effectRows(f),[{state:'held',reason:'inbox_only:cost_unbounded'}]);
});

test('permit expiry: a result ready more than 15 minutes ago is held window_expired; the runner never starts (clause 4)',async()=>{
  const f=fixture(); time.now=offeredAt+15*60*1000+1; const out=await (await f.dest()).send(item,{started});
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:window_expired']);
  assert.equal(f.calls.length,0); assert.deepEqual(effectRows(f),[{state:'held',reason:'inbox_only:window_expired'}]);
});

test('permit not ready: a result with no durable readiness time is held not_ready (clause 4)',async()=>{
  const f=fixture({ready:()=>null}), out=await (await f.dest()).send(item,{started});
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:not_ready']); assert.equal(f.calls.length,0);
});

test('permit used up: a second send of the same occurrence never starts the runner again (clause 4)',async()=>{
  const f=fixture(), d=await f.dest();
  assert.equal((await d.send(item,{started})).state,'delivered'); assert.equal(f.calls.length,1);
  await d.send(item,{started}); assert.equal(f.calls.length,1,'one start for one occurrence');
  assert.equal(effectRows(f).length,1);
});

