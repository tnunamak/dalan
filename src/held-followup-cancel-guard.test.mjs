import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { migrateHeldFollowups, assertHeldNotCancelled } from './held-followups.mjs';

test('cancelled held rows fail closed inside an admission transaction', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migrateHeldFollowups(db);
  const insert = db.prepare('INSERT INTO held_followups(request_id,prior_id,owner_hash,submit_body,pass_result,on_failure,state,created_at) VALUES(?,?,?,?,?,?,?,?)');
  for (const state of ['held', 'cancelled', 'released']) {
    insert.run(state, 'fixture-prior', 'fixture', '{}', 0, 'cancel', state, '2026-01-01T00:00:00Z');
  }
  assert.throws(() => assertHeldNotCancelled(db, 'held'), /transaction_required/);
  db.exec('BEGIN');
  try {
    assert.throws(() => assertHeldNotCancelled(db, 'cancelled'), /request_id unavailable/);
    assert.doesNotThrow(() => assertHeldNotCancelled(db, 'held'));
    assert.doesNotThrow(() => assertHeldNotCancelled(db, 'released'));
    assert.doesNotThrow(() => assertHeldNotCancelled(db, 'other'));
  } finally { db.exec('ROLLBACK'); }
});
