import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createFixturePublicationLedger, advanceFixturePublication } from '../src/publication-ledger.mjs';
import { fixtureEgressOrder, projectFixturePublication } from '../src/publication-egress.mjs';
import { createFixturePublicationJournal } from '../src/publication-fixture-journal.mjs';

const intent={id:'fixture-intent',owner:'owner',audience:'reader',audience_generation:2,epoch:1,credential:'credential-1',
  work:'work',route_version:3,binding:'exact-binding',destination:'fork-one',base:'base-one',cutoff_ms:100};
const facts={owner:intent.owner,epoch:intent.epoch,credential:intent.credential,destination:intent.destination,
  base:intent.base,route_version:intent.route_version,work:intent.work,binding:intent.binding,
  grants_current:true,namespace_custody:'exclusive',credential_live:true,qualification_current:true};
const fresh=()=>createFixturePublicationLedger(intent,0);
const event=(ledger,type,overrides={})=>advanceFixturePublication(ledger,{type,now_ms:10,...overrides});
const reserve=(l=fresh())=>event(l,'reserve',{claim:'dispatch-1',facts}).ledger;
const ready=()=>event(reserve(),'ack',{claim:'dispatch-1',positive:true}).ledger;
const send=(l=ready(),overrides={})=>fixtureEgressOrder(l,{now_ms:30,claim:'dispatch-1',facts,...overrides});
const reader={id:'reader',generation:2};

test('LostDispatchCommitAckDoesNotSend', () => {
  assert.equal(send(fresh()).effect,null);
  const reserved=reserve();
  assert.equal(send(structuredClone(reserved)).effect,null);
  assert.equal(send(event(reserved,'ack',{claim:'dispatch-1',positive:false}).ledger).effect,null);
  const first=send();
  assert.equal(first.effect.simulation_only,true);
  assert.equal(first.effect.destination,'fork-one');
  assert.equal(first.ledger.attempts,1);
  assert.equal(send(structuredClone(first.ledger)).effect,null);
  const settled=event(first.ledger,'observe',{now_ms:31,claim:'dispatch-1',effect_id:first.effect.id,
    outcome:'absent',receipt:'lookup-absence',owner:'owner'});
  assert.equal(settled.ledger.phase,'effect_uncertain');
  assert.equal(send(settled.ledger,{now_ms:32}).effect,null);
});
test('PausedOldEgressCannotSendAfterCredentialFence', () => {
  const pending=send();
  const origin=new Set(['credential-1']);
  const fakeProvider=order=>origin.has(order.credential)?'fixture-accepted':'fixture-denied';
  const held=event(pending.ledger,'fence',{now_ms:31,confirmed_revoked:false});
  assert.equal(held.disposition,'credential_fence_unverified');
  assert.equal(send(held.ledger,{now_ms:32}).effect,null);
  origin.delete('credential-1');
  const retired=event(held.ledger,'fence',{now_ms:33,confirmed_revoked:true});
  assert.equal(fakeProvider(pending.effect),'fixture-denied');
  assert.equal(send(retired.ledger,{now_ms:34}).effect,null);
  assert.equal(retired.ledger.terminal?.state??retired.ledger.phase,'effect_uncertain');
  assert.equal(send(ready(),{facts:{...facts,namespace_custody:'duplicate'}}).effect,null);
  assert.equal(send(ready(),{facts:{...facts,base:'fork-two'}}).effect,null);
});
test('AuthorityWinsAtTheDispatchCut', () => {
  for(const change of [{grants_current:false},{destination:'another'},{base:'another'},{epoch:2},
    {authority:'absent',binding:'new-candidate'},{route_version:4},{qualification_current:false}]) {
    const refusal=send(ready(),{facts:{...facts,...change}});
    assert.equal(refusal.effect,null);
    assert.equal(send(refusal.ledger,{now_ms:31}).effect,null);
  }
  const launched=send();
  const after=event(launched.ledger,'fence',{now_ms:33,confirmed_revoked:true});
  assert.equal(after.ledger.attempts,1);
  assert.equal(send(after.ledger,{now_ms:34}).effect,null);
});
test('AbsoluteDeadlineBeatsBackoff', () => {
  const l=ready(),backoff=event(l,'defer',{now_ms:25,until_ms:150});
  assert.equal(backoff.ledger.terminal.state,'indeterminate');
  assert.equal(send(backoff.ledger,{now_ms:150}).effect,null);
  assert.equal(send(l,{now_ms:100}).effect,null);
  assert.equal(send(l,{now_ms:9}).disposition,'clock_unverified');
  assert.equal(send(l,{now_ms:20,clock_known:false}).disposition,'clock_unverified');
  assert.deepEqual(projectFixturePublication(backoff.ledger,reader).terminal,backoff.ledger.terminal);
});
test('LateEvidenceReturnsWithoutSecondTerminal', () => {
  const x=send();
  const terminal=event(x.ledger,'deadline',{now_ms:100}).ledger;
  const fields={now_ms:102,claim:'dispatch-1',effect_id:x.effect.id,outcome:'accepted',receipt:'attributed-fixture-receipt',owner:'owner'};
  const observed=event(terminal,'observe',fields).ledger;
  assert.deepEqual(observed.terminal,terminal.terminal);
  assert.equal(observed.observations.length,1);
  assert.equal(event(observed,'observe',{...fields,now_ms:103}).ledger.observations.length,1);
  const read=projectFixturePublication(observed,reader);
  assert.equal(read.revision,2);
  assert.equal(read.delivery,'not-observed');
  assert.equal(read.use,'not-observed');
  assert.equal(projectFixturePublication(observed,{...reader,generation:3}),null);
  assert.equal(projectFixturePublication(observed,{...reader,id:'other'}),null);
  assert.equal(event(terminal,'observe',{...fields,owner:'foreign'}).ledger.observations.length,0);
  assert.equal(send(observed,{now_ms:104}).effect,null);
});

