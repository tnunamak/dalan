import assert from 'node:assert/strict';
// These fixtures model a qualified route (w1QualifiedReservationWidth 8) so multi-slot batch rules stay covered; the
// unqualified width-1 default (W1-03, Amendment 6) is tested in 'an unqualified route reserves one seat per batch poll'.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { w1Live } from './w1-chooser.mjs';
import { LEGACY_PROFILE } from './workers.mjs';
import { preflightPR } from './pr-preflight.mjs';
import { formatStatusSummary } from './status-summary.mjs';

const subject='local-principal',worker='dot',claimant='batch-fixture';
const start=Date.parse('2026-11-27T00:00:00Z');
const options={next:2,available:2,worker,subject,claimant,connectionId:null,acquisitionId:'fixture-batch',leaseMs:60_000};

function fixture(t,ids,config={}) {
  const root=mkdtempSync(path.join(os.tmpdir(),'dalan-batch-'));
  const file=path.join(root,'store.db');
  let now=start;
  const stores=[];
  const open=()=>{
    const store=new Store(file,{w1QualifiedReservationWidth:8,now:()=>now,...config});
    stores.push(store);
    return store;
  };
  t.after(()=>{
    for(const store of stores) store.db.close();
    rmSync(root,{recursive:true,force:true});
  });
  const store=open();
  for(const request_id of ids) store.submit({
    schema_version:1,request_id,brief:'Batch acquisition fixture.',inputs:[],
    expected_output:'Result',execution_scope:'read-only',
  },{mode:'none'},null,'owner');
  return {store,open,advance:ms=>{now+=ms;}};
}

const take=(store,opts=options)=>(id,acquisition_id,mode)=>
  store.claim(id,claimant,subject,8,null,worker,acquisition_id,opts.leaseMs,undefined,opts.connectionId,mode);
const impossible=()=>assert.fail('no callback may create more claims');
const noGrant=(slot,reason,request_id)=>({slot,...(request_id?{request_id}:{}),status:'not_granted',reason});

test('substantive progress renews the lease and an exact repeat does not',t=>{
  const a='only_progress_fixture',b='recent_work_fixture';
  const {store,advance}=fixture(t,[a,b]);
  // This exercises the hour-long renewable lease, not the separate default work-silence window.
  store.limits.workerClaimSilenceMs={ [worker]:3_600_000 };
  const claim=take(store,{leaseMs:3_600_000});
  const held=claim(a,'idle-work','queued');
  const active=claim(b,'working','queued');
  const deadline=id=>store.get(id).claim.lease_expires_at;
  const original=deadline(a);
  advance(16*60_000);
  store.progress(a,held.claim_id,'First note without work',subject,false,worker);
  const first=deadline(a);
  assert.ok(first>original,'a substantive note must renew the lease');
  advance(43*60_000);
  store.progress(a,held.claim_id,'First note without work',subject,false,worker);
  assert.equal(deadline(a),first,'an exact repeat must not renew the lease');
  store.progress(a,held.claim_id,'Still here',subject,false,worker);
  assert.ok(deadline(a)>first);
  assert.equal(store.get(a).progress.at(-1).note,'Still here');
  assert.equal(store.recordSuccessfulClaimWork(b,held.claim_id,subject,worker),false);
  assert.equal(store.recordSuccessfulClaimWork(b,active.claim_id,subject,worker),true);
  const workDeadline=deadline(b);
  advance(10_000);
  store.progress(b,active.claim_id,'Processing checked input',subject,false,worker);
  assert.ok(deadline(b)>workDeadline);
  advance(51_000);
  store.sweepStaleLeases();
  assert.equal(store.get(a).status,'claimed');
  assert.equal(store.get(b).status,'claimed');
});

test('ordinary fresh claims fill available slots before any lane reports work',async t=>{
  const ids=['uncapped_first_fixture','uncapped_second_fixture','uncapped_third_fixture'];
  const {store}=fixture(t,ids);
  const reply=await store.claimBatch({...options,next:3,available:3,acquisitionId:'uncapped-fixture'},take(store));
  assert.deepEqual(reply.claims.map(x=>x.request_id),ids);
  assert.ok(reply.acquisition_receipt.slots.every(x=>x.status==='granted'));
});

test('an eight-job batch cannot exceed its two open lanes, even with stale advice',async t=>{
  const ids=Array.from({length:8},(_,i)=>'batch_lane_'+i);
  const {store}=fixture(t,ids,{capacity:8,limits:{leaseMs:3600000,laneCapacity:4}});
  const claim=take(store);
  assert.ok(claim(ids[0],'already-running-0','queued').claim_id);
  assert.ok(claim(ids[1],'already-running-1','queued').claim_id);
  const {available}=store.batchClaimRoom(subject,worker,4,8);
  assert.equal(available,2);
  const batch=await store.claimBatch({...options,next:8,available:8,acquisitionId:'lane-cap'},claim);
  assert.deepEqual(batch.claims.map(row=>row.request_id),ids.slice(2,4));
  assert.deepEqual(batch.acquisition_receipt.slots.slice(2),[
    ...ids.slice(4).map((id,i)=>noGrant(i+2,'capacity_unavailable',id)),
    noGrant(6,'no_eligible_work'),noGrant(7,'no_eligible_work'),
  ]);
});

// Live W1 refuses a claim that skips the head of the queue, so a later job cannot be staged to take the lane while the head
// is prepared; the clamp itself is covered under W1 by the eight-job test above.
test('a batch rechecks lane capacity after an asynchronous preparation',{skip:w1Live()&&'live W1 refuses a claim ahead of the head'},async t=>{
  const ids=['prepared_lane_fixture','competing_lane_fixture'];
  const {store}=fixture(t,ids,{capacity:8,limits:{leaseMs:3600000,laneCapacity:1}});
  const claim=take(store);
  const batch=await store.claimBatch({...options,next:1,available:1,acquisitionId:'lane-race'},async(...args)=>{
    await Promise.resolve();
    assert.ok(claim(ids[1],'competing-lane','queued').claim_id);
    return claim(...args);
  });
  assert.deepEqual(batch.claims,[]);
  assert.equal(batch.acquisition_receipt.slots[0].reason,'capacity_unavailable');
  assert.equal(store.get(ids[0]).status,'queued');
});

test('status counts each system hand-back once by worker and reporting window',t=>{
  const {store,advance}=fixture(t,['returned_count_fixture']);
  advance(26*3_600_000);
  const now=store.nowMs(), id='returned_count_fixture';
  const record=store.db.prepare(`INSERT INTO lifecycle_events(request_id,type,at,actor,source,reason,worker)
    VALUES(?,?,?,?,?,?,?)`);
  const mark=(ago,name=worker,type='abandoned',reason='unworked: no evidence',actor='system',source='live')=>
    record.run(id,type,new Date(now-ago).toISOString(),actor,source,reason,name);
  mark(0); mark(3_600_000); mark(23*3_600_000); mark(24*3_600_000+1);
  mark(0,worker,'detach'); mark(0,worker,'abandoned','silent: no progress');
  mark(0,worker,'abandoned','worker_released'); mark(0,worker,'abandoned','unworked: owner note','owner');
  mark(0,worker,'abandoned','unworked: backfilled','system','backfill'); mark(-1);
  mark(0,'other-worker');
  const status=store.status();
  assert.deepEqual(status.by_worker[worker].unworked_handbacks,{last_hour:2,last_24h:3});
  assert.deepEqual(status.by_worker['other-worker'].unworked_handbacks,{last_hour:1,last_24h:1});
  assert.match(formatStatusSummary(status,{home:'/fixture',now}),/Worker dot: .*hand-backs without work: 2 in 1 h, 3 in 24 h/);
});

test('batch unstarted cap is transactional and a duplicate cannot consume another slot',async t=>{
  const ids=['capped_first_fixture','capped_second_fixture','capped_third_fixture'];
  // A partial limits object replaces the defaults, so give the lease the default hour explicitly.
  const {store}=fixture(t,ids,{limits:{leaseMs:3600000,laneCapacity:6,maxUnstartedClaims:2}});
  const batch={...options,next:3,available:3,acquisitionId:'cap-fixture'};
  const first=await store.claimBatch(batch,take(store));
  assert.equal(first.claims.length,2);
  assert.equal(first.acquisition_receipt.slots[2].reason,'unstarted_claim_limit');
  const retry=await store.claimBatch(batch,take(store));
  assert.deepEqual(retry.acquisition_receipt,first.acquisition_receipt);
  const pending=first.acquisition_receipt.slots[2].request_id;
  assert.equal(store.get(pending).status,'queued');
  const started=first.claims[0];
  assert.equal(store.recordSuccessfulClaimWork(started.request_id,started.claim_id,subject,worker),true);
  assert.ok(take(store)(pending,'after-start','queued').claim_id);
});

