import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DispatchDeadlines, migrateDispatchDeadlines } from './dispatch-deadlines.mjs';
import { PICKUP_NOTICE_THRESHOLDS_MS, FRESH_CAPACITY_MS, eligibleWaitMs } from './pickup-evidence.mjs';
import { checkAlerts } from './alerts.mjs';
import { sendAdaptivePickupAlerts } from './adaptive-pickup-alert.mjs';
import { bindOwnerAttention, ownerAttention } from './owner-attention.mjs';
import { Store } from './store.mjs';
import { AckLedger } from './ack-ledger.mjs';
import { createWorkerCallbackEvidence, RECENT_CALLBACKS_SQL, webhookAckBinding } from './worker-callback-evidence.mjs';

// Open notices of rows that still wait, not marked by the sender of earlier versions.
const openUnsentEpisodes=db=>db.prepare(`SELECT e.* FROM pickup_notice_episodes e JOIN pickup_deadlines p ON p.id=e.pickup_id AND p.closed_at IS NULL
  WHERE e.closed_at IS NULL AND e.alerted_at IS NULL ORDER BY e.opened_at,e.pickup_id,e.stage`).all();
const origin=Date.parse('2026-12-14T08:00:00Z'), S=1000, BOUND=3_600_000;
function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  migrateDispatchDeadlines(db);
  const d=new DispatchDeadlines(db);
  let now=origin;
  const at=()=>new Date(now).toISOString();
  const state={value:'eligible'};
  const h={db,d,state,at,advance:ms=>{now+=ms;},
    wake:(id='job1')=>d.wake({worker:'dot',jobs:[{request_id:id}],capacity:{state:'known',free_lanes:4},wakeId:'w-'+id,at:at(),bound:BOUND}),
    poll:free=>d.evidence.poll('dot',free,at()),
    scan:()=>d.evidence.scan(at(),()=>state.value),
    row:(id='job1')=>db.prepare('SELECT * FROM pickup_deadlines WHERE request_id=? ORDER BY id DESC LIMIT 1').get(id),
    episodes:()=>db.prepare('SELECT * FROM pickup_notice_episodes ORDER BY stage,episode').all(),
    A:(id='job1')=>eligibleWaitMs(h.row(id),now),
    B:(id='job1')=>h.d.evidence.fields(h.row(id),now).confirmed_capacity_ms};
  return h;
}

test('two claimed normal places stop the pickup clock even before their start is observed; worker limits stay distinct',t=>{
  const h=fixture(t); h.wake('background-1'); h.wake('background-2');
  const claims={dot:[{observable:1,started_at:null},{observable:1,started_at:null}],other:[{observable:1,started_at:null}]};
  const capacities={dot:{state:'known',free_lanes:0,lane_capacity:2,scope:'worker'},other:{state:'known',free_lanes:1,lane_capacity:2,scope:'worker'}};
  const store={deadlineCapacity:worker=>capacities[worker],db:{prepare:()=>({all:worker=>claims[worker]})},leaseExpired:()=>false};
  const full=worker=>Store.prototype.allDeadlineLanesStarted.call(store,worker);
  assert.equal(full('dot'),true,'two claimed places pause pickup before their start is observed');
  assert.equal(full('other'),false,'another worker still has a place');
  h.advance(60*S); h.d.clock('dot',h.at(),full('dot')); h.state.value='held'; h.scan();
  h.advance(600*S); h.scan();
  assert.equal(h.A('background-1'),60*S); assert.equal(h.episodes().length,0);
  claims.dot.pop(); capacities.dot.free_lanes=1; h.d.clock('dot',h.at(),full('dot')); h.state.value='eligible'; h.scan();
  h.advance(119*S); h.scan(); assert.equal(h.episodes().length,0);
  h.advance(S); h.scan(); assert.equal(h.episodes().length,2,'only cumulative eligible time reaches 180 s');
});

