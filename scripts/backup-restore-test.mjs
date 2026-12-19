// `dalan backup` and `dalan restore` against a real Store in an isolated home: take a copy, simulate an upgrade that an
// older Dalan refuses, go back with the CLI, and find the original jobs. The pre-upgrade copy is encrypted to the owner's key, and a restore
// needs a matching witness checkpoint kept outside the home. Never touches a live bridge.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createHash, createHmac } from 'node:crypto';
import { Store, SUPPORTED_SCHEMA_VERSION } from '../src/store.mjs';
import { adminSocketPath, ensureAdminSocketDir } from '../src/admin-socket.mjs';
import { backupDatabase, inspectDatabase, listCopies, releaseSummary, restoreDatabase } from '../src/db-backup.mjs';
import { dbBackupCommand } from '../src/db-backup-cli.mjs';
import { isSealed, openSealed, readOwnerKey, readSealedHeader, sealFile, snapshotKey } from '../src/upgrade-snapshot.mjs';
import { historyState, homeIdOf, latestWitness, writeWitness } from '../src/restore-witness.mjs';

const repo = path.resolve(import.meta.dirname, '..');
import { scratchDir } from '../src/test-support/scratch.mjs';
// Every folder this test makes sits in one scratch folder that is removed when the test exits.
const scratch = scratchDir('dalan-backup-restore-');
fs.mkdirSync(scratch, { recursive: true });

function makeHome() {
  const home = fs.mkdtempSync(path.join(scratch, 'rst-'));
  const data = path.join(home, '.local/share/dalan');
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, '.config/dalan'), { recursive: true, mode: 0o700 });
  return { home, data, db: path.join(data, 'bridge.db') };
}
const job = id => ({ schema_version: 1, request_id: id, brief: 'fixture job', inputs: [], expected_output: 'text', execution_scope: 'read-only' });
function openStore(file) { return new Store(file, { allowDefaultHomeMigration: true }); }
function addJobs(file, ids) {
  const store = openStore(file);
  for (const id of ids) store.submit(job(id), { mode: 'none' }, null, 'fixture owner');
  store.db.close();
}
const readUserVersion = file => { const d = new DatabaseSync(file, { readOnly: true }); try { return d.prepare('PRAGMA user_version').get().user_version; } finally { d.close(); } };
const jobIds = file => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare('SELECT request_id FROM assignments ORDER BY request_id').all().map(r => r.request_id); } finally { db.close(); } };
// A backup is sealed to the owner's storage key: open it with that key to read the jobs it holds.
const sealedJobIds = (file, db) => {
  assert.ok(isSealed(file), `${file} is sealed`);
  assert.ok(!fs.readFileSync(file).includes(Buffer.from('SQLite format 3')), 'no plain database bytes in the copy');
  const plain = path.join(fs.mkdtempSync(path.join(scratch, 'opened-')), 'copy.db');
  openSealed(file, snapshotKey(readOwnerKey(db)), plain);
  return jobIds(plain);
};
function setVersion(file, version) { const db = new DatabaseSync(file); db.exec(`PRAGMA user_version=${version}`); db.close(); }
const cli = (home, ...args) => new Promise(resolve => execFile(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(repo, 'bin/dot-worker.mjs'), ...args],
  { env: { ...process.env, HOME: home, DALAN_HOME: home }, encoding: 'utf8' }, (error, stdout, stderr) => resolve({ status: error ? (error.code ?? 1) : 0, stdout, stderr })));
// The default witness folder is beside the bridge home, never inside it; each home has its own subfolder.
const witnessDir = home => path.join(path.dirname(home), 'dalan-witness');
const homeWitness = home => path.join(witnessDir(home), homeIdOf(path.join(home, '.local/share/dalan/bridge.db')));
const restoreFail = async (home, file, code, ...more) => {
  const run = await cli(home, 'restore', file, '--yes', ...more);
  assert.notEqual(run.status, 0, `${code}: ${run.stdout}`);
  assert.match(run.stderr, new RegExp(code));
  assert.match(run.stderr, /[Nn]othing was changed/);
  return run;
};
const stageDirs = data => fs.readdirSync(data).filter(name => name.startsWith('.restore-stage-'));
const asideFiles = data => fs.readdirSync(data).filter(name => name.startsWith('bridge.db.replaced-') && !/-(wal|shm|journal)$/.test(name));

