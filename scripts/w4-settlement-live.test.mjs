// W4 settlement on the real Store: migration and backfill, reservation in the submit transaction, typed ends through
// the terminal trigger and the deadline drain, per-row fault isolation, storage failure kept apart from a bad row,
// and the drain-health gate on claims and submits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import * as w4 from "../src/w4-settlement.mjs";
const answerSettledDeadlineWaiters=w4.answerSettledDeadlineWaiters;
import { cliError } from '../src/mcp-stdio.mjs';

const MIN = 60_000;
const home = mkdtempSync(join(tmpdir(), 'dalan-w4-live-'));
test.after(() => rmSync(home, { recursive: true, force: true }));
const payload = id => ({ schema_version: 1, request_id: id, brief: `settlement test ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only' });
let n = 0;
function open(settlement = {}, file = join(home, `s${++n}.db`)) {
  const clock = { t: 0 };
  const store = new Store(file, { elapsedNow: () => clock.t, capacity: 6, settlement: { intervalMs: 0, ...settlement } });
  return { store, clock, file };
}
// Reopen the same database as the same running host: the elapsed clock, the wall clock derived from it and the boot all
// continue, as they do across a bridge restart. A fresh elapsed clock would be a rollback, which the bridge rightly refuses to trust.
function reopen(prev, settlement = {}) {
  const { store, clock, file } = prev, epoch = store.nowMs() - clock.t, bootId = store.leaseBootId;
  const again = new Store(file, { elapsedNow: () => clock.t, now: () => epoch + clock.t, bootId, capacity: 6, settlement: { intervalMs: 0, ...settlement } });
  return { store: again, clock, file };
}
const submit = (s, id) => s.submit(payload(id), { mode: 'none' }, '', 'owner');
const claim = (s, id) => s.claim(id, 'dot', 'local-principal', 6);
const envelope = (s, id) => s.db.prepare("SELECT * FROM settlement_envelopes WHERE kind='job' AND request_id=?").get(id);
const refusal = fn => { try { fn(); } catch (error) { return error; } return null; };

test('MigrationBackfillsOpenJobsOnly', () => {
  const first = open(), { store } = first;
  submit(store, 'mig-done'); submit(store, 'mig-open');
  const c = claim(store, 'mig-done'); store.finish('mig-done', c.claim_id, 'completed', 'done', 'ok');
  store.settlement.drain(); // the bridge that wrote this database kept its clock anchor, which the rewind below leaves in place
  // Rewind to a database from before W4: no settlement tables or triggers.
  store.db.exec('DROP TRIGGER settlement_terminal; DROP TRIGGER settlement_fence_insert; DROP TRIGGER settlement_fence_update; DROP TABLE settlement_envelopes; DROP TABLE settlement_faults; DROP TABLE settlement_service;');
  store.db.close();
  const { store: again } = reopen(first);
  assert.equal(envelope(again, 'mig-open').due_source, 'backfill');
  assert.equal(envelope(again, 'mig-open').state, 'open');
  assert.equal(envelope(again, 'mig-done'), undefined, 'a finished job is not an open obligation');
  assert.equal(refusal(() => again.transaction(() => again.settlement.assertClaimableInTransaction('mig-done')))?.message, 'assignment finished', 'a claim check on a finished job with no envelope is refused');
  assert.equal(envelope(again, 'mig-done'), undefined, 'the refused claim check inserts no envelope for the finished job');
  const created = Date.parse(again.db.prepare("SELECT created_at FROM assignments WHERE request_id='mig-open'").get().created_at);
  assert.equal(envelope(again, 'mig-open').due_ms, created + again.settlement.config.horizonMs, 'backfill keeps the original deadline');
  again.db.close();
});

test('SubmitReservesEnvelopeInTheAdmittingTransaction', () => {
  const { store } = open({ capacity: 6 });
  submit(store, 'res-1');
  const e = envelope(store, 'res-1');
  assert.equal(e.state, 'open'); assert.equal(e.due_source, 'admission'); assert.equal(e.tenant, 'local'); assert.equal(e.generation, 1);
  assert.match(e.integrity, /^[a-f0-9]{64}$/);
  submit(store, 'res-2');
  const full = refusal(() => submit(store, 'res-3'));
  assert.equal(full?.code, 'settlement_capacity_full');
  assert.equal(full?.subreason, null, 'a bridge with no repair-held row gives no repair-held subreason');
  assert.equal(store.db.prepare("SELECT 1 FROM assignments WHERE request_id='res-3'").get(), undefined, 'a refused submit leaves no job');
  assert.equal(envelope(store, 'res-3'), undefined);
  assert.equal(submit(store, 'res-2').duplicate, true, 'an exact retry of an admitted job is not charged again');
  store.db.close();
});

test('SettledRowsReleaseCapacity', () => {
  const { store } = open({ capacity: 6 });
  submit(store, 'cap-1'); submit(store, 'cap-2');
  const c = claim(store, 'cap-1');
  assert.equal(envelope(store, 'cap-1').fence_ref, `${c.claim_id}:1`, 'the envelope points at the current claim epoch');
  store.finish('cap-1', c.claim_id, 'blocked', 'reason: other, no access to the file', 'BLOCKED: no access');
  assert.deepEqual([envelope(store, 'cap-1').state, envelope(store, 'cap-1').outcome], ['settled', 'blocked']);
  assert.equal(submit(store, 'cap-3').status, 'queued', 'a settled envelope no longer occupies capacity');
  store.cancel('cap-2');
  assert.equal(envelope(store, 'cap-2').outcome, 'cancelled');
  store.db.close();
});

test('DeadlineDrainSettlesQueuedAndClaimedJobs', () => {
  const { store, clock } = open({ horizonMs: 10 * MIN });
  submit(store, 'dl-claimed'); submit(store, 'dl-queued'); submit(store, 'dl-later');
  claim(store, 'dl-claimed');
  clock.t = 5 * MIN; submit(store, 'dl-young');
  clock.t = 11 * MIN;
  const round = store.settlement.drain();
  assert.equal(round.status, 'verified');
  assert.deepEqual(round.ended.sort(), ['dl-claimed', 'dl-later', 'dl-queued']);
  assert.equal(envelope(store, 'dl-queued').outcome, 'capacity_timeout');
  assert.equal(envelope(store, 'dl-claimed').outcome, 'execution_unknown');
  assert.equal(store.db.prepare("SELECT cancelled_reason FROM assignments WHERE request_id='dl-claimed'").get().cancelled_reason, 'settlement_deadline');
  assert.equal(envelope(store, 'dl-young').state, 'open', 'a job before its own deadline is untouched');
  assert.match(refusal(() => claim(store, 'dl-queued'))?.message ?? '', /cancelled/);
  store.db.close();
});

test('PoisonRowIsIsolatedAndTheDrainContinues', () => {
  const { store, clock } = open({ horizonMs: 10 * MIN, budget: 4 });
  submit(store, 'poison'); submit(store, 'healthy-1'); submit(store, 'healthy-2');
  store.db.prepare("UPDATE assignments SET payload='{not json' WHERE request_id='poison'").run();
  clock.t = 11 * MIN;
  const round = store.settlement.drain();
  assert.equal(round.status, 'verified', JSON.stringify(round));
  assert.deepEqual([envelope(store, 'poison').state, envelope(store, 'poison').outcome], ['isolated', 'settlement_fault']);
  assert.equal(store.db.prepare("SELECT status FROM assignments WHERE request_id='poison'").get().status, 'queued', 'no partial business change survives');
  assert.equal(store.db.prepare("SELECT repair_class FROM settlement_faults WHERE request_id='poison'").get().repair_class, 'job_record_unreadable');
  assert.equal(envelope(store, 'healthy-1').outcome, 'capacity_timeout');
  assert.equal(envelope(store, 'healthy-2').outcome, 'capacity_timeout');
  assert.equal(store.settlement.status().isolated, 1, 'an isolated job keeps its charge');
  assert.equal(store.settlement.drain().removed, 0, 'an isolated job is not drained again');
  store.db.close();
});

test('RepairHeldCapacityIsNamedWhenIsolatedRowsFillTheBridge', () => {
  // v3 W4.1 line 225: when the bridge's own capacity fills with entries held for repair, the refusal is
  // settlement_capacity_full with a repair-held-capacity subreason, and the held row keeps its charge.
  const { store, clock } = open({ capacity: 9, horizonMs: 10 * MIN });
  submit(store, 'held'); submit(store, 'gone');
  store.db.prepare("UPDATE assignments SET payload='{' WHERE request_id='held'").run();
  clock.t = 11 * MIN;
  assert.equal(store.settlement.drain().status, 'verified');
  assert.equal(envelope(store, 'held').state, 'isolated');
  assert.equal(envelope(store, 'gone').state, 'settled', 'a settled row releases its charge');
  submit(store, 'after-1'); submit(store, 'after-2');
  const full = refusal(() => submit(store, 'after-3'));
  assert.equal(full?.code, 'settlement_capacity_full');
  assert.equal(full?.subreason, 'repair_held_capacity');
  assert.match(full.message, /^settlement_capacity_full: This bridge already holds 9 of 9 open obligations \(including reserved blocked-transition room\), 1 of them held for repair after a settlement fault\./);
  assert.equal(store.db.prepare("SELECT 1 FROM assignments WHERE request_id='after-3'").get(), undefined, 'a refused submit leaves no job');
  assert.equal(envelope(store, 'after-3'), undefined);
  assert.deepEqual([store.settlement.status().open, store.settlement.status().isolated], [2, 1]);
  store.db.close();
});


// A bridge whose capacity is full only because one row is held for repair (the RepairHeldCapacity fixture, reused).
function repairHeldBridge() {
  const opened = open({ capacity: 9, horizonMs: 10 * MIN });
  const { store, clock } = opened;
  submit(store, 'held'); submit(store, 'gone');
  const original = store.db.prepare("SELECT payload FROM assignments WHERE request_id='held'").get().payload;
  store.db.prepare("UPDATE assignments SET payload='{' WHERE request_id='held'").run();
  clock.t = 11 * MIN;
  assert.equal(store.settlement.drain().status, 'verified');
  assert.equal(envelope(store, 'held').state, 'isolated');
  submit(store, 'after-1'); submit(store, 'after-2');
  assert.equal(refusal(() => submit(store, 'after-3'))?.subreason, 'repair_held_capacity');
  return { ...opened, original };
}
const receipts = (s, id) => s.db.prepare('SELECT action,operator,at,disposition FROM settlement_repair_receipts WHERE request_id=? ORDER BY rowid').all(id);

test('ReconcileRepairsTheExactOriginalAndReleasesItsChargeOnce', () => {
  const { store, original } = repairHeldBridge();
  store.db.prepare('UPDATE assignments SET payload=? WHERE request_id=?').run(original, 'held');
  const receipt = store.settlement.reconcile('held', 'operator');
  assert.deepEqual([receipt.action, receipt.operator, receipt.disposition, receipt.state, receipt.outcome],
    ['reconcile', 'operator', 'capacity_timeout', 'settled', 'capacity_timeout'],
    'the drain normal disposition for a queued job past its due time, not a new outcome');
  assert.equal(store.db.prepare("SELECT status FROM assignments WHERE request_id='held'").get().status, 'cancelled',
    'no re-dispatch: the job is ended, never requeued');
  assert.equal(receipts(store, 'held').length, 1, 'exactly one repair receipt on the fault');
  const replay = store.settlement.reconcile('held', 'operator');
  assert.equal(replay.at, receipt.at, 'an exact replay returns the same receipt');
  assert.equal(receipts(store, 'held').length, 1, 'a second reconcile adds no second receipt');
  assert.equal(submit(store, 'after-3').status, 'queued', 'the released charge admits the next submit');
  assert.equal(store.settlement.view('held').repair_receipts.length, 1, 'readback shows the receipt');
  store.db.close();
});

test('ReconcileWhileStillUnreadableRefusesAndKeepsTheCharge', () => {
  const { store } = repairHeldBridge();
  const unreadable = refusal(() => store.settlement.reconcile('held', 'operator'));
  assert.equal(unreadable?.code, 'settlement_repair_unreadable');
  assert.deepEqual([envelope(store, 'held').state, envelope(store, 'held').outcome], ['isolated', 'settlement_fault']);
  assert.equal(receipts(store, 'held').length, 0, 'a refused reconcile links no receipt');
  assert.equal(refusal(() => submit(store, 'after-3'))?.subreason, 'repair_held_capacity', 'the charge is kept');
  // A record that decodes but is not the exact original under its scope is refused the same way.
  store.db.prepare('UPDATE assignments SET payload=? WHERE request_id=?').run(JSON.stringify(payload('someone-else')), 'held');
  assert.equal(refusal(() => store.settlement.reconcile('held', 'operator'))?.code, 'settlement_repair_mismatch');
  assert.equal(envelope(store, 'held').state, 'isolated');
  assert.equal(receipts(store, 'held').length, 0);
  store.db.close();
});

test('ReconcileRefusesAStubThatOnlyCarriesTheRequestId', () => {
  // v3 W4.1: the operator reconciles the exact original. A decodable stub with the right id is not the original.
  const { store, original } = repairHeldBridge();
  store.db.prepare('UPDATE assignments SET payload=? WHERE request_id=?').run(JSON.stringify({ request_id: 'held' }), 'held');
  assert.equal(refusal(() => store.settlement.reconcile('held', 'operator'))?.code, 'settlement_repair_mismatch');
  assert.deepEqual([envelope(store, 'held').state, envelope(store, 'held').outcome], ['isolated', 'settlement_fault']);
  assert.equal(receipts(store, 'held').length, 0, 'a refused reconcile links no receipt');
  assert.equal(refusal(() => submit(store, 'after-3'))?.subreason, 'repair_held_capacity', 'the charge is kept');
  // Equal in meaning but not in bytes is still not the original.
  store.db.prepare('UPDATE assignments SET payload=? WHERE request_id=?').run(JSON.stringify(JSON.parse(original), null, 1), 'held');
  assert.equal(refusal(() => store.settlement.reconcile('held', 'operator'))?.code, 'settlement_repair_mismatch');
  store.db.prepare('UPDATE assignments SET payload=? WHERE request_id=?').run(original, 'held');
  assert.equal(store.settlement.reconcile('held', 'operator').state, 'settled', 'the exact original reconciles');
  assert.equal(envelope(store, 'held').payload_digest, createHash('sha256').update(original).digest('hex'));
  store.db.close();
});

test('EnvelopeFromBeforeThePayloadDigestStillDrainsAndReconcilesUnderTheScopeRule', () => {
  // An envelope written before payload_digest existed has none: it drains as before, and reconcile falls back to the
  // scope check and says so in the receipt.
  const opened = open({ capacity: 9, horizonMs: 10 * MIN });
  const { store, clock } = opened;
  const oldRow = id => {
    store.db.prepare('UPDATE settlement_envelopes SET payload_digest=NULL WHERE request_id=?').run(id);
    const e = envelope(store, id);
    const integrity = createHash('sha256').update(JSON.stringify([e.version, e.kind, e.obligation_id, e.request_id ?? null, e.tenant,
      e.owner_hash, e.relationship, e.generation, e.due_ms, e.incarnation])).digest('hex');
    store.db.prepare('UPDATE settlement_envelopes SET integrity=? WHERE request_id=?').run(integrity, id);
  };
  submit(store, 'held'); submit(store, 'gone');
  oldRow('held'); oldRow('gone');
  store.db.prepare("UPDATE assignments SET payload='{' WHERE request_id='held'").run();
  clock.t = 11 * MIN;
  assert.equal(store.settlement.drain().status, 'verified');
  assert.equal(envelope(store, 'gone').state, 'settled', 'a pre-digest envelope drains normally');
  assert.equal(envelope(store, 'held').state, 'isolated');
  store.db.prepare('UPDATE assignments SET payload=? WHERE request_id=?').run(JSON.stringify(payload('held')), 'held');
  const receipt = store.settlement.reconcile('held', 'operator');
  assert.deepEqual([receipt.state, receipt.disposition], ['settled', 'capacity_timeout']);
  assert.equal(receipt.proof, 'scope', 'the receipt records that no payload digest was available');
  store.db.close();
});

test('ReconcileRaceLoserGetsTheExistingReceiptAsAReplay', () => {
  // A second operator's receipt lands between this call's replay check and its insert. The loser re-reads and
  // returns that receipt; it never surfaces a raw constraint error.
  for (const action of ['reconcile', 'attestUnable']) {
    const { store, original } = repairHeldBridge();
    store.db.prepare('UPDATE assignments SET payload=? WHERE request_id=?').run(original, 'held');
    const name = action === 'reconcile' ? 'reconcile' : 'attest-unable';
    const real = store.db.prepare.bind(store.db);
    let raced = false;
    store.db.prepare = sql => {
      if (!raced && /^\s*INSERT INTO settlement_repair_receipts/.test(sql)) {
        raced = true;
        real(`INSERT INTO settlement_repair_receipts(seq,action,request_id,operator,at,disposition) VALUES(?,?,?,?,?,NULL)`)
          .run(envelope(store, 'held').seq, name, 'held', 'rival', '2026-12-15T00:00:00.000Z');
      }
      return real(sql);
    };
    const result = store.settlement[action]('held', 'operator');
    assert.equal(raced, true);
    assert.equal(result.operator, 'rival', `${action}: the loser returns the winner's receipt`);
    assert.equal(receipts(store, 'held').filter(r => r.action === name).length, 1);
    store.db.close();
  }
});

