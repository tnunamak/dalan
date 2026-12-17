import assert from 'node:assert/strict';
import test from 'node:test';
import {createW1DisclosureFixture} from '../src/w1-disclosure-fence.mjs';

const fixture = (capacity=1) => createW1DisclosureFixture({
  enabled:true, capacity, retirement:{enabled:true, allowance:1, coolingMs:30, reviewMs:60},
});
const identity = n => ({
  id:'fixture-work-'+n, epoch:1, lineage:'fixture-lineage-'+n, seat:'fixture-seat-'+n,
  tenant:'fixture-tenant',pool:'fixture-pool',profile:'fixture-fast',
});
const exact = x => ({id:x.id,epoch:x.epoch,lineage:x.lineage});
const expect = (v,s)=>assert.equal(v.status,s);
function debt(api,n,lastObservation=5) {
  const x=identity(n);
  expect(api.register(x,0),'held');
  expect(api.mark(exact(x),1),'exposure-committed');
  expect(api.terminalUnknown(exact(x),lastObservation),'unknown');
  return x;
}
const flags = {oldEpochFenced:true, mediatedEffectsReconciled:true, nonoverlap:true, physicalCeilingSatisfied:true};
const open = (api,x,id,at,extra={}) => api.review({kind:'open',exact:exact(x),id,at,...extra});
const decision = (x,id,actor,data={}) => ({...exact(x), reviewId:id, actor, generation:1, allow:true,...data});
const finalize = (api,x,id,at,options={}) => api.review({
  kind:'decide',id,exact:exact(x),at,conditions:flags,
  operator:decision(x,id,'fixture-operator'),
  owner:decision(x,id,'fixture-owner'),...options,
});

test('RetirementIsOneNamedNonProofException', () => {
  const store=fixture(); let api=store.open();
  const x=debt(api,1), one='fixture-review-one';
  expect(open(api,x,one,6),'review-open');
  expect(finalize(api,x,one,20),'review-pending');
  expect(finalize(api,x,one,35,{owner:undefined}),'review-pending');
  expect(finalize(api,x,one,35,{owner:decision(x,one,'fixture-owner',{generation:0})}),'review-pending');
  expect(finalize(api,x,one,35,{owner:decision(x,one,'fixture-owner',{allow:false})}),'review-pending');
  assert.equal(api.observe().charges[0].accounting,'charged');
  const retired=finalize(api,x,one,35);
  assert.deepEqual(retired,{status:'accounting-retired',id:one,credit:1,stopEvidence:'unknown',sameLineageBlocked:true});
  api=store.open();
  assert.deepEqual(finalize(api,x,one,36),retired);
  assert.equal(api.observe().charges[0].terminal.kind,'execution-unknown');
  assert.equal(api.observe().charges[0].stopEvidence,'unknown');
  expect(api.register({...x,id:'fixture-new-id',epoch:2},36),'lineage-fenced');
  assert.equal(api.observe().retirements.length,1);
});

test('LateConsentCanStartLinkedReview', () => {
  const api=fixture().open(),x=debt(api,1),one='fixture-review-one',two='fixture-review-two';
  expect(open(api,x,one,6),'review-open');
  expect(api.observePossibleEffect(exact(x),60),'observation-recorded');
  const initial=finalize(api,x,one,66,{owner:undefined});
  expect(initial,'retained');
  assert.deepEqual(finalize(api,x,one,90),initial);
  expect(open(api,x,two,90,{previous:one}),'review-unavailable');
  expect(open(api,x,two,90,{previous:one,reason:'fixture-new-evidence',authorized:true}),'review-open');
  expect(finalize(api,x,two,90,{owner:decision(x,one,'fixture-owner')}),'review-pending');
  expect(finalize(api,x,two,90),'accounting-retired');
  assert.equal(api.observe().reviews.find(r=>r.id===one).decision.status,'retained');
});

test('ConcurrentDebtsGetDistinctBoundedDecisions', () => {
  const store=fixture(2),api=store.open(), a=debt(api,1), b=debt(api,2);
  const ra='fixture-review-a',rb='fixture-review-b';
  expect(open(api,a,ra,6),'review-open');
  expect(open(api,b,rb,6),'review-open');
  expect(finalize(api,b,rb,35),'accounting-retired');
  expect(finalize(store.open(),a,ra,35),'review-pending');
  assert.deepEqual(finalize(api,a,ra,66),{status:'retained',id:ra,reason:'allowance-exhausted'});
  assert.equal(api.observe().charges.find(x=>x.id===a.id).accounting,'charged');
  assert.equal(api.observe().retirements.length,1);
  const later='fixture-review-later';
  expect(open(api,a,later,90,{previous:ra,reason:'fixture-late-consent',authorized:true}),'review-open');
  expect(finalize(api,a,later,150),'retained');
  assert.equal(api.observe().retirements.length,1);
});

test('EligibilityIsComputedInternallyNotCallerSupplied', () => {
  // Caller flags saying "all clear" cannot override an overlapping charged
  // charge on the same seat, and flags saying "blocked" cannot block a
  // charge the ledger itself shows eligible.
  const api=fixture(2).open(), x=debt(api,1), one='fixture-review-one';
  expect(api.register({...identity(2),seat:x.seat,pool:'fixture-other-pool'},6),'held');
  expect(open(api,x,one,6),'review-open');
  assert.deepEqual(finalize(api,x,one,35),{status:'review-pending',reason:'fences-unverified'});
  const api2=fixture().open(), y=debt(api2,1), two='fixture-review-two';
  expect(open(api2,y,two,6),'review-open');
  expect(finalize(api2,y,two,35,{conditions:{oldEpochFenced:false,mediatedEffectsReconciled:false,nonoverlap:false,physicalCeilingSatisfied:false}}),'accounting-retired');
});

test('AllowanceIsARollingWindow', () => {
  const api=fixture(2).open(), a=debt(api,1), b=debt(api,2);
  const ra='fixture-review-a', rb='fixture-review-b', later='fixture-review-later';
  expect(open(api,a,ra,6),'review-open');
  expect(open(api,b,rb,6),'review-open');
  expect(finalize(api,b,rb,35),'accounting-retired');
  assert.deepEqual(finalize(api,a,ra,66),{status:'retained',id:ra,reason:'allowance-exhausted'});
  const afterWindow=35+24*3600000+1;
  expect(open(api,a,later,afterWindow,{previous:ra,reason:'fixture-late-consent',authorized:true}),'review-open');
  expect(finalize(api,a,later,afterWindow+1),'accounting-retired');
});
