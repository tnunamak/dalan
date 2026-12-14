import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAlerts } from '../src/alerts.mjs';
import { Store } from '../src/store.mjs';

const MIN = 60_000;
const brief = 'private fixture work detail not for alerts';

function fixture(t, id) {
  const root = mkdtempSync(join(tmpdir(), 'dalan-w4-alert-'));
  const prior = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, DALAN_ALERTS_FILE: process.env.DALAN_ALERTS_FILE };
  Object.assign(process.env, { HOME: root, TMPDIR: root, DALAN_ALERTS_FILE: join(root, 'no-config') });
  t.after(() => {
    for (const [k, v] of Object.entries(prior)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });
  let elapsed = 0;
  const store = new Store(join(root, 'store.db'), {
    elapsedNow: () => elapsed, capacity: 6, settlement: { intervalMs: 0, horizonMs: 10 * MIN },
  });
  t.after(() => store.db.close());
  store.submit({
    schema_version: 1, request_id: id, brief, inputs: [],
    expected_output: 'a fixture result', execution_scope: 'read-only',
  }, { mode: 'none' }, '', 'owner');
  store.db.prepare("UPDATE assignments SET payload='{not json' WHERE request_id=?").run(id);
  elapsed = 11 * MIN;
  assert.equal(store.settlement.drain().status, 'verified');
  assert.equal(store.settlement.status().isolated, 1);
  const [fault] = store.settlement.unalertedFaults();
  assert.equal(fault.request_id, id);
  assert.equal(fault.repair_class, 'job_record_unreadable');
  assert.ok(fault.incident_id);
  return { store, fault };
}

function hasSafeMessage(message, fault) {
  assert.ok(message.startsWith('settlement_fault:'));
  for (const field of [fault.request_id, fault.repair_class, fault.incident_id])
    assert.ok(message.includes(field), field);
  assert.ok(!message.includes(brief));
}

test('a confirmed publisher sends the isolated fault once', async t => {
  const { store, fault } = fixture(t, 'fault_confirmed');
  const sent = [];
  const publisher = { alert: (title, message, key) => {
    if (message.startsWith('settlement_fault:')) sent.push({ title, message, key });
    return true;
  } };
  await checkAlerts(store, () => {}, publisher);
  assert.equal(sent.length, 1);
  hasSafeMessage(sent[0].message, fault);
  assert.equal(sent[0].key, 'alert:settlement_fault:' + fault.incident_id);
  assert.deepEqual(store.settlement.unalertedFaults(), []);
  await checkAlerts(store, () => {}, publisher);
  assert.equal(sent.length, 1);
});

test('a publisher that declines leaves the same incident retryable', async t => {
  const { store, fault } = fixture(t, 'fault_retryable');
  const attempts = [];
  const publisher = { alert: (_title, message, key) => {
    if (message.startsWith('settlement_fault:')) attempts.push(key);
    return false;
  } };
  await checkAlerts(store, () => {}, publisher);
  assert.equal(store.settlement.unalertedFaults()[0]?.incident_id, fault.incident_id);
  await checkAlerts(store, () => {}, publisher);
  const key = 'alert:settlement_fault:' + fault.incident_id;
  assert.deepEqual(attempts, [key, key]);
  assert.equal(store.settlement.unalertedFaults()[0]?.incident_id, fault.incident_id);
});

test('without an attention publisher the alert is logged but not marked', async t => {
  const { store, fault } = fixture(t, 'fault_logged');
  const logs = [];
  await checkAlerts(store, entry => logs.push(entry));
  const notices = logs.filter(x => x.kind === 'alert' && x.message?.startsWith('settlement_fault:'));
  assert.equal(notices.length, 1);
  hasSafeMessage(notices[0].message, fault);
  assert.equal(store.settlement.unalertedFaults()[0]?.incident_id, fault.incident_id);
});
