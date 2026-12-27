// M-016 (v3:61, 64, Amendment 5): a T3 result or worker question starts a turn in the requester's thread, so it takes the same
// W2 gate as a resume wake: the release switch, the owner's `dalan wake on` (and the clarification switch for a question), quiet
// hours, presence and the ledger's caps. A refused start sends nothing, ends with its typed reason and leaves the result in the
// inbox. Driven through the real T3 destination and the real W2 wake service on an in-memory ledger; only T3 itself is faked.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {AckLedger} from '../src/ack-ledger.mjs';
import {DatabaseSync} from 'node:sqlite';
import {inboxItem} from '../src/inbox.mjs';
import {createT3Destination} from '../src/destinations/t3.mjs';
import * as transport from '../src/t3-transport.mjs';
import {T3PreDispatchError} from '../src/t3-transport.mjs';
import {W2_LIMITS,continuationCaps,createW2Effects,migrateW2Effects} from '../src/w2-effects.mjs';
import {migrateW2HostReceipt,reconcileAfterRestart} from '../src/w2-host-receipt.mjs';
import {generateReceiptKeyPair,migrateW2Installation,repairInstallation} from '../src/w2-installation.mjs';
import {W24_PARTS} from '../src/w2-route-qualification.mjs';
import {migrateW2OwnerPolicy} from '../src/w2-owner-policy.mjs';
import {CLARIFY_ROUTE,MASTER_ROUTE,createW2Wake,sessionFingerprint} from '../src/w2-wake-service.mjs';
import {wakeCommand,wakeStatus} from '../src/wake-cli.mjs';
import {Store} from '../src/store.mjs';
import {NO_WORK_YET} from '../src/worker-signs.mjs';
import {backfillAttentionReceipts,bindOwnerAttention,ownerAttention} from '../src/owner-attention.mjs';

const T0=Date.UTC(2026,11,15,3,0,0); // 21:00 in Chicago
const THREAD='thread-0001', ENV='env-1';
const generation={threadId:THREAD,environmentId:ENV,runId:'r1',ordinal:1};

