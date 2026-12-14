import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixtureJournal, createEnrollmentFixture } from '../src/w6-enrollment.mjs';

const alice = { id:'alice',tenant:'a',home:'home-a',role:'owner',generation:1 };
const operator = { ...alice,id:'operator-a',role:'operator' };
const pool = { ...alice,id:'pool-a',role:'pool-operator' };
const worker = { ...alice,id:'worker-a',role:'worker' };
const recipient = { ...alice,id:'recipient-a',role:'recipient' };
const requester = { ...alice,id:'requester-a',role:'requester' };
const bob = { ...alice,id:'bob',tenant:'b',home:'home-b' };
const otherPool = { ...bob,id:'pool-b',role:'pool-operator' };
const publicActor = { ...alice,id:'public',role:'owner' };
const home = { tenant:'a',home:'home-a',owner:'alice',osPrincipal:'uid-a',supervisor:'sup-a',defaultWorker:'worker-a',generation:1 };
const otherHome = { ...home,tenant:'b',home:'home-b',owner:'bob',osPrincipal:'uid-b',supervisor:'sup-b',defaultWorker:'worker-b' };
const plan = {
  tenant:'a',home:'home-a',defaultWorker:'worker-a',role:'requester',recipient:'recipient-a',
  generation:1,validUntil:2000,
};
const invite = {
  ref:'fixture-invitation-a',tenant:'a',home:'home-a',issuedBy:'alice',intended:'pool-a',pool:'canonical-pool',
  role:'pool-operator',generation:1,issuedAt:1000,expiresAt:2000,
};
const second = { ...invite,ref:'fixture-invitation-b',tenant:'b',home:'home-b',issuedBy:'bob',intended:'pool-b' };
const report = { id:'fixture-result',tenant:'a',home:'home-a',requester:'requester-a',recipient:'recipient-a',generation:1,body:'fixture-body' };
const at = (now,offset=0,uncertainty=0) => ({trusted:true,now,offset,uncertainty});
const settings = { homes:[home,otherHome],actors:[alice,operator,pool,worker,recipient,requester,bob,otherPool],invitations:[invite,second] };
const fixture = (settingsOverride={}, journal=createFixtureJournal(), enabled=true) =>
  createEnrollmentFixture({ ...settings,...settingsOverride }, { enabled,journal });
const availability = (inspected,status,overrides={}) => ({
  ...worker,status,homeGeneration:plan.generation,inspectedDigest:inspected.digest,
  observedAt:1998,validUntil:2000,...overrides,
});

test('EnrollmentKeepsTenantsAndRolesSeparate', () => {
  const harness = fixture();
  assert.equal(fixture({},createFixtureJournal(),false).status(alice,'a').status,'disabled');
  assert.equal(harness.status(alice,'a').isolation,'separate-principal');
  assert.equal(harness.status(bob,'a').status,'refused');
  assert.equal(harness.inspect(publicActor,plan).status,'refused');
  assert.equal(harness.status(operator,'a').status,'report-only');
  assert.equal(harness.inspect(operator,plan).status,'refused');
  assert.equal(harness.recordResult(operator,report,at(1001)).status,'refused');
  assert.equal(harness.recordResult(worker,report,at(1001)).status,'recorded-fixture-result');
  assert.equal(harness.result(operator,'a',report.id).status,'refused','OperatorCanReadTenantReport');
  assert.equal(harness.result(bob,'a',report.id).status,'refused');
  const overlapping = { ...otherHome,osPrincipal:home.osPrincipal };
  const sameUid = fixture({ homes:[home,overlapping] });
  assert.equal(sameUid.status(alice,'a').isolation,'unisolated');
  assert.equal(sameUid.accept(pool,invite.ref,at(1002)).status,'refused');
  assert.equal(harness.accept(pool,invite.ref,at(1002)).status,'fixture-paired');
  assert.equal(harness.accept(otherPool,second.ref,at(1002)).status,'refused','TwoHomesBorrowOnePool');
});

