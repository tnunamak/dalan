#!/usr/bin/env node
// A mid-migration SQLite error must roll back every migration write and leave the in-flight claim intact for a retry. Tables the Store's own start-up setup adds (empty, IF NOT EXISTS) are not migration writes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { dropEmptyPost54FixtureState, preWorkerFixture } from '../src/test-support/pre-worker-fixture.mjs';
import { skipCheck } from '../src/test-support/skipped-check.mjs';
import { prepublicSkip, readPrepublicFixture } from '../src/test-support/prepublic-fixtures.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-atomicity-'));
const snapshot = db => ({
  version: db.prepare('PRAGMA user_version').get().user_version,
  // The Store's start-up setup (CREATE ... IF NOT EXISTS) runs before and outside migrate(); the failed-migration check compares against that baseline, not against this file.
  schema: db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND name<>'bridge_state' ORDER BY type,name").all().map(row => ({ ...row })),
  assignments: db.prepare('SELECT * FROM assignments ORDER BY request_id').all().map(row => ({ ...row })),
  claims: db.prepare('SELECT * FROM claims ORDER BY request_id').all().map(row => ({ ...row })),
  events: db.prepare('SELECT * FROM lifecycle_events ORDER BY rowid').all().map(row => ({ ...row })),
});
const payload = { schema_version: 1, request_id: 'in-flight', brief: 'migration fixture', inputs: [], expected_output: 'report', execution_scope: 'read-only' };
// A closed database with the storage key folder the Store reads on open.
function copyDatabase(from, to) {
  fs.copyFileSync(from, to);
  const secrets = `${fs.realpathSync(from)}.secrets`;
  if (fs.existsSync(secrets)) fs.cpSync(secrets, `${fs.realpathSync(to)}.secrets`, { recursive: true }); // a database from before the storage key has none
}
// What opening `file` with a Store leaves when migrate() stops before doing anything: the bootstrap's additions only.
async function bootstrapOnly(file, leak) {
  const real = Store.prototype.migrate;
  Store.prototype.migrate = function stop() { if (leak) this.db.exec(leak); throw new Error('baseline: migrate stopped'); };
  try { assert.throws(() => new Store(file), /baseline: migrate stopped/); } finally { Store.prototype.migrate = real; }
  const db = new DatabaseSync(file);
  try { return snapshot(db); } finally { db.close(); }
}
// seed(file) writes a schema-34 database holding payload under an in-flight claim and returns its open handle.
async function midMigrationFailure(name, file, seed) {
  let db, current;
  try {
    const { db: seeded, claim } = await seed(file);
    assert.equal(seeded.prepare('PRAGMA user_version').get().user_version, 34);
    // SQLite itself fails after ALTERs and attribution writes, before the v35 migration is complete.
    seeded.exec('CREATE TABLE worker_calls_v35(collision TEXT)');
    seeded.close();
    // Opening a Store first runs its idempotent bootstrap (CREATE TABLE/INDEX IF NOT EXISTS for every current table) outside the migration, then migrate().
    // A database written by an older release lacks the tables added since, so opening it adds them (empty) even when migrate() then fails. That is the
    // bootstrap, not a migration write. The baseline is what the bootstrap alone leaves: the same file opened with migrate() stopped before it does anything.
    const baselineFile = path.join(path.dirname(file), `baseline-${path.basename(file)}`);
    copyDatabase(file, baselineFile);
    const baseline = await bootstrapOnly(baselineFile);
    assert.throws(() => new Store(file), /worker_calls_v35 already exists/);
    db = new DatabaseSync(file);
    // The trusted-clock high-water mark is monotonic safety state the Store records on open, whatever the schema does.
    assert.equal(db.prepare("SELECT count(*) n FROM bridge_state WHERE key<>'w1_trusted_time_high_water'").get().n, 0, 'failed migration recorded no profile state');
    assert.deepEqual(snapshot(db), baseline, 'failed migration must roll back every migration schema, attribution and version write (only the bootstrap tables and indexes may remain)');
    db.exec('DROP TABLE worker_calls_v35'); db.close(); db = null;
    current = new Store(file);
    assert.equal(current.db.prepare('PRAGMA user_version').get().user_version,90);
    assert.equal(current.get(payload.request_id).claim.claim_id, claim.claim_id);
    assert.equal(current.get(payload.request_id).assignment.brief, payload.brief);
    assert.doesNotThrow(() => current.progress(payload.request_id, claim.claim_id, 'continued after retry', 'subject'));
    console.log(`PASS mid-DDL failure: ${name}: the schema-34 database and claim survive; a retry reaches the current schema and continues the claim`);
  } finally { db?.close(); current?.db.close(); }
}
try {
  const guardDb = new DatabaseSync(':memory:');
  guardDb.exec('CREATE TABLE question_answer_wakes(id INTEGER); INSERT INTO question_answer_wakes VALUES(1); CREATE TABLE job_questions(id INTEGER); INSERT INTO job_questions VALUES(1);');
  assert.throws(() => dropEmptyPost54FixtureState(guardDb), /nonempty question_answer_wakes/);
  assert.equal(guardDb.prepare('SELECT count(*) AS count FROM question_answer_wakes').get().count, 1, 'nonempty wake rows survive refusal');
  assert.equal(guardDb.prepare('SELECT count(*) AS count FROM job_questions').get().count, 1, 'question rows survive refusal');
  guardDb.prepare('DELETE FROM question_answer_wakes').run();
  assert.throws(() => dropEmptyPost54FixtureState(guardDb), /nonempty job_questions/);
  assert.equal(guardDb.prepare('SELECT count(*) AS count FROM job_questions').get().count, 1, 'nonempty questions survive refusal');
  assert.equal(guardDb.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE type='table' AND name='question_answer_wakes'").get().count, 1, 'empty wake table is also retained when another table refuses downgrade');
  guardDb.close();

  // The comparison must still see a migration write: a stopped migrate() that leaks one table is a different snapshot from one that leaks nothing.
  {
    const plain = new Store(path.join(home, 'leak-a.db')); plain.db.close();
    copyDatabase(path.join(home, 'leak-a.db'), path.join(home, 'leak-b.db'));
    assert.notDeepEqual(await bootstrapOnly(path.join(home, 'leak-b.db'), 'CREATE TABLE migration_leak(x)'), await bootstrapOnly(path.join(home, 'leak-a.db')), 'a leaked migration table is visible to the snapshot comparison');
  }

  const fixture = new Store(path.join(home, 'fixture.db'));
  try {
    preWorkerFixture(fixture);
    assert.equal(fixture.db.prepare('PRAGMA user_version').get().user_version, 34);
    assert.equal(fixture.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='connection_id'").get(), undefined,
      'schema-34 fixture must not retain the schema-61 connection column');
    fixture.migrate();
    assert.equal(fixture.db.prepare('PRAGMA user_version').get().user_version,90);
    assert.ok(fixture.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='job_deleted_candidates'").get(),
      'migration 90 creates the candidate-cleanup record table');
    assert.ok(fixture.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='connection_id'").get(),
      'migration 61 recreates the connection column');
  } finally { fixture.db.close(); }

  // A schema-34 database with an in-flight claim, built here by today's Store. It needs no historical source.
  await midMigrationFailure('synthesized schema 34', path.join(home, 'synthesized.db'), async file => {
    const store = new Store(file);
    store.submit(payload, { mode: 'none' }, null, 'owner');
    const claim = store.claim(payload.request_id, 'dot', 'subject', 6);
    preWorkerFixture(store);
    return { db: store.db, claim };
  });

  // The same failure against a database written by the pre-public base release's own Store.
  const BASE_ARCHIVE = 'src/test-support/worker-history/27a0a2d.tgz';
  const baseName = 'pre-public base release';
  const skip = prepublicSkip(BASE_ARCHIVE);
  if (skip) skipCheck(`mid-DDL failure: ${baseName}`, skip);
  else {
    const base = path.join(home, 'base');
    fs.mkdirSync(base);
    assert.equal(spawnSync('tar', ['-xz', '-C', base], { input: readPrepublicFixture(BASE_ARCHIVE) }).status, 0);
    const { Store: OldStore } = await import(pathToFileURL(path.join(base, 'src/store.mjs')));
    await midMigrationFailure(baseName, path.join(home, 'base.db'), async file => {
      const old = new OldStore(file);
      old.submit(payload, { mode: 'none' }, null, 'owner');
      return { db: old.db, claim: old.claim(payload.request_id, 'dot', 'subject', 6) };
    });
  }
} finally { fs.rmSync(home, { recursive: true, force: true }); }
