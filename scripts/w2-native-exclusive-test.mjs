// W2b-30, W2b-33, W2b-39: wake once behind an active turn, never take over a native follower's session,
// and refuse a takeover that proves only liveness.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createDestinations,parseDelivery} from '../src/destinations/index.mjs';
import {createW2Effects,migrateW2Effects} from '../src/w2-effects.mjs';
import {migrateW2Installation} from '../src/w2-installation.mjs';
import {migrateW2OwnerPolicy} from '../src/w2-owner-policy.mjs';

const route='resume:fixture:session-100', started={attempt_id:'attempt-100'};
const item={id:'notification-100',request_id:'request-100',kind:'t3'};
const home='/fixture/bridge-home', offeredAt=1000;
const command=['/fixture/never-start','{session_id}','{prompt}','{effect_id}'];
const parent=JSON.stringify({harness:'fixture',session_id:'session-100',bridge_home:home,offered_at:offeredAt});

function fixture() {
  const db=new DatabaseSync(':memory:');
  migrateW2Effects(db); migrateW2OwnerPolicy(db); migrateW2Installation(db);
  db.exec('CREATE TABLE continuing_subagent_jobs(subagent_id TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE)'); // the resume prompt reads it
  const w2Effects=createW2Effects({db,clock:()=>offeredAt,rootOf:id=>id,readyOf:()=>offeredAt,gates:{check:()=>null}});
  w2Effects.bind({owner:'owner',kind:'continue',route:'harness:claude',enabled:true,maxUnitCost:1});
  const transaction=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  const row={request_id:item.request_id,status:'finished',delivery_mode:route,thread_id:null,created_at:new Date(offeredAt+1).toISOString(),
    environment_id:null,target_worker:'fixture-worker',parent_generation:parent,report:{outcome:'completed',summary:'Test result.'}};
  const held=new Map(), retired=[], calls=[], entries=new Set(), session={state:'active',sessionClass:'terminal',nativeFollower:false};
  const store={get:()=>row,paused:()=>false,deliveryAttemptIsCurrent:()=>true,
    holdDelivery:(id,reason)=>held.set(id,{...item,held_kind:item.kind,created_at:'1',reason}),quietDelivery(){},
    heldDeliveries:()=>[...held.values()],retireHeld:(id,reason)=>{ retired.push([id,reason]); held.delete(id); },
    releaseHeld:id=>held.delete(id),db,w2Effects,transaction};
  const ackLedger={key:(id,prompt,binding)=>JSON.stringify([id,prompt,binding]),has:key=>entries.has(key),record:key=>entries.add(key)};
  const dest=()=>createDestinations({store,ackLedger,resumeBridgeHome:home,resumeCommands:{fixture:command},now:()=>offeredAt,
    inspectResumeSession:async()=>({harness:'fixture',sessionId:'session-100',bridgeHome:home,createdAt:900,...session}),
    runResume:async args=>{ calls.push(args); return {state:'delivered'}; }}).for(parseDelivery(route));
  return {row,held,retired,calls,session,dest,db,w2Effects,transaction,effects:()=>db.prepare('SELECT state,reason FROM w2_effects').all()};
}

test('W2b-30: behind an active turn the same result event is one pending wake and one dispatch after the turn ends',async()=>{
  const f=fixture(); f.session.state='running';
  const dest=await f.dest();
  assert.equal((await dest.send(item,{started})).state,'pending');
  assert.equal((await dest.send(item,{started})).state,'pending');
  assert.equal(f.held.size,1,'one pending continuation for the one occurrence');
  assert.equal(f.calls.length,0,'nothing dispatched into a running turn');
  assert.equal(f.effects().length,0,'no permit is spent while the turn runs');
  assert.deepEqual(await dest.releaseHeld(),[],'still running: not released');
  f.session.state='active';
  assert.deepEqual(await dest.releaseHeld(),[item.id]);
  assert.equal((await dest.send(item,{started})).state,'delivered');
  assert.equal((await dest.send(item,{started})).state,'delivered');
  assert.equal(f.calls.length,1,'exactly one dispatch');
  assert.equal(f.effects().length,1);
});

test('W2b-30: a muted, cancelled or deleted session is suppressed or retired, never nudged',async()=>{
  for(const [name,apply] of [['cancelled',f=>{ f.row.status='cancelled'; }],['deleted',f=>{ f.session.state='deleted'; }],['muted',f=>{ f.row.t3_muted=true; }]]) {
    const f=fixture(); apply(f);
    const dest=await f.dest();
    const out=await dest.send(item,{started});
    assert.notEqual(out.state,'delivered',name);
    await dest.releaseHeld();
    assert.equal(f.calls.length,0,name);
  }
});