test('ASettleThatChangesNothingMustLeaveARowSettledWithAnOutcome', () => {
  // A kind's own trigger may settle its row first (zero changed rows is normal then), but a row that is not settled,
  // or settled with no outcome, is a fault, not an end.
  const { store, clock } = open({ horizonMs: 10 * MIN, capacity: 6 });
  const at = ms => store.nowMs() + ms;
  store.settlement.registerKind('effect_reconcile', e => {
    store.db.prepare(`UPDATE settlement_envelopes SET state='settled'${e.obligation_id === 'bad' ? '' : ",outcome='expired'"} WHERE seq=?`).run(e.seq);
    return { outcome: 'expired' };
  });
  for (const id of ['bad', 'good']) store.transaction(() => store.settlement.reserveObligationInTransaction({ kind: 'effect_reconcile', obligationId: id, dueMs: at(5 * MIN) }));
  clock.t = 11 * MIN;
  assert.equal(store.settlement.drain().status, 'verified');
  const kindRow = id => ({ ...store.db.prepare("SELECT state,outcome FROM settlement_envelopes WHERE kind='effect_reconcile' AND obligation_id=?").get(id) });
  assert.deepEqual(kindRow('good'), { state: 'settled', outcome: 'expired' }, 'a trigger-settled row with an outcome still ends');
  assert.deepEqual(kindRow('bad'), { state: 'isolated', outcome: 'settlement_fault' }, 'settled with no outcome is isolated, not ended');
  store.db.close();
});

