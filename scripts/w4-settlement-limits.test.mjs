import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, loadRedeliveryLimits } from '../src/store.mjs';
import { SETTLEMENT_DEFAULTS } from '../src/w4-settlement.mjs';
import { requireConfirmation, scopeSnapshot } from '../src/scope-confirmation.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-w4-limits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'limits.json');
  return value => {
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
    return loadRedeliveryLimits(path);
  };
}

test('omitting the new limits preserves Store defaults and either key can be set alone', t => {
  const configure = fixture(t);
  const omitted = configure({});
  assert.equal(Object.hasOwn(omitted, 'settlementCapacity'), false);
  assert.equal(Object.hasOwn(omitted, 'settlementHorizonMs'), false);
  const capacityOnly = configure({ settlement_capacity: 3 });
  assert.equal(capacityOnly.settlementCapacity, 3);
  assert.equal(Object.hasOwn(capacityOnly, 'settlementHorizonMs'), false);
  const horizonOnly = configure({ settlement_horizon_ms: 7_200_000 });
  assert.equal(horizonOnly.settlementHorizonMs, 7_200_000);
  assert.equal(Object.hasOwn(horizonOnly, 'settlementCapacity'), false);
  const store = new Store(':memory:', { limits: omitted });
  try {
    assert.equal(store.settlement.config.capacity, SETTLEMENT_DEFAULTS.capacity);
    assert.equal(store.settlement.config.horizonMs, SETTLEMENT_DEFAULTS.horizonMs);
  } finally { store.db.close(); }
});

test('inclusive limits boundaries are accepted and reach the Store', t => {
  const configure = fixture(t);
  for (const [capacity, horizonMs] of [[3, 3_600_000], [100_000, 2_592_000_000]]) {
    const limits = configure({ settlement_capacity: capacity, settlement_horizon_ms: horizonMs });
    assert.equal(limits.settlementCapacity, capacity);
    assert.equal(limits.settlementHorizonMs, horizonMs);
    const store = new Store(':memory:', { limits });
    try {
      assert.equal(store.settlement.config.capacity, capacity);
      assert.equal(store.settlement.config.horizonMs, horizonMs);
    } finally { store.db.close(); }
  }
});

test('out-of-range, noninteger and nonnumeric settlement limits are rejected', t => {
  const configure = fixture(t);
  for (const [key, values] of [
    ['settlement_capacity', [0, 1, 2, 100_001, 1.5, '2', null, false]], // below 1 + reserved transitions (3) admits no job
    ['settlement_horizon_ms', [3_599_999, 2_592_000_001, 3_600_000.5, '3600000', null, true]],
  ]) {
    for (const value of values)
      assert.throws(() => configure({ [key]: value }), new RegExp(key), key + ' ' + JSON.stringify(value));
  }
});

