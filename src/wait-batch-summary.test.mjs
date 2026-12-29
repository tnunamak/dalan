import assert from 'node:assert/strict';
import test from 'node:test';
import {summarizeWaitResults} from './wait-batch-summary.mjs';
const row=(id,status)=>({id,result:{request_id:id,status,summary:'Synthetic result'}});
test('finished results keep input order and exact payloads',()=>{
  const input=[row('c','finished'),row('a','finished'),row('b','finished')];
  const result=summarizeWaitResults(input);
  assert.equal(result.status,'finished');
  assert.deepEqual(result.jobs,input.map(x=>x.result));
  assert.deepEqual(result.open,[]);
  assert.equal(result.exitCode,0);
});
test('question wins over open waits and preserves pending ids',()=>{
  const result=summarizeWaitResults([row('one','finished'),row('two','question'),row('three','timeout')]);
  assert.equal(result.status,'question');
  assert.deepEqual(result.open,['two','three']);
  assert.equal(result.exitCode,3);
});
test('urgency order distinguishes pending, worker break and cancellation',()=>{
  assert.equal(summarizeWaitResults([row('a','worker_break'),row('b','timeout')]).exitCode,124);
  assert.deepEqual(summarizeWaitResults([row('a','worker_break'),row('b','finished'),row('c','blocker'),row('d','cancelled')]).open,['a','c']);
  assert.equal(summarizeWaitResults([row('a','cancelled'),row('b','worker_break')]).exitCode,5);
  assert.equal(summarizeWaitResults([row('a','finished'),row('b','cancelled')]).exitCode,4);
  assert.equal(summarizeWaitResults([row('a','blocker'),row('b','timeout')]).exitCode,3);
});
test('reject malformed or duplicate result identities without reading anything',()=>{
  assert.throws(()=>summarizeWaitResults([]),/one to twenty/);
  assert.throws(()=>summarizeWaitResults([row('a','finished'),row('a','timeout')]),/distinct/);
  assert.throws(()=>summarizeWaitResults([row('a','unknown')]),/recognized state/);
});