// A second thread holds an EXCLUSIVE lock on `db` and releases it about 300 ms after `open` starts. Opening runs synchronously on this
// thread, so the lock can only clear while `open` is blocked if another thread holds it. `open` must wait for it, not fail at once.
async function whileBrieflyLocked(db, open) {
  const latch = new SharedArrayBuffer(4);
  const ready = new Int32Array(latch);
  const locker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const lock = new DatabaseSync(workerData.db);
    const ready = new Int32Array(workerData.latch);
    try {
      lock.exec('BEGIN EXCLUSIVE');
      parentPort.postMessage('locked');
      Atomics.wait(ready, 0, 0, 5000);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      lock.exec('COMMIT');
    } finally {
      lock.close();
    }
  `, { eval: true, workerData: { db, latch } });
  const exited = once(locker, 'exit');
  // If launch or lock acquisition fails, the message wait reports the original error.
  void exited.catch(() => {});
  try {
    assert.deepEqual(await once(locker, 'message'), ['locked']);
    Atomics.store(ready, 0, 1);
    Atomics.notify(ready, 0);
    open();
    assert.deepEqual(await exited, [0]);
  } finally {
    await locker.terminate();
  }
}
const archiveFile = () => {
  const { db } = makeHome();
  const seed = new DatabaseSync(db);
  seed.exec('PRAGMA journal_mode=DELETE; CREATE TABLE dalan_archive (created_at_ms INTEGER, source_schema INTEGER, note TEXT);');
  seed.close();
  return db;
};

test('Store waits for a short SQLite lock before checking the archive marker', async () => {
  const db = archiveFile();
  // The typed verdict proves the initial catalog read waited without involving upgrades or owner configuration.
  await whileBrieflyLocked(db, () => assert.throws(() => openStore(db), { code: 'archive_not_writable' }));
});

test('backup waits for a short SQLite lock before checking the archive marker, so a locked archive is still refused', async () => {
  const db = archiveFile();
  const out = path.join(path.dirname(db), 'locked-archive.bak');
  // Without the wait, the marker read fails at once, the archive check is skipped, and backup goes on to its next refusal.
  await whileBrieflyLocked(db, () => assert.throws(() => backupDatabase(db, { out }), { code: 'archive_not_writable' }));
  assert.ok(!fs.existsSync(out));
});

test('upgrade, refusal by older code, restore the sealed pre-upgrade copy, original jobs are back', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['job-before-1', 'job-before-2']);
  // An older database upgraded by this Dalan leaves a pre-upgrade copy. Its schema was written by an
  // older release, recorded in the database; the upgrading release only seals the copy.
  const stamp = new DatabaseSync(db);
  stamp.prepare("INSERT INTO bridge_state(key,value) VALUES('schema_written_by_release','0.9.70') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
  stamp.close();
  setVersion(db, 70);
  openStore(db).db.close();
  const copies = fs.readdirSync(data).filter(name => /\.pre-v70-.*\.bak$/.test(name));
  assert.equal(copies.length, 1);
  const sealed = fs.readFileSync(path.join(data, copies[0]));
  assert.ok(sealed.subarray(0, 10).equals(Buffer.from('DALANSNAP1')), 'the pre-upgrade copy is a sealed file, not a SQLite file');
  assert.ok(!sealed.includes('job-before-1') && !sealed.includes('SQLite format'), 'the owner\'s data is not readable in the copy');
  assert.equal(fs.statSync(path.join(data, copies[0])).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(data).filter(name => name.includes('.sealing-')).length, 0, 'no plain scratch copy is left');
  assert.equal(fs.readdirSync(homeWitness(home)).filter(name => name.startsWith('checkpoint-')).length, 1, 'a witness checkpoint was recorded outside the home');
  // The next Dalan version upgrades the schema; this build is now the older code.
  setVersion(db, SUPPORTED_SCHEMA_VERSION + 1);
  assert.throws(() => openStore(db), error => {
    assert.match(error.message, new RegExp(`schema version ${SUPPORTED_SCHEMA_VERSION + 1} is newer than supported version ${SUPPORTED_SCHEMA_VERSION}`));
    assert.match(error.message, /dalan restore .*bridge\.db\.pre-v70-\d{8}T\d{6}Z\.bak/);
    assert.match(error.message, /dalan restore --list/);
    assert.match(error.message, /Do not reset user_version/);
    return true;
  });
  const list = JSON.parse((await cli(home, 'restore', '--list', '--json')).stdout);
  assert.equal(list.supported_schema, SUPPORTED_SCHEMA_VERSION);
  assert.equal(list.copies.length, 1);
  assert.equal(list.copies[0].kind, 'pre-upgrade');
  assert.equal(list.copies[0].schema, 70, 'the copy holds the database as it was before the upgrade');
  assert.equal(list.copies[0].openable, true);
  assert.equal(list.copies[0].encrypted, true);
  // The copy records both releases apart: the upgrading release that made it, and the older release
  // that wrote schema 70. Only the second is a release the owner can go back to.
  const release = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
  assert.equal(list.copies[0].created_by_release, release);
  assert.equal(list.copies[0].schema_release, '0.9.70');
  assert.equal(readSealedHeader(path.join(data, copies[0])).header.created_by_release, release);
  assert.equal(readSealedHeader(path.join(data, copies[0])).header.schema_release, '0.9.70');
  const plainList = await cli(home, 'restore', '--list');
  assert.match(plainList.stdout, new RegExp(`schema 70 \\(made by Dalan ${release.replaceAll('.', '\\.')}; schema written by Dalan 0\\.9\\.70\\)`));
  // The schema refusal names the same pair, so it never points the owner at the upgrading release.
  assert.match((() => { try { openStore(db); } catch (error) { return error.message; } })(), /made by Dalan .*; schema written by Dalan 0\.9\.70/);
  // Without --yes: a plan only, and it says the witness matches.
  const plan = await cli(home, 'restore', path.join(data, copies[0]));
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /No job in the current database is newer than the backup/);
  assert.match(plan.stdout, /made by Dalan .*; schema written by Dalan 0\.9\.70/);
  assert.match(plan.stdout, /witness: checkpoint generation 1 .* matches this copy/);
  assert.match(plan.stdout, /Nothing was changed/);
  assert.deepEqual(asideFiles(data), []);
  const done = await cli(home, 'restore', path.join(data, copies[0]), '--yes');
  assert.equal(done.status, 0, done.stderr + done.stdout);
  assert.match(done.stdout, /Restored .*\n/);
  assert.match(done.stdout, /restore-check \(run on the copy before it replaced anything\): ok/);
  assert.match(done.stdout, /is kept at .*bridge\.db\.replaced-/);
  assert.equal((fs.statSync(db).mode & 0o777), 0o600);
  const kept = asideFiles(data);
  assert.equal(kept.length, 1, 'the replaced database is kept, not deleted');
  assert.equal(readUserVersion(path.join(data, kept[0])), SUPPORTED_SCHEMA_VERSION + 1);
  assert.deepEqual(stageDirs(data), []);
  // The restored home opens with this code and has the original jobs; the pre-upgrade copy is still there.
  const store = openStore(db);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, SUPPORTED_SCHEMA_VERSION);
  store.db.close();
  assert.deepEqual(jobIds(db), ['job-before-1', 'job-before-2']);
  assert.ok(fs.existsSync(path.join(data, copies[0])));
});

test('manual backup, list, restore and archive show maker and schema writer apart; crafted headers are never printed raw', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['manual-1']);
  const release = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
  // The schema in this database was written by an older release; a plain reopen must not restamp it.
  const setStamp = value => { const d = new DatabaseSync(db); d.prepare("INSERT INTO bridge_state(key,value) VALUES('schema_written_by_release',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(value); d.close(); };
  setStamp('0.9.70');
  openStore(db).db.close();
  const readStamp = () => { const d = new DatabaseSync(db, { readOnly: true }); try { return d.prepare("SELECT value FROM bridge_state WHERE key='schema_written_by_release'").get()?.value; } finally { d.close(); } };
  assert.equal(readStamp(), '0.9.70', 'a plain reopen does not claim this release wrote the schema');
  // Plain-text backup CLI, its header, inspect and list all carry both releases.
  const made = await cli(home, 'backup');
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, new RegExp(`schema: ${SUPPORTED_SCHEMA_VERSION} \\(made by Dalan ${release.replaceAll('.', '\\.')}; schema written by Dalan 0\\.9\\.70\\)`));
  const copy = made.stdout.match(/^backup written: (.+)$/m)[1];
  assert.equal(readSealedHeader(copy).header.created_by_release, release);
  assert.equal(readSealedHeader(copy).header.schema_release, '0.9.70');
  const inspected = inspectDatabase(copy);
  assert.equal(inspected.created_by_release, release);
  assert.equal(inspected.schema_release, '0.9.70');
  const listed = listCopies(db, SUPPORTED_SCHEMA_VERSION).find(entry => entry.path === copy);
  assert.equal(listed.created_by_release, release);
  assert.equal(listed.schema_release, '0.9.70');
  const plainList = await cli(home, 'restore', '--list');
  assert.match(plainList.stdout, /made by Dalan .*; schema written by Dalan 0\.9\.70/);
  // The backupDatabase return value agrees with the header it wrote.
  const second = backupDatabase(db, { out: path.join(data, 'second.bak'), witnessRoot: witnessDir(home) });
  assert.equal(second.created_by_release, release);
  assert.equal(second.schema_release, '0.9.70');
  assert.equal(readSealedHeader(second.path).header.schema_release, '0.9.70');
  // Restore plan (plain and --json) and archive carry both releases too.
  const planJson = JSON.parse((await cli(home, 'restore', copy, '--json')).stdout);
  assert.equal(planJson.backup.created_by_release, release);
  assert.equal(planJson.backup.schema_release, '0.9.70');
  const elsewhere = fs.mkdtempSync(path.join(scratch, 'archive-'));
  const archived = await cli(home, 'restore', copy, '--archive', path.join(elsewhere, 'manual.db'));
  assert.equal(archived.status, 0, archived.stderr);
  assert.match(archived.stdout, /made by Dalan .*; schema written by Dalan 0\.9\.70/);
  const archivePlan = restoreDatabase(db, copy, { supported: SUPPORTED_SCHEMA_VERSION, archive: path.join(elsewhere, 'manual2.db'), witnessRoot: witnessDir(home) });
  assert.equal(archivePlan.backup.created_by_release, release);
  assert.equal(archivePlan.backup.schema_release, '0.9.70');

  // A crafted sealed header: the header is unauthenticated until the copy is opened, so an invalid
  // release value is shown as unreadable and never interpolated into plain or JSON output.
  const plainCopy = path.join(elsewhere, 'plain.db');
  const vacuum = new DatabaseSync(db); vacuum.prepare('VACUUM INTO ?').run(plainCopy); vacuum.close();
  const state = historyState(plainCopy);
  const sealCrafted = (name, fields) => {
    const dest = path.join(data, name);
    sealFile(plainCopy, dest, snapshotKey(readOwnerKey(db)), { kind: 'backup', schema: SUPPORTED_SCHEMA_VERSION, ...fields, created_at: new Date().toISOString(), issuer_generation: null, high_water: state.high_water, history_digest: state.history_digest });
    return dest;
  };
  const evil = '0.0.1\nok  FAKE-LINE \u001b[31mred';
  const crafted = sealCrafted('bridge.db.backup-20990101T000000Z.bak', { created_by_release: evil, schema_release: { nested: evil } });
  const craftedInfo = inspectDatabase(crafted);
  assert.equal(craftedInfo.created_by_release, null);
  assert.equal(craftedInfo.created_by_release_unreadable, true);
  assert.equal(craftedInfo.schema_release, null);
  assert.equal(craftedInfo.schema_release_unreadable, true);
  const craftedListed = listCopies(db, SUPPORTED_SCHEMA_VERSION).find(entry => entry.path === crafted);
  assert.equal(craftedListed.created_by_release, null);
  assert.equal(craftedListed.created_by_release_unreadable, true);
  for (const args of [['restore', '--list'], ['restore', '--list', '--json'], ['restore', crafted], ['restore', crafted, '--json']]) {
    const run = await cli(home, ...args);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(!run.stdout.includes('FAKE-LINE') && !run.stdout.includes('\u001b'), `crafted header not printed raw: ${args.join(' ')}`);
  }
  assert.match((await cli(home, 'restore', '--list')).stdout, /maker unreadable in the copy header; schema writer unreadable in the copy header/);
  const craftedPlan = JSON.parse((await cli(home, 'restore', crafted, '--json')).stdout);
  assert.equal(craftedPlan.backup.created_by_release, null);
  assert.equal(craftedPlan.backup.created_by_release_unreadable, true);
  assert.equal(craftedPlan.backup.schema_release_unreadable, true);
  // A crafted header schema is validated like the release fields: shown as unreadable, never raw,
  // and it adds no line to the plain list.
  const badSchema = sealCrafted('bridge.db.backup-20990105T000000Z.bak', { schema: '70\nok  FAKE-LINE' });
  const badSchemaInfo = inspectDatabase(badSchema);
  assert.equal(badSchemaInfo.schema, null);
  assert.equal(badSchemaInfo.schema_unreadable, true);
  const badSchemaListed = listCopies(db, SUPPORTED_SCHEMA_VERSION).find(entry => entry.path === badSchema);
  assert.equal(badSchemaListed.schema, null);
  assert.equal(badSchemaListed.schema_unreadable, true);
  assert.equal(badSchemaListed.openable, false);
  const badSchemaList = await cli(home, 'restore', '--list');
  assert.ok(!badSchemaList.stdout.includes('FAKE-LINE'), 'crafted schema not printed raw');
  assert.equal(badSchemaList.stdout.split('\n').filter(line => line.includes('20990105')).length, 1, 'crafted schema adds no list line');
  assert.match(badSchemaList.stdout, /schema unreadable/);
  const badSchemaJson = JSON.parse((await cli(home, 'restore', '--list', '--json')).stdout);
  assert.equal(badSchemaJson.copies.find(entry => entry.path === badSchema).schema_unreadable, true);
  for (const [name, schema, unreadable] of [['negative', -1, true], ['fraction', 1.5, true], ['toobig', 2147483648, true], ['string', '70', true], ['object', {}, true], ['nullschema', null, false]]) {
    const file = sealCrafted(`bridge.db.backup-20990106T00000${name.length}Z.bak`, { schema });
    const info = inspectDatabase(file);
    assert.equal(info.schema, null, name);
    assert.equal(info.schema_unreadable ?? false, unreadable, name);
  }
  // Absent and null are "not recorded" (an older copy); non-string and malformed are unreadable.
  for (const [name, fields, unreadable] of [
    ['absent', {}, false],
    ['nulls', { created_by_release: null, schema_release: null }, false],
    ['numbers', { created_by_release: 42, schema_release: true }, true],
    ['malformed', { created_by_release: 'v1.2', schema_release: '1.2' }, true],
  ]) {
    const file = sealCrafted(`bridge.db.backup-20990102T00000${name.length}Z.bak`, fields);
    const info = inspectDatabase(file);
    assert.equal(info.created_by_release, null, name);
    assert.equal(info.schema_release, null, name);
    assert.equal(info.created_by_release_unreadable ?? false, unreadable, name);
    assert.equal(info.schema_release_unreadable ?? false, unreadable, name);
  }
  // An older sealed copy without either field still lists, plans and archives, saying not recorded.
  const older = sealCrafted('bridge.db.backup-20990103T000000Z.bak', {});
  const olderPlan = await cli(home, 'restore', older);
  assert.equal(olderPlan.status, 0, olderPlan.stderr);
  assert.match(olderPlan.stdout, /maker not recorded; schema writer not recorded/);
  const olderArchive = await cli(home, 'restore', older, '--archive', path.join(elsewhere, 'older.db'));
  assert.equal(olderArchive.status, 0, olderArchive.stderr);
  assert.match(olderArchive.stdout, /maker not recorded; schema writer not recorded/);
});

test('an unreadable schema-writer record stays unreadable in backup, header, list and the too-new refusal', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['unreadable-writer-1']);
  const setStamp = value => { const d = new DatabaseSync(db); d.prepare("INSERT INTO bridge_state(key,value) VALUES('schema_written_by_release',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(value); d.close(); };
  setStamp('not-a-release\nok  FAKE-LINE');
  const made = backupDatabase(db, { out: path.join(data, 'bridge.db.backup-20990107T000000Z.bak'), witnessRoot: witnessDir(home) });
  assert.equal(made.schema_release, null);
  assert.equal(made.schema_release_unreadable, true, 'backup return says unreadable');
  const header = readSealedHeader(made.path).header;
  assert.equal(header.schema_release, null);
  assert.equal(header.schema_release_unreadable, true, 'sealed header carries the unreadable marker');
  const inspected = inspectDatabase(made.path);
  assert.equal(inspected.schema_release, null);
  assert.equal(inspected.schema_release_unreadable, true);
  const listed = listCopies(db, SUPPORTED_SCHEMA_VERSION).find(entry => entry.path === made.path);
  assert.equal(listed.schema_release, null);
  assert.equal(listed.schema_release_unreadable, true, 'list says unreadable, not not-recorded');
  assert.ok(!JSON.stringify(listed).includes('FAKE-LINE'));
  assert.match(releaseSummary(listed), /schema writer unreadable in the copy header/);
  // The too-new refusal keeps the same distinction, for the sealed copy and for a plain database.
  assert.throws(() => restoreDatabase(db, made.path, { supported: SUPPORTED_SCHEMA_VERSION - 1, witnessRoot: witnessDir(home) }), error => {
    assert.equal(error.code, 'restore_too_new');
    assert.match(error.message, /writer record in this copy is unreadable/);
    assert.doesNotMatch(error.message, /not recorded/);
    return true;
  });
  const plain = path.join(data, 'plain-too-new.db');
  const vacuum = new DatabaseSync(db); vacuum.prepare('VACUUM INTO ?').run(plain); vacuum.close();
  assert.throws(() => restoreDatabase(db, plain, { supported: SUPPORTED_SCHEMA_VERSION - 1, witnessRoot: witnessDir(home) }), error => {
    assert.equal(error.code, 'restore_too_new');
    assert.match(error.message, /writer record in the staged database is unreadable/);
    assert.doesNotMatch(error.message, /not recorded|copy header|FAKE-LINE/);
    return true;
  });
  // A crafted header schema adds no line to the plain list and is shown as unreadable there.
  const craftedSchema = path.join(data, 'bridge.db.backup-20990108T000000Z.bak');
  sealFile(plain, craftedSchema, snapshotKey(readOwnerKey(db)), { kind: 'backup', schema: '70\nok  FAKE-LINE', created_by_release: null, schema_release: null, created_at: new Date().toISOString() });
  assert.equal(inspectDatabase(craftedSchema).schema, null);
  assert.equal(inspectDatabase(craftedSchema).schema_unreadable, true);
  const plainList = dbBackupCommand('restore', ['--list'], { dbFile: db, configRoot: null, bridgeHome: home, json: false, isRunning: () => false, witnessRoot: witnessDir(home) }).result;
  assert.ok(!plainList.includes('FAKE-LINE'), 'crafted schema not printed raw in list');
  assert.equal(plainList.split('\n').filter(line => line.includes('20990108')).length, 1, 'crafted schema adds no list line');
  assert.match(plainList, /schema unreadable/);
  // A pre-upgrade copy of a database whose writer record is unreadable carries the marker too.
  const second = makeHome();
  addJobs(second.db, ['unreadable-writer-2']);
  const stamp2 = new DatabaseSync(second.db);
  stamp2.prepare("INSERT INTO bridge_state(key,value) VALUES('schema_written_by_release','bogus') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
  stamp2.close();
  setVersion(second.db, 70);
  openStore(second.db).db.close();
  const preCopy = path.join(second.data, fs.readdirSync(second.data).find(name => /\.pre-v70-.*\.bak$/.test(name)));
  assert.equal(readSealedHeader(preCopy).header.schema_release, null);
  assert.equal(readSealedHeader(preCopy).header.schema_release_unreadable, true, 'pre-upgrade header carries the marker');
  const preListed = listCopies(second.db, SUPPORTED_SCHEMA_VERSION).find(entry => entry.path === preCopy);
  assert.equal(preListed.schema_release_unreadable, true);
});

test('a pre-upgrade copy of a database with no recorded schema writer says so, and the upgrade stamps the new writer', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['unrecorded-1']);
  const release = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
  const d = new DatabaseSync(db);
  d.prepare("DELETE FROM bridge_state WHERE key='schema_written_by_release'").run();
  d.close();
  setVersion(db, 70);
  openStore(db).db.close();
  const copy = path.join(data, fs.readdirSync(data).find(name => /\.pre-v70-.*\.bak$/.test(name)));
  assert.equal(readSealedHeader(copy).header.created_by_release, release, 'the upgrading release sealed it');
  assert.equal(readSealedHeader(copy).header.schema_release, null, 'no writer was recorded, and none is guessed');
  const listed = listCopies(db, SUPPORTED_SCHEMA_VERSION).find(entry => entry.path === copy);
  assert.equal(listed.schema_release, null);
  assert.equal(listed.schema_release_unreadable, undefined);
  assert.match((await cli(home, 'restore', '--list')).stdout, /schema 70 \(made by Dalan .*; schema writer not recorded\)/);
  // After the upgrade the database records this release as the writer of the current schema.
  const after = new DatabaseSync(db, { readOnly: true });
  assert.equal(after.prepare("SELECT value FROM bridge_state WHERE key='schema_written_by_release'").get()?.value, release);
  after.close();
});

test('restore refuses to go back past newer jobs, and the copy can still be read as an archive', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['job-before-1']);
  setVersion(db, 70);
  openStore(db).db.close();
  addJobs(db, ['job-after-upgrade']);
  const copy = path.join(data, fs.readdirSync(data).find(name => /\.pre-v70-.*\.bak$/.test(name)));
  const before = fs.readFileSync(db);
  const plan = await cli(home, 'restore', copy);
  assert.equal(plan.status, 0, 'a plan changes nothing, so it is allowed');
  assert.match(plan.stdout, /witness: NOT OK\. restore_unverified: rollback_past_new_commit: .*discard accepted rows/s);
  assert.match(plan.stdout, /--yes would refuse the same way/);
  await restoreFail(home, copy, 'rollback_past_new_commit');
  assert.ok(before.equals(fs.readFileSync(db)), 'the live database is untouched');
  assert.deepEqual(asideFiles(data), []);
  assert.deepEqual(stageDirs(data), []);
  // An archive is for reading: outside the home, mode 0400, never the current database.
  const elsewhere = fs.mkdtempSync(path.join(scratch, 'archive-'));
  const archive = path.join(elsewhere, 'old.db');
  const read = await cli(home, 'restore', copy, '--archive', archive);
  assert.equal(read.status, 0, read.stderr);
  assert.match(read.stdout, /not the current database and carries no authority/);
  assert.equal(fs.statSync(archive).mode & 0o777, 0o400);
  assert.deepEqual(jobIds(archive), ['job-before-1']);
  const inside = await cli(home, 'restore', copy, '--archive', path.join(data, 'inside.db'));
  assert.notEqual(inside.status, 0);
  assert.match(inside.stderr, /inside the bridge data folder/);
  assert.ok(before.equals(fs.readFileSync(db)));
});

test('the sealed copy is authenticated: a changed or cut-short copy is refused and a missing key is a typed refusal', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['sealed-1']);
  setVersion(db, 70);
  openStore(db).db.close();
  const copy = path.join(data, fs.readdirSync(data).find(name => /\.pre-v70-.*\.bak$/.test(name)));
  const good = fs.readFileSync(copy);
  const live = fs.readFileSync(db);
  fs.writeFileSync(copy, Buffer.concat([good.subarray(0, good.length - 40), Buffer.from(good.subarray(good.length - 40).map(byte => byte ^ 1))]));
  await restoreFail(home, copy, 'restore_unreadable.*authentication');
  fs.writeFileSync(copy, good.subarray(0, good.length - 1));
  await restoreFail(home, copy, 'restore_unreadable.*authentication');
  fs.writeFileSync(copy, good);
  // Without the owner's key the copy cannot be opened, and nothing falls back to plain.
  const keyFile = path.join(`${db}.secrets`, 'storage.key'), key = fs.readFileSync(keyFile);
  fs.rmSync(keyFile);
  await restoreFail(home, copy, 'owner_key_required');
  fs.writeFileSync(keyFile, Buffer.alloc(32, 7), { mode: 0o600 });
  await restoreFail(home, copy, 'owner_key_required.*different key');
  fs.writeFileSync(keyFile, key, { mode: 0o600 });
  assert.ok(live.equals(fs.readFileSync(db)));
  assert.deepEqual(stageDirs(data), []);
  const ok = await cli(home, 'restore', copy, '--yes');
  assert.equal(ok.status, 0, ok.stderr);
});

test('restore needs a matching witness checkpoint: stale, missing, forged and foreign-issuer copies are archive-only', async () => {
  const { home, data, db } = makeHome();
  const config = path.join(home, '.config/dalan');
  fs.writeFileSync(path.join(config, 'as-jwks.json'), JSON.stringify({ signing_kid: 'issuer-gen-1' }));
  addJobs(db, ['w-1']);
  const first = JSON.parse((await cli(home, 'backup', '--json')).stdout).path;
  addJobs(db, ['w-2']);
  const second = JSON.parse((await cli(home, 'backup', '--json')).stdout).path;
  assert.notEqual(first, second);
  // The older copy is not the state the newest checkpoint recorded.
  await restoreFail(home, first, 'restore_witness_mismatch');
  // The newest copy matches, but a different issuer generation does not carry the old authority forward.
  fs.writeFileSync(path.join(config, 'as-jwks.json'), JSON.stringify({ signing_kid: 'issuer-gen-2' }));
  await restoreFail(home, second, 'restore_issuer_mismatch');
  fs.writeFileSync(path.join(config, 'as-jwks.json'), JSON.stringify({ signing_kid: 'issuer-gen-1' }));
  // A checkpoint that is changed, or has no key, is not trusted.
  const dir = homeWitness(home);
  const newest = path.join(dir, 'checkpoint-0000000002.json'), text = fs.readFileSync(newest, 'utf8');
  fs.writeFileSync(newest, text.replace(/"history_digest":"([0-9a-f])/, (_m, c) => `"history_digest":"${c === '0' ? '1' : '0'}`)); // always a changed digest (a digest that starts with 0 was left unchanged before)
  await restoreFail(home, second, 'restore_witness_invalid');
  fs.writeFileSync(newest, text);
  const key = fs.readFileSync(path.join(dir, 'witness.key'));
  fs.rmSync(path.join(dir, 'witness.key'));
  await restoreFail(home, second, 'restore_witness_invalid');
  fs.writeFileSync(path.join(dir, 'witness.key'), key, { mode: 0o600 });
  // A checkpoint whose predecessor has gone cannot be shown to follow it, so it is not trusted either.
  const firstCheckpoint = path.join(dir, 'checkpoint-0000000001.json'), firstText = fs.readFileSync(firstCheckpoint, 'utf8');
  fs.rmSync(firstCheckpoint);
  await restoreFail(home, second, 'restore_witness_invalid');
  fs.writeFileSync(firstCheckpoint, firstText, { mode: 0o600 });
  // A copy made by an earlier Dalan has no checkpoint at all.
  const noWitness = fs.mkdtempSync(path.join(scratch, 'no-witness-'));
  fs.cpSync(homeWitness(home), path.join(noWitness, 'w'), { recursive: true });
  fs.rmSync(homeWitness(home), { recursive: true });
  const missing = await restoreFail(home, second, 'restore_witness_missing');
  assert.match(missing.stderr, /archive-only/, 'a missing witness keeps the archive-only qualification');
  assert.doesNotMatch(missing.stderr, /verified_in_place/);
  assert.equal(jobIds(db).length, 2, 'the live database was never touched');
  fs.cpSync(path.join(noWitness, 'w'), homeWitness(home), { recursive: true });
  const ok = await cli(home, 'restore', second, '--yes');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /witness: checkpoint generation 2 .* matches this copy and the covered live history\./);
  // The witness verified this restore, so its success output must not carry the standalone
  // restore check's archive-only label; it reports the restore's own qualification instead.
  assert.match(ok.stdout, /verified_in_place/);
  assert.match(ok.stdout, /"restore_qualification":\{"status":"verified_in_place","witness_generation":2/);
  assert.doesNotMatch(ok.stdout, /archive-only/);
  assert.deepEqual(jobIds(db), ['w-1', 'w-2']);
  void data;
});

