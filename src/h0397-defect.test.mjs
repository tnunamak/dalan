import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from './store.mjs';

test('ordinary finish defers and returns an unseen owner note before evidence or a report is captured', () => {
  const note = {id:'note_owner_fixture', at:'2030-01-01T00:00:00.000Z', text:'fixture follow-up'};
  const watermark = {last_seen_note_seq: 4};
  let evidenceCalls = 0;
  const fake = {
    assertFinishClaim: () => watermark,
    assertMutationConnection() {},
    assertQuestionsResolved() {},
    assertWorkerFinishNotRevoked() {},
    assertFinishConnection: () => watermark,
    assertSealedArtifacts: () => [],
    finishPatchOutcome: (_id, _claimId, outcome, summary) => ({outcome,summary}),
    isProtocolJob: () => false,
    unreadRepositoryFinish: () => null,
    // The Store runs finishOnce in its writer; this job never had an attempt ledger.
    db: { isTransaction: true, prepare(sql) {
      if (sql.startsWith('SELECT revision,body FROM same_job_attempt_ledgers')) return {get:() => undefined};
      if (sql.startsWith('SELECT 1 FROM local_attachment_bindings')) return {get:() => null};
      if (sql.startsWith('SELECT * FROM reports')) return {get:() => null};
      if (sql.startsWith('SELECT status,cancelled_reason')) return {get:() => ({status:'claimed'})};
      if (sql.includes('FROM owner_notes')) return {all:(_id, seq) => seq < 5 ? [note] : []};
      throw new Error('fixture must not perform writes');
    }},
  };
  const finish = () => Store.prototype.finishOnce.call(fake, 'fixture', 'fixture-claim',
    'completed', 'fixture', 'fixture', 'fixture-subject', null, 'dot',
    () => { evidenceCalls++; throw new Error('fixture evidence capture reached'); });
  const result = finish();
  assert.equal(result.status, 'claimed');
  assert.equal(result.terminal, false);
  assert.equal(result.deferred, true);
  assert.deepEqual(result.owner_notes, [note]);
  assert.equal(evidenceCalls, 0);
  assert.equal(watermark.last_seen_note_seq, 4);
  watermark.last_seen_note_seq = 5;
  assert.throws(finish, /fixture evidence capture reached/);
  assert.equal(evidenceCalls, 1);
});
