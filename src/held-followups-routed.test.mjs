import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { migrateHeldFollowups, priorOutcome, dueFollowups, mayRun, submitAfter, assertHeldRetryContent, deferHeldFollowup, localFollowup503, followupDeferralLog } from './held-followups.mjs';
import { migratePullQueue } from './pull-queue.mjs';

const now = Date.parse('2026-12-15T00:00:00Z');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT,target_worker TEXT); CREATE TABLE reports(request_id TEXT PRIMARY KEY,outcome TEXT); CREATE TABLE job_follows(request_id TEXT PRIMARY KEY,prior_id TEXT)');
  migrateHeldFollowups(db);
  migratePullQueue(db);
  const addOrder = (id, deadline, state = 'queued', child = null) => {
    db.prepare(`INSERT INTO policy_work_orders
      (work_order_id,request_id,intent_digest,owner_hash,payload,options,routing,approvals,created_at,priority,state,child_request_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run('order-' + id,id,'intent','fixture-owner','{}','{}',
      JSON.stringify({deadline_at:new Date(deadline).toISOString()}),'{}','2026-12-14T00:00:00Z','normal',state,child);
    db.prepare(`INSERT INTO held_followups(request_id,prior_id,owner_hash,submit_body,pass_result,on_failure,state,created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run('after-' + id,id,'fixture-owner','{}',0,'run','held','2026-12-14T00:00:00Z');
  };
  return {db,addOrder};
}

test('routing deadline and preallocation cancellation settle held predecessors like ordinary cancellation', t => {
  const {db,addOrder} = fixture(t);
  addOrder('waiting-job', now+1000);
  addOrder('expired-job', now);
  addOrder('cancelled-job', now+1000,'cancelled');
  assert.equal(priorOutcome(db,'waiting-job',now),null);
  assert.equal(priorOutcome(db,'expired-job',now),'cancelled');
  assert.equal(priorOutcome(db,'cancelled-job',now),'cancelled');
  const due = dueFollowups(db,20,now);
  assert.deepEqual(due.map(r=>r.prior_id),['cancelled-job','expired-job']);
  // Existing ordinary cancellation deliberately stops the chain, even with on_failure=run.
  for (const r of due) assert.equal(mayRun(r,priorOutcome(db,r.prior_id,now)),false);
});

test('an acquired routed predecessor always uses its actual assignment outcome',t=>{
  const {db,addOrder}=fixture(t);
  db.prepare('INSERT INTO assignments(request_id,status,target_worker) VALUES (?,?,?)').run('acquired-job','claimed','fern');
  addOrder('acquired-job',now-1000,'acquired','acquired-job');
  assert.equal(priorOutcome(db,'acquired-job',now),null);
  assert.deepEqual(dueFollowups(db,20,now),[]);
  db.prepare("UPDATE assignments SET status='finished' WHERE request_id='acquired-job'").run();
  db.prepare('INSERT INTO reports(request_id,outcome) VALUES (?,?)').run('acquired-job','failed');
  assert.equal(priorOutcome(db,'acquired-job',now),'failed');
  const due=dueFollowups(db,20,now);
  assert.equal(due.length,1);
  assert.equal(mayRun(due[0],priorOutcome(db,'acquired-job',now)),true);
});

test('a held assignment only duplicates its original retained content',t=>{
  const {db}=fixture(t);
  db.prepare('INSERT INTO assignments(request_id,status,target_worker) VALUES (?,?,?)').run('prior-job-1','queued','fern');
  const store={
    db, nowMs:()=>now, stamp:()=>new Date(now).toISOString(), owner:()=>({}),
    transaction: fn=>fn(),
    // Pure fixture codec; no real owner material or production key is involved.
    subscriptionCodec:{seal:value=>value,open:value=>value}
  };
  const body={
    assignment:{schema_version:1,request_id:'next-job-1',brief:'Choose a shade.',inputs:[],expected_output:'One report.',execution_scope:'read-only'},
    owner_token:'fresh-fixture-owner',
    worker:'dot',
    delivery:'none',
    after:{prior_id:'prior-job-1',prior_token:'fresh-fixture-prior',on_failure:'run'},
  };
  assert.equal(submitAfter(store,structuredClone(body)).duplicate,false);
  assert.equal(submitAfter(store,structuredClone(body)).duplicate,true);
  const {after,...plain}=body;
  assert.doesNotThrow(()=>assertHeldRetryContent(store,plain));
  assert.equal(submitAfter(store,{...structuredClone(body),consumer_waits:true,requester_thread:'fixture-thread',return_binding_reason:'fixture-note',producer:'fixture-producer'}).duplicate,true);
  assert.equal(submitAfter(store,{...structuredClone(body),review:false,meta:{source:null},background:undefined}).duplicate,true);
  assert.equal(submitAfter(store,{...structuredClone(body),delivery:'none',action:null}).duplicate,true);

  const {delivery,...defaultDelivery}=body;
  assert.equal(submitAfter(store,structuredClone(defaultDelivery)).duplicate,true);
  assert.throws(()=>assertHeldRetryContent(store,{...plain,assignment:{...plain.assignment,brief:'Different.'}}),/request_id conflict/);
  for(const edited of [
    {...body,assignment:{...body.assignment,brief:'Choose an animal.'}},
    {...body,worker:'other'},
    {...body,delivery:'t3:fixture'},
    {...body,after:{...body.after,on_failure:'cancel'}},
    {...body,after:{...body.after,pass_result:true}},
  ]) assert.throws(()=>submitAfter(store,structuredClone(edited)),/request_id conflict/);
  assert.equal(submitAfter(store,structuredClone(body)).duplicate,true);
});

test('a local deferral leaves later due jobs available, and is durable until the retry time',t=>{
  const {db,addOrder}=fixture(t);
  for(const id of ['a-first','b-second','c-third']) addOrder(id,now-1000);
  const store={db,transaction:fn=>fn(),nowMs:()=>now};
  assert.equal(localFollowup503({status:503,body:{diagnostic_code:'confined_workspace_unavailable'}}),true);
  assert.equal(localFollowup503({status:503,body:{code:'t3_metadata_timeout'}}),true);
  for(const code of ['bridge_quiescing','recovery_point_unverified','unknown']) {
    assert.equal(localFollowup503({status:503,body:{code}}),false);
  }
  assert.equal(localFollowup503({status:400,body:{code:'t3_metadata_timeout'}}),false);
  assert.deepEqual(dueFollowups(db,1,now).map(r=>r.prior_id),['a-first']);
  deferHeldFollowup(store,'after-a-first');
  assert.deepEqual(dueFollowups(db,2,now).map(r=>r.prior_id),['b-second','c-third']);
  assert.deepEqual(dueFollowups(db,1,now+29999).map(r=>r.prior_id),['b-second']);
  assert.deepEqual(dueFollowups(db,1,now+30000).map(r=>r.prior_id),['a-first']);
});

test('deferral logs first reason, changes, and hourly repeats, never every retry',()=>{
  let clock=now;
  const logs=followupDeferralLog({now:()=>clock});
  assert.equal(logs.shouldLog('a','temporary'),true);
  for(let i=0;i<119;i++){clock+=30000;assert.equal(logs.shouldLog('a','temporary'),false);}
  clock=now+3600000;
  assert.equal(logs.shouldLog('a','temporary'),true);
  assert.equal(logs.shouldLog('a','different'),true);
  assert.equal(logs.shouldLog('b','temporary'),true);
  logs.sweep(id=>id==='b');
  assert.equal(logs.shouldLog('a','different'),true);
  assert.equal(logs.shouldLog('b','temporary'),false);
  logs.forget('b');
  assert.equal(logs.shouldLog('b','temporary'),true);
});