// Measured on a live bridge 12-21: with 18 jobs waiting a hosted worker took 8 jobs in 31 s, never started 6 and dropped them all.
test('a burst of batch claims stops at the worker\'s own unstarted ceiling, and only a real start opens the next place',async t=>{
  const ids=Array.from({length:18},(_,i)=>`burst_${String(i).padStart(2,'0')}_fixture`);
  const base={leaseMs:3_600_000,laneCapacity:8,workerMaxClaims:{[worker]:8},workerStartWindowMs:{[worker]:120_000}};
  const burst=async(limits,waiting=ids.slice(0,9))=>{
    const {store,advance}=fixture(t,waiting,{limits,capacity:8}),held=[];
    for(let n=0;n<9;n++) {
      const reply=await store.claimBatch({...options,next:1,available:8,acquisitionId:`burst-${n}`},take(store,{leaseMs:3_600_000}));
      held.push(...reply.claims); advance(4_000);
    }
    return {store,held};
  };
  assert.equal((await burst(base)).held.length,8,'without the ceiling the burst fills every lane');
  assert.equal((await burst({...base,maxUnstartedClaims:1,workerMaxUnstartedClaims:{[worker]:0}})).held.length,8,'the worker\'s own 0 turns the general ceiling off');
  assert.equal((await burst({...base,workerMaxUnstartedClaims:{muse:2}})).held.length,8,'another worker\'s ceiling does not apply');
  const {store,held}=await burst({...base,workerMaxUnstartedClaims:{[worker]:2}},ids);
  assert.equal(held.length,2);
  assert.equal(ids.filter(id=>store.get(id).status==='queued').length,16,'the other jobs stay in the queue for a worker that will start them');
  const next=ids.find(id=>store.get(id).status==='queued'),claim=take(store,{leaseMs:3_600_000});
  const refused=e=>e.code==='unstarted_claim_limit'&&/post progress on one, finish it or release it/.test(e.message);
  assert.throws(()=>claim(next,'burst-early','queued'),refused);
  store.progress(held[0].request_id,held[0].claim_id,'dispatched_at=2026-07-01T00:00:00Z',subject,false,worker);
  assert.throws(()=>claim(next,'burst-note','queued'),refused,'an automatic note is no start');
  // Measured on a live bridge 12-20 to 12-23: jobs with a real note left a result or a saved checkpoint in 67% of the cases, jobs without one in 22%.
  store.progress(held[0].request_id,held[0].claim_id,'Read the parser; the fault is in the second branch.',subject,false,worker);
  assert.ok(claim(next,'burst-started','queued').claim_id);
  assert.throws(()=>claim(ids.at(-1),'burst-again','queued'),refused,'one start opens one place');
});

test('an empty batch replays its original zero-grant receipt with capacity now available',async t=>{
  const {store,open}=fixture(t,['batch_zero_fixture']);
  const empty=await store.claimBatch({...options,available:0},impossible);
  // With live W1 a receipt also names the route width it was planned under (row r091-v3-w1-route-width); without W1 it has no such field.
  assert.deepEqual(empty,{claims:[],retry:false,acquisition_receipt:{
    acquisition_id:options.acquisitionId,slots:[noGrant(0,'capacity_unavailable'),noGrant(1,'capacity_unavailable')],
    ...(w1Live()?{route_width:{source:'fixture',width:8}}:{}),
  }});
  const reopened=open();
  assert.deepEqual(await reopened.claimBatch(options,impossible),{...empty,retry:true});
  assert.equal(reopened.get('batch_zero_fixture').status,'queued');
  await assert.rejects(reopened.claimBatch({...options,next:1},impossible),/parameters changed/);
  const fresh=await reopened.claimBatch({...options,acquisitionId:'new-batch'},take(reopened));
  assert.equal(fresh.claims.length,1);
  assert.deepEqual(fresh.acquisition_receipt.slots[1],noGrant(1,'no_eligible_work'));
});

test('a lost partial reply and concurrent retry recover the original IDs and deadlines',async t=>{
  const firstId='batch_first_fixture',secondId='batch_second_fixture';
  const {store,open,advance}=fixture(t,[firstId,secondId]);
  const grant=take(store);
  const pending=Promise.withResolvers(),hold=Promise.withResolvers();
  const calls=[];
  const first=store.claimBatch(options,async(id,perJob,mode)=>{
    calls.push([id,mode]);
    if(mode==='retry') return grant(id,perJob,mode);
    if(id===firstId) {
      grant(id,perJob,mode);
      pending.resolve();
      await hold.promise;
      throw new Error('the first grant reply was lost');
    }
    assert.fail('a refused initial response stops the issued prefix');
  });
  await pending.promise;
  const initial=store.get(firstId).claim;
  const overlap=store.claimBatch(options,grant);
  advance(500);
  hold.resolve();
  const settled=await first;
  const replayed=await overlap;
  assert.deepEqual(calls,[[firstId,'queued'],[firstId,'retry']]);
  assert.deepEqual(settled.acquisition_receipt.slots,[
    {slot:0,request_id:firstId,status:'granted',claim_id:initial.claim_id,epoch:initial.epoch,lease_expires_at:initial.lease_expires_at},
    noGrant(1,'interrupted',secondId),
  ]);
  assert.equal(settled.claims[0].claim_id,initial.claim_id);
  assert.equal(replayed.claims[0].claim_id,initial.claim_id);
  assert.deepEqual(replayed.acquisition_receipt,settled.acquisition_receipt);
  assert.equal(store.get(firstId).claim.lease_expires_at,initial.lease_expires_at,'replay renewed a lease');
  advance(61_000);
  const reopened=open();
  assert.deepEqual(await reopened.claimBatch(options,impossible),{
    claims:[],retry:true,acquisition_receipt:settled.acquisition_receipt,
  });
  assert.equal(reopened.get(secondId).status,'queued');
});

test('a refusal before the first grant does not stop the remaining planned slots',async t=>{
  const refusedId='batch_refused_fixture',readyId='batch_still_ready_fixture',spareId='batch_never_planned_fixture';
  const {store,open}=fixture(t,[refusedId,readyId,spareId]);
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the refused job sits in its own profile (domain) so the ready job is still the head of its domain.

  store.db.prepare("UPDATE assignments SET required_capabilities=? WHERE request_id=?").run('["w1-fixture-other"]',refusedId);
  const grant=take(store);
  const reply=await store.claimBatch(options,async(id,perJob,mode)=>{
    if(id===refusedId) throw new Error('pinned revision moved just before claim');
    return grant(id,perJob,mode);
  });
  assert.deepEqual(reply.claims.map(row=>row.request_id),[readyId]);
  assert.deepEqual(reply.acquisition_receipt.slots[0],noGrant(0,'claim_refused',refusedId));
  assert.equal(reply.acquisition_receipt.slots[1].request_id,readyId);
  assert.equal(reply.acquisition_receipt.slots[1].status,'granted');
  assert.equal(store.get(spareId).status,'queued');
  const reopened=open();
  const replay=await reopened.claimBatch(options,take(reopened));
  assert.deepEqual(replay.acquisition_receipt,reply.acquisition_receipt);
  assert.equal(replay.claims[0].claim_id,reply.claims[0].claim_id);
  assert.equal(reopened.get(refusedId).status,'queued');
  assert.equal(reopened.get(spareId).status,'queued');
});

test('recovery on another bridge handle seals a pending slot before a late grant can commit',async t=>{
  const id='batch_interrupted_fixture';
  const {store,open}=fixture(t,[id]);
  const paused=Promise.withResolvers(),finish=Promise.withResolvers();
  let perJob;
  const first=store.claimBatch(options,async(requestId,acquisitionId,mode)=>{
    perJob=acquisitionId;
    paused.resolve();
    await finish.promise;
    return take(store)(requestId,acquisitionId,mode);
  });
  await paused.promise;
  const reopened=open();
  assert.throws(()=>take(reopened)(id,perJob,undefined),/batch slot is no longer open/);
  const recovered=await reopened.claimBatch(options,impossible);
  assert.deepEqual(recovered.acquisition_receipt.slots,[
    noGrant(0,'interrupted',id),noGrant(1,'no_eligible_work'),
  ]);
  finish.resolve();
  assert.deepEqual(await first,{...recovered,retry:false});
  assert.equal(reopened.get(id).status,'queued');
  assert.equal(reopened.get(id).claim,undefined);
});

test('the original connection is required even when the sealed receipt has no live grant',async t=>{
  const id='batch_connection_fixture';
  let live=true;
  const {store}=fixture(t,[id],{connectionIsLive:()=>live,destinationProfile:()=>LEGACY_PROFILE});
  const connected={...options,connectionId:'fixture-original'};
  const first=await store.claimBatch(connected,take(store,connected));
  const grant=first.claims[0];
  store.finish(id,grant.claim_id,'completed','Done.','Result',subject,null,worker,null,null,connected.connectionId);
  await assert.rejects(store.claimBatch({...connected,connectionId:'fixture-replaced'},impossible),/parameters changed/);
  assert.deepEqual(await store.claimBatch(connected,impossible),{
    claims:[],retry:true,acquisition_receipt:first.acquisition_receipt,
  });
  live=false;
  await assert.rejects(store.claimBatch(connected,impossible),/claimant connection is not live/);
});

