// A restored or archived copy of the bridge database never creates access the original did not have, and an archive copy can never be opened
// as a live bridge. Runs real `dalan backup` / `dalan restore` in isolated homes; never touches a live bridge.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Store, SUPPORTED_SCHEMA_VERSION } from '../src/store.mjs';
import { createToolRegistry } from '../src/tool-registry.mjs';
import { openSealed, readOwnerKey, snapshotKey } from '../src/upgrade-snapshot.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const scratch = process.env.TMPDIR ?? path.join(process.env.HOME, '.tmp');
fs.mkdirSync(scratch, { recursive: true });

function makeHome() {
  const home = fs.mkdtempSync(path.join(scratch, 'ras-'));
  const data = path.join(home, '.local/share/dalan'), config = path.join(home, '.config/dalan');
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  return { home, data, config, db: path.join(data, 'bridge.db') };
}
const job = id => ({ schema_version: 1, request_id: id, brief: 'fixture job', inputs: [], expected_output: 'text', execution_scope: 'read-only' });
const openStore = file => new Store(file, { allowDefaultHomeMigration: true });
const cli = (home, ...args) => new Promise(resolve => execFile(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(repo, 'bin/dot-worker.mjs'), ...args],
  { env: { ...process.env, HOME: home, DALAN_HOME: home }, encoding: 'utf8' }, (error, stdout, stderr) => resolve({ status: error ? (error.code ?? 1) : 0, stdout, stderr })));
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sidecars = file => ['-wal', '-shm', '-journal'].filter(tail => fs.existsSync(file + tail));

