import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {workerWakeBodyRefusal} from './webhook-events.mjs';
import {parseWorkers} from './workers.mjs';
import {formatStatusScreen} from './status-summary.mjs';
import {silentWakesLine} from './worker-prompt.mjs';

const connection='socket-fixture-connection', subject='fixture-subject', request='fixture_ordinary_job', sub='fixture-subscription';
const workers=parseWorkers({workers:{['dot']:{unmediated_effects:false}}},{builtin:true,builtinConnectionIds:()=>[connection]});
function fixture(t,optionsOverride={},subscriptionMs=3600000){
  const home=mkdtempSync(join(tmpdir(),'ordinary-rewake-')),file=join(home,'fixture.db');
  let now=Date.parse('2026-12-05T17:00:00.000Z'),live=true;
  const options={capacity:8,now:()=>now,workers,destinationProfile:()=>workers,connectionIsLive:id=>live&&id===connection,...optionsOverride};
  const open=()=>{
    const store=new Store(file,options);
    store.limits={...store.limits,laneCapacity:8};
    return store;
  };
  let store=open();
  t.after(()=>{store.db.close();rmSync(home,{recursive:true,force:true});});
  store.subscribe(sub,'https://inert-rewake.invalid/hook','synthetic-fixture-key',
    new Date(now+subscriptionMs).toISOString(),subject,'dot',{builtin:true,issuer:'fixture',connection_id:connection,connection:{worker:'dot'}});
  const p={schema_version:1,request_id:request,expected_output:'exact fixture',brief:'synthetic authorized caller work',inputs:[],execution_scope:'read-only'};
  const submit=id=>{
    const assignment={...p,request_id:id};
    store.submit(assignment,{mode:'none'},null,'fixture-owner',false,null,'normal',null,assignment,null,'dot','worker','worker',
      null,null,null,null,null,null,null,null,null,null,true);
  };
  submit(request);
  const list=(id=request)=>store.db.prepare("SELECT * FROM notifications WHERE kind='event' AND request_id=? ORDER BY rowid").all(id);
  const observe=(freeLanes,connectionId=connection)=>store.recordOrdinaryRewakeCapacity({worker:'dot',subject,connectionId,freeLanes,accepting:true});
  return {get store(){return store},tick:limits=>store.reannounceQueued(limits).announced, list, submit, observe, advance:ms=>{now+=ms;},
    closeReopen(){store.db.close();store=open();}, revoke(){live=false;}};
}
test('lost callback acknowledgement does not generate another wake across restart',t=>{
  const f=fixture(t);
  const first=f.list()[0],sending=f.store.startAttempt(first.id,null),receiver=new Set();
  assert(sending);
  receiver.add(JSON.parse(sending.body).eventId);
  f.closeReopen();
  f.store.recoverSends();
  f.advance(100_000);
  f.observe(3);
  assert.equal(f.tick(),0);
  assert.equal(f.list()[0].state,'uncertain');
  assert.equal(f.list().length,1);assert.equal(receiver.size,1);
  const row=f.list()[0];
  assert.equal(f.store.reconciled(row.id,'delivered','synthetic durable positive ACK',{
    attemptId:row.attempt_id,attemptStartedAt:row.attempt_started_at,body:row.body,argv:row.argv,
    threadId:null,environmentId:null,targetWorker:'dot',assignmentStatus:'queued',deliveryMode:'none',reportSnapshot:'null',
  }),true);
  assert.equal(f.tick(),1);
  const generation=f.list().at(-1), started=f.store.startAttempt(generation.id,null);
  assert.equal(started.id,generation.id);
  assert.notEqual(generation.id,first.id);
  receiver.add(JSON.parse(started.body).eventId);
  f.store.finishAttempt(generation.id,started.attempt_id,'delivered');
  assert.equal(f.tick(),0);
  assert.equal(receiver.size,2);
  assert.equal(f.store.ordinaryRewakeStatus().generations_for_retained_jobs,1);
});
test('fresh zero, wrong connection, and concurrent claim/revocation never start the re-wake',t=>{
  const f=fixture(t), item=f.list()[0];
  const dispatched=f.store.startAttempt(item.id,null);
  assert(dispatched);
  f.store.finishAttempt(item.id,dispatched.attempt_id,'delivered');
  f.advance(100_000);
  f.observe(0);assert.equal(f.tick(),0);
  f.observe(3,'other-connection');assert.equal(f.tick(),0);
  f.observe(3);assert.equal(f.tick(),1);
  const queued=f.list().at(-1);
  const grant=f.store.claim(request,'fixture-claimant',subject,6,null,'dot','fixture-acq',60000,null,connection);
  assert(grant.claim_id);
  assert.equal(f.store.startAttempt(queued.id,null),null);
  f.revoke();assert.equal(f.tick(),0);
});
for(const useExpired of [false,true]) test(`free exact connection may re-wake after ${useExpired?'expired':'absent'} poll evidence`,t=>{
  const f=fixture(t), initial=f.list()[0], sent=f.store.startAttempt(initial.id,null);
  assert(sent);
  f.store.finishAttempt(initial.id,sent.attempt_id,'delivered');
  if(useExpired) f.observe(3);
  f.advance(301_000);
  assert.equal(f.tick(),1);
  const retry=f.list().at(-1);
  assert.notEqual(retry.id,initial.id);
  f.observe(0);
  assert.equal(f.store.startAttempt(retry.id,null),null,'fresh explicit zero stops send');
});

