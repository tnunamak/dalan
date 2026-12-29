// Store-level checks for step 1 deadlines: which claims can show a start, which lanes count as busy, and when a woken
// job stops being owed a pickup.
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {saveWorkCheckpoint} from '../src/work-recovery.mjs';

const SHA='a'.repeat(40),OTHER='b'.repeat(40),at='2026-12-01T00:00:00.000Z';
async function withStore(run) {
  const root=await mkdtemp(path.join(os.tmpdir(),'dalan-deadline-store-'));
  const store=new Store(path.join(root,'bridge.db'),{now:()=>Date.parse(at)});
  try { await run(store); } finally { store.db.close(); await rm(root,{recursive:true,force:true}); }
}
const queue=(store,id,inputs=[])=>store.submit({schema_version:1,request_id:id,brief:'fixture queued work',inputs,expected_output:'report',
  execution_scope:'read-only'},{mode:'none'},null,'owner');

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

test('a database from before the pickup history index gets it on the next open',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'dalan-pickup-index-')),file=path.join(root,'bridge.db');
  const there=store=>Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='pickup_taken_worker'").get());
  let store=new Store(file,{now:()=>Date.parse(at)});
  try {
    store.db.exec('DROP INDEX pickup_taken_worker');store.db.close();
    store=new Store(file,{now:()=>Date.parse(at)});
    assert.ok(there(store));
  } finally { store.db.close(); await rm(root,{recursive:true,force:true}); }
});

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
  assert.equal(store.allDeadlineLanesStarted('dot'),true,'an observable claim that has not started still holds its place; start has a separate deadline');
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

test('two different notes meet the start deadline of a job that its worker does on its own machine; one note, or the same twice, does not',()=>withStore(store=>{
  store.workspaceReads=()=>true;
  const start=(id,execution,...notes)=>{
    queue(store,id,[{github_repo:'o/r',base_sha:SHA}]);
    store.db.prepare('UPDATE assignments SET execution=? WHERE request_id=?').run(execution,id);
    const claimed=store.claim(id,'dot','fixture-subject',6,null,'dot'), claimId=claimed?.claim_id??claimed?.claim?.claim_id;
    for(const [note,blocker=false] of notes) store.progress(id,claimId,note,'fixture-subject',blocker,'dot');
    return store.db.prepare('SELECT started_at FROM start_deadlines WHERE request_id=?').get(id).started_at;
  };
  assert.equal(start('notes-two-01','worker',['taken'],['the repository is cloned']),at);
  assert.equal(start('notes-one-01','worker',['taken']),null);
  assert.equal(start('notes-same-01','worker',['taken'],['taken']),null);
  assert.equal(start('notes-block-01','worker',['taken'],['BLOCKED: no access']),null);
  assert.equal(start('notes-host-01','host',['taken'],['the repository is cloned']),null,'there Dalan sees the work itself');
}));

test('a checkpoint meets the start deadline of a job that its worker does on its own machine, and of no other',()=>withStore(store=>{
  store.workspaceReads=()=>true;
  const start=(id,execution)=>{
    queue(store,id,[{github_repo:'o/r',base_sha:SHA}]);
    store.db.prepare('UPDATE assignments SET execution=? WHERE request_id=?').run(execution,id);
    const claimed=store.claim(id,'dot','fixture-subject',3,null,'dot');
    const claimId=claimed?.claim_id??claimed?.claim?.claim_id;
    store.inTransaction(()=>saveWorkCheckpoint(store,{work:id,claimId,subject:'fixture-subject',worker:'dot',connectionId:null},
      'CHECKPOINT v1: '+JSON.stringify({key:'k1',summary:'the build runs',artifact_ids:[]})));
    return store.db.prepare('SELECT started_at FROM start_deadlines WHERE request_id=?').get(id).started_at;
  };
  assert.equal(start('own-machine-01','worker'),at);
  assert.equal(start('own-machine-02','none'),at);
  assert.equal(start('dalan-machine-01','host'),null);
}));

test('a claim made before start deadlines existed holds its lane',()=>withStore(store=>{
  queue(store,'upgrade-held-01');
  store.deadlineCapacity=()=>({state:'known',free_lanes:0,lane_capacity:1,scope:'worker'});
  store.claim('upgrade-held-01','dot','fixture-subject',1,null,'dot');
  store.db.prepare("DELETE FROM start_deadlines WHERE request_id='upgrade-held-01'").run();
  assert.equal(store.allDeadlineLanesStarted('dot'),true,'a claim with no start row does not keep the clock running');
}));

test('status leaves out a deadline a sweep would close',()=>withStore(store=>{
  queue(store,'status-blocked-01');
  store.db.prepare(`INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms) VALUES(?,?,?,?,?,?)`)
    .run('status-blocked-01','dot','wake-1','known',at,180000);
  store.deadlineEligibleJobs=()=>[];
  assert.deepEqual(store.dispatchObligations(),[]);
}));

const settlementKey='dispatch_deadline_local_observation:v1';
const deadlineFixture=(t,{enabled=true}={})=>{
  let time=Date.parse(at);
  const store=new Store(':memory:',{now:()=>time,observeDispatchDeadlineSettlements:enabled});
  t.after(()=>store.db.close());
  const advance=ms=>{time+=ms;};
  const add=(id,{started=false}={})=>{
    store.db.prepare(`INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms)
      VALUES(?, 'dot', 'fixture-wake', 'known', ?, 1000)`).run(id,store.stamp());
    store.db.prepare(`INSERT INTO start_deadlines(claim_id,request_id,worker,opened_at,bound_ms,observable,started_at)
      VALUES(?, ?, 'dot', ?, 1000, 1, ?)`).run('fixture-claim-'+id,id,store.stamp(),started?store.stamp():null);
  };
  let close=false;
  store.pickupDeadlineClosure=()=>close?'not_eligible':null;
  store.deadlineClaimActive=()=>!close;
  store.allDeadlineLanesStarted=()=>false;
  return {store,advance,add,close:()=>{close=true;}};
};

test('local dispatch observation does not count a heartbeat, lapse or empty reread as closed work',t=>{
  const {store,advance,add,close}=deadlineFixture(t);
  const observation=()=>store.dispatchDeadlineSettlementEvidence();
  assert.deepEqual(observation(),{status:'not_observed'});
  store.sweepDispatchDeadlines();
  assert.equal(observation().pickup_pending,false);
  assert.equal(observation().start_pending,false);
  assert.equal(observation().closure_sequence,0);
  const empty=observation();
  advance(100);
  store.sweepDispatchDeadlines();
  assert.deepEqual(observation(),empty);
  add('a');
  advance(1100);
  store.sweepDispatchDeadlines();
  const lapsed=observation();
  assert.equal(lapsed.qualification,'not_qualified');
  assert.equal(lapsed.pickup_pending,true);
  assert.equal(lapsed.start_pending,true);
  assert.equal(lapsed.closure_sequence,0);
  assert.equal(store.deadlines.lapsedStarts('dot').length,1,'the missed pickup has its own alert and fills no place here');
  advance(1100);
  store.sweepDispatchDeadlines();
  assert.deepEqual(observation(),lapsed);
  close();
  store.sweepDispatchDeadlines();
  const closed=observation();
  assert.equal(closed.closure_sequence,1);
  assert.deepEqual(closed.last_closure,{at:store.stamp(),pickup_closed:1,start_closed:1});
  assert.equal(closed.pickup_pending,false);
  assert.equal(closed.start_pending,false);
  assert.deepEqual(store.deadlines.lapsedStarts('dot'),[]);
  advance(1200);
  store.sweepDispatchDeadlines();
  assert.deepEqual(observation(),closed);
});

