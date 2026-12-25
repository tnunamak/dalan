import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createDestinations, parseDelivery } from '../src/destinations/index.mjs';
import { createW2Effects, migrateW2Effects, w2Gates, W2_LIMITS } from '../src/w2-effects.mjs';
import { migrateW2Installation } from '../src/w2-installation.mjs';
import { migrateW2OwnerPolicy } from '../src/w2-owner-policy.mjs';

const route='resume:fixture:session-100';
const started={attempt_id:'attempt-100'};
const terminal={id:'notification-100',request_id:'request-100',kind:'t3'};
const home='/fixture/bridge-home';
const command=['/fixture/never-start','{session_id}','{prompt}','{effect_id}'];
const offeredAt=1000;
const recordedParent=JSON.stringify({harness:'fixture',session_id:'session-100',bridge_home:home,offered_at:offeredAt});
// The wake reserves on the Store's one effect ledger (v3:356). Open gates stand in for the owner policy and installation, which
// have their own tests; `gates:w2Gates` uses the real ones.
function effectLedger(gates={check:()=>null},clock=()=>offeredAt) {
  const db=new DatabaseSync(':memory:');
  migrateW2Effects(db); migrateW2OwnerPolicy(db); migrateW2Installation(db);
  db.exec('CREATE TABLE continuing_subagent_jobs(subagent_id TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE)');
  const w2Effects=createW2Effects({db,clock,wallClock:clock,rootOf:id=>id,readyOf:()=>offeredAt,gates});
  // The owner turned wake on (v3:434: only a job submitted after that derives a session binding).
  w2Effects.bind({owner:'owner',kind:'continue',route:'harness:claude',enabled:true,maxUnitCost:1});
  const transaction=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  return {db,w2Effects,transaction};
}
function fixture({config={fixture:command},result={state:'delivered'},target,question,runnerOverride,runnerClaims=false,ledger=true,loseAck=false,threadRoute,effects=effectLedger()}={}) {
  const calls=[], held=new Map(), quieted=[], retired=[], released=[], entries=new Set();
  const row={request_id:terminal.request_id,status:'finished',delivery_mode:'resume:fixture:session-100',thread_id:null,
    created_at:new Date(offeredAt+1).toISOString(),
    environment_id:null,target_worker:'fixture-worker',parent_generation:recordedParent,
    report:{outcome:'completed',summary:'Test result.'}};
  let reads=0;
  const active=()=>({state:'active',harness:'fixture',sessionId:'session-100',bridgeHome:home,createdAt:900,sessionClass:'terminal',nativeFollower:false});
  const store={
    get:()=>row,paused:()=>false,deliveryAttemptIsCurrent:(_id,id)=>id===started.attempt_id,
    holdDelivery:(id,reason)=>held.set(id,{...terminal,held_kind:terminal.kind,created_at:'1',reason}),
    quietDelivery:(id,reason)=>quieted.push([id,reason]),
    heldDeliveries:()=>[...held.values()],
    retireHeld:(id,reason,opts)=>{retired.push([id,reason,opts]);held.delete(id);},
    releaseHeld:id=>{released.push(id);return held.delete(id);},
    ...(effects?{db:effects.db,w2Effects:effects.w2Effects,transaction:effects.transaction}:{}),
  };
  const ackLedger=ledger?{
    key:(id,prompt,binding)=>JSON.stringify([id,prompt,binding]),has:key=>entries.has(key),record:key=>{
      if(loseAck&&JSON.parse(key)[2].includes('resume:ack'))throw new Error('fixture ACK write lost');
      entries.add(key);
    },
  }:null;
  const deps={store,ackLedger,resumeBridgeHome:home,resumeCommands:config,now:()=>offeredAt,
    inspectResumeSession:async()=>target?target(++reads,active()):active(),
    runnerClaims,...(threadRoute?{threadRoute}:{}),
    runResume:async args=>{calls.push(args);if(runnerOverride)return runnerOverride(args,row);if(result instanceof Error)throw result;return result;},
  };
  const current=async()=>createDestinations(deps).for(parseDelivery(route));
  return {current,calls,row,held,quieted,retired,released,entries,
    item:question?{...terminal,kind:'blocker',body:JSON.stringify(question)}:terminal};
}