// M-513, measured on the live bridge 12-17: a hosted worker batch-claimed five jobs at 02:46:54Z, opened each with one read_file within
// seconds (that first workspace call is what marks work_started), then worked only one. The rest sat claimed until the
// 45-minute silence rule reaped them. limits.json worker_start_window_ms is that worker's start window (120000 live).
const startWindow={leaseMs:3_600_000,laneCapacity:8,workerStartWindowMs:{[worker]:120_000}};
const lifecycleReasons=(store,id)=>store.db.prepare("SELECT reason FROM lifecycle_events WHERE request_id=? AND type='abandoned'").all(id).map(r=>r.reason);

test('claims opened with one read and then left go back to the queue, and the next claim waits (M-513)',async t=>{
  const ids=['hoard_a_fixture','hoard_b_fixture','hoard_c_fixture','hoard_d_fixture','hoard_next_fixture'];
  const [a,b,c,d,next]=ids;
  const {store,advance}=fixture(t,ids,{limits:startWindow});
  const claim=take(store,{leaseMs:3_600_000});
  const batch=await store.claimBatch({...options,next:4,available:4,acquisitionId:'hoard-batch'},claim);
  assert.deepEqual(batch.claims.map(x=>x.request_id),[a,b,c,d]);
  const held=Object.fromEntries(batch.claims.map(x=>[x.request_id,x]));
  advance(4_000);
  for(const id of [a,b,c,d]) assert.equal(store.recordSuccessfulClaimWork(id,held[id].claim_id,subject,worker),true,'one opening read_file on every claim');
  advance(56_000);
  assert.equal(store.recordSuccessfulClaimWork(a,held[a].claim_id,subject,worker),true);
  advance(90_000); // 150 s after the claims: past the start window
  assert.equal(store.recordSuccessfulClaimWork(a,held[a].claim_id,subject,worker),true,'A keeps working past the window');

  // A further claim is refused while the left claims are held.
  assert.throws(()=>claim(next,'next-single','queued'),e=>e.code==='unstarted_claim_limit'&&/post progress on it, finish it or release it/.test(e.message));
  assert.equal(store.batchClaimRoom(subject,worker,8,8).unstarted_claim_limited,true);

  // The sweep hands B, C and D back at once: no silence wait, and no expiry counted against the job.
  const swept=store.sweepStaleLeases();
  assert.deepEqual([...swept].sort(),[b,c,d]);
  assert.deepEqual(ids.map(id=>store.get(id).status),['claimed','queued','queued','queued','queued']);
  for(const id of [b,c,d]) {
    assert.match(lifecycleReasons(store,id)[0],/^unworked: /);
    assert.equal(store.claimExpiries(id),0,'a hand-back is not a lease or silence expiry');
    assert.equal(store.recordSuccessfulClaimWork(id,held[id].claim_id,subject,worker),false,'the old grant is fenced');
  }
  assert.deepEqual(store.status().by_worker[worker].unworked_handbacks,{last_hour:3,last_24h:3});
  // With only the working claim held, the worker may take the next job.
  assert.ok(claim(next,'next-after','queued').claim_id);
});

test('a single quiet claim is not handed back, but blocks the next claim until it shows work (M-513)',t=>{
  const ids=['quiet_a_fixture','quiet_next_fixture'];
  const [a,next]=ids;
  const {store,advance}=fixture(t,ids,{limits:startWindow});
  const claim=take(store,{leaseMs:3_600_000});
  const held=claim(a,'quiet-run','queued');
  advance(4_000);
  assert.equal(store.recordSuccessfulClaimWork(a,held.claim_id,subject,worker),true);
  assert.ok(claim(next,'quiet-burst','queued').claim_id,'inside the start window a second claim is still allowed');
  store.releaseWorkerClaim(next,store.get(next).claim.claim_id,store.get(next).claim.epoch,'Not now.',{subject,worker});
  advance(150_000);
  assert.deepEqual([...store.sweepStaleLeases()],[],'one quiet job is left to the silence rule; its worker may be thinking');
  assert.throws(()=>claim(next,'quiet-next','queued'),e=>e.code==='unstarted_claim_limit');
  store.progress(a,held.claim_id,'Read the store; writing the patch next.',subject,false,worker);
  assert.ok(claim(next,'quiet-next-2','queued').claim_id,'a progress note naming the claim is work evidence');
});

test('a worker with no configured start window is unchanged (M-513)',t=>{
  const ids=['plain_a','plain_b'];
  const {store,advance}=fixture(t,ids,{limits:{leaseMs:3_600_000,laneCapacity:8}});
  const claim=take(store,{leaseMs:3_600_000});
  claim(ids[0],'plain-a','queued');
  advance(600_000);
  assert.ok(claim(ids[1],'plain-b','queued').claim_id);
  assert.deepEqual([...store.sweepStaleLeases()],[]);
});

test('a worker with only worker_post_start_hold_ms set gets no start-window behaviour (M-513b)',t=>{
  const ids=['hold_only_a','hold_only_b'];
  const {store,advance}=fixture(t,ids,{limits:{leaseMs:3_600_000,laneCapacity:8,workerPostStartHoldMs:{[worker]:120_000}}});
  const claim=take(store,{leaseMs:3_600_000});
  claim(ids[0],'hold-only-a','queued');
  advance(600_000); // well past what was the braided start window
  assert.ok(claim(ids[1],'hold-only-b','queued').claim_id,'no unstarted_claim_limit from the post-start hold alone');
  assert.deepEqual([...store.sweepStaleLeases()],[],'no unworked hand-back from the post-start hold alone');
});

function startupCreditFixture(t,ids) {
  const store=new Store(':memory:',{w1QualifiedReservationWidth:8,now:()=>start,limits:{leaseMs:3600000,laneCapacity:6,maxUnstartedClaims:1}});
  t.after(()=>store.db.close());
  for(const request_id of ids) store.submit({
    schema_version:1,request_id,brief:'Ordinary startup credit fixture.',inputs:[],
    expected_output:'Result',execution_scope:'read-only',
  },{mode:'none'},null,'owner');
  return store;
}

test('StartupCreditOfferSeparatesFreeLanesAndRealWork',t=>{
  const heldId='startup_held_fixture',next='startup_next_fixture';
  const store=startupCreditFixture(t,[heldId,next]);
  const claim=take(store);
  const held=claim(heldId,'held-startup',undefined);
  const room=()=>store.batchClaimRoom(subject,worker,6,6);
  assert.deepEqual([room().free_lanes,room().ready_queued,room().available],[5,1,0]);
  assert.equal(room().unstarted_claim_limited,true);
  assert.ok(store.batchClaimRoom('different-fixture-subject',worker,6,6).available>0);

  assert.equal(claim(heldId,'held-startup',undefined).claim_id,held.claim_id);
  store.get(heldId);
  // An automatic note is no start.
  store.progress(heldId,held.claim_id,'dispatched_at=2026-07-01T00:00:00Z',subject,false,worker);
  assert.equal(store.recordSuccessfulClaimWork(heldId,'old-fixture-claim',subject,worker),false);
  assert.equal(room().available,0);
  assert.equal(store.recordSuccessfulClaimWork(heldId,held.claim_id,subject,worker),true);
  assert.deepEqual([room().free_lanes,room().available],[5,1]);
  assert.equal(room().unstarted_claim_limited,false);
  assert.ok(claim(next,'new-after-startup',undefined).claim_id);
});

test('StartupCreditPlanDoesNotPrepareDeniedSlotsOrTopUpReplay',async t=>{
  const heldId='startup_held_plan_fixture',next='startup_next_plan_fixture';
  const store=startupCreditFixture(t,[heldId,next]);
  const claim=take(store);
  const held=claim(heldId,'held-plan',undefined);
  const batch={...options,next:1,available:6,acquisitionId:'stale-plan'};
  let prepared=0;
  const refused=await store.claimBatch(batch,async(...args)=>{prepared++;return claim(...args);});
  assert.equal(prepared,0,'no denied slot may start preflight');
  assert.deepEqual(refused.acquisition_receipt.slots,[noGrant(0,'unstarted_claim_limit',next)]);
  assert.deepEqual(refused.claims,[]);
  assert.equal(store.get(next).status,'queued');

  assert.equal(store.recordSuccessfulClaimWork(heldId,held.claim_id,subject,worker),true);
  const replay=await store.claimBatch(batch,impossible);
  assert.deepEqual(replay,{...refused,retry:true});
  const granted=await store.claimBatch({...batch,acquisitionId:'fresh-plan'},claim);
  assert.equal(granted.claims[0].request_id,next);
});

test('StartupCreditGrantRechecksAfterThePlan',async t=>{
  const candidate='startup_race_candidate',rival='startup_race_rival';
  const store=startupCreditFixture(t,[candidate,rival]);
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the rival job sits in its own profile (domain) so it can be claimed outside the plan while the candidate stays queued.

  store.db.prepare("UPDATE assignments SET required_capabilities=? WHERE request_id=?").run('["w1-fixture-other"]',rival);
  const claim=take(store);
  let grantedToRival=false;
  const reply=await store.claimBatch({...options,next:1,available:6,acquisitionId:'stale-race-plan'},async(...args)=>{
    grantedToRival=!!claim(rival,'outside-plan',undefined).claim_id;
    return claim(...args);
  });
  assert.equal(grantedToRival,true);
  assert.deepEqual(reply.claims,[]);
  assert.deepEqual(reply.acquisition_receipt.slots,[noGrant(0,'unstarted_claim_limit',candidate)]);
  assert.equal(store.get(candidate).status,'queued');
});

