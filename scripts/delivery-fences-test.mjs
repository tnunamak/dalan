import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as workspace from '../src/workspace.mjs';
import { Store, UNCERTAIN_DELIVERY_MAX_AGE_MS } from '../src/store.mjs';

const payload=id=>({schema_version:1,request_id:id,brief:'delivery fence fixture',inputs:[],expected_output:'result',execution_scope:'read-only'});
function fixture() {
  let now=Date.parse('2026-10-27T12:00:00Z');
  const store=new Store(':memory:',{now:()=>now,capacity:2});
  return {store,advance:ms=>{now+=ms;},submit:id=>store.submit(payload(id),{mode:'none'},null,'fixture-owner')};
}
function unknown(store,id) {
  const at=new Date(store.nowMs()-UNCERTAIN_DELIVERY_MAX_AGE_MS).toISOString(),notice=`notice_${id}`;
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,state,created_at,attempt_started_at,attempt_id) VALUES(?,'blocker',?,'uncertain',?,?,'fixture-attempt')").run(notice,id,at,at);
  return notice;
}
function release(store,id) {
  const notice=unknown(store,id);
  assert.equal(store.uncertainDeliveries(id),1);
  assert.equal(store.releaseAgedUncertain([notice]).length,1);
  assert.equal(store.uncertainDeliveries(id),1,'terminal unknown still holds new claim epochs');
  assert.equal(store.get(id).delivery.find(n=>n.id===notice).state,'uncertain_terminal');
}
function capture(store,notice) {
  const n=store.db.prepare('SELECT * FROM notifications WHERE id=?').get(notice),a=store.get(n.request_id);
  return {attemptId:n.attempt_id,attemptStartedAt:n.attempt_started_at,body:n.body,argv:n.argv,threadId:a.thread_id,environmentId:a.environment_id,targetWorker:a.target_worker,assignmentStatus:a.status,deliveryMode:a.delivery_mode,reportSnapshot:JSON.stringify(a.report?{outcome:a.report.outcome,summary:a.report.summary,result:a.report.result}:null)};
}

