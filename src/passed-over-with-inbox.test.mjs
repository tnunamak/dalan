import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { w1Live } from './w1-chooser.mjs';
import { parseWorkers } from './workers.mjs';

// On a live bridge a requeued job sat first in the worker's list for 50 hours while the worker claimed newer jobs by
// exact id. The worker held more than 50 pending inbox messages, which list_pending puts ahead of the queue in its first
// 50 entries. The poll still showed the ready jobs (the batch profile moves them in front of the messages), but the
// claim's own pass-over count read the plain list, saw only messages and counted nothing.
const subject='local-principal',worker='dot',MIN=60_000,HOUR=60*MIN;
const payload=id=>({schema_version:1,request_id:id,brief:`inbox fixture ${id}`,inputs:[{github_repo:'tnunamak/faravan',base_sha:'9'.repeat(40)}],expected_output:'branch',execution_scope:'implementation'});

function fixture(t,{messages=60}={}) {
  const root=mkdtempSync(path.join(os.tmpdir(),'dalan-passed-inbox-'));
  let now=Date.parse('2026-12-15T15:00:00Z');
  const store=new Store(path.join(root,'store.db'),{now:()=>now,capacity:8,limits:{intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:3*HOUR,laneCapacity:8,rewakeMs:90_000,rewakeWindowMs:2*HOUR,breakSilenceMs:20*MIN,breakProbeMs:30*MIN,fairRequeue:true}});
  t.after(()=>{ store.db.close(); rmSync(root,{recursive:true,force:true}); });
  const submit=id=>store.submit(payload(id),{mode:'none'},'','owner',false,null,'normal',null,payload(id),null,worker);
  for(let i=0;i<messages;i++) store.tell(`inbox note ${i}`,worker);
  return {store,submit,advance:ms=>{now+=ms;},now:()=>now};
}
// What a batch-profile poll shows: the bridge's ready jobs first, then the inbox, cut to 50 entries.
const poll=(store,ids)=>{
  const listed=store.listPending(worker,{pickupIds:new Set(ids)});
  store.recordListed(listed,store.laneState(subject,worker,8,8).free_lanes,worker,true);
  return listed;
};
// With W1 live a claim of later work by exact id is refused (allocation_order) while an older job of the same kind
// waits, so it passes over nothing; the pass-over count below is the order-off behaviour it protects.
const refusedOrder=(store,id)=>assert.throws(()=>store.claim(id,'dot',subject,8),e=>e.code==='allocation_order',`${id} waits for its turn`);
const row=(store,id)=>store.db.prepare('SELECT status,passed_over,skipped_at FROM assignments WHERE request_id=?').get(id);

test('exact-id claims of later work count against a requeued head even when the inbox fills the first page',t=>{
  const {store,submit,advance}=fixture(t);
  submit('xr-head');
  const held=store.claim('xr-head','dot',subject,8);
  store.recordToolActivity('xr-head',subject,worker,'read_file',{workspace:true});
  advance(4*HOUR);
  assert.deepEqual(store.sweepStaleLeases(),['xr-head'],'the lease expiry requeues the job');
  const later=['later-1','later-2','later-3','later-4'];
  for(const id of later) { advance(MIN); submit(id); }
  assert.ok(held.claim_id);
  const ready=['xr-head',...later];
  // rel91: the plain page now lists claimable jobs ahead of the inbox; the claim's pass-over count is still checked below.
  assert.notEqual(store.listPending(worker)[0].kind,'message','the plain first page puts jobs ahead of the inbox');
  for(const id of later.slice(0,3)) {
    advance(MIN);
    const listed=poll(store,ready);
    assert.equal(listed[0].request_id,'xr-head','the poll shows the requeued head first');
    if(w1Live()) {
      // M-492: the poll offers jobs in the order claims are granted, so no later job is listed ahead of the head, and
      // the refused exact-id claim below skips a job the poll listed behind it.
      const offered=listed.filter(entry=>entry.kind==='assignment'&&!entry.blocked).map(entry=>entry.request_id);
      assert.deepEqual(offered,ready,`W1 offers the head first and the rest in claim order: ${JSON.stringify(offered)}`);
      refusedOrder(store,id);
    } else store.claim(id,'dot',subject,8);
  }
  if(w1Live()) {
    assert.equal(row(store,'xr-head').passed_over,0,'W1 refuses the later claims, so nothing passes over the head');
    assert.equal(row(store,'xr-head').skipped_at,null);
    return;
  }
  const skipped=store.get('xr-head').skipped_by_worker;
  assert.equal(skipped?.passed_over,3,`three later claims pass over the head: ${JSON.stringify(row(store,'xr-head'))}`);
  assert.ok(row(store,'xr-head').skipped_at,'the head is marked skipped_by_worker');
  advance(6*HOUR+MIN);
  assert.deepEqual(store.sweepSkipped(),['xr-head']);
  const sender=store.get('xr-head');
  assert.equal(sender.status,'cancelled');
  assert.equal(sender.cancelled_reason,'skipped_by_worker','the sender sees why the job ended');
});