test('EnrollmentBindsInspectedPlanAndNamedDefault', () => {
  const harness = fixture();
  const inspected = harness.inspect(alice,plan);
  assert.equal(inspected.status,'inspected');
  const asleep = [availability(inspected,'asleep'),{ id:'worker-b',status:'ready' }];
  assert.equal(harness.commit(alice,plan,inspected.digest,at(1999),asleep).status,'wait','RerouteSleepingDefault');
  assert.deepEqual(harness.commit(alice,plan,inspected.digest,at(1999),asleep),
    { status:'wait',worker:'worker-a',validUntil:2000 });
  for (const different of [
    { defaultWorker:'worker-b' },{ role:'recipient' },{ recipient:'recipient-b' },{ generation:2 },{ validUntil:1999 },
  ]) assert.equal(harness.commit(alice,{ ...plan,...different },inspected.digest,at(1999),asleep).status,'refused','ApproveChangedPlan');
  assert.equal(harness.commit(alice,plan,'wrong-digest',at(1999),asleep).status,'refused','ApproveChangedPlan');
  const changes = [{ ...home,defaultWorker:'worker-b' },{ ...home,generation:2 }];
  for (const changed of changes) {
    const replacement = fixture({ homes:[changed,otherHome] });
    assert.equal(replacement.commit(alice,plan,inspected.digest,at(1999),asleep).status,'refused');
  }
  const ready = harness.commit(alice,plan,inspected.digest,at(1999),[availability(inspected,'ready')]);
  assert.deepEqual(ready,{ status:'recorded-preview',worker:'worker-a',validUntil:2000 });
  assert.deepEqual(harness.commit(alice,plan,inspected.digest,at(2000),asleep),{ status:'refused' });
});

test('InvitationConsumesOnceAndSurvivesLostAck', () => {
  const journal = createFixtureJournal();
  const harness = fixture({},journal);
  assert.equal(harness.accept(pool,invite.ref,at(1001),'before-commit').status,'interrupted');
  assert.equal(fixture({},journal).pairing(pool,invite.ref).status,'refused');
  assert.equal(harness.accept(pool,invite.ref,at(1002),'after-commit').status,'interrupted');
  const restarted = fixture({},journal);
  const receipt = restarted.pairing(pool,invite.ref);
  assert.equal(receipt.status,'fixture-paired');
  assert.deepEqual(restarted.accept(pool,invite.ref,at(1003)),receipt);
  assert.deepEqual(restarted.accept(pool,invite.ref,at(2000)),receipt);
  for (const actor of [otherPool,operator,publicActor]) {
    assert.deepEqual(restarted.accept(actor,invite.ref,at(1003)),{ status:'refused' },'AcceptForeignInvitation');
    assert.deepEqual(restarted.pairing(actor,invite.ref),{ status:'refused' });
  }
  assert.deepEqual(restarted.accept(pool,'unknown',at(1003)),{ status:'refused' });
});

test('InvitationClockBoundAndStrictExpiry', () => {
  assert.equal(fixture().accept(pool,invite.ref,at(1999,29998,1)).status,'fixture-paired');
  assert.equal(fixture().accept(pool,invite.ref,at(1999,-29999,1)).status,'fixture-paired');
  for (const clock of [at(1999,30000,1),at(1999,0,30001),at(2000),at(2001),{ ...at(1999),trusted:false }])
    assert.equal(fixture().accept(pool,invite.ref,clock).status,'refused');
  const journal = createFixtureJournal();
  assert.equal(fixture({},journal).accept(pool,invite.ref,at(2000)).status,'refused');
  assert.equal(fixture({},journal).accept(pool,invite.ref,at(1999)).status,'refused');
  assert.equal(fixture({},journal).pairing(pool,invite.ref).status,'refused');
});

test('RevocationCannotReviveFinishOrRecipient', () => {
  const journal = createFixtureJournal();
  const harness = fixture({},journal);
  const receipt = harness.recordResult(worker,report,at(1001));
  assert.equal(receipt.status,'recorded-fixture-result');
  assert.deepEqual(harness.result(recipient,'a',report.id),receipt);
  assert.deepEqual(harness.result(requester,'a',report.id),receipt);
  assert.equal(harness.revoke(alice,'a',worker.id,at(1002)).status,'revoked');
  assert.equal(harness.revoke(alice,'a',recipient.id,at(1002)).status,'revoked');
  assert.equal(harness.revoke(alice,'a',requester.id,at(1002)).status,'revoked');
  const restarted = fixture({},journal);
  assert.deepEqual(restarted.recordResult(worker,{ ...report,id:'late' },at(1003)),{ status:'refused' },'AcceptFinishAfterRevoke');
  assert.deepEqual(restarted.result(alice,'a','late'),{ status:'refused' });
  assert.deepEqual(restarted.result(alice,'a',report.id),receipt);
  assert.deepEqual(restarted.result(recipient,'a',report.id),{ status:'refused' });
  assert.deepEqual(restarted.result(requester,'a',report.id),{ status:'refused' },'RevokedRequesterReadsResult');
  assert.equal(Object.hasOwn(receipt,'stopObserved'),false);
  assert.equal(Object.hasOwn(receipt,'debit'),false);
});

