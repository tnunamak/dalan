import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';

const prior='prior-fixture', successor='successor-fixture';
const priorToken='prior-owner-fixture', successorToken='successor-owner-fixture';
const payload=request_id=>({schema_version:1,request_id,brief:'synthetic assignment',execution_scope:'read-only'});
const delivery={mode:'none'};

function fixture(t) {
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  store.submit(payload(prior),delivery,null,priorToken);
  const submit=(withdraw=true,requireActive=false)=>{
    const next=payload(successor);
    return store.submit(next,delivery,null,successorToken,false,null,'normal',null,next,
      1,undefined,null,'host',null,null,'correction-fixture',null,null,null,null,null,
      {prior_id:prior,prior_token:priorToken,...(withdraw?{withdraw_prior:true}:{}),...(requireActive?{require_active_prior:true}:{})});
  };
  return {store,submit};
}

test('a correction links the successor and withdraws the queued prior in one write',t=>{
  const {store,submit}=fixture(t);
  assert.equal(submit().request_id,successor);
  assert.equal(store.get(successor).revises.request_id,prior);
  assert.equal(store.get(prior).status,'cancelled');
  assert.equal(store.get(prior).revised_by.request_id,successor);
});

test('the claimed prior can only submit audit evidence after correction',t=>{
  const {store,submit}=fixture(t);
  const held=store.claim(prior,'fixture-worker');
  submit();
  assert.equal(store.get(prior).authority_revoked,true);
  assert.throws(()=>store.finish(prior,held.claim_id,'completed','late fixture','late fixture'),/assignment_cancelled/);
  const old=store.get(prior);
  assert.equal(old.report,null);
  assert.equal(old.late_evidence.summary,'late fixture');
  assert.throws(()=>store.decide(prior,'accepted'));
});

test('a finished prior remains readable after correction',t=>{
  const {store,submit}=fixture(t);
  const held=store.claim(prior,'fixture-worker');
  const done=store.finish(prior,held.claim_id,'completed','old fixture','old fixture');
  submit();
  const old=store.get(prior);
  assert.equal(old.status,'finished');
  assert.equal(old.report.receipt_id,done.receipt_id);
  assert.equal(old.report.result,'old fixture');
  assert.equal(store.get(successor).revises.request_id,prior);
});

test('an exact correction retry reuses the receipt and cannot change withdrawal intent',t=>{
  const {store,submit}=fixture(t);
  const first=submit();
  assert.deepEqual(submit(),{...first,duplicate:true});
  assert.throws(()=>submit(false),/KEY_CONFLICT/);
  assert.equal(store.get(prior).lifecycle_events.filter(event=>event.type==='withdraw_work').length,1);
});

test('a held correction cannot allocate a successor after the prior result was accepted',t=>{
  const {store,submit}=fixture(t);
  const held=store.claim(prior,'fixture-worker');
  store.finish(prior,held.claim_id,'completed','old fixture','old fixture');
  store.decide(prior,'accepted');
  assert.throws(()=>submit(true,true),/revises_prior_not_active/);
  assert.equal(store.hasAssignment(successor),false);
  assert.equal(store.get(prior).revised_by,null);
});

test('a held correction retries once and cannot shed its active-prior condition',t=>{
  const {store,submit}=fixture(t);
  const first=submit(true,true);
  assert.deepEqual(submit(true,true),{...first,duplicate:true});
  assert.throws(()=>submit(true,false),/KEY_CONFLICT/);
  assert.equal(store.get(prior).status,'cancelled');
  assert.equal(store.get(prior).revised_by.request_id,successor);
});