test('BatchQueueEntryDoesNotReviveAfterRelease',async t=>{
  for(const [description,tick] of [['same timer tick',0],['later queue entry',1]]) {
    await t.test(description,async t=>{
      const a='queue_tenure_first',b='queue_tenure_peer';
      let now=start;
      const store=new Store(':memory:',{w1QualifiedReservationWidth:8,now:()=>now,limits:{leaseMs:3600000,laneCapacity:6,fairRequeue:true}});
      t.after(()=>store.db.close());
      for(const request_id of [a,b]) store.submit({
        schema_version:1,request_id,brief:'Ordinary queue-tenure fixture.',inputs:[],
        expected_output:'Result',execution_scope:'read-only',
      },{mode:'none'},null,'owner');
      const takeNow=take(store);
      const original={...options,acquisitionId:'queue-tenure-original'};
      let held;
      const reply=await store.claimBatch(original,(id,acquisitionId,mode)=>{
        if(id===a) {
          held=takeNow(a,'queue-tenure-intervening',undefined);
          assert.equal(held.epoch,1);
          now+=tick;
          assert.equal(store.releaseWorkerClaim(a,held.claim_id,held.epoch,undefined,{subject,worker}).released,true);
          assert.equal(store.get(a).status,'queued');
          if(tick>0) assert.deepEqual(store.listPending(worker,{batch:true}).map(row=>row.request_id),[b,a]);
        }
        return takeNow(id,acquisitionId,mode);
      });
      assert.deepEqual(reply.acquisition_receipt.slots[0],noGrant(0,'queue_entry_changed',a));
      assert.deepEqual(reply.claims.map(grant=>grant.request_id),[b]);
      assert.equal(store.get(a).status,'queued');
      assert.deepEqual((await store.claimBatch(original,takeNow)).acquisition_receipt,reply.acquisition_receipt);

      const fresh=await store.claimBatch({...original,next:1,acquisitionId:'queue-tenure-fresh'},takeNow);
      assert.equal(fresh.claims[0].request_id,a);
      assert.equal(fresh.claims[0].epoch,held.epoch+1);
    });
  }
});

test('BatchQueueEntrySkipsPreparationForAlreadyStaleSlot',async t=>{
  const ids=['queue_tenure_prepare_first','queue_tenure_prepare_second'];
  const store=new Store(':memory:',{w1QualifiedReservationWidth:8,now:()=>start});
  t.after(()=>store.db.close());
  for(const request_id of ids) store.submit({
    schema_version:1,request_id,brief:'Ordinary queue-tenure prepare fixture.',inputs:[],
    expected_output:'Result',execution_scope:'read-only',
  },{mode:'none'},null,'owner');

  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the intervening job sits in its own profile (domain) so it can be claimed and released while the first job stays queued.

  store.db.prepare("UPDATE assignments SET required_capabilities=? WHERE request_id=?").run('["w1-fixture-other"]',ids[1]);
  const claim=take(store), prepared=[];
  const result=await store.claimBatch({...options,acquisitionId:'queue-tenure-prepare'},(id,acquisitionId,mode)=>{
    prepared.push(id);
    if(id===ids[0]) {
      const held=claim(ids[1],'queue-tenure-prepare-intervening',undefined);
      assert.equal(store.releaseWorkerClaim(ids[1],held.claim_id,held.epoch,undefined,{subject,worker}).released,true);
    }
    return claim(id,acquisitionId,mode);
  });
  assert.deepEqual(prepared,[ids[0]],'a known stale slot must not prepare work');
  assert.deepEqual(result.claims.map(g=>g.request_id),[ids[0]]);
  assert.deepEqual(result.acquisition_receipt.slots[1],noGrant(1,'queue_entry_changed',ids[1]));
  assert.equal(store.get(ids[1]).status,'queued');
});

function passOverFixture(t,older,later,{nativeOlder=null}={}) {
  const store=new Store(':memory:',{w1QualifiedReservationWidth:8,now:()=>start});
  t.after(()=>store.db.close());
  const submit=(request_id,protocol)=>store.submit({
    schema_version:1,request_id,brief:'Ordered pass-over fixture.',inputs:[],
    expected_output:'Result',execution_scope:'read-only',...(protocol?{protocol}:{}),
  },{mode:'none'},null,'owner');
  if(nativeOlder) submit(nativeOlder,{profile:'job-v0',source:'fixture',scope:'read-only',
    policy:'fixture',destination:'owner-inbox',retain_until_ms:start+86400000});
  submit(older);
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the older job sits in its own profile (domain) so the later jobs are each the head of theirs while it stays queued.
  store.db.prepare("UPDATE assignments SET required_capabilities=? WHERE request_id=?").run('["w1-fixture-other"]',older);
  for(const id of later) submit(id);
  store.recordListed(store.listPending(worker),8,worker,true);
  const row=id=>store.db.prepare('SELECT passed_over,skipped_at FROM assignments WHERE request_id=?').get(id);
  return {store,row};
}

test('OrderedBatchDoesNotPenalizeAnEarlierRefusedOrSeparateRouteJob',async t=>{
  const older='pass_over_batch_older',native='pass_over_native_older';
  const later=['pass_over_batch_later_1','pass_over_batch_later_2','pass_over_batch_later_3'];
  const {store,row}=passOverFixture(t,older,later,{nativeOlder:native});
  assert.equal(store.listPending(worker).some(entry=>entry.request_id===native),true);
  assert.deepEqual(store.listPending(worker,{batch:true}).map(x=>x.request_id),[older,...later]);
  const claim=take(store);
  for(const [i,id] of later.entries()) {
    const result=await store.claimBatch({...options,acquisitionId:'ordered-fairness-'+i},(requestId,key,mode)=>{
      if(requestId===older)throw new Error('synthetic preflight deferred');
      return claim(requestId,key,mode);
    });
    assert.deepEqual(result.acquisition_receipt.slots[0],noGrant(0,'claim_refused',older));
    assert.deepEqual(result.claims.map(grant=>grant.request_id),[id]);
  }
  assert.deepEqual({...row(older)},{passed_over:0,skipped_at:null});
  assert.deepEqual({...row(native)},{passed_over:0,skipped_at:null});
  const fresh=await store.claimBatch({...options,next:1,acquisitionId:'ordered-fairness-refill'},claim);
  assert.equal(fresh.claims[0].request_id,older);
});

test('ExplicitSingleClaimsStillRecordAnActualPassOver',t=>{
  const older='pass_over_exact_older';
  const later=['pass_over_exact_later_1','pass_over_exact_later_2','pass_over_exact_later_3'];
  const {store,row}=passOverFixture(t,older,later);
  const claim=take(store);
  for(const [i,id] of later.entries()) assert.equal(claim(id,'exact-fairness-'+i,undefined).request_id,id);
  assert.equal(row(older).passed_over,3);
  assert.equal(row(older).skipped_at,new Date(start).toISOString());
});

test('AutomaticHandoffsDoNotPenalizeTheWorkerForAnotherQueueChoice',t=>{
  const older='pass_over_handoff_older';
  const later=['pass_over_handoff_later_1','pass_over_handoff_later_2','pass_over_handoff_later_3'];
  const {store,row}=passOverFixture(t,older,later);
  for(const [i,id] of later.entries()) {
    const granted=store.claim(id,claimant,subject,8,null,worker,'handoff-fairness-'+i,
      options.leaseMs,undefined,null,null,null,30_000);
    assert.equal(granted.request_id,id);
  }
  assert.deepEqual({...row(older)},{passed_over:0,skipped_at:null});
});

test('OrdinaryBatchScansPastFilteredHeadAndStopsAtRequestedReadyCount',async t=>{
  const hidden=['ready_scan_hidden_1','ready_scan_hidden_2','ready_scan_hidden_3','ready_scan_hidden_4'];
  const good=['ready_scan_first','ready_scan_second','ready_scan_unused_1','ready_scan_unused_2','ready_scan_unused_3'];
  const seen=[];
  const store=new Store(':memory:',{w1QualifiedReservationWidth:8,now:()=>start,repositoryOfferReady:payload=>{
    seen.push(payload.request_id);
    return !hidden.includes(payload.request_id);
  }});
  t.after(()=>store.db.close());
  for(const request_id of [...hidden,...good]) store.submit({
    schema_version:1,request_id,brief:'Ordinary ready-scan fixture.',inputs:[],
    expected_output:'Result',execution_scope:'read-only',
  },{mode:'none'},null,'owner');
  seen.length=0;
  const result=await store.claimBatch({...options,acquisitionId:'ready-scan-bounded'},take(store));
  assert.deepEqual(result.claims.map(grant=>grant.request_id),good.slice(0,2));
  // Fair claim order re-checks a row it is about to offer, so a row can be seen twice; none past the original plan is ever seen.
  assert.deepEqual([...new Set(seen)],[...hidden,...good.slice(0,2)],'do not evaluate an untouched tail after filling the original plan');
  assert.equal(store.get(good[2]).status,'queued');
});