test('A revoked enrollment generation does not restore earlier rights', () => {
  const journal = createFixtureJournal();
  const harness = fixture({},journal);
  assert.equal(harness.accept(pool,invite.ref,at(1001)).status,'fixture-paired');
  assert.equal(harness.revoke(alice,'a',pool.id,at(1002)).status,'revoked');
  assert.equal(harness.pairing(pool,invite.ref).status,'refused');
  const replaced = { ...pool,generation:2 };
  const restarted = fixture({ actors:settings.actors.map(a=>a.id===pool.id?replaced:a) },journal);
  assert.equal(restarted.pairing(replaced,invite.ref).status,'refused');
  assert.equal(restarted.accept(replaced,invite.ref,at(1003)).status,'refused');
});

test('NamedWorkerReadinessBindsCurrentScopedObservation', () => {
  const harness=fixture(), inspected=harness.inspect(alice,plan);
  const clock=at(1999), candidate=availability(inspected,'ready');
  const attempt=workers=>harness.commit(alice,plan,inspected.digest,clock,workers);
  assert.deepEqual(attempt([candidate]),{ status:'recorded-preview',worker:worker.id,validUntil:2000 });
  assert.deepEqual(attempt([{ id:worker.id,status:'ready' }]),{ status:'refused' },
    'ID-only readiness is not a qualified observation');
  for(const change of [
    { tenant:otherHome.tenant },{ home:otherHome.home },{ role:'operator' },{ generation:2 },
    { homeGeneration:2 },{ inspectedDigest:'another-inspection' },
  ]) {
    assert.deepEqual(attempt([{ ...candidate,...change }]),{ status:'refused' },Object.keys(change)[0]);
  }
  const updatedWorker={ ...worker,generation:2 };
  const restarted=fixture({ actors:settings.actors.map(a=>a.id===worker.id?updatedWorker:a) });
  const updated=restarted.inspect(alice,plan);
  assert.notEqual(updated.digest,inspected.digest);
  assert.deepEqual(restarted.commit(alice,plan,updated.digest,clock,[
    availability(updated,'ready'),
  ]),{ status:'refused' },'new inspection does not refresh old worker-generation evidence');
});

test('NamedWorkerReadinessHasStrictWindowAndNoAmbiguousFallback', () => {
  const harness=fixture(), inspected=harness.inspect(alice,plan);
  const candidate=availability(inspected,'ready');
  const now=at(1999), attempt=workers=>harness.commit(alice,plan,inspected.digest,now,workers);
  for(const row of [
    { ...candidate,observedAt:2000 },
    { ...candidate,validUntil:1999 },
    { ...candidate,validUntil:2001 },
    { ...candidate,observedAt:undefined },
    { ...candidate,status:'unknown' },
  ]) assert.deepEqual(attempt([row]),{ status:'refused' });
  assert.deepEqual(attempt([candidate,candidate]),{ status:'refused' });
  assert.deepEqual(attempt([{ ...candidate,id:'worker-b' }]),{ status:'refused' });
  assert.deepEqual(attempt([availability(inspected,'asleep'),{ ...candidate,id:'worker-b' }]),
    { status:'wait',worker:worker.id,validUntil:2000 });
  const earlier=at(1998);
  const earlierHarness=fixture();
  assert.deepEqual(earlierHarness.commit(alice,plan,inspected.digest,earlier,[
    availability(inspected,'asleep',{ validUntil:1999 }),
  ]),{ status:'wait',worker:worker.id,validUntil:1999 });
  assert.deepEqual(fixture({},createFixtureJournal(),false).commit(alice,plan,inspected.digest,now,[candidate]),
    { status:'disabled' });
});