test('a delayed head cannot starve another eligible assignment on the same connection',t=>{
  const f=fixture(t),second='fixture_second_job';
  f.advance(10);
  f.submit(second);
  for(const id of [request,second]){
    const initial=f.list(id)[0], sent=f.store.startAttempt(initial.id,null);
    assert(sent);
    f.store.finishAttempt(initial.id,sent.attempt_id,'delivered');
  }
  f.advance(100_000);
  f.observe(2);
  f.store.db.prepare('INSERT INTO assignment_reannouncements VALUES(?,?,?,?,?)')
    .run(request,sub,1,f.store.stamp(),f.store.nowMs()+120_000);
  assert.equal(f.tick(),1);
  assert.equal(f.list(request).length,1);
  const retry=f.list(second).at(-1);
  assert.equal(JSON.parse(retry.body).data.request_id,second);
  assert.equal(retry.wake_kind,'rewake');
});


test('a new named wake reaches the worker while an old job is in backoff',t=>{
  const hour=3_600_000, cadence=90_000;
  const f=fixture(t,{batchWorkerWakes:true},6*hour), fresh='fixture_fresh_after_backoff';
  const first=f.list()[0], initial=f.store.startAttempt(first.id,null);
  assert.ok(initial);
  f.store.finishAttempt(first.id,initial.attempt_id,'delivered');
  f.advance(2*hour);
  f.observe(2);
  assert.equal(f.tick(),1,'the old job can use its already due re-wake');
  const old=f.list().at(-1), sentOld=f.store.startAttempt(old.id,null);
  assert.ok(sentOld);
  f.store.finishAttempt(old.id,sentOld.attempt_id,'delivered');
  f.advance(1);
  f.submit(fresh);
  const waiting=f.list(fresh)[0], started=f.store.startAttempt(waiting.id,null);
  assert.ok(started,'available lane accepts the first wake for a newly eligible job');
  assert.equal(JSON.parse(started.body).data.request_id,fresh,'a named callback routes to the new job, not the old one');
  assert.match(JSON.parse(started.body).data.title,/oldest/,'named wake tells the worker to claim oldest first');
  assert.ok(JSON.parse(started.body).data.title.length<=160);
  f.store.finishAttempt(waiting.id,started.attempt_id,'delivered');
  assert.equal(f.store.get(fresh).status,'queued','callback acceptance is not provider activation or a claim');
  assert.equal(f.store.get(request).status,'queued');
  f.advance(cadence-2);
  f.observe(2);
  assert.equal(f.tick(),0,'the 90-second re-wake cadence remains in force');
  assert.equal(f.list().length,2,'new arrival does not re-wake the older job early');
  assert.equal(f.list(fresh).length,1,'new arrival is not re-woken early either');
});