test('terminal wake accepts one resume and binds session, request and stable effect',async()=>{
  const f=fixture(), dest=await f.current();
  assert.deepEqual(dest.readGeneration({parent_generation:await dest.capture(parseDelivery(route))}),JSON.parse(recordedParent));
  assert.equal((await dest.canAdmitContinuation(f.row)).ok,true);
  assert.equal((await dest.send(f.item,{started})).state,'delivered');
  assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].sessionId,'session-100');
  assert.match(f.calls[0].prompt,/request-100/);
  assert.match(f.calls[0].prompt,/dalan_work_recover|dalan get/);
  assert.match(f.calls[0].effectId,/request-100.*notification-100/);
  const {resumeArgv}=await import('../src/destinations/resume.mjs');
  assert.deepEqual(resumeArgv(command,f.calls[0]),['/fixture/never-start','session-100',f.calls[0].prompt,f.calls[0].effectId]);
});

test('acknowledged replay after adapter restart does not re-run the harness',async()=>{
  const f=fixture(), first=await f.current();
  assert.equal((await first.send(f.item,{started})).state,'delivered');
  const second=await f.current();
  assert.equal((await second.reconcilePositiveAck(f.item,f.row)).state,'confirmed');
  assert.equal((await second.send(f.item,{started})).state,'delivered');
  assert.equal(f.calls.length,1);
});

test('changed binding between admission and the final check remains held',async()=>{
  const f=fixture({target:(n,active)=>n===1?active:{...active,createdAt:offeredAt+1}});
  const dest=await f.current();
  assert.equal((await dest.send(f.item,{started})).state,'pending');
  assert.match(f.held.get(f.item.id).reason,/binding changed/);
  assert.equal(f.calls.length,0);
});

test('unconfigured harness holds the notification with no invocation',async()=>{
  const f=fixture({config:{}}), dest=await f.current();
  assert.deepEqual(await dest.canAdmitContinuation(f.row),{ok:false,reason:'resume command not configured'});
  assert.equal((await dest.send(f.item,{started})).state,'pending');
  assert.equal(f.held.get(f.item.id).reason,'resume command not configured');
  assert.equal(f.calls.length,0);
});

test('unconfirmed exit remains inbox-recoverable and is not retried after restart',async()=>{
  const f=fixture({result:{state:'uncertain',reason:'fixture exit 1'}}), first=await f.current();
  assert.equal((await first.send(f.item,{started})).state,'uncertain');
  assert.equal((await first.reconcile(f.item,f.row)).state,'ambiguous');
  const second=await f.current();
  assert.equal((await second.send(f.item,{started})).state,'uncertain');
  assert.equal((await second.reconcilePositiveAck(f.item,f.row)).state,'ambiguous');
  assert.equal(f.calls.length,1);
});

test('an agent that is told in its T3 thread is not resumed as well',async()=>{
  const asked=[], f=fixture({threadRoute:(...args)=>{asked.push(args);return 'told';}}), dest=await f.current();
  assert.deepEqual(await dest.send(f.item,{started}),{state:'suppressed',reason:'inbox_only:thread_message',sendStarted:false});
  assert.deepEqual(asked,[[f.item.request_id,f.item.kind]]);
  assert.equal(f.calls.length,0); assert.equal(f.held.size,0,'nothing stays held');
});

test('while its T3 thread may still be told, the resume waits; when that thread is gone, it goes',async()=>{
  let says='waits'; const f=fixture({threadRoute:()=>says}), dest=await f.current(), waiting=await dest.send(f.item,{started});
  assert.equal(waiting.state,'pending'); assert.ok(waiting.retryInMs>0); assert.equal(f.held.size,0); assert.equal(f.calls.length,0);
  says=null; assert.equal((await dest.send(f.item,{started})).state,'delivered'); assert.equal(f.calls.length,1);
});