test('declared width stops background pickup alerts at two held normal jobs despite configured free places',t=>{
  const h=fixture(t); h.wake('background-1'); h.wake('background-2');
  const claims=[{observable:1,started_at:null},{observable:1,started_at:null}];
  const capacity={state:'known',free_lanes:6,lane_capacity:8,scope:'worker'};
  const worker={finishHandoff:{maxJobs:2,declaredMaxJobs:2}};
  const store={workers:{workers:new Map([['dot',worker]])},deadlineCapacity:()=>capacity,
    db:{prepare:()=>({all:()=>claims})},leaseExpired:()=>false,paused:()=>false,holdingBreak:()=>null,capacityHoldUntil:()=>null,
    allDeadlineLanesStarted:Store.prototype.allDeadlineLanesStarted};
  const refresh=()=>{
    h.d.clock('dot',h.at(),Store.prototype.pickupClockStopped.call(store,'dot'));
    h.state.value=Store.prototype.pickupStageState.call(store,{worker:'dot'},()=>capacity); h.scan();
  };
  refresh();
  assert.equal(h.state.value,'held');
  h.advance(600*S); refresh();
  assert.equal(h.A('background-1'),0); assert.equal(h.episodes().length,0);
  claims.pop(); capacity.free_lanes=7; refresh();
  assert.equal(h.state.value,'eligible');
  h.advance(179*S); refresh(); assert.equal(h.episodes().length,0);
  h.advance(S); refresh(); assert.equal(h.episodes().length,2);
  assert.equal(h.A('background-2'),180*S);
  assert.equal(capacity.free_lanes,7,'configured capacity unchanged');
  worker.finishHandoff={maxJobs:1};
  assert.equal(Store.prototype.pickupClockStopped.call(store,'dot'),false,'implicit default is not a width declaration');
});

test('a previously lapsed deadline still pauses eligible and confirmed wait, and a full poll cannot renew capacity',t=>{
  const h=fixture(t); h.wake(); h.poll(2); h.advance(60*S);
  h.db.prepare('UPDATE pickup_deadlines SET lapsed_at=? WHERE id=?').run(h.at(),h.row().id);
  h.d.clock('dot',h.at(),true); h.state.value='held'; h.scan();
  assert.equal(h.A(),60*S); assert.equal(h.B(),60*S);
  h.advance(600*S); h.poll(2); h.scan();
  assert.equal(h.A(),60*S); assert.equal(h.B(),60*S);
  assert.ok(h.row().lapsed_at,'recorded earlier lapse is not erased');
  h.d.clock('dot',h.at(),false); h.state.value='eligible'; h.scan();
  h.advance(119*S); h.scan(); assert.equal(h.A(),179*S); assert.equal(h.B(),60*S);
  assert.equal(h.episodes().length,0);
  h.advance(S); h.scan(); assert.equal(h.episodes().length,1);
});

test('A pauses while ineligible and survives reconnect and zero capacity',t=>{
  const h=fixture(t);
  h.wake();h.advance(60*S);h.scan();
  assert.equal(h.A(),60*S);
  h.state.value='unknown';h.scan();h.advance(600*S);h.scan();
  assert.equal(h.A(),60*S,'unknown capacity pauses A');
  h.poll(0);h.advance(100*S);h.scan();
  assert.equal(h.A(),60*S,'zero capacity pauses and does not reset A');
  h.state.value='eligible';h.scan();h.advance(30*S);
  assert.equal(h.A(),90*S,'A resumes where it paused');
  h.wake(); // a repeated accepted wake is a reconnect: it opens nothing new
  assert.equal(h.A(),90*S);
  assert.equal(h.db.prepare('SELECT count(*) n FROM pickup_deadlines').get().n,1);
});

test('B accrues only with fresh positive capacity while eligible',t=>{
  const h=fixture(t);
  h.wake();h.advance(30*S);
  assert.equal(h.B(),0,'no poll, no confirmed capacity');
  h.poll(2);h.advance(40*S);h.poll(2);
  assert.equal(h.B(),40*S);
  h.advance(20*S);h.poll(0);
  assert.equal(h.B(),60*S,'zero capacity keeps what was banked');
  h.advance(50*S);h.poll(0);
  assert.equal(h.B(),60*S);
  h.poll(1);h.advance(10*FRESH_CAPACITY_MS/1000*S);h.scan();
  assert.equal(h.row().stage_state,'stale','a lapsed poll is stale, not eligible');
  assert.equal(h.B(),60*S+FRESH_CAPACITY_MS,'only the fresh window counts');
  assert.ok(h.A()>h.B(),'A and B stay distinct');
});

test('one episode per attempt and stage even when sweep and lazy read both fire; reason enriches the same row',t=>{
  const h=fixture(t);
  h.wake();
  h.advance(PICKUP_NOTICE_THRESHOLDS_MS['180s']-S);h.scan();
  assert.equal(h.episodes().length,0);
  h.advance(S);h.scan();h.scan();
  assert.deepEqual(h.episodes().map(e=>e.stage),['180s']);
  const before=h.episodes()[0].reason;
  h.poll(3);h.advance(10*S);h.scan();
  assert.equal(h.episodes().length,1,'a changed reason is the same row');
  assert.notEqual(h.episodes()[0].reason,before);
  for(let i=0;i<4;i++){h.advance(60*S);h.poll(3);h.scan();h.scan();}
  assert.deepEqual(h.episodes().map(e=>e.stage),['180s','360s']);
  assert.equal(h.episodes().every(e=>e.audience==='owner'&&e.family==='pickup'),true);
});