test('a named wake for newer work still tells the worker to claim oldest first',t=>{
  const f=fixture(t), fresh='fixture_newer_named_job';
  f.advance(1);
  f.submit(fresh);
  const event=JSON.parse(f.list(fresh)[0].body);
  assert.equal(event.data.request_id,fresh,'exact-job routing is preserved');
  assert.match(event.data.title,/claim oldest first via list_pending/);
});

test('queue-head title counts the lane set aside for the named queue head',t=>{
  const f=fixture(t), fresh='fixture_legacy_newer_job';
  f.advance(1);
  f.submit(fresh);
  // A legacy ownerless newer job is not ordinary, so its wake names the queue head,
  // whose set-aside lane counts as free in the wake's free_lanes and must count in its title too.
  f.store.db.prepare('UPDATE assignments SET owner_hash=NULL WHERE request_id=?').run(fresh);
  f.store.db.prepare('DELETE FROM notifications WHERE request_id=?').run(fresh);
  f.store.admissionReservation=worker=>worker==='dot'?{request_id:request,subscription_id:sub}:null;
  const subRow=f.store.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(sub);
  f.store.submitWake(fresh,subRow);
  const event=JSON.parse(f.list(fresh).at(-1).body);
  assert.equal(event.data.request_id,request);
  assert.equal(event.data.free_lanes,8);
  assert.match(event.data.title,/\(8 free lanes\)/);
  assert.match(event.data.title,/claim oldest first via list_pending/);
});

test('eight distinct callbacks fill eight lanes for a worker that claims one job per callback',t=>{
  const f=fixture(t), ids=[request];
  for(let i=1;i<10;i++){
    const id=`fixture_work_${i}`;
    ids.push(id);
    f.advance(1);
    f.submit(id);
  }
  // Transport previously accepted each submission without starting a run.
  for(const id of ids){
    const first=f.store.startAttempt(f.list(id)[0].id,null);
    assert(first);
    f.store.finishAttempt(first.id,first.attempt_id,'delivered');
  }
  f.advance(100_000);
  f.observe(8);
  const limits={...f.store.limits,laneCapacity:8};
  assert.equal(f.tick(limits),8,'one independently deliverable opportunity for each free lane');
  const activated=new Set();
  for(const id of ids){
    const candidates=f.list(id).filter(row=>row.wake_kind==='rewake');
    assert(candidates.length<=1,'only one new wake per job');
    if(!candidates.length) continue;
    const sent=f.store.startAttempt(candidates[0].id,null);
    assert(sent);
    const event=JSON.parse(sent.body);
    assert.equal(event.data.request_id,id);
    assert(!activated.has(id));
    activated.add(id);
    const claim=f.store.claim(event.data.request_id,`run-${id}`,subject,8,null,'dot',`acquire-${id}`,60000,null,connection);
    assert(claim.claim_id);
    f.store.finishAttempt(sent.id,sent.attempt_id,'delivered');
  }
  assert.deepEqual([...activated],ids.slice(0,8));
  assert.equal(f.store.laneState(subject,'dot',8,8).free_lanes,0);
  assert.equal(f.tick(limits),0,'queued work cannot exceed the worker lane budget');
});


test('an unresolved old queue-head alias fences only its named job',t=>{
  const f=fixture(t), second='fixture_second_job', third='fixture_third_job';
  f.submit(second);
  f.submit(third);
  for(const id of [request,second,third]){
    const wake=f.list(id)[0], sent=f.store.startAttempt(wake.id,null);
    assert(sent);
    f.store.finishAttempt(sent.id,sent.attempt_id,'delivered');
  }
  // The previous bridge could associate a new submission with another job's ID.
  f.store.db.prepare("UPDATE notifications SET state='uncertain',body=json_set(body,'$.data.request_id',?) WHERE id=?")
    .run(request,f.list(third)[0].id);
  f.advance(100_000);
  f.observe(2);
  assert.equal(f.tick(),1);
  assert.equal(f.list(request).length,1);
  assert.equal(f.list(third).length,1);
  assert.equal(f.list(second).at(-1).wake_kind,'rewake');
});

