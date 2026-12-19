import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from './store.mjs';
import {formatStatusSummary} from './status-summary.mjs';
import {destinationDisclosure,parseWorkers} from './workers.mjs';
import {workerPushStatus} from './worker-push-status.mjs';
const assignment=request_id=>({schema_version:1,request_id,brief:'Inert status input',inputs:[],execution_scope:'read-only',expected_output:'one observation'});
const at=ms=>new Date(ms).toISOString();

test('per-worker push statuses exclude blocked/claimed work and remain observational',()=>{
  const dir=mkdtempSync(join(tmpdir(),'dalan-push-status-fixture-'));
  let now=Date.parse('2026-12-05T00:00:00.000Z');
  const connections=worker=>({issuer:'inert',subject:worker+'_subject',client_id:'fixture'});
  const names=['ready','expired','poller','quiet','revoked','untouched'];
  const workers=parseWorkers({workers:Object.fromEntries(names.map(w=>[w,{connections:[connections(w)]}])),default_execution:'none'});
  const store=new Store(join(dir,'bridge.db'),{workers,now:()=>now});
  const submit=(id,w)=>store.submit(assignment(id),{mode:'none'},null,'fixture owner',false,null,'normal',null,assignment(id),null,w);
  const sub=(w,expiry)=>store.subscribe('sub_'+w,'https://fixture.invalid/hook','inert fixture secret',at(expiry),connections(w).subject,w,connections(w));
  try{
    for(const w of names.filter(w=>w!=='untouched'))submit('fixture_'+w,w);
    sub('ready',now+60_000);sub('expired',now+1_000);sub('revoked',now+60_000);
    store.unsubscribe('sub_revoked');
    store.recordWorkerCall(connections('poller').subject,'list_pending','poller');
    store.claim('fixture_quiet','claimer',connections('quiet').subject,8,undefined,'quiet');
    submit('fixture_blocked','quiet');
    store.db.prepare("INSERT INTO pr_claim_blocks VALUES(?,?,?,?)").run('fixture_blocked','pinned','observed',at(now));
    now+=2_000;
    const by=store.status().by_worker;
    assert.equal(by.ready.event_subscription.state,'live_verified');
    assert.equal(by.ready.queued_without_active_subscription,false);
    assert.equal(by.ready.event_subscription.pickup_qualification,'not_observed');
    assert.equal(by.expired.event_subscription.state,'expired');
    assert.equal(by.expired.event_subscription.last_expired_at,at(now-1000));
    assert.equal(by.expired.event_subscription.alert,'queued_without_previously_verified_push');
    assert.equal(by.revoked.event_subscription.state,'revoked');
    assert.equal(by.poller.event_subscription.state,'polling_observed_push_unverified');
    assert.ok(by.poller.event_subscription.last_poll_at);
    assert.equal(by.poller.event_subscription.pickup_qualification,'not_observed');
    assert.equal(by.poller.event_subscription.alert,'queued_without_known_live_push');
    assert.equal(by.quiet.event_subscription.eligible_queued,0);
    assert.equal(by.quiet.event_subscription.alert,null);
    assert.equal(by.untouched.event_subscription.alert,null);
    assert(!JSON.stringify(by.expired.event_subscription).includes('fixture.invalid'));
    const printed=formatStatusSummary(store.status(),{home:dir,now});
    assert.match(printed,/Worker expired: .*no verified push \(last subscription expired\)/);
    assert.match(printed,/Worker poller: .*no verified push \(polling observed\)/);
    assert.doesNotMatch(printed,/Worker quiet: .*no verified push/);
    assert.equal(store.get('fixture_expired').status,'queued');
  }finally{store.db.close();rmSync(dir,{recursive:true,force:true});}
});
test('push status counts only queued work with a current approved destination',()=>{
  const worker='dot',now=Date.parse('2026-12-05T00:00:00.000Z');
  const profile=provider=>parseWorkers({workers:{[worker]:{
    connections:[{issuer:'inert',subject:'fixture subject',client_id:'fixture'}],
    destination:{operator:'fixture',provider,data_categories:['assignment'],retention:null,training:null,terms:null}
  }},default_execution:'none'});
  let current=profile('Provider A');
  const store=new Store(':memory:',{workers:current,now:()=>now,destinationProfile:()=>current});
  const work=assignment('fixture_stale_destination'),delivery={mode:'none'};
  const revision=destinationDisclosure(current,worker,'none',work).revision;
  const push=()=>store.status().by_worker[worker].event_subscription;
  try {
    store.submit(work,delivery,null,'fixture owner',false,null,'normal',null,work,null,worker,
      'none','none',null,null,null,null,revision);
    assert.equal(push().eligible_queued,1);
    assert.equal(push().alert,'queued_without_known_live_push');
    current=profile('Provider B');
    assert.equal(push().eligible_queued,0);
    assert.equal(push().alert,null);
    assert.equal(store.get(work.request_id).status,'queued');
    assert.equal(store.get(work.request_id).destination_changed,undefined);
    current=profile('Provider A');
    assert.equal(push().eligible_queued,1);
  } finally { store.db.close(); }
});

