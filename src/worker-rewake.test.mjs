import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {parseWorkers} from './workers.mjs';

const connection='socket-fixture-connection', subject='fixture-subject', request='fixture_ordinary_job', sub='fixture-subscription';
const workers=parseWorkers({workers:{['dot']:{}}},{builtin:true,builtinConnectionIds:()=>[connection]});
function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'ordinary-rewake-')),file=join(home,'fixture.db');
  let now=Date.parse('2026-12-05T17:00:00.000Z'),live=true;
  const options={now:()=>now,workers,destinationProfile:()=>workers,connectionIsLive:id=>live&&id===connection};
  let store=new Store(file,options);
  t.after(()=>{store.db.close();rmSync(home,{recursive:true,force:true});});
  store.subscribe(sub,'https://inert-rewake.invalid/hook','synthetic-fixture-key',
    new Date(now+3600000).toISOString(),subject,'dot',{builtin:true,issuer:'fixture',connection_id:connection,connection:{worker:'dot'}});
  const p={schema_version:1,request_id:request,expected_output:'exact fixture',brief:'synthetic authorized caller work',inputs:[],execution_scope:'read-only'};
  const submit=id=>{
    const assignment={...p,request_id:id};
    store.submit(assignment,{mode:'none'},null,'fixture-owner',false,null,'normal',null,assignment,null,'dot','worker','worker',
      null,null,null,null,null,null,null,null,null,null,true);
  };
  submit(request);
  const list=(id=request)=>store.db.prepare("SELECT * FROM notifications WHERE kind='event' AND request_id=? ORDER BY rowid").all(id);
  const observe=(freeLanes,connectionId=connection)=>store.recordOrdinaryRewakeCapacity({worker:'dot',subject,connectionId,freeLanes,accepting:true});
  return {get store(){return store},tick:()=>store.reannounceQueued().announced, list, submit, observe, advance:ms=>{now+=ms;},
    closeReopen(){store.db.close();store=new Store(file,options);}, revoke(){live=false;}};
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
