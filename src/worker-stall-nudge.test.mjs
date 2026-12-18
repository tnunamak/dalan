import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// rel91 rows 2 and 3. Row 2: `dalan status` names a worker that leaves claimable work unclaimed. Row 3: repeated identical
// notices to one worker merge into one inbox row, and list_pending shows claimable jobs ahead of inbox messages.
process.env.DALAN_CONSUMER??='owner-digest';
await import('./test-support/fixture-consumer-preload.mjs');
const { Store } = await import('./store.mjs');
const { formatStatusSummary } = await import('./status-summary.mjs');

const subject='local-principal',worker='dot',MIN=60_000,HOUR=60*MIN;
const T0=Date.parse('2026-12-15T15:00:00Z');
const payload=id=>({schema_version:1,request_id:id,brief:`stall fixture ${id}`,inputs:[{github_repo:'tnunamak/faravan',base_sha:'9'.repeat(40)}],expected_output:'branch',execution_scope:'implementation'});

function fixture(t,limits={}) {
  const root=mkdtempSync(path.join(os.tmpdir(),'dalan-stall-nudge-'));
  let now=T0;
  const store=new Store(path.join(root,'store.db'),{now:()=>now,capacity:8,limits:{intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:3*HOUR,laneCapacity:8,rewakeMs:90_000,rewakeWindowMs:2*HOUR,breakSilenceMs:20*MIN,breakProbeMs:30*MIN,fairRequeue:true,...limits}});
  t.after(()=>{ store.db.close(); rmSync(root,{recursive:true,force:true}); });
  const submit=id=>store.submit(payload(id),{mode:'none'},'','owner',false,null,'normal',null,payload(id),null,worker);
  const stall=()=>store.status().by_worker[worker].stall;
  return {store,submit,stall,advance:ms=>{now+=ms;},now:()=>now};
}
const pending=store=>store.db.prepare("SELECT count(*) n FROM messages WHERE status='pending'").get().n;

test('92 identical unacknowledged nudges to one worker are one inbox message with a count',t=>{
  const {store,advance,now}=fixture(t);
  const first=store.tell('jobs are queued',worker);
  let last;
  for(let i=1;i<92;i++) { advance(MIN); last=store.tell('jobs are queued',worker); }
  assert.equal(pending(store),1,'one pending row, not 92');
  assert.equal(last.message_id,first.message_id,'the repeat names the existing message');
  assert.equal(last.coalesced,true);
  assert.equal(last.told_count,92);
  const listed=store.listMessages(worker);
  assert.equal(listed.length,1);
  assert.equal(listed[0].told_count,92,'the inbox shows how often it was told');
  assert.equal(listed[0].last_told_at,new Date(now()).toISOString(),'and when it was last told');
  assert.equal(listed[0].created_at,first.created_at,'the first tell keeps its place');
  assert.equal(store.getMessage(first.message_id,worker).told_count,92);
});

test('different text or an acknowledged notice is not merged',t=>{
  const {store}=fixture(t);
  const a=store.tell('jobs are queued',worker);
  const b=store.tell('jobs are queued, again',worker);
  assert.notEqual(a.message_id,b.message_id);
  assert.equal(store.listMessages(worker).every(m=>m.told_count===undefined),true,'a notice told once reads as before');
  store.ackMessage(a.message_id,worker);
  const c=store.tell('jobs are queued',worker);
  assert.notEqual(c.message_id,a.message_id,'an acknowledged notice is never reopened');
  assert.equal(c.coalesced,undefined);
  assert.equal(pending(store),2);
});

test('list_pending shows claimable jobs ahead of a crowded inbox',t=>{
  const {store,submit,advance}=fixture(t);
  for(let i=0;i<60;i++) store.tell(`inbox note ${i}`,worker);
  for(const id of ['job-a','job-b','job-c']) { advance(MIN); submit(id); }
  const page=store.listPending(worker);
  assert.equal(page.length,50);
  assert.deepEqual(page.slice(0,3).map(x=>[x.kind,x.request_id]),[['assignment','job-a'],['assignment','job-b'],['assignment','job-c']]);
  assert.equal(page.slice(3).every(x=>x.kind==='message'),true,'the inbox follows the jobs');
});

test('status names a worker stalled after 30 minutes without a claim, with the reason and since-when',t=>{
  const {store,submit,stall,advance}=fixture(t);
  submit('waiting-job');
  assert.equal(stall().state,'ok','fixture: a fresh job is not a stall');
  advance(29*MIN);
  assert.equal(stall().state,'ok','under the 30-minute default');
  advance(2*MIN);
  const s=stall();
  assert.equal(s.state,'stalled');
  assert.equal(s.reason,'no_claims');
  assert.equal(s.since,new Date(T0).toISOString(),'since the job became claimable');
  assert.equal(s.stalled_for_ms,31*MIN);
  assert.equal(s.threshold_ms,30*MIN);
  assert.equal(s.claimable_queued,1);
  const text=formatStatusSummary(store.status(),{home:'/fixture',now:T0+31*MIN});
  assert.match(text,new RegExp(`Worker ${worker}: .*stalled 31 min, no claims, since 2026-12-15T15:00:00\\.000Z`),'the plain status line says it');
});

test('a worker that polls with free lanes and passes over claimable jobs is stalled for that reason',t=>{
  const {store,submit,stall,advance}=fixture(t);
  submit('passed-over');
  advance(20*MIN);
  const listed=store.listPending(worker);
  store.recordListed(listed,store.laneState(subject,worker,8,8).free_lanes,worker,true);
  store.recordWorkerCall(subject,'list_pending',worker);
  advance(15*MIN);
  const s=stall();
  assert.equal(s.state,'stalled');
  assert.equal(s.reason,'polls_with_free_lanes_without_claiming');
  assert.ok(s.last_list_pending_at,'the poll it made is shown');
});

test('a recent claim clears the stall even with more work queued',t=>{
  const {store,submit,stall,advance}=fixture(t);
  submit('first');
  submit('second');
  advance(40*MIN);
  assert.equal(stall().state,'stalled');
  store.claim('first','dot',subject,8);
  assert.equal(stall().state,'ok','since moves to the latest claim');
  advance(31*MIN);
  assert.equal(stall().state,'stalled','until that claim is older than the threshold too');
});

test('the stall threshold is configurable',t=>{
  const prior=process.env.DALAN_WORKER_STALL_MINUTES;
  t.after(()=>{ if(prior===undefined) delete process.env.DALAN_WORKER_STALL_MINUTES; else process.env.DALAN_WORKER_STALL_MINUTES=prior; });
  process.env.DALAN_WORKER_STALL_MINUTES='5';
  const {submit,stall,advance}=fixture(t);
  submit('soon');
  advance(6*MIN);
  assert.equal(stall().state,'stalled','DALAN_WORKER_STALL_MINUTES=5');
  assert.equal(stall().threshold_ms,5*MIN);
  const limited=fixture(t,{workerStallMs:HOUR});
  limited.submit('later');
  limited.advance(40*MIN);
  assert.equal(limited.stall().state,'ok','limits.workerStallMs takes precedence');
});
