import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertReachableWithDisposition, selectReachabilityDisposition } from './reachability-disposition.mjs';

const consumer = 'session:codex:fixture-reader';

test('admission refuses to check reachability without selecting a return disposition', () => {
  assert.throws(() => assertReachableWithDisposition(consumer), /selected return disposition/);
});

test('held admission and policy require real reachability when no verified return decision is available', () => {
  for (const admission of ['held', 'policy']) {
    const disposition = selectReachabilityDisposition(admission);
    assert.equal(disposition, 'inbox_only');
    assert.throws(() => assertReachableWithDisposition(consumer, disposition),
      error => error.code === 'consumer_unreachable');
  }
});

test('a matching explicit route reaches the named reader without a native exemption', () => {
  assert.equal(assertReachableWithDisposition(consumer, selectReachabilityDisposition('held'), {
    delivery: 'resume:codex:fixture-reader',
  }), consumer);
});
