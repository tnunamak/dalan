import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import * as workers from '../src/workers.mjs';

// R-29: an owner who removed a worker can pair it again. The ended row stays
// ended and untouched; only the human-confirmed connect approve path (which
// calls startWorkerRelationshipAfterApproval) creates a new relationship row.
// Plain enrollment (server start, workers.json, `worker allow`, all through
// ensureWorkerRelationship) never revives an ended worker.
const home = fs.mkdtempSync(path.join(os.homedir(), '.tmp/worker-readd-'));
try {
  const store = new Store(path.join(home, 'bridge.db'));
  try {
    const rows = () => store.db.prepare('SELECT * FROM relationships WHERE counterpart_ref=? ORDER BY created_at, rowid').all('duet');
    workers.ensureWorkerRelationship(store.db, 'duet');
    const [first] = rows();
    assert.ok(first && !first.ended_at, 'enrollment creates the first live relationship');
    store.endRelationship(first.relationship_id);
    const ended = rows()[0];
    assert.ok(ended.ended_at, 'relationship is ended');

    // (b) Restart / `worker allow` enrollment alone creates nothing, and
    // submit admission (relationshipForSubmission) still refuses.
    workers.ensureWorkerRelationship(store.db, 'duet');
    assert.equal(rows().length, 1, 'enrollment must not revive an ended worker');
    let refusal = '';
    assert.throws(() => store.relationshipForSubmission('duet'), error => { refusal = error.message; return /relationship_ended/.test(refusal); });

    // (c) The refusal says when it ended and names only connect start plus
    // the owner's approval as the way back, never `worker allow`.
    assert.ok(refusal.includes(ended.ended_at), `refusal states the ended time: ${refusal}`);
    assert.match(refusal, /dalan connect start --worker NAME/);
    assert.match(refusal, /approv/i);
    assert.doesNotMatch(refusal, /worker allow/);

    // (a) Connect approve creates a NEW row/id; the old row is unchanged and
    // still ended; submit admission now resolves the single live row.
    assert.equal(typeof workers.startWorkerRelationshipAfterApproval, 'function', 'approve-path transition exists');
    workers.startWorkerRelationshipAfterApproval(store.db, 'duet');
    const after = rows();
    assert.equal(after.length, 2, 'approve creates a second relationship row');
    assert.deepEqual(after[0], ended, 'the ended row is unchanged');
    assert.notEqual(after[1].relationship_id, ended.relationship_id, 'new relationship id');
    assert.equal(after[1].ended_at, null, 'new relationship is live');
    assert.equal(store.relationshipForSubmission('duet').relationship_id, after[1].relationship_id, 'submit admitted under the new relationship');
    // Approving again while live creates nothing more.
    workers.startWorkerRelationshipAfterApproval(store.db, 'duet');
    assert.equal(rows().length, 2, 'no duplicate live row');

    // (d) Relationships list (SELECT * ORDER BY created_at, rowid, as the
    // server serves it) shows both rows: old ended, new live.
    const listed = store.db.prepare('SELECT * FROM relationships WHERE counterpart_ref=? ORDER BY created_at, rowid').all('duet');
    assert.equal(listed.length, 2);
    assert.ok(listed[0].ended_at && !listed[1].ended_at, 'list shows old ended and new live');
    // (e) A wall clock that stepped back: the ended relationship carries a LATER created_at than the new one. Admission must
    // still pick the relationship inserted last, so the re-paired worker is not refused forever.
    workers.ensureWorkerRelationship(store.db, 'clock');
    const clockFirst = store.db.prepare('SELECT * FROM relationships WHERE counterpart_ref=?').get('clock');
    store.endRelationship(clockFirst.relationship_id);
    store.db.prepare("UPDATE relationships SET created_at='2099-01-01T00:00:00.000Z' WHERE relationship_id=?").run(clockFirst.relationship_id);
    workers.startWorkerRelationshipAfterApproval(store.db, 'clock');
    const clockNew = store.db.prepare('SELECT * FROM relationships WHERE counterpart_ref=? AND ended_at IS NULL').get('clock');
    assert.ok(clockNew && clockNew.created_at < '2099', 'fixture: the new relationship sorts older by its clock stamp');
    assert.equal(store.relationshipForSubmission('clock').relationship_id, clockNew.relationship_id, 'a clock that stepped back left the re-paired worker refused');
    console.log('PASS R-29 ended worker re-pairs only via connect approve: new row/id, old row untouched, enrollment never revives, refusal names connect start');
  } finally { store.db.close(); }
} finally { fs.rmSync(home, { recursive: true, force: true }); }
