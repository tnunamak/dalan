import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { backupDatabase } from '../src/db-backup.mjs';
import { createBackupAlertMonitor } from '../src/backup-alert.mjs';
import { historyState, homeIdOf, latestWitness, writeWitness } from '../src/restore-witness.mjs';

const MAX_AGE = 60_000;
const opaqueId = /^backup_[a-f0-9]{64}$/u;
function fixture(t, { backup = true, preUpgrade = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w4-backup-alert-'));
  const file = path.join(root, 'main.db'), witnessRoot = path.join(root, 'witness');
  const receiptDir = path.join(root, 'operator-receipts'), receiptFile = path.join(receiptDir, 'backup-alert-receipts.db');
  fs.mkdirSync(receiptDir, { mode: 0o700 });
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const store = new Store(file, { elapsedNow: () => 0, settlement: { intervalMs: 0 } });
  try {
    store.submit({ schema_version: 1, request_id: 'backup-alert-fixture-job', brief: 'private fixture job not for the alert',
      inputs: [], expected_output: 'fixture', execution_scope: 'read-only' }, { mode: 'none' }, '', 'owner');
  } finally { store.db.close(); }
  const homeId = homeIdOf(file), operator = Symbol('authorized local operator');
  const done = backup ? backupDatabase(file, { out: path.join(root, 'retained.bak'), witnessRoot }) : null;
  let elapsed = done === null ? 10 : Date.parse(latestWitness(witnessRoot, homeId).at);
  if (preUpgrade) writeWitness(witnessRoot, homeId, {
    kind: 'pre-upgrade', state: historyState(file), issuer: null, copy: 'pre-upgrade.bak',
  });
  const monitor = (publish, options) => createBackupAlertMonitor({
    enabled: true, homeId, witnessRoot, receiptDir, operatorCapability: operator, maxAgeMs: MAX_AGE,
    publish, now: () => elapsed, ...options,
  });
  const receipts = () => {
    const db = new DatabaseSync(receiptFile, { readOnly: true });
    try { return db.prepare('SELECT key_sha256, state, result_json FROM sent').all(); } finally { db.close(); }
  };
  const lockWriter = () => {
    const writer = new DatabaseSync(file);
    writer.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
    t.after(() => { writer.exec('ROLLBACK'); writer.close(); });
    const competing = new DatabaseSync(file);
    try {
      competing.exec('PRAGMA busy_timeout=0');
      assert.throws(() => competing.prepare('SELECT * FROM assignments').all(), /locked/);
    } finally { competing.close(); }
  };
  return { root, file, homeId, witnessRoot, receiptDir, receiptFile, done, operator, monitor, receipts,
    lockWriter, advance: n => { elapsed += n; } };
}

test('the latest good backup becomes overdue on its configured boundary even with the main Store unavailable', async t => {
  const x = fixture(t, { preUpgrade: true }), attempts = [];
  const publish = async alert => { attempts.push(alert); return true; };
  const monitor = x.monitor(publish);
  x.lockWriter();
  x.advance(MAX_AGE - 1);
  assert.deepEqual(await monitor.check(x.operator), { status: 'backup_fresh', checkpoint_generation: x.done.witness_generation });
  assert.equal(fs.existsSync(x.receiptFile), false);
  x.advance(1);
  const first = await monitor.check(x.operator);
  assert.equal(first.status, 'accepted_by_sink');
  assert.equal(first.receipt.code, 'backup_overdue');
  assert.equal(first.receipt.audience, 'operator');
  assert.equal(first.receipt.checkpoint_generation, x.done.witness_generation, 'a pre-upgrade checkpoint does not refresh ordinary backup freshness');
  assert.match(first.receipt.incident_id, opaqueId);
  assert.deepEqual(await x.monitor(publish).check(x.operator), first, 'restart recovers the same local receipt without another alert attempt');
  assert.deepEqual(attempts, [first.receipt]);
  assert.equal(x.receipts().length, 1);
  assert.equal(x.receipts()[0].state, 'delivered'); // existing ledger's internal acceptance representation
  assert.ok(!JSON.stringify(attempts).includes(x.root));
  assert.ok(!JSON.stringify(attempts).includes('private fixture'));
});

test('a typed failed backup uses an independent private receipt, with no raw error or path leaking to its sink', async t => {
  const x = fixture(t, { backup: false }), attempts = [];
  const publish = async alert => { attempts.push(alert); return true; };
  x.lockWriter();
  let failure;
  try { backupDatabase(x.file, { out: path.join(x.root, 'absent', 'private-copy.bak'), witnessRoot: x.witnessRoot }); }
  catch (error) { failure = error; }
  assert.equal(failure.code, 'backup_failed', 'actual backup path returns the typed failure without a writer');
  const input = { attemptId: 'synthetic-schedule-1', errorCode: failure.code, raw: failure.message };
  const ordinaryMonitor = x.monitor(publish);
  assert.deepEqual(await ordinaryMonitor.check(x.operator), { status: 'backup_monitor_unverified' });
  assert.deepEqual(await ordinaryMonitor.failed(Symbol('foreign'), input), { status: 'unavailable' });
  assert.equal(fs.existsSync(x.receiptFile), false);
  const first = await ordinaryMonitor.failed(x.operator, input);
  assert.equal(first.status, 'accepted_by_sink');
  assert.deepEqual(Object.keys(first.receipt).sort(), ['audience', 'code', 'incident_id']);
  assert.equal(first.receipt.code, 'backup_failed');
  assert.match(first.receipt.incident_id, opaqueId);
  assert.deepEqual(await x.monitor(publish).failed(x.operator, input), first);
  assert.deepEqual(attempts, [first.receipt]);
  assert.equal(x.receipts().length, 1);
  assert.ok(!JSON.stringify(first).includes('private-copy'));
});

test('rejected, uncertain and missing sink acceptance never become a delivery claim', async t => {
  const x = fixture(t);
  x.advance(MAX_AGE);
  const input = { attemptId: 'generically-refused', errorCode: 'backup_failed' };
  assert.deepEqual(await x.monitor().check(x.operator), { status: 'backup_monitor_unverified', code: 'backup_overdue' });
  assert.equal(fs.existsSync(x.receiptFile), false);
  const declines = x.monitor(async () => false);
  assert.equal((await declines.failed(x.operator, input)).status, 'backup_alert_not_accepted');
  assert.equal(x.receipts()[0].state, 'retryable');

  let invoked = 0, aborted = false;
  const stalls = x.monitor((_alert, { signal }) => {
    invoked++;
    signal.addEventListener('abort', () => { aborted = true; });
    return new Promise(() => {});
  }, { timeoutMs: 15 });
  const ambiguous = await stalls.check(x.operator);
  assert.equal(ambiguous.status, 'backup_alert_unconfirmed');
  assert.equal(aborted, true);
  assert.deepEqual(await x.monitor(async () => { invoked++; return true; }).check(x.operator), ambiguous);
  assert.equal(invoked, 1, 'an unresolved attempt is not retried after restart');
  assert.deepEqual(x.receipts().map(r => r.state).sort(), ['pending', 'retryable']);
});

test('missing witness tail, unknown clock and unsafe receipt custody cannot report a verified alert', async t => {
  const x = fixture(t, { preUpgrade: true });
  const never = async () => assert.fail('unverified or disabled monitor must not publish');
  const monitor = x.monitor(never);
  x.advance(MAX_AGE);
  assert.deepEqual(await x.monitor(never, { now: () => 0 }).check(x.operator), { status: 'backup_monitor_unverified' });
  fs.chmodSync(x.receiptDir, 0o755);
  assert.deepEqual(await monitor.check(x.operator), { status: 'backup_monitor_unverified', code: 'backup_overdue' });
  fs.chmodSync(x.receiptDir, 0o700);
  const generation = latestWitness(x.witnessRoot, x.homeId).witness_generation;
  fs.rmSync(path.join(x.witnessRoot, x.homeId, `checkpoint-${String(generation).padStart(10, '0')}.json`));
  assert.deepEqual(await x.monitor(never).check(x.operator), { status: 'backup_monitor_unverified' });
  assert.equal(fs.existsSync(x.receiptFile), false);
  assert.deepEqual(await createBackupAlertMonitor().check(x.operator), { status: 'disabled' });
});
