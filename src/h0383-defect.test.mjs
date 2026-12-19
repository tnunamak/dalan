import assert from 'node:assert/strict';
import test from 'node:test';
import { AsStore } from './as-store.mjs';
import { Store } from './store.mjs';

function reservation(t) {
  let wall=Date.parse('2030-01-01T00:00:00Z'), inCommit=false;
  const expires=wall, mono=20_000, calls=[];
  const authority=new Store(':memory:',{now:()=>wall,wallNow:()=>wall,elapsedNow:()=>mono,bootId:'fixture-boot'});
  t.after(()=>authority.db.close());
  assert.equal(authority.settlement.drain().status,'verified');
  const store={
    assertClock(what) {
      assert.equal(inCommit,true,'the clock check belongs inside the commit transaction');
      assert.equal(what,'approves no pairing');
      calls.push('clock');
      authority.assertTrustedClock();
    },
    now() { calls.push('wall'); return wall; },
    tx(operation) { inCommit=true;try { return operation(); } finally { inCommit=false; } },
    db:{
      prepare(sql) {
        if(sql.includes('FROM pairings')) { calls.push('reservation'); return {get:()=>({expires_at:expires})}; }
        assert.fail('the fixture must not read or change clients or connections');
      },
    },
  };
  return {commit:()=>AsStore.prototype.commitApproval.call(store,{code:'fixture'}),calls,
    loseClock:()=>{wall+=10*60_000;}};
}

test('an expired reservation is refused before any connection or client operation', t => {
  const f=reservation(t);
  assert.throws(f.commit,/pairing approval expired/);
  assert.deepEqual(f.calls,['clock','wall','reservation'],'expiry is evaluated at the exact boundary, after the clock proof');
});

test('an unverified clock refuses pairing before trusting wall time or inspecting the reservation', t => {
  const f=reservation(t);
  f.loseClock();
  assert.throws(f.commit,error=>error.code==='clock_unverified'||/clock_unverified/.test(error.message));
  assert.deepEqual(f.calls,['clock']);
});
