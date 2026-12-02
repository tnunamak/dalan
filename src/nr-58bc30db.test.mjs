import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from './store.mjs';

test('failed connection retirement cannot be reported as successful single-row cleanup', () => {
  const primary = new Error('retirement transaction failed');
  let single = 0;
  const fake = {
    subscriptionConnection: () => ({ builtin: true, connection_id: 'fixture' }),
    connectionIsLive: () => false,
    retireConnectionSubscriptions() { throw primary; },
    retireSubscription() { single++; return ['this one row']; },
  };
  assert.throws(() => Store.prototype.retireUnusableSubscription.call(fake, { id: 'fixture' }), error => error === primary);
  assert.equal(single, 0);
});
