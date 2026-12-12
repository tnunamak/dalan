// Store-level checks for step 1 deadlines: which claims can show a start, which lanes count as busy, and when a woken
// job stops being owed a pickup.
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';

const SHA='a'.repeat(40),OTHER='b'.repeat(40),at='2026-12-01T00:00:00.000Z';
async function withStore(run) {
  const root=await mkdtemp(path.join(os.tmpdir(),'dalan-deadline-store-'));
  const store=new Store(path.join(root,'bridge.db'),{now:()=>Date.parse(at)});
  try { await run(store); } finally { store.db.close(); await rm(root,{recursive:true,force:true}); }
}
const queue=(store,id,inputs=[])=>store.submit({schema_version:1,request_id:id,brief:'fixture queued work',inputs,expected_output:'report',
  ...(inputs.length?{execution_scope:'read-only'}:{})},{mode:'none'},null,'owner');

test('a start is observable only for a job that can have a workspace: one pinned input, with workspace reads on',()=>withStore(store=>{
  store.workspaceReads=()=>true;
  const observable=(id,inputs)=>{
    store.inTransaction(()=>store.openStartDeadline({request_id:id,payload:JSON.stringify({execution_scope:'read-only',inputs})},'dot','claim-'+id,at));
    return store.db.prepare('SELECT observable FROM start_deadlines WHERE claim_id=?').get('claim-'+id).observable;
  };
  assert.equal(observable('one-pinned',[{github_repo:'o/r',base_sha:SHA}]),1);
  assert.equal(observable('two-pinned',[{github_repo:'o/r',base_sha:SHA},{github_repo:'o/s',base_sha:OTHER}]),0);
  assert.equal(observable('short-sha',[{github_repo:'o/r',base_sha:'main'}]),0);
  assert.equal(observable('no-input',[]),0);
  store.workspaceReads=()=>false;
  assert.equal(observable('reads-off',[{github_repo:'o/r',base_sha:SHA}]),0);
}));

test('a lane held by a job whose start cannot be observed counts as busy, so the pickup clock pauses',()=>withStore(store=>{
  queue(store,'held-job-01');
  store.workspaceReads=()=>true;
  store.deadlineCapacity=()=>({state:'known',free_lanes:0,lane_capacity:1,scope:'worker'});
  const claimed=store.claim('held-job-01','dot','fixture-subject',1,null,'dot');
  assert.ok(claimed?.claim_id??claimed?.claim?.claim_id,'claimed');
  const start=store.db.prepare("SELECT observable,started_at FROM start_deadlines WHERE request_id='held-job-01'").get();
  assert.equal(start.observable,0);
  assert.equal(start.started_at,null);
  assert.equal(store.allDeadlineLanesStarted('dot'),true);
  store.db.prepare("UPDATE start_deadlines SET observable=1 WHERE request_id='held-job-01'").run();
  assert.equal(store.allDeadlineLanesStarted('dot'),false,'an observable claim that has not started keeps the clock running');
}));

test('a woken job that stops being eligible closes its pickup deadline; an eligible one stays open',()=>withStore(store=>{
  queue(store,'eligible-job-01');queue(store,'blocked-job-01');
  const target=id=>store.db.prepare('SELECT target_worker FROM assignments WHERE request_id=?').get(id).target_worker;
  const open=store.db.prepare(`INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms) VALUES(?,?,?,?,?,?)`);
  open.run('eligible-job-01',target('eligible-job-01'),'wake-1','known',at,180000);
  open.run('blocked-job-01',target('blocked-job-01'),'wake-1','known',at,180000);
  store.deadlineEligibleJobs=()=>[{request_id:'eligible-job-01'}];
  store.sweepDispatchDeadlines();
  const reason=id=>store.db.prepare('SELECT closed_reason FROM pickup_deadlines WHERE request_id=?').get(id).closed_reason;
  assert.equal(reason('blocked-job-01'),'not_eligible');
  assert.equal(reason('eligible-job-01'),null);
}));

test('the status age of a pickup deadline leaves out time paused while every lane held started work',()=>withStore(store=>{
  queue(store,'paused-job-01');
  const opened=new Date(Date.parse(at)-100000).toISOString(),pausedSince=new Date(Date.parse(at)-40000).toISOString();
  store.db.prepare(`INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms,paused_ms,paused_since) VALUES(?,?,?,?,?,?,?,?)`)
    .run('paused-job-01','dot','wake-1','known',opened,180000,10000,pausedSince);
  const [row]=store.dispatchObligations();
  assert.equal(row.age_ms,50000);
}));

test('only an accepted wake opens a pickup deadline; a refused or uncertain wake opens none',()=>withStore(store=>{
  store.deadlineCapacity=()=>({state:'known',free_lanes:1,lane_capacity:1,scope:'worker'});
  queue(store,'wake-fault-01');
  let n=0;
  const attempt=state=>{
    const id='wake-fault-sub-'+(++n);
    store.subscribe(id,'https://subscriber.invalid/'+id,['fixture','signature',n].join('-'),new Date(Date.parse(at)+86_400_000).toISOString());
    const next=store.due().find(row=>row.kind==='event'&&row.subscription_id===id);
    assert.ok(next,'a queue wake exists for '+id);
    const started=store.startAttempt(next.id,null);
    store.finishAttempt(next.id,started.attempt_id,state,'fixture '+state);
    return store.db.prepare("SELECT count(*) n FROM pickup_deadlines WHERE request_id='wake-fault-01'").get().n;
  };
  assert.equal(attempt('failed'),0);
  assert.equal(attempt('uncertain'),0);
  assert.equal(attempt('delivered'),1);
}));

test('a progress note does not meet a start deadline; a read of the job\'s workspace does',()=>withStore(store=>{
  store.workspaceReads=()=>true;
  queue(store,'start-fault-01',[{github_repo:'o/r',base_sha:SHA}]);
  const claimed=store.claim('start-fault-01','dot','fixture-subject',1,null,'dot');
  const claimId=claimed?.claim_id??claimed?.claim?.claim_id;
  const started=()=>store.db.prepare("SELECT observable,started_at FROM start_deadlines WHERE request_id='start-fault-01'").get();
  assert.equal(started().observable,1);
  store.progress('start-fault-01',claimId,'looking at it','fixture-subject',false,'dot');
  store.recordToolActivity('start-fault-01','fixture-subject','dot','get',{workspace:false,startedWork:false,claimId});
  assert.equal(started().started_at,null);
  store.recordToolActivity('start-fault-01','fixture-subject','dot','read_file',{workspace:true,startedWork:true,claimId});
  assert.equal(started().started_at,at);
}));

test('a claim made before start deadlines existed holds its lane, and status leaves out a deadline a sweep would close',()=>withStore(store=>{
  queue(store,'upgrade-held-01');queue(store,'status-blocked-01');
  store.deadlineCapacity=()=>({state:'known',free_lanes:0,lane_capacity:1,scope:'worker'});
  store.claim('upgrade-held-01','dot','fixture-subject',1,null,'dot');
  store.db.prepare("DELETE FROM start_deadlines WHERE request_id='upgrade-held-01'").run();
  assert.equal(store.allDeadlineLanesStarted('dot'),true,'a claim with no start row does not keep the clock running');
  store.db.prepare(`INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms) VALUES(?,?,?,?,?,?)`)
    .run('status-blocked-01','dot','wake-1','known',at,180000);
  store.deadlineEligibleJobs=()=>[];
  assert.deepEqual(store.dispatchObligations(),[]);
}));