test('W2b-33: a session followed by an opaque native child is exclusive: no dispatch, typed inbox-only reason, held while it lasts',async()=>{
  const f=fixture(); f.session.state='running'; f.session.nativeFollower=true;
  const dest=await f.dest();
  const out=await dest.send(item,{started});
  assert.equal(out.state,'pending');
  assert.equal(f.held.get(item.id).reason,'inbox_only:native_follower_exclusive');
  assert.deepEqual(await dest.releaseHeld(),[],'a held exclusive wake is not released while the follower holds the session');
  assert.equal(f.calls.length,0);
  assert.equal(f.effects().length,0);
  f.session.nativeFollower=false; f.session.state='active';
  assert.deepEqual(await dest.releaseHeld(),[item.id],'the marker gone, the wake is an ordinary one again');
});

test('W2b-33: the follower process exiting is no_guaranteed_resume, retired to the inbox, never a resume',async()=>{
  const f=fixture(); f.session.state='active'; f.session.nativeFollower=true;
  const dest=await f.dest();
  assert.equal((await dest.send(item,{started})).state,'pending');
  assert.equal(f.held.get(item.id).reason,'inbox_only:no_guaranteed_resume');
  await dest.releaseHeld();
  assert.deepEqual(f.retired,[[item.id,'inbox_only:no_guaranteed_resume']]);
  assert.equal(f.calls.length,0);
});

test('W2b-33: a missing T3 target stays held, with or without a follower',async()=>{
  const f=fixture(); f.session.state='unknown'; f.session.nativeFollower=true;
  const dest=await f.dest();
  assert.equal((await dest.send(item,{started})).state,'pending');
  assert.match(f.held.get(item.id).reason,/unknown/);
  await dest.releaseHeld();
  assert.deepEqual(f.retired,[]);
  assert.equal(f.calls.length,0);
});

function ledger() {
  const f=fixture(), {w2Effects:effects,transaction:tx}=f;
  const reserve=(over={})=>tx(()=>effects.reserve({owner:'owner',requestId:'j',eventId:'e',kind:'continue',route:'harness:claude',caller:'receiver',
    bodyDigest:createHash('sha256').update('b').digest('hex'),cost:1,fenced:true,...over}));
  return {effects,tx,reserve};
}

test('W2b-39: a claimant that only proves liveness cannot take a continuation over; only the fence holder can mark it sending',()=>{
  const {effects,reserve}=ledger();
  const first=reserve();
  assert.equal(first.state,'reserved'); assert.match(first.fence,/^[0-9a-f]{32}$/);
  const takeover=reserve();
  assert.equal(takeover.replayed,true); assert.equal(takeover.fence,undefined,'a replay never reveals the fence');
  assert.equal(effects.markSending(takeover.effectKey),false,'a heartbeat-only claimant has no fence');
  assert.equal(effects.sendRefusal(takeover.effectKey),'fence_required');
  assert.equal(effects.markSending(takeover.effectKey,{fence:'0'.repeat(32)}),false);
  assert.equal(effects.sendRefusal(takeover.effectKey,undefined,{fence:'0'.repeat(32)}),'fence_mismatch');
  assert.equal(effects.get(first.effectKey).state,'reserved','the refused takeover left the permit and the result as they were');
  assert.equal(effects.markSending(first.effectKey,{fence:first.fence}),true);
  assert.equal(effects.markSending(first.effectKey,{fence:first.fence}),false,'a fence starts one send only');
});

test('W2b-39: a fenced epoch (the binding changed) cannot markSending even with the right fence',()=>{
  const {effects,reserve}=ledger();
  const first=reserve();
  effects.bind({owner:'owner',kind:'continue',route:'harness:claude',enabled:false,maxUnitCost:1});
  assert.equal(effects.sendRefusal(first.effectKey,undefined,{fence:first.fence}),'epoch_fenced');
  assert.equal(effects.markSending(first.effectKey,{fence:first.fence}),false);
  assert.equal(effects.get(first.effectKey).state,'reserved');
});

test('W2b-39: the wake path refuses to start for a claimant without the fence and keeps the result in the inbox',async()=>{
  const f=fixture();
  const dest=await f.dest();
  const real=f.w2Effects.reserve;
  f.w2Effects.reserve=(...args)=>{ const {fence,...replayLike}=real(...args); return replayLike; }; // a claimant that never got the fence
  const out=await dest.send(item,{started});
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:fence_required']);
  assert.equal(f.calls.length,0);
  assert.equal(f.row.status,'finished');
});