test('the check runs on the staged copy first: a failing check leaves the current database in place', async () => {
  const { home, data, db } = makeHome();
  const config = path.join(home, '.config/dalan');
  addJobs(db, ['v-1']);
  const copy = JSON.parse((await cli(home, 'backup', '--json')).stdout).path;
  // An authorization store that needs a key the home does not have fails the restore check.
  const as = new DatabaseSync(path.join(config, 'as.sqlite'));
  as.exec('CREATE TABLE as_storage_meta(id INTEGER PRIMARY KEY, verifier TEXT)');
  as.close();
  const before = fs.readFileSync(db);
  const run = await restoreFail(home, copy, 'restore_check_failed');
  assert.match(run.stderr, /authorization storage key is missing/);
  assert.match(run.stderr, /current database is still in place/);
  assert.ok(before.equals(fs.readFileSync(db)), 'the failed candidate was never installed');
  assert.deepEqual(asideFiles(data), []);
  assert.deepEqual(stageDirs(data), []);
  fs.rmSync(path.join(config, 'as.sqlite'));
  assert.equal((await cli(home, 'restore', copy, '--yes')).status, 0);
});

test('while a restore compares and swaps, a writer that holds the Store makes it stop', () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['f-1']);
  const copy = path.join(data, 'bridge.db.backup-20261201T000000Z.bak');
  const src = new DatabaseSync(db); src.prepare('VACUUM INTO ?').run(copy); src.close();
  void home;
  const writer = new DatabaseSync(db);
  writer.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
  try {
    const before = fs.readFileSync(db);
    assert.throws(() => restoreDatabase(db, copy, { supported: SUPPORTED_SCHEMA_VERSION, apply: true, fenceWaitMs: 100, witnessRoot: path.join(home, 'w') }), error => error.code === 'restore_fence_busy' && /another process is writing/.test(error.message));
    assert.ok(before.equals(fs.readFileSync(db)));
    assert.deepEqual(stageDirs(data), []);
  } finally { writer.exec('ROLLBACK'); writer.close(); }
});