test('a claim far down a long queue still passes over everything ahead of it',t=>{
  const {store,submit,advance}=fixture(t,{messages:60});
  const ids=Array.from({length:55},(_,i)=>`queued-${String(i).padStart(2,'0')}`);
  for(const id of ids) { advance(MIN); submit(id); }
  const listed=poll(store,ids.slice(0,8));
  assert.equal(listed.length,50);
  if(w1Live()) {
    // M-492: the page lists jobs oldest first, so the refused job is not offered ahead of an older one.
    const offered=listed.filter(entry=>entry.kind==='assignment'&&!entry.blocked).map(entry=>entry.request_id);
    assert.deepEqual(offered,ids.slice(0,50),'the full page offers the first fifty queued jobs in W1 order');
    assert.ok(!offered.includes(ids[53]),'the refused job is not offered');
    refusedOrder(store,ids[53]);
    assert.equal(row(store,ids[0]).passed_over,0,'W1 refuses the claim, so the oldest queued job is not passed over');
    return;
  }
  store.claim(ids[53],'dot',subject,8);
  assert.equal(row(store,ids[0]).passed_over,1,'the oldest queued job was passed over');
  assert.equal(row(store,ids[52]).passed_over,0,'only jobs the worker had seen listed count');
  // rel91: jobs now list ahead of the inbox, so the page showed queued-00 to queued-49 and the first unshown job is queued-50.
  assert.equal(row(store,ids[8]).passed_over,1,'a job shown past the pickup ids is counted');
  assert.equal(row(store,ids[50]).passed_over,0,'a job never shown to the worker is not counted');
});

test('live W1 distinguishes a finish-local exclusion, a refused pass-over, and an idle skip',t=>{
  const previous=process.env.DALAN_W1_LIVE;
  process.env.DALAN_W1_LIVE='1';
  t.after(()=>{
    if(previous===undefined) delete process.env.DALAN_W1_LIVE;
    else process.env.DALAN_W1_LIVE=previous;
  });
  const {store,submit,advance,now}=fixture(t);
  const head='live-head',later='live-later';
  submit(head);
  advance(MIN);
  submit(later);
  // rel91: the plain page lists claimable jobs ahead of the inbox, so the first page is no longer filled by messages.
  assert.deepEqual(store.listPending(worker).filter(x=>x.kind==='assignment').map(x=>x.request_id),[head,later],
    'the ordinary first page lists both queued jobs, oldest first, ahead of the 60 inbox messages');
  assert.notEqual(store.listPending(worker)[0].kind,'message','the plain first page puts jobs ahead of the inbox');

  const handoff=excluded=>store.nextQueued(1,null,worker,{applyHint:false,handoffExclusions:excluded})
    .next_queued?.[0]?.request_id;
  assert.equal(store.handoffLapsed(head,worker),false,'the excluded head has not lapsed');
  assert.equal(handoff(new Set()),head);
  assert.equal(handoff(new Set([head])),undefined,'excluding a non-lapsed head does not authorize jumping the queue');
  assert.equal(handoff(new Set()),head,'a finish-local exclusion does not remove the head from queue order');

  assert.equal(poll(store,[head,later])[0].request_id,head);
  for(let n=0;n<3;n++) refusedOrder(store,later);
  assert.deepEqual({...row(store,head)},{status:'queued',passed_over:0,skipped_at:null},
    'three refused exact-ID claims do not count as successful pass-overs');

  advance(10*MIN-1);
  assert.equal(poll(store,[head,later])[0].request_id,head);
  assert.equal(row(store,head).skipped_at,null,'the idle skip must not fire early');
  advance(1);
  assert.equal(poll(store,[head,later])[0].request_id,head);
  const skippedAt=new Date(now()).toISOString();
  assert.deepEqual({...row(store,head)},{status:'queued',passed_over:0,skipped_at:skippedAt},
    'a real eligible poll now records a skip, without fabricating a successful pass-over');
  assert.equal(store.get(head).skipped_by_worker?.at,skippedAt);
});