test('ReconcileRefusesARowThatSettledWithNoOutcome', () => {
  const { store, original } = repairHeldBridge();
  store.db.prepare('UPDATE assignments SET payload=? WHERE request_id=?').run(original, 'held');
  store.settlement.onJobDeadline(e => {
    store.db.prepare("UPDATE settlement_envelopes SET state='settled',outcome=NULL WHERE seq=?").run(e.seq);
    return { outcome: 'expired', end() {} };
  });
  assert.equal(refusal(() => store.settlement.reconcile('held', 'operator'))?.code, 'settlement_repair_unreadable');
  assert.deepEqual([envelope(store, 'held').state, envelope(store, 'held').outcome], ['isolated', 'settlement_fault']);
  assert.equal(receipts(store, 'held').length, 0);
  store.db.close();
});

test('AttestUnableKeepsTheChargeAndIsNeverASuccessfulOutcome', () => {
  const { store } = repairHeldBridge();
  const receipt = store.settlement.attestUnable('held', 'operator');
  assert.deepEqual([receipt.action, receipt.disposition, receipt.state, receipt.outcome, receipt.administrative_non_resolution],
    ['attest-unable', null, 'isolated', 'settlement_fault', true]);
  assert.equal(receipts(store, 'held').length, 1);
  assert.equal(store.settlement.attestUnable('held', 'operator').at, receipt.at, 'an exact replay returns the same receipt');
  assert.equal(receipts(store, 'held').length, 1, 'a second attestation adds no second receipt');
  const view = store.settlement.view('held');
  assert.equal(view.administrative_non_resolution, true, 'readback shows administrative non-resolution');
  assert.notEqual(view.outcome, 'completed');
  assert.equal(refusal(() => submit(store, 'after-3'))?.subreason, 'repair_held_capacity',
    'attest-unable releases no capacity: the next submit is still refused for repair-held capacity');
  store.db.close();
});

