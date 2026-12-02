import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store.mjs';

function fixture(check) {
  const home=mkdtempSync(join(tmpdir(),'dalan-denial-clause-'));
  let store;
  try {
    store=new Store(join(home,'store.sqlite'),{now:()=>Date.UTC(2026,0,1)});
    for(const id of ['fixture-early','fixture-late']) {
      const assignment={schema_version:1,request_id:id,brief:'Synthetic review job',
        inputs:[],execution_scope:'read-only',expected_output:'fixture report'};
      store.submit(assignment,{mode:'none'},null,'fixture-owner',false,null,'normal',null,assignment,null,'dot','worker');
    }
    check(store);
  } finally {
    store?.db.close();rmSync(home,{recursive:true,force:true});
  }
}

test('a negated clause cannot hide a different real capacity refusal',()=>fixture(store=>{
  const note="The claim for fixture-early was not denied, but the claim for fixture-late was refused at capacity.";
  assert.deepEqual(store.recordClaimDenials('fixture-report',note),['fixture-late']);
  assert.equal(store.claimDenial('fixture-early'),null);
  assert.equal(store.claimDenial('fixture-late').capacity,true);
  assert.ok(store.capacityHoldUntil());
}));

test('contracted/adverb negation does not make another refusal a capacity hold',()=>fixture(store=>{
  const note="The claim for fixture-early was rejected, while the claim for fixture-late wasn’t actually denied at capacity.";
  assert.deepEqual(store.recordClaimDenials('fixture-report',note),['fixture-early']);
  assert.equal(store.claimDenial('fixture-early').capacity,false);
  assert.equal(store.claimDenial('fixture-late'),null);
  assert.equal(store.capacityHoldUntil(),null);
}));

test('wholly negated claim is not a denial',()=>fixture(store=>{
  assert.deepEqual(store.recordClaimDenials('fixture-report',
    "The claim for fixture-late wasn't yet denied at capacity."),[]);
  assert.equal(store.capacityHoldUntil(),null);
}));

test('coordinated request IDs can share one affirmative refusal',()=>fixture(store=>{
  assert.deepEqual(store.recordClaimDenials('fixture-report',
    "Claims for fixture-early and fixture-late were not approved.").sort(),['fixture-early','fixture-late']);
  assert.equal(store.claimDenial('fixture-late').capacity,false);
}));