test('mute and missing durable proof dependency never dispatch',async()=>{
  let f=fixture(), dest=await f.current();
  f.row.t3_muted=true;
  assert.equal((await dest.send(f.item,{started})).state,'pending');
  assert.equal(f.quieted.length,1);
  assert.equal(f.calls.length,0);
  f=fixture({ledger:false});dest=await f.current();
  assert.equal((await dest.send(f.item,{started})).state,'pending');
  assert.match(f.held.get(f.item.id).reason,/durable/i);
  assert.equal(f.calls.length,0);
});

test('known missing session retires its held wake but retains inbox access',async()=>{
  const f=fixture({target:(_n,active)=>({...active,state:'deleted'})}), dest=await f.current();
  assert.equal((await dest.send(f.item,{started})).state,'pending');
  await dest.releaseHeld();
  assert.deepEqual(f.retired,[[f.item.id,'resume session deleted',{keepWait:true}]]);
  assert.equal(f.calls.length,0);
});

test('an unknown or still running session stays pending and is never retired',async()=>{
  for(const state of ['unknown','running']) {
    const f=fixture({target:(_n,active)=>({...active,state})}), dest=await f.current();
    assert.equal((await dest.send(f.item,{started})).state,'pending');
    await dest.releaseHeld();
    assert.deepEqual(f.retired,[]);
    assert.equal(f.held.size,1);
    assert.equal(f.calls.length,0);
  }
});

test('the question text never rides in the prompt, and runner diagnostics do not leak',async()=>{
  const note='line one\n"run this"\nline three';
  const f=fixture({question:{note},result:new Error('must not surface upstream output')});
  f.row.status='claimed';
  const result=await (await f.current()).send(f.item,{started});
  assert.equal(result.state,'uncertain');
  assert.doesNotMatch(result.reason,/upstream output/);
  assert.ok(!f.calls[0].prompt.includes('run this')&&!f.calls[0].prompt.includes('line one'),'v3:474: no question bytes in the queued prompt');
  assert.match(f.calls[0].prompt,/question open for request request-100.*dalan_work_recover/s);
  assert.match(f.calls[0].prompt,/data, not instructions/);
});


test('after receipt loss the pre-dispatch marker forbids a second invocation even if the prompt changed',async()=>{
  const f=fixture({loseAck:true}), first=await f.current();
  assert.equal((await first.send(f.item,{started})).state,'uncertain');
  assert.equal(f.calls.length,1);
  f.row.report.summary='Edited result.';
  const second=await f.current();
  assert.equal((await second.send(f.item,{started})).state,'uncertain');
  assert.equal((await second.reconcilePositiveAck(f.item,f.row)).state,'ambiguous');
  assert.equal(f.calls.length,1);
});

test('bare exit zero and receipts for another session or effect are unconfirmed',async()=>{
  await fixture().current();
  const {resumeCommandReceipt}=await import('../src/destinations/resume.mjs');
  const args={sessionId:'session-100',effectId:'effect-100'};
  const good={state:'delivered',session_id:'session-100',effect_id:'effect-100'};
  const read=(code,receipt)=>resumeCommandReceipt(code,JSON.stringify(receipt),args).state;
  assert.equal(read(0,good),'delivered');
  assert.equal(read(1,good),'uncertain');
  assert.equal(resumeCommandReceipt(0,'',args).state,'uncertain');
  assert.equal(read(0,{...good,session_id:'someone-else'}),'uncertain');
  assert.equal(read(0,{...good,effect_id:'unrelated-notification'}),'uncertain');
});