test('OrdinaryBatchReturnsNoWorkOnlyAfterExhaustingFilteredRows',async t=>{
  const queued=['ready_scan_exhausted_1','ready_scan_exhausted_2','ready_scan_exhausted_3'];
  const seen=[];
  const store=new Store(':memory:',{w1QualifiedReservationWidth:8,now:()=>start,repositoryOfferReady:payload=>{seen.push(payload.request_id);return false;}});
  t.after(()=>store.db.close());
  for(const request_id of queued) store.submit({
    schema_version:1,request_id,brief:'Ordinary exhausted-scan fixture.',inputs:[],
    expected_output:'Result',execution_scope:'read-only',
  },{mode:'none'},null,'owner');
  seen.length=0;
  const result=await store.claimBatch({...options,acquisitionId:'ready-scan-exhausted'},impossible);
  assert.deepEqual(result.claims,[]);
  assert.deepEqual(result.acquisition_receipt.slots,[noGrant(0,'no_eligible_work'),noGrant(1,'no_eligible_work')]);
  assert.deepEqual(seen,queued);
});

test('StreamingBatchPreviewKeepsApprovedReservationPriorityAndWorkerScope',t=>{
  const normal='scan_order_normal',background='scan_order_background',reserved='scan_order_reserved',other='scan_order_other_worker';
  const calls=[];
  const store=new Store(':memory:',{w1QualifiedReservationWidth:8,now:()=>start,repositoryOfferReady:(payload,name)=>{
    calls.push([payload.request_id,name]);return true;
  }});
  t.after(()=>store.db.close());
  for(const [request_id,priority,target] of [
    [normal,'normal',worker],[background,'background',worker],[reserved,'background',worker],[other,'normal','muse'],
  ]) store.submit({
    schema_version:1,request_id,brief:'Ordinary scan-order fixture.',inputs:[],
    expected_output:'Result',execution_scope:'read-only',
  },{mode:'none'},null,'owner',false,null,priority,null,null,null,target,'worker');
  assert.equal(store.get(other).target_worker,'muse');
  // Only the reservation fact is synthetic; Store runs both discovery paths and all checks.
  store.admissionReservation=name=>name===worker?{request_id:reserved}:null;
  assert.deepEqual(store.listPending(worker,{batch:true}).filter(row=>!row.blocked).map(row=>row.request_id),[reserved,normal,background]);
  calls.length=0;
  const ready=store.ordinaryBatchReady(worker,2);
  assert.deepEqual(ready.map(row=>row.request_id),[reserved,normal]);
  // Fair claim order re-checks each row it offers, so a row can be seen twice; the order of first sight is the scan order.
  assert.deepEqual([...new Map(calls.map(call=>[call.join('|'),call])).values()],[[reserved,worker],[normal,worker]]);
  assert.equal(store.batchClaimRoom(subject,worker,6,6).reservedId,reserved);
});

test('a late queued reservation takes the first bounded batch slot and only its own credit',async t=>{
  const routeWidthEnforced=process.env.DALAN_W1_LIVE==='1';
  for(const [width,busy] of [[1,true],[1,false],[2,false]]) {
    await t.test(`route width ${width}, ${busy?'only reserved credit':'one ordinary lane'}`,async t=>{
      const running='batch_reservation_running',older='batch_reservation_older',reserved='batch_reservation_late';
      const {store,advance}=fixture(t,busy?[running]:[],{capacity:2,limits:{leaseMs:3600000,laneCapacity:2},
        w1QualifiedReservationWidth:width});
      const put=request_id=>store.submit({
        schema_version:1,request_id,brief:'Ordinary reservation fixture.',inputs:[],
        expected_output:'Result',execution_scope:'read-only',
      },{mode:'none'},null,'owner');
      if(busy)assert.ok(take(store)(running,'existing-lane','queued').claim_id);
      advance(1000); put(older);
      advance(1000); put(reserved);
      assert.deepEqual(store.ordinaryBatchReady(worker,1).map(x=>x.request_id),[older]);
      // Only the issuance of the live reservation is simulated; listing, plan,
      // per-grant admission and durable accounting are the real Store methods.
      const state=store.db.prepare('SELECT status FROM assignments WHERE request_id=?');
      store.admissionReservation=name=>name===worker&&state.get(reserved).status==='queued'?{request_id:reserved}:null;
      const room=store.batchClaimRoom(subject,worker,2,2);
      const offered=busy?1:2;
      const prepared=[];
      const result=await store.claimBatch({...options,available:offered,acquisitionId:'late-reservation'},(id,key,mode)=>{
        prepared.push(id);
        return take(store)(id,key,mode);
      });
      const ordinary=!busy&&(!routeWidthEnforced||width===2);
      const ids=ordinary?[reserved,older]:[reserved];
      assert.deepEqual(prepared,ids);
      assert.deepEqual(result.claims.map(x=>x.request_id),ids);
      assert.equal(room.free_lanes,busy?0:1);
      assert.equal(room.reservedId,reserved);
      assert.equal(room.available,offered);
      assert.equal(store.get(older).status,ordinary?'claimed':'queued');
      if(!ordinary)assert.deepEqual(result.acquisition_receipt.slots[1],noGrant(1,routeWidthEnforced?'reservation_width':'capacity_unavailable'));
      assert.equal(store.freeLanes(subject,worker),busy||ordinary?0:1);
    });
  }
});

test('a filtered reservation never lends its held lane to an ordinary batch candidate',async t=>{
  const running='batch_filtered_reservation_running',older='batch_filtered_reservation_older',reserved='batch_filtered_reservation_late';
  const {store}=fixture(t,[running,older,reserved],{capacity:2,limits:{leaseMs:3600000,laneCapacity:2},
    repositoryOfferReady:payload=>payload.request_id!==reserved});
  assert.ok(take(store)(running,'existing-filtered-lane','queued').claim_id);
  store.admissionReservation=name=>name===worker?{request_id:reserved}:null;
  assert.equal(store.ordinaryBatchReady(worker,1)[0].request_id,older);
  const room=store.batchClaimRoom(subject,worker,2,2);
  assert.equal(room.free_lanes,0);
  assert.equal(room.reservedId,null);
  assert.equal(room.available,0);
  // A stale positive caller-side offer must still not spend the held lane.
  const result=await store.claimBatch({...options,next:1,available:1,acquisitionId:'filtered-reservation'},impossible);
  assert.deepEqual(result.claims,[]);
  assert.deepEqual(result.acquisition_receipt.slots,[noGrant(0,'capacity_unavailable',older)]);
  assert.equal(store.get(older).status,'queued');
  assert.equal(store.get(reserved).status,'queued');
});

function freshPrepFixture(t,ids,limits={}) {
  let now=start;
  const store=new Store(':memory:',{w1QualifiedReservationWidth:8,now:()=>now});
  store.limits={...store.limits,...limits};
  t.after(()=>store.db.close());
  for(const request_id of ids) store.submit({
    schema_version:1,request_id,brief:'Bounded ordinary preparation fixture.',inputs:[],
    expected_output:'Result',execution_scope:'read-only',
  },{mode:'none'},null,'owner');
  const grant=(id,key,mode,cap)=>store.claim(id,claimant,subject,8,null,worker,key,
    options.leaseMs,undefined,null,mode,null,null,cap);
  return {store,grant,at:ms=>{now=start+ms;}};
}

test('WorkerCeilingRetainsUnverifiedHostCharge',async t=>{
  const ids=['worker_host_charge_held','worker_host_charge_ready'];
  const peerWorker='fixture-other-worker';
  const {store,grant,at}=freshPrepFixture(t,ids,{workerMaxClaims:{[worker]:1,[peerWorker]:1}});
  const held=grant(ids[0],'host-charge-first',null);
  const add=store.db.prepare(`INSERT INTO check_jobs
    (id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified,stop_evidence)
    VALUES(?,?,?,?,?,?,?,?,?)`);
  // R-19 P1-3: only a check the bridge admitted to the host, within its own timeout, supervises the claim.
  const admitted=JSON.stringify({host:{verified:false,reason:'admitted'},admitted_at:new Date(start).toISOString(),timeout_ms:options.leaseMs*2});
  add.run('fixture-host-completed',ids[0],held.claim_id,'fixture','a'.repeat(64),'completed',new Date(start).toISOString(),0,null);
  add.run('fixture-host-running',ids[0],held.claim_id,'fixture','b'.repeat(64),'running',new Date(start).toISOString(),1,admitted);
  assert.equal(store.freeLanes(subject,worker,8,8),0);
  assert.equal(store.freeLanes('fixture-peer-subject',peerWorker,8,8),1,'host charge must use the held worker, not the fleet');

  at(options.leaseMs+1_000);
  assert.equal(store.liveWorkerClaims(worker),1,'a still-supervised check keeps its exact lease live beyond the ordinary deadline');
  assert.throws(()=>grant(ids[1],'host-charge-during-expiry',null),/capacity_full/,
    'lease expiry must not free a worker cap slot while local host stop is unverified');

  assert.equal(store.cancel(ids[0],'fixture owner cancelled').compute_stopped,false);
  assert.equal(store.freeLanes(subject,worker,8,8),0,'cancellation does not prove host stop');
  const batch={...options,next:1,available:1,acquisitionId:'host-charge-batch'};
  const denied=await store.claimBatch(batch,impossible);
  assert.deepEqual(denied.claims,[]);
  assert.deepEqual(denied.acquisition_receipt.slots,[noGrant(0,'capacity_unavailable',ids[1])]);
  const visible=store.db.prepare('UPDATE check_jobs SET stop_verified=1 WHERE id=?');
  visible.run('fixture-host-completed');
  assert.equal(store.freeLanes(subject,worker,8,8),0,'running check still holds the seat despite a stop flag');
  store.db.prepare("UPDATE check_jobs SET status='completed' WHERE id=?").run('fixture-host-running');
  assert.equal(store.freeLanes(subject,worker,8,8),1,'all associated checks now have existing local stop verification');
  assert.deepEqual(await store.claimBatch(batch,impossible),{...denied,retry:true},'freeing capacity cannot reopen a settled slot');
  const fresh=await store.claimBatch({...batch,acquisitionId:'host-charge-fresh'},grant);
  assert.deepEqual(fresh.claims.map(row=>row.request_id),[ids[1]]);
});

