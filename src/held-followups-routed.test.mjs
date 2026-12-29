import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { migrateHeldFollowups, priorOutcome, dueFollowups, mayRun, submitAfter, assertHeldRetryContent, deferHeldFollowup, followup503Code,refusalWords,startWaitsFor, followupDeferralLog, heldView } from './held-followups.mjs';
import { migratePullQueue } from './pull-queue.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

test('a refusal of Dalan as a whole waits a short time that does not grow, and forgets no earlier refusal of the job itself',t=>{
  const {db,addOrder}=fixture(t);addOrder('a-first',now-1);
  let clock=now;
  const store={db,nowMs:()=>clock,transaction:fn=>fn()}, again=code=>{const wait=deferHeldFollowup(store,'after-a-first',code);clock+=wait.delayMs;return wait.delayMs;};
  assert.deepEqual([1,2,3].map(()=>again('service_unavailable')),[30000,60000,120000]);
  for(const code of ['bridge_quiescing','service_updating','recovery_point_unverified','repository_download'])
    for(let i=0;i<20;i++)assert.equal(again(code),15000,code);
  assert.deepEqual(dueFollowups(db,20,clock).map(r=>r.request_id),['after-a-first'],'it is tried again within 15 seconds');
  assert.equal(again('service_unavailable'),240000);
});

test('a general 503 deferral leaves later due jobs available, and is durable until the retry time',t=>{
  const {db,addOrder}=fixture(t);
  for(const id of ['a-first','b-second','c-third']) addOrder(id,now-1000);
  const store={db,transaction:fn=>fn(),nowMs:()=>now};
  assert.equal(followup503Code({status:503,body:{diagnostic_code:'confined_workspace_unavailable'}}),'confined_workspace_unavailable');
  assert.equal(followup503Code({status:503,body:{code:'bridge_quiescing'}}),'bridge_quiescing');
  assert.equal(followup503Code({status:503,body:{error:'not now'}}),'service_unavailable');
  assert.equal(followup503Code({status:503,body:{code:'DOT_BRIDGE_INFRASTRUCTURE',repository_download:{}}}),'repository_download','a running first download is no refusal');
  assert.equal(followup503Code({status:503,body:{}}),'service_unavailable');
  assert.deepEqual(dueFollowups(db,1,now).map(r=>r.prior_id),['a-first']);
  const wait=deferHeldFollowup(store,'after-a-first','service_unavailable');
  assert.deepEqual(wait,{refusals:1,delayMs:30000,retryAt:new Date(now+30000).toISOString(),code:'service_unavailable'});
  // The two jobs behind the refused one are due in the same turn.
  assert.deepEqual(dueFollowups(db,2,now).map(r=>r.prior_id),['b-second','c-third']);
  assert.deepEqual(dueFollowups(db,1,now+29999).map(r=>r.prior_id),['b-second']);
  assert.deepEqual(dueFollowups(db,1,now+30000).map(r=>r.prior_id),['a-first']);
  // dalan get says what it waits for and why it has not started.
  assert.deepEqual(heldView(db,'after-a-first').waiting_for,'a-first');
  assert.deepEqual(heldView(db,'after-a-first').start_refused,
    {code:'service_unavailable',refusals:1,retry_at:new Date(now+30000).toISOString()});
});