test('real Store dispatch close and observation roll back together and have no uncommitted readback',t=>{
  const {store,add,close}=deadlineFixture(t);
  add('rolled');
  store.sweepDispatchDeadlines();
  const before=store.dispatchDeadlineSettlementEvidence();
  close();
  const aborted=new Error('fixture rollback');
  assert.throws(()=>store.inTransaction(()=>{
    store.sweepDispatchDeadlines();
    assert.deepEqual(store.dispatchDeadlineSettlementEvidence(),{status:'unverified_transaction'});
    assert.ok(store.db.prepare("SELECT closed_at FROM pickup_deadlines WHERE request_id='rolled'").get().closed_at);
    throw aborted;
  }),error=>error===aborted);
  assert.equal(store.db.prepare("SELECT closed_at FROM pickup_deadlines WHERE request_id='rolled'").get().closed_at,null);
  assert.deepEqual(store.dispatchDeadlineSettlementEvidence(),before);
  store.sweepDispatchDeadlines();
  assert.equal(store.dispatchDeadlineSettlementEvidence().closure_sequence,1);
});

test('dispatch evidence is opt-in, ignores a closed start already satisfied, and keeps unreadable evidence unknown',t=>{
  const off=deadlineFixture(t,{enabled:false});
  off.add('legacy');
  off.close();
  off.store.sweepDispatchDeadlines();
  assert.equal(off.store.db.prepare("SELECT closed_reason FROM pickup_deadlines WHERE request_id='legacy'").get().closed_reason,'not_eligible');
  assert.deepEqual(off.store.dispatchDeadlineSettlementEvidence(),{status:'disabled'});
  assert.equal(off.store.db.prepare('SELECT 1 FROM bridge_state WHERE key=?').get(settlementKey),undefined);
  const on=deadlineFixture(t);
  on.add('begun',{started:true});
  on.close();
  on.store.sweepDispatchDeadlines();
  assert.deepEqual(on.store.dispatchDeadlineSettlementEvidence().last_closure,
    {at:on.store.stamp(),pickup_closed:1,start_closed:0});
  on.store.db.prepare('UPDATE bridge_state SET value=? WHERE key=?').run('{malformed',settlementKey);
  on.store.sweepDispatchDeadlines();
  assert.deepEqual(on.store.dispatchDeadlineSettlementEvidence(),{status:'unverified'});
});

function milestoneFixture(t,enabled=true) {
  let now=Date.parse(at);
  const store=new Store(':memory:',{now:()=>now,observeDispatchDeadlineSettlements:enabled});
  t.after(()=>store.db.close());
  store.workspaceReads=()=>true;
  store.deadlineCapacity=()=>({state:'known',free_lanes:4,lane_capacity:4,scope:'worker'});
  const tick=()=>{now+=1000;return store.stamp();};
  const enqueue=id=>queue(store,id,[{github_repo:'fixture/example',base_sha:SHA}]);
  const grant=id=>store.claim(id,'dot','fixture-subject',1,null,'dot');
  const work=(id,claimId,options={})=>store.recordToolActivity(id,'fixture-subject','dot','read_file',
    {workspace:true,startedWork:true,claimId,...options});
  const evidence=()=>store.dispatchDeadlineSettlementEvidence();
  const last=stage=>evidence().milestones?.[stage]??null;
  return {store,tick,enqueue,grant,work,evidence,last};
}

test('accepted wake, exact grant and first successful workspace work are separate local observations',t=>{
  const {store,tick,enqueue,grant,work,evidence,last}=milestoneFixture(t);
  const id='milestones-real-entry';
  enqueue(id);
  let n=0;
  const attempt=state=>{
    const subscription='fixture-wake-'+(++n);
    store.subscribe(subscription, 'https://fixture.invalid/'+subscription, 'fictional-fixture-key-'+n,
      new Date(Date.parse(at)+86_400_000).toISOString());
    const wake=store.due().find(row=>row.kind==='event'&&row.subscription_id===subscription);
    assert.ok(wake);
    const active=store.startAttempt(wake.id,null);
    store.finishAttempt(wake.id,active.attempt_id,state,'fixture delivery');
  };
  attempt('failed');
  attempt('uncertain');
  assert.deepEqual(evidence(),{status:'not_observed'});
  const wakeAt=tick();
  attempt('delivered');
  assert.deepEqual(last('pickup_registered'),{sequence:1,at:wakeAt,source:'accepted_wake'});
  assert.equal(last('grant_recorded'),null);
  assert.equal(last('work_started'),null);
  assert.equal(evidence().pickup_pending,true);
  tick();
  attempt('delivered');
  assert.deepEqual(last('pickup_registered'),{sequence:1,at:wakeAt,source:'accepted_wake'});
  const grantAt=tick();
  const first=grant(id);
  const claimId=first?.claim_id??first?.claim?.claim_id;
  assert.ok(claimId);
  assert.deepEqual(last('grant_recorded'),{sequence:1,at:grantAt,source:'claim_grant'});
  assert.equal(last('work_started'),null);
  assert.equal(evidence().pickup_pending,false);
  assert.equal(evidence().start_pending,true);
  store.recordToolActivity(id,'fixture-subject','dot','get',{claimId,workspace:false,startedWork:false});
  work(id,'different-id');
  work(id,claimId,{error:'fictional read failure'});
  assert.equal(last('work_started'),null);
  const startedAt=tick();
  work(id,claimId);
  assert.deepEqual(last('work_started'),{sequence:1,at:startedAt,source:'workspace_work'});
  assert.equal(evidence().start_pending,false);
  tick();
  work(id,claimId);
  assert.deepEqual(last('work_started'),{sequence:1,at:startedAt,source:'workspace_work'});
  assert.equal(evidence().closure_sequence,0);
  assert.equal(evidence().qualification,'not_qualified');
});

test('real Store claim and start provenance cannot escape rollback or replay an already recorded start',t=>{
  const {store,tick,enqueue,grant,work,evidence,last}=milestoneFixture(t);
  const id='milestones-rollback';
  enqueue(id);
  const rollback=new Error('rollback fixture');
  assert.throws(()=>store.inTransaction(()=>{
    const result=store.claimInTransaction(id,'dot','fixture-subject',1,null,'dot');
    assert.ok(result?.claim_id??result?.claim?.claim_id);
    assert.deepEqual(evidence(),{status:'unverified_transaction'});
    throw rollback;
  }),error=>error===rollback);
  assert.deepEqual(evidence(),{status:'not_observed'});
  const accepted=grant(id);
  const claimId=accepted?.claim_id??accepted?.claim?.claim_id;
  assert.ok(claimId);
  assert.equal(last('grant_recorded')?.sequence,1);
  tick();
  assert.throws(()=>store.inTransaction(()=>{
    work(id,claimId);
    assert.deepEqual(evidence(),{status:'unverified_transaction'});
    throw rollback;
  }),error=>error===rollback);
  assert.equal(last('work_started'),null);
  assert.equal(evidence().start_pending,true);
  store.recordCheckLaunchForDeadline(id,'different-id','dot');
  assert.equal(last('work_started'),null);
  const launchAt=tick();
  store.recordCheckLaunchForDeadline(id,claimId,'dot');
  assert.deepEqual(last('work_started'),{sequence:1,at:launchAt,source:'registered_check_launch'});
  assert.equal(evidence().start_pending,false);
  tick();
  work(id,claimId);
  store.recordCheckLaunchForDeadline(id,claimId,'dot');
  assert.deepEqual(last('work_started'),{sequence:1,at:launchAt,source:'registered_check_launch'});
});