test('blocked-only, full, unknown and held demand claim no pickup miss',t=>{
  const h=fixture(t);
  h.wake();
  for(const state of ['blocked','full','unknown','held','stale']) {
    h.state.value=state;h.advance(PICKUP_NOTICE_THRESHOLDS_MS['360s']);h.scan();
  }
  assert.equal(h.episodes().length,0);
});

test('a flap does not re-arm; a healthy close then a new stall opens a new episode',t=>{
  const h=fixture(t);
  h.wake();h.advance(PICKUP_NOTICE_THRESHOLDS_MS['180s']);h.scan();
  assert.equal(h.episodes().length,1);
  for(const state of ['unknown','eligible','full','eligible']) {h.state.value=state;h.scan();h.advance(S);}
  h.poll(1);h.poll(0);
  assert.equal(h.episodes().length,1,'flapping, polls and ACKs never open or close an episode');
  assert.equal(h.episodes()[0].closed_at,null);
  // The matching grant closes the episode as healthy.
  h.d.evidence.stage({requestId:'job1'},'granted',h.at());
  assert.equal(h.episodes()[0].closed_reason,'healthy');
  assert.equal(h.row().episode_no,2);
  h.scan();
  assert.equal(h.episodes().length,1,'no new episode until a new threshold of eligible wait');
  h.advance(PICKUP_NOTICE_THRESHOLDS_MS['180s']);h.scan();
  const rows=h.episodes();
  assert.equal(rows.length,2);
  assert.deepEqual(rows.map(e=>e.episode),[1,2]);
});

test('a push ACK is a receipt, never started work; grant and start close with the attempt',t=>{
  const h=fixture(t);
  h.wake();
  assert.equal(h.row().last_stage,'receipt');
  h.poll(1);
  assert.equal(h.row().last_stage,'polled');
  h.wake();
  assert.notEqual(h.row().last_stage,'started');
  h.advance(PICKUP_NOTICE_THRESHOLDS_MS['180s']);h.scan();
  h.d.claim({requestId:'job1',claimId:'c1',worker:'dot',at:h.at(),bound:BOUND,observable:true});
  assert.equal(h.row().last_stage,'granted');
  assert.equal(h.episodes()[0].closed_reason,'healthy');
  h.poll(1);
  assert.equal(h.row().last_stage,'granted','a later poll never regresses a grant');
  h.d.started('c1',h.at(),'workspace_work');
  assert.equal(h.row().last_stage,'started');
});

// v3 W1.3: "Pause appropriate accumulation on ineligibility; don't reset" and "brief untrusted flaps do not re-arm". A job whose
// pickup row closed as not_eligible and comes back is the same stall: A, B, the episode and its sent mark carry to the new row.
test('ineligibility pauses A, B and the notice episodes; the job coming back continues the same stall',t=>{
  const h=fixture(t);
  h.wake();h.poll(2);h.advance(190*S);h.poll(2);h.scan();
  assert.deepEqual(h.episodes().map(e=>e.stage),['180s']);
  const [sent]=openUnsentEpisodes(h.db);
  h.db.prepare('UPDATE pickup_notice_episodes SET alerted_at=? WHERE pickup_id=? AND stage=? AND episode=?').run(h.at(),sent.pickup_id,sent.stage,sent.episode);
  const firstRow=h.row(),bBefore=h.B();
  h.d.closePickup('job1','not_eligible',h.at());
  assert.equal(h.episodes()[0].closed_at,null,'ineligibility is a pause, not a terminal closure of the episode');
  h.advance(600*S);
  h.wake();
  assert.equal(h.db.prepare('SELECT count(*) n FROM pickup_deadlines').get().n,2,'a new pickup row for the new wake');
  const row=h.row();
  assert.notEqual(row.id,firstRow.id);
  assert.equal(h.A(),190*S,'A carries over: the 600 s of ineligibility counted for nothing');
  assert.ok(h.B()>=bBefore,'B carries over');
  h.scan();
  assert.equal(h.episodes().length,1,'the flap opened no second 180 s episode');
  assert.equal(h.episodes()[0].pickup_id,row.id,'the open episode follows the job to its new row');
  assert.ok(h.episodes()[0].alerted_at,'and its sent mark, so the owner is not paged twice');
  assert.equal(openUnsentEpisodes(h.db).length,0);
  h.advance(171*S);h.scan();
  assert.deepEqual(h.episodes().map(e=>e.stage),['180s','360s'],'the 360 s stage is reached at A=360 s, not 360 s after the return');
  assert.equal(openUnsentEpisodes(h.db).length,1,'only the new stage is unsent');
});

