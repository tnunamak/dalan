import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { assertTarget, earlierWorkerRefusal, lenderNames, ownWorkers, removeWorker, submitTarget, updateWorkerRepoPolicy } from './workers.mjs';
import { reinstallWorkerConflictMessage } from './service.mjs';

const unread = /Dalan cannot read which workers were made for other people's computers/;
const profile = { workers: new Map([['local', {}], ['lent', {}]]), lenders: () => null };
const folder = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lender-record-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('a home without the list has no lent workers; a list that cannot be read is not an empty one', t => {
  const dir = folder(t), file = path.join(dir, 'as.sqlite');
  assert.deepEqual(lenderNames(dir), new Set());
  new DatabaseSync(file).close();
  assert.deepEqual(lenderNames(dir), new Set(), 'an old sign-in database');
  fs.writeFileSync(file, 'not a database '.repeat(100));
  assert.equal(lenderNames(dir), null);
});

test('refusals say that the list cannot be read, and never that no worker is configured', () => {
  assert.deepEqual(ownWorkers(profile), []);
  for (const refused of [() => assertTarget(profile, 'missing'), () => submitTarget(profile, undefined), () => { throw earlierWorkerRefusal(profile, 'local', 'job-1'); }])
    assert.throws(refused, error => unread.test(error.message) && !/configured/.test(error.message) && !error.message.includes('lent'));
  assert.match(earlierWorkerRefusal(profile, 'local', 'job-1').message, /add --worker local, which had the earlier job job-1/);
});

test('a worker is not removed while Dalan cannot tell which ones are the owner\'s', t => {
  const dir = folder(t), file = path.join(dir, 'workers.json');
  fs.writeFileSync(file, JSON.stringify({ workers: { local: { repos: [] }, second: { repos: [] } } }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'as.sqlite'), 'not a database '.repeat(100));
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => removeWorker(file, 'second', dir), unread);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('reinstall refusal does not name any workers when the lending record is unreadable', () => {
  const text = reinstallWorkerConflictMessage('fixture workers file', ['fixture-a', 'fixture-b'], null);
  assert.match(text, unread);
  assert.match(text, /run dalan doctor, then try again/i);
  assert.doesNotMatch(text, /fixture-[ab]/);
});

test('reinstall refusal preserves the known owner-worker diagnostic', () => {
  const text = reinstallWorkerConflictMessage('fixture workers file', ['fixture-a'], new Set());
  assert.match(text, /already exists with worker fixture-a; pass the whole worker set or omit --worker/);
});

test('a command that names an unknown worker lists the owner\'s own ones only', t => {
  const dir = folder(t), file = path.join(dir, 'workers.json'), record = path.join(dir, 'as.sqlite');
  fs.writeFileSync(file, JSON.stringify({ workers: { local: { repos: [] }, lent: { repos: [] } } }), { mode: 0o600 });
  const db = new DatabaseSync(record);
  db.exec("CREATE TABLE app_workers(worker TEXT PRIMARY KEY); INSERT INTO app_workers VALUES('lent')");
  db.close();
  assert.throws(() => updateWorkerRepoPolicy(file, 'missing', 'allow', 'acme/widgets'), /unknown worker "missing"; configured workers: local$/);
  fs.writeFileSync(record, 'not a database '.repeat(100));
  assert.throws(() => updateWorkerRepoPolicy(file, 'missing', 'allow', 'acme/widgets'), error => unread.test(error.message) && !/local|lent\b/.test(error.message));
});
