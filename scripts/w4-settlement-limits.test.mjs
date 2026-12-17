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
  const capacityOnly = configure({ settlement_capacity: 2 });
  assert.equal(capacityOnly.settlementCapacity, 2);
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
  for (const [capacity, horizonMs] of [[1, 3_600_000], [100_000, 2_592_000_000]]) {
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
    ['settlement_capacity', [0, 100_001, 1.5, '2', null, false]],
    ['settlement_horizon_ms', [3_599_999, 2_592_000_001, 3_600_000.5, '3600000', null, true]],
  ]) {
    for (const value of values)
      assert.throws(() => configure({ [key]: value }), new RegExp(key), key + ' ' + JSON.stringify(value));
  }
});

const MIN = 60_000;
const admitJob = (store, id) => store.submit({ schema_version: 1, request_id: id, brief: `limits ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only' }, { mode: 'none' }, '', 'owner');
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

// M-092 (v3 W4.1 lines 327-328): a blocked transition of an effect already admitted (here an uncertain-effect reconcile) is recorded without a
// capacity refusal, because refusing it cannot undo the effect. When that puts occupancy above the capacity, status says so.
test('status shows occupancy above capacity when a blocked transition opens on a full bridge', () => {
  const store = new Store(':memory:', { elapsedNow: () => 0, limits: { ...loadRedeliveryLimits(null), settlementCapacity: 2 } });
  try {
    admitJob(store, 'full-1'); admitJob(store, 'full-2');
    assert.equal(refusal(() => admitJob(store, 'full-3'))?.code, 'settlement_capacity_full');
    assert.equal(Object.hasOwn(store.settlement.status(), 'over_capacity'), false);
    store.transaction(() => store.settlement.reserveObligationInTransaction({ kind: 'effect_reconcile', obligationId: 'notice:1:1', requestId: 'full-1', dueMs: store.nowMs() + 30 * MIN, transition: true }));
    const status = store.settlement.status();
    assert.equal(status.open, 3);
    assert.equal(status.capacity, 2);
    assert.equal(status.intake, 'closed_until_capacity');
    assert.equal(status.over_capacity, 1);
  } finally { store.db.close(); }
});