// An episode belongs to one pickup attempt (the pickup row), not to the request: a job that was granted, lapsed and was queued
// again is a new attempt, so its old healthy closure never hides the new stall and the old notice is never reused.
test('a re-queued job is a new pickup attempt with its own episodes',t=>{
  const h=fixture(t);
  h.wake();h.advance(PICKUP_NOTICE_THRESHOLDS_MS['180s']);h.scan();
  const first=h.row();
  h.d.claim({requestId:'job1',claimId:'c1',worker:'dot',at:h.at(),bound:BOUND,observable:true});
  assert.equal(h.row().closed_reason,'claimed');
  h.advance(5*S);
  h.wake(); // the grant lapsed and the job is queued again
  const second=h.row();
  assert.notEqual(second.id,first.id);
  assert.equal(second.carried_wait_ms,0,'a granted attempt carries nothing into the next');
  h.advance(PICKUP_NOTICE_THRESHOLDS_MS['180s']);h.scan();
  const rows=h.episodes();
  assert.deepEqual(rows.map(e=>[e.pickup_id,e.closed_reason]),[[first.id,'healthy'],[second.id,null]]);
  assert.equal(openUnsentEpisodes(h.db).map(e=>e.pickup_id).join(),String(second.id),'the second attempt pages on its own; the first closed healthy');
});

// Review P2-2 (W1-38): the carry applies only to a job that was never granted in between. A job that stalled 190 s, dropped out of
// eligibility, was granted directly by a poll (no wake row), lapsed and was queued again is a new attempt: it starts at zero.
test('a job granted between its ineligible closure and its next wake does not inherit the old wait or the open notice',t=>{
  const h=fixture(t);
  h.wake();h.poll(2);h.advance(190*S);h.poll(2);h.scan();
  assert.deepEqual(h.episodes().map(e=>e.stage),['180s'],'the 180 s notice is open and unsent');
  h.d.closePickup('job1','not_eligible',h.at());
  h.advance(10*S);
  h.d.claim({requestId:'job1',claimId:'c1',worker:'dot',at:h.at(),bound:BOUND,observable:true}); // a direct grant: no wake, no pickup row
  h.advance(3600*S);                                                                              // the lease lapses and the job is queued again
  h.wake();
  const row=h.row();
  assert.equal(row.carried_wait_ms,0,'a granted job carries no earlier wait');
  assert.equal(row.episode_no,1);
  assert.equal(h.A(),0,'queued 0 s ago: no wait');
  assert.equal(openUnsentEpisodes(h.db).length,0,'the old 180 s notice is not moved onto the new attempt');
  h.scan();
  assert.equal(h.episodes().filter(e=>e.pickup_id===row.id).length,0,'and no episode is open for a job queued 0 s ago');
});

test('terminal settlement closes open episodes without a healthy mark',t=>{
  const h=fixture(t);
  h.wake();h.advance(PICKUP_NOTICE_THRESHOLDS_MS['180s']);h.scan();
  h.d.closePickup('job1','cancelled',h.at());
  assert.equal(h.episodes()[0].closed_reason,'cancelled');
});