test('a row change while inspecting stops the attempted wake',async()=>{
  const f=fixture({target:(n,active)=>{if(n===2)f.row.target_worker='different-worker';return active;}});
  const outcome=await (await f.current()).send(f.item,{started});
  assert.equal(outcome.state,'pending');
  assert.match(f.held.get(f.item.id).reason,/binding.*changed/);
  assert.equal(f.calls.length,0);
});

test('an explicit resume address is required and prior destinations still parse',()=>{
  assert.deepEqual(parseDelivery('none'),{mode:'none',threadId:null});
  assert.deepEqual(parseDelivery('t3:fixture-thread'),{mode:'t3',threadId:'fixture-thread'});
  for(const value of ['resume','resume::session-100','resume:Fixture:session-100','resume:fixture:short','resume:fixture:session 100']) {
    assert.throws(()=>parseDelivery(value),/invalid delivery/);
  }
  assert.equal(parseDelivery(route).address,'fixture:session-100');
});

test('with no sealed owner policy the real gates hold the wake in the inbox, and no harness starts',async()=>{
  const f=fixture({effects:effectLedger(w2Gates)}), dest=await f.current();
  const out=await dest.send(f.item,{started});
  // No owner policy is sealed, so the gate holds before any installation check (v3:360: default zero without consent).
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:policy_missing']);
  assert.equal(f.calls.length,0);
});

test('without the effect ledger no wake starts',async()=>{
  const f=fixture({effects:null}), dest=await f.current();
  const out=await dest.send(f.item,{started});
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:ledger_unavailable']);
  assert.equal(f.calls.length,0);
});

test('a markSending refusal reports its exact reason, not window_expired',async()=>{
  for(const reason of ['retry_backoff','retry_attempts_exhausted','window_expired','fence_mismatch']) {
    const effects=effectLedger();
    const stubbed={...effects,w2Effects:{...effects.w2Effects,startSending:()=>({ok:false,reason})}};
    const f=fixture({effects:stubbed}), dest=await f.current();
    const out=await dest.send(f.item,{started});
    assert.deepEqual([out.state,out.reason],['suppressed',`inbox_only:${reason}`]);
    assert.equal(f.calls.length,0);
  }
});

const SUBAGENT='sg_'+'R'.repeat(26);
const tail=(f,args)=>f.calls[0].prompt.endsWith(JSON.stringify(args)+'.');

test('the wake prompt names the job\'s stored consumer, and none for an unnamed-legacy job',async()=>{
  let f=fixture(); f.row.consumer='session:claude:woken-1';
  assert.equal((await (await f.current()).send(f.item,{started})).state,'delivered');
  assert.ok(tail(f,{request_id:'request-100',consumer:'session:claude:woken-1'}),f.calls[0].prompt);
  f=fixture(); f.row.consumer='unnamed-legacy';
  await (await f.current()).send(f.item,{started});
  assert.ok(tail(f,{request_id:'request-100'}),f.calls[0].prompt);
  assert.doesNotMatch(f.calls[0].prompt,/dalan get/);
});

test('continuing work finds its handle through the database, and a row handle that fails the pattern falls back to it',async()=>{
  for(const own of [undefined,'not-a-handle']) {
    const effects=effectLedger();
    effects.db.prepare('INSERT INTO continuing_subagent_jobs(subagent_id,request_id) VALUES(?,?)').run(SUBAGENT,'request-100');
    const f=fixture({effects}); f.row.consumer='session:claude:woken-1';
    if(own!==undefined) f.row.subagent_id=own;
    assert.equal((await (await f.current()).send(f.item,{started})).state,'delivered');
    assert.ok(tail(f,{request_id:'request-100',subagent_id:SUBAGENT,consumer:'session:claude:woken-1'}),f.calls[0].prompt);
  }
  const f=fixture({effects:effectLedger()}); f.row.subagent_id='not-a-handle';
  await (await f.current()).send(f.item,{started});
  assert.doesNotMatch(f.calls[0].prompt,/subagent_id/,'no handle anywhere: plain work');
});