test('a recent wake for another job leaves room for an older ready job',t=>{
  const f=fixture(t),later='fixture_recent_wake_job';
  const deliver=id=>{
    const initial=f.list(id)[0],sent=f.store.startAttempt(initial.id,null);
    assert(sent);
    f.store.finishAttempt(initial.id,sent.attempt_id,'delivered');
  };
  deliver(request);
  f.advance(100_000);
  f.submit(later);
  deliver(later);
  f.observe(2);
  assert.equal(f.tick(),1);
  const retry=f.list(request).at(-1);
  assert.equal(retry.wake_kind,'rewake');
  const started=f.store.startAttempt(retry.id,null);
  assert(started);
  f.store.finishAttempt(retry.id,started.attempt_id,'delivered');
  assert.equal(f.tick(),0,'the two delivered jobs occupy both wake opportunities');
});

test('a current zero prevents an initial callback without discarding it',t=>{
  const f=fixture(t), initial=f.list()[0];
  f.observe(0);
  assert.equal(f.store.due().some(row=>row.id===initial.id),false);
  assert.equal(f.store.startAttempt(initial.id,null),null);
  assert.equal(f.list()[0].state,'pending');
  f.observe(1);
  assert.equal(f.store.due().some(row=>row.id===initial.id),true);
  assert(f.store.startAttempt(initial.id,null));
});


test('a named wake on the batch route leads with queue acquisition guidance',t=>{
  const f=fixture(t,{batchWorkerWakes:true}), initial=f.list()[0];
  const notification=JSON.parse(initial.body);
  assert.equal(notification.data.request_id,request);
  assert.match(notification.data.title,/list_pending.*claim_command/);
  assert.match(notification.data.title,/one batch/);
  assert.ok(notification.data.title.length<=160);
  const started=f.store.startAttempt(initial.id,null);
  assert(started);
  f.store.finishAttempt(initial.id,started.attempt_id,'delivered');
  f.advance(100_000);
  f.observe(4);
  assert.equal(f.tick(),1);
  assert.deepEqual(JSON.parse(f.list().at(-1).body).data,notification.data);
});
test('lease-expired requeue with a failed earlier wake gets exactly one fresh wake',t=>{
  const f=fixture(t), initial=f.list()[0];
  const sent=f.store.startAttempt(initial.id,null);
  assert(sent);
  f.store.finishAttempt(initial.id,sent.attempt_id,'failed','HTTP 500');
  const grant=f.store.claim(request,'fixture-claimant',subject,6,null,'dot','fixture-acq',1000,null,connection);
  assert(grant.claim_id);
  f.advance(100_000);
  const abandoned=f.store.abandon(request,{actor:'system',reason:'lease_expired'});
  assert.equal(abandoned.status,'queued');
  // The failed submit wake is superseded by one fresh pending wake instead
  // of deadlocking on the prior-delivered requirement.
  assert.deepEqual(f.list().map(row=>[row.wake_kind,row.state]),[['submit','suppressed'],['submit','pending']]);
  f.observe(3);
  assert.equal(f.tick(),0,'no second wake inside the cadence');
  assert.equal(f.list().filter(row=>row.state==='pending').length,1,'exactly one fresh wake');
  const fresh=f.list().at(-1), started=f.store.startAttempt(fresh.id,null);
  assert(started,'the fresh wake is deliverable');
  f.store.finishAttempt(fresh.id,started.attempt_id,'delivered');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM pickup_deadlines WHERE request_id=? AND closed_at IS NULL').get(request).n,1,
    'delivery opens a pickup deadline, so eligible_not_woken drops');
});

test('status names the gate holding a not-woken job',t=>{
  const f=fixture(t), initial=f.list()[0];
  const sent=f.store.startAttempt(initial.id,null);
  assert(sent);
  f.store.finishAttempt(initial.id,sent.attempt_id,'failed','HTTP 500');
  f.advance(100_000);
  f.observe(3);
  const pickup=f.store.status().by_worker['dot'].pickup;
  assert.equal(pickup.eligible_not_woken,1,JSON.stringify(pickup));
  assert.deepEqual(pickup.eligible_not_woken_reasons,{prior_wake_not_delivered:1});
});