test('backup copies a live database consistently, mode 0600, never overwrites, and can go to another folder', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['live-1']);
  const open = openStore(db); // the bridge keeps the database open while the copy is taken
  open.submit(job('live-2'), { mode: 'none' }, null, 'fixture owner');
  const made = JSON.parse((await cli(home, 'backup', '--json')).stdout);
  assert.match(path.basename(made.path), /^bridge\.db\.backup-\d{8}T\d{6}Z\.bak$/);
  assert.equal(made.schema, SUPPORTED_SCHEMA_VERSION);
  assert.equal(made.size, fs.statSync(made.path).size);
  assert.equal(fs.statSync(made.path).mode & 0o777, 0o600);
  assert.equal(made.encrypted, true);
  assert.deepEqual(sealedJobIds(made.path, db), ['live-1', 'live-2']);
  assert.deepEqual(fs.readdirSync(path.dirname(db)).filter(name => name.includes('sealing')), [], 'the plain scratch copy is removed');
  open.db.close();
  const other = fs.mkdtempSync(path.join(scratch, 'other-disk-'));
  const out = path.join(other, 'nightly.bak');
  const written = await cli(home, 'backup', '--out', out);
  assert.equal(written.status, 0);
  assert.match(written.stdout, /encrypted to this bridge's storage key/);
  assert.deepEqual(sealedJobIds(out, db), ['live-1', 'live-2']);
  assert.deepEqual(fs.readdirSync(other), ['nightly.bak'], 'no plain copy, not even for a moment, on the other disk');
  const again = await cli(home, 'backup', '--out', out);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /already exists/);
  const missing = await cli(home, 'backup', '--out', path.join(other, 'no-such-dir', 'x.bak'));
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /does not exist/);
  // --list shows manual backups beside the database and, with --dir, those on another disk.
  const text = (await cli(home, 'restore', '--list', '--dir', other)).stdout;
  assert.match(text, /nightly\.bak/);
  assert.match(text, /bridge\.db\.backup-.*\(encrypted\)|\(encrypted\).*bridge\.db\.backup-/);
  // With no storage key there is no copy at all, never a plain one.
  const keyFile = path.join(`${db}.secrets`, 'storage.key'), keyAside = `${keyFile}.aside`;
  fs.renameSync(keyFile, keyAside);
  const nokey = await cli(home, 'backup', '--out', path.join(other, 'no-key.bak'));
  fs.renameSync(keyAside, keyFile);
  assert.notEqual(nokey.status, 0);
  assert.match(nokey.stderr, /owner_key_required: .*storage key .* is missing\. A backup is encrypted/);
  assert.equal(fs.existsSync(path.join(other, 'no-key.bak')), false);
  // The sealed header carries the schema, so the list can say this Dalan opens it.
  const listed = JSON.parse((await cli(home, 'restore', '--list', '--dir', other, '--json')).stdout).copies.find(copy => copy.path === out);
  assert.equal(listed.encrypted, true);
  assert.equal(listed.schema, SUPPORTED_SCHEMA_VERSION);
  assert.equal(listed.openable, true);
  // A sealed backup opens as a read-only archive.
  const archive = path.join(other, 'read.db');
  const archived = await cli(home, 'restore', out, '--archive', archive);
  assert.equal(archived.status, 0, archived.stderr + archived.stdout);
  assert.deepEqual(jobIds(archive), ['live-1', 'live-2']);
  // Its witness matches what restore hashes after opening it: the newest backup restores, and once a newer job exists it is refused.
  const latest = path.join(other, 'latest.bak');
  assert.equal((await cli(home, 'backup', '--out', latest)).status, 0);
  const restored = await cli(home, 'restore', latest, '--yes');
  assert.equal(restored.status, 0, restored.stderr + restored.stdout);
  assert.deepEqual(jobIds(db), ['live-1', 'live-2']);
  addJobs(db, ['after-backup']);
  await restoreFail(home, latest, 'rollback_past_new_commit');
  assert.deepEqual(jobIds(db), ['after-backup', 'live-1', 'live-2']);
  void data;
});

