// `dalan backup` and `dalan restore` against a real Store in an isolated home: take a copy, simulate an upgrade that an
// older Dalan refuses, go back with the CLI, and find the original jobs. Never touches a live bridge.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Store, SUPPORTED_SCHEMA_VERSION } from '../src/store.mjs';
import { adminSocketPath, ensureAdminSocketDir } from '../src/admin-socket.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const scratch = process.env.TMPDIR ?? path.join(process.env.HOME, '.tmp');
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
const jobIds = file => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare('SELECT request_id FROM assignments ORDER BY request_id').all().map(r => r.request_id); } finally { db.close(); } };
function setVersion(file, version) { const db = new DatabaseSync(file); db.exec(`PRAGMA user_version=${version}`); db.close(); }
const cli = (home, ...args) => new Promise(resolve => execFile(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(repo, 'bin/dot-worker.mjs'), ...args],
  { env: { ...process.env, HOME: home, DALAN_HOME: home }, encoding: 'utf8' }, (error, stdout, stderr) => resolve({ status: error ? (error.code ?? 1) : 0, stdout, stderr })));
const asideFiles = data => fs.readdirSync(data).filter(name => name.startsWith('bridge.db.replaced-') && !/-(wal|shm|journal)$/.test(name));

test('upgrade, refusal by older code, restore the pre-upgrade copy, original jobs are back', async () => {
  const { home, data, db } = makeHome();
  addJobs(db, ['job-before-1', 'job-before-2']);
  // An older database upgraded by this Dalan leaves a pre-upgrade copy.
  setVersion(db, 70);
  openStore(db).db.close();
  const copies = fs.readdirSync(data).filter(name => /\.pre-v70-.*\.bak$/.test(name));
  assert.equal(copies.length, 1);
  addJobs(db, ['job-after-upgrade']);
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
  // Without --yes: a plan only.
  const plan = await cli(home, 'restore', path.join(data, copies[0]));
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /1 job in the current database is newer than the backup/);
  assert.match(plan.stdout, /Nothing was changed/);
  assert.deepEqual(asideFiles(data), []);
  const done = await cli(home, 'restore', path.join(data, copies[0]), '--yes');
  assert.equal(done.status, 0, done.stderr + done.stdout);
  assert.match(done.stdout, /Restored .*\n/);
  assert.match(done.stdout, /restore-check: ok/);
  assert.match(done.stdout, /is kept at .*bridge\.db\.replaced-/);
  assert.equal((fs.statSync(db).mode & 0o777), 0o600);
  const kept = asideFiles(data);
  assert.equal(kept.length, 1, 'the replaced database is kept, not deleted');
  assert.ok(jobIds(path.join(data, kept[0])).includes('job-after-upgrade'));
  // The restored home opens with this code and has the original jobs; the pre-upgrade copy is still there.
  const store = openStore(db);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, SUPPORTED_SCHEMA_VERSION);
  store.db.close();
  assert.deepEqual(jobIds(db), ['job-before-1', 'job-before-2']);
  assert.ok(fs.existsSync(path.join(data, copies[0])));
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
  assert.deepEqual(jobIds(made.path), ['live-1', 'live-2']);
  open.db.close();
  const other = fs.mkdtempSync(path.join(scratch, 'other-disk-'));
  const out = path.join(other, 'nightly.bak');
  assert.equal((await cli(home, 'backup', '--out', out)).status, 0);
  assert.deepEqual(jobIds(out), ['live-1', 'live-2']);
  const again = await cli(home, 'backup', '--out', out);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /already exists/);
  const missing = await cli(home, 'backup', '--out', path.join(other, 'no-such-dir', 'x.bak'));
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /does not exist/);
  // --list shows manual backups beside the database and, with --dir, those on another disk.
  const text = (await cli(home, 'restore', '--list', '--dir', other)).stdout;
  assert.match(text, /nightly\.bak/);
  assert.match(text, /bridge\.db\.backup-/);
  void data;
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
  const copy = path.join(data, 'bridge.db.backup-20261201T000000Z.bak');
  const source = new DatabaseSync(db); source.prepare('VACUUM INTO ?').run(copy); source.close();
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
  const copy = path.join(data, 'bridge.db.backup-20261201T000000Z.bak');
  const source = new DatabaseSync(db); source.prepare('VACUUM INTO ?').run(copy); source.close();
  addJobs(db, ['b']);
  fs.writeFileSync(`${db}-wal`, ''); fs.writeFileSync(`${db}-shm`, '');
  assert.equal((await cli(home, 'restore', copy, '--yes')).status, 0);
  assert.equal((await cli(home, 'restore', copy, '--yes')).status, 0);
  const names = fs.readdirSync(data).filter(name => name.startsWith('bridge.db.replaced-'));
  assert.equal(names.filter(name => !/-(wal|shm)$/.test(name)).length, 2, 'both replaced databases are kept');
  assert.equal(names.filter(name => /-wal$/.test(name)).length, 1);
  assert.ok(names.some(name => !/-(wal|shm)$/.test(name) && jobIds(path.join(data, name)).includes('b')));
  assert.ok(fs.existsSync(copy), 'the backup itself is kept');
  assert.deepEqual(jobIds(db), ['a']);
});

test('the refusal without any copy still names the way back', () => {
  const { db } = makeHome();
  addJobs(db, ['x']);
  setVersion(db, SUPPORTED_SCHEMA_VERSION + 1);
  assert.throws(() => openStore(db), /Fix: .*dalan restore --list.*install the Dalan version that upgraded this database, or a newer one/s);
});