test('a never-sent wake for a job that left the queue does not hold re-wakes shut',t=>{
  const f=fixture(t),gone='fixture_left_queue_job',waiting='fixture_still_queued_job';
  const initial=f.list()[0], sent=f.store.startAttempt(initial.id,null);
  assert(sent);
  f.store.finishAttempt(initial.id,sent.attempt_id,'delivered');
  // Another job's wake is never sent, and that job is claimed from list_pending.
  f.advance(1);f.submit(gone);
  const orphan=f.list(gone)[0];
  assert.equal(orphan.state,'pending');
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; this job sits in its own profile (domain) so it can be claimed while the initial job stays queued.
  f.store.db.prepare("UPDATE assignments SET required_capabilities=? WHERE request_id=?").run('["w1-fixture-other"]',gone);
  assert(f.store.claim(gone,'fixture-claimant',subject,6,null,'dot','fixture-acq-gone',60000,null,connection).claim_id);
  f.advance(100_000);
  f.observe(1);
  assert.equal(f.tick(),1,'the free lane gets a re-wake');
  assert.equal(f.list().at(-1).wake_kind,'rewake');
  const retired=f.store.db.prepare('SELECT state,attempts,last_error FROM notifications WHERE id=?').get(orphan.id);
  assert.deepEqual({...retired},{state:'suppressed',attempts:0,last_error:'job left the queue before this wake was sent'});
  // A queued job's own unsent wake is its wake evidence and stays.
  f.advance(1);f.submit(waiting);
  const kept=f.list(waiting)[0];
  f.advance(100_000);f.tick();
  assert.equal(f.store.db.prepare('SELECT state FROM notifications WHERE id=?').get(kept.id).state,'pending');
});

test('a job put back in the queue after its unsent wake was retired can be woken again',t=>{
  const f=fixture(t),gone='fixture_released_job';
  const initial=f.list()[0], sent=f.store.startAttempt(initial.id,null);
  f.store.finishAttempt(initial.id,sent.attempt_id,'delivered');
  assert(f.store.claim(request,'fixture-claimant',subject,6,null,'dot','fixture-acq-head',60000,null,connection).claim_id);
  f.advance(1);f.submit(gone);
  const grant=f.store.claim(gone,'fixture-claimant',subject,6,null,'dot','fixture-acq-gone',3_600_000,null,connection);
  assert(grant.claim_id);
  // Retirement runs only while some job is queued.
  f.advance(1);f.submit('fixture_other_queued_job');
  f.advance(100_000);f.observe(2);f.tick();
  assert.equal(f.list(gone)[0].state,'suppressed');
  f.store.releaseWorkerClaim(gone,grant.claim_id,grant.epoch??1,'fixture release',{subject,worker:'dot',connectionId:connection});
  // The fresh wake on release is skipped when the subscription cannot take it
  // then (inactive, repository pin not ready); model that by removing it.
  f.store.db.prepare("DELETE FROM notifications WHERE request_id=? AND state='pending'").run(gone);
  assert.equal(f.store.ordinaryRewakeGate(f.store.activeSubscriptions()[0],gone,{...f.store.limits,rewakeMs:0}),null);
  f.advance(100_000);f.observe(2);
  assert.equal(f.tick(),1);
  assert.equal(f.list(gone).at(-1).wake_kind,'rewake');
});

test('an unsent wake that names a queue head which left the queue does not hold re-wakes shut',t=>{
  const f=fixture(t),next='fixture_next_job';
  f.advance(1);f.submit(next);
  const row=f.list(next)[0];
  assert.equal(row.state,'pending');
  // A bridge before this one could write the queue head's ID into another job's wake.
  f.store.db.prepare("UPDATE notifications SET body=json_set(body,'$.data.request_id',?) WHERE id=?").run(request,row.id);
  assert(f.store.claim(request,'fixture-claimant',subject,6,null,'dot','fixture-acq-head',60000,null,connection).claim_id);
  f.advance(100_000);f.observe(1);
  assert.equal(f.tick(),1,'the retired row no longer fills the wave');
  assert.equal(f.store.db.prepare('SELECT state FROM notifications WHERE id=?').get(row.id).state,'suppressed');
  assert.equal(f.list(next).at(-1).wake_kind,'rewake');
});