test('unmanaged route labels the observation without naming a provider failure',()=>{
  const s=workerPushStatus({eligible:1,liveCount:0,last:null,lastPoll:null,lastExpiry:null,now:0,routeManaged:false});
  assert.equal(s.state,'unmanaged');
  assert.equal(s.alert,'queued_without_known_live_push');
  assert.equal(s.last_verified_at,null);
});

test('a configured signal route remains available after a push subscription expires',()=>{
  const observation={eligible:1,liveCount:0,last:null,lastPoll:null,lastExpiry:null,now:60_000,routeManaged:true,signalPoll:true};
  const poll=workerPushStatus(observation);
  assert.equal(poll.state,'signal_poll');
  assert.equal(poll.alert,null);
  assert.equal(poll.verified_live_subscriptions,0);
  assert.equal(poll.last_poll_at,null);
  const stopped=workerPushStatus({...observation,last:{state:'active',verified_at:at(0),expires_at:at(1)}});
  assert.equal(stopped.state,'signal_poll');
  assert.equal(stopped.alert,null);
  assert.equal(stopped.queued_without_verified_subscription,false);
  assert.equal(stopped.verified_live_subscriptions,0);
  assert.equal(stopped.last_verified_at,at(0));
  assert.equal(stopped.last_expiry_boundary_at,at(1));
});

test('signal pickup status distinguishes a quiet hook from a queue still awaiting its first poll',()=>{
  const crossed=Date.parse('2026-12-05T00:05:00.000Z');
  const route={eligible:2,oldestEligibleAt:at(crossed-181_000),liveCount:0,last:null,
    lastPoll:at(crossed-200_000),lastExpiry:null,now:crossed,routeManaged:true,signalPoll:true};
  const stale=workerPushStatus(route);
  assert.equal(stale.pickup_poll.state,'stale');
  assert.equal(stale.alert,'eligible_work_awaiting_signal_poll');
  assert.equal(stale.queued_without_verified_subscription,false);
  const arrived=workerPushStatus({...route,lastPoll:at(crossed-30_000)});
  assert.equal(arrived.pickup_poll.state,'observed');
  assert.equal(arrived.alert,null);
  const newQueue=workerPushStatus({...route,oldestEligibleAt:at(crossed-10_000)});
  assert.equal(newQueue.pickup_poll.state,'waiting');
  assert.equal(newQueue.alert,null);
  const noQueue=workerPushStatus({...route,eligible:0,oldestEligibleAt:null});
  assert.equal(noQueue.pickup_poll.state,'idle');
  assert.equal(noQueue.alert,null);
});

const fakeClock=Date.parse('2026-12-05T00:05:00.000Z');
const signalStatus=overrides=>workerPushStatus({
  eligible:1,oldestEligibleAt:at(fakeClock-180_000),liveCount:0,
  last:null,lastPoll:null,lastExpiry:null,now:fakeClock,routeManaged:true,signalPoll:true,...overrides
});

test('known signal timing observes the exact grace and coverage boundaries',()=>{
  assert.deepEqual(signalStatus({now:fakeClock-1}).pickup_poll,{state:'waiting',expected_within_ms:180_000});
  const due=signalStatus({});
  assert.deepEqual(due.pickup_poll,{state:'stale',expected_within_ms:180_000});
  assert.equal(due.alert,'eligible_work_awaiting_signal_poll');
  const pollAtQueue=signalStatus({lastPoll:at(fakeClock-180_000),now:fakeClock-1});
  assert.equal(pollAtQueue.pickup_poll.state,'observed');
  assert.equal(pollAtQueue.alert,null);
  assert.equal(signalStatus({lastPoll:at(fakeClock)}).pickup_poll.state,'observed');
  assert.equal(signalStatus({lastPoll:at(fakeClock-180_001)}).pickup_poll.state,'stale');
});

test('eligible signal work with unavailable or invalid queue timing is never idle, observed or stale',()=>{
  for(const [oldestEligibleAt,reason] of [
    [null,'oldest_eligible_at_missing'],[undefined,'oldest_eligible_at_missing'],
    ['not-a-time','oldest_eligible_at_invalid'],['2026-12-05','oldest_eligible_at_invalid'],
    [at(fakeClock+1),'oldest_eligible_at_future'],
  ]){
    for(const lastPoll of [null,at(fakeClock)]){
      const status=signalStatus({oldestEligibleAt,lastPoll});
      assert.deepEqual(status.pickup_poll,{state:'timing_unverified',reason,expected_within_ms:180_000});
      assert.equal(status.alert,null);
      assert.equal(status.queued_without_verified_subscription,false);
    }
  }
});