test('a backup that cannot be written removes only its own files: a name taken by someone else stays, and no plain copy is left', () => {
  const { home, db } = makeHome();
  addJobs(db, ['keep-1']);
  const opts = { witnessRoot: witnessDir(home), configRoot: path.join(home, '.config/dalan') };
  const other = fs.mkdtempSync(path.join(scratch, 'taken-'));
  const leftovers = () => fs.readdirSync(path.dirname(db)).filter(name => name.includes('sealing'));
  // A name that appears after the check (here a dangling link, as from a second backup made at the same moment) is not removed.
  const taken = path.join(other, 'taken.bak');
  fs.symlinkSync(path.join(other, 'not-yet'), taken);
  assert.throws(() => backupDatabase(db, { out: taken, ...opts }), error => error.code === 'backup_failed' && /EEXIST/.test(error.message));
  assert.ok(fs.lstatSync(taken).isSymbolicLink(), 'the file that took the name is still there');
  assert.deepEqual(leftovers(), []);
  // A folder that refuses the copy leaves no plain scratch beside the database.
  const locked = fs.mkdtempSync(path.join(scratch, 'locked-'));
  fs.chmodSync(locked, 0o500);
  try { assert.throws(() => backupDatabase(db, { out: path.join(locked, 'x.bak'), ...opts }), error => error.code === 'backup_failed'); }
  finally { fs.chmodSync(locked, 0o700); }
  assert.deepEqual(fs.readdirSync(locked), []);
  assert.deepEqual(leftovers(), []);
});

test('restore refuses a corrupt file, a too-new file and a non-bridge file, and changes nothing', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['keep-1']);
  const before = fs.readFileSync(db);
  const corrupt = path.join(data, 'corrupt.bak');
  fs.writeFileSync(corrupt, Buffer.concat([before.subarray(0, 4096), Buffer.alloc(8192, 0xff), before.subarray(12288)]));
  const garbage = path.join(data, 'garbage.bak');
  fs.writeFileSync(garbage, 'not a database at all');
  const tooNew = path.join(data, 'too-new.bak');
  const src = new DatabaseSync(db); src.prepare('VACUUM INTO ?').run(tooNew); src.close();
  setVersion(tooNew, SUPPORTED_SCHEMA_VERSION + 5);
  const other = path.join(data, 'other.bak');
  const o = new DatabaseSync(other); o.exec('CREATE TABLE t(x); PRAGMA user_version=3'); o.close();
  for (const [file, pattern] of [[corrupt, /integrity_check|not a readable/], [garbage, /not a readable SQLite database/], [tooNew, /newer than this Dalan supports/], [other, /not a Dalan bridge database/]]) {
    const run = await cli(home, 'restore', file, '--yes');
    assert.notEqual(run.status, 0, file);
    assert.match(run.stderr, pattern, file);
    assert.match(run.stderr, /nothing was changed/, file);
  }
  assert.deepEqual(asideFiles(data), []);
  assert.ok(before.equals(fs.readFileSync(db)), 'the live database is untouched');
  const list = JSON.parse((await cli(home, 'restore', '--list', '--json', '--dir', data)).stdout);
  assert.deepEqual(list.copies.map(copy => [path.basename(copy.path), copy.openable]).sort(), [['corrupt.bak', true], ['too-new.bak', false]],
    'files that are not Dalan databases and the live database are not listed; a too-new copy is not openable; the listing reads the schema only, restore does the integrity check');
  assert.equal(JSON.parse((await cli(home, 'restore', '--list', '--json')).stdout).copies.length, 0, 'beside the database only names this tool makes are listed');
});