function fixture(t,{autoContinuationEnabled=true,wakeOn=true,clarify=false,policy={timeZone:'UTC'},withWake=true,paired=true,realAck=false,legacyAck=false,authRetryMax,updated=null}={}) {
  // `updated:{db,from}` starts the bridge again on an already updated database: pairing, policy and `wake on` come from that
  // database; the job rows, the durable ACK file and the record of T3 sends come from the bridge that ran before.
  const db=updated?.db??new DatabaseSync(':memory:'); if(!updated) t.after(()=>db.close());
  if(!updated) {
    for(const m of [migrateW2OwnerPolicy,migrateW2Installation,migrateW2Effects,migrateW2HostReceipt]) m(db);
    db.exec('CREATE TABLE assignments(request_id TEXT PRIMARY KEY, target_worker TEXT NOT NULL)');
  }
  const w={now:updated?.from.w.now??T0};
  const tx=fn=>{ if(db.isTransaction) return fn(); db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  const rows=updated?.from.rows??new Map();
  const effects=createW2Effects({db,clock:()=>w.now,wallClock:()=>w.now,rootOf:id=>id,readyOf:id=>rows.get(id)?.ready});
  const store={db,nowMs:()=>w.now,inTransaction:tx,settlement:{readClock:()=>({status:'verified',L:w.now,U:w.now})},w2Effects:effects};
  // R-156 (v3:64): a T3 start needs the paired installation and the master route's qualification, as a resume wake does. This
  // fixture pairs an installation with a public key (the runner is never asked to start anything), records the W2.4 passes,
  // and lets the route-record decision pass, so these tests reach the gates they name.
  const wake=createW2Wake({store,clock:()=>w.now,talk:async()=>assert.fail('a T3 start never talks to the wake runner'),
    runnerFile:'/x',resumeCli:'/y',stateDir:'/z',autoContinuationEnabled,servingReleaseId:'fixture-release',bridgeUid:1000,
    observeSessionFingerprint:inst=>sessionFingerprint(inst,'fixture-supervisor-edition'),
    observeRouteFingerprint:inst=>({release:'fixture-release',protocol:'fixture-v1',permission:`installation:${inst.installationId}`}),
    routeDecide:({paired_route})=>paired_route!=='chatgpt-dots'?{qualified:false,reasons:['no fixture receipts'],receipt_refs:[]}:{qualified:true,reasons:[],receipt_refs:[{receipt_id:'fixture-r1',scenario:'submit',work_id:'req_fixture_1',attempt_id:'run_fixture_1',evidence_ref:'fixture-ref-1'}]}});
  if(paired&&!updated) {
    tx(()=>repairInstallation(db,{owner:'owner',harness:'claude',receiptPublicKeyPem:generateReceiptKeyPair().publicKeyPem,isolation:'isolated-account',osUid:996,now:T0}));
    for(const route of [MASTER_ROUTE,CLARIFY_ROUTE])for(const part of W24_PARTS)assert.equal(wake.w24Record({route,part,evidenceRef:`fixture-${route}-${part}`}).ok,true);
  }
  if(policy&&!updated) wake.policy(policy);
  if(wakeOn&&!updated) tx(()=>{
    effects.bind({owner:'owner',kind:'continue',route:MASTER_ROUTE,enabled:true,maxUnitCost:1});
    effects.bind({owner:'owner',kind:'continue',route:CLARIFY_ROUTE,enabled:clarify,maxUnitCost:1});
  });
  w.now+=1000;
  const sends=updated?.from.sends??[], quieted=[];
  const t3={fail:null,failSettle:0,cut:null,paused:false,current:true};
  const acks=new Map();
  const ackDir=realAck&&!updated?mkdtempSync(join(tmpdir(),'readback-t3-ack-')):null;
  const ackFile=updated?.from.ackFile??(ackDir&&join(ackDir,'ack.db'));
  let diskAck=ackFile?new AckLedger(ackFile):null;
  if(ackFile) t.after(()=>{ if(diskAck) diskAck.close(); if(ackDir) rmSync(ackDir,{recursive:true,force:true}); });
  const reopenAck=()=>{ diskAck.close();diskAck=new AckLedger(ackFile); };
  const stopAck=()=>{ diskAck.close();diskAck=null; };
  const ackLedger=realAck?{
    key:(...a)=>diskAck.key(...a),has:k=>diskAck.has(k),exactEffect:k=>diskAck.exactEffect(k),hasExactLegacyAck:k=>diskAck.hasExactLegacyAck(k),record:(key,at,effect)=>diskAck.record(key,at,legacyAck?null:effect),
  }:{key:(...a)=>JSON.stringify(a),has:k=>acks.has(k),exactEffect:k=>acks.get(k),record:(k,_at,effectKey)=>acks.set(k,effectKey)};
  // `failSettle` makes the next N W2 settle writes throw, as a transient Store failure after T3 took the command.
  const gate=withWake?{...wake,settleThread:(...a)=>{ if(t3.failSettle>0) { t3.failSettle--; throw new Error('fixture: transient W2 write failure'); } return wake.settleThread(...a); }}:null;
  const destStore={get:id=>rows.get(id),paused:()=>t3.paused,deliveryAttemptIsCurrent:()=>t3.current,breakNoticeMoot:()=>false,
    quietDelivery:(id,reason)=>quieted.push([id,reason]),holdDelivery:()=>assert.fail('not held')};
  const destination=createT3Destination({store:destStore,ackLedger,authRetryMax,...(withWake?{w2Wake:gate}:{}),mainThreadIds:()=>[],quiet:()=>null,env:{},
    inspectThread:async()=>({state:'active',generation}),
    callT3:async(...args)=>{ if(t3.fail) { const error=t3.fail; t3.fail=null; throw error; }
      if(t3.cut) {
        await Promise.resolve();
        const cut=t3.cut;t3.cut=null;cut();
        const check=args[2]?.resultDelivery?.transportOptions?.beforeSend;
        if(check)transport.assertT3BeforeFrame(check);
      }
      sends.push(args); return {}; }});
  let n=rows.size;
  // A finished job on the T3 route, submitted now (after wake on), and its result notification.
  const job=(kind='t3',{submittedAt=w.now,worker='dot'}={})=>{
    const requestId=`req_t3gate_${String(++n).padStart(4,'0')}`;
    db.prepare("INSERT INTO assignments VALUES(?, ?)").run(requestId,worker);
    rows.set(requestId,{request_id:requestId,status:kind==='blocker'?'claimed':'finished',delivery_mode:`t3:${THREAD}`,thread_id:THREAD,environment_id:ENV,
      target_worker:worker,revision:0,created_at:new Date(submittedAt).toISOString(),ready:w.now,
      parent_generation:JSON.stringify(generation),report:{outcome:'completed',summary:'done'}});
    const item={id:`n_${requestId}`,request_id:requestId,kind,...(kind==='blocker'?{body:JSON.stringify({note:'Which branch?'})}:{})};
    return item;
  };
  const send=(item,attempts=0)=>destination.send(item,{started:{attempt_id:'a1',attempts}});
  const effect=item=>db.prepare('SELECT * FROM w2_effects WHERE event_id=?').get(item.id);
  return {db,w,wake,effects,destination,sends,quieted,t3,job,send,effect,tx,rows,reopenAck,stopAck,ackFile};
}

test('an allowed T3 result proceeds once, under one charged effect on the thread binding', async t => {
  const f=fixture(t);
  const item=f.job();
  const out=await f.send(item);
  assert.equal(out.state,'delivered',JSON.stringify(out)); assert.equal(f.sends.length,1);
  const e=f.effect(item);
  assert.equal(e.state,'host_accepted'); assert.equal(e.cost,1);
  assert.equal(f.db.prepare('SELECT route FROM w2_bindings WHERE binding_id=?').get(e.binding_id).route,`t3:${THREAD}`);
  assert.equal(f.wake.status().ledger.continue.owner_24h.used,1);
});

test('an unqualified target worker leaves the T3 result in the inbox without reserving a wake', async t => {
  const f=fixture(t);
  // Both workers are mapped, but only dot has qualifying fixture evidence for this same concrete thread.
  assert.equal((await f.send(f.job())).state,'delivered');
  const item=f.job('t3',{worker:'muse'});
  const out=await f.send(item);
  assert.deepEqual(out,{state:'suppressed',reason:'inbox_only:route_unqualified',sendStarted:false});
  assert.equal(f.sends.length,1,'only the qualified worker sent a fixture wake');
  assert.equal(f.effect(item),undefined,'no reservation for the unread result');
  const row=f.rows.get(item.request_id);
  const inbox=inboxItem({request_id:row.request_id,status:row.status,inbox:{
    target_worker:row.target_worker,brief:'fixture result',finished_at:row.created_at,outcome:row.report.outcome,
    consumed:false,delivered_t3:out.state==='delivered',decision:null}});
  assert.equal(inbox?.group,'finished_unread');
  assert.deepEqual(inbox.next,[`dalan get ${item.request_id}`]);
});

test('with the release switch off, a T3 start is refused with auto_continuation_not_enabled and nothing is sent', async t => {
  const f=fixture(t,{autoContinuationEnabled:false});
  const out=await f.send(f.job());
  assert.deepEqual([out.state,out.reason,out.sendStarted],['suppressed','inbox_only:auto_continuation_not_enabled',false]);
  assert.equal(f.sends.length,0); assert.equal(f.db.prepare('SELECT count(*) n FROM w2_effects').get().n,0);
});

test('with the owner\'s wake switch off, a T3 result is refused with wake_off and no turn starts', async t => {
  const f=fixture(t,{wakeOn:false});
  const out=await f.send(f.job());
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:wake_off']);
  assert.equal(f.sends.length,0); assert.equal(f.db.prepare('SELECT count(*) n FROM w2_effects').get().n,0);
  // `dalan wake off` after a start fences the next one the same way.
  const g=fixture(t);
  assert.equal((await g.send(g.job())).state,'delivered');
  g.wake.off();
  const after=await g.send(g.job());
  assert.deepEqual([after.state,after.reason],['suppressed','inbox_only:wake_off']); assert.equal(g.sends.length,1);
});

test('a worker question starts a T3 turn only when the owner opted into clarification turns', async t => {
  const f=fixture(t);
  const out=await f.send(f.job('blocker'));
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:clarify_off']); assert.equal(f.sends.length,0);
  const g=fixture(t,{clarify:true});
  assert.equal((await g.send(g.job('blocker'))).state,'delivered'); assert.equal(g.sends.length,1);
});

test('in the owner\'s quiet hours a T3 start is refused with quiet_hours and the effect records it', async t => {
  const f=fixture(t,{policy:{timeZone:'America/Chicago',quiet:[{start:'20:00',end:'23:00'}]}});
  const item=f.job();
  const out=await f.send(item);
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:quiet_hours']); assert.equal(f.sends.length,0);
  assert.deepEqual([f.effect(item).state,f.effect(item).reason],['held','inbox_only:quiet_hours']);
});

test('presence_required with only the session hook refuses a T3 start; no policy refuses it too', async t => {
  const f=fixture(t,{policy:{timeZone:'UTC',presenceRequired:true}});
  const out=await f.send(f.job());
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:presence_source_unqualified']); assert.equal(f.sends.length,0);
  const g=fixture(t,{policy:null});
  const none=await g.send(g.job());
  assert.deepEqual([none.state,none.reason],['suppressed','inbox_only:policy_missing']); assert.equal(g.sends.length,0);
});

test('over the ledger cap a T3 start is refused with budget_exhausted and no turn starts', async t => {
  const f=fixture(t);
  for(let i=0;i<4;i++) assert.equal((await f.send(f.job())).state,'delivered');
  const item=f.job();
  const out=await f.send(item);
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:budget_exhausted:binding']);
  assert.equal(f.sends.length,4); assert.equal(f.effect(item).state,'suppressed');
});

test('a job submitted before the latest wake on does not enable its thread binding', async t => {
  const f=fixture(t);
  const out=await f.send(f.job('t3',{submittedAt:T0-60000}));
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:binding_disabled']); assert.equal(f.sends.length,0);
});

test('without the W2 wake service the T3 destination starts no turn (fail closed)', async t => {
  const f=fixture(t,{withWake:false});
  const out=await f.send(f.job());
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:continuation_unavailable']); assert.equal(f.sends.length,0);
});

test('a typed failure before dispatch releases the start, waits for the ledger backoff, then sends under the same effect', async t => {
  const f=fixture(t);
  const item=f.job();
  f.t3.fail=new T3PreDispatchError('fixture: T3 runtime not ready');
  const first=await f.send(item,0);
  assert.equal(first.state,'pending',JSON.stringify(first)); assert.equal(f.sends.length,0);
  assert.equal(f.effect(item).state,'reserved'); assert.ok(f.effect(item).next_attempt_ms>f.w.now);
  // The delivery loop is told the ledger's backoff, so it does not spend one of the destination's attempts trying early.
  assert.equal(first.retryInMs,f.effect(item).next_attempt_ms-f.w.now);
  const early=await f.send(item,1);
  assert.deepEqual([early.state,early.reason],['pending','delivery retry backoff']); assert.equal(f.sends.length,0);
  assert.equal(early.retryInMs,f.effect(item).next_attempt_ms-f.w.now);
  f.w.now=f.effect(item).next_attempt_ms;
  const later=await f.send(item,2);
  assert.equal(later.state,'delivered',JSON.stringify(later)); assert.equal(f.sends.length,1);
  assert.equal(f.effect(item).state,'host_accepted');
  assert.equal(f.db.prepare('SELECT count(*) n FROM w2_attempts').get().n,2);
});

test('an unconfirmed T3 send leaves the effect uncertain and charged; a bridge restart makes a sending T3 start uncertain', async t => {
  const f=fixture(t);
  const item=f.job();
  f.t3.fail=new Error('fixture: connection reset after dispatch');
  const out=await f.send(item);
  assert.deepEqual([out.state,out.sendStarted],['uncertain',true]);
  assert.equal(f.effect(item).state,'uncertain'); assert.equal(f.wake.status().ledger.continue.owner_24h.used,1);
  // A crash between `sending` and the T3 answer: at restart the start is unknown, never released, and never read back by a runner.
  const other=f.job();
  const claimed=f.wake.claimThread({requestId:other.request_id,eventId:other.id,threadId:THREAD,kind:'t3',bodyDigest:'a'.repeat(64),submittedAt:new Date(f.w.now).toISOString()});
  assert.equal(claimed.state,'sending');
  const readBack=f.tx(()=>reconcileAfterRestart(f.db,f.effects));
  assert.deepEqual(readBack,[]); assert.deepEqual([f.effect(other).state,f.effect(other).reason],['uncertain','uncertain:bridge_restarted']);
});

// v3:476: the 2/4/8 caps are proposed ceiling defaults after opt-in; the owner's sealed policy sets the budget pools.
test('the owner\'s sealed policy sets the T3 caps: a thread cap of 1 refuses the second send', async t => {
  const f=fixture(t,{policy:{timeZone:'UTC',caps:{binding24h:1}}});
  assert.equal((await f.send(f.job())).state,'delivered');
  const item=f.job();
  const out=await f.send(item);
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:budget_exhausted:binding']);
  assert.equal(f.sends.length,1); assert.equal(f.effect(item).state,'suppressed');
  assert.deepEqual(f.wake.status().policy.caps,{per_chain:W2_LIMITS.continue.chain,per_binding_24h:1,per_owner_24h:W2_LIMITS.continue.owner24h,
    source:{chain:'default',binding24h:'policy',owner24h:'default'}});
  assert.equal(f.wake.status().ledger.continue.binding_limit_24h,1);
});

test('the policy\'s chain and owner caps bound a T3 start too', async t => {
  // One job: its question, then its result, on one chain. A chain cap of 1 refuses the second.
  const f=fixture(t,{clarify:true,policy:{timeZone:'UTC',caps:{chain:1}}});
  const question=f.job('blocker');
  assert.equal((await f.send(question)).state,'delivered');
  const result={id:`n2_${question.request_id}`,request_id:question.request_id,kind:'t3'};
  const out=await f.send(result);
  assert.deepEqual([out.state,out.reason],['suppressed','inbox_only:budget_exhausted:chain']); assert.equal(f.sends.length,1);
  const g=fixture(t,{policy:{timeZone:'UTC',caps:{owner24h:1}}});
  assert.equal((await g.send(g.job())).state,'delivered');
  const over=await g.send(g.job());
  assert.deepEqual([over.state,over.reason],['suppressed','inbox_only:budget_exhausted:owner']); assert.equal(g.sends.length,1);
});

test('the notice that no work is visible yet ends a wait and uses no turn: a question and the result still start theirs', async t => {
  const f=fixture(t,{clarify:true}), dir=mkdtempSync(join(tmpdir(),'readback-t3-notice-')), store=new Store(join(dir,'bridge.db'));
  t.after(()=>{ store.db.close(); rmSync(dir,{recursive:true,force:true}); });
  const id=store.submit({schema_version:1,request_id:'req_t3_notice',brief:'x',inputs:[],expected_output:'x',execution_scope:'read-only'},THREAD,ENV,'owner').request_id;
  // What the real store has to send, through the real gate.
  f.rows.set(id,{...f.rows.get(f.job('blocker').request_id),request_id:id});
  f.db.prepare('INSERT INTO assignments VALUES(?, ?)').run(id,'dot');
  const sendDue=async()=>{ const out=[]; for(const row of store.due()) { out.push([row.kind,(await f.send(row)).state]); store.db.prepare("UPDATE notifications SET state='delivered' WHERE id=?").run(row.id); } return out; };
  const claim=store.claim(id,'dot'), waiting=store.deliveryCursor(id);
  store.progress(id,claim.claim_id,NO_WORK_YET,'local-principal',true);
  assert.deepEqual(await sendDue(),[]);
  const ends=store.claimWaiterDelivery(id,waiting);
  assert.equal(JSON.parse(ends.body).note,NO_WORK_YET);
  store.settleWaiterDelivery(ends.id);
  store.progress(id,claim.claim_id,'BLOCKED: Which branch?','local-principal',true);
  assert.deepEqual(await sendDue(),[['blocker','delivered']]);
  store.finish(id,claim.claim_id,'completed','done','done');
  Object.assign(f.rows.get(id),{status:'finished'});
  assert.deepEqual(await sendDue(),[['t3','delivered']]);
  assert.equal(f.sends.length,2);
});

test('a policy that names no cap uses the v3:476 defaults: 2 per chain, 4 per thread, 8 per owner', async t => {
  const f=fixture(t,{clarify:true});
  assert.deepEqual(continuationCaps(f.db,'owner'),{chain:2,binding24h:4,owner24h:8,source:{chain:'default',binding24h:'default',owner24h:'default'}});
  const question=f.job('blocker');
  assert.equal((await f.send(question)).state,'delivered');
  assert.equal((await f.send({id:`n2_${question.request_id}`,request_id:question.request_id,kind:'t3'})).state,'delivered');
  const third=await f.send({id:`n3_${question.request_id}`,request_id:question.request_id,kind:'t3'});
  assert.deepEqual([third.state,third.reason],['suppressed','inbox_only:budget_exhausted:chain']);
  // R-166: a later seal that omits a cap keeps the existing owner choice.
  f.wake.policy({timeZone:'UTC',caps:{binding24h:9}});
  assert.equal(continuationCaps(f.db,'owner').binding24h,9);
  f.wake.policy({timeZone:'UTC'});
  assert.equal(continuationCaps(f.db,'owner').binding24h,9);
});

test('a cap that is not a positive whole number is refused, by the bridge and by dalan wake policy', async t => {
  const f=fixture(t);
  for(const caps of [{chain:0},{binding24h:-1},{owner24h:1.5},{chain:'2'},{perThread:3},[]])
    assert.equal(f.wake.policy({timeZone:'UTC',caps}).reason,'invalid_cap',JSON.stringify(caps));
  assert.equal(f.wake.status().policy.generation,1,'a refused seal writes no policy');
  const asked=[];
  const request=async(route,method,body)=>{ asked.push([route,method,body]); return {ok:true,generation:2}; };
  await wakeCommand(['policy','--zone','UTC','--max-per-chain','3','--max-per-binding-24h','5','--max-per-owner-24h','12'],{dataDir:'/unused',request});
  assert.deepEqual(asked,[['/w2/wake/policy','POST',{time_zone:'UTC',caps:{chain:3,binding24h:5,owner24h:12}}]]);
  await wakeCommand(['policy','--zone','UTC'],{dataDir:'/unused',request});
  assert.equal(Object.hasOwn(asked[1][2],'caps'),false,'no flag sends no cap: the bridge preserves the prior value');
  for(const bad of ['0','-2','1.5','x','01']) await assert.rejects(wakeCommand(['policy','--zone','UTC','--max-per-binding-24h',bad],{dataDir:'/unused',request}),
    e=>e.code==='invalid_cap',bad);
  await assert.rejects(wakeCommand(['policy','--zone','UTC','--max-per-chain'],{dataDir:'/unused',request}),e=>e.code==='invalid_cap'||/--max-per-chain requires a value/.test(e.message));
  assert.equal(asked.length,2,'a refused value never reaches the bridge');
  // dalan wake status shows the caps in force, from the bridge's policy.
  assert.deepEqual(wakeStatus({live:true,on:true,policy:{caps:{per_chain:3,per_binding_24h:5,per_owner_24h:12,source:{chain:'policy',binding24h:'policy',owner24h:'policy'}}}}).caps,
    {per_chain:3,per_session_24h:5,per_owner_24h:12,event_window_minutes:15,source:{chain:'policy',binding24h:'policy',owner24h:'policy'}});
});

test('attention-specific policy flags and view do not change continuation limits', async t => {
  const f=fixture(t);
  const asked=[];
  const request=async(route,method,body)=>{asked.push([route,method,body]);return {ok:true};};
  await wakeCommand(['policy','--max-attention-per-binding-24h','17','--max-attention-per-owner-24h','23'],{dataDir:'/unused',request});
  assert.deepEqual(asked,[['/w2/wake/policy','POST',{caps:{attentionBinding24h:17,attentionOwner24h:23}}]]);
  assert.equal(f.wake.policy({timeZone:'UTC',caps:{attentionBinding24h:17,attentionOwner24h:23}}).ok,true);
  const p=f.wake.status().policy;
  assert.equal(p.attention_caps.per_binding_24h,17);
  assert.equal(p.attention_caps.per_owner_24h,23);
  assert.equal(p.attention_caps.routine_per_binding_24h,13);
  assert.equal(p.attention_caps.routine_per_owner_24h,18);
  assert.equal(p.attention_caps.source.owner24h,'policy');
  assert.equal(p.caps.per_owner_24h,W2_LIMITS.continue.owner24h);
  assert.equal(f.wake.policy({timeZone:'UTC',caps:{attentionOwner24h:0}}).reason,'invalid_cap');
});

test('R-070: T3 took the turn but the W2 write failed: the exact retry repairs that one occurrence and sends nothing', async t => {
  const f=fixture(t);
  const item=f.job();
  f.t3.failSettle=1;
  const first=await f.send(item,0);
  assert.deepEqual([first.state,first.reason],['pending','T3 accepted; W2 receipt repair pending']);
  assert.equal(f.sends.length,1); assert.equal(f.effect(item).state,'sending','the W2 occurrence is still sending');
  const again=await f.send(item,1);
  assert.equal(again.state,'delivered',JSON.stringify(again));
  assert.equal(f.sends.length,1,'repair sends no second turn');
  assert.equal(f.effect(item).state,'host_accepted');
  assert.equal(f.db.prepare('SELECT count(*) n FROM w2_effects').get().n,1,'one occurrence, no new one');
  // A second replay of a settled occurrence changes nothing.
  assert.equal((await f.send(item,2)).state,'delivered'); assert.equal(f.sends.length,1);
});

test('restart recovers an exact durable T3 receipt without another send or changing the inbox report', async t=>{
  const f=fixture(t,{realAck:true});
  const item=f.job();
  const original=f.rows.get(item.request_id);
  const report=JSON.stringify(original.report);
  f.t3.failSettle=1;
  assert.equal((await f.send(item)).state,'pending');
  f.reopenAck();
  f.tx(()=>reconcileAfterRestart(f.db,f.effects));
  assert.equal(f.effect(item).state,'uncertain');
  const moved={...original,environment_id:'other-fixture-environment'};
  f.rows.set(item.request_id,moved);
  assert.equal((await f.destination.reconcilePositiveAck(item,moved)).state,'ambiguous');
  assert.equal(f.effect(item).state,'uncertain');
  f.rows.set(item.request_id,original);
  assert.equal((await f.destination.reconcilePositiveAck(item,original)).state,'confirmed');
  assert.equal(f.effect(item).state,'host_accepted');
  assert.equal((await f.send(item)).state,'delivered');
  assert.equal(f.sends.length,1);
  assert.equal(JSON.stringify(f.rows.get(item.request_id).report),report);
});

test('a legacy durable ACK repairs only its exact T3 occurrence after restart, without another send', async t=>{
  const f=fixture(t,{realAck:true,legacyAck:true}), item=f.job(), row=f.rows.get(item.request_id);
  f.t3.failSettle=1;
  assert.equal((await f.send(item)).state,'pending');
  f.reopenAck();
  f.tx(()=>reconcileAfterRestart(f.db,f.effects));
  for(const [field,value] of [['revision',1],['thread_id','fixture-different-thread'],['request_id','fixture-different-request']]) {
    const original=row[field]; row[field]=value;
    await f.destination.reconcilePositiveAck(item,row);
    assert.equal(f.effect(item).state,'uncertain',field);
    row[field]=original;
  }
  await f.destination.reconcilePositiveAck({...item,id:'fixture-different-event'},row);
  row.report.summary='A different summary';
  await f.destination.reconcilePositiveAck(item,row);
  assert.equal(f.effect(item).state,'uncertain','no repair from a different event or body');
  row.report.summary='done';
  assert.equal((await f.destination.reconcilePositiveAck(item,row)).state,'confirmed');
  assert.equal(f.effect(item).state,'host_accepted');
  assert.equal((await f.send(item)).state,'delivered');
  assert.equal(f.sends.length,1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM w2_effects').get().n,1);
});

// R-157: a watch or usage-break notice is sent with the same `threads send` as a result, so it starts a turn and takes the same gate.
test('R-157 a watch or break notice is refused with the owner switch off and sent once with it on', async t => {
  for(const kind of ['watch','break']) {
    const off=fixture(t,{wakeOn:false});
    const item=off.job('t3');
    const row=off.rows.get(item.request_id); row.status='claimed'; row.watch={state:'fired',notification_id:`n_${item.request_id}`};
    const notice={...item,kind,...(kind==='break'?{body:JSON.stringify({note:'Usage break',break_id:1,request_ids:[item.request_id]})}:{})};
    const refused=await off.send(notice);
    assert.deepEqual([refused.state,refused.reason,off.sends.length],['suppressed','inbox_only:wake_off',0],`${kind}: ${JSON.stringify(refused)}`);
    const on=fixture(t);
    const live=on.job('t3');
    const liveRow=on.rows.get(live.request_id); liveRow.status='claimed'; liveRow.watch={state:'fired',notification_id:`n_${live.request_id}`};
    const sent=await on.send({...notice,id:live.id,request_id:live.request_id,...(kind==='break'?{body:JSON.stringify({note:'Usage break',break_id:1,request_ids:[live.request_id]})}:{})});
    assert.deepEqual([sent.state,on.sends.length],['delivered',1],`${kind}: ${JSON.stringify(sent)}`);
    assert.equal(on.wake.status().ledger.continue.owner_24h.used,1,`${kind} is one charged start`);
  }
});

test('human-only questions stay in the inbox even with the clarification budget enabled', async t => {
  const f=fixture(t,{clarify:true});
  for(const purpose of ['human_decision','authentication','tool_permission']) {
    const human=f.job('blocker');
    human.body=JSON.stringify({note:'Inert owner decision',purpose});
    const out=await f.send(human);
    assert.deepEqual([out.state,out.reason,f.sends.length],['suppressed','inbox_only:human_question',0]);
    assert.equal(f.effect(human),undefined);
  }
  assert.equal((await f.send(f.job('blocker'))).state,'delivered','ordinary opt-in clarification remains allowed');
  assert.equal(f.sends.length,1);
});
// R-156 (v3:64): no paired installation refuses a T3 start even with the owner's switch on: fail closed, nothing is sent.
test('R-156 a T3 start with no paired installation is refused with installation_missing and nothing is sent', async t => {
  const f=fixture(t,{paired:false});
  const out=await f.send(f.job());
  assert.deepEqual([out.state,out.reason,out.sendStarted],['suppressed','inbox_only:installation_missing',false],JSON.stringify(out));
  assert.equal(f.sends.length,0); assert.equal(f.db.prepare('SELECT count(*) n FROM w2_effects').get().n,0);
});

for(const [label,mutate,expected] of [
  ['operator paused after admission',f=>{f.t3.paused=true;},'pending'],
  ['attempt changed after admission',f=>{f.t3.current=false;},'pending'],
  ['revision changed after admission',(f,item)=>{f.rows.get(item.request_id).revision++;},'pending'],
  ['report body changed after admission',(f,item)=>{f.rows.get(item.request_id).report.summary='updated fixture';},'pending'],
  ['binding changed after admission',(f,item)=>{f.rows.get(item.request_id).environment_id='other-fixture';},'suppressed'],
]) test('transport fence keeps the result when '+label,async t=>{
  const f=fixture(t),item=f.job();
  f.t3.cut=()=>mutate(f,item);
  const result=await f.send(item);
  assert.equal(result.state,expected);
  assert.equal(result.sendStarted,false);
  assert.equal(f.sends.length,0);
  assert.notEqual(f.effect(item).state,'host_accepted');
});

test('transport fence requires affirmative local frame proof and qualified settlement',async t=>{
  const f=fixture(t),item=f.job();
  f.t3.cut=()=>{f.t3.paused=true;f.t3.failSettle=1;};
  assert.equal((await f.send(item)).state,'uncertain');
  assert.equal(f.sends.length,0);
  const other=fixture(t),job=other.job();
  other.t3.fail=Object.assign(new Error('synthetic diagnostic'),{code:'T3_DISPATCH_FENCE_REFUSED'});
  assert.equal((await other.send(job)).state,'uncertain');
  assert.equal(other.effect(job).state,'uncertain');
});

test('transport fence checks again at fake socket open without handing off a frame',async t=>{
  const original=globalThis.WebSocket;
  const frames=[];
  class FixtureSocket extends EventTarget {
    constructor(){super(); queueMicrotask(()=>this.dispatchEvent(new Event('open')));}
    send(frame){frames.push(frame);this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({_tag:'Exit',requestId:'1',exit:{_tag:'Success',value:{}}})}));}
    close(){this.dispatchEvent(new Event('close'));}
  }
  globalThis.WebSocket=FixtureSocket;
  t.after(()=>{globalThis.WebSocket=original;});
  await assert.rejects(transport.rpcRequest('ws://fixture.invalid/','fixture',{}, {beforeSend:()=>false}),
    error=>error instanceof transport.T3DispatchFenceRefused);
  assert.deepEqual(frames,[]);
});