test('a re-wake dropped as stale before it was sent does not fence the job forever',t=>{
  const f=fixture(t), initial=f.list()[0], sent=f.store.startAttempt(initial.id,null);
  f.store.finishAttempt(initial.id,sent.attempt_id,'delivered');
  f.advance(100_000);f.observe(1);
  assert.equal(f.tick(),1);
  const rewake=f.list().at(-1);
  assert.equal(rewake.wake_kind,'rewake');
  // The worker reports no free lane before the re-wake is sent.
  f.observe(0);
  assert.equal(f.store.startAttempt(rewake.id,null),null);
  const dropped=f.store.db.prepare('SELECT state,attempt_id,last_error FROM notifications WHERE id=?').get(rewake.id);
  assert.equal(dropped.state,'suppressed');assert.equal(dropped.attempt_id,null);
  assert.match(dropped.last_error,/^re-wake not sent: /);
  f.advance(100_000);f.observe(1);
  assert.equal(f.tick(),1,'the job is woken again once a lane is free');
  assert.equal(f.list().at(-1).wake_kind,'rewake');
});

// A worker that keeps its own list of running jobs must be able to tell, from get and from a wake, which jobs use its
// slots. Otherwise it counts finished or lapsed jobs as full slots and stops claiming while work waits.
function slotFixture(t){
  const home=mkdtempSync(join(tmpdir(),'slot-truth-')),file=join(home,'fixture.db');
  let now=Date.parse('2026-12-15T01:00:00.000Z');
  const store=new Store(file,{capacity:8,now:()=>now,workers,destinationProfile:()=>workers,connectionIsLive:id=>id===connection,batchWorkerWakes:true});
  store.limits={...store.limits,laneCapacity:8};
  t.after(()=>{store.db.close();rmSync(home,{recursive:true,force:true});});
  store.subscribe(sub,'https://inert-slot-truth.invalid/hook','synthetic-fixture-key',
    new Date(now+86400000).toISOString(),subject,'dot',{builtin:true,issuer:'fixture',connection_id:connection,connection:{worker:'dot'}});
  const submit=id=>{
    const a={schema_version:1,request_id:id,expected_output:'exact fixture',brief:`synthetic work ${id}`,inputs:[],execution_scope:'read-only'};
    store.submit(a,{mode:'none'},null,'fixture-owner',false,null,'normal',null,a,null,'dot','worker','worker',
      null,null,null,null,null,null,null,null,null,null,true);
  };
  const claim=(id,leaseMs=3_600_000)=>store.claim(id,`acq-${id}`,subject,8,null,'dot',`acq-${id}`,leaseMs,null,connection);
  const wake=id=>JSON.parse(store.db.prepare("SELECT body FROM notifications WHERE kind='event' AND request_id=? ORDER BY rowid DESC LIMIT 1").get(id).body).data;
  return {store,submit,claim,wake,advance:ms=>{now+=ms;}};
}

test('a named wake carries the free-lane count the bridge sees for the worker',t=>{
  const f=slotFixture(t);
  f.submit('slot_job_a');
  assert.equal(f.wake('slot_job_a').free_lanes,8);
  assert.match(f.wake('slot_job_a').title,/you have 8 free lanes/);
  assert.ok(f.claim('slot_job_a').claim_id);
  f.submit('slot_job_b');
  const data=f.wake('slot_job_b');
  assert.equal(data.free_lanes,7);
  assert.match(data.title,/you have 7 free lanes/);
  assert.ok(data.title.length<=160);
  assert.deepEqual(Object.keys(data).sort(),['free_lanes','request_id','title']);
  // The delivery guard sends this body: a wake it refused would be suppressed, and the worker would never wake.
  for(const id of ['slot_job_a','slot_job_b']){
    const body=f.store.db.prepare("SELECT body FROM notifications WHERE kind='event' AND request_id=? ORDER BY rowid DESC LIMIT 1").get(id).body;
    assert.equal(workerWakeBodyRefusal(body),null,body);
  }
});

