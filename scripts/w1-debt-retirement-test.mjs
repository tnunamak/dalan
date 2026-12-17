import assert from 'node:assert/strict';
import test from 'node:test';
import {createW1DisclosureFixture} from '../src/w1-disclosure-fence.mjs';
import {reduceW1FixtureDebt} from '../src/w1-debt-retirement.mjs';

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
  // R-045: the fence and the effect reconciliation are ledger facts, recorded before a retirement can be eligible.
  expect(api.fence(exact(x),lastObservation),'fenced');
  expect(api.reconcileEffects(exact(x),lastObservation,'reconciled'),'effects-recorded');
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
  // The observation at 60 postdates the earlier reconciliation, so effects are unreconciled until recorded again.
  assert.deepEqual(finalize(api,x,two,90),{status:'review-pending',reason:'effects-unreconciled'});
  expect(api.reconcileEffects(exact(x),60,'none'),'effects-recorded');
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
  // charge the ledger itself shows eligible. R-052: the refusal names the failed fence.
  const api=fixture(2).open(), x=debt(api,1), one='fixture-review-one';
  expect(api.register({...identity(2),seat:x.seat,pool:'fixture-other-pool'},6),'held');
  expect(open(api,x,one,6),'review-open');
  assert.deepEqual(finalize(api,x,one,35),{status:'review-pending',reason:'seat-overlap'});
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

function pending(api,x,id,at) { expect(open(api,x,id,6),'review-open'); return finalize(api,x,id,at); }

test('RetirementNeedsTheLedgersFenceAndEffectReconciliation', () => {
  // R-045 (v3:228): a charge whose old epoch is not recorded fenced, or whose effects are not reconciled, is never retired.
  const unfenced=fixture().open(), a=identity(1);
  expect(unfenced.register(a,0),'held'); expect(unfenced.mark(exact(a),1),'exposure-committed');
  expect(unfenced.terminalUnknown(exact(a),5),'unknown');
  assert.deepEqual(pending(unfenced,a,'fixture-review-one',35),{status:'review-pending',reason:'old-epoch-unfenced'});
  expect(unfenced.fence(exact(a),5),'fenced');
  assert.deepEqual(finalize(unfenced,a,'fixture-review-one',35),{status:'review-pending',reason:'effects-unreconciled'});
  expect(unfenced.reconcileEffects(exact(a),5,'unknown'),'stale');
  expect(unfenced.reconcileEffects(exact(a),4,'reconciled'),'stale');
  expect(unfenced.reconcileEffects(exact(a),5,'reconciled'),'effects-recorded');
  expect(finalize(unfenced,a,'fixture-review-one',35),'accounting-retired');
  // A fence recorded later restarts cooling (v3:228: the later of the terminal and fence times).
  const late=fixture().open(), b=identity(2);
  expect(late.register(b,0),'held'); expect(late.mark(exact(b),1),'exposure-committed');
  expect(late.terminalUnknown(exact(b),5),'unknown');
  expect(late.fence(exact(b),20),'fenced'); expect(late.reconcileEffects(exact(b),20,'none'),'effects-recorded');
  assert.deepEqual(pending(late,b,'fixture-review-one',35),{status:'review-pending',reason:'cooling'});
  expect(finalize(late,b,'fixture-review-one',50),'accounting-retired');
});

test('PhysicalCeilingCountsEveryPossiblyRunningExecution', () => {
  // R-046 (v3:232): ceiling 1 with the one charged charge: retiring it and refilling makes two executions.
  const tight=createW1DisclosureFixture({enabled:true,capacity:2,retirement:{enabled:true,allowance:2,coolingMs:30,reviewMs:60,physicalCeiling:1}}).open();
  const a=debt(tight,1);
  assert.deepEqual(pending(tight,a,'fixture-review-a',35),{status:'review-pending',reason:'physical-ceiling'});
  // Ceiling 3, window 100: another tenant's debt e retires, and its seat is refilled by g. Then d sees charged (d, g)
  // plus the retired e, which may still be running: 2+1+1>3. The retirement is older than the window and belongs to
  // another tenant; it still counts against the physical ceiling (but not against d's own allowance).
  const loose=createW1DisclosureFixture({enabled:true,capacity:2,retirement:{enabled:true,allowance:2,coolingMs:30,reviewMs:60,windowMs:100,physicalCeiling:3}}).open();
  const d=debt(loose,1), e={...identity(2),tenant:'fixture-other-tenant'};
  expect(loose.register(e,0),'held'); expect(loose.mark(exact(e),1),'exposure-committed');
  expect(loose.terminalUnknown(exact(e),5),'unknown'); expect(loose.fence(exact(e),5),'fenced');
  expect(loose.reconcileEffects(exact(e),5,'reconciled'),'effects-recorded');
  expect(open(loose,e,'fixture-review-e',6),'review-open');
  expect(finalize(loose,e,'fixture-review-e',35),'accounting-retired');
  expect(loose.register(identity(3),36),'held');
  expect(open(loose,d,'fixture-review-d',150),'review-open');
  assert.deepEqual(finalize(loose,d,'fixture-review-d',200),{status:'review-pending',reason:'physical-ceiling'});
  assert.equal(loose.observe().retirement.physicalCeiling,3);
  assert.equal(loose.observe().retirement.windowMs,100);
  assert.equal(loose.observe().retirements.length,1);
});

test('InvalidRetirementPolicyIsRefusedNotDefaulted', () => {
  // R-048 (v3:230, 232): a mistyped ceiling or window must not silently remove the check or reset the window.
  const base={enabled:true,allowance:1,coolingMs:30,reviewMs:60};
  for (const bad of [{physicalCeiling:-1},{physicalCeiling:1.5},{physicalCeiling:'2'},{windowMs:0},{windowMs:-5},{windowMs:1.5},{windowMs:'1'}]) {
    assert.throws(()=>createW1DisclosureFixture({enabled:true,capacity:1,retirement:{...base,...bad}}),/invalid fixture policy/,JSON.stringify(bad));
  }
  // The reducer refuses a ledger whose policy is invalid instead of computing a default.
  const api=fixture().open(), x=debt(api,1);
  expect(open(api,x,'fixture-review-one',6),'review-open');
  const ledger=api.observe();
  ledger.retirement.physicalCeiling=-1;
  const reduced=reduceW1FixtureDebt(ledger,{kind:'decide',id:'fixture-review-one',exact:exact(x),at:35,
    operator:decision(x,'fixture-review-one','fixture-operator'),owner:decision(x,'fixture-review-one','fixture-owner')});
  assert.deepEqual(reduced,{status:'review-unavailable',reason:'invalid-policy'});
  assert.equal(ledger.retirements.length,0);
});

test('EachFailedFenceIsNamed', () => {
  // R-052: lineage and seat overlap name themselves; they are not one generic reason.
  const api=fixture(2).open(), x=debt(api,1);
  expect(open(api,x,'fixture-review-one',6),'review-open');
  expect(api.register({...identity(2),seat:x.seat,pool:'fixture-other-pool'},6),'held');
  assert.equal(finalize(api,x,'fixture-review-one',35).reason,'seat-overlap');
});
