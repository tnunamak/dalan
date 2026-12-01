import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {buildInbox,formatInbox} from '../src/inbox.mjs';
import {formatStatusSummary} from '../src/status-summary.mjs';
import {createT3Destination} from '../src/destinations/t3.mjs';

const MINUTE=60_000;
const none={mode:'none'};
const t3={mode:'t3',threadId:'thread-fixture'};
const payload=(request_id,brief='fixture job')=>({schema_version:1,request_id,brief,inputs:[],expected_output:'report',execution_scope:'read-only'});

function fixture(t,{limits={},capacity=6}={}) {
  let now=Date.parse('2026-11-26T12:00:00Z');
  const store=new Store(':memory:',{now:()=>now,limits:{leaseMs:600_000,...limits},capacity,backgroundMaxInFlight:6,resumeIdleMs:1});
  t.after(()=>store.db.close());
  return {store,advance:ms=>{now+=ms;}};
}

const heldNotification=(store,id,kind,reason)=>{
  const notice='held-'+id;
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at,state) VALUES(?,?,?,?,'sending')").run(notice,kind,id,store.stamp());
  store.holdDelivery(notice,reason);
  return notice;
};

test('F-11a99006 a question refreshes the heartbeat and claim activity does not postpone progress',t=>{
  const {store,advance}=fixture(t,{limits:{workerHeartbeatMs:{dot:120_000},leaseMs:600_000}});
  const id='heartbeat-fixture';
  store.submit(payload(id),none,null,'owner');
  const claim=store.claim(id,'fixture');
  assert.match(claim.request_action,/Send progress by/i);
  advance(MINUTE);
  const question=store.askQuestion(id,claim.claim_id,'Q','Which branch?');
  assert.equal(question.progress_due_at,new Date(store.nowMs()+120_000).toISOString());
  advance(MINUTE);
  store.refreshClaimActivity(id,claim.claim_id);
  assert.equal(store.workerGetHeartbeat(store.get(id),'dot','local-principal').progress_due_at,question.progress_due_at);
});

test('F-303012e0 finished and cancelled watches leave the held queue, and a new hold resurfaces an old result',t=>{
  const {store,advance}=fixture(t);
  for (const id of ['finish-watch','cancel-watch']) {
    store.submit(payload(id),t3,'env','owner');
    const claim=store.claim(id,'fixture');
    const notice=heldNotification(store,id,'watch','thread held: latest run interrupted');
    if(id==='finish-watch') store.finish(id,claim.claim_id,'completed','done','report');
    else store.cancel(id);
    assert.equal(store.ownerInbox(id).held_wake,null);
    assert.ok(!store.heldDeliveries().some(row=>row.id===notice));
    // Reproduce the quiet rows left in databases created before the fix.
    store.db.prepare("UPDATE notifications SET state='quiet' WHERE id=?").run(notice);
    assert.equal(store.ownerInbox(id).held_wake,null);
    assert.ok(!store.heldDeliveries().some(row=>row.id===notice));
    assert.equal(store.status().held_wakes,0);
  }

  advance(2*MINUTE);
  const id='finish-watch';
  const result=store.db.prepare("SELECT id FROM notifications WHERE request_id=? AND kind='t3'").get(id);
  store.holdDelivery(result.id,'thread held: latest run interrupted');
  const inbox=buildInbox([{request_id:id,status:'finished',inbox:store.ownerInbox(id)}],'all',{cutoff:store.nowMs()-MINUTE});
  assert.equal(inbox.items[0]?.group,'finished_unread');
  assert.equal(inbox.items[0]?.updated_at,store.stamp());
});

test('F-31b2367b a waiting question and the resume note do not count as work started',t=>{
  const {store,advance}=fixture(t,{limits:{leaseMs:MINUTE}});
  const id='question-before-work';
  store.submit(payload(id),none,null,'owner');
  const first=store.claim(id,'fixture');
  store.askQuestion(id,first.claim_id,'Q','Which branch?');
  advance(MINUTE);
  const second=store.claim(id,'fixture');
  assert.equal(second.epoch,2);
  assert.equal(store.admissionEvidence('dot','read-only').started.n,0);
  store.progress(id,second.claim_id,'Started checking the branch');
  assert.equal(store.admissionEvidence('dot','read-only').started.n,1);
});