test('a worker that opens a job hears which of its other jobs nobody has touched for five minutes',t=>{
  const f=slotFixture(t);
  const quiet=(id,who=subject,worker='dot',conn=connection)=>f.store.quietHeldJobs(who,worker,conn,id);
  for(const id of ['job_forgotten','job_busy','job_new','job_theirs'])f.submit(id);
  f.claim('job_forgotten',3_600_000);const busy=f.claim('job_busy',3_600_000);
  f.advance(4*60_000);
  assert.deepEqual(quiet('job_new'),[],'four quiet minutes are not enough');
  f.store.progress('job_busy',busy.claim_id,'Half of the files are read.',subject,false,'dot',null,null,connection);
  f.advance(2*60_000);
  f.claim('job_new',3_600_000);
  assert.deepEqual(quiet('job_new'),['job_forgotten']);
  assert.deepEqual(quiet('job_forgotten'),[],'the job it opens is not named to itself');
  assert.deepEqual(quiet('job_new','other-subject'),[],'nobody else hears of it');
  assert.deepEqual(quiet('job_new',subject,'muse'),[]);
  assert.deepEqual(quiet('job_new',subject,'dot','another-connection'),[]);
});

test('get says whether the caller\'s own live claim holds the job, and says slot free only when no lane is charged',t=>{
  const f=slotFixture(t);
  const facts=(id,worker='dot',who=subject)=>f.store.workerSlotFacts(f.store.get(id),worker,who);
  // Every job's uses_your_lane must agree with the free-lane count the wake and list_pending report.
  const agrees=()=>{
    const used=['job_live','job_done','job_lapsed','job_waiting'].filter(id=>facts(id).uses_your_lane).length;
    assert.equal(f.store.freeLanes(subject,'dot',8,8),8-used);
  };
  f.submit('job_live');f.submit('job_done');f.submit('job_lapsed');f.submit('job_waiting');
  const live=f.claim('job_live'), done=f.claim('job_done');
  f.claim('job_lapsed',60_000);
  assert.deepEqual(facts('job_live'),{holds_your_slot:true,uses_your_lane:true});
  // Another session of the same worker does not hold the job: it cannot progress or finish this claim.
  assert.equal(facts('job_live','dot','other-subject').holds_your_slot,false);
  assert.match(facts('job_live','dot','other-subject').slot_note,/^Not yours/);
  // Another worker neither holds the job nor pays a lane for it.
  assert.deepEqual(facts('job_live','muse'),{holds_your_slot:false,uses_your_lane:false,
    slot_note:'Not yours; slot free. No live claim of yours holds it and it uses none of your lanes. Drop it from your active list and stop calling get on it.'});
  agrees();

  f.store.finish('job_done',done.claim_id,'completed','fixture','private report',subject,null,'dot',null,null,connection);
  const finished=facts('job_done');
  assert.equal(finished.holds_your_slot,false);assert.equal(finished.uses_your_lane,false);
  assert.match(finished.slot_note,/^Not yours; slot free\. It is finished and it uses none of your lanes\..*stop calling get/);
  agrees();

  // A lapsed lease holds the job for nobody, but its lane stays charged until the bridge sweeps it: never "slot free" then.
  f.advance(10*60_000);
  const lapsed=facts('job_lapsed');
  assert.equal(lapsed.holds_your_slot,false);
  if(lapsed.uses_your_lane) assert.match(lapsed.slot_note,/^Not yours: no live claim of yours holds it, so do not work on it\. It still uses one of your lanes/);
  else assert.match(lapsed.slot_note,/^Not yours; slot free\./);
  assert.equal(facts('job_live').holds_your_slot,true);
  agrees();

  // A queued job never claimed: nothing here says an earlier claim existed.
  assert.deepEqual(facts('job_waiting'),{holds_your_slot:false,uses_your_lane:false,
    slot_note:'Not yours; slot free. You hold no live claim on this job; it is queued. Claim it to work on it; otherwise leave it.'});
  assert.ok(live.claim_id);
});

test('never-sent submit wake does not ring after sole job was claimed by polling',t=>{
  const f=fixture(t), initial=f.list()[0];
  f.store.claim(request,'fixture-claimant',subject,6,null,'dot','fixture-acq',60000,null,connection);
  assert.equal(f.tick(),0);
  assert.equal(f.store.startAttempt(initial.id,null),null);
  const row=f.list()[0];assert.equal(row.state,'suppressed');assert.equal(row.attempts,0);assert.equal(row.last_error,"job left the queue before this wake was sent");
});