test('restore refuses while the bridge is running and tells the person to stop it', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['run-1']);
  const copy = JSON.parse((await cli(home, 'backup', '--json')).stdout).path;
  const socket = adminSocketPath(data);
  ensureAdminSocketDir(socket);
  const server = net.createServer(connection => connection.end());
  await new Promise(resolve => server.listen(socket, resolve));
  try {
    const plan = await cli(home, 'restore', copy);
    assert.equal(plan.status, 0, 'a plan changes nothing, so it is allowed');
    const run = await cli(home, 'restore', copy, '--yes');
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /service for this home is running.*must be stopped.*Stop it/s);
    assert.deepEqual(asideFiles(data), []);
  } finally { await new Promise(resolve => server.close(resolve)); }
  const later = await cli(home, 'restore', copy, '--yes');
  assert.equal(later.status, 0, later.stderr);
});

test('restore keeps the replaced database and its -wal/-shm, even when run twice', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['a']);
  const copy = JSON.parse((await cli(home, 'backup', '--json')).stdout).path;
  fs.writeFileSync(`${db}-wal`, ''); fs.writeFileSync(`${db}-shm`, '');
  assert.equal((await cli(home, 'restore', copy, '--yes')).status, 0);
  assert.equal((await cli(home, 'restore', copy, '--yes')).status, 0);
  const names = fs.readdirSync(data).filter(name => name.startsWith('bridge.db.replaced-'));
  assert.equal(names.filter(name => !/-(wal|shm)$/.test(name)).length, 2, 'both replaced databases are kept');
  assert.equal(names.filter(name => /-wal$/.test(name)).length, 1);
  assert.ok(fs.existsSync(copy), 'the backup itself is kept');
  assert.deepEqual(jobIds(db), ['a']);
});

test('the refusal without any copy still names the way back', () => {
  const { db } = makeHome();
  addJobs(db, ['x']);
  setVersion(db, SUPPORTED_SCHEMA_VERSION + 1);
  assert.throws(() => openStore(db), /Fix: .*dalan restore --list.*install the Dalan version that upgraded this database, or a newer one/s);
});

test('restore --archive never deletes a file that is already at OUT, and archives are not offered as restorable', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['a']);
  const copy = JSON.parse((await cli(home, 'backup', '--json')).stdout).path;
  const elsewhere = fs.mkdtempSync(path.join(scratch, 'archive-'));
  const out = path.join(elsewhere, 'precious.db');
  fs.writeFileSync(out, 'owner data that must survive');
  const refused = await cli(home, 'restore', copy, '--archive', out);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /restore_archive_exists.*nothing was changed/s);
  assert.equal(fs.readFileSync(out, 'utf8'), 'owner data that must survive');
  // An archive is listed as not restorable, is never recommended by the schema refusal, and is not backed up.
  const archive = path.join(elsewhere, 'old.db');
  assert.equal((await cli(home, 'restore', copy, '--archive', archive)).status, 0);
  const listed = listCopies(db, SUPPORTED_SCHEMA_VERSION, { extraDirs: [elsewhere] }).find(entry => entry.path === archive);
  assert.equal(listed.openable, false);
  assert.match(listed.problem, /read-only archive, not restorable/);
  assert.throws(() => backupDatabase(archive, { out: path.join(elsewhere, 'b.bak') }), error => error.code === 'archive_not_writable');
  assert.ok(!fs.existsSync(path.join(elsewhere, 'b.bak')));
});

// A service stopped by a signal never closes its authorization store, so the folder it leaves has `-wal` and `-shm` beside `as.sqlite`. That is the normal
// state after `systemctl stop`, and a restore that refuses it can never succeed on a real home.
function addAuthStore(home, { sidecars }) {
  const config = path.join(home, '.config/dalan');
  const asFile = path.join(config, 'as.sqlite');
  const db = new DatabaseSync(asFile);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS probe(id INTEGER); PRAGMA wal_checkpoint(TRUNCATE);');
  db.close();
  for (const suffix of sidecars) fs.writeFileSync(`${asFile}${suffix}`, '', { mode: 0o600 });
  return asFile;
}

test('a restore still works when the stopped service left -wal and -shm beside its own stores', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['job-1', 'job-2']);
  const copy = path.join(scratch, `left-sidecars-${process.pid}.bak`);
  backupDatabase(db, { out: copy, witnessRoot: witnessDir(home), configRoot: path.join(home, '.config/dalan') });
  addAuthStore(home, { sidecars: ['-wal', '-shm'] });
  const done = await cli(home, 'restore', copy, '--yes');
  assert.equal(done.status, 0, done.stderr + done.stdout);
  assert.match(done.stdout, /restore-check \(run on the copy before it replaced anything\): ok/);
  assert.deepEqual(jobIds(db), ['job-1', 'job-2']);
  fs.rmSync(copy, { force: true });
});

test('an unfinished write beside a store (-journal) still stops a restore, and nothing changes', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['job-1']);
  const copy = path.join(scratch, `left-journal-${process.pid}.bak`);
  backupDatabase(db, { out: copy, witnessRoot: witnessDir(home), configRoot: path.join(home, '.config/dalan') });
  addAuthStore(home, { sidecars: ['-journal'] });
  const before = fs.readFileSync(db);
  await restoreFail(home, copy, 'restore_check_failed');
  assert.ok(before.equals(fs.readFileSync(db)));
  assert.deepEqual(asideFiles(data), []);
  fs.rmSync(copy, { force: true });
});

test('a restore never brings back a revoked relationship or a deleted result, and never drops a decision committed after the copy', () => {
  const { home, data, db } = makeHome();
  const witnessRoot = witnessDir(home);
  let n = 0;
  const backup = () => backupDatabase(db, { out: path.join(data, `facts-${++n}.bak`), witnessRoot }).path;
  const restore = file => restoreDatabase(db, file, { supported: SUPPORTED_SCHEMA_VERSION, apply: true, witnessRoot });
  const store = openStore(db);
  store.db.prepare("INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES('rel_restore','[\"requester\"]','dot','outbound_only','unknown','none',?)").run(new Date().toISOString());
  for (const id of ['facts-kept', 'facts-decided']) {
    store.submit(job(id), { mode: 'none' }, null, 'fixture owner');
    const claim = store.claim(id, 'dot', 'subject_a', 6);
    store.finish(id, claim.claim_id, 'completed', 'done', 'the result text', 'subject_a');
  }
  store.db.close();
  // Each change is made by the Store code the CLI runs, after a fresh backup; none of them touches a job, claim or receipt id.
  for (const [what, change, table] of [
    ['the relationship is ended', s => s.endRelationship('rel_restore'), 'relationships'],
    ['the publish grant changes', s => s.setPublishGrant('rel_restore', { repos: ['example-owner/fixture'] }), 'relationships'],
    ['the owner records a decision', s => s.decide('facts-decided', 'applied', { note: 'applied by hand', via: 'test' }), 'decisions'],
    ['the owner deletes a result', s => s.deleteJob('facts-kept', 'fixture owner'), 'job_deletions'],
  ]) {
    const copy = backup();
    const s = openStore(db);
    try { change(s); } finally { s.db.close(); }
    const live = fs.readFileSync(db);
    assert.throws(() => restore(copy), error => error.code === 'restore_unverified' && error.reason === 'rollback_past_new_commit' && error.message.includes(table) && /Nothing was changed/.test(error.message), what);
    assert.ok(live.equals(fs.readFileSync(db)), `${what}: the live database is untouched`);
    assert.deepEqual(asideFiles(data), [], what);
  }
  // With nothing committed since the copy, the same restore goes ahead.
  const copy = backup();
  assert.equal(restore(copy).applied, true);
});

