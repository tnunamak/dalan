import assert from 'node:assert/strict';
import test from 'node:test';
import { decide } from '../index.mjs';

test('renew only accepts a duration supplied as part of the command record', () => {
  const snapshot = { revision: 3 }, context = { now: 20, maxLeaseMs: 10 };
  const run = args => decide(snapshot, { expectedRevision: 3, operation: 'renew', args }, context);
  for (const args of [Object.create({ leaseMs: 5 }), Object.assign([], { leaseMs: 5 })]) {
    assert.throws(() => run(args), { code: 'invalid_lease' });
  }
  assert.equal(run({ leaseMs: 5 }).leaseUntil, 25);
  assert.equal(run(Object.assign(Object.create(null), { leaseMs: 5 })).leaseUntil, 25);
});
