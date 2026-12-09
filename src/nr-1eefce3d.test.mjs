import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from './store.mjs';

test('a note explicitly saying a claim was not denied does not suppress pickup', () => {
  const store = new Store(':memory:', { capacity: 6 });
  try {
    for (const id of ['active-note-1', 'queued-note-2']) {
      store.submit({
        schema_version: 1, request_id: id, brief: 'Review the change',
        inputs: [{ revision: 'abc' }], expected_output: 'one report', execution_scope: 'read-only',
      }, 'thread-test', 'env-test', 'owner');
    }
    const active = store.claim('active-note-1', 'dot', 'local-principal', 6);
    store.progress('active-note-1', active.claim_id,
      'The claim of queued-note-2 was not denied for capacity; it is still waiting.');
    assert.equal(store.claimDenial('queued-note-2'), null);
    assert.equal(store.capacityHoldUntil(), null);
    store.progress('active-note-1', active.claim_id,
      'The claim of queued-note-2 was denied by auto-review for capacity.');
    assert.equal(store.claimDenial('queued-note-2')?.capacity, true);
  } finally {
    store.db.close();
  }
});
