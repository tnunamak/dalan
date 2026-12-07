import assert from 'node:assert/strict';
import test from 'node:test';
import { AsStore } from './as-store.mjs';

test('an expired reservation is refused before any connection or client operation', () => {
  const store = {
    now: () => 1200,
    tx: operation => operation(),
    db: {
      prepare(sql) {
        if (sql.includes('FROM pairings')) return { get: () => ({ expires_at: 1200 }) };
        throw new Error('synthetic store must not continue past the expiry guard');
      },
    },
  };
  assert.throws(() => AsStore.prototype.commitApproval.call(store, { code: 'fixture' }), /pairing approval expired/);
});
