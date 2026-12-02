import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { answerThroughJournal, journalPath } from './answer-journal.mjs';
import { artifactBytesDigest, createArtifactJournal, migrateArtifactJournal } from './artifact-journal.mjs';

const job = 'fixture-job', questionId = 'choose';
function answerDeps(t) {
  const receiptsDir = mkdtempSync(join(tmpdir(), 'dalan-journal-'));
  t.after(() => rmSync(receiptsDir, { recursive: true, force: true }));
  return { receiptsDir, job, questionId, text: 'Yes', readRevision: async () => 3,
    post: async () => assert.fail('a new answer must not be posted'),
    readQuestion: async () => undefined };
}

test('an unavailable question does not create a local prepared answer', async t => {
  const deps = answerDeps(t);
  await assert.rejects(answerThroughJournal({ ...deps, readOpenQuestion: deps.readQuestion }),
    { code: 'answer_question_unavailable' });
  assert.equal(existsSync(journalPath(deps.receiptsDir, job, questionId)), false);
});

test('an invalid revision does not create an unreadable local journal', async t => {
  const deps = answerDeps(t);
  await assert.rejects(answerThroughJournal({ ...deps, readRevision: async () => -1 }),
    { code: 'invalid_answer_revision' });
  assert.equal(existsSync(journalPath(deps.receiptsDir, job, questionId)), false);
});

test('the artifact journal cannot read or replay unavailable workspace evidence', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('BEGIN');
  try {
    migrateArtifactJournal(db);
    const sha256 = artifactBytesDigest('abc');
    const command = { job, artifact: 'output', key: 'first', subject: 'local', worker: 'test',
      claim: 'first-claim', epoch: 1, operation: 'upload_seal', reference: 'stored-output',
      size: 3, sha256, offset: 0, chunkSize: 3, chunkSha256: sha256 };
    let observed = { reference: command.reference, size: 3, sha256, chunkSha256: sha256 };
    const journal = createArtifactJournal({ db, authorize: () => true, inspect: () => observed });
    const result = journal.record(command);
    assert.deepEqual(journal.record(command), result);
    assert.equal(journal.get(job, 'output').size, 3);
    observed = null;
    assert.throws(() => journal.get(job, 'output'), { code: 'artifact_integrity_mismatch' });
    assert.throws(() => journal.record(command), { code: 'artifact_integrity_mismatch' });
  } finally { db.exec('ROLLBACK'); db.close(); }
});