test('RefusedObservationRecordsRefusedNotEffectObserved', () => {
  const refusedOrder=send();
  const refused=event(refusedOrder.ledger,'observe',{now_ms:31,claim:'dispatch-1',
    effect_id:refusedOrder.effect.id,outcome:'refused',receipt:'refused-receipt',owner:'owner'});
  assert.equal(refused.disposition,'linked_observation');
  assert.equal(refused.ledger.terminal.state,'refused');
  assert.equal(refused.ledger.observations[0].outcome,'refused');
  const acceptedOrder=send();
  const accepted=event(acceptedOrder.ledger,'observe',{now_ms:31,claim:'dispatch-1',
    effect_id:acceptedOrder.effect.id,outcome:'accepted',receipt:'accepted-receipt',owner:'owner'});
  assert.equal(accepted.ledger.terminal.state,'effect_observed');
});

// These native SQLite clients share only a disposable, process-local in-memory database.
// No real Dalan Store, credential, sender, wall clock, or forge is involved.
function journalClients(label, run) {
  const clients = [];
  function connect() {
    const db = new DatabaseSync(`file:dalan-w3-journal-${label}?mode=memory&cache=shared`);
    const journal = createFixturePublicationJournal(db);
    clients.push(db);
    return { db, journal };
  }
  try {
    return run(connect(), connect(), connect);
  } finally {
    for (const db of clients.reverse()) {
      if (db.isOpen) db.close();
    }
  }
}

const writeEvent = (type, overrides = {}) => ({ type, now_ms: 10, claim: 'dispatch-1', facts, ...overrides });

test('NativeLedgerLostReservationAcknowledgementCannotAuthorizeAnEffect', () => {
  journalClients('reservation', ({ journal: a }, { journal: b }) => {
    const created = a.create(intent, 0);
    assert.equal(created.revision, 0);
    const lost = a.advance(intent.id, 0, writeEvent('reserve'), 'after_commit_before_reply');
    assert.equal(lost.disposition, 'commit_acknowledgement_unknown');
    assert.equal(lost.reservationWitness, null);
    assert.equal(lost.effect, null);
    const saved = b.read(intent.id);
    assert.equal(saved.phase, 'reserved');
    assert.equal(saved.revision, 1);
    const forged = b.advance(intent.id, saved.revision, writeEvent('ack', { positive: true, witness: {} }));
    assert.equal(forged.disposition, 'reservation_witness_unavailable');
    assert.equal(b.advance(intent.id, saved.revision, writeEvent('egress')).effect, null);
    assert.equal(b.read(intent.id).attempts, 0);
    assert.equal(a.create(intent, 0), null);
  });
});

