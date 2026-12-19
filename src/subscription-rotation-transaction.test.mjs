import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';

function fixture(change) {
  let inTransaction=false, writes=[], current={worker:'dot'}, pending=0;
  const trace=[];
  const service={
    db:{prepare(sql) {
      if(sql.includes('SELECT * FROM subscriptions'))return {get(){trace.push(['identity',inTransaction]);return current;}};
      if(sql.includes('SELECT count(*) n FROM notifications'))return {get(){trace.push(['queue',inTransaction]);return {n:pending};}};
      if(sql.includes('UPDATE subscriptions SET rotation_blocked=1'))return {run(){writes.push(['blocked',inTransaction]);}};
      assert.fail('unexpected subscription mutation or query');
    }},
    subscriptionSecret:()=> 'previous fixture value',
    releaseSubscriptionReservation:()=> assert.fail('a blocked admission released the existing reservation'),
    transaction(fn) {
      inTransaction=true;
      if(change==='queued')pending=1;
      if(change==='identity')current={worker:'other'};
      const before=writes.slice();
      try {return fn();}
      catch(error) {writes=before;throw error;}
      finally {inTransaction=false;}
    },
  };
  const call=()=>Store.prototype.subscribe.call(service,'fixture','fixture-url','new fixture value','expiry');
  return {call,trace,writes:()=>writes};
}

test('rotation checks queue state under the write transaction and commits its refusal marker',()=>{
  const {call,trace,writes}=fixture('queued');
  assert.throws(call,{message:'signing_key_rotation_blocked',pending:1});
  assert.deepEqual(trace,[['identity',true],['queue',true]]);
  assert.deepEqual(writes(),[['blocked',true]]);
});

test('rotation checks the exact current subscription identity in the write transaction',()=>{
  const {call,trace,writes}=fixture('identity');
  assert.throws(call,{message:'subscription worker conflict'});
  assert.deepEqual(trace,[['identity',true]]);
  assert.deepEqual(writes(),[]);
});