test('the default witness folder is beside the bridge home, never inside it, and checkpoints an earlier Dalan kept inside move there', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['beside-1']);
  const inHome = path.join(home, '.local/share/dalan-witness');
  backupDatabase(db, { out: path.join(data, 'earlier.bak'), witnessRoot: inHome });
  const made = await cli(home, 'backup', '--json');
  assert.equal(made.status, 0, made.stderr);
  assert.ok(!fs.existsSync(path.join(inHome, homeIdOf(db))), 'no checkpoint of this home is left inside it');
  assert.ok(!homeWitness(home).startsWith(`${home}${path.sep}`), 'the witness folder is outside the bridge home');
  assert.deepEqual(fs.readdirSync(homeWitness(home)).filter(name => name.startsWith('checkpoint-')), ['checkpoint-0000000001.json', 'checkpoint-0000000002.json'], 'the earlier checkpoint moved out and the chain went on');
  const done = await cli(home, 'restore', JSON.parse(made.stdout).path, '--yes');
  assert.equal(done.status, 0, done.stderr + done.stdout);
});

test('M-507: a backup warns when DALAN_WITNESS_DIR points inside the bridge home, and says nothing when it points outside', async () => {
  const { home, db } = makeHome();
  addJobs(db, ['warn-1']);
  const run = (witness, ...args) => new Promise(resolve => execFile(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(repo, 'bin/dot-worker.mjs'), 'backup', ...args],
    { env: { ...process.env, HOME: home, DALAN_HOME: home, DALAN_WITNESS_DIR: witness }, encoding: 'utf8' }, (error, stdout, stderr) => resolve({ status: error ? (error.code ?? 1) : 0, stdout, stderr })));
  const inside = path.join(home, '.local/share/dalan-witness');
  const plain = await run(inside);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^Warning: the witness folder .* is inside the bridge home .*DALAN_WITNESS_DIR/m);
  assert.equal(plain.stdout.match(/^Warning:/gm).length, 1, 'one warning line');
  assert.match(plain.stdout, new RegExp(`recorded in ${inside.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `), 'the note names the real witness folder');
  const json = await run(inside, '--json');
  assert.equal(JSON.parse(json.stdout).warnings.length, 1);
  const outside = await run(witnessDir(home), '--json');
  assert.equal(outside.status, 0, outside.stderr);
  assert.equal(JSON.parse(outside.stdout).warnings, undefined);
});

test('deleting or hiding the newest checkpoint refuses the older copy; deleting the head alone is refused too', () => {
  const { home, data, db } = makeHome();
  const witnessRoot = witnessDir(home);
  const backup = name => backupDatabase(db, { out: path.join(data, name), witnessRoot }).path;
  const restore = file => restoreDatabase(db, file, { supported: SUPPORTED_SCHEMA_VERSION, apply: true, witnessRoot });
  addJobs(db, ['tail-1']);
  const first = backup('tail-first.bak');
  addJobs(db, ['tail-2']);
  const second = backup('tail-second.bak');
  const dir = homeWitness(home);
  const newest = path.join(dir, 'checkpoint-0000000002.json'), newestText = fs.readFileSync(newest, 'utf8');
  const live = fs.readFileSync(db);
  const tailMissing = error => error.code === 'restore_unverified' && error.reason === 'restore_witness_tail_missing'
    && /--archive/.test(error.message) && /dalan backup/.test(error.message) && /Nothing was changed/.test(error.message);
  // Newest deleted: the older copy matches the older checkpoint, but the signed head says generation 2 was latest.
  fs.rmSync(newest);
  assert.throws(() => restore(first), tailMissing);
  assert.ok(live.equals(fs.readFileSync(db)), 'nothing changed');
  // Newest renamed to a name the listing skips: same refusal.
  fs.writeFileSync(path.join(dir, '.checkpoint-0000000002.json'), newestText, { mode: 0o600 });
  assert.throws(() => restore(first), tailMissing);
  assert.ok(live.equals(fs.readFileSync(db)));
  fs.rmSync(path.join(dir, '.checkpoint-0000000002.json'));
  // A fresh backup while healthy repairs by re-chaining from the newest valid checkpoint, and the normal chain restores.
  restore(backup('tail-repaired.bak'));
  assert.deepEqual(jobIds(db), ['tail-1', 'tail-2']);
  // Deleting the head alone no longer restores: these checkpoints were written since heads existed and say so (head_required).
  // A pure 0.9.83 folder (no head, no such flag) still restores; that case is covered below.
  for (const name of fs.readdirSync(dir).filter(n => n.startsWith('head'))) fs.rmSync(path.join(dir, name));
  const liveBefore = fs.readFileSync(db);
  assert.throws(() => restore(second), error => error.code === 'restore_unverified' && error.reason === 'restore_witness_invalid' && /head record is missing/.test(error.message) && /Nothing was changed/.test(error.message));
  assert.ok(liveBefore.equals(fs.readFileSync(db)), 'nothing changed');
});

test('pruning at 201 checkpoints never leaves the head pointing at a pruned file', () => {
  const root = fs.mkdtempSync(path.join(scratch, 'witness-prune-'));
  const state = { schema: 1, high_water: { assignments: 0 }, history_digest: 'a'.repeat(64) };
  for (let i = 0; i < 201; i++) writeWitness(root, 'home1', { kind: 'backup', state, issuer: null, copy: null });
  const names = fs.readdirSync(path.join(root, 'home1')).filter(n => n.startsWith('checkpoint-'));
  assert.equal(names.length, 200);
  assert.equal(latestWitness(root, 'home1').witness_generation, 201);
});

test('the signed head: an old head put back is refused, a one-generation crash gap is accepted, and a backup after tail deletion never reuses a generation', () => {
  const root = fs.mkdtempSync(path.join(scratch, 'witness-head-'));
  const state = { schema: 1, high_water: { assignments: 0 }, history_digest: 'b'.repeat(64) };
  const write = () => writeWitness(root, 'home1', { kind: 'backup', state, issuer: null, copy: null });
  const dir = path.join(root, 'home1'), headFile = path.join(dir, 'head.json');
  const reason = code => error => error.code === 'restore_unverified' && error.reason === code;
  write(); write();
  const headAfter2 = fs.readFileSync(headFile, 'utf8');
  write(); write();
  assert.equal(latestWitness(root, 'home1').witness_generation, 4);
  // An older signed head put back while the newer checkpoints stay: more than a crash explains.
  fs.writeFileSync(headFile, headAfter2, { mode: 0o600 });
  assert.throws(() => latestWitness(root, 'home1'), reason('restore_witness_invalid'));
  // A head exactly one generation behind that the newest checkpoint chains from is the crash between the two writes: accepted.
  const crashDir = fs.mkdtempSync(path.join(scratch, 'witness-crash-'));
  const crashWrite = () => writeWitness(crashDir, 'home1', { kind: 'backup', state, issuer: null, copy: null });
  crashWrite(); crashWrite();
  const crashHead = fs.readFileSync(path.join(crashDir, 'home1/head.json'), 'utf8');
  crashWrite();
  fs.writeFileSync(path.join(crashDir, 'home1/head.json'), crashHead, { mode: 0o600 });
  assert.equal(latestWitness(crashDir, 'home1').witness_generation, 3, 'head one behind, chained: a crash gap');
  // Two crashes in a row (checkpoint written, head not): the next write heals a lagging head before writing on, so the head is never two behind.
  // (This test pins the accepted end state; the heal itself is not isolated by it.)
  const twiceDir = fs.mkdtempSync(path.join(scratch, 'witness-twice-'));
  const twiceHead = path.join(twiceDir, 'home1/head.json');
  const twiceWrite = () => writeWitness(twiceDir, 'home1', { kind: 'backup', state, issuer: null, copy: null });
  twiceWrite(); const headAt1 = fs.readFileSync(twiceHead, 'utf8');
  twiceWrite(); const headAt2 = fs.readFileSync(twiceHead, 'utf8');
  fs.writeFileSync(twiceHead, headAt1, { mode: 0o600 }); // crash 1: checkpoint 2 exists, head still names 1
  twiceWrite(); // heals the head to 2, then writes checkpoint 3 and head 3
  assert.equal(JSON.parse(fs.readFileSync(twiceHead, 'utf8')).witness_generation, 3);
  fs.writeFileSync(twiceHead, headAt2, { mode: 0o600 }); // crash 2 right after checkpoint 3: the healed head (2) is what is left
  assert.equal(latestWitness(twiceDir, 'home1').witness_generation, 3, 'one behind and chained after the second crash');
  // Tail deleted, then an ordinary backup: the new checkpoint skips the lost generation, the gap is recorded, and the chain still verifies.
  const tailDir = fs.mkdtempSync(path.join(scratch, 'witness-tail-'));
  const tailWrite = () => writeWitness(tailDir, 'home1', { kind: 'backup', state, issuer: null, copy: null });
  tailWrite(); tailWrite(); tailWrite();
  fs.rmSync(path.join(tailDir, 'home1/checkpoint-0000000003.json'));
  assert.throws(() => latestWitness(tailDir, 'home1'), reason('restore_witness_tail_missing'));
  const repaired = tailWrite();
  assert.equal(repaired.witness_generation, 4, 'generation 3 is never reused');
  assert.equal(repaired.lost_through, 3);
  assert.equal(latestWitness(tailDir, 'home1').witness_generation, 4);
  assert.ok(!fs.existsSync(path.join(tailDir, 'home1/checkpoint-0000000003.json')));
  // Deleting the repaired checkpoint is refused again, and so is deleting every checkpoint but keeping the head.
  fs.rmSync(path.join(tailDir, 'home1/checkpoint-0000000004.json'));
  assert.throws(() => latestWitness(tailDir, 'home1'), reason('restore_witness_tail_missing'));
  assert.deepEqual(fs.readdirSync(tailDir).sort(), ['home1']);
  assert.equal(fs.readdirSync(path.join(tailDir, 'home1')).filter(n => n.includes('.tmp-')).length, 0, 'no temp files left behind');
});