test('NativeLedgerLostEgressAcknowledgementSurvivesConnectionRestartWithoutSecondOrder', () => {
  journalClients('egress', ({ journal: a }, { journal: b, db }, connect) => {
    a.create(intent, 0);
    const reserved = a.advance(intent.id, 0, writeEvent('reserve'));
    assert.equal(reserved.disposition, 'claim_reserved');
    assert.ok(reserved.reservationWitness);
    const event = writeEvent('ack', { witness: reserved.reservationWitness });
    assert.equal(b.advance(intent.id, 1, event).disposition, 'reservation_witness_unavailable');
    const confirmed = a.advance(intent.id, 1, event);
    assert.equal(confirmed.disposition, 'dispatch_acknowledged');
    assert.equal(b.read(intent.id).revision, 2);

    const lost = b.advance(intent.id, 2, writeEvent('egress', { now_ms: 30 }), 'after_commit_before_reply');
    assert.equal(lost.disposition, 'commit_acknowledgement_unknown');
    assert.equal(lost.effect, null);
    assert.equal(a.advance(intent.id, 2, writeEvent('egress', { now_ms: 30 })).disposition, 'revision_stale');
    db.close();
    const { journal: resumed } = connect();
    const saved = resumed.read(intent.id);
    assert.equal(saved.phase, 'effect_uncertain');
    assert.equal(saved.attempts, 1);
    assert.equal(saved.effect_id, 'fixture-intent-epoch-1');
    assert.equal(Object.hasOwn(saved, 'effect'), false);
    assert.equal(resumed.advance(intent.id, saved.revision, writeEvent('egress', { now_ms: 31 })).effect, null);
  });
});

test('NativeLedgerBeforeCommitRollbackDiscardsTheOrderAndCASRejectsAnotherReader', () => {
  journalClients('rollback', ({ journal: a }, { journal: b }) => {
    a.create(intent, 0);
    const reserved = a.advance(intent.id, 0, writeEvent('reserve'));
    a.advance(intent.id, 1, writeEvent('ack', { witness: reserved.reservationWitness }));
    const prior = b.read(intent.id);
    const failed = a.advance(intent.id, prior.revision, writeEvent('egress', { now_ms: 30 }), 'before_commit');
    assert.equal(failed.disposition, 'fixture_rolled_back');
    assert.equal(failed.effect, null);
    assert.deepEqual(b.read(intent.id), prior);

    const safe = b.advance(intent.id, prior.revision, writeEvent('egress', { now_ms: 31 }));
    assert.equal(safe.disposition, 'inert_effect_order');
    assert.equal(safe.effect.simulation_only, true);
    assert.equal(a.advance(intent.id, prior.revision, writeEvent('egress', { now_ms: 31 })).disposition, 'revision_stale');
    assert.equal(a.advance(intent.id, prior.revision + 1, writeEvent('egress', { now_ms: 32 })).effect, null);
    assert.equal(b.read(intent.id).attempts, 1);
  });
});

// Offline fixture metadata only; the journal must not treat a bare model event as
// separately attributed effect evidence. No provider or owner reader is contacted.
const offlineObservation = (effectId, changes = {}) => ({
  kind: 'independent-offline-effect-observation/v1',
  receipt_id: 'fixture-observation-one', outcome: 'accepted',
  effect_id: effectId, claim: 'dispatch-1',
  scope: {
    id: 'fixture-intent', owner: 'owner', epoch: 1, credential: 'credential-1',
    destination: 'fork-one', base: 'base-one', route_version: 3, work: 'work', binding: 'exact-binding',
  },
  ...changes,
});

function orderedFixture(journal) {
  journal.create(intent, 0);
  const reserved = journal.advance(intent.id, 0, writeEvent('reserve'));
  journal.advance(intent.id, 1, writeEvent('ack', { witness: reserved.reservationWitness }));
  const order = journal.advance(intent.id, 2, writeEvent('egress', { now_ms: 30 }));
  assert.equal(order.effect?.simulation_only, true);
  return order;
}