test('AttestUnableReplayAfterReconcileIsNoLongerANonResolution', () => {
  const { store, original } = repairHeldBridge();
  const attested = store.settlement.attestUnable('held', 'operator');
  store.db.prepare('UPDATE assignments SET payload=? WHERE request_id=?').run(original, 'held');
  store.settlement.reconcile('held', 'operator');
  const replay = store.settlement.attestUnable('held', 'operator');
  assert.equal(replay.at, attested.at, 'the replay returns the same attestation receipt');
  assert.deepEqual([replay.state, replay.administrative_non_resolution], ['settled', false],
    'once reconciled, a replayed attestation does not report the row as unresolved');
  assert.equal(store.settlement.view('held').administrative_non_resolution, false);
  store.db.close();
});

test('ReconcileClosesFaultIncidentAndAttestUnableOnlyAcknowledgesIt', () => {
  const incident = s => s.db.prepare("SELECT i.* FROM settlement_incidents i JOIN settlement_faults f ON f.incident_id=i.incident_id WHERE f.request_id='held'").get();
  { // attest-unable acknowledges (stops paging) but leaves the incident open; reconcile then closes it.
    const { store, original } = repairHeldBridge();
    assert.equal(incident(store).acked_at, null); assert.equal(incident(store).closed_at, null);
    store.settlement.attestUnable('held', 'operator');
    assert.ok(incident(store).acked_at, 'attest-unable acknowledges the fault incident');
    assert.equal(incident(store).acked_by, 'operator');
    assert.equal(incident(store).closed_at, null, 'attest-unable leaves the incident open');
    assert.equal(store.settlement.pendingIncidentNotices().filter(n => n.incident_id === incident(store).incident_id).length, 0,
      'an acknowledged incident no longer pages');
    assert.ok(store.settlement.status().incidents.some(i => i.incident_id === incident(store).incident_id && i.acknowledged),
      'the still-open incident remains visible in status');
    store.db.prepare('UPDATE assignments SET payload=? WHERE request_id=?').run(original, 'held');
    store.settlement.reconcile('held', 'operator');
    assert.ok(incident(store).closed_at, 'reconcile closes the fault incident');
    assert.equal(store.settlement.status().incidents.some(i => i.incident_id === incident(store).incident_id), false,
      'a repaired row no longer lists an open incident');
    store.db.close();
  }
  { // reconcile without a prior ack both acknowledges and closes.
    const { store, original } = repairHeldBridge();
    store.db.prepare('UPDATE assignments SET payload=? WHERE request_id=?').run(original, 'held');
    store.settlement.reconcile('held', 'operator');
    assert.ok(incident(store).acked_at, 'reconcile acknowledges the fault incident');
    assert.ok(incident(store).closed_at, 'reconcile closes the fault incident');
    assert.equal(store.settlement.pendingIncidentNotices().length, 0, 'no reminder or escalation for a repaired row');
    store.db.close();
  }
});