test('WorkerCeilingDoesNotDoubleCountOneLiveClaimAndItsChecks',t=>{
  const ids=['worker_host_one_charge','worker_host_other_charge'];
  const {store,grant}=freshPrepFixture(t,ids,{workerMaxClaims:{[worker]:2}});
  const held=grant(ids[0],'host-one-charge',null);
  const add=store.db.prepare(`INSERT INTO check_jobs
    (id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified)
    VALUES(?,?,?,?,?,'completed',?,0)`);
  for(const key of ['one','two'])add.run('fixture-host-'+key,ids[0],held.claim_id,'fixture','a'.repeat(64),new Date(start).toISOString());
  assert.equal(store.freeLanes(subject,worker,8,8),1,'the live grant and both exact checks share a single charge');
  assert.equal(grant(ids[1],'host-independent-charge',null).request_id,ids[1]);
  assert.equal(store.freeLanes(subject,worker,8,8),0);
});

test('OrdinaryLaneCapRetainsOnlyTheHistoricalHostChargeScope',async t=>{
  for(const shared of [false,true])await t.test(shared?'shared worker lane':'original subject lane',t=>{
    const ids=['ordinary_host_charge_held','ordinary_host_charge_same','ordinary_host_charge_other'];
    const {store}=freshPrepFixture(t,ids);
    // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the job claimed by the other caller sits in its own profile (domain) so it can be claimed while ids[1] stays queued.

    store.db.prepare("UPDATE assignments SET required_capabilities=? WHERE request_id=?").run('["w1-fixture-other"]',ids[2]);
    // These are profile facts for a disposable Store, never a change to a live profile.
    if(shared)store.workers={...LEGACY_PROFILE,laneScope:'worker'};
    const primary='host-charge-original-subject',other='host-charge-other-subject';
    const claim=(id,who,key)=>store.claim(id,claimant,who,1,null,worker,key,options.leaseMs);
    const held=claim(ids[0],primary,'ordinary-lane-held');
    const recorded=store.db.prepare('SELECT lane_scope,lane_key FROM claims WHERE request_id=?').get(ids[0]);
    assert.deepEqual({...recorded},shared?{lane_scope:'worker',lane_key:worker}:{lane_scope:'subject',lane_key:primary});
    store.db.prepare(`INSERT INTO check_jobs
      (id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified)
      VALUES(?,?,?,?,?,'interrupted',?,NULL)`)
      .run('ordinary-lane-fixture-check',ids[0],held.claim_id,'fixture','c'.repeat(64),new Date(start).toISOString());
    assert.equal(claim(ids[0],primary,'ordinary-lane-held').claim_id,held.claim_id,'held retry does not need a new lane');
    assert.equal(store.cancel(ids[0],'fixture owner cancellation').compute_stopped,false);
    assert.equal(store.activeClaims(primary,worker).length,0,'retained charge is not a live lease');
    assert.equal(store.freeLanes(primary,worker,1,1),0,'cancellation cannot free an ordinary lane with unverified local host stop');
    assert.equal(store.batchClaimRoom(primary,worker,1,1).available,0);
    assert.throws(()=>claim(ids[1],primary,'ordinary-lane-while-held'),/capacity_full/);
    assert.equal(store.freeLanes(other,worker,1,1),shared?0:1,'use the grant’s original lane scope');
    if(shared)assert.throws(()=>claim(ids[2],other,'ordinary-lane-other-caller'),/capacity_full/);
    else assert.equal(claim(ids[2],other,'ordinary-lane-other-caller').request_id,ids[2]);
    store.db.prepare('UPDATE check_jobs SET stop_verified=1 WHERE id=?').run('ordinary-lane-fixture-check');
    assert.equal(store.freeLanes(primary,worker,1,1),1);
    assert.equal(claim(ids[1],primary,'ordinary-lane-fresh').request_id,ids[1]);
  });
});

test('OrdinaryBatchStopsFreshPreparationAtItsOriginalRunDeadline',async t=>{
  const ids=['prep_run_first','prep_run_late','prep_run_unopened'],cap=60_000;
  const {store,grant,at}=freshPrepFixture(t,ids,{workerRunCapMs:{[worker]:cap}});
  const prepared=[];
  const batch={...options,next:3,available:3,acquisitionId:'prep-run-original'};
  const reply=await store.claimBatch(batch,(id,key,mode,runCap)=>{
    prepared.push(id);
    if(id===ids[1])at(cap);
    return grant(id,key,mode,runCap);
  });
  assert.deepEqual(prepared,ids.slice(0,2),'a later slot must not prepare beyond the original run deadline');
  assert.deepEqual(reply.claims,[],'expired historical receipts do not reissue live grants');
  assert.equal(reply.acquisition_receipt.slots[0].status,'granted');
  assert.equal(reply.acquisition_receipt.slots[0].run_cap_deadline_at,new Date(start+cap).toISOString());
  assert.deepEqual(reply.acquisition_receipt.slots.slice(1),
    [noGrant(1,'run_cap_ended',ids[1]),noGrant(2,'run_cap_ended',ids[2])]);
  assert.deepEqual((await store.claimBatch(batch,impossible)).acquisition_receipt,reply.acquisition_receipt);
  assert.equal(store.get(ids[2]).status,'queued');
});

test('OrdinaryBatchRechecksAdmissionBeforeOpeningLaterPreparation',async t=>{
  for(const [description,limits,reason] of [
    ['startup allowance',{maxUnstartedClaims:2},'unstarted_claim_limit'],
    ['worker-wide allowance',{workerMaxClaims:{[worker]:2}},'capacity_unavailable'],
  ]) {
    await t.test(description,async t=>{
      const ids=['prep_credit_first','prep_credit_pending','prep_credit_intervening'];
      const {store,grant}=freshPrepFixture(t,ids,limits);
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the intervening claimant's job sits in its own profile (domain) so it can be claimed while the older candidate stays queued.
      store.db.prepare("UPDATE assignments SET required_capabilities=? WHERE request_id=?").run('["w1-fixture-other"]',ids[2]);
      const prepared=[];
      let intervening;
      const batch={...options,acquisitionId:'prep-credit-original'};
      const reply=await store.claimBatch(batch,(id,key,mode,runCap)=>{
        prepared.push(id);
        const current=grant(id,key,mode,runCap);
        if(id===ids[0])intervening=grant(ids[2],'prep-credit-elsewhere',undefined,null);
        return current;
      });
      assert.deepEqual(reply.claims.map(grant=>grant.request_id),[ids[0]]);
      assert.deepEqual(prepared,[ids[0]],'do not prepare a later job after live admission room was consumed');
      assert.deepEqual(reply.acquisition_receipt.slots[1],noGrant(1,reason,ids[1]));
      assert.equal(store.get(ids[1]).status,'queued');
      store.releaseWorkerClaim(ids[2],intervening.claim_id,intervening.epoch,undefined,{subject,worker});
      const fresh=await store.claimBatch({...batch,next:1,acquisitionId:'prep-credit-fresh'},grant);
      assert.equal(fresh.claims[0].request_id,ids[1]);
    });
  }
});

test('OrdinaryBatchReportsAWorkerCapCollisionAtCommit',async t=>{
  const candidate='prep_commit_candidate',intervening='prep_commit_intervening';
  const {store,grant}=freshPrepFixture(t,[candidate,intervening],{workerMaxClaims:{[worker]:1}});
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the intervening claimant's job sits in its own profile (domain) so it can be claimed while the older candidate stays queued.
  store.db.prepare("UPDATE assignments SET required_capabilities=? WHERE request_id=?").run('["w1-fixture-other"]',intervening);
  let prepares=0;
  const result=await store.claimBatch({...options,next:1,available:1,acquisitionId:'prep-worker-commit-race'},
    (id,key,mode,runCap)=>{
      prepares++;
      assert.equal(grant(intervening,'prep-worker-commit-other',undefined,null).request_id,intervening);
      return grant(id,key,mode,runCap);
    });
  assert.equal(prepares,1,'local room was known before preparation');
  assert.deepEqual(result.claims,[]);
  assert.deepEqual(result.acquisition_receipt.slots,[noGrant(0,'capacity_unavailable',candidate)]);
  assert.equal(store.get(candidate).status,'queued');
});