test('a missing head is refused when any checkpoint requires it; a pure 0.9.83 folder still restores and a fresh backup repairs', () => {
  const state = { schema: 1, high_water: { assignments: 0 }, history_digest: 'c'.repeat(64) };
  const reason = code => error => error.code === 'restore_unverified' && error.reason === code && /Nothing was changed/.test(error.message);
  const fresh = label => { const root = fs.mkdtempSync(path.join(scratch, label)); return { root, dir: path.join(root, 'home1'), write: () => writeWitness(root, 'home1', { kind: 'backup', state, issuer: null, copy: null }) }; };
  // Rewrite every checkpoint as 0.9.83 wrote it: no head_required flag, re-signed with the folder key, chain re-linked.
  const makeLegacy = dir => {
    const key = fs.readFileSync(path.join(dir, 'witness.key'));
    let prev = null;
    for (const name of fs.readdirSync(dir).filter(n => /^checkpoint-\d{10}\.json$/.test(n)).sort()) {
      const { mac, head_required, ...record } = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      record.prev = prev;
      const text = JSON.stringify({ ...record, mac: createHmac('sha256', key).update(JSON.stringify(record)).digest('base64') });
      fs.writeFileSync(path.join(dir, name), text, { mode: 0o600 });
      prev = createHash('sha256').update(text).digest('hex');
    }
    fs.rmSync(path.join(dir, 'head.json'), { force: true });
  };
  // (a) Head and newest checkpoint both deleted: the older checkpoint must not look latest.
  const a = fresh('witness-headreq-a-');
  a.write(); a.write(); a.write();
  assert.equal(JSON.parse(fs.readFileSync(path.join(a.dir, 'checkpoint-0000000003.json'), 'utf8')).head_required, true, 'new checkpoints carry the signed flag');
  fs.rmSync(path.join(a.dir, 'head.json'));
  fs.rmSync(path.join(a.dir, 'checkpoint-0000000003.json'));
  assert.throws(() => latestWitness(a.root, 'home1'), error => reason('restore_witness_invalid')(error) && /head record is missing/.test(error.message) && /dalan backup/.test(error.message));
  // (c) A fresh backup on that folder repairs it: it writes a new checkpoint and head, and restore passes afterwards.
  a.write();
  assert.ok(fs.existsSync(path.join(a.dir, 'head.json')), 'the repair wrote a head again');
  assert.equal(latestWitness(a.root, 'home1').witness_generation, 3);
  // (b) A pure 0.9.83 folder (no head, no flag anywhere) still restores, and the next write adds flag and head.
  const b = fresh('witness-headreq-b-');
  b.write(); b.write();
  makeLegacy(b.dir);
  assert.equal(latestWitness(b.root, 'home1').witness_generation, 2, 'legacy folder accepted');
  b.write();
  assert.equal(latestWitness(b.root, 'home1').witness_generation, 3);
  assert.equal(JSON.parse(fs.readFileSync(path.join(b.dir, 'checkpoint-0000000003.json'), 'utf8')).head_required, true);
  // (d) Mixed folder: old checkpoints without the flag, a newer one with it, head deleted: refused.
  const d = fresh('witness-headreq-d-');
  d.write(); d.write();
  makeLegacy(d.dir);
  d.write();
  fs.rmSync(path.join(d.dir, 'head.json'));
  assert.throws(() => latestWitness(d.root, 'home1'), reason('restore_witness_invalid'));
  // A damaged checkpoint in a head-less folder counts as damaged, not legacy, even when it is not the newest.
  const e = fresh('witness-headreq-e-');
  e.write(); e.write(); e.write();
  makeLegacy(e.dir);
  const oldest = path.join(e.dir, 'checkpoint-0000000001.json');
  fs.writeFileSync(oldest, fs.readFileSync(oldest, 'utf8').replace('cccc', 'dddd'), { mode: 0o600 });
  assert.throws(() => latestWitness(e.root, 'home1'), reason('restore_witness_invalid'));
});

test('healing a lagging head before writing on: a crash on the second head write leaves the head one behind, never two', () => {
  const root = fs.mkdtempSync(path.join(scratch, 'witness-heal-'));
  const state = { schema: 1, high_water: { assignments: 0 }, history_digest: 'd'.repeat(64) };
  const write = () => writeWitness(root, 'home1', { kind: 'backup', state, issuer: null, copy: null });
  const headFile = path.join(root, 'home1/head.json');
  write();
  const headAt1 = fs.readFileSync(headFile, 'utf8');
  write();
  fs.writeFileSync(headFile, headAt1, { mode: 0o600 }); // crash 1: checkpoint 2 exists, head still names 1
  // Fail only the SECOND head write of the next call (the one after the new checkpoint): the heal is the first.
  const realWrite = fs.writeFileSync;
  let headWrites = 0;
  fs.writeFileSync = function (file, ...rest) {
    if (String(file).includes('head.json.tmp-') && ++headWrites === 2) throw new Error('simulated crash writing the head');
    return realWrite.call(this, file, ...rest);
  };
  try {
    assert.throws(write, error => error.code === 'witness_unavailable');
  } finally { fs.writeFileSync = realWrite; }
  assert.equal(headWrites, 2, 'the heal wrote the head, then the post-checkpoint head write failed');
  assert.equal(JSON.parse(fs.readFileSync(headFile, 'utf8')).witness_generation, 2, 'the heal left the head naming checkpoint 2');
  assert.equal(latestWitness(root, 'home1').witness_generation, 3, 'one behind and chained: restore still passes');
});

test('restore digest covers durable batch admission while ignoring pickup observations', () => {
  const {db:file}=makeHome();
  const db=new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID');
    const put=db.prepare('INSERT INTO bridge_state VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    const batch='claim_batch_v1_'+'a'.repeat(64);
    put.run(batch,'{"settlement":{"sealed":false}}');
    put.run('pickup_scan','initial');
    put.run('schema_written_by_release','0.9.70');
    const first=historyState(file);
    put.run('pickup_scan','later');
    // An upgrade rewrites the schema-writer record itself; counting it would block restoring the
    // pre-upgrade copy the upgrade just made.
    put.run('schema_written_by_release','0.9.86');
    const observed=historyState(file);
    assert.equal(first.digest_version,4);
    assert.equal(first.fact_digest,observed.fact_digest);
    assert.notEqual(first.fact_digest_v2,observed.fact_digest_v2);
    put.run(batch,'{"settlement":{"sealed":true}}');
    const settled=historyState(file);
    assert.equal(first.history_digest,settled.history_digest);
    assert.equal(first.fact_digest_v3,settled.fact_digest_v3);
    assert.notEqual(first.fact_digest,settled.fact_digest);
    assert.notEqual(first.fact_tables.bridge_state,settled.fact_tables.bridge_state);
  } finally { db.close(); }
});
