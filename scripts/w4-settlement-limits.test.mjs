import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, loadRedeliveryLimits } from '../src/store.mjs';
import { SETTLEMENT_DEFAULTS } from '../src/w4-settlement.mjs';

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
