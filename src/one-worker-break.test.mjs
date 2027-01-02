// A break inferred from one silent worker stands at that worker, never at the whole bridge. The other workers stay in use.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {parseWorkers} from './workers.mjs';
import {explainStatus} from './status-evidence.mjs';
import {boundedReadResult} from './requester-read-cap.mjs';
import {bridgeRefusal,unnamedWorkerRefusal} from './acp-bridge.mjs';

const MIN=60_000, NONE={active:false,since:null,reason:null,source:null,duration_ms:null};
const connection=worker=>({issuer:'inert',subject:worker+'_subject',client_id:'fixture'});
const assignment=request_id=>({schema_version:1,request_id,brief:'Inert break input',inputs:[],execution_scope:'read-only',expected_output:'one observation'});

// The default worker had a job offered, then made no call for an hour. The other worker asks for jobs all the time.
function oneSilent(t) {
  let now=Date.parse('2026-12-05T00:00:00.000Z');
  const workers=parseWorkers({workers:Object.fromEntries(['dot','lark'].map(name=>[name,{connections:[connection(name)]}])),default_execution:'none'});
  const store=new Store(':memory:',{workers,now:()=>now});
  t.after(()=>store.db.close());
  for(const name of ['dot','lark']) {
    store.subscribe('sub_'+name,'https://fixture.invalid/hook','inert fixture secret',new Date(now+600*MIN).toISOString(),connection(name).subject,name,connection(name));
    store.submit(assignment('break_fixture_'+name),{mode:'none'},null,'fixture owner',false,null,'normal',null,assignment('break_fixture_'+name),null,name);
    store.recordWorkerCall(connection(name).subject,'list_pending',name);
  }
  const since=store.stamp();
  now+=MIN; store.eventResult('sub_dot',200);
  now+=60*MIN; store.recordWorkerCall(connection('lark').subject,'list_pending','lark');
  return {store,since};
}

test('an inferred break is reported at the silent worker and not for the whole bridge',t=>{
  const {store,since}=oneSilent(t);
  assert.equal(store.inferBreak()?.source,'inferred','the fixture must infer a break');
  const status=store.status();
  assert.deepEqual(status.worker_break,NONE,'the whole bridge is not on a break');
  const own=status.by_worker.dot.worker_break;
  assert.deepEqual([own?.active,own?.source,own?.since,own?.holds_jobs],[true,'inferred',since,false]);
  assert.match(own.reason,/^inferred: no worker tool call/);
  assert.equal(status.by_worker.lark.worker_break,undefined,'the working worker has no break');

  const line=explainStatus(status);
  assert.ok(line.includes(` worker_break/${'dot'}=since:${since}(inferred,holds no jobs)`),line);
  assert.ok(!line.includes(' worker_break=')&&!line.includes('worker_break/lark'),line);

  // The short status that the tools give keeps the name and says that it is a guess.
  const short=boundedReadResult({...JSON.parse(JSON.stringify(status)),filler:Array(400).fill('x'.repeat(200))},4_000,'next',{status:true});
  assert.deepEqual(short.worker_break,NONE);
  assert.deepEqual(short.by_worker.dot.worker_break,{active:true,source:'inferred',since,holds_jobs:false});
  assert.equal(short.by_worker.lark.worker_break,undefined);

  // It is a guess, so it refuses no job, neither for that worker nor for the other one.
  for(const name of ['dot','lark']) assert.equal(bridgeRefusal(status,5,name),null);
  assert.match(unnamedWorkerRefusal(status),/available workers: \w+, lark/);
  assert.equal(store.holdingBreak('dot'),null);
});

test('an inferred break does not hide that the worker leaves jobs lying',t=>{
  const {store}=oneSilent(t);
  const before=store.status().by_worker.dot.stall.state;
  store.inferBreak();
  assert.notEqual(before,'ok','the fixture has a job lying');
  assert.equal(store.status().by_worker.dot.stall.state,before);
});

test('a break set by the owner stays where it was, now with the worker name',t=>{
  const {store}=oneSilent(t);
  store.inferBreak();
  const set=store.setBreak('account limit'), status=store.status();
  assert.deepEqual(status.worker_break,{...set,worker:'dot'});
  assert.deepEqual(status.by_worker.dot.worker_break,{active:true,source:'owner',since:set.since,until:null,until_source:null});
  assert.equal(status.by_worker.lark.worker_break,undefined);
  const line=explainStatus(status);
  assert.ok(line.includes(` worker_break=since:${set.since}(owner)`)&&!line.includes('worker_break/'),line);

  store.clearBreak(); store.setBreak('account limit',null,undefined,'lark');
  const other=store.status();
  assert.deepEqual(other.worker_break,NONE);
  assert.equal(other.by_worker.lark.worker_break.source,'owner');
  assert.match(explainStatus(other),/ worker_break\/lark=since:\S+\(owner\)/);
});