test('Store: the due scan, the lazy owner read and the alert path share one episode',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dalan-pickup-notice-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  let now=origin;
  const store=new Store(join(root,'bridge.db'),{now:()=>now});t.after(()=>store.db.close());
  const job={schema_version:1,request_id:'job-wait',brief:'fixture waiting job',inputs:[],expected_output:'fixture',execution_scope:'read-only'};
  store.submit(job,{mode:'none'},null,'owner',false,null,'normal',null,job,null,'dot');
  const at=new Date(now).toISOString();
  // A pickup deadline for the queued job, as an accepted wake would open it.
  store.db.prepare(`INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms) VALUES(?,?,?,?,?,?)`)
    .run('job-wait','dot','wake-1','known',at,BOUND);
  now+=PICKUP_NOTICE_THRESHOLDS_MS['180s']+S;
  store.deadlineCapacity=()=>({state:'known',free_lanes:2});
  store.allDeadlineLanesStarted=()=>false;
  store.sweepDispatchDeadlines();
  const status=store.status();
  const item=status.by_worker['dot'].pickup.items[0];
  assert.equal(item.request_id,'job-wait');
  assert.ok(item.eligible_wait_ms>=PICKUP_NOTICE_THRESHOLDS_MS['180s']);
  assert.equal(item.confirmed_capacity_ms,0);
  assert.equal(item.stage_state,'eligible');
  assert.deepEqual(item.notice_episodes.map(e=>e.stage),['180s']);
  assert.ok(item.enqueue_age_ms>=item.eligible_wait_ms);
  assert.equal(store.db.prepare('SELECT count(*) n FROM pickup_notice_episodes').get().n,1);
  const pages=[];
  await checkAlerts(store,()=>{},{alert:async(_t,message,key)=>{if(key.startsWith('alert:adaptive_pickup:'))pages.push({message,key});return true;}});
  await checkAlerts(store,()=>{},{alert:async(_t,message,key)=>{if(key.startsWith('alert:adaptive_pickup:'))pages.push({message,key});return true;}});
  assert.equal(pages.length,0,'the early notice is diagnostic only');
  now+=20*60*S;
  await checkAlerts(store,()=>{},{alert:async(_t,message,key)=>{if(key.startsWith('alert:adaptive_pickup:'))pages.push({message,key});return true;}});
  await checkAlerts(store,()=>{},{alert:async(_t,message,key)=>{if(key.startsWith('alert:adaptive_pickup:'))pages.push({message,key});return true;}});
  assert.equal(pages.length,1,'adaptive alert once');
  assert.match(pages[0].message,/job-wait/);
});