test('F-37590002 aggregate status and the inbox describe a held wake without guessing that a parent stopped',t=>{
  const {store}=fixture(t);
  const id='wake-generation';
  store.submit(payload(id),t3,'env','owner');
  heldNotification(store,id,'break','parent thread or environment changed since submit');
  const status=formatStatusSummary(store.status(),{home:'/fixture'});
  assert.match(status,/1 held wake/);
  assert.doesNotMatch(status,/the parent thread stopped/);
  const inbox=buildInbox([{request_id:id,status:'queued',inbox:store.ownerInbox(id)}],'all');
  assert.doesNotMatch(formatInbox(inbox),/it sends when the parent runs again/);
});

test('F-55a649b4 a resumable lease does not take a fresh-job suggestion',t=>{
  const {store,advance}=fixture(t,{limits:{leaseMs:MINUTE}});
  const id='resumable-job';
  store.submit(payload(id),none,null,'owner');
  store.claim(id,'fixture');
  advance(MINUTE);
  store.submit(payload('fresh-job'),none,null,'owner');
  assert.equal(store.listPending().find(row=>row.request_id===id)?.resume,true);
  assert.equal(store.nextQueued(1).next_queued[0]?.request_id,'fresh-job');
});

test('F-b3fe35c7 capacity reports filler room and a clamped reserve, while exact retries keep their grant',t=>{
  const {store,advance}=fixture(t,{capacity:2,limits:{laneCapacity:2,leaseMs:MINUTE,workerCallerReserve:{dot:2}}});
  for (const id of ['filler-first','filler-second']) store.submit(payload(id),none,null,'owner');
  const grant=id=>store.claim(id,'fixture','local-principal',2,null,'dot','fixture-run');
  const first=grant('filler-first');
  assert.throws(()=>grant('filler-second'),/caller reserve/);
  assert.equal(grant('filler-first').claim_id,first.claim_id);
  const lane=store.laneState('local-principal');
  const {capacity}=store.status().by_worker.dot;
  assert.equal(lane.free_lanes,1);
  assert.equal(lane.free_lanes_for_filler,0);
  assert.equal(capacity.caller_reserve_requested,2);
  assert.equal(capacity.caller_reserve,1);

  advance(MINUTE);
  const second=grant('filler-second');
  assert.throws(()=>store.resume('filler-first'),/caller reserve/);
  assert.throws(()=>store.claim('filler-first','other','local-principal',2,null,'dot','other-run'),/caller reserve/);
  store.finish('filler-second',second.claim_id,'completed','done','report');
  assert.equal(store.resume('filler-first').epoch,2);
});

test('F-b9496491 dispatch shows principal lanes and restarts queue age on requeue, excluding usage breaks',t=>{
  const {store,advance}=fixture(t,{capacity:2,limits:{laneCapacity:2,leaseMs:MINUTE}});
  const expiry=new Date(store.nowMs()+3_600_000).toISOString();
  store.subscribe('sub-a','http://127.0.0.1/a','fixture-secret',expiry,'subject-a');
  store.subscribe('sub-b','http://127.0.0.1/b','fixture-secret',expiry,'subject-b');
  const id='requeued-job';
  store.submit(payload(id),none,null,'owner');
  store.claim(id,'fixture');
  advance(10*MINUTE);
  store.abandon(id,{actor:'operator'});
  advance(MINUTE);
  store.setBreak('usage limit');
  advance(2*MINUTE);
  const evidence=store.status();
  const dispatch=evidence.dispatch.by_worker.dot;
  assert.equal(dispatch.oldest_unclaimed_request_id,id);
  assert.equal(dispatch.oldest_unclaimed_age_ms,MINUTE);
  assert.deepEqual(dispatch.by_principal,evidence.by_worker.dot.capacity.by_principal);
  assert.equal(dispatch.by_principal['subject-a'].free_lanes,2);
});