const MIN = 60_000;
const admitJob = (store, id) => store.submit({ schema_version: 1, request_id: id, brief: `limits ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only' }, { mode: 'none' }, '', 'owner', ...Array(24).fill(undefined), 'owner-digest');
const refusal = fn => { try { fn(); } catch (error) { return error; } return null; };

// M-182 (v3 W4.1 line 332, Amendment 2 line 38): a held scope confirmation for a job that is not admitted yet is new intake, so the version pause
// refuses it like a submit. An obligation of a job that already holds its envelope is not intake and is still reserved.
test('a held scope confirmation for a job not yet admitted is refused while intake is paused', () => {
  const store = new Store(':memory:', { elapsedNow: () => 0 });
  try {
    admitJob(store, 'admitted');
    store.db.prepare("UPDATE settlement_profile SET version_state='version_unverified' WHERE id=1").run();
    const payload = { request_id: 'held-outside-scope', brief: 'b', inputs: [{ github_repo: 'acme/other', base_sha: 'a'.repeat(40) }], expected_output: 'e', execution_scope: 'read-only' };
    const snapshot = scopeSnapshot({ payload, worker: 'alpha', delivery: 'none', disclosure: null, execution: 'none', exceeds: ['repo'] });
    const error = refusal(() => store.transaction(() => requireConfirmation(store.db, { snapshot, ownerHash: 'o'.repeat(64), nowMs: store.nowMs(), stamp: store.stamp })));
    assert.equal(error?.code, 'settlement_version_unverified');
    assert.equal(store.db.prepare("SELECT count(*) n FROM scope_confirmations WHERE request_id='held-outside-scope'").get().n, 0, 'the hold rolled back with the refusal');
    assert.equal(store.db.prepare("SELECT count(*) n FROM settlement_envelopes WHERE kind='proposal'").get().n, 0);
    const own = store.transaction(() => store.settlement.reserveObligationInTransaction({ kind: 'proposal', obligationId: 'scope:own', requestId: 'admitted', dueMs: store.nowMs() + 10 * MIN }));
    assert.equal(own.state, 'open', 'an obligation of an admitted job is not new intake');
  } finally { store.db.close(); }
});

// M-514 (v3:327): admission reserves room for an admitted job's later blocked transitions (clarification and
// uncertain-effect reconcile) against the same bound. Filling the bound therefore refuses a new admission, while
// the admitted job's later transitions still succeed and do not push occupancy over capacity.
test('admission reserves blocked-transition room so a full bound refuses new jobs, not later transitions', () => {
  const store = new Store(':memory:', { elapsedNow: () => 0, limits: { ...loadRedeliveryLimits(null), settlementCapacity: 6 } });
  try {
    admitJob(store, 'full-1'); admitJob(store, 'full-2');
    assert.equal(refusal(() => admitJob(store, 'full-3'))?.code, 'settlement_capacity_full', 'no room for a third job plus its reserved transitions');
    assert.equal(store.settlement.status().intake, 'closed_until_capacity');
    assert.equal(Object.hasOwn(store.settlement.status(), 'over_capacity'), false);
    const reconcile = store.transaction(() => store.settlement.reserveObligationInTransaction({ kind: 'effect_reconcile', obligationId: 'notice:1:1', requestId: 'full-1', dueMs: store.nowMs() + 30 * MIN, transition: true }));
    assert.equal(reconcile.state, 'open');
    const clarification = store.transaction(() => store.settlement.reserveObligationInTransaction({ kind: 'clarification', obligationId: 'full-1:q1', requestId: 'full-1', dueMs: store.nowMs() + 30 * MIN }));
    assert.equal(clarification.state, 'open', 'clarification uses the second reserved slot instead of being refused at capacity');
    const status = store.settlement.status();
    assert.equal(status.open, 4);
    assert.equal(status.capacity, 6);
    assert.equal(status.intake, 'closed_until_capacity');
    assert.equal(Object.hasOwn(status, 'over_capacity'), false);
  } finally { store.db.close(); }
});

// M-247 (v3:334): status must not show intake open while the recovery backlog refuses every submit;
// intake names the same reason the submit refusal carries, and reopens once the backlog is settled.
test('status intake names the recovery backlog while it refuses submits, and reopens after catch-up', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-w4-intake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'bridge.db');
  // An honest elapsed clock makes the rows overdue by the 10 minutes the host was down; the raised oldest-due bound keeps the
  // service-age watchdog out of the way, so this test is about the recovery backlog (the bound is the service reference maximum).
  const settlement = { intervalMs: 0, horizonMs: 10 * MIN, budget: 2, maxOldestDueAgeMs: 1_000_000 };
  const start = Date.now();
  const first = new Store(file, { elapsedNow: () => 0, now: () => start, bootId: 'boot-a', settlement });
  for (const id of ['due-1', 'due-2', 'due-3']) admitJob(first, id);
  first.settlement.drain(); // the bridge that wrote this database anchored its clock
  first.db.close();
  // The host was down for 20 minutes on the same boot: elapsed time and wall time both moved on by that much.
  const later = start + 20 * MIN;
  const store = new Store(file, { elapsedNow: () => 20 * MIN, now: () => later, bootId: first.leaseBootId, settlement });
  try {
    store.settlement.drain();
    assert.equal(refusal(() => admitJob(store, 'fresh'))?.reason, 'recovery-backlog');
    assert.equal(store.settlement.status().intake, 'recovery-backlog');
    store.settlement.drain();
    assert.equal(store.settlement.status().intake, 'open');
    admitJob(store, 'fresh');
  } finally { store.db.close(); }
});

// M-247 (v3:334): the same for a held service gate: while gate() is held and submits are refused
// settlement_service_unverified, status intake says so instead of 'open'.
test('status intake names a held service gate while it refuses submits', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-w4-intake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const c = { mono: 1_000_000, wall: Date.now() };
  const store = new Store(join(dir, 'bridge.db'), { elapsedNow: () => c.mono, wallNow: () => c.wall, bootId: 'boot-a',
    settlement: { intervalMs: 0, horizonMs: 10 * MIN, maxDrainAgeMs: MIN, maxOldestDueAgeMs: MIN, clockUncertaintyMs: 2000 } });
  try {
    admitJob(store, 'stall');
    assert.equal(store.settlement.drain().status, 'verified');
    store.db.prepare("UPDATE settlement_envelopes SET due_ms=due_ms-1 WHERE request_id='stall'").run();
    c.mono += 11 * MIN; c.wall += 11 * MIN;
    assert.equal(store.settlement.drain().status, 'unverified');
    assert.equal(store.settlement.gate().status, 'held');
    assert.equal(refusal(() => admitJob(store, 'fresh'))?.code, 'settlement_service_unverified');
    assert.equal(store.settlement.status().intake, 'settlement_service_unverified');
  } finally { store.db.close(); }
});
