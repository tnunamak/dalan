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
const { formatStatusSummary, formatStatusScreen } = await import('./status-summary.mjs');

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

test('old claimable work is not a confirmed stall without continuous evidence',t=>{
  const {store,submit,stall,advance}=fixture(t);
  submit('waiting-job');
  assert.equal(stall().state,'ok');
  advance(31*MIN);
  assert.equal(stall().state,'unknown');
  assert.equal(stall().reason,'insufficient_continuous_observation');
  assert.equal(stall().claimable_queued,1);
  const text=formatStatusSummary(store.status(),{home:'/fixture',now:T0+31*MIN});
  assert.match(text,/stall evidence unknown/);
});

const facts={eligible:{count:1,oldest:new Date(T0).toISOString()},freeLanes:5,now:T0+40*MIN,thresholdMs:30*MIN};
test('a stall starts no earlier than the continuous evidence and stops at the last observed sample',()=>{
  const coverage={state:'starved',start_ms:T0+5*MIN,end_ms:facts.now-2_000};
  const s=Store.workerStall({...facts,coverage,lastPollAt:new Date(T0+15*MIN).toISOString()});
  assert.equal(s.state,'stalled');
  assert.equal(s.reason,'polls_with_free_lanes_without_claiming');
  assert.equal(s.since,new Date(T0+5*MIN).toISOString());
  assert.equal(s.stalled_for_ms,35*MIN-2_000);
  assert.equal(Store.workerStall({...facts,coverage,lastClaimAt:new Date(T0+20*MIN).toISOString()}).state,'ok');
  for(const outdated of [{...coverage,end_ms:facts.now-11_000},{...coverage,state:'not_starved'},
      {...coverage,start_ms:facts.now-2_000},{...coverage,end_ms:facts.now+1}])
    assert.equal(Store.workerStall({...facts,coverage:outdated}).state,'unknown');
  assert.equal(Store.workerStall({...facts,coverage,freeLanes:null}).state,'unknown');
});

test('a dropped authenticated poll counts as a call but not a completed poll',t=>{
  const {store,advance}=fixture(t);
  store.recordWorkerCall(subject,'list_pending',worker,{completedPoll:false});
  const get=()=>store.db.prepare('SELECT last_call_at,last_list_pending_at FROM worker_activity WHERE worker=? AND subject=?').get(worker,subject);
  assert.equal(get().last_call_at,new Date(T0).toISOString());
  assert.equal(get().last_list_pending_at,null);
  advance(MIN);
  store.recordCompletedPoll(subject,worker);
  assert.equal(get().last_list_pending_at,new Date(T0+MIN).toISOString());
});

test('the stall threshold is configurable',t=>{
  const prior=process.env.DALAN_WORKER_STALL_MINUTES;
  t.after(()=>{ if(prior===undefined) delete process.env.DALAN_WORKER_STALL_MINUTES; else process.env.DALAN_WORKER_STALL_MINUTES=prior; });
  process.env.DALAN_WORKER_STALL_MINUTES='5';
  const {submit,stall,advance}=fixture(t);
  submit('soon');
  advance(6*MIN);
  assert.equal(stall().state,'unknown');
  assert.equal(stall().threshold_ms,5*MIN);
  const limited=fixture(t,{workerStallMs:HOUR});
  limited.submit('later');
  limited.advance(40*MIN);
  assert.equal(limited.stall().state,'ok');
});

test('owner status names only long-unread messages when the worker has since asked for work', t => {
  const {store,advance}=fixture(t);
  const first=store.tell('First\nline\x07 '+ 'x'.repeat(120),worker);
  const acked=store.tell('acknowledged',worker);
  store.tell('different worker was away','away');
  advance(MIN);
  store.recordWorkerCall(subject,'list_pending',worker);
  store.ackMessage(acked.message_id,worker);
  advance(28*MIN);
  assert.deepEqual(store.ownerUnreadMessageWarnings(),[]);
  advance(MIN);
  const before=store.db.prepare('SELECT * FROM messages ORDER BY message_id').all();
  const items=store.ownerUnreadMessageWarnings();
  assert.deepEqual(items,[{message_id:first.message_id,worker,created_at:first.created_at,preview:('First line '+ 'x'.repeat(120)).slice(0,80)}]);
  assert.deepEqual(store.db.prepare('SELECT * FROM messages ORDER BY message_id').all(),before);
  const status={...store.status(),unread_worker_messages:items};
  for(const format of [formatStatusSummary,formatStatusScreen]) {
    const shown=format(status,{home:'/fixture',now:T0+30*MIN});
    assert.ok(shown.split('\n').some(line=>line.includes(worker)&&line.includes('First line')));
    assert.match(shown,/has not read your message of 30 min ago/);
    assert.equal((shown.match(/First line/g)??[]).length,1);
    const many=format({...status,unread_worker_messages:Array(7).fill(items[0])},{home:'/fixture',now:T0+30*MIN});
    // The full view keeps every message; the short screen says it once per worker, with the number.
    if(format===formatStatusSummary) assert.equal((many.match(/First line/g)??[]).length,7);
    else assert.match(many,/has not read 7 of your messages \(oldest 30 min ago\)/);
  }
});

test('owner tell receipt warns about still-unread messages including the new one', t => {
  const {store,advance}=fixture(t);
  const first=store.tell('older',worker);
  advance(MIN);
  const next=store.tell('newer',worker);
  assert.deepEqual(store.ownerTellReceipt(next).unread,{count:2,oldest_at:first.created_at});
  store.ackMessage(first.message_id,worker);
  assert.deepEqual(store.ownerTellReceipt(next).unread,{count:1,oldest_at:next.created_at});
  assert.equal(Object.hasOwn(store.getMessage(next.message_id,worker),'unread'),false,'worker receipt shape stays unchanged');
});

test('having claimed a job after a message also qualifies, without a completed poll', t => {
  const {store,submit,advance}=fixture(t);
  const first=store.tell('still waiting',worker);
  advance(MIN);
  submit('message-work');
  const grant=store.claim('message-work','fixture-claimant',subject,8,null,worker,'fixture-acq',60000);
  assert.ok(grant.claim_id);
  advance(29*MIN);
  assert.equal(store.ownerUnreadMessageWarnings()[0]?.message_id,first.message_id);
});