test('F-c852ac9d correction leaves the prior job running and refuses an identical unversioned job',t=>{
  const {store}=fixture(t);
  const prior='original-job';
  store.submit(payload(prior),none,null,'owner');
  store.claim(prior,'fixture');
  const revise=(row,meta=null)=>store.submit(row,none,null,'owner2',false,null,'normal',meta,row,
    null,undefined,null,'host',null,null,null,null,null,null,null,null,{prior_id:prior,prior_token:'owner'});
  assert.throws(()=>revise(payload('identical-job')),/revises_same_revision/);
  revise(payload('corrected-job','changed instructions'));
  const original=store.get(prior);
  assert.equal(original.status,'claimed');
  assert.match(original.owner_notes[0].text,/remains open/);
  assert.doesNotMatch(original.owner_notes[0].text,/stop work/i);
});

test('F-dbac78ab hold reasons and lifecycle evidence survive owner reads, including pull-queue withdrawals',t=>{
  const {store}=fixture(t);
  const id='event-fixture';
  store.submit(payload(id),t3,'env','owner');
  const notice=heldNotification(store,id,'break','thread held: latest run status "other" is not recognized');
  assert.equal(store.ownerInbox(id).held_wake.reason,'parent_status_unknown');
  store.recordControl(id,'interrupt_foreground',{scope:'run:fixture',confirmed:true});
  const controlled=store.get(id).lifecycle_events.filter(row=>row.scope);
  assert.deepEqual(controlled.map(row=>[row.scope,row.outcome]),[['wake:'+notice,'unknown'],['run:fixture','confirmed']]);
  store.db.prepare("UPDATE notifications SET held_kind='break',state='pending' WHERE id=?").run(notice);
  const legacy='legacy-hold';
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at,held_kind) VALUES(?,'wait',?,?,'t3')").run(legacy,id,'2026-11-26T11:55:00.000Z');
  assert.equal(store.ownerInbox(id).held_wake.reason,'unknown');

  for(const cancel of ['cancel','cancelIfQueued']) {
    const row=payload('policy-'+cancel);
    store.pullQueue.submit(row,row,{delivery:none,priority:'normal'},{deadline_at:'2026-11-27T00:00:00Z'},{},'owner');
    assert.equal(store[cancel](row.request_id).status,'cancelled');
    if(cancel==='cancel') store.cancel(row.request_id);
    const events=store.get(row.request_id).lifecycle_events.filter(event=>event.type==='withdraw_work');
    assert.deepEqual(events.map(event=>[event.scope,event.outcome]),[['job:'+row.request_id,'done']]);
  }
});

test('F-e4c3884f queue rank identifies a background subject separately from the superseded job',t=>{
  const {store}=fixture(t);
  const add=id=>store.submit(payload(id),none,null,'owner',false,null,'background');
  add('oldest-background');
  add('earlier-background');
  add('between-background');
  add('subject-background');
  add('later-background');
  const options={supersededId:'earlier-background',subjectId:'subject-background'};
  assert.equal(store.admissionAnswer('dot','read-only','background',options).ahead.count,2);
});

for(const change of ['answer','expiry']) test('F-ef48b7da a held question is suppressed if its '+change+' arrives during inspection',async t=>{
  const {store,advance}=fixture(t,{limits:{leaseMs:MINUTE}});
  const id='question-delivery';
  store.submit(payload(id),t3,'env','owner');
  const claim=store.claim(id,'fixture');
  store.askQuestion(id,claim.claim_id,'Q','Which branch?');
  const {id:notice}=store.db.prepare("SELECT id FROM notifications WHERE request_id=? AND kind='blocker'").get(id);
  store.holdDelivery(notice,'thread held: latest run interrupted');
  assert.equal(store.releaseHeld(notice),true);
  const item=store.startAttempt(notice,null);
  let inspections=0,sends=0;
  const destination=createT3Destination({store,env:{},quiet:()=>null,callT3:async()=>{sends++;},inspectThread:async()=>{
    if(++inspections===2) {
      if(change==='answer') store.answerQuestion(id,'Q','Main');
      else advance(MINUTE);
    }
    return {state:'active'};
  }});
  const result=await destination.send(item,{started:item});
  assert.equal(result.state,'suppressed');
  assert.equal(sends,0);
});