test('IsolatedRowAndAttestationSurviveRestart', () => {
  const first = repairHeldBridge(), { store } = first;
  store.settlement.attestUnable('held', 'operator');
  store.db.close();
  const { store: again } = reopen(first, { capacity: 9, horizonMs: 10 * MIN });
  assert.deepEqual([envelope(again, 'held').state, envelope(again, 'held').outcome], ['isolated', 'settlement_fault'],
    'persistently unrecoverable cases stay visibly fault-isolated on restart');
  assert.equal(again.settlement.view('held').administrative_non_resolution, true, 'the attestation survives restart');
  assert.equal(receipts(again, 'held').length, 1);
  assert.equal(refusal(() => submit(again, 'after-3'))?.subreason, 'repair_held_capacity', 'the charge survives restart');
  again.db.close();
});

test('RequesterMcpCarriesTheTypedCapacityRefusalFields', () => {
  // dalan_submit runs the CLI and surfaces its error body; the typed fields must survive that carry unchanged.
  const body = { code: 'settlement_capacity_full', subreason: 'repair_held_capacity', error: 'settlement_capacity_full: held' };
  const result = cliError({ code: 1, stdout: '', stderr: JSON.stringify(body) }, 'submit', 'after-3');
  assert.equal(result.isError, true);
  assert.deepEqual([result.value.code, result.value.subreason], ['settlement_capacity_full', 'repair_held_capacity']);
});

test('IsolatedJobCannotBeClaimed', () => {
  const { store, clock } = open({ horizonMs: 10 * MIN });
  submit(store, 'iso');
  clock.t = 11 * MIN;
  store.db.prepare("UPDATE assignments SET payload='{' WHERE request_id='iso'").run();
  store.settlement.drain();
  store.db.prepare("UPDATE assignments SET payload=? WHERE request_id='iso'").run(JSON.stringify(payload('iso')));
  assert.equal(refusal(() => claim(store, 'iso'))?.code, 'settlement_fault');
  store.db.close();
});

test('StorageFailureIsNotABadRow', () => {
  const { store, clock } = open({ horizonMs: 10 * MIN, maxDrainAgeMs: MIN });
  submit(store, 'tamper'); submit(store, 'other');
  assert.equal(store.settlement.drain().status, 'verified');
  store.db.prepare("UPDATE settlement_envelopes SET due_ms=due_ms-1 WHERE request_id='tamper'").run();
  clock.t = 11 * MIN;
  const round = store.settlement.drain();
  assert.equal(round.status, 'unverified');
  assert.match(round.reason, /integrity/);
  assert.equal(envelope(store, 'tamper').state, 'open', 'an unverified envelope is not reported as a fault or settled');
  assert.equal(envelope(store, 'other').state, 'open', 'rows after the unverified one are not attempted');
  assert.equal(store.db.prepare('SELECT count(*) n FROM settlement_faults').get().n, 0);
  assert.equal(refusal(() => submit(store, 'blocked-new'))?.code, 'settlement_service_unverified');
  assert.equal(store.settlement.status().service, 'held:due-overdue');
  store.db.close();
});

test('GateHoldsNewRightsWhenTheDrainStops', () => {
  const unarmed = open();
  submit(unarmed.store, 'lib');
  unarmed.clock.t = 10 * MIN;
  assert.equal(claim(unarmed.store, 'lib').duplicate, false, 'a Store with no drain has no settlement gate');
  unarmed.store.db.close();

  const { store, clock } = open({ maxDrainAgeMs: MIN });
  submit(store, 'gate-1'); submit(store, 'gate-2');
  assert.equal(store.settlement.drain().status, 'verified');
  assert.equal(claim(store, 'gate-1').duplicate, false);
  clock.t = 2 * MIN;
  const held = refusal(() => claim(store, 'gate-2'));
  assert.equal(held?.code, 'settlement_service_unverified');
  assert.match(held.message, /heartbeat-unverified/);
  assert.equal(store.settlement.drain().status, 'verified');
  assert.equal(claim(store, 'gate-2').duplicate, false, 'a verified round reopens the gate');
  store.db.close();
});

test('ClaimNearDeadlineIsAnEarlyRefusalNotExpiry', () => {
  const { store, clock } = open({ horizonMs: 10 * MIN, clockUncertaintyMs: 2_000 });
  submit(store, 'near');
  clock.t = 10 * MIN - 1_000;
  // A running bridge drains every tick; the round before this claim is not yet due (cutoff = now - uncertainty).
  assert.equal(store.settlement.drain().ended.length, 0);
  const early = refusal(() => claim(store, 'near'));
  assert.equal(early?.code, 'deadline_unverified');
  assert.equal(envelope(store, 'near').state, 'open');
  assert.equal(store.db.prepare("SELECT status FROM assignments WHERE request_id='near'").get().status, 'queued');
  store.db.close();
});

