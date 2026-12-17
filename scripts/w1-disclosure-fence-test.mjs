import assert from 'node:assert/strict';
import test from 'node:test';
import {createW1DisclosureFixture} from '../src/w1-disclosure-fence.mjs';

const identity = (n=1, profile='fixture-fast') => ({
  id: 'fixture-work-'+n, epoch: 1, lineage:'fixture-lineage-'+n,
  seat:'fixture-seat-'+n, tenant:'fixture-tenant', pool:'fixture-pool', profile,
});
const exact = item => ({id:item.id, epoch:item.epoch, lineage:item.lineage});
const proof = (item, observedAt, extra={}) => ({
  ...exact(item), seat:item.seat, tenant:item.tenant, pool:item.pool, profile:item.profile,
  issuer:'fixture-observer', kind:'qualified-no-start', effects:'none', observedAt, ...extra,
});
const fixture = () => createW1DisclosureFixture({enabled:true, capacity:3});
const expect = (answer, state) => assert.equal(answer.status, state);

test('ExposureMarkerPrecedesEveryEffectCapableEdge', () => {
  assert.equal(createW1DisclosureFixture().status, 'disabled');
  const store=fixture();
  let ctl=store.open();
  const a=identity(1), b=identity(2), c=identity(3,'fixture-slow');
  expect(ctl.register(a,0),'held');
  expect(ctl.view(exact(a),0),'withheld');
  expect(ctl.mark(exact(a),1,{beforeCommit:true}),'fixture-crash');
  ctl=store.open();
  expect(ctl.view(exact(a),2),'withheld');
  // Amendment 1: no marker means no release, even on an 'unpublished' claim
  // or an otherwise qualified proof; freeing requires marker + proof.
  expect(ctl.release(exact(a),{kind:'unpublished'}),'retained');
  expect(ctl.release(exact(a),proof(a,2)),'retained');
  expect(ctl.mark(exact(a),2),'exposure-committed');
  expect(ctl.release(exact(a),proof(a,3)),'released');
  expect(ctl.register(b,0),'held');
  expect(ctl.register(c,0),'held');
  expect(ctl.mark(exact(b),1),'exposure-committed');
  ctl=store.open(); // durable fixture journal survived caller process abstraction
  expect(ctl.view(exact(b),2),'fixture-disclosure');
  expect(ctl.view(exact(c),2),'withheld'); // partial batch can expose only marked members
  for (const evidence of [{kind:'unpublished'}, {kind:'ack'}, {kind:'expired'}, {kind:'blank-trace'}]) {
    expect(ctl.release(exact(b),evidence),'retained');
  }
  expect(ctl.mark({...exact(b),lineage:'fixture-other-alias'},2),'stale');
  expect(ctl.release(exact(b),proof(b,2,{effects:'unknown'})),'retained');
  expect(ctl.release(exact(b),proof(b,2)),'released');
  expect(ctl.mark(exact(c),25_000),'exposure-committed');
  expect(ctl.view(exact(c),30_001),'fixture-disclosure');
  expect(ctl.view(exact(c),120_000),'withheld');
  expect(ctl.release(exact(c),{kind:'expired'}),'retained');
  expect(ctl.release(exact(c),proof(c,120_001,{kind:'qualified-stopped',effects:'reconciled'})),'released');
  assert.equal(ctl.observe().charges.filter(x=>x.accounting==='charged').length,0);
});

test('W1ExposedEarlierEpochNeverReissuesEffect', async t => {
  // One charged synthetic seat, one past exposure, and one independently observed
  // later possible effect. Missing evidence retains; it is never a qualified stop.
  const withheldProofs = [
    ['missing observation time', {observedAt:undefined}],
    ['observation before the exposure', {observedAt:19}],
    ['observation concurrent with the exposure', {observedAt:20}],
    ['observation before newer possible effect', {observedAt:24}],
    ['observation concurrent with newer possible effect', {observedAt:25}],
    ['different seat', {seat:'fixture-other-seat'}],
    ['different tenant', {tenant:'fixture-other-tenant'}],
    ['different pool', {pool:'fixture-other-pool'}],
    ['different profile', {profile:'fixture-slow'}],
    ['stale epoch', {epoch:2}],
    ['different lineage', {lineage:'fixture-other-lineage'}],
    ['unknown effects', {effects:'unknown'}],
  ];
  for (const [name, changed] of withheldProofs) {
    await t.test(name, () => {
      const store=createW1DisclosureFixture({enabled:true});
      const original=identity();
      const next={...identity(2),seat:original.seat};
      let ctl=store.open();
      expect(ctl.register(original,10),'held');
      expect(ctl.mark(exact(original),20),'exposure-committed');
      expect(ctl.terminalUnknown(exact(original),24),'unknown');
      expect(ctl.observePossibleEffect(exact(original),25),'observation-recorded');
      ctl=store.open();
      expect(ctl.view(exact(original),26),'withheld');
      const held=ctl.observe();
      expect(ctl.release(exact(original),proof(original,26,changed)),'retained');
      assert.deepEqual(ctl.observe(),held,'a refused observation cannot change charge or terminal evidence');
      expect(ctl.register(next,26),'capacity');

      const fresh=proof(original,26,{kind:'qualified-stopped',effects:'reconciled'});
      expect(ctl.release(exact(original),fresh),'released');
      expect(ctl.register({...original,epoch:2},26),'lineage-fenced');
      expect(ctl.register(next,26),'held');
      expect(ctl.view(exact(next),27),'withheld');
      const current=ctl.observe();
      expect(ctl.release(exact(original),fresh),'retained');
      assert.deepEqual(ctl.observe(),current,'replayed stop evidence cannot release the successor seat');
      assert.deepEqual(current.charges[0].terminal,held.charges[0].terminal,'settled terminal effect stays unknown');
    });
  }
});

test('UnmarkedChargeLeavesOnlyBySealedUnexposedProof', () => {
  // R-049 (v3:222): a registration whose start window closed unmarked must not hold capacity forever.
  const store=createW1DisclosureFixture({enabled:true,capacity:1}), ctl=store.open();
  const a=identity(1), b=identity(2); // fixture-fast: startBy = 30_000
  expect(ctl.register(a,0),'held');
  expect(ctl.register(b,0),'capacity');
  // Before the window closes the charge may still be marked, so no proof releases it.
  expect(ctl.release(exact(a),proof(a,29_999)),'retained');
  // A stop proof, a weaker kind or unknown effects never stand in for qualified no-start.
  expect(ctl.release(exact(a),proof(a,30_000,{kind:'qualified-stopped',effects:'reconciled'})),'retained');
  expect(ctl.release(exact(a),proof(a,30_000,{effects:'unknown'})),'retained');
  expect(ctl.release(exact(a),{kind:'unpublished'}),'retained');
  expect(ctl.mark(exact(a),30_000),'withheld');
  expect(ctl.release(exact(a),proof(a,30_000)),'released');
  assert.equal(ctl.observe().charges[0].stopEvidence,'qualified-no-start');
  expect(ctl.register(b,30_001),'held');
  expect(ctl.mark(exact(a),30_001),'stale');
  store.open();
});