test('NativeLedgerLateEvidenceSurvivesReceiptCommitLossWithoutSecondTerminalOrOrder', () => {
  journalClients('late-recovery', ({ journal: a }, { journal: b, db }, connect) => {
    const order = orderedFixture(a);
    a.advance(intent.id, 3, writeEvent('deadline', { now_ms: 100 }));
    const before = b.pollReport(intent.id, reader);
    assert.deepEqual(before.terminal, { state: 'indeterminate', at_ms: 100, reason: 'absolute_deadline', revision: 1 });
    assert.equal(before.revision, 1);
    const readback = writeEvent('observe', { now_ms: 102, observation: offlineObservation(order.effect.id) });
    const rolledBack = a.advance(intent.id, 4, readback, 'before_commit');
    assert.equal(rolledBack.disposition, 'fixture_rolled_back');
    assert.deepEqual(b.pollReport(intent.id, reader), before);

    const lostReply = a.advance(intent.id, 4, readback, 'after_commit_before_reply');
    assert.equal(lostReply.disposition, 'commit_acknowledgement_unknown');
    assert.equal(lostReply.effect, null);
    assert.equal(b.advance(intent.id, 4, readback).disposition, 'revision_stale');
    db.close();
    const { journal: resumed } = connect();
    const reopened = resumed.pollReport(intent.id, reader);
    assert.deepEqual(reopened.terminal, before.terminal);
    assert.equal(reopened.revision, 2);
    assert.deepEqual(reopened.observations.map(({ id, outcome, revision }) => ({ id, outcome, revision })),
      [{ id: 'fixture-observation-one', outcome: 'accepted', revision: 2 }]);
    assert.equal(reopened.delivery, 'not-observed');
    assert.equal(reopened.use, 'not-observed');
    assert.equal(resumed.pollReport(intent.id, { ...reader, generation: 3 }), null);
    assert.equal(resumed.pollReport(intent.id, { ...reader, id: 'foreign' }), null);
    assert.equal(resumed.advance(intent.id, 5, readback).disposition, 'observation_already_recorded');
    assert.deepEqual(resumed.pollReport(intent.id, reader), reopened);
    assert.equal(resumed.advance(intent.id, 5, writeEvent('egress', { now_ms: 103 })).effect, null);
    assert.equal(resumed.read(intent.id).attempts, 1);
  });
});

test('NativeLedgerRejectsWrongScopeAndBareEventsBeforeTheyChangeClockOrTerminal', () => {
  journalClients('exact-recovery', ({ journal: a }, { journal: b }) => {
    const order = orderedFixture(a);
    const at = b.read(intent.id);
    const available = offlineObservation(order.effect.id);
    for (const observation of [
      undefined, { ...available, kind: 'unknown-source' }, { ...available, effect_id: 'another-effect' },
      { ...available, claim: 'another-claim' }, { ...available, outcome: 'absent' },
      ...Object.entries({
        id: 'another-intent', owner: 'another-owner', epoch: 2, credential: 'another-fixture-alias',
        destination: 'another-fork', base: 'another-base', route_version: 4, work: 'another-work',
        binding: 'another-checked-binding',
      }).map(([key, value]) => ({ ...available, scope: { ...available.scope, [key]: value } })),
    ]) {
      const event = writeEvent('observe', {
        now_ms: 105, observation, receipt: 'bare-model-event', owner: 'owner',
        effect_id: order.effect.id, outcome: 'accepted',
      });
      assert.equal(a.advance(intent.id, at.revision, event).disposition, 'fixture_observation_unbound');
      assert.deepEqual(b.read(intent.id), at);
    }
    assert.equal(b.pollReport(intent.id, reader).terminal, null);
    assert.equal(b.pollReport(intent.id, reader).revision, 0);
    const matched = a.advance(intent.id, at.revision, writeEvent('observe', { now_ms: 31, observation: available }));
    assert.equal(matched.disposition, 'linked_observation');
    assert.equal(matched.effect, null);
    const report = b.pollReport(intent.id, reader);
    assert.equal(report.terminal.state, 'effect_observed');
    assert.equal(report.observations.length, 1);
    assert.ok(Object.isFrozen(report.observations[0]));
    assert.doesNotMatch(JSON.stringify(report), /credential-1|exact-binding|fork-one/u);
  });
});