test('ten refusals grow the pause, the eleventh try can start, and a refusal for ever is tried every five minutes',t=>{
  const {db,addOrder}=fixture(t);
  addOrder('a-first',now-1000);
  let clock=now;
  const store={db,transaction:fn=>fn(),nowMs:()=>clock};
  const delays=[];
  for(let i=0;i<10;i++){
    const wait=deferHeldFollowup(store,'after-a-first','service_unavailable');
    delays.push(wait.delayMs);
    assert.deepEqual(dueFollowups(db,1,clock),[]);
    clock+=wait.delayMs;
    assert.deepEqual(dueFollowups(db,1,clock).map(r=>r.prior_id),['a-first']);
  }
  assert.deepEqual(delays,[30000,60000,120000,240000,300000,300000,300000,300000,300000,300000]);
  assert.equal(heldView(db,'after-a-first').start_refused.refusals,10);
  // Refused for ever: still held, never thrown away, pause stays five minutes.
  for(let i=0;i<5;i++){ clock+=300000; assert.equal(deferHeldFollowup(store,'after-a-first','service_unavailable').delayMs,300000); }
  assert.equal(heldView(db,'after-a-first').status,'held');
  assert.equal(heldView(db,'after-a-first').start_refused.refusals,15);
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

test('a restart in the middle of the wait keeps the pause and the refusal count',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'held-wait-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'bridge.db');
  let db=new DatabaseSync(file);
  db.exec('CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT,target_worker TEXT); CREATE TABLE reports(request_id TEXT PRIMARY KEY,outcome TEXT)');
  migrateHeldFollowups(db); migratePullQueue(db);
  db.prepare('INSERT INTO assignments(request_id,status,target_worker) VALUES (?,?,?)').run('prior-job','finished','dot');
  db.prepare('INSERT INTO reports(request_id,outcome) VALUES (?,?)').run('prior-job','completed');
  db.prepare(`INSERT INTO held_followups(request_id,prior_id,owner_hash,submit_body,pass_result,on_failure,state,created_at)
    VALUES ('next-job','prior-job','fixture-owner','{}',0,'run','held','2026-12-14T00:00:00Z')`).run();
  const store={db,transaction:fn=>fn(),nowMs:()=>now};
  deferHeldFollowup(store,'next-job','service_unavailable');
  deferHeldFollowup(store,'next-job','service_unavailable');
  db.close();
  // Restart: a fresh process reads the same row. The pause and count survive,
  // so the next refusal is the third and the owner alert key is unchanged.
  db=new DatabaseSync(file);
  t.after(()=>db.close());
  assert.deepEqual(heldView(db,'next-job').start_refused,
    {code:'service_unavailable',refusals:2,retry_at:new Date(now+60000).toISOString()});
  assert.deepEqual(dueFollowups(db,1,now+59999),[]);
  const store2={db,transaction:fn=>fn(),nowMs:()=>now+60000};
  assert.equal(deferHeldFollowup(store2,'next-job','service_unavailable').refusals,3);
});

test('a start is given up only for a known fault of the job or a chat that is gone',()=>{
  const waits=(status,body)=>startWaitsFor({status,body});
  assert.equal(waits(503,{code:'t3_metadata_timeout'}),'t3_metadata_timeout');
  assert.equal(waits(500,{error:'something broke'}),'service_unavailable');
  assert.equal(waits(429,{code:'rate_limited'}),'rate_limited');
  assert.equal(waits(409,{code:'successor_settlement_capacity_full',error:'no room'}),'successor_settlement_capacity_full');
  assert.equal(waits(400,{error:'worker queue is full (3 queued, in-flight cap 3)',code:'worker_queue_full'}),'queue_full');
  assert.equal(waits(400,{error:'background_capacity_full'}),'background_capacity_full');
  assert.equal(waits(409,{code:'admission_deferred',verdict:'defer',error:'deferred: paused'}),'admission_deferred');
  assert.equal(waits(400,{error:'clock_unverified: The bridge cannot bound the current time (boot_changed).'}),'clock_unverified');
  assert.equal(waits(400,{error:'delivery t3:... needs T3 Code, but the t3 command was not found on PATH'}),'start_refused');
  assert.equal(waits(400,{code:'w1_configuration_unverified',error:'settings cannot be read'}),'w1_configuration_unverified');
  assert.equal(waits(400,{code:'relationship_ended',error:'this worker was removed'}),'relationship_ended');
  assert.equal(waits(400,{error:'a refusal that nobody has seen before'}),'start_refused');
  assert.equal(waits(400,undefined),'start_refused');
  assert.equal(waits(400,{error:'invalid limits policy JSON'}),'start_refused');
  assert.equal(waits(400,{error:'invalid max_active_jobs: it is empty (null). Give it a value, or remove it from limits.json to use the default'}),'start_refused');
  assert.equal(waits(400,{error:'invalid assignment: must be a JSON object'}),null);
  assert.equal(waits(400,{error:'invalid sensitive scope override: x'}),null);
  assert.equal(waits(400,{error:'thread unavailable'}),null);
  assert.equal(waits(400,{error:'unknown scope path: src/gone.mjs'}),null);
  assert.equal(waits(400,{error:'valid_until has expired'}),null);
});

test('the alert about a waiting job says the code once, and why when the refusal says more',()=>{
  assert.equal(refusalWords('workers','workers: this one needs connections'),'workers: this one needs connections');
  assert.equal(refusalWords('start_refused','base SHA cannot be fetched'),'start_refused: base SHA cannot be fetched');
  assert.equal(refusalWords('background_capacity_full','background_capacity_full'),'background_capacity_full');
  assert.equal(refusalWords('rate_limited',undefined),'rate_limited');
  assert.doesNotMatch(refusalWords('workers','workers: https://user:'+'hunter2pass@example.com/x'),/hunter2pass/);
});

test('the owner can recover the assignment of a refused follow-up without either token',async t=>{
  const {settle,refusedAssignment}=await import('./held-followups.mjs');
  const {db}=fixture(t);
  db.prepare("INSERT INTO assignments(request_id,status,target_worker) VALUES ('prior-job','queued','dot')").run();
  const store={db,stamp:()=>new Date(now).toISOString(),transaction:fn=>fn(),owner:()=>{},
    subscriptionCodec:{seal:value=>value,open:value=>value}};
  const assignment={schema_version:1,request_id:'next-job',brief:'Keep these words.',inputs:[],expected_output:'One report.',execution_scope:'read-only'};
  submitAfter(store,{assignment,owner_token:'fixture-owner',after:{prior_id:'prior-job',prior_token:'fixture-prior'}});
  settle(store,'next-job','cancelled','release_refused: invalid assignment');
  const saved=db.prepare("SELECT submit_body FROM held_followups WHERE request_id='next-job'").get().submit_body;
  assert.deepEqual(JSON.parse(saved),{assignment});
  assert.deepEqual(refusedAssignment(store,'next-job'),{assignment});
  assert.equal(heldView(db,'next-job').assignment,undefined,'receipt-only reads stay small');
});

test('different masked reasons reach the owner once each under the same refusal code',async()=>{
  const {followupAlertKey}=await import('./held-followups.mjs');
  const key=text=>followupAlertKey('next-job','start_refused',text);
  assert.match(key('a reason'),/^alert:followup_start_refused:next-job:[a-z0-9_]+$/);
  assert.notEqual(key('check the first setting'),key('check the second setting'));
  assert.equal(key('same reason'),key('same reason'));
  assert.doesNotMatch(key('private fixture words'),/private fixture words/);
  assert.equal(key('ghp_'+'a'.repeat(24)),key('ghp_'+'b'.repeat(24)));
});