test('Store: a break and a capacity hold are no wait, and the pickup deadline runs on',t=>{
  for(const hold of ['holdingBreak','capacityHoldUntil']){
    const root=mkdtempSync(join(tmpdir(),'dalan-pickup-hold-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
    let now=origin,held=null;
    const store=new Store(join(root,'bridge.db'),{now:()=>now});t.after(()=>store.db.close());
    const job={schema_version:1,request_id:'job-hold',brief:'fixture waiting job',inputs:[],expected_output:'fixture',execution_scope:'read-only'};
    store.submit(job,{mode:'none'},null,'owner',false,null,'normal',null,job,null,'dot');
    store.db.prepare('INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms) VALUES(?,?,?,?,?,?)')
      .run('job-hold','dot','wake-1','known',new Date(now).toISOString(),BOUND);
    store.deadlineCapacity=()=>({state:'known',free_lanes:2});store.allDeadlineLanesStarted=()=>false;store[hold]=()=>held;
    const row=()=>store.db.prepare("SELECT * FROM pickup_deadlines WHERE request_id='job-hold'").get();
    now+=60*S;held={source:'owner'};store.sweepDispatchDeadlines();
    now+=BOUND;store.sweepDispatchDeadlines();held=null;now+=60*S;store.sweepDispatchDeadlines();
    now+=60*S;assert.equal(eligibleWaitMs(row(),now),120*S,`${hold}: the wait up to the hold and after it (a sweep sees a change when it runs)`);
    assert.ok(row().lapsed_at,`${hold}: the deadline itself did not move`);
  }
});

test('Store: a stop between the reservation and the send loses no pickup alert',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dalan-pickup-stop-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  let now=origin,stop=true;
  const store=new Store(join(root,'bridge.db'),{now:()=>now});t.after(()=>store.db.close());
  const job={schema_version:1,request_id:'job-stop',brief:'fixture waiting job',inputs:[],expected_output:'fixture',execution_scope:'read-only'};
  store.submit(job,{mode:'none'},null,'owner',false,null,'normal',null,job,null,'dot');
  store.db.prepare('INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms) VALUES(?,?,?,?,?,?)')
    .run('job-stop','dot','wake-1','known',new Date(now).toISOString(),BOUND);
  store.deadlineCapacity=()=>({state:'known',free_lanes:2});store.allDeadlineLanesStarted=()=>false;
  store.inTransaction(()=>bindOwnerAttention(store.db,store.w2Effects,'fixture-thread'));
  const sent=[];
  const owner=()=>ownerAttention({db:store.db,threadId:'fixture-thread',log:()=>{},stamp:()=>store.stamp(),transact:fn=>store.inTransaction(fn),
    sanitize:(title,message)=>({title,message}),send:async envelope=>{sent.push(JSON.stringify(envelope));return {state:'accepted'};},
    effects:{...store.w2Effects,startSending:(...args)=>{if(stop)throw new Error('stopped after the reservation');return store.w2Effects.startSending(...args);}}});
  const pass=async()=>{store.sweepDispatchDeadlines();await sendAdaptivePickupAlerts(store,store.limits,(...args)=>owner().alertResult(...args));};
  now+=BOUND+S;await pass();stop=false;
  now+=60*S;await pass();assert.equal(sent.length,0,'the reservation is answered for, and proves that nothing was sent');
  now+=600*S;await pass();now+=60*S;await pass();
  assert.equal(sent.length,1);assert.match(sent[0],/job-stop/);
});

test('Store: a poll-only worker (no subscription, no wake) gets pickup rows and stall notices from polling alone',t=>{
  const openStore=()=>{
    const root=mkdtempSync(join(tmpdir(),'dalan-pickup-poll-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
    let now=origin,free=2;
    const store=new Store(join(root,'bridge.db'),{now:()=>now});t.after(()=>store.db.close());
    const job={schema_version:1,request_id:'job-poll',brief:'fixture waiting job',inputs:[],expected_output:'fixture',execution_scope:'read-only'};
    store.submit(job,{mode:'none'},null,'owner',false,null,'normal',null,job,null,'dot');
    // No subscription and no push wake: capacity evidence is the only input, as for a signal-poll worker.
    store.deadlineCapacity=()=>({state:'known',free_lanes:free});
    store.allDeadlineLanesStarted=()=>false;
    return {store,advance:ms=>{now+=ms;},setFree:n=>{free=n;},at:()=>new Date(now).toISOString(),
      poll:()=>store.recordPickupPoll({worker:'dot',freeSlots:free}),
      row:()=>store.db.prepare('SELECT * FROM pickup_deadlines WHERE request_id=? ORDER BY id DESC LIMIT 1').get('job-poll'),
      rows:()=>store.db.prepare('SELECT count(*) n FROM pickup_deadlines').get().n,
      episodes:()=>store.db.prepare('SELECT * FROM pickup_notice_episodes ORDER BY stage,episode').all()};
  };
  const h=openStore();
  assert.equal(h.rows(),0,'no wake, no pickup row yet');
  h.poll();
  assert.equal(h.rows(),1,'the first poll with free lanes opens the pickup row');
  assert.ok(h.row().wake_id.startsWith('poll:'));assert.equal(h.row().worker,'dot');
  assert.equal(h.row().last_stage,'polled');
  const openedAt=h.row().opened_at;
  // The worker keeps listing with free lanes and never claims.
  for(let i=0;i<3;i++){h.advance(60*S);h.poll();h.store.sweepDispatchDeadlines();}
  h.advance(S);h.poll();h.store.sweepDispatchDeadlines();
  assert.deepEqual(h.episodes().map(e=>e.stage),['180s'],'one 180 s notice episode');
  // Repeated polls and scans neither re-arm the row nor duplicate the notice.
  h.poll();h.store.sweepDispatchDeadlines();h.poll();h.store.sweepDispatchDeadlines();
  assert.equal(h.rows(),1);
  assert.equal(h.row().opened_at,openedAt,'repeated polls do not re-arm');
  assert.equal(h.episodes().length,1);
  for(let i=0;i<3;i++){h.advance(60*S);h.poll();h.store.sweepDispatchDeadlines();}
  assert.deepEqual(h.episodes().map(e=>e.stage),['180s','360s'],'then one 360 s notice episode');
  assert.deepEqual(h.episodes().map(e=>e.episode),[1,1]);
  // A grant (claim) closes both episodes as healthy.
  h.store.deadlines.claim({requestId:'job-poll',claimId:'c-poll',worker:'dot',at:h.at(),bound:BOUND,observable:true});
  assert.equal(h.row().last_stage,'granted');
  assert.deepEqual(h.episodes().map(e=>e.closed_reason),['healthy','healthy']);
  // Zero free lanes: the open row reads 'full' and no notice opens, however long it waits.
  const full=openStore();
  full.poll();
  assert.equal(full.rows(),1);
  full.setFree(0);full.poll();
  full.advance(PICKUP_NOTICE_THRESHOLDS_MS['360s']+S);full.poll();full.store.sweepDispatchDeadlines();
  assert.equal(full.row().stage_state,'full');
  assert.equal(full.episodes().length,0,'a full worker claims no pickup miss');
  // And a first poll that already has zero free lanes opens nothing.
  const neverFree=openStore();
  neverFree.setFree(0);neverFree.poll();
  assert.equal(neverFree.rows(),0);
  // A job queued while another row is open still gets its own row on the next poll.
  const second=openStore();
  second.poll();
  assert.equal(second.rows(),1);
  const job2={schema_version:1,request_id:'job-poll-2',brief:'second waiting job',inputs:[],expected_output:'fixture',execution_scope:'read-only'};
  second.advance(60*S);
  second.store.submit(job2,{mode:'none'},null,'owner',false,null,'normal',null,job2,null,'dot');
  second.poll();
  assert.equal(second.rows(),2,'the second job opens its own row while the first is open');
  assert.equal(second.store.db.prepare('SELECT opened_at FROM pickup_deadlines WHERE request_id=?').get('job-poll').opened_at,new Date(origin).toISOString(),'the first row is not re-armed');
  // An idle poll (free lanes, nothing eligible, no open row) takes no write transaction.
  const idle=openStore();
  idle.store.db.prepare("UPDATE assignments SET status='cancelled',cancelled_at=? WHERE request_id='job-poll'").run(idle.at());
  let writes=0;const inTransaction=idle.store.inTransaction.bind(idle.store);
  idle.store.inTransaction=fn=>{writes++;return inTransaction(fn);};
  for(let i=0;i<3;i++){idle.advance(60*S);idle.poll();}
  assert.equal(idle.rows(),0);
  assert.equal(writes,0,'an idle poll stays read-only');
});

test('Store: while the owner has paused handing out jobs, a waiting job is no missed pickup and nothing is paged',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dalan-pickup-paused-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  let now=origin;
  const store=new Store(join(root,'bridge.db'),{now:()=>now});t.after(()=>store.db.close());
  store.deadlineCapacity=()=>({state:'known',free_lanes:2});
  const submit=id=>{const job={schema_version:1,request_id:id,brief:'fixture waiting job',inputs:[],expected_output:'fixture',execution_scope:'read-only'};
    store.submit(job,{mode:'none'},null,'owner',false,null,'normal',null,job,null,'dot');store.recordPickupPoll({worker:'dot',freeSlots:2});};
  const pages=[],alerts=()=>checkAlerts(store,()=>{},{alert:async(_t,message,key)=>{if(/^alert:adaptive_pickup:/.test(key))pages.push(message);return true;}});
  const pass=async minutes=>{for(let i=0;i<minutes;i++){now+=60*S;store.recordPickupPoll({worker:'dot',freeSlots:2});store.sweepDispatchDeadlines();await alerts();}};
  const item=id=>store.status().by_worker.dot.pickup.items.find(row=>row.request_id===id);
  submit('job-early');now+=100*S;
  store.setPause('maintenance');
  submit('job-late');store.sweepDispatchDeadlines();
  await pass(40); // longer than the 180 s and 360 s notices and the 20 min pickup bound
  assert.deepEqual(pages,[],'nobody could take a job, on purpose');
  assert.equal(item('job-early').state,'open');
  assert.equal(item('job-early').stage_state,'held');
  assert.equal(item('job-early').eligible_wait_ms,100*S,'the wait stops at the pause');
  assert.equal(item('job-late').eligible_wait_ms,0);
  // After the pause the clock goes on where it stopped, so a job that nobody takes then is reported.
  store.setPause(null);
  await pass(1);
  assert.equal(item('job-early').eligible_wait_ms,160*S);
  assert.deepEqual(pages,[]);
  await pass(19);
  assert.equal(pages.length,1);
  assert.match(pages[0],/job-early/);
  // A notice that was open but not sent when the owner paused waits for the end of the pause.
  now+=120*S;store.recordPickupPoll({worker:'dot',freeSlots:2});store.sweepDispatchDeadlines();
  store.setPause('maintenance');
  await pass(15);
  assert.equal(pages.length,1,'no page during the pause');
  store.setPause(null);
  await pass(1);
  assert.equal(pages.length,1,'the already alerted cohort is not paged again after the pause');
});

const callbackSub={id:'fixture-sub',url:'https://fixture.invalid/callback',worker:'dot',principal:'fixture-principal'};
function callbackFixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dalan-callback-evidence-'));
  const db=new DatabaseSync(':memory:'),ledger=new AckLedger(join(dir,'acks.db'));
  t.after(()=>{db.close();ledger.close();rmSync(dir,{recursive:true,force:true});});
  db.exec(`CREATE TABLE subscriptions(id, url, worker, principal, connection, state, expires_at);
    CREATE TABLE notifications(id, body, subscription_id, kind, wake_kind, state, attempt_started_at, created_at);
    CREATE INDEX notifications_wake_time ON notifications(subscription_id,state,COALESCE(attempt_started_at,created_at))
      WHERE wake_kind IN ('submit','rewake','owner_note');`);
  let now=origin;
  const stamp=()=>new Date(now).toISOString(), env=()=>'fixture-environment';
  const add=(id,body='fixture note',kind='submit',state='delivered')=>{
    db.prepare("INSERT INTO notifications VALUES(?,?,?,'event',?,?,NULL,?)").run(id,body,callbackSub.id,kind,state,stamp());
    return {id,body};
  };
  const ack=(item,binding=webhookAckBinding(callbackSub,env()))=>{
    ledger.record(ledger.key(item.id,item.body,binding),stamp());
  };
  db.prepare(`INSERT INTO subscriptions VALUES(?,?,?,?,'bound','active',?)`)
    .run(callbackSub.id,callbackSub.url,callbackSub.worker,callbackSub.principal,new Date(now+BOUND).toISOString());
  const store={db,nowMs:()=>now,stamp,subscriptionActive:()=>true,namedWakeSubscription:()=>true};
  return {add,ack,store,advance:ms=>now+=ms,at:stamp,env,ledger};
}

test('callback evidence reports exact transport acknowledgments, never an executor start', t=>{
  const f=callbackFixture(t);
  const accepted=f.add('ordinary-ack');
  f.ack(accepted);
  const deliveredAt=f.at();
  f.advance(S);
  f.add('ordinary-no-receipt');
  // Delivery deduplication can remember the event even after rewording; the
  // stricter evidence read cannot say that the new bytes were acknowledged.
  const reworded=f.add('ordinary-reworded','later fixture note');
  f.ack({...reworded,body:'earlier fixture note'});
  f.ack(f.add('non-pickup','other fixture note','owner_note'));
  const read=createWorkerCallbackEvidence({store:f.store,ackLedger:f.ledger,environment:f.env});
  const result=read();
  assert.equal(result.accepted_not_observed,1);
  assert.equal(result.acceptance_unverified,2);
  assert.equal(result.latest_accepted_at,deliveredAt);
  assert.equal(result.admitted_and_started,null);
  assert.deepEqual(result.runner_monitor,{state:'not_instrumented',observed_at:f.at(),covered_since:null,
    covered_through:null,outage_since:null,reason:'callback_run_identity_unavailable'});
  assert.equal(result.callback_monitor.inspected,3);
  assert.equal(result.callback_monitor.truncated,false);
});

test('callback evidence separates an observed monitor read gap from unobserved runner activity',t=>{
  const f=callbackFixture(t);
  let unavailable=false;
  const read=createWorkerCallbackEvidence({store:f.store,environment:f.env,ackLedger:f.ledger,
    read:()=>{if(unavailable)throw Error('fixture monitor stopped');return {candidates:[],truncated:false};}});
  const good=f.at();
  assert.equal(read().callback_monitor.last_success_at,good);
  f.advance(S);unavailable=true;const firstGap=f.at();
  assert.equal(read().accepted_not_observed,null);
  f.advance(S);
  const gap=read();
  assert.equal(gap.callback_monitor.observed_at,f.at());
  assert.equal(gap.callback_monitor.last_success_at,good);
  assert.equal(gap.callback_monitor.unavailable_observed_since,firstGap);
  assert.equal(gap.runner_monitor.outage_since,null);
  assert.equal(gap.admitted_and_started,null);
  f.advance(S);unavailable=false;
  const after=read();
  assert.equal(after.callback_monitor.unavailable_observed_since,null);
  assert.deepEqual(after.callback_monitor.last_observed_gap,{first_observed_unavailable_at:firstGap,observed_available_again_at:f.at()});
});

test('callback evidence bounds its retained callback sample and labels truncation', t=>{
  const f=callbackFixture(t);
  for(let i=0;i<18;i++) { f.advance(S);f.ack(f.add(`fixture-bounded-${i}`)); }
  const read=createWorkerCallbackEvidence({store:f.store,ackLedger:f.ledger,environment:f.env});
  const result=read();
  assert.equal(result.callback_monitor.truncated,true);
  assert.equal(result.callback_monitor.inspected,12);
  assert.equal(result.accepted_not_observed,12);
  assert.equal(result.admitted_and_started,null);
});

test('callback evidence read uses the wake-time index range without sorting retained history', t=>{
  const f=callbackFixture(t);
  f.add('fixture-plan');
  const plan=f.store.db.prepare('EXPLAIN QUERY PLAN '+RECENT_CALLBACKS_SQL)
    .all(callbackSub.id,f.at(),13).map(row=>row.detail);
  assert(plan.some(detail=>/^SEARCH notifications USING INDEX notifications_wake_time \(subscription_id=\? AND state=\? AND <expr>>=?\?\)/.test(detail)),
    'callback read must range-scan notifications_wake_time: '+JSON.stringify(plan));
  assert(!plan.some(detail=>/USE TEMP B-TREE/.test(detail)),
    'callback read must not sort retained history: '+JSON.stringify(plan));
});