test('StoreWithoutDrainDoesNotStrandANearDeadlineClaim', () => {
  // A Store used as a library has no drain to end the job, so the early refusal would only strand it.
  const { store, clock } = open({ horizonMs: 10 * MIN, clockUncertaintyMs: 2_000 });
  submit(store, 'lib');
  clock.t = 10 * MIN - 1_000;
  assert.equal(refusal(() => claim(store, 'lib')), null);
  store.db.close();
});

test('OlderBinaryTerminalWritesStillSettle', () => {
  const { store, file } = open();
  submit(store, 'old-bin');
  store.db.close();
  // An older bridge does not know the table but its plain status write still fires the trigger.
  const raw = new DatabaseSync(file);
  raw.exec("PRAGMA recursive_triggers=ON; UPDATE assignments SET status='cancelled',cancelled_reason='expired',cancelled_at='2026-12-14T00:00:00Z' WHERE request_id='old-bin'");
  assert.equal(raw.prepare("SELECT outcome FROM settlement_envelopes WHERE request_id='old-bin'").get().outcome, 'expired');
  raw.close();
});

test('OtherObligationKindsShareCapacityAndNeverOutliveTheirJob', () => {
  // M-514: the job 'host' holds 3 units (itself plus 2 reserved transition slots, which q1 and r1 use); capacity 4 leaves room for exactly one proposal.
  const { store, clock } = open({ horizonMs: 10 * MIN, capacity: 4 });
  submit(store, 'host');
  const tx = fn => store.transaction(fn);
  const at = ms => store.nowMs() + ms;
  // A clarification asked for 60 min is clamped to its job's 10 min deadline: a new obligation never extends the bound.
  const q = tx(() => store.settlement.reserveObligationInTransaction({ kind: 'clarification', obligationId: 'q1', requestId: 'host', dueMs: at(60 * MIN) }));
  assert.equal(q.due_ms, store.settlement.deadlineMs('host'));
  tx(() => store.settlement.reserveObligationInTransaction({ kind: 'proposal', obligationId: 'p1', dueMs: at(5 * MIN) }));
  assert.equal(refusal(() => tx(() => store.settlement.reserveObligationInTransaction({ kind: 'proposal', obligationId: 'p2', dueMs: at(5 * MIN) })))?.code,
    'settlement_capacity_full', 'all kinds charge one capacity');
  assert.ok(store.settlement.settleObligationInTransaction('proposal', 'p1', 'completed'));
  assert.equal(refusal(() => tx(() => store.settlement.reserveObligationInTransaction({ kind: 'proposal', obligationId: 'p3', dueMs: at(1_000) })))?.code,
    'deadline_unverified', 'an already due obligation is not inserted behind the cursor');
  // The drain asks the registered handler. An effect the handler cannot find is isolated, not guessed at.
  // (A row this bridge cannot read at all, kind_unsupported, is covered by the version-skew test in w4-clock.)
  const seen = [];
  store.settlement.registerKind('clarification', e => { seen.push(e.obligation_id); return { outcome: 'expired' }; });
  tx(() => store.settlement.reserveObligationInTransaction({ kind: 'effect_reconcile', obligationId: 'r1', dueMs: at(8 * MIN) }));
  clock.t = 11 * MIN;
  assert.equal(store.settlement.drain().status, 'verified');
  assert.deepEqual(seen, ['q1']);
  const kindRow = (kind, id) => store.db.prepare('SELECT state,outcome FROM settlement_envelopes WHERE kind=? AND obligation_id=?').get(kind, id);
  assert.deepEqual({ ...kindRow('clarification', 'q1') }, { state: 'settled', outcome: 'expired' });
  assert.deepEqual({ ...kindRow('effect_reconcile', 'r1') }, { state: 'isolated', outcome: 'settlement_fault' });
  assert.equal(store.db.prepare("SELECT repair_class FROM settlement_faults WHERE obligation_id='r1'").get().repair_class, 'disposition_refused');
  assert.equal(envelope(store, 'host').outcome, 'capacity_timeout');
  store.db.close();
});

test('JobDeadlineHookEndsAParkedJobItsOwnWay', () => {
  const { store, clock } = open({ horizonMs: 10 * MIN });
  submit(store, 'parked'); submit(store, 'plain');
  const ends = [];
  store.settlement.onJobDeadline((e, a) => a.request_id === 'parked'
    ? { outcome: 'blocked', end: () => { ends.push(a.request_id); store.cancelInTransaction(a.request_id, 'settlement_deadline', 'system'); } } : null);
  clock.t = 11 * MIN;
  const round = store.settlement.drain();
  assert.deepEqual(round.ended.sort(), ['parked', 'plain']);
  assert.deepEqual(ends, ['parked']);
  assert.equal(envelope(store, 'parked').outcome, 'blocked');
  assert.equal(envelope(store, 'plain').outcome, 'capacity_timeout');
  store.db.close();
});

test('AlertedFaultsAreMarkedByIncident', () => {
  const { store, clock } = open({ horizonMs: 10 * MIN });
  submit(store, 'bad');
  store.db.prepare("UPDATE assignments SET payload='{' WHERE request_id='bad'").run();
  clock.t = 11 * MIN;
  store.settlement.drain();
  const [fault] = store.settlement.unalertedFaults();
  assert.equal(fault.request_id, 'bad');
  store.settlement.markFaultsAlerted([fault.incident_id]);
  assert.deepEqual(store.settlement.unalertedFaults(), []);
  store.db.close();
});

