// A migration that really fails on the owner's data is caught by the rehearsal on a private copy: the update is refused, nothing is switched,
// and the live database, its key and its folder are byte-identical afterwards. The failure is the one scripts/migration-atomicity-test.mjs uses: a
// schema-34 database that already holds a table (worker_calls_v35) the v35 step must create. The candidate is the current Store, not a stub.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { updateService } from '../src/service-update.mjs';
import { rehearseMigration } from '../src/service-update-rehearsal.mjs';
import { Store } from '../src/store.mjs';
import { preWorkerFixture } from '../src/test-support/pre-worker-fixture.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = () => { fs.mkdirSync(path.join(process.env.HOME, '.tmp'), { recursive: true }); return fs.realpathSync(fs.mkdtempSync(path.join(process.env.HOME, '.tmp', 'dalan-migfail-'))); };
const mk = t => { const d = scratch(); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const liveDb = home => path.join(home, '.local/share/dot-bridge/bridge.db');
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const tree = dir => { const out = {}; const walk = d => { for (const name of fs.readdirSync(d).sort()) { const f = path.join(d, name); if (fs.statSync(f).isDirectory()) walk(f); else out[path.relative(dir, f)] = sha(f); } }; walk(dir); return out; };

// A schema-34 database with an in-flight job, holding the table the v35 step creates: the migration fails halfway through.
function seedFailingDatabase(home) {
  fs.mkdirSync(path.dirname(liveDb(home)), { recursive: true, mode: 0o700 });
  const store = new Store(liveDb(home), { allowDefaultHomeMigration: true });
  store.submit({ schema_version: 1, request_id: 'in-flight', brief: 'migration failure fixture', inputs: [], expected_output: 'report', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner');
  store.claim('in-flight', 'dot', 'subject', 6);
  preWorkerFixture(store);
  store.db.exec('CREATE TABLE worker_calls_v35(collision TEXT)');
  store.db.close();
  const db = new DatabaseSync(liveDb(home), { readOnly: true });
  try { assert.equal(db.prepare('PRAGMA user_version').get().user_version, 34); } finally { db.close(); }
}
const dataDir = home => path.dirname(liveDb(home));
const leftovers = home => fs.existsSync(path.join(home, 'update-backup')) ? fs.readdirSync(path.join(home, 'update-backup')) : [];
// The candidate package: its own folder whose Store is the current Store, so the real migration runs in the rehearsal child.
function candidateOf(dir, version) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version }));
  fs.writeFileSync(path.join(dir, 'src/store.mjs'), `export * from ${JSON.stringify(pathToFileURL(path.join(root, 'src/store.mjs')).href)};\n`);
  return dir;
}

test('a migration that fails on the copy is refused; the live database, key and folder are byte-identical and no copy is left', async t => {
  const home = mk(t);
  seedFailingDatabase(home);
  const before = tree(dataDir(home));
  await assert.rejects(rehearseMigration({ home, candidate: candidateOf(path.join(home, 'cand'), '9.9.9') }), /worker_calls_v35 already exists/);
  assert.deepEqual(tree(dataDir(home)), before, 'every file under the live data folder, the storage key included, is unchanged');
  assert.deepEqual(leftovers(home), [], 'the rehearsal copy is deleted');
  const db = new DatabaseSync(liveDb(home), { readOnly: true });
  try { assert.equal(db.prepare('PRAGMA user_version').get().user_version, 34, 'the live schema was not touched'); assert.equal(db.prepare("SELECT count(*) n FROM claims WHERE request_id='in-flight'").get().n, 1, 'the in-flight claim is intact'); } finally { db.close(); }
});

test('an update whose migration fails on the copy is refused with candidate_migration_failed before anything is stopped or switched', async t => {
  const home = mk(t);
  const config = path.join(home, '.config/dot-bridge'), unitDir = path.join(home, 'systemd/user'), oldRepo = path.join(home, 'old');
  const candidate = candidateOf(path.join(home, 'versions/1.0.1/node_modules/@tnunamak/dalan'), '1.0.1');
  for (const dir of [config, unitDir, oldRepo]) fs.mkdirSync(dir, { recursive: true });
  const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  writeJson(path.join(oldRepo, 'package.json'), { name: '@tnunamak/dalan', version: '1.0.0' });
  fs.symlinkSync('old', path.join(home, 'current'));
  const unit = path.join(unitDir, 'dalan-fixture.service');
  fs.writeFileSync(unit, `[Service]\nWorkingDirectory=${oldRepo}\nExecStart=/fixture/node ${oldRepo}/src/server.mjs\n`, { mode: 0o600 });
  writeJson(path.join(config, 'service-install.json'), { schema_version: 1, home, repo: oldRepo, version: '1.0.0', unit: 'dalan-fixture', unit_dir: unitDir, platform: 'linux', node: process.execPath, release_integrity: 'sha512-old' });
  writeJson(path.join(config, 'workers.json'), { workers: { w: {} } });
  seedFailingDatabase(home);
  const dataBefore = tree(dataDir(home)), unitBefore = fs.readFileSync(unit, 'utf8');
  const catalogs = { w: [] }, calls = [];
  const seams = {
    latestRelease: async () => ({ name: '@tnunamak/dalan', version: '1.0.1', dist: { integrity: 'sha512-fixture' } }),
    installRelease: async () => candidate,
    probeService: async () => ({ version: '1.0.0', catalogs, enable_workspace: false }),
    probeCandidate: async () => ({ version: '1.0.1', catalogs }),
    controlService: async (_receipt, action) => { calls.push(action); },
    healthTimeoutMs: 500,
  };
  await assert.rejects(updateService({ home }, seams), /worker_calls_v35 already exists/);
  const result = JSON.parse(fs.readFileSync(path.join(home, 'update-result.json'), 'utf8'));
  assert.equal(result.outcome, 'candidate_migration_failed');
  assert.match(result.message, /worker_calls_v35 already exists/);
  assert.deepEqual(calls, [], 'the service was not stopped, reloaded or restarted');
  assert.equal(fs.realpathSync(path.join(home, 'current')), oldRepo, 'the old release is still selected');
  assert.equal(fs.readFileSync(unit, 'utf8'), unitBefore, 'the unit file is unchanged');
  assert.equal(fs.existsSync(path.join(home, 'update-transaction.json')), false, 'no update journal was opened');
  assert.deepEqual(tree(dataDir(home)), dataBefore, 'the live database, its key and its folder are byte-identical');
  assert.deepEqual(leftovers(home), [], 'no rehearsal copy and no saved snapshot were left');
});
