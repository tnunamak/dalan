// W2b-51 and W2b-47: a queued wake holds a reference, digest and size; the bytes are read and checked at turn start, and a stale,
// cancelled, missing, oversize or changed input is held with its own typed reason before the runner is invoked.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createDestinations,parseDelivery} from '../src/destinations/index.mjs';
import {REPORT_TEXT_MAX_BYTES,createW2Effects,migrateW2Effects} from '../src/w2-effects.mjs';
import {migrateW2Installation} from '../src/w2-installation.mjs';
import {migrateW2OwnerPolicy} from '../src/w2-owner-policy.mjs';

const route='resume:fixture:session-100', started={attempt_id:'attempt-100'};
const item={id:'notification-100',request_id:'request-100',kind:'t3'};
const home='/fixture/bridge-home', offeredAt=1000;
const command=['/fixture/never-start','{session_id}','{prompt}','{effect_id}'];
const parent=JSON.stringify({harness:'fixture',session_id:'session-100',bridge_home:home,offered_at:offeredAt});

function fixture({afterReserve=()=>{},readWakeBytes,runnerClaims=false,runResume}={}) {
  const db=new DatabaseSync(':memory:');
  migrateW2Effects(db); migrateW2OwnerPolicy(db); migrateW2Installation(db);
  db.exec('CREATE TABLE continuing_subagent_jobs(subagent_id TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE)'); // the resume prompt reads it
  const w2Effects=createW2Effects({db,clock:()=>offeredAt,rootOf:id=>id,readyOf:()=>offeredAt,gates:{check:()=>null}});
  w2Effects.bind({owner:'owner',kind:'continue',route:'harness:claude',enabled:true,maxUnitCost:1});
  const transaction=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  const reserve=w2Effects.reserve;
  // The queue to start gap: whatever happens to the job after the wake reserved its digest and before the turn starts.
  w2Effects.reserve=(...args)=>{ const out=reserve(...args); afterReserve(row); return out; };
  const row={request_id:item.request_id,status:'finished',delivery_mode:route,thread_id:null,created_at:new Date(offeredAt+1).toISOString(),
    environment_id:null,target_worker:'fixture-worker',parent_generation:parent,report:{outcome:'completed',summary:'Test result.'}};
  const calls=[], entries=new Set();
  const store={get:()=>row,paused:()=>false,deliveryAttemptIsCurrent:()=>true,holdDelivery(){},quietDelivery(){},heldDeliveries:()=>[],retireHeld(){},
    releaseHeld:()=>false,db,w2Effects,transaction};
  const ackLedger={key:(id,prompt,binding)=>JSON.stringify([id,prompt,binding]),has:key=>entries.has(key),record:key=>entries.add(key)};
  const dest=()=>createDestinations({store,ackLedger,resumeBridgeHome:home,resumeCommands:{fixture:command},now:()=>offeredAt,
    inspectResumeSession:async()=>({state:'active',harness:'fixture',sessionId:'session-100',bridgeHome:home,createdAt:900,sessionClass:'terminal',nativeFollower:false}),
    runnerClaims,runResume:runResume?args=>runResume(args,calls):async args=>{ calls.push(args); return {state:'delivered'}; },...(readWakeBytes?{readWakeBytes}:{})}).for(parseDelivery(route));
  const effect=()=>db.prepare('SELECT state,reason FROM w2_effects').get();
  return {row,calls,dest,effect};
}