// A transient refusal (a delivery still being reconciled) must not cost a lane: the row stays open and charged, the
// gate stays open over a short backoff, and the next attempt after the backoff ends the job. The round that leaves it
// deferred cannot prove the tenant empty of due work (M-185, v3:330), so it is not a verified round.
test('TransientCancelRefusalIsRetriedThenSettles', () => {
  const { store, clock } = open({ horizonMs: 10 * MIN, intervalMs: 5_000 });
  submit(store, 'blip'); submit(store, 'steady');
  const cancel = store.cancelInTransaction.bind(store);
  let blips = 1;
  store.cancelInTransaction = (id, ...rest) => {
    if (id === 'blip' && blips-- > 0) throw new Error('uncertain_delivery: reconcile first');
    return cancel(id, ...rest);
  };
  // A running bridge drains every tick: the last verified round was shortly before the deadline.
  clock.t = 10 * MIN - 10_000;
  assert.equal(store.settlement.drain().status, 'verified');
  clock.t = 10 * MIN + 30_000;
  const first = store.settlement.drain();
  assert.deepEqual([first.status, first.deferred], ['unverified', 1], JSON.stringify(first));
  assert.match(first.reason, /^settlement_retry_deferred/);
  assert.deepEqual(first.ended, ['steady']);
  assert.equal(envelope(store, 'blip').state, 'open', 'a transient refusal keeps the obligation open');
  assert.equal(store.db.prepare('SELECT count(*) n FROM settlement_faults').get().n, 0, 'a transient refusal is not a fault');
  assert.equal(store.settlement.gate().status, 'qualified', 'a row in backoff does not hold the gate');
  assert.equal(store.db.prepare('SELECT attempts FROM settlement_retries').get().attempts, 1);
  clock.t += 5_000;
  const second = store.settlement.drain();
  assert.deepEqual(second.ended, ['blip'], JSON.stringify(second));
  assert.equal(envelope(store, 'blip').outcome, 'capacity_timeout');
  assert.equal(store.db.prepare('SELECT count(*) n FROM settlement_retries').get().n, 0);
  store.db.close();
});

test('TransientRefusalIsIsolatedAfterTheRetryLimitAndAlertsByJob', () => {
  const { store, clock } = open({ horizonMs: 10 * MIN, intervalMs: 5_000, retryLimit: 3 });
  submit(store, 'stuck');
  store.cancelInTransaction = () => { throw new Error('uncertain_delivery: reconcile first'); };
  clock.t = 11 * MIN;
  const rounds = [];
  for (const wait of [0, 5_000, 10_000]) {
    clock.t += wait;
    rounds.push(store.settlement.drain());
  }
  assert.deepEqual(rounds.map(r => [r.status, r.deferred]), [['unverified', 1], ['unverified', 1], ['verified', 0]]);
  assert.deepEqual([envelope(store, 'stuck').state, envelope(store, 'stuck').outcome], ['isolated', 'settlement_fault']);
  assert.deepEqual(store.settlement.unalertedFaults().map(f => [f.request_id, f.repair_class]), [['stuck', 'disposition_refused']]);
  store.db.close();
});

// M-185: a row waiting out a retry backoff is still due work. The round does not record the tenant empty, shows the row
// as deferred, and the oldest-due watchdog ages it from its deadline, not from its next attempt.
test('RowInRetryBackoffIsDueButDeferredNotHidden', () => {
  const { store, clock } = open({ horizonMs: 10 * MIN, intervalMs: 5_000, retryLimit: 10 });
  submit(store, 'stuck');
  store.cancelInTransaction = () => { throw new Error('uncertain_delivery: reconcile first'); };
  store.settlement.drain();
  clock.t = 10 * MIN + 5_000;
  const first = store.settlement.drain();
  assert.equal(first.deferred, 1, JSON.stringify(first));
  assert.equal(store.db.prepare('SELECT empty FROM settlement_service WHERE id=1').get().empty, 0, 'a deferred due row is not an empty tenant');
  assert.equal(envelope(store, 'stuck').state, 'open');
  // Drain every interval until the row is overdue past maxOldestDueAgeMs (60 s) while still in backoff.
  for (let t = 5_000; t <= 65_000; t += 5_000) { clock.t = 10 * MIN + 5_000 + t; store.settlement.drain(); }
  assert.ok(store.db.prepare('SELECT next_ms FROM settlement_retries').get().next_ms > store.nowMs(), 'still in backoff');
  assert.equal(store.settlement.gate().reason, 'due-overdue', 'the watchdog sees the overdue row');
  store.db.close();
});

// Jobs older than the horizon get an already-overdue envelope at first start. The drain settles them at its budget;
// that backlog must not hold every submit and claim through the gate while it does.
test('BackfilledOverdueBacklogDoesNotHoldTheGate', () => {
  const { store, file } = open();
  for (let i = 0; i < 12; i++) submit(store, `old-${i}`);
  store.db.exec('DROP TRIGGER settlement_terminal; DROP TRIGGER settlement_fence_insert; DROP TRIGGER settlement_fence_update; DROP TABLE settlement_envelopes; DROP TABLE settlement_faults; DROP TABLE settlement_service;');
  store.db.prepare('UPDATE assignments SET created_at=?').run(new Date(Date.now() - 9 * 86_400_000).toISOString());
  store.db.close();
  const { store: again, clock } = open({ budget: 2, maxOldestDueAgeMs: MIN, maxDrainAgeMs: 10 * MIN, intervalMs: 5_000 }, file);
  assert.equal(again.db.prepare("SELECT count(*) n FROM settlement_envelopes WHERE due_source='backfill'").get().n, 12);
  assert.equal(again.settlement.drain().status, 'verified');
  clock.t = 2 * MIN;
  assert.equal(again.settlement.drain().status, 'verified');
  assert.ok(again.db.prepare("SELECT count(*) n FROM settlement_envelopes WHERE state='open'").get().n > 0, 'backlog remains');
  assert.equal(again.settlement.gate().status, 'qualified', 'a backfill backlog does not hold the gate');
  // Falsifier: the same rows counted as admitted deadlines do hold it.
  again.db.exec("DROP TRIGGER IF EXISTS settlement_envelopes_no_update");
  again.db.prepare("UPDATE settlement_envelopes SET due_source='admission'").run();
  assert.equal(again.settlement.gate().reason, 'due-overdue');
  again.db.close();
});