test('a future, malformed or unavailable signal poll is not evidence of coverage or staleness',()=>{
  for(const [lastPoll,reason] of [
    [at(fakeClock+1),'last_poll_at_future'],
    ['not-a-time','last_poll_at_invalid'],['2026-12-05','last_poll_at_invalid'],
    [undefined,'last_poll_at_unavailable'],
  ]){
    const status=signalStatus({lastPoll});
    assert.deepEqual(status.pickup_poll,{state:'timing_unverified',reason,expected_within_ms:180_000});
    assert.equal(status.alert,null);
  }
  assert.equal(signalStatus({lastPoll:null}).pickup_poll.state,'stale','known absence of a poll is not unknown timing');
});

test('a missing reference clock stays unknown, but empty queues and live subscriptions keep precedence',()=>{
  for(const now of [undefined,null,NaN,Infinity]){
    const unknown=signalStatus({now,lastPoll:at(fakeClock)});
    assert.deepEqual(unknown.pickup_poll,{state:'timing_unverified',reason:'reference_clock_unavailable',expected_within_ms:180_000});
    assert.equal(unknown.alert,null);
    const idle=signalStatus({now,eligible:0,oldestEligibleAt:null,lastPoll:at(fakeClock+1)});
    assert.deepEqual(idle.pickup_poll,{state:'idle',expected_within_ms:180_000});
    assert.equal(idle.alert,null);
    const live=signalStatus({now,liveCount:1,oldestEligibleAt:null});
    assert.equal(live.state,'live_verified');
    assert.equal(live.pickup_poll,undefined);
    assert.equal(live.alert,null);
  }
});

test('public polling evidence ignores a future timestamp even on the non-signal route',()=>{
  const future=signalStatus({signalPoll:false,lastPoll:at(fakeClock+1)});
  assert.equal(future.state,'never_verified');
  assert.equal(future.last_poll_at,null);
  assert.equal(future.alert,'queued_without_known_live_push');
  const valid=signalStatus({signalPoll:false,lastPoll:at(fakeClock)});
  assert.equal(valid.state,'polling_observed_push_unverified');
  assert.equal(valid.last_poll_at,at(fakeClock));
  const unknownClock=signalStatus({signalPoll:false,lastPoll:at(fakeClock),now:null});
  assert.equal(unknownClock.state,'never_verified');
  assert.equal(unknownClock.last_poll_at,null);
  const live=signalStatus({liveCount:1,lastPoll:at(fakeClock+1)});
  assert.equal(live.state,'live_verified');
  assert.equal(live.last_poll_at,null);
});

test('wake correlation does not join a different worker, release, or connection; matching time is not push proof',async()=>{
  const {createPhaseTrace}=await import('./phase-trace.mjs');
  const createdAt=at(1000),event={id:'fixture-delivery',request_id:'fixture_job',created_at:createdAt};
  const a={releaseId:'fixture-release-1',connectionId:'fixture-connection-a',subscriptionId:'fixture-subscription'};
  const now=()=>2600;
  function run(wakeWorker,claimWorker,wakeScope,claimScope,handoff=false,subscriptionStillVerified=()=>true){
    const logs=[];
    const trace=createPhaseTrace({log:x=>logs.push(x),now,subscriptionStillVerified});
    trace.wake({item:event,worker:wakeWorker,attemptAt:2000,ackMs:15,status:200,state:'delivered',pickup:wakeScope});
    trace.claimed({requestId:event.request_id,worker:claimWorker,subject:'fixture subject',claimId:'fixture-claim',
      handoff,createdAt,pickup:claimScope});
    return logs.at(-1);
  }
  for(const row of [
    run('muse','dot',a,a),run('dot','dot',a,{...a,releaseId:'fixture-release-2'}),
    run('dot','dot',a,{...a,connectionId:'fixture-connection-b'}),
    run('dot','dot',a,undefined),run('dot','dot',a,a,true),run('dot','dot',a,a,false,()=>false),
  ]){
    assert.equal(row.wake_attempt_at,null);
    assert.equal(row.wake_ack_ms,null);
    assert.equal(row.push_receipt,null);
  }
  assert.deepEqual(run('dot','dot',a,a).push_receipt,{
    event_id:event.id,subscription_id:a.subscriptionId,release_id:a.releaseId,
    state:'matching_transport_ack_not_pickup_proof',
  });
});