for(const [name,mutate,reason] of [
  ['cancelled between queue and start',row=>{ row.status='cancelled'; },'inbox_only:withdrawn'],
  ['result bytes changed after the digest was reserved',row=>{ row.report.summary='Tost result.'; },'inbox_only:reference_changed'],
  ['result missing at start',row=>{ delete row.report; },'inbox_only:reference_unavailable'],
]) test(`W2b-51/47: ${name}: held with its own reason, zero bytes reach the runner, the result stays readable`,async()=>{
  let mutated=false;
  const f=fixture({afterReserve:row=>{ if(!mutated) { mutated=true; mutate(row); } }});
  const out=await (await f.dest()).send(item,{started});
  assert.deepEqual([out.state,out.reason],['suppressed',reason]);
  assert.equal(f.calls.length,0,'the runner is never invoked');
  assert.deepEqual([f.effect().state,f.effect().reason],['held',reason]);
  assert.equal(f.row.request_id,'request-100','the job row is untouched, so the inbox still has the result');
});

test('W2b-47: oversize bytes at start are held as report_too_large before the runner is invoked',async()=>{
  const f=fixture({readWakeBytes:()=>Buffer.alloc(REPORT_TEXT_MAX_BYTES+1)});
  const out=await (await f.dest()).send(item,{started});
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:report_too_large']);
  assert.equal(f.calls.length,0);
  assert.equal(f.effect().state,'held');
});

test('W2b-51: the fresh exact case delivers the bytes once; a replay delivers nothing more',async()=>{
  const f=fixture(), dest=await f.dest();
  assert.equal((await dest.send(item,{started})).state,'delivered');
  assert.equal(f.calls.length,1);
  assert.match(f.calls[0].prompt,/request-100/);
  assert.equal((await dest.send(item,{started})).state,'delivered');
  assert.equal((await (await f.dest()).send(item,{started})).state,'delivered');
  assert.equal(f.calls.length,1,'a replay never delivers twice');
  assert.equal(f.effect().state,'host_accepted');
});

test('W2b-51: a runner that claims for itself is refused at the claim when the job was cancelled, and never reaches a host turn',async()=>{
  let mutated=false, claimed=null;
  const f=fixture({runnerClaims:true,afterReserve:row=>{ if(!mutated) { mutated=true; row.status='cancelled'; } },
    runResume:async(args,calls)=>{ calls.push(args); claimed=args.claim(); return {state:'held',reason:claimed.reason}; }});
  const out=await (await f.dest()).send(item,{started});
  assert.deepEqual([claimed.state,claimed.reason],['refused','inbox_only:withdrawn']);
  assert.equal(out.state,'suppressed');
  assert.equal(f.effect().state,'held');
});

test('W2b-47: the start read gives each refusal its own typed reason: invalid, missing, withdrawn, oversize',()=>{
  const db=new DatabaseSync(':memory:'); migrateW2Effects(db);
  const effects=createW2Effects({db,clock:()=>offeredAt,rootOf:id=>id,readyOf:()=>offeredAt,gates:{check:()=>null}});
  effects.bind({owner:'o',kind:'continue',route:'resume:fixture:s',enabled:true,maxUnitCost:1});
  db.exec('BEGIN IMMEDIATE');
  const r=effects.reserve({owner:'o',requestId:'j',eventId:'e',kind:'continue',route:'resume:fixture:s',caller:'receiver',bodyDigest:'a'.repeat(64),cost:1});
  db.exec('COMMIT');
  const bytes=Buffer.from('abc'), good={effectKey:r.effectKey,reference:'r',size:3,sha256:createHash('sha256').update(bytes).digest('hex'),
    authorize:()=>({qualified:true}),loadBytes:()=>bytes};
  assert.equal(effects.startRead(good).state,'ready');
  assert.equal(effects.startRead({...good,sha256:'xyz'}).reason,'reference_invalid');
  assert.equal(effects.startRead({...good,loadBytes:()=>{ throw new Error('x'); }}).reason,'reference_unavailable');
  assert.equal(effects.startRead({...good,authorize:()=>({qualified:false,reason:'withdrawn'})}).reason,'withdrawn');
  assert.equal(effects.startRead({...good,authorize:()=>({qualified:false})}).reason,'authority_changed');
  assert.equal(effects.startRead({...good,size:REPORT_TEXT_MAX_BYTES+1}).reason,'inbox_only:report_too_large');
});