test('storage failure in a later row preserves only the durably settled prefix', () => {
  const { store, clock, file } = open({ horizonMs: 10 * MIN, budget: 3 });
  for (const id of ['prefix', 'writer-fault', 'unattempted']) submit(store, id);
  assert.equal(store.settlement.drain().status, 'verified');
  const before = store.db.prepare('SELECT * FROM settlement_service').get();
  const cancelled = store.cancelInTransaction.bind(store);
  const attempted = [];
  store.cancelInTransaction = (id, ...args) => {
    attempted.push(id);
    const result = cancelled(id, ...args);
    if (id === 'writer-fault') throw Object.assign(new Error('synthetic storage I/O failure'), {
      code: 'ERR_SQLITE_ERROR', errcode: 10,
    });
    return result;
  };
  clock.t = 11 * MIN;
  const round = store.settlement.drain();
  assert.equal(round.status, 'unverified');
  assert.equal(round.reason, 'synthetic storage I/O failure');
  assert.deepEqual(round.ended, ['prefix']);
  assert.deepEqual(attempted, ['prefix', 'writer-fault']);
  assert.deepEqual(store.db.prepare('SELECT * FROM settlement_service').get(), before, 'partial work is not a verified opportunity');
  const reopened = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(['prefix', 'writer-fault', 'unattempted'].map(id => {
      const e = envelope({ db: reopened }, id);
      const a = reopened.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
      return [e.state, e.outcome, a.status];
    }), [['settled', 'capacity_timeout', 'cancelled'], ['open', null, 'queued'], ['open', null, 'queued']]);
    assert.equal(reopened.prepare('SELECT count(*) n FROM settlement_faults').get().n, 0, 'no invented disposition');
  } finally { reopened.close(); }
  assert.deepEqual(store.settlement.settleDueOriginal('writer-fault'), { settlement: 'unknown', reason: 'writer_unverified' });
  store.cancelInTransaction = cancelled;
  const retry = store.settlement.drain();
  assert.equal(retry.status, 'verified');
  assert.deepEqual(retry.ended, ['writer-fault', 'unattempted']);
  store.db.close();
});

test('a concurrently ended captured row is not reported as another drain transition', () => {
  const { store, clock } = open({ horizonMs: 10 * MIN, budget: 3 });
  for (const id of ['first', 'owner-cancelled', 'last']) submit(store, id);
  assert.equal(store.settlement.drain().status, 'verified');
  clock.t = 11 * MIN;
  const transaction = store.transaction.bind(store);
  store.transaction = fn => {
    const result = transaction(fn);
    if (envelope(store, 'first').state === 'settled' && envelope(store, 'owner-cancelled').state === 'open') {
      // A different terminal operation acquires the writer when the first
      // row commits. The round must re-read rather than reuse stale state.
      store.transaction = transaction;
      store.cancel('owner-cancelled');
    }
    return result;
  };
  const round = store.settlement.drain();
  assert.equal(round.status, 'verified');
  assert.equal(round.removed, 2);
  assert.deepEqual(round.ended, ['first', 'last']);
  assert.equal(envelope(store, 'owner-cancelled').outcome, 'cancelled');
  store.db.close();
});

test('a paused or unverified round still yields exact committed owner and waiter notices once', ()=>{
  for(const kind of ['paused','unverified','verified']) {
    const {store,clock,file}=open({horizonMs:10*MIN,budget:3});
    try {
      for(const id of ['notice-prefix','notice-next','notice-last'])submit(store,id);
      assert.equal(store.settlement.drain().status,'verified');
      const cancel=store.cancelInTransaction.bind(store);
      store.cancelInTransaction=(id,...args)=>{
        const result=cancel(id,...args);
        if(kind==='paused'&&id==='notice-prefix')
          store.db.exec("UPDATE settlement_profile SET version_state='version_unverified' WHERE id=1");
        if(kind==='unverified'&&id==='notice-next')
          throw Object.assign(new Error('synthetic storage I/O failure'),{code:'ERR_SQLITE_ERROR',errcode:10});
        return result;
      };
      clock.t=11*MIN;
      const round=store.settlement.drain();
      assert.equal(round.status,kind);
      const notices=()=>{
        const table=store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='settlement_terminal_notices'").get();
        return table?store.db.prepare('SELECT request_id FROM settlement_terminal_notices ORDER BY seq').all().map(row=>row.request_id):[];
      };
      const expected=kind==='verified'?['notice-prefix','notice-next','notice-last']:['notice-prefix'];
      assert.deepEqual(notices(),expected,kind+': each notice belongs to a committed row');
      const reopened=new DatabaseSync(file,{readOnly:true});
      try {assert.equal(reopened.prepare('SELECT count(*) n FROM settlement_terminal_notices').get().n,expected.length);}
      finally {reopened.close();}
      const waiters=new Map(['notice-prefix','notice-next','notice-last'].map(id=>[id,{timer:id}]));
      const responses=[], fault=[];
      let summaryFails=true;
      const flush=()=>answerSettledDeadlineWaiters({waiters,lookup:store.settlement.terminalNotice,
        summary:id=>{if(id==='notice-prefix'&&summaryFails)throw Error('synthetic summary failure');return {id};},
        clear:()=>{},send:(waiter,body)=>responses.push(body.id),onError:id=>fault.push(id)});
      flush();
      summaryFails=false; flush(); flush();
      assert.deepEqual(fault,['notice-prefix']);
      assert.deepEqual(responses.slice().sort(),expected.slice().sort());
      assert.deepEqual(responses.length,new Set(responses).size,'no duplicate waiter response');
      for(const id of expected) assert.equal(store.db.prepare("SELECT count(*) n FROM continuing_events WHERE request_id=? AND kind='cancelled'").get(id).n,1,
        'the existing durable owner inbox event survives and is not emitted twice');
    } finally {store.db.close();}
  }
});