// The same crowding hid the queue from three more readers of the plain list: the admission reservation, the lane hints on
// list_pending and claim, and the suggested next jobs. Each is checked against the same queue with an empty inbox.
function laneFixture(t) {
  const root=mkdtempSync(path.join(os.tmpdir(),'dalan-lane-inbox-'));
  let now=Date.parse('2026-12-15T15:00:00Z');
  const identity={issuer:'https://fixture.invalid',subject:'fixture-worker',client_id:'client-worker'};
  const workers=parseWorkers({workers:{[worker]:{connections:[identity]}}});
  const store=new Store(path.join(root,'store.db'),{now:()=>now,workers,capacity:1});
  t.after(()=>{ store.db.close(); rmSync(root,{recursive:true,force:true}); });
  store.subscribe('fixture-sub','http://127.0.0.1:1/hook','fixture-signing-value',new Date(now+3600_000).toISOString(),identity.subject,worker,identity);
  const submit=(id,callerWaiting=false)=>store.submit(payload(id),{mode:'none'},'','owner',false,null,'normal',null,payload(id),null,worker,null,'none',
    ...Array(10).fill(null),callerWaiting);
  const fill=(n=60)=>{ for(let i=0;i<n;i++) store.tell(`inbox note ${i}`,worker); };
  const reservations=()=>store.db.prepare('SELECT request_id FROM admission_reservations').all().map(r=>r.request_id);
  return {store,submit,fill,reservations,subject:identity.subject,advance:ms=>{now+=ms;}};
}

test('a worker with a full inbox still gets an admission reservation for a waiting caller',t=>{
  const {store,submit,fill,reservations}=laneFixture(t);
  fill();
  assert.equal(store.listPending(worker).filter(x=>x.kind==='assignment').length,0,'fixture: the plain first page is all inbox messages');
  submit('waiting-caller',true);
  assert.deepEqual(reservations(),['waiting-caller'],'the lane is held for the job, as it is with an empty inbox');
});

test('lane hints count the queue and name the reserved job when the inbox fills the first page',t=>{
  const {store,submit,fill,subject}=laneFixture(t);
  submit('held',true);
  submit('next-1');
  submit('next-2');
  const empty=store.laneState(subject,worker,8,1);
  assert.equal(empty.queued,3);
  assert.equal(empty.reserved_request_id,'held');
  fill();
  assert.deepEqual(store.laneState(subject,worker,8,1),empty,'sixty inbox messages change nothing the lane hints say');
});

test('the suggested next jobs are the same with a full inbox as with an empty one',t=>{
  const {store,submit,fill,subject}=laneFixture(t);
  submit('held',true);
  submit('next-1');
  submit('next-2');
  const ids=reply=>(reply.next_queued??[]).map(x=>x.request_id);
  const reserved=store.laneState(subject,worker,8,1).reserved_request_id;
  const withReserve=()=>store.nextQueued(0,null,worker,{reservedId:reserved});
  const plain=()=>store.nextQueued(2,null,worker);
  const reserveEmpty=withReserve(),plainEmpty=plain();
  assert.deepEqual(ids(reserveEmpty),['held'],'fixture: the reserved lane suggests the held job');
  assert.ok(ids(plainEmpty).length>0,'fixture: a free lane suggests a job');
  fill();
  assert.deepEqual(withReserve(),reserveEmpty);
  assert.deepEqual(plain(),plainEmpty);
});