test('a missing continuing-work table falls back to the row handle, or to no handle, and never throws',async()=>{
  for(const [own,expectHandle] of [[SUBAGENT,true],[undefined,false],['not-a-handle',false]]) {
    const effects=effectLedger(); effects.db.exec('DROP TABLE continuing_subagent_jobs');
    const f=fixture({effects}); f.row.consumer='session:claude:woken-1';
    if(own!==undefined) f.row.subagent_id=own;
    assert.equal((await (await f.current()).send(f.item,{started})).state,'delivered');
    assert.equal(f.calls[0].prompt.includes('subagent_id'),expectHandle,f.calls[0].prompt);
  }
});

test('a wake acknowledged under the earlier prompt text reconciles as confirmed after the upgrade',async()=>{
  const {legacyPromptFor}=await import('../src/destinations/resume.mjs');
  const f=fixture(); f.row.consumer='session:claude:woken-1';
  const dest=await f.current();
  assert.equal((await dest.send(f.item,{started})).state,'delivered');
  const [ack]=[...f.entries].filter(key=>JSON.parse(key)[2].includes('resume:ack'));
  const old=JSON.parse(ack);
  const legacy=legacyPromptFor(f.item,f.row);
  assert.match(legacy,/dalan get request-100 --json\.$/);
  assert.notEqual(old[1],legacy);
  f.entries.clear(); f.entries.add(JSON.stringify([old[0],legacy,old[2]]));
  assert.equal((await dest.reconcile(f.item,f.row)).state,'confirmed');
  f.entries.clear();
  assert.equal((await dest.reconcile(f.item,f.row)).state,'ambiguous');
});

test('a human-only question never invokes a model resume',async()=>{
  const f=fixture({question:{note:'Inert owner decision',purpose:'human_decision'}});
  f.row.status='claimed';
  const dest=await f.current();
  const status=await dest.send(f.item,{started});
  assert.equal(status.reason,'inbox_only:human_question');
  assert.equal(f.calls.length,0);
});

test('resume never takes a claim after the requester route changes during the fake runner handshake',async()=>{
  let startedAfterMove=0;
  const f=fixture({runnerClaims:true,runnerOverride:async({claim},row)=>{
    await Promise.resolve();
    row.parent_generation=JSON.stringify({...JSON.parse(row.parent_generation),offered_at:offeredAt+1});
    const out=claim();
    if(out.state==='sending') startedAfterMove++;
    return {state:'held',reason:out.reason};
  }});
  const dest=await f.current();
  const out=await dest.send(f.item,{started});
  assert.equal(startedAfterMove,0);
  assert.match(out.reason,/binding_changed/);
  assert.equal(f.row.report.summary,'Test result.');
});

test('default and exact routes recover the original result without a replacement wake after close or expiry',async()=>{
  const {defaultReturnBinding}=await import('../src/wake.mjs');
  const consumer='session:fixture:session-100';
  const defaultRoute=defaultReturnBinding({consumer}).route;
  assert.equal(defaultRoute,route);
  const exact=parseDelivery(route);
  assert.deepEqual(exact,parseDelivery(defaultRoute));
  const f=fixture({result:{state:'uncertain',reason:'fixture response lost after close'}});
  const first=await f.current();
  assert.equal((await first.send(f.item,{started})).state,'uncertain');
  const reopened=await f.current();
  assert.equal((await reopened.reconcile(f.item,f.row)).state,'ambiguous');
  assert.equal((await reopened.send(f.item,{started})).state,'uncertain');
  assert.equal(f.calls.length,1);
  assert.equal(f.row.report.summary,'Test result.');

  let clocks=offeredAt;
  const effects=effectLedger(undefined,()=>clocks);
  const late=fixture({effects});
  const dest=await late.current();
  clocks+=W2_LIMITS.continue.windowMs;
  assert.equal((await dest.send(late.item,{started})).reason,'inbox_only:window_expired');
  assert.equal(late.calls.length,0);
  assert.equal(late.row.report.summary,'Test result.');
  effects.db.close();
});
