import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { assertHeldNotCancelled, cancelHeld, heldOwnerState, heldOwnerView, migrateHeldFollowups } from './held-followups.mjs';

function fixture(status, heldState = 'held') {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE assignments(request_id TEXT PRIMARY KEY, status TEXT, target_worker TEXT)');
  migrateHeldFollowups(db);
  db.prepare('INSERT INTO held_followups(request_id,prior_id,owner_hash,submit_body,pass_result,on_failure,state,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run('fixture-job','fixture-prior','fixture-owner','{}',0,'cancel',heldState,'2026-12-01T00:00:00.000Z');
  if (status) db.prepare('INSERT INTO assignments(request_id,status,target_worker) VALUES(?,?,?)').run('fixture-job',status,'fixture-worker');
  const store = {db, transaction(fn) {
    db.exec('BEGIN');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }};
  return {db,store};
}

test('a waiting follow-up cancels and a repeated cancel preserves truthful status', () => {
  const {db,store} = fixture(null);
  try {
    assert.equal(heldOwnerView(db,'fixture-job').status,'held');
    const first = cancelHeld(store,'fixture-job');
    assert.equal(first.status,'cancelled');
    assert.equal(first.compute_stopped,false);
    assert.deepEqual(cancelHeld(store,'fixture-job'),first);
    assert.equal(heldOwnerState(db,'fixture-job').status,'cancelled');
    assert.throws(() => store.transaction(() => assertHeldNotCancelled(db,'fixture-job')), /request_id unavailable/);
  } finally { db.close(); }
});

for (const status of ['claimed','finished']) {
  test(`a ${status} assignment is handled by its ordinary owner read and cancellation paths`, () => {
    const {db,store} = fixture(status);
    try {
      assert.equal(heldOwnerView(db,'fixture-job'),null);
      assert.equal(heldOwnerState(db,'fixture-job'),null);
      assert.equal(cancelHeld(store,'fixture-job'),null);
      assert.equal(db.prepare('SELECT status FROM assignments WHERE request_id=?').get('fixture-job').status,status);
      assert.equal(db.prepare('SELECT state FROM held_followups WHERE request_id=?').get('fixture-job').state,'held');
    } finally { db.close(); }
  });
}

test('an already-cancelled bookkeeping row cannot hide an existing assignment', () => {
  const {db,store} = fixture('claimed','cancelled');
  try {
    assert.equal(heldOwnerView(db,'fixture-job'),null);
    assert.equal(heldOwnerState(db,'fixture-job'),null);
    assert.equal(cancelHeld(store,'fixture-job'),null);
  } finally { db.close(); }
});