const GRANT_TABLES = ['registered_tools', 'tool_grants', 'relationships', 'tool_registry_log', 'tool_registry_meta'];
function rows(file, tables = GRANT_TABLES) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT * FROM "${name}"`).all().map(row => JSON.stringify({ ...row })).sort()]));
  } finally { db.close(); }
}

// A bridge database with jobs, one registered tool granted to one worker, and one relationship.
function seed(db, { extraGrant = false } = {}) {
  const store = openStore(db);
  try {
    const registry = createToolRegistry({ store, handlers: { echo: { run: async () => null } } });
    const spec = name => ({ name, description: 'fixture tool', class: 'read', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, handler: { kind: 'echo' } });
    registry.register(spec('fixture_tool'));
    registry.grant('fixture_tool', 'dot');
    if (extraGrant) { registry.register(spec('live_only_tool')); registry.grant('live_only_tool', 'dot'); }
    store.db.prepare("INSERT INTO relationships (relationship_id, my_roles, counterpart_ref, pattern, continuity, onward, created_at) VALUES ('rel_fixture','[\"requester\"]','dot','outbound_only','new_work','none','2026-01-01T00:00:00.000Z')").run();
    for (const id of ['job-1', 'job-2']) store.submit(job(id), { mode: 'none' }, null, 'fixture owner');
  } finally { store.db.close(); }
}
// A plain authorization store with a client, a grant-bearing row and a connection; restore must never touch it.
function writeAsStore(config) {
  const file = path.join(config, 'as.sqlite');
  const as = new DatabaseSync(file);
  as.exec(`CREATE TABLE oidc(model TEXT, id TEXT, payload TEXT, created_at INTEGER);
    CREATE TABLE static_clients(client_id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE connections(connection_id TEXT PRIMARY KEY, client_id TEXT, resource TEXT);
    INSERT INTO oidc VALUES ('Client','client-1','{"client_id":"client-1"}',1),('Grant','grant-1','{"accountId":"owner"}',2);
    INSERT INTO static_clients VALUES ('client-1');
    INSERT INTO connections VALUES ('conn-1','client-1','x');`);
  as.close();
  return file;
}

test('--archive marks the copy: one dalan_archive row, mode 0400, and the Store refuses to open it', async () => {
  const { home, db } = makeHome();
  seed(db);
  const copy = JSON.parse((await cli(home, 'backup', '--json')).stdout).path;
  const out = path.join(fs.mkdtempSync(path.join(scratch, 'ras-out-')), 'old.db');
  const made = await cli(home, 'restore', copy, '--archive', out);
  assert.equal(made.status, 0, made.stderr);
  assert.equal(fs.statSync(out).mode & 0o777, 0o400);
  assert.deepEqual(sidecars(out), [], 'writing the marker leaves no journal behind');
  const read = new DatabaseSync(out, { readOnly: true });
  const marker = read.prepare('SELECT * FROM dalan_archive').all();
  assert.equal(marker.length, 1);
  assert.equal(marker[0].source_schema, SUPPORTED_SCHEMA_VERSION);
  assert.ok(Number.isInteger(marker[0].created_at_ms) && marker[0].created_at_ms > 0);
  assert.equal(read.prepare('SELECT count(*) n FROM assignments').get().n, 2, 'sqlite readers still see the jobs');
  read.close();
  const before = sha(out);
  // Even with the mode widened, the Store refuses before any migration or write.
  fs.chmodSync(out, 0o600);
  assert.throws(() => openStore(out), error => {
    assert.equal(error.code, 'archive_not_writable');
    assert.match(error.message, /^archive_not_writable: this file is a read-only archive made by dalan restore --archive; open it read-only or restore a real backup$/);
    return true;
  });
  assert.equal(sha(out), before, 'the refusal wrote nothing');
  assert.deepEqual(sidecars(out), []);
  // An older-schema archive is not migrated either.
  const old = new DatabaseSync(out); old.exec('PRAGMA user_version=70'); old.close();
  const oldSha = sha(out);
  assert.throws(() => openStore(out), { code: 'archive_not_writable' });
  assert.equal(sha(out), oldSha);
  // The start fence's own lock file sits beside any database a Store opens; any other file would be a pre-upgrade copy.
  assert.deepEqual(fs.readdirSync(path.dirname(out)).filter(name => name !== '.bridge-restore-open.sqlite').sort(), ['old.db'], 'no pre-upgrade copy was made beside the archive');
});

test('an archive made from the sealed pre-upgrade copy is plain and marked the same way', async () => {
  const { home, data, db } = makeHome();
  seed(db);
  const set = (file, v) => { const d = new DatabaseSync(file); d.exec(`PRAGMA user_version=${v}`); d.close(); };
  set(db, 70);
  openStore(db).db.close();
  const sealed = path.join(data, fs.readdirSync(data).find(name => /\.pre-v70-.*\.bak$/.test(name)));
  assert.ok(fs.readFileSync(sealed).subarray(0, 10).equals(Buffer.from('DALANSNAP1')));
  const out = path.join(fs.mkdtempSync(path.join(scratch, 'ras-out-')), 'sealed.db');
  const made = await cli(home, 'restore', sealed, '--archive', out);
  assert.equal(made.status, 0, made.stderr);
  const read = new DatabaseSync(out, { readOnly: true });
  assert.equal(read.prepare('SELECT source_schema FROM dalan_archive').get().source_schema, 70);
  read.close();
  fs.chmodSync(out, 0o600);
  assert.throws(() => openStore(out), { code: 'archive_not_writable' });
});

test('restore-check, a read-only opener, still works on an archive', async () => {
  const { home, db } = makeHome();
  seed(db);
  const copy = JSON.parse((await cli(home, 'backup', '--json')).stdout).path;
  const root = fs.mkdtempSync(path.join(scratch, 'ras-check-'));
  const out = path.join(root, 'bridge.db');
  assert.equal((await cli(home, 'restore', copy, '--archive', out)).status, 0);
  fs.cpSync(`${db}.secrets`, `${out}.secrets`, { recursive: true });
  const config = fs.mkdtempSync(path.join(scratch, 'ras-cfg-'));
  const check = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(repo, 'src/restore-check.mjs'), root, config], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(JSON.parse(check.stdout).assignments, 2);
});

test('dalan restore refuses an archive file as input, in every mode, and changes nothing', async () => {
  const { home, data, db } = makeHome();
  seed(db);
  const copy = JSON.parse((await cli(home, 'backup', '--json')).stdout).path;
  const out = path.join(fs.mkdtempSync(path.join(scratch, 'ras-out-')), 'old.db');
  assert.equal((await cli(home, 'restore', copy, '--archive', out)).status, 0);
  const live = sha(db), names = fs.readdirSync(data).sort();
  for (const args of [['--yes'], [], ['--archive', path.join(path.dirname(out), 'again.db')]]) {
    const run = await cli(home, 'restore', out, ...args);
    assert.notEqual(run.status, 0, `restore ${args}: ${run.stdout}`);
    assert.match(run.stderr, /archive_not_writable/);
  }
  assert.equal(sha(db), live, 'the live database is untouched');
  assert.deepEqual(fs.readdirSync(data).sort(), names, 'no staging folder or kept database appeared');
  assert.deepEqual(fs.readdirSync(path.dirname(out)), ['old.db']);
});

test('restore --yes makes no grants: grant tables equal the copy and the authorization store is byte-identical', async () => {
  const { home, config, db } = makeHome();
  seed(db);
  const as = writeAsStore(config), asBefore = sha(as);
  const copy = JSON.parse((await cli(home, 'backup', '--json')).stdout).path;
  // A backup is sealed to the owner's storage key; read its rows from an opened scratch copy.
  const opened = path.join(fs.mkdtempSync(path.join(scratch, 'ras-open-')), 'copy.db');
  openSealed(copy, snapshotKey(readOwnerKey(db)), opened);
  const copyRows = rows(opened);
  assert.equal(copyRows.tool_grants.length, 1);
  assert.equal(copyRows.relationships.length, 1);
  // Going back to a copy must not invent a grant: with no record added since the copy, the restore leaves the grant tables equal to it.
  const done = await cli(home, 'restore', copy, '--yes');
  assert.equal(done.status, 0, done.stderr + done.stdout);
  assert.deepEqual(rows(db), copyRows, 'tool_grants, relationships and tool tables are row-identical to the copy');
  assert.equal(sha(as), asBefore, 'as.sqlite is byte-identical');
  assert.deepEqual(sidecars(as), []);
  // A tool and a grant added after the copy are facts the copy lacks (M-003): going back would discard them, so the restore is
  // refused as archive-only and changes nothing.
  const store = openStore(db);
  const registry = createToolRegistry({ store, handlers: { echo: { run: async () => null } } });
  registry.register({ name: 'live_only_tool', description: 'added after the copy', class: 'read', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, handler: { kind: 'echo' } });
  registry.grant('live_only_tool', 'dot');
  store.db.close();
  assert.equal(rows(db).tool_grants.length, 2);
  const liveBefore = sha(db);
  const refused = await cli(home, 'restore', copy, '--yes');
  assert.notEqual(refused.status, 0, refused.stdout);
  assert.match(refused.stderr, /rollback_past_new_commit/);
  assert.equal(sha(db), liveBefore, 'the live database is untouched');
  assert.equal(rows(db).tool_grants.length, 2);
  assert.equal(sha(as), asBefore, 'as.sqlite is byte-identical');
  // Opening the restored database as a bridge adds nothing either.
  const grantsBefore = rows(db, ['tool_grants', 'relationships']);
  openStore(db).db.close();
  assert.deepEqual(rows(db, ['tool_grants', 'relationships']), grantsBefore);
});

test('migrating an old-schema database adds no row to tool_grants or relationships', () => {
  for (const withGrant of [false, true]) {
    const { db } = makeHome();
    const store = openStore(db);
    if (withGrant) {
      const registry = createToolRegistry({ store, handlers: { echo: { run: async () => null } } });
      registry.register({ name: 'fixture_tool', description: 'existing grant', class: 'read', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, handler: { kind: 'echo' } });
      registry.grant('fixture_tool', 'dot');
    }
    store.submit(job('old-1'), { mode: 'none' }, null, 'fixture owner');
    // Rewind to schema 69: no relationships table, no assignment reference.
    store.db.exec('ALTER TABLE assignments DROP COLUMN relationship_id; DROP TABLE relationships; PRAGMA user_version=69;');
    store.db.close();
    const strip = list => list.map(text => { const { scope, expires_at, ...rest } = JSON.parse(text); return JSON.stringify(rest); }).sort();
    const before = rows(db, ['tool_grants']).tool_grants;
    openStore(db).db.close();
    const after = rows(db, ['tool_grants', 'relationships']);
    assert.deepEqual(strip(after.tool_grants), strip(before), `grants unchanged by migration (withGrant=${withGrant})`);
    assert.equal(after.tool_grants.length, before.length);
    assert.deepEqual(after.relationships, [], 'migration created no relationship');
  }
});