test('RevokedBatchConnectionDoesNotOpenAnotherPreparation',async t=>{
  const ids=['prepare_authority_first','prepare_authority_later'],connection='fixture-connection';
  let live=true;
  const store=new Store(':memory:',{w1QualifiedReservationWidth:8,now:()=>start,connectionIsLive:id=>live&&id===connection,
    destinationProfile:()=>LEGACY_PROFILE});
  t.after(()=>store.db.close());
  for(const request_id of ids) store.submit({
    schema_version:1,request_id,brief:'Ordinary authority fixture.',inputs:[],
    expected_output:'Result',execution_scope:'read-only',
  },{mode:'none'},null,'owner');
  const prepared=[],batch={...options,connectionId:connection,acquisitionId:'prepare-authority'};
  const grant=take(store,batch);
  let issued;
  await assert.rejects(store.claimBatch(batch,(id,key,mode)=>{
    prepared.push(id);
    const reply=grant(id,key,mode);
    if(id===ids[0]){issued=reply;live=false;}
    return reply;
  }),/claimant connection is not live/);
  assert.deepEqual(prepared,[ids[0]],'do not prepare another slot under revoked authority');
  assert.equal(store.get(ids[1]).status,'queued');
  live=true;
  const replay=await store.claimBatch(batch,grant);
  assert.deepEqual(replay.claims.map(g=>g.claim_id),[issued.claim_id]);
  // A connection revoked mid-batch: with live W1 the planned route reservation names the refusal of every slot still pending
  // (row r091-v3-w1-route-width, also asserted in scripts/w1-route-reservation.test.mjs); without W1 the slot is only interrupted.
  assert.deepEqual(replay.acquisition_receipt.slots[1],noGrant(1,w1Live()?'connection_not_live':'interrupted',ids[1]));
});

test('PausedBatchDoesNotPrepareLaterFreshSlotsButReplaysHeldReceipt',async t=>{
  const ids=['prepare_pause_first','prepare_pause_later'];
  const {store,grant}=freshPrepFixture(t,ids);
  const batch={...options,acquisitionId:'prepare-owner-pause'},prepared=[];
  const reply=await store.claimBatch(batch,(id,key,mode,cap)=>{
    prepared.push(id);
    const result=grant(id,key,mode,cap);
    if(id===ids[0])store.setPause('fixture operator pause');
    return result;
  });
  assert.deepEqual(prepared,[ids[0]],'operator pause must precede later new preparation');
  assert.equal(reply.claims[0].request_id,ids[0]);
  assert.deepEqual(reply.acquisition_receipt.slots[1],noGrant(1,'admission_paused',ids[1]));
  const replay=await store.claimBatch(batch,grant);
  assert.deepEqual(replay.acquisition_receipt,reply.acquisition_receipt);
  assert.equal(replay.claims[0].claim_id,reply.claims[0].claim_id);
  store.setPause(null);
  const fresh=await store.claimBatch({...batch,next:1,acquisitionId:'prepare-unpaused'},grant);
  assert.equal(fresh.claims[0].request_id,ids[1]);
});

test('BatchDisclosureRechecksEarlierLeaseAfterLaterReadback',async t=>{
  const ids=['disclosure_earlier_lease','disclosure_later_lease'];
  const {store,advance}=fixture(t,ids);
  const batch={...options,acquisitionId:'fixture-disclosure-lease'};
  const grant=take(store,batch);
  const initial=await store.claimBatch(batch,(id,key,mode)=>{
    if(id===ids[1])advance(30_000);
    return grant(id,key,mode);
  });
  assert.deepEqual(initial.claims.map(row=>row.request_id),ids);
  const earlier=store.get(ids[0]).claim, later=store.get(ids[1]).claim;
  assert.ok(Date.parse(earlier.lease_expires_at)<Date.parse(later.lease_expires_at));

  const inspected=[];
  const replay=await store.claimBatch(batch,async(id,key,mode)=>{
    assert.equal(mode,'retry');
    inspected.push(id);
    const current=grant(id,key,mode);
    if(id===ids[1])advance(31_000);
    return current;
  });
  assert.deepEqual(inspected,ids,'both exact attempts were live when their own readback began');
  assert.deepEqual(replay.claims.map(row=>row.request_id),[ids[1]],'only the still-live attempt may be disclosed');
  assert.deepEqual(replay.acquisition_receipt,initial.acquisition_receipt,'an expired disclosure does not rewrite grant history');
  assert.equal(replay.claims[0].claim_id,later.claim_id);
  const current=store.get(ids[0]).claim;
  assert.equal(current.claim_id,earlier.claim_id,'a withheld reply does not release or replace the original claim');
  assert.equal(current.lease_expires_at,earlier.lease_expires_at,'replay must not renew the earlier lease');
});

test('OwnerWithdrawalFencesOneBatchSlotWithoutBlockingUnrelatedWork',async t=>{
  for(const withinPreparation of [false,true]) await t.test(withinPreparation?'after preparation starts':'before preparation starts',async t=>{
    const ids=['prepare_withdraw_first','prepare_withdraw_target','prepare_withdraw_peer'];
    const {store,grant}=freshPrepFixture(t,ids);
    const prepared=[],batch={...options,next:3,available:3,acquisitionId:'prepare-withdrawal'};
    const reply=await store.claimBatch(batch,(id,key,mode,cap)=>{
      prepared.push(id);
      if(id===(withinPreparation?ids[1]:ids[0]))store.armFacadeWithdrawal(ids[1],'fixture-owner-withdrawal');
      return grant(id,key,mode,cap);
    });
    assert.deepEqual(reply.claims.map(g=>g.request_id),[ids[0],ids[2]]);
    assert.deepEqual(prepared,withinPreparation?ids:[ids[0],ids[2]],'a known pending withdrawal must not prepare');
    assert.deepEqual(reply.acquisition_receipt.slots[1],noGrant(1,'queue_entry_changed',ids[1]));
    assert.equal(store.get(ids[1]).status,'queued');
  });
});

test('BatchPreparationSkipsLocallyClosedOriginalSlotsWithoutReplacingThem',async t=>{
  for(const reason of ['exact queue deadline','recorded pin mismatch']) await t.test(reason,async t=>{
    const ids=['closed_slot_first','closed_slot_original','closed_slot_peer','closed_slot_tail'];
    const {store,grant,at}=freshPrepFixture(t,ids);
    const [first,original,peer,tail]=ids;
    if(reason==='exact queue deadline') {
      store.db.prepare("UPDATE assignments SET valid_until=?,valid_until_source='sender' WHERE request_id=?")
        .run(new Date(start+1_000).toISOString(),original);
    }
    assert.deepEqual(store.ordinaryBatchReady(worker,3).map(row=>row.request_id),ids.slice(0,3));
    const prepared=[],batch={...options,next:3,available:3,acquisitionId:'locally-closed-original-slot'};
    const acquired=await store.claimBatch(batch,async(id,key,mode,cap)=>{
      prepared.push(id);
      if(id===first) {
        const accepted=grant(id,key,mode,cap);
        await Promise.resolve();
        if(reason==='exact queue deadline') at(1_000);
        else {
          // A persisted mismatch can still be queued pending independent reconciliation.
          store.db.prepare('INSERT INTO pr_claim_blocks(request_id,pinned,observed,checked_at) VALUES(?,?,?,?)')
            .run(original,'1'.repeat(40),'2'.repeat(40),new Date(start).toISOString());
        }
        assert.equal(store.get(original).status,'queued');
        return accepted;
      }
      // No external preparation is invoked by the test; leave the changed slot ungranted.
      if(id===original)throw new Error('known local preparation refusal');
      return grant(id,key,mode,cap);
    });
    assert.deepEqual(prepared,[first,peer],'do not open preparation for a locally closed original slot or scan a replacement');
    assert.deepEqual(acquired.claims.map(row=>row.request_id),[first,peer]);
    assert.deepEqual(acquired.acquisition_receipt.slots[1],noGrant(1,'claim_refused',original));
    for(const id of [original,tail]) assert.equal(store.get(id).status,'queued');
    const replayed=await store.claimBatch(batch,(id,key,mode,cap)=>{
      assert.equal(mode,'retry','an exact replay cannot run fresh preparation');
      return grant(id,key,mode,cap);
    });
    assert.deepEqual(replayed.acquisition_receipt,acquired.acquisition_receipt);
    assert.deepEqual(replayed.claims.map(row=>row.claim_id),acquired.claims.map(row=>row.claim_id));
  });
});