test('typed pre-dispatch exhaustion is terminal only with a settled ledger rejection', async t => {
  const f=fixture(t,{authRetryMax:()=>3});
  const item=f.job();
  for(let attempt=0;attempt<3;attempt++) {
    f.t3.fail=new T3PreDispatchError('inert transport did not dispatch');
    const out=await f.send(item,attempt);
    if(attempt<2) {
      assert.equal(out.state,'pending');
      f.w.now+=out.retryInMs;
    } else {
      assert.equal(out.state,'suppressed');
      assert.match(out.reason,/did not accept delivery; retry exhausted/);
    }
  }
  assert.equal(f.effect(item).state,'rejected_before_accept');
  assert.equal(f.sends.length,0);
  const unproved=fixture(t,{authRetryMax:()=>3});
  const other=unproved.job();
  unproved.t3.fail=new T3PreDispatchError('inert transport did not dispatch');
  unproved.t3.failSettle=1;
  const out=await unproved.send(other,2);
  assert.equal(out.state,'uncertain');
  assert.equal(unproved.effect(other).state,'sending');
});

// P2-7 (build-plan slice 5): a pending T3 return (sent, its ACK durable, the W2 settle lost) and unresolved owner
// attention (one unconfirmed alert, one legacy logged receipt) survive a database update -- a copied database with
// every migration and the legacy attention backfill re-run -- under their exact original keys, and neither is sent
// again afterwards.
test('a pending T3 return and unresolved owner attention survive a database update without being sent again', async t => {
  const f=fixture(t,{realAck:true});
  const item=f.job();
  f.t3.failSettle=1; // T3 took the command and the ACK is durable, but the W2 settle write was lost
  assert.equal((await f.send(item)).state,'pending');
  assert.equal(f.sends.length,1); assert.equal(f.effect(item).state,'sending');
  const t3Key=f.effect(item).effect_key;
  // Unresolved owner attention: the alert send is unconfirmed, so its effect stays uncertain under its exact key.
  bindOwnerAttention(f.db,f.effects,THREAD);
  let alertSends=0;
  const attention=(db,effects)=>ownerAttention({db,threadId:THREAD,effects,transact:f.tx,
    send:async()=>{ alertSends++; throw new Error('fixture: acceptance unconfirmed'); },
    sanitize:(title,text)=>({title,message:text}),log:()=>{},stamp:()=>new Date(f.w.now).toISOString(),
    ledger:{send:async()=>true}});
  const alert=await attention(f.db,f.effects).alertResult('Fixture','unresolved','fixture-condition-1');
  assert.deepEqual([alert.ok,alert.disposition,alertSends],[false,'uncertain',1]);
  const attentionRow=f.db.prepare("SELECT * FROM w2_effects WHERE action_kind='attention' AND event_id='fixture-condition-1'").get();
  assert.equal(attentionRow.state,'uncertain');
  // A legacy logged receipt in the old schema, not yet folded into the ledger.
  f.db.exec('CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT)');
  f.db.prepare('INSERT INTO bridge_state VALUES(?,?)').run('attention:receipt:legacy-1',
    JSON.stringify({condition:'fixture-legacy-condition',state:'logged',at:new Date(f.w.now).toISOString()}));
  // The update: copy the database, reopen the copy, re-run every migration and the legacy backfill.
  const dir=mkdtempSync(join(tmpdir(),'w2-p2-7-update-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const copyFile=join(dir,'updated.sqlite');
  f.db.exec(`VACUUM INTO '${copyFile}'`);
  const copy=new DatabaseSync(copyFile); t.after(()=>copy.close());
  for(const m of [migrateW2OwnerPolicy,migrateW2Installation,migrateW2Effects,migrateW2HostReceipt]) m(copy);
  assert.equal(backfillAttentionReceipts(copy,f.w.now),1,'the legacy receipt is mapped once');
  assert.equal(backfillAttentionReceipts(copy,f.w.now),0,'and never mapped twice');
  const copiedT3=copy.prepare('SELECT * FROM w2_effects WHERE effect_key=?').get(t3Key);
  assert.deepEqual([copiedT3.state,copiedT3.event_id,copiedT3.request_id],['sending',item.id,item.request_id],
    'the pending T3 return keeps its exact key and state through the update');
  const copiedAttention=copy.prepare('SELECT * FROM w2_effects WHERE effect_key=?').get(attentionRow.effect_key);
  assert.deepEqual([copiedAttention.state,copiedAttention.event_id],['uncertain','fixture-condition-1']);
  const legacy=copy.prepare("SELECT * FROM w2_effects WHERE action_kind='attention' AND event_id='fixture-legacy-condition'").get();
  assert.deepEqual([legacy.state,legacy.reason],['uncertain','legacy_logged_unconfirmed'],
    'a logged legacy alert is unresolved after cutover, never assumed sent');
  // Neither unresolved attention item is sent again on the updated database.
  const copyEffects=createW2Effects({db:copy,clock:()=>f.w.now,wallClock:()=>f.w.now,rootOf:id=>id,readyOf:()=>f.w.now});
  const copyTx=fn=>{ copy.exec('BEGIN IMMEDIATE'); try { const out=fn(); copy.exec('COMMIT'); return out; } catch(e) { copy.exec('ROLLBACK'); throw e; } };
  const updated=ownerAttention({db:copy,threadId:THREAD,effects:copyEffects,transact:copyTx,
    send:async()=>{ alertSends++; throw new Error('must not send'); },
    sanitize:(title,text)=>({title,message:text}),log:()=>{},stamp:()=>new Date(f.w.now).toISOString(),
    ledger:{send:async()=>true}});
  for(const [key,disposition] of [['fixture-condition-1','uncertain'],
      ['fixture-legacy-condition','refused:occurrence_route_switch_refused']]) {
    const again=await updated.alertResult('Fixture','unresolved',key);
    assert.deepEqual([again.ok,again.disposition],[false,disposition],key);
  }
  assert.equal(alertSends,1,'no attention alert was sent again after the update');
  // The bridge starts again on the updated copy. The pending T3 return reconciles there from its durable ACK, with no second
  // send. The database from before the update is not touched, so the outcome can only come from the copy.
  f.stopAck();
  const g=fixture(t,{realAck:true,updated:{db:copy,from:f}});
  g.tx(()=>reconcileAfterRestart(g.db,g.effects));
  assert.equal(g.effect(item).state,'uncertain');
  assert.equal((await g.destination.reconcilePositiveAck(item,g.rows.get(item.request_id))).state,'confirmed');
  assert.equal((await g.send(item)).state,'delivered');
  assert.equal(g.sends.length,1,'the T3 return was not sent again');
  assert.equal(g.effect(item).effect_key,t3Key,'under its original exact key');
  assert.equal(f.effect(item).state,'sending','the database from before the update was not used');
  // The copy is a working bridge, not one that refuses every start: a new result still goes out, once.
  const next=g.job();
  assert.equal((await g.send(next)).state,'delivered');
  assert.equal(g.sends.length,2);
});