// A worker whose address accepts every wake while no agent starts: 1,903 wakes went out in one such day, and nobody was told.
function silentFixture(t) {
  const f=fixture(t,{},3*86_400_000);
  f.store.recordWorkerCall(subject,'progress','dot');
  f.advance(1000);
  const sent=[];
  const deliver=()=>{for(const row of f.store.db.prepare("SELECT id FROM notifications WHERE state='pending' AND kind='event' ORDER BY rowid").all()) {
    const started=f.store.startAttempt(row.id,null);
    if(started) {f.store.finishAttempt(row.id,started.attempt_id,'delivered');sent.push(f.store.nowMs());}
  }};
  const run=minutes=>{const from=sent.length;for(let i=0;i<minutes*2;i++){deliver();f.advance(30_000);f.tick();}return sent.slice(from);};
  return {f,run,sent,deliver};
}
test('wakes that nobody answers slow down for the whole worker, never stop, and the status names them',t=>{
  const {f,run}=silentFixture(t);
  for(let i=2;i<=6;i++) f.submit(`fixture_waiting_job_${i}`);
  run(5);
  assert.equal(f.store.status().by_worker.dot.unanswered_wakes,undefined,'a few minutes without a call are usual');
  const day=run(24*60);
  assert(day.length<150,`${day.length} wakes in a day`);
  const late=run(3*60), gaps=late.slice(1).map((at,i)=>at-late[i]);
  assert(late.length>=11,'the repeat goes on as long as a job waits');
  assert(gaps.every(gap=>gap<=16*60_000),'never left alone for longer than a quarter of an hour');
  assert(gaps.every(gap=>gap>=14*60_000),'one repeat for the worker, not one for each job');
  const quiet=f.store.status().by_worker.dot.unanswered_wakes;
  assert.equal(quiet.since,'2026-12-05T17:00:01.000Z');
  assert(quiet.count>=100&&quiet.count<250,`${quiet.count} counted`);
});
test('the first call of a silent worker brings the usual wakes back, and a new job never waits for the slow repeat',t=>{
  const {f,run,sent,deliver}=silentFixture(t);
  run(6*60);
  const before=sent.length;
  f.submit('fixture_new_job');deliver();
  assert.equal(sent.length,before+1,'a new job sends its own wake at once');
  f.store.recordWorkerCall(subject,'list_pending','dot');
  assert.equal(f.store.status().by_worker.dot.unanswered_wakes,undefined);
  assert(run(4).length>=2,'after a call the usual repeat is back');
});
test('a worker that holds a job may work without a call: it is not said to be silent, and its wakes keep their pace',t=>{
  const {f,run}=silentFixture(t);
  f.submit('fixture_second_job');
  f.store.claim(request,'fixture-claimant',subject,6,null,'dot','fixture-acq',60*60_000,null,connection);
  f.advance(1000);
  assert(run(20).length>=8,'the second job is announced at the usual pace');
  assert.equal(f.store.status().by_worker.dot.unanswered_wakes,undefined);
  assert.equal(f.store.quietWorker('dot'),null);
});
test('the status screen and the sender read the same plain sentence, with what to do',()=>{
  const now=Date.parse('2027-01-02T02:37:00.000Z'), unanswered_wakes={since:'2027-01-01T08:08:00.000Z',count:96};
  const line='finch does not answer: Dalan has woken it 96 times in the last 18 hours, and it has not called back. Open the app where finch runs and write there: "Take the next Dalan job."';
  assert.equal(silentWakesLine('finch',unanswered_wakes,now),line);
  assert.match(silentWakesLine('finch',{since:new Date(now-61_000).toISOString(),count:1},now),/woken it once in the last 1 minute,/);
  const screen=formatStatusScreen({oldest_queue_age_ms:60_000,by_worker:{finch:{counts:[{status:'queued',count:3}],last_call_at:'2027-01-01T08:08:00.000Z',wake_mode:{evidenced_mode:'push'},unanswered_wakes}}},{home:'/fixture',now});
  assert(screen.includes('Dalan is running, but 3 jobs wait for finch, which does not answer.'),screen);
  assert(screen.replace(/\s+/g,' ').includes(line),screen);
});