// GitHub cannot read the pull request of the first review. The refusal is the real one of preflightPR.
for(const fair of [false,true]) for(const next of [1,2]) test(`a review whose pull request GitHub cannot read holds back no other job (claims of ${next}, fair order ${fair?'on':'off'})`,async t=>{
  const before=process.env.DALAN_W1_LIVE;
  if(fair) process.env.DALAN_W1_LIVE='1'; else delete process.env.DALAN_W1_LIVE;
  t.after(()=>{ if(before===undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE=before; });
  const ids=['unreadable_review','second_review','third_review'];
  const {store,advance}=fixture(t,ids);
  let readable=false;
  const prepared=[];
  const review={inputs:[{github_repo:'fixture/repo',pr_number:1,base_sha:'b'.repeat(40),head_sha:'a'.repeat(40)}],
    prepared_at:new Date(start-1000).toISOString(),valid_until:new Date(start+7_000_000).toISOString()};
  const grant=async(id,key,mode)=>{
    if(mode==='queued') prepared.push(id);
    if(id===ids[0]&&!readable) await preflightPR(review,{now:()=>start,read:async()=>{throw new Error('no answer');}});
    return take(store)(id,key,mode);
  };
  let polls=0;
  const poll=async()=>(await store.claimBatch({...options,next,available:next,acquisitionId:`unreadable-${++polls}`},grant)).claims.map(row=>row.request_id);
  const claimed=[];
  while(claimed.length<2&&polls<4) { claimed.push(...await poll()); advance(60_000); }
  assert.deepEqual(claimed,ids.slice(1),'the later reviews are claimed');
  assert.equal(prepared[0],ids[0],'the first review keeps its turn until it fails');
  // With nothing else to do it is offered and tried again, and it is claimed as soon as GitHub answers.
  assert.equal(store.batchClaimRoom(subject,worker,6,8).ready_queued,1);
  assert.equal(store.listPending(worker,{batch:true,signalCount:true}),1);
  assert.deepEqual(await poll(),[]);
  readable=true;
  assert.deepEqual(await poll(),[ids[0]]);
});

test('a review that could not be read has its turn again after ten minutes, however many jobs wait',async t=>{
  const ids=['unreadable_review','second_review','third_review'];
  const {store,advance}=fixture(t,ids);
  const first=()=>store.ordinaryBatchReady(worker,1)[0].request_id;
  const fails=()=>{throw Object.assign(new Error('pr_head_unknown'),{code:'DOT_BRIDGE_INFRASTRUCTURE'});};
  await store.claimBatch({...options,next:1,available:1,acquisitionId:'cannot-read'},fails);
  assert.equal(first(),ids[1]);
  advance(599_999); assert.equal(first(),ids[1]);
  advance(1); assert.equal(first(),ids[0]);
});

// A requester hold is a queued job a waiting caller submitted (reserve_hold=1). The worker's lane for it is set aside by the
// caller reserve. It is not an admission reservation (the 15 s reserved lane) and not a successor handoff.
function requesterHoldFixture(t,{maxUnstartedClaims=6}={}) {
  const store=new Store(':memory:',{w1QualifiedReservationWidth:8,now:()=>start,capacity:2,limits:{leaseMs:3600000,laneCapacity:2,maxUnstartedClaims}});
  store.limits={...store.limits,workerCallerReserve:{[worker]:1}};
  t.after(()=>store.db.close());
  const payload=id=>({schema_version:1,request_id:id,brief:'Requester hold fixture.',inputs:[],expected_output:'Result',execution_scope:'read-only'});
  const put=id=>store.submit(payload(id),{mode:'none'},null,'owner');
  const putWaiting=id=>{const a=payload(id);return store.submit(a,{mode:'none'},null,'owner',false,null,'normal',null,a,null,undefined,null,'host',
    null,null,null,null,null,null,null,null,null,null,true);};
  const claim=take(store);
  const startedClaim=id=>{
    const held=claim(id,'run-'+id,'queued');
    assert.equal(store.recordSuccessfulClaimWork(id,held.claim_id,subject,worker),true);
    return held;
  };
  const holdRow=id=>({...store.db.prepare('SELECT reserve_hold,status FROM assignments WHERE request_id=?').get(id)});
  return {store,put,putWaiting,claim,startedClaim,holdRow};
}

test('A-42 HeldRequesterSlotIsGrantedBeforeFillerAndIsNotASuccessorTransfer',async t=>{
  const {store,put,putWaiting,claim,startedClaim,holdRow}=requesterHoldFixture(t);
  const busy=startedClaim((put('held_busy_one'),'held_busy_one'));
  startedClaim((put('held_busy_two'),'held_busy_two'));
  put('held_filler');putWaiting('held_requester');
  assert.equal(holdRow('held_requester').reserve_hold,1);
  assert.equal(holdRow('held_filler').reserve_hold,0);
  store.finish('held_busy_one',busy.claim_id,'completed','done','done',subject,null,worker);
  // One lane is free and the caller reserve holds it for the waiting requester, not for the older filler.
  assert.equal(store.activeCallerReserve(worker),1);
  const batch={...options,next:2,available:2,acquisitionId:'held-slot'};
  const got=await store.claimBatch(batch,claim);
  assert.deepEqual(got.claims.map(x=>x.request_id),['held_requester']);
  assert.deepEqual(got.acquisition_receipt.slots,[
    {slot:0,request_id:'held_requester',status:'granted',claim_id:got.claims[0].claim_id,epoch:got.claims[0].epoch,lease_expires_at:store.get('held_requester').claim.lease_expires_at},
    noGrant(1,'no_eligible_work')]);
  assert.equal(store.get('held_filler').status,'queued','the filler gets no lane the requester holds');
  // Separate from successor transfer: no reserved-lane row and no handoff acquisition granted it.
  assert.equal(store.db.prepare('SELECT count(*) n FROM admission_reservations').get().n,0);
  assert.equal(store.db.prepare('SELECT acquisition_id FROM claims WHERE request_id=?').get('held_requester').acquisition_id.startsWith('handoff-'),false);
  assert.equal(store.db.prepare('SELECT count(*) n FROM pending_handoff_starts').get().n,0);
  // The sealed plan does not top up: the exact replay returns the same receipt and the filler stays queued.
  const replay=await store.claimBatch(batch,impossible);
  assert.deepEqual(replay.acquisition_receipt,got.acquisition_receipt);
  assert.equal(store.get('held_filler').status,'queued');
});

test('A-17 RequesterHoldAndServiceBoundsStayIndependent',async t=>{
  const {store,put,putWaiting,claim,holdRow}=requesterHoldFixture(t,{maxUnstartedClaims:1});
  put('bound_unstarted');
  const heldUnstarted=claim('bound_unstarted','unstarted-run','queued');
  putWaiting('bound_requester');
  // The unstarted-claim bound refuses the slot. The refusal neither consumes nor clears the requester hold.
  const bounded=await store.claimBatch({...options,next:1,available:1,acquisitionId:'bound-plan'},claim);
  assert.deepEqual(bounded.claims,[]);
  assert.deepEqual(bounded.acquisition_receipt.slots,[noGrant(0,'unstarted_claim_limit','bound_requester')]);
  assert.deepEqual(holdRow('bound_requester'),{reserve_hold:1,status:'queued'});
  assert.equal(store.activeCallerReserve(worker),1);
  // The hold does not relax the bound either: a fresh plan is still refused until the claim starts.
  const again=await store.claimBatch({...options,next:1,available:1,acquisitionId:'bound-plan-two'},claim);
  assert.deepEqual(again.acquisition_receipt.slots,[noGrant(0,'unstarted_claim_limit','bound_requester')]);
  // Starting the held claim lifts that bound. Service capacity is a separate bound: with none available the hold is still kept.
  assert.equal(store.recordSuccessfulClaimWork('bound_unstarted',heldUnstarted.claim_id,subject,worker),true);
  const full=await store.claimBatch({...options,next:1,available:0,acquisitionId:'bound-capacity'},impossible);
  assert.deepEqual(full.acquisition_receipt.slots,[noGrant(0,'capacity_unavailable')]);
  assert.deepEqual(holdRow('bound_requester'),{reserve_hold:1,status:'queued'});
  const served=await store.claimBatch({...options,next:1,available:1,acquisitionId:'bound-plan-three'},claim);
  assert.deepEqual(served.claims.map(x=>x.request_id),['bound_requester']);
});

test('A-22 ZeroGrantPlanKeepsTheRequesterHoldAndReplaysUnchanged',async t=>{
  const {store,put,putWaiting,claim,holdRow}=requesterHoldFixture(t);
  // v3 W1.1 (target-architecture-v3.md line 104): caller_waiting orders nothing; the requester is submitted first so FIFO still serves it first.
  putWaiting('zero_requester');put('zero_filler');
  // Explicit zero demand: the plan seals every slot as not granted. The requester hold survives it.
  const zero=await store.claimBatch({...options,next:2,available:0,acquisitionId:'zero-demand'},impossible);
  assert.deepEqual(zero.acquisition_receipt.slots,[noGrant(0,'capacity_unavailable'),noGrant(1,'capacity_unavailable')]);
  assert.deepEqual(holdRow('zero_requester'),{reserve_hold:1,status:'queued'});
  // Replaying it after demand returns cannot top it up.
  const replay=await store.claimBatch({...options,next:2,available:0,acquisitionId:'zero-demand'},impossible);
  assert.deepEqual({...replay,retry:false},zero);
  assert.equal(store.get('zero_requester').status,'queued');
  // A new acquisition with demand is a separate decision and serves the requester first.
  const fresh=await store.claimBatch({...options,next:1,available:1,acquisitionId:'zero-demand-after'},claim);
  assert.deepEqual(fresh.claims.map(x=>x.request_id),['zero_requester']);
});