{
  const {store:s,submit}=fixture();
  try {
    submit('null_fences');const notice=unknown(s,'null_fences');
    const before=capture(s,notice);
    assert.equal(s.reconciled(notice,'uncertain','matching quiet binding',before),true,'unchanged quiet delivery binding must reconcile');
    for(const [table,column,absent,value] of [
      ['notifications','attempt_id',null,'new-attempt'],
      ['assignments','thread_id','','new-thread'],
      ['assignments','environment_id','','new-environment']
    ]) {
      const key=table==='assignments'?'request_id':'id',id=table==='assignments'?'null_fences':notice;
      const original=s.db.prepare(`SELECT ${column} value FROM ${table} WHERE ${key}=?`).get(id).value;
      for(const [initial,next] of [[absent,value],[value,absent]]) {
        s.db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${key}=?`).run(initial,id);
        const fence=capture(s,notice);
        s.db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${key}=?`).run(next,id);
        const state=s.db.prepare('SELECT state,last_reconciled_at,next_at FROM notifications WHERE id=?').get(notice);
        assert.equal(s.reconciled(notice,'delivered','stale observation',fence),false,`${column} NULL/value transition must fence the old result`);
        assert.deepEqual(s.db.prepare('SELECT state,last_reconciled_at,next_at FROM notifications WHERE id=?').get(notice),state,'stale result changed state or observation clocks');
      }
      s.db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${key}=?`).run(original,id);
    }
    assert.equal(s.reconciled(notice,'delivered','invalid captured worker',{...before,targetWorker:null}),false,'NULL captured worker cannot bypass the required worker binding');
    console.log('PASS matching quiet NULL binding and actual NULL/value transition fences leave state and clocks unchanged');
  } finally {s.db.close();}
}
{
  const {store:s,submit}=fixture();
  try {
    submit('cancel_uncertain');
    unknown(s,'cancel_uncertain');
    assert.throws(()=>s.cancel('cancel_uncertain','owner cancelled'),/uncertain_delivery/,
      'cancellation must not race a result whose delivery may already have reached its receiver');
    assert.equal(s.get('cancel_uncertain').status,'queued');
  } finally {s.db.close();}
}
{
  const {store:s,submit,advance}=fixture();
  try {
    submit('live_fences');const claim=s.claim('live_fences','holder','owner',2,null,'dot','original-run');
    release(s,'live_fences');
    assert.throws(()=>s.claim('live_fences','rival','owner',2,null,'dot','other-run'),/claim_busy/,'release bypassed the active acquisition fence');
    assert.throws(()=>s.claim('live_fences','rival','owner',2,null,'other-worker','other-run'),/assignment not found|invalid claim/,'release bypassed the worker fence');
    assert.throws(()=>s.finish('live_fences',claim.claim_id,'completed','x','x','foreign',null,'dot'),/invalid claim/,'release bypassed the subject fence');
    assert.throws(()=>s.progress('live_fences','claim_old','x','owner',false,'dot'),/claim_superseded|invalid claim/,'release bypassed the claim ID fence');
    s.db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at) VALUES('check_fixture','live_fences',?,'default','','running',?)").run(claim.claim_id,s.stamp());
    advance(120000);
    assert.throws(()=>s.claim('live_fences','rival','owner',2,null,'dot','other-run'),/claim_busy/,'release bypassed the running-check idle exclusion');
    assert.equal(s.claim('live_fences','holder','owner',2,null,'dot','original-run').claim_id,claim.claim_id);
    assert.equal(s.get('live_fences').claim.epoch,1);
    assert.equal(s.get('live_fences').status,'claimed');
    console.log('PASS terminal delivery release retains active acquisition, worker, subject, claim ID and running-check fences');
  } finally {s.db.close();}
}
{
  const {store:s,submit}=fixture();
  try {
    for(const id of ['capacity_a','capacity_b','capacity_c'])submit(id);
    const first=s.claim('capacity_a','holder','owner',2,null,'dot','run-a');s.claim('capacity_b','holder','owner',2,null,'dot','run-b');
    release(s,'capacity_a');
    assert.equal(s.activeClaims('owner','dot').length,2);
    assert.throws(()=>s.claim('capacity_c','holder','owner',2,null,'dot','run-c'),/capacity_full/,'delivery release freed a capacity slot');
    assert.equal(s.progress('capacity_a',first.claim_id,'still valid','owner',false,'dot').recorded,true);
    console.log('PASS terminal delivery release neither frees capacity nor cancels healthy work');
  } finally {s.db.close();}
}
{
  const {store:s,submit,advance}=fixture();
  try {
    submit('lease_fences');const old=s.claim('lease_fences','holder','owner',2,null,'dot','run-old');
    release(s,'lease_fences');advance(s.limits.leaseMs);
    assert.throws(()=>s.progress('lease_fences',old.claim_id,'late','owner',false,'dot'),/lease_expired/,'delivery release extended the old lease');
    assert.throws(()=>s.claim('lease_fences','new-holder','new-owner',2,null,'dot','run-new'),/uncertain_delivery/);
    const notice=s.uncertainOne('lease_fences');
    assert.equal(s.reconciled(notice.id,'delivered','matching positive fixture receipt',capture(s,notice.id)),true);
    const next=s.claim('lease_fences','new-holder','new-owner',2,null,'dot','run-new');
    assert.equal(next.epoch,2);assert.notEqual(next.claim_id,old.claim_id);
    assert.throws(()=>s.finish('lease_fences',old.claim_id,'completed','stale','stale','owner',null,'dot'),/claim_superseded|invalid claim/,'delivery release revived an old epoch');
    const receipt=s.finish('lease_fences',next.claim_id,'completed','done','done','new-owner',null,'dot');
    assert.equal(s.finish('lease_fences',next.claim_id,'completed','done','done','new-owner',null,'dot').receipt_id,receipt.receipt_id);
    assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id='lease_fences' AND type='completed'").get().n,1);
    console.log('PASS terminal delivery release retains lease expiry, takeover epoch fencing and completion idempotency');
  } finally {s.db.close();}
}
// W2b-49 (v3 W6 P1-6): once a delivery attempt ends unknown, that notice is never sent again or moved to another route:
// not retried, not replaced by a worker wake, and the age policy adds no notice for it. Only a matching positive receipt
// settles it. Scope: this fences the unknown notice itself. A later, different event for the same job (a new blocker or
// the result when the job finishes) is its own notice on the owner's route and is not held by this one.
for(const state of ['uncertain','uncertain_terminal']) {
  const {store:s,advance}=fixture();
  try {
    const id=`p16_${state}`;
    s.submit(payload(id),{mode:'t3',threadId:'fixture-thread'},'fixture-environment','owner');
    const notice=state==='uncertain_terminal'?(release(s,id),`notice_${id}`):unknown(s,id);
    const rows=()=>JSON.stringify(s.db.prepare('SELECT id,kind,state,attempts,attempt_id,subscription_id FROM notifications ORDER BY id').all());
    const settled=rows();
    const nothingSent=why=>{
      assert.equal(rows(),settled,why);
      assert.equal(s.due().some(n=>n.request_id===id),false,`${why}: the notice is due again`);
      assert.equal(s.startAttempt(notice,null),null,`${why}: the notice started a new attempt`);
      assert.equal(rows(),settled,`${why}: a refused start changed a row`);
    };
    nothingSent(`${state} notice`);
    // A worker connecting later is not woken for a job whose result delivery is unknown.
    s.subscribe('p16_sub','http://127.0.0.1/hook','p16-secret',new Date(s.nowMs()+3600000).toISOString(),'owner','dot');
    assert.equal(s.rewakeCandidates('p16_sub').some(x=>x.request_id===id),false,`${state}: re-wake names the job`);
    advance(s.limits.rewakeWindowMs??600000);
    assert.equal(s.reannounceQueued().announced,0);
    nothingSent(`${state} after subscribe and re-wake tick`);
    // Reconciliation without proof, and the age policy with its owner alert, add no notice and send nothing.
    assert.equal(s.reconciled(notice,'uncertain','no proof',capture(s,notice)),true);
    advance(UNCERTAIN_DELIVERY_MAX_AGE_MS+1000);
    s.releaseAgedUncertain([notice]);
    const after=JSON.parse(rows());
    assert.deepEqual(after.map(n=>n.id),JSON.parse(settled).map(n=>n.id),`${state}: the age policy created a notice`);
    assert.equal(after.some(n=>['pending','failed','sending'].includes(n.state)),false,`${state}: a notice became sendable`);
    assert.equal(s.due().some(n=>n.request_id===id),false);
    // The owner hears about it once, as an alert row that carries no result and is not a notice.
    const alert=s.db.prepare('SELECT request_id,reason FROM uncertain_delivery_alerts WHERE notification_id=?').get(notice);
    assert.equal(alert?.request_id,id,`${state}: the age policy wrote no owner alert`);
    console.log(`PASS ${state} delivery of an unknown notice is never re-sent, re-woken or moved to another route`);
  } finally {s.db.close();}
}

const server=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
const reconciliation=new Function('store','destinations','log',
  server.slice(server.indexOf('let activeTickObservations=')>=0?server.indexOf('let activeTickObservations='):server.indexOf('let reconciliationFlight='),server.indexOf('let delivering=false;'))+'\nreturn {reconcileRequest,reconcileTick};');
const barrier=()=>{let done;return {promise:new Promise(r=>{done=r;}),done};};

test('manual reconcile only confirms after the real Store CAS accepts the observed row',async t=>{
  const {store,submit}=fixture();
  t.after(()=>store.db.close());
  submit('awaited_manual_reconcile');
  const notice=unknown(store,'awaited_manual_reconcile');
  const entered=barrier(),release=barrier();
  const {reconcileRequest:run}=reconciliation(store,{for:async()=>({reconcile:async()=>{entered.done();await release.promise;return {state:'confirmed',reason:'proof for the observed attempt'};}})},()=>{});
  const pending=run('awaited_manual_reconcile');
  await entered.promise;
  store.db.prepare('UPDATE notifications SET attempt_id=? WHERE id=?').run('successor',notice);
  release.done();
  assert.deepEqual(await pending,[{id:notice,state:'superseded',reason:'delivery changed before the observation was recorded'}]);
  assert.deepEqual({...store.db.prepare('SELECT state,last_reconciled_at FROM notifications WHERE id=?').get(notice)},{state:'uncertain',last_reconciled_at:null});
  assert.deepEqual(await run('awaited_manual_reconcile'),[{id:notice,state:'confirmed',reason:'proof for the observed attempt'}]);
  assert.equal(store.db.prepare('SELECT state FROM notifications WHERE id=?').get(notice).state,'delivered');
});

test('a worker check revalidates claim, granting connection and operation after a fake phase barrier',async()=>{
  let epoch=3,connection='paired',operation=true;
  const row={status:'claimed',execution:'host',assignment:{execution_scope:'implementation'}};
  const store={get:()=>row,assertClaim(id,claim,subject,worker,options) {
    assert.deepEqual([id,claim,subject,worker],['job','claim','person','worker']);
    if(options!==undefined)assert.deepEqual(options,{revive:false});
    return {epoch,connection_id:'paired',worker};
  },assertMutationConnection(id,claim,idOfCaller,options) {
    assert.deepEqual([id,idOfCaller,options],['job','paired',{observeRevocation:false}]);
    if(claim.connection_id!==idOfCaller||connection!==idOfCaller) throw new Error('connection not live');
  }};
  const expected={requestId:'job',claimId:'claim',subject:'person',worker:'worker',epoch:3,connectionId:'paired',
    authorizeOperation:()=>{if(!operation)throw new Error('operation refused');}};
  // The baseline had the same boundary inlined; evaluate only that guard,
  // not the workspace, checker, host service, or any process launch.
  const legacyGuard=()=>{
    const text=readFileSync(new URL('../src/workspace.mjs',import.meta.url),'utf8');
    const start=text.indexOf('      const assertCurrentAuthority=()=>{');
    const end=text.indexOf('\n      };',start);
    assert.ok(start>=0&&end>start);
    return new Function('requestId','claimId','subject','worker','claim',
      text.slice(start,end+9)+'\nreturn assertCurrentAuthority();')
      .call({store},expected.requestId,expected.claimId,expected.subject,expected.worker,{epoch:expected.epoch});
  };
  const check=()=>typeof workspace.assertHostCheckAuthority==='function'
    ?workspace.assertHostCheckAuthority(store,expected):legacyGuard();
  const phase=async gate=>{check();await gate.promise;check();return 'launch';};
  const gate=barrier(), pending=phase(gate);
  connection=null;gate.done();
  await assert.rejects(pending,/connection not live/);
  connection='paired'; operation=false;assert.throws(check,/operation refused/);
  operation=true; epoch++; assert.throws(check,/workspace|claim/i);
  epoch=3;assert.equal(check(),row);
  connection=null;
  assert.equal(workspace.assertHostCheckAuthority(store,{...expected,connectionId:undefined,authorizeOperation:undefined}),row,'internal owner route requires no worker connection');
});

test('manual and tick observation share only the exact notification slot',async t=>{
  const {store,submit}=fixture();
  t.after(()=>store.db.close());
  submit('manual_row'); submit('tick_row');
  const manualNotice=unknown(store,'manual_row'), tickNotice=unknown(store,'tick_row');
  const entered=barrier(), release=barrier(), observed=[], logs=[];
  const {reconcileRequest,reconcileTick}=reconciliation(store,{for:async()=>({
    reconcile:async item=>{
      observed.push('manual:'+item.id);
      if(item.id===manualNotice) {entered.done(); await release.promise;}
      return {state:'confirmed',reason:'fake manual readback'};
    },
    reconcilePositiveAck:async item=>{observed.push('tick:'+item.id);return {state:'ambiguous',reason:'fake tick readback'};},
  })},event=>logs.push(event));
  const manual=reconcileRequest('manual_row'); await entered.promise;
  const tick=reconcileTick(), duplicate=reconcileRequest('manual_row');
  let duplicateResult; duplicate.then(value=>{duplicateResult=value;});
  await new Promise(setImmediate);
  const concurrent=[...observed], dropped=duplicateResult;
  release.done();
  await Promise.all([manual,tick,duplicate]);
  assert.deepEqual(concurrent,['manual:'+manualNotice,'tick:'+tickNotice]);
  assert.equal(dropped?.[0]?.state,'deferred');
  assert.deepEqual(observed,concurrent,'no adapter observes the same notification twice');
  assert.equal(store.db.prepare('SELECT state FROM notifications WHERE id=?').get(tickNotice).state,'uncertain_terminal');
  assert.equal(logs.filter(event=>event.kind==='uncertain_delivery_terminal').length,1);
});

test('tick loses the observation if its pending attempt or cadence changed before settlement',async t=>{
  for(const column of ['attempt_id','last_reconciled_at']) {
    const {store,submit}=fixture(); t.after(()=>store.db.close());
    const id='tick_changed_'+column;
    submit(id);
    const notice=unknown(store,id), entered=barrier(), release=barrier(), logs=[];
    const {reconcileTick}=reconciliation(store,{for:async()=>({
      reconcilePositiveAck:async()=>{entered.done(); await release.promise;return {state:'ambiguous',reason:'old fake observation'};},
    })},event=>logs.push(event));
    const tick=reconcileTick(); await entered.promise;
    const changed=column==='attempt_id'?'synthetic-successor':new Date(store.nowMs()-5000).toISOString();
    store.db.prepare('UPDATE notifications SET '+column+'=? WHERE id=?').run(changed,notice);
    release.done(); await tick;
    const row=store.db.prepare('SELECT * FROM notifications WHERE id=?').get(notice);
    assert.equal(row[column],changed);
    assert.equal(row.state,'uncertain');
    assert.deepEqual(logs,[]);
    assert.equal(store.db.prepare('SELECT 1 FROM uncertain_delivery_alerts WHERE notification_id=?').get(notice),undefined);
  }
});

test('a later tick can observe a newly due row while another notification stays in flight',async t=>{
  const {store,submit}=fixture(); t.after(()=>store.db.close());
  submit('tick_blocked'); submit('tick_independent');
  const first=unknown(store,'tick_blocked'), entered=barrier(), release=barrier(), seen=[];
  const {reconcileTick}=reconciliation(store,{for:async()=>({
    reconcilePositiveAck:async item=>{
      seen.push(item.id);
      if(item.id===first) {entered.done(); await release.promise;}
      return {state:'confirmed',reason:'fake local receipt'};
    },
  })},()=>{});
  const oldTick=reconcileTick(); await entered.promise;
  const independent=unknown(store,'tick_independent'), laterTick=reconcileTick();
  await new Promise(setImmediate);
  const beforeRelease=[...seen];
  release.done();
  await Promise.all([oldTick,laterTick]);
  assert.deepEqual(beforeRelease,[first,independent]);
  assert.deepEqual(seen,[first,independent]);
});