test('legacy snapshot upgrades in place only when opt-in, with no default milestone authority',t=>{
  const off=milestoneFixture(t,false);
  off.enqueue('milestone-disabled');
  const c=off.grant('milestone-disabled');
  const id=c?.claim_id??c?.claim?.claim_id;
  assert.ok(id);
  off.work('milestone-disabled',id);
  assert.deepEqual(off.evidence(),{status:'disabled'});
  assert.equal(off.store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(settlementKey),undefined);
  const on=milestoneFixture(t);
  const expected={observed_at:at,closure_sequence:0,pickup_pending:false,start_pending:false,last_closure:null};
  on.store.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)').run(settlementKey,JSON.stringify(expected));
  const existing=on.evidence();
  assert.deepEqual(existing,{status:'local_observation',qualification:'not_qualified',...expected});
  on.enqueue('milestone-upgrade');
  on.grant('milestone-upgrade');
  assert.equal(on.last('grant_recorded')?.sequence,1);
  assert.equal(on.last('work_started'),null);
  assert.equal(on.evidence().closure_sequence,0);
});

const offsetStamp=(ms)=>new Date(Date.parse(at)+ms).toISOString();
function dispatchRoundFixture(t,{enabled=true,now=()=>Date.parse(at)+60_000}={}) {
  const store=new Store(':memory:',{now,observeDispatchDeadlineSettlements:enabled});
  t.after(()=>store.db.close());
  const pickup=(id,{worker='dot',opened=0,lapse=1000,closed=null}={})=>store.db.prepare(
    `INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms,lapsed_at,closed_at)
       VALUES(?,?,?,'known',?,1000,?,?)`).run(id,worker,'fixture-'+id,offsetStamp(opened),
       lapse===null?null:offsetStamp(lapse),closed===null?null:offsetStamp(closed)).lastInsertRowid;
  const start=(id,{worker='dot',opened=0,lapse=1000,closed=null,started=null,observable=1}={})=>store.db.prepare(
    `INSERT INTO start_deadlines(claim_id,request_id,worker,opened_at,bound_ms,observable,started_at,lapsed_at,closed_at)
       VALUES(?,?,?,?,1000,?,?,?,?)`).run('stage-'+id,id,worker,offsetStamp(opened),observable,
       started===null?null:offsetStamp(started),lapse===null?null:offsetStamp(lapse),closed===null?null:offsetStamp(closed));
  const select=(limit=2,cutoff=3000,worker='dot')=>store.dispatchDeadlineRoundCandidates({worker,limit,cutoff:offsetStamp(cutoff)});
  return {store,pickup,start,select};
}
test('Store dispatch round selects one bounded deterministic recorded prefix, not expiry or work authority',t=>{
  const {store,pickup,start,select}=dispatchRoundFixture(t);
  const a=pickup('first-by-row-id');
  const b=pickup('second-by-row-id');
  start('same-clock');
  pickup('later',{lapse:2000});
  for(let n=0;n<32;n++) pickup('backlog-'+n,{lapse:2500+n});
  pickup('later-cutoff',{lapse:3001});
  pickup('not-yet-recorded',{lapse:null});
  pickup('closed-pickup',{closed:2200});
  start('closed-start',{closed:2000});
  start('began',{started:1900});
  start('unobservable',{observable:0});
  pickup('different-worker',{worker:'unconfigured'});
  const oldest=select(2);
  assert.equal(oldest.status,'local_candidates');
  assert.equal(oldest.qualification,'not_qualified');
  assert.equal(oldest.basis,'recorded_legacy_lapse');
  assert.equal(oldest.more,true);
  assert.deepEqual(oldest.items.map(({kind,request_id,pickup_id})=>[kind,request_id,pickup_id]),
    [['pickup','first-by-row-id',a],['pickup','second-by-row-id',b]]);
  assert.deepEqual(select(2),oldest);
  const mixed=select(4,2000);
  assert.equal(mixed.more,false);
  assert.deepEqual(mixed.items.map(({kind,request_id})=>[kind,request_id]),
    [['pickup','first-by-row-id'],['pickup','second-by-row-id'],['start','same-clock'],['pickup','later']]);
  assert.equal(mixed.items[2].claim_id,'stage-same-clock');
  assert.deepEqual(select(2,999).items,[]);
  assert.deepEqual(store.dispatchDeadlineSettlementEvidence(),{status:'not_observed'});
  assert.equal(store.db.prepare('SELECT count(*) n FROM pickup_deadlines WHERE closed_at IS NOT NULL').get().n,1);
});
test('Store dispatch round fails closed for invalid input or a caller-owned transaction',t=>{
  const {store,pickup,select}=dispatchRoundFixture(t);
  assert.deepEqual(select(1,2500,'unconfigured'),{status:'unverified_scope'});
  for(const limit of [0,65,Infinity,1.5,'1']) assert.deepEqual(select(limit),{status:'unverified_bounds'});
  assert.deepEqual(select(1,60_001),{status:'unverified_bounds'});
  assert.deepEqual(store.dispatchDeadlineRoundCandidates({worker:'dot',limit:1,cutoff:'2026-12-01'}),{status:'unverified_bounds'});
  const aborted=new Error('real transaction rollback');
  assert.throws(()=>store.inTransaction(()=>{
    pickup('discarded');
    assert.deepEqual(select(),{status:'unverified_transaction'});
    throw aborted;
  }),error=>error===aborted);
  assert.deepEqual(select().items,[]);
  assert.equal(select().more,false);
  pickup('committed');
  assert.deepEqual(select().items.map(({request_id})=>request_id),['committed']);
});
test('Store dispatch round is default-off and does not skip over an unreadable stored candidate',t=>{
  const off=dispatchRoundFixture(t,{enabled:false});
  off.pickup('not-enabled');
  assert.deepEqual(off.select(),{status:'disabled'});
  assert.equal(off.store.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('pickup_lapsed_round','start_lapsed_round')").get().n,0);
  const on=dispatchRoundFixture(t);
  on.pickup('ambiguous-envelope');
  on.pickup('valid-second',{lapse:1500});
  on.store.db.prepare("UPDATE pickup_deadlines SET opened_at='unreadable' WHERE request_id='ambiguous-envelope'").run();
  assert.deepEqual(on.select(),{status:'unverified_storage'});
  assert.equal(on.store.db.prepare("SELECT count(*) n FROM pickup_deadlines WHERE closed_at IS NULL").get().n,2);
  assert.equal(on.store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('pickup_lapsed_round','start_lapsed_round')").get().n,2);
});

test('Store round recheck binds accepted wake and exact claim identities instead of the request name',t=>{
  const {store,pickup,start,select}=dispatchRoundFixture(t);
  const key=pickup('shared-request-name');
  start('same-claim-request',{lapse:1500});
  const args={worker:'dot',limit:4,cutoff:offsetStamp(3000)};
  const selected=select(args.limit);
  assert.equal(selected.limit,args.limit);
  assert.equal(selected.items[0].wake_id,'fixture-shared-request-name');
  assert.equal(selected.items[1].claim_id,'stage-same-claim-request');
  const match={status:'local_same_prefix',qualification:'not_qualified'};
  const changed={status:'local_prefix_changed',qualification:'not_qualified'};
  const verify=()=>store.recheckDispatchDeadlineRound({...args,snapshot:selected});
  assert.deepEqual(verify(),match);
  assert.deepEqual(verify(),match);
  const state=store.dispatchDeadlineSettlementEvidence();
  store.db.prepare('UPDATE pickup_deadlines SET wake_id=? WHERE id=?').run('fictional-new-wake',key);
  assert.deepEqual(verify(),changed);
  store.db.prepare('UPDATE pickup_deadlines SET wake_id=? WHERE id=?').run('fixture-shared-request-name',key);
  store.db.prepare('UPDATE start_deadlines SET claim_id=? WHERE claim_id=?').run('new-epoch-fixture','stage-same-claim-request');
  assert.deepEqual(verify(),changed);
  assert.deepEqual(store.dispatchDeadlineSettlementEvidence(),state);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM start_deadlines WHERE closed_at IS NULL').get().n,1);
});
test('Store round recheck preserves scope, prefix order and bounded completeness without leaking replacements',t=>{
  const {store,pickup,select}=dispatchRoundFixture(t);
  pickup('first');
  const args={worker:'dot',limit:1,cutoff:offsetStamp(3000)};
  const snapshot=select(1);
  const check=(parameters={})=>store.recheckDispatchDeadlineRound({...args,snapshot,...parameters});
  const changed={status:'local_prefix_changed',qualification:'not_qualified'};
  assert.deepEqual(check({worker:'unconfigured'}),{status:'unverified_scope'});
  assert.deepEqual(check({limit:2}),{status:'unverified_snapshot'});
  assert.deepEqual(check({cutoff:offsetStamp(4000)}),{status:'unverified_snapshot'});
  assert.deepEqual(check({snapshot:{...snapshot,qualification:'qualified'}}),{status:'unverified_snapshot'});
  pickup('later',{lapse:1800});
  assert.deepEqual(check(),changed,'changed lookahead cannot reuse the prior prefix');
  assert.deepEqual(Object.keys(check()).sort(),['qualification','status']);
  const two=select(2);
  const reversed={...two,items:[...two.items].reverse()};
  assert.deepEqual(check({limit:2,snapshot:reversed}),changed,'ordering is part of identity');
  assert.deepEqual(check({snapshot:{...snapshot,items:[...snapshot.items,...snapshot.items]}}),
    {status:'unverified_snapshot'});
});
test('Store round recheck withholds uncommitted, malformed and disabled observations',t=>{
  const off=dispatchRoundFixture(t,{enabled:false});
  assert.deepEqual(off.store.recheckDispatchDeadlineRound(),{status:'disabled'});
  const {store,pickup,select}=dispatchRoundFixture(t);
  pickup('original');
  const before=select(1), args={worker:'dot',limit:1,cutoff:offsetStamp(3000),snapshot:before};
  const abort=new Error('fixture rolled back');
  assert.throws(()=>store.inTransaction(()=>{
    store.db.prepare("UPDATE pickup_deadlines SET closed_at=? WHERE request_id='original'").run(offsetStamp(4000));
    assert.deepEqual(store.recheckDispatchDeadlineRound(args),{status:'unverified_transaction'});
    throw abort;
  }),error=>error===abort);
  assert.deepEqual(store.recheckDispatchDeadlineRound(args),{status:'local_same_prefix',qualification:'not_qualified'});
  store.db.prepare("UPDATE pickup_deadlines SET opened_at='unreadable' WHERE request_id='original'").run();
  assert.deepEqual(store.recheckDispatchDeadlineRound(args),{status:'unverified_storage'});
});

const localRoundKey='dispatch_deadline_round_observations:v1';
const sameCandidate=(select,worker='dot',limit=2,cutoff=3000)=>({
  worker,limit,cutoff:offsetStamp(cutoff),snapshot:select(limit,cutoff,worker),
});
test('Store atomically records only the matching local round and exact replay has no new receipt',t=>{
  const {store,pickup,select}=dispatchRoundFixture(t);
  pickup('fixture-atomic');
  const input=sameCandidate(select);
  assert.deepEqual(store.dispatchDeadlineRoundObservation('dot'),{status:'not_observed'});
  const recorded=store.recordDispatchDeadlineRoundObservation(input);
  assert.equal(recorded.status,'local_observation_recorded');
  assert.equal(recorded.qualification,'not_qualified');
  const receipt=recorded.receipt;
  assert.deepEqual(Object.keys(receipt).sort(),['basis','count','cutoff','digest','limit','more','observed_at','worker']);
  assert.equal(receipt.basis,'recorded_legacy_lapse');
  assert.equal(receipt.count,1);
  assert.match(receipt.digest,/^[a-f0-9]{64}$/u);
  const raw=()=>store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(localRoundKey)?.value;
  const first=raw();
  assert.deepEqual(store.dispatchDeadlineRoundObservation('dot'),{status:'local_observation',qualification:'not_qualified',receipt});
  assert.deepEqual(store.recordDispatchDeadlineRoundObservation(input),
    {status:'local_observation_replay',qualification:'not_qualified',receipt});
  assert.equal(raw(),first);
  pickup('new-older',{lapse:800});
  assert.deepEqual(store.recordDispatchDeadlineRoundObservation(input),
    {status:'local_prefix_changed',qualification:'not_qualified'});
  assert.deepEqual(store.recordDispatchDeadlineRoundObservation(sameCandidate(select)),
    {status:'same_cutoff_local_round_changed'});
  assert.equal(raw(),first);
  const next=store.recordDispatchDeadlineRoundObservation(sameCandidate(select,'dot',2,4000));
  assert.equal(next.status,'local_observation_recorded');
  assert.equal(next.receipt.count,2);
  assert.deepEqual(store.recordDispatchDeadlineRoundObservation(sameCandidate(select,'dot',2,3000)),
    {status:'stale_local_observation'});
  assert.equal(store.db.prepare('SELECT count(*) n FROM pickup_deadlines WHERE closed_at IS NULL').get().n,2);
  assert.deepEqual(store.dispatchDeadlineSettlementEvidence(),{status:'not_observed'});
});
test('Store withholds uncommitted or failed local round receipts and preserves the original record',t=>{
  const {store,pickup,select}=dispatchRoundFixture(t);
  pickup('fixture-private');
  const first=store.recordDispatchDeadlineRoundObservation(sameCandidate(select));
  assert.equal(first.status,'local_observation_recorded');
  const forward=sameCandidate(select,'dot',2,4000);
  const abort=new Error('fixture rollback');
  assert.throws(()=>store.inTransaction(()=>{
    assert.deepEqual(store.recordDispatchDeadlineRoundObservation(forward),{status:'unverified_transaction'});
    assert.deepEqual(store.dispatchDeadlineRoundObservation('dot'),{status:'unverified_transaction'});
    throw abort;
  }),error=>error===abort);
  store.db.exec(`CREATE TEMP TRIGGER fixture_suspend_round_write BEFORE INSERT ON bridge_state
    WHEN NEW.key='dispatch_deadline_round_observations:v1' BEGIN SELECT RAISE(ABORT,'fixture abort'); END;`);
  assert.deepEqual(store.recordDispatchDeadlineRoundObservation(forward),{status:'unverified_storage'});
  assert.deepEqual(store.dispatchDeadlineRoundObservation('dot'),{
    status:'local_observation',qualification:'not_qualified',receipt:first.receipt,
  });
  store.db.exec('DROP TRIGGER fixture_suspend_round_write');
  assert.equal(store.recordDispatchDeadlineRoundObservation(forward).status,'local_observation_recorded');
  store.db.prepare('UPDATE bridge_state SET value=? WHERE key=?').run('[null]',localRoundKey);
  assert.deepEqual(store.dispatchDeadlineRoundObservation('dot'),{status:'unverified_storage'});
  assert.deepEqual(store.recordDispatchDeadlineRoundObservation(sameCandidate(select,'dot',2,5000)),
    {status:'unverified_storage'});
  assert.equal(store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(localRoundKey).value,'[null]');
});
test('Store local round receipts are off by default and packed under one configured-scope key',t=>{
  const off=dispatchRoundFixture(t,{enabled:false});
  assert.deepEqual(off.store.recordDispatchDeadlineRoundObservation(),{status:'disabled'});
  assert.deepEqual(off.store.dispatchDeadlineRoundObservation('dot'),{status:'disabled'});
  assert.equal(off.store.db.prepare('SELECT 1 FROM bridge_state WHERE key=?').get(localRoundKey),undefined);
  const {store,pickup,select}=dispatchRoundFixture(t);
  pickup('alpha-fixture');
  pickup('beta-fixture',{worker:'fixture-peer'});
  assert.deepEqual(store.dispatchDeadlineRoundObservation('fixture-peer'),{status:'unverified_scope'});
  // Register only a fictional worker key in the disposable Store's private profile map.
  store.workers.workers.set('fixture-peer',store.workers.workers.get('dot'));
  assert.equal(store.recordDispatchDeadlineRoundObservation(sameCandidate(select)).status,'local_observation_recorded');
  assert.equal(store.recordDispatchDeadlineRoundObservation(sameCandidate(select,'fixture-peer')).status,'local_observation_recorded');
  const raw=()=>JSON.parse(store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(localRoundKey).value);
  assert.deepEqual(raw().map(row=>row.worker).sort(),['dot','fixture-peer']);
  store.workers.workers.delete('fixture-peer');
  assert.deepEqual(store.dispatchDeadlineRoundObservation('fixture-peer'),{status:'unverified_scope'});
  assert.equal(store.recordDispatchDeadlineRoundObservation(sameCandidate(select,'dot',2,4000)).status,'local_observation_recorded');
  assert.deepEqual(raw().map(row=>row.worker),['dot']);
});

test('Store round departures distinguish local pickup, recorded start, and closed-without-start from pending',t=>{
  const {store,pickup,start,select}=dispatchRoundFixture(t);
  pickup('pick-closed');
  pickup('pick-pending');
  start('work-recorded',{lapse:1050});
  start('closed-unobserved',{lapse:1100});
  const input=sameCandidate(select,'dot',4);
  const noted=store.recordDispatchDeadlineRoundObservation(input);
  assert.equal(noted.status,'local_observation_recorded');
  const initial=store.assessDispatchDeadlineRoundDepartures(input);
  assert.deepEqual(initial,{status:'local_departures',qualification:'not_qualified',
    receipt_digest:noted.receipt.digest,more:false,
    counts:{pending:4,pickup_closed:0,start_recorded:0,start_closed_without_work:0,unknown:0}});
  store.inTransaction(()=>{
    store.deadlines.closePickup('pick-closed','not_eligible',store.stamp());
    store.deadlines.started('stage-work-recorded',store.stamp(),'workspace_work');
    store.db.prepare("UPDATE start_deadlines SET closed_at=? WHERE request_id='closed-unobserved'").run(store.stamp());
  });
  const after=store.assessDispatchDeadlineRoundDepartures(input);
  assert.deepEqual(after.counts,{pending:1,pickup_closed:1,start_recorded:1,start_closed_without_work:1,unknown:0});
  assert.deepEqual(store.assessDispatchDeadlineRoundDepartures(input),after);
  assert.deepEqual(store.dispatchDeadlineRoundObservation('dot').receipt,noted.receipt);
  assert.equal(after.qualification,'not_qualified');
  for(const name of ['released','settled','expired','effectStopped','dueRoundComplete']) assert.equal(Object.hasOwn(after,name),false);
});
test('Store round departures leave missing, replaced, or unreadable original rows unknown',t=>{
  const {store,pickup,start,select}=dispatchRoundFixture(t);
  const replaced=pickup('same-request');
  const removed=pickup('discarded');
  start('malformed');
  const input=sameCandidate(select,'dot',3);
  assert.equal(store.recordDispatchDeadlineRoundObservation(input).status,'local_observation_recorded');
  store.db.prepare('UPDATE pickup_deadlines SET wake_id=?,closed_at=?,closed_reason=? WHERE id=?')
    .run('different-fictional-wake',store.stamp(),'not_eligible',replaced);
  store.db.prepare('DELETE FROM pickup_deadlines WHERE id=?').run(removed);
  store.db.prepare("UPDATE start_deadlines SET started_at='bad-timestamp' WHERE request_id='malformed'").run();
  const after=store.assessDispatchDeadlineRoundDepartures(input);
  assert.deepEqual(after.counts,{pending:0,pickup_closed:0,start_recorded:0,start_closed_without_work:0,unknown:3});
  assert.equal(JSON.stringify(after).includes('same-request'),false);
  assert.equal(JSON.stringify(after).includes('different-fictional-wake'),false);
});
test('Store round departures require the current committed receipt and never read uncommitted facts',t=>{
  const off=dispatchRoundFixture(t,{enabled:false});
  assert.deepEqual(off.store.assessDispatchDeadlineRoundDepartures(),{status:'disabled'});
  const {store,pickup,select}=dispatchRoundFixture(t);
  pickup('scoped');
  const prior=sameCandidate(select,'dot',1);
  assert.deepEqual(store.assessDispatchDeadlineRoundDepartures(prior),{status:'not_observed'});
  assert.deepEqual(store.assessDispatchDeadlineRoundDepartures({...prior,worker:'unconfigured'}),{status:'unverified_scope'});
  assert.equal(store.recordDispatchDeadlineRoundObservation(prior).status,'local_observation_recorded');
  const altered={...prior.snapshot,items:prior.snapshot.items.map(row=>({...row,wake_id:'changed-fiction'}))};
  assert.deepEqual(store.assessDispatchDeadlineRoundDepartures({...prior,snapshot:altered}),{status:'unverified_snapshot'});
  assert.deepEqual(store.recheckDispatchDeadlineRound({...prior,snapshot:{...prior.snapshot,items:Array(1)}}),
    {status:'unverified_snapshot'});
  const steadyStamp=store.stamp;
  store.stamp=()=>offsetStamp(59_999);
  assert.deepEqual(store.assessDispatchDeadlineRoundDepartures(prior),{status:'unverified_clock'});
  store.stamp=steadyStamp;
  assert.throws(()=>store.inTransaction(()=>{
    assert.deepEqual(store.assessDispatchDeadlineRoundDepartures(prior),{status:'unverified_transaction'});
    throw new Error('fixture abort');
  }),/fixture abort/u);
  pickup('beyond-prefix',{lapse:2000});
  const later=sameCandidate(select,'dot',1,4000);
  assert.equal(store.recordDispatchDeadlineRoundObservation(later).status,'local_observation_recorded');
  assert.deepEqual(store.assessDispatchDeadlineRoundDepartures(prior),{status:'unverified_snapshot'});
  assert.equal(store.assessDispatchDeadlineRoundDepartures(later).more,true);
});

test('Store commits a fully accounted local departure prefix once and preserves exact replay',t=>{
  const {store,pickup,start,select}=dispatchRoundFixture(t);
  const gone=pickup('fixture-pickup');
  start('fixture-start',{lapse:1100});
  pickup('fixture-tail',{lapse:1200});
  const input=sameCandidate(select,'dot',2);
  const noted=store.recordDispatchDeadlineRoundObservation(input);
  const digest=noted.receipt.digest;
  const read=()=>store.dispatchDeadlineRoundDepartureObservation('dot',digest);
  const write=()=>store.recordDispatchDeadlineRoundDepartures(input);
  const raw=()=>store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(localRoundKey).value;
  const initial=raw();
  assert.deepEqual(read(),{status:'not_observed'});
  assert.equal(write().status,'local_departures_incomplete');
  assert.equal(raw(),initial);
  store.inTransaction(()=>{
    store.deadlines.closePickup('fixture-pickup','not_eligible',store.stamp());
    store.deadlines.started('stage-fixture-start',store.stamp(),'workspace_work');
  });
  const recorded=write();
  assert.deepEqual(recorded,{status:'local_departure_observation_recorded',qualification:'not_qualified',
    receipt:{worker:'dot',round_digest:digest,observed_at:store.stamp(),more:true,residual_at_cutoff:'remaining_recorded',
      counts:{pickup_closed:1,start_recorded:1,start_closed_without_work:0}}});
  assert.deepEqual(read(),{status:'local_departure_observation',qualification:'not_qualified',receipt:recorded.receipt});
  assert.deepEqual(store.dispatchDeadlineRoundObservation('dot').receipt,noted.receipt);
  assert.equal(store.db.prepare('SELECT closed_at FROM pickup_deadlines WHERE request_id=?').get('fixture-tail').closed_at,null);
  for(const id of ['fixture-pickup','fixture-start','fixture-tail']) assert.equal(raw().includes(id),false);
  const committed=raw();
  store.db.prepare('DELETE FROM pickup_deadlines WHERE id=?').run(gone);
  assert.deepEqual(write(),{status:'local_departure_observation_replay',qualification:'not_qualified',receipt:recorded.receipt});
  assert.equal(raw(),committed);
  const next=store.recordDispatchDeadlineRoundObservation(sameCandidate(select,'dot',2,4000));
  assert.equal(next.status,'local_observation_recorded');
  assert.deepEqual(read(),{status:'unverified_snapshot'});
  assert.deepEqual(write(),{status:'unverified_snapshot'});
  assert.deepEqual(store.dispatchDeadlineRoundDepartureObservation('dot',next.receipt.digest),{status:'not_observed'});
});

test('Store does not persist empty, unknown, disabled or unauthorized local departures',t=>{
  const off=dispatchRoundFixture(t,{enabled:false});
  assert.deepEqual(off.store.recordDispatchDeadlineRoundDepartures(),{status:'disabled'});
  assert.deepEqual(off.store.dispatchDeadlineRoundDepartureObservation(),{status:'disabled'});
  const {store,pickup,select}=dispatchRoundFixture(t);
  const empty=sameCandidate(select,'dot',2,2000);
  assert.equal(store.recordDispatchDeadlineRoundObservation(empty).status,'local_observation_recorded');
  assert.equal(store.recordDispatchDeadlineRoundDepartures(empty).status,'local_departures_empty');
  const absent=pickup('fixture-missing');
  const input=sameCandidate(select);
  const digest=store.recordDispatchDeadlineRoundObservation(input).receipt.digest;
  store.db.prepare('DELETE FROM pickup_deadlines WHERE id=?').run(absent);
  assert.equal(store.recordDispatchDeadlineRoundDepartures(input).status,'local_departures_incomplete');
  assert.deepEqual(store.dispatchDeadlineRoundDepartureObservation('dot',digest),{status:'not_observed'});
  assert.deepEqual(store.recordDispatchDeadlineRoundDepartures({...input,worker:'foreign'}),{status:'unverified_scope'});
  assert.deepEqual(store.dispatchDeadlineRoundDepartureObservation('foreign',digest),{status:'unverified_scope'});
});

test('Store withholds failed or corrupt committed local departures without mutating original deadlines',t=>{
  const {store,start,select}=dispatchRoundFixture(t);
  start('fixture-closed');
  const input=sameCandidate(select);
  const digest=store.recordDispatchDeadlineRoundObservation(input).receipt.digest;
  store.db.prepare('UPDATE start_deadlines SET closed_at=? WHERE request_id=?').run(store.stamp(),'fixture-closed');
  const read=()=>store.dispatchDeadlineRoundDepartureObservation('dot',digest);
  const write=()=>store.recordDispatchDeadlineRoundDepartures(input);
  const raw=()=>store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(localRoundKey).value;
  const initial=raw();
  assert.throws(()=>store.inTransaction(()=>{
    assert.deepEqual(write(),{status:'unverified_transaction'});
    assert.deepEqual(read(),{status:'unverified_transaction'});
    throw new Error('fixture rollback');
  }),/fixture rollback/u);
  store.db.exec(`CREATE TEMP TRIGGER fixture_departure_abort BEFORE UPDATE ON bridge_state
    WHEN NEW.key='dispatch_deadline_round_observations:v1' BEGIN SELECT RAISE(ABORT,'fixture abort'); END;`);
  assert.deepEqual(write(),{status:'unverified_storage'});
  assert.equal(raw(),initial);
  assert.deepEqual(read(),{status:'not_observed'});
  store.db.exec('DROP TRIGGER fixture_departure_abort');
  assert.deepEqual(write().receipt.counts,{pickup_closed:0,start_recorded:0,start_closed_without_work:1});
  const corrupt=JSON.parse(raw());
  corrupt.find(row=>row.worker==='dot').departure_observation.counts.start_closed_without_work=2;
  store.db.prepare('UPDATE bridge_state SET value=? WHERE key=?').run(JSON.stringify(corrupt),localRoundKey);
  assert.deepEqual(read(),{status:'unverified_storage'});
  assert.deepEqual(write(),{status:'unverified_storage'});
  assert.equal(store.db.prepare('SELECT started_at FROM start_deadlines WHERE request_id=?').get('fixture-closed').started_at,null);
});

test('committed legacy residue sees newly indexed older rows even when the captured prefix had no tail',t=>{
  const {store,pickup,start,select}=dispatchRoundFixture(t);
  pickup('fixture-original');
  const input=sameCandidate(select,'dot',1);
  const captured=store.recordDispatchDeadlineRoundObservation(input);
  assert.equal(captured.receipt.more,false);
  start('fixture-new-older',{lapse:900});
  store.inTransaction(()=>store.deadlines.closePickup('fixture-original','not_eligible',store.stamp()));
  const committed=store.recordDispatchDeadlineRoundDepartures(input);
  assert.equal(committed.status,'local_departure_observation_recorded');
  assert.equal(committed.qualification,'not_qualified');
  assert.equal(committed.receipt.more,false);
  assert.equal(committed.receipt.residual_at_cutoff,'remaining_recorded');
  assert.equal(JSON.stringify(committed).includes('fixture-new-older'),false);
  store.inTransaction(()=>store.deadlines.started('stage-fixture-new-older',store.stamp(),'workspace_work'));
  assert.equal(store.dispatchDeadlineRoundDepartureObservation('dot',captured.receipt.digest).receipt.residual_at_cutoff,'remaining_recorded');
  assert.equal(store.recordDispatchDeadlineRoundDepartures(input).receipt.residual_at_cutoff,'remaining_recorded');
});

test('committed legacy residue can be empty despite an old tail and ignores later cutoffs and foreign workers',t=>{
  const {store,pickup,start,select}=dispatchRoundFixture(t);
  pickup('fixture-original');
  start('fixture-removed-tail',{lapse:1300});
  pickup('fixture-future',{lapse:3001});
  pickup('fixture-foreign',{worker:'fixture-peer',lapse:900});
  const input=sameCandidate(select,'dot',1);
  const captured=store.recordDispatchDeadlineRoundObservation(input);
  assert.equal(captured.receipt.more,true);
  store.inTransaction(()=>{
    store.deadlines.closePickup('fixture-original','not_eligible',store.stamp());
    store.deadlines.started('stage-fixture-removed-tail',store.stamp(),'workspace_work');
  });
  const outcome=store.recordDispatchDeadlineRoundDepartures(input);
  assert.equal(outcome.status,'local_departure_observation_recorded');
  assert.equal(outcome.receipt.more,true);
  assert.equal(outcome.receipt.residual_at_cutoff,'none_recorded');
  assert.equal(outcome.qualification,'not_qualified');
  for(const key of ['expired','settled','released','healthy','dueRoundComplete']) assert.equal(Object.hasOwn(outcome,key),false);
  assert.equal(store.db.prepare('SELECT count(*) n FROM pickup_deadlines WHERE closed_at IS NULL').get().n,2);
});

test('an unreadable newly indexed row cannot produce a fresh committed legacy residue',t=>{
  const {store,pickup,select}=dispatchRoundFixture(t);
  pickup('fixture-before-residue');
  const input=sameCandidate(select,'dot',1);
  const captured=store.recordDispatchDeadlineRoundObservation(input);
  const newRow=pickup('fixture-unreadable');
  store.db.prepare("UPDATE pickup_deadlines SET opened_at='unreadable' WHERE id=?").run(newRow);
  store.inTransaction(()=>store.deadlines.closePickup('fixture-before-residue','not_eligible',store.stamp()));
  const raw=()=>store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(localRoundKey).value;
  const original=raw();
  assert.deepEqual(store.recordDispatchDeadlineRoundDepartures(input),{status:'unverified_storage'});
  assert.equal(raw(),original);
  assert.deepEqual(store.dispatchDeadlineRoundDepartureObservation('dot',captured.receipt.digest),{status:'not_observed'});
  store.db.prepare('UPDATE pickup_deadlines SET opened_at=? WHERE id=?').run(offsetStamp(0),newRow);
  assert.equal(store.recordDispatchDeadlineRoundDepartures(input).receipt.residual_at_cutoff,'remaining_recorded');
});

test('legacy departure receipts explicitly lack residue and are never refreshed as if newly observed',t=>{
  const {store,start,select}=dispatchRoundFixture(t);
  start('fixture-pre-upgrade');
  const input=sameCandidate(select,'dot',1);
  const captured=store.recordDispatchDeadlineRoundObservation(input);
  store.inTransaction(()=>store.deadlines.started('stage-fixture-pre-upgrade',store.stamp(),'workspace_work'));
  const raw=()=>store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(localRoundKey).value;
  const put=rows=>store.db.prepare('UPDATE bridge_state SET value=? WHERE key=?').run(JSON.stringify(rows),localRoundKey);
  assert.equal(store.recordDispatchDeadlineRoundDepartures(input).status,'local_departure_observation_recorded');
  const old=JSON.parse(raw());
  delete old[0].departure_observation.residual_at_cutoff;
  put(old);
  assert.equal(store.dispatchDeadlineRoundDepartureObservation('dot',captured.receipt.digest).receipt.residual_at_cutoff,'not_observed');
  assert.equal(store.recordDispatchDeadlineRoundDepartures(input).receipt.residual_at_cutoff,'not_observed');
  assert.equal(raw(),JSON.stringify(old));
  old[0].departure_observation.residual_at_cutoff='authoritatively-empty';
  put(old);
  assert.deepEqual(store.dispatchDeadlineRoundDepartureObservation('dot',captured.receipt.digest),{status:'unverified_storage'});
});

test('Store commits exact scoped emptiness separately from departures and replays only the historical observation',t=>{
  const {store,pickup,select}=dispatchRoundFixture(t);
  const foreign=pickup('fixture-foreign-empty',{worker:'fixture-peer'});
  const future=pickup('fixture-after-cutoff',{lapse:3001});
  const input=sameCandidate(select,'dot',2);
  assert.equal(input.snapshot.items.length,0);
  const original=store.recordDispatchDeadlineRoundObservation(input);
  const read=()=>store.dispatchDeadlineEmptyRoundObservation('dot',original.receipt.digest);
  const write=()=>store.recordDispatchDeadlineEmptyRound(input);
  assert.deepEqual(read(),{status:'not_observed'});
  assert.deepEqual(store.recordDispatchDeadlineRoundDepartures(input),{status:'local_departures_empty'});
  const committed=write();
  assert.deepEqual(committed,{status:'local_empty_round_recorded',qualification:'not_qualified',
    receipt:{worker:'dot',round_digest:original.receipt.digest,cutoff:input.cutoff,
      observed_at:store.stamp(),basis:'recorded_legacy_lapse'}});
  assert.deepEqual(read(),{status:'local_empty_round_observation',qualification:'not_qualified',receipt:committed.receipt});
  assert.deepEqual(store.dispatchDeadlineRoundObservation('dot').receipt,original.receipt);
  assert.deepEqual(store.dispatchDeadlineRoundDepartureObservation('dot',original.receipt.digest),{status:'not_observed'});
  for(const id of [foreign,future]) assert.equal(store.db.prepare('SELECT closed_at FROM pickup_deadlines WHERE id=?').get(id).closed_at,null);
  const raw=()=>store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(localRoundKey).value;
  const before=raw();
  pickup('fixture-later-arrival',{lapse:1500});
  assert.deepEqual(write(),{status:'local_empty_round_replay',qualification:'not_qualified',receipt:committed.receipt});
  assert.equal(raw(),before);
  const next=store.recordDispatchDeadlineRoundObservation(sameCandidate(select,'dot',2,4000));
  assert.equal(next.status,'local_observation_recorded');
  assert.deepEqual(read(),{status:'unverified_snapshot'});
  assert.deepEqual(write(),{status:'unverified_snapshot'});
});

test('Store cannot prove captured emptiness from stale, unreadable or foreign local selections',t=>{
  const off=dispatchRoundFixture(t,{enabled:false});
  assert.deepEqual(off.store.recordDispatchDeadlineEmptyRound(),{status:'disabled'});
  assert.deepEqual(off.store.dispatchDeadlineEmptyRoundObservation(),{status:'disabled'});
  const {store,pickup,select}=dispatchRoundFixture(t);
  const input=sameCandidate(select,'dot',1);
  assert.deepEqual(store.recordDispatchDeadlineEmptyRound(input),{status:'not_observed'});
  const original=store.recordDispatchDeadlineRoundObservation(input);
  const id=pickup('fixture-new-within-cutoff');
  const raw=()=>store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(localRoundKey).value;
  const before=raw();
  assert.deepEqual(store.recordDispatchDeadlineEmptyRound(input),{status:'local_round_not_empty'});
  store.db.prepare("UPDATE pickup_deadlines SET opened_at='unreadable' WHERE id=?").run(id);
  assert.deepEqual(store.recordDispatchDeadlineEmptyRound(input),{status:'unverified_storage'});
  assert.deepEqual(store.dispatchDeadlineEmptyRoundObservation('dot',original.receipt.digest),{status:'not_observed'});
  assert.deepEqual(store.recordDispatchDeadlineEmptyRound({...input,worker:'unconfigured'}),{status:'unverified_scope'});
  assert.deepEqual(store.dispatchDeadlineEmptyRoundObservation('unconfigured',original.receipt.digest),{status:'unverified_scope'});
  assert.deepEqual(store.recordDispatchDeadlineEmptyRound({...input,limit:2}),{status:'unverified_snapshot'});
  assert.equal(raw(),before);
  store.db.prepare('UPDATE pickup_deadlines SET opened_at=? WHERE id=?').run(offsetStamp(0),id);
  const newer=sameCandidate(select,'dot',1,4000);
  assert.equal(store.recordDispatchDeadlineRoundObservation(newer).status,'local_observation_recorded');
  assert.deepEqual(store.recordDispatchDeadlineEmptyRound(newer),{status:'local_round_not_empty'});
});

test('Store exposes no empty round proof from a failed write or malformed persisted receipt',t=>{
  const {store,select}=dispatchRoundFixture(t);
  const input=sameCandidate(select,'dot',1);
  const original=store.recordDispatchDeadlineRoundObservation(input);
  const write=()=>store.recordDispatchDeadlineEmptyRound(input);
  const read=()=>store.dispatchDeadlineEmptyRoundObservation('dot',original.receipt.digest);
  const raw=()=>store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(localRoundKey).value;
  const before=raw();
  assert.throws(()=>store.inTransaction(()=>{
    assert.deepEqual(write(),{status:'unverified_transaction'});
    assert.deepEqual(read(),{status:'unverified_transaction'});
    throw new Error('fixture rollback');
  }),/fixture rollback/u);
  store.db.exec(`CREATE TEMP TRIGGER fixture_empty_abort BEFORE UPDATE ON bridge_state
    WHEN NEW.key='dispatch_deadline_round_observations:v1' BEGIN SELECT RAISE(ABORT,'fixture abort'); END;`);
  assert.deepEqual(write(),{status:'unverified_storage'});
  assert.deepEqual(read(),{status:'not_observed'});
  assert.equal(raw(),before);
  store.db.exec('DROP TRIGGER fixture_empty_abort');
  assert.equal(write().status,'local_empty_round_recorded');
  const malformed=JSON.parse(raw());
  malformed.find(row=>row.worker==='dot').empty_observation.cutoff=offsetStamp(9000);
  store.db.prepare('UPDATE bridge_state SET value=? WHERE key=?').run(JSON.stringify(malformed),localRoundKey);
  assert.deepEqual(read(),{status:'unverified_storage'});
  assert.deepEqual(write(),{status:'unverified_storage'});
});

for(const kind of ['capture','empty','departure']) test(`Store local ${kind} witness survives a backwards observation clock`,t=>{
  let observed=12_000;
  const {store,pickup,select}=dispatchRoundFixture(t,{now:()=>Date.parse(at)+observed});
  if(kind==='departure') pickup('fixture-clock-fenced-departure');
  const original=sameCandidate(select,'dot',1);
  const captured=store.recordDispatchDeadlineRoundObservation(original);
  assert.equal(captured.status,'local_observation_recorded');
  assert.equal(captured.qualification,'not_qualified');
  const {digest}=captured.receipt;
  const read=()=>kind==='empty'?store.dispatchDeadlineEmptyRoundObservation('dot',digest):
    kind==='departure'?store.dispatchDeadlineRoundDepartureObservation('dot',digest):
      store.dispatchDeadlineRoundObservation('dot');
  const witnessAt=kind==='capture'?12_000:18_000;
  observed=witnessAt;
  if(kind==='empty') {
    assert.equal(store.recordDispatchDeadlineEmptyRound(original).status,'local_empty_round_recorded');
  }
  if(kind==='departure') {
    store.inTransaction(()=>store.deadlines.closePickup('fixture-clock-fenced-departure','not_eligible',store.stamp()));
    assert.equal(store.recordDispatchDeadlineRoundDepartures(original).status,'local_departure_observation_recorded');
  }
  const witness=read();
  assert.equal(witness.qualification,'not_qualified');
  assert.equal(witness.receipt.observed_at,offsetStamp(witnessAt));
  const raw=()=>store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(localRoundKey).value;
  const before=raw();
  observed=witnessAt-1;
  const successor=sameCandidate(select,'dot',1,4000);
  assert.equal(successor.snapshot.status,'local_candidates');
  assert.deepEqual(store.recordDispatchDeadlineRoundObservation(successor),{status:'unverified_clock'});
  if(kind!=='departure') {
    assert.deepEqual(store.recordDispatchDeadlineRoundObservation(original),{status:'unverified_clock'});
  }
  assert.deepEqual(read(),witness);
  assert.equal(raw(),before);
  observed=witnessAt;
  const replacement=store.recordDispatchDeadlineRoundObservation(successor);
  assert.equal(replacement.status,'local_observation_recorded');
  assert.equal(replacement.qualification,'not_qualified');
  assert.equal(replacement.receipt.observed_at,offsetStamp(witnessAt));
  assert.equal(replacement.receipt.cutoff,successor.cutoff);
});

for(const source of ['worker_checkpoint','worker_notes']) test('settlement records the first visible start from '+source,t=>{
  const {store,tick,enqueue,grant,last}=milestoneFixture(t), id='fixture-start-'+source;
  enqueue(id);
  store.db.prepare("UPDATE assignments SET execution='worker' WHERE request_id=?").run(id);
  const {claim_id:claimId}=grant(id);
  const note=text=>store.progress(id,claimId,text,'fixture-subject',false,'dot');
  note('Taken');
  assert.equal(last('work_started'),null);
  const at=tick();
  if(source==='worker_notes')note('The build has begun');
  else store.inTransaction(()=>saveWorkCheckpoint(store,{work:id,claimId,subject:'fixture-subject',worker:'dot',connectionId:null},
    'CHECKPOINT v1: '+JSON.stringify({key:'k1',summary:'The build runs',artifact_ids:[]})));
  tick();note('The build finished');
  assert.deepEqual(last('work_started'),{sequence:1,at,source});
});
