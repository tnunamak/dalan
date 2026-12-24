// Finished database backups stay where they are during an update, and every way back keeps them (src/finished-backups.mjs).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store, SUPPORTED_SCHEMA_VERSION as SCHEMA } from '../src/store.mjs';
import { backupDatabase, listCopies } from '../src/db-backup.mjs';
import { backupBeforeMigration } from '../src/pre-migration-backup.mjs';
import { readOwnerKey, snapshotKey } from '../src/upgrade-snapshot.mjs';
import { witnessRootFor } from '../src/restore-witness.mjs';
import { finishedBackups } from '../src/finished-backups.mjs';
import { goBackService, recoverService, snapshotMarker, updateService } from '../src/service-update.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)), DATA = '.local/share/dot-bridge', CONFIG = '.config/dot-bridge';
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 }); };
const OLD = ['bridge.db.backup-20260101T000000Z.bak', 'bridge.db.backup-20260102T000000Z.bak', `bridge.db.pre-v${SCHEMA}-20260103T000000Z.bak`];

// A home with three finished backups (by hand, by the service's own backup check, by a start before an upgrade), and an update of it with fake service seams.
function fixture(t, { format = false, oldKnows = true, newKnows = true, healthy = true } = {}) {
  const base = path.join(process.env.HOME, '.tmp'); fs.mkdirSync(base, { recursive: true });
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(base, 'dalan-in-place-'))), home = path.join(parent, 'home');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const data = path.join(home, DATA), config = path.join(home, CONFIG), units = path.join(home, 'units'), oldRepo = path.join(home, 'old');
  const candidate = path.join(home, 'versions/1.0.1/node_modules/@tnunamak/dalan'), db = path.join(data, 'bridge.db');
  for (const [repo, version, knows] of [[oldRepo, '1.0.0', oldKnows], [candidate, '1.0.1', newKnows]]) {
    write(path.join(repo, 'package.json'), { name: '@tnunamak/dalan', version });
    if (knows) write(path.join(repo, 'src/finished-backups.mjs'), '');
  }
  fs.symlinkSync('old', path.join(home, 'current'));
  write(path.join(units, 'dalan-fixture.service'), `[Service]\nWorkingDirectory=${oldRepo}\nExecStart=/fixture/node ${oldRepo}/src/server.mjs\n`);
  write(path.join(config, 'service-install.json'), { schema_version: 1, home, repo: oldRepo, version: '1.0.0', unit: 'dalan-fixture', unit_dir: units, platform: 'linux', node: process.execPath, release_integrity: 'sha512-old' });
  write(path.join(config, 'workers.json'), { workers: { w: {} } });
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const store = new Store(db, { allowDefaultHomeMigration: true }), where = { witnessRoot: witnessRootFor(home, { adopt: true }), configRoot: config };
  const before = path.basename(backupBeforeMigration(store.db, db, SCHEMA, { now: Date.UTC(2026, 0, 3), key: snapshotKey(readOwnerKey(db)), ...where }));
  store.db.close();
  const backup = (options = {}) => path.basename(backupDatabase(db, { ...where, ...options }).path);
  assert.deepEqual([backup({ now: Date.UTC(2026, 0, 1) }), backup({ out: path.join(data, OLD[1]), now: Date.UTC(2026, 0, 2) }), before], OLD);
  write(path.join(data, 'note.txt'), 'before');
  const catalogs = { w: [] }; let up = false;
  const seams = {
    latestRelease: async () => ({ name: '@tnunamak/dalan', version: '1.0.1', dist: { integrity: 'sha512-fixture' } }),
    installRelease: async () => candidate,
    probeCandidate: async () => ({ version: '1.0.1', catalogs }),
    rehearseMigration: async () => ({ schema_from: SCHEMA, schema_to: SCHEMA + Number(format), ok: true }),
    controlService: async (_receipt, action) => { if (action === 'restart') up = !up; },
    probeService: async () => ({ version: up ? healthy ? '1.0.1' : '0.0.0' : '1.0.0', catalogs, schema_version: SCHEMA + Number(up && format), enable_workspace: false }),
    healthTimeoutMs: 300,
  };
  const digests = Object.fromEntries(OLD.map(name => [name, sha(path.join(data, name))]));
  const journal = () => { try { return JSON.parse(fs.readFileSync(path.join(home, 'update-transaction.json'), 'utf8')); } catch { return null; } };
  return { parent, home, data, config, db, seams, backup, digests, journal, catalogs, oldRepo, update: options => updateService({ home, yes: true, ...options }, seams) };
}
const backAt = async (_home, receipt) => ({ version: JSON.parse(fs.readFileSync(path.join(receipt.repo, 'package.json'), 'utf8')).version, catalogs: { w: [] } });
function backupsUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? backupsUnder(path.join(dir, entry.name)) : entry.name.endsWith('.bak') ? [path.join(dir, entry.name)] : []);
}
// Every one of `names` lies beside the database with the bytes it had, can be listed and opened, and lies nowhere else.
function keptAll(f, label, names = OLD) {
  const listed = listCopies(path.join(f.home, DATA, 'bridge.db'), SCHEMA);
  for (const name of names) {
    const file = path.join(f.home, DATA, name);
    assert.ok(fs.existsSync(file), `${label}: ${name} is gone`);
    if (f.digests[name]) assert.equal(sha(file), f.digests[name], `${label}: ${name} changed`);
    assert.equal(listed.find(row => row.path === file)?.openable, true, `${label}: ${name} is not listed as a copy that can be opened`);
  }
  assert.deepEqual(backupsUnder(f.home).map(file => path.relative(f.home, file)).filter(file => names.includes(path.basename(file))).sort(), names.map(name => path.join(DATA, name)).sort(), `${label}: no second copy`);
}
function isBack(f, label) {
  assert.equal(fs.readFileSync(path.join(f.home, DATA, 'note.txt'), 'utf8'), 'before', label);
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), path.join(f.home, 'old'), label);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, CONFIG, 'service-install.json'), 'utf8')).version, '1.0.0', label);
  assert.equal(fs.existsSync(path.join(f.home, 'update-transaction.json')), false, `${label}: the update is closed`);
  assert.deepEqual(fs.readdirSync(f.home).filter(name => /^\.(config|local)\./.test(name) || name === 'update-backup'), [], `${label}: nothing is left over`);
}

test('an update copies no finished backup, and asks for less space by exactly their size', async t => {
  const f = fixture(t), knows = path.join(f.oldRepo, 'src/finished-backups.mjs'), { installRelease } = f.seams;
  // What it asks for: the least free space with which the update gets past its check, to 30 kB.
  const asks = async () => {
    let low = 256e6, high = 286e6;
    f.seams.installRelease = async () => { throw new Error('enough'); };
    while (high - low > 30e3) {
      const free = (low + high) / 2; f.seams.freeBytes = () => free;
      await assert.rejects(f.update(), error => { if (error.message === 'enough') high = free; else { assert.match(error.message, /Free some space/); low = free; } return true; });
    }
    delete f.seams.freeBytes; f.seams.installRelease = installRelease;
    return high;
  };
  const copiedBy = async update => {
    const copied = [], copy = fs.copyFileSync, watch = t.mock.method(fs, 'copyFileSync', (from, to, ...rest) => { copied.push(path.basename(String(from))); return copy(from, to, ...rest); });
    try { assert.equal((await update()).outcome, 'updated'); } finally { watch.mock.restore(); }
    return copied.filter(name => OLD.includes(name)).sort();
  };
  const size = OLD.reduce((sum, name) => sum + fs.statSync(path.join(f.data, name)).size, 0);
  const now = await asks(); fs.rmSync(knows); const before = await asks(); write(knows, '');
  assert.ok(size > 1e6 && Math.abs(before - now - 2 * size) < 100e3, `the space falls by the backups, once for the copy and once for going back: ${before - now} of ${2 * size}`);
  assert.deepEqual(await copiedBy(f.update), [], 'not one is copied');
  const full = fixture(t, { oldKnows: false });
  assert.deepEqual(await copiedBy(full.update), [...OLD].sort(), 'a release that cannot know this gets the full copy');
  keptAll(f, 'after the update'); keptAll(full, 'after an update with a full copy');
});

test('a failed update goes back by itself and keeps every backup, also one made while it ran', async t => {
  const f = fixture(t, { healthy: false }); let during;
  const control = f.seams.controlService; let restarts = 0;
  f.seams.controlService = async (receipt, action) => {
    if (action === 'restart' && ++restarts === 1) { assert.equal(f.journal().phase, 'switched'); during = f.backup({ now: Date.UTC(2026, 0, 9), managedUpdate: true }); f.digests[during] = sha(path.join(f.data, during)); }
    return control(receipt, action);
  };
  await assert.rejects(f.update());
  assert.equal(restarts, 2);
  isBack(f, 'rolled back'); keptAll(f, 'rolled back', [...OLD, during]);
});

test('go-back by hand keeps every backup in place, and `dalan restore --list` shows them', async t => {
  const f = fixture(t, { format: true }), done = await f.update();
  assert.equal(done.outcome, 'updated');
  assert.deepEqual(backupsUnder(done.kept), [], 'the kept copy holds no backup');
  const own = backupsUnder(f.data).map(file => path.basename(file)).filter(name => !OLD.includes(name)), later = f.backup({ now: Date.UTC(2026, 0, 9) });
  write(path.join(f.data, 'note.txt'), 'after');
  for (const name of [...own, later]) f.digests[name] = sha(path.join(f.data, name));
  // One went in the meantime: rotation or the owner removed it. That does not stop the way back.
  fs.rmSync(path.join(f.data, OLD[0]));
  f.seams.probeService = backAt;
  assert.equal((await goBackService({ home: f.home, yes: true }, f.seams)).outcome, 'went_back');
  isBack(f, 'went back'); keptAll(f, 'went back', [OLD[1], OLD[2], ...own, later]);
  assert.equal(fs.existsSync(path.join(f.data, OLD[0])), false, 'a removed one does not come back');
  fs.mkdirSync(path.join(f.oldRepo, 'bin')); fs.symlinkSync(path.join(root, 'bin/dalan.mjs'), path.join(f.oldRepo, 'bin/dalan.mjs'));
  const list = spawnSync(process.execPath, [path.join(root, 'bin/dalan.mjs'), 'restore', '--list'], { encoding: 'utf8', env: { ...process.env, HOME: f.home, DALAN_HOME: f.home } });
  assert.equal(list.status, 0, list.stderr);
  for (const name of [OLD[1], OLD[2], later]) assert.match(list.stdout, new RegExp(name.replaceAll('.', '\\.')));
});

test('whatever is not surely a finished backup is copied as before, and comes back with the copy', async t => {
  const f = fixture(t, { format: true }), doubtful = { 'bridge.db.backup-20250101T000000Z.bak': 'not sealed', 'bridge.db.pre-v3-20250101T000000Z.bak': 'neither' };
  for (const [name, text] of Object.entries(doubtful)) write(path.join(f.data, name), text);
  const cut = path.join(f.data, OLD[0]); fs.truncateSync(cut, fs.statSync(cut).size - 1); f.digests[OLD[0]] = sha(cut); // a finished one that was damaged later
  fs.symlinkSync(OLD[1], path.join(f.data, 'bridge.db.backup-20250102T000000Z.bak'));
  const done = await f.update(), saved = path.join(done.kept, 'update-backup/snapshot', DATA);
  assert.deepEqual(fs.readdirSync(saved).filter(name => name.endsWith('.bak')).sort(), ['bridge.db.backup-20250102T000000Z.bak', ...Object.keys(doubtful), OLD[0]].sort());
  for (const name of Object.keys(doubtful)) fs.rmSync(path.join(f.data, name));
  f.seams.probeService = backAt;
  assert.equal((await goBackService({ home: f.home, yes: true }, f.seams)).outcome, 'went_back');
  for (const [name, text] of Object.entries(doubtful)) assert.equal(fs.readFileSync(path.join(f.data, name), 'utf8'), text);
  for (const name of OLD) assert.equal(sha(path.join(f.data, name)), f.digests[name]);
});

test('a backup that appears or is cleaned up while the update makes its copy', async t => {
  for (const format of [true, false]) {
    const f = fixture(t, { format }), copy = fs.copyFileSync; let made;
    const watch = t.mock.method(fs, 'copyFileSync', (from, to, ...rest) => {
      const done = copy(from, to, ...rest);
      if (!made && String(to).includes('snapshot.pending') && String(from).endsWith('note.txt')) { // the last file of the data folder: the list of files was read long before
        made = 'bridge.db.backup-20260109T000000Z.bak'; fs.renameSync(path.join(f.parent, made), path.join(f.data, made)); fs.rmSync(path.join(f.data, OLD[0]));
      }
      return done;
    });
    f.backup({ out: path.join(f.parent, 'bridge.db.backup-20260109T000000Z.bak'), now: Date.UTC(2026, 0, 9) });
    f.digests['bridge.db.backup-20260109T000000Z.bak'] = sha(path.join(f.parent, 'bridge.db.backup-20260109T000000Z.bak'));
    const { probeService } = f.seams;
    if (!format) f.seams.probeService = async (...args) => { const seen = await probeService(...args); return seen.version === '1.0.1' ? { ...seen, version: '0.0.0' } : seen; };
    if (format) assert.equal((await f.update()).outcome, 'updated'); else await assert.rejects(f.update());
    watch.mock.restore(); assert.ok(made);
    if (format) { f.seams.probeService = backAt; assert.equal((await goBackService({ home: f.home, yes: true }, f.seams)).outcome, 'went_back'); }
    isBack(f, `format ${format}`); keptAll(f, `format ${format}`, [OLD[1], OLD[2], made]);
    assert.equal(fs.existsSync(path.join(f.data, OLD[0])), false);
  }
});

test('a saved copy that an older release made, with the backups in it, still goes back as before', async t => {
  for (const newKnows of [true, false]) {
    const f = fixture(t, { format: true, oldKnows: false, newKnows }), done = await f.update();
    const marker = JSON.parse(fs.readFileSync(path.join(done.kept, 'update-backup/snapshot/.snapshot-complete.json'), 'utf8'));
    assert.deepEqual([marker.complete, marker.version, marker.backups], [true, 1, undefined], 'the copy is the one that older releases make');
    assert.deepEqual(marker, snapshotMarker(path.join(done.kept, 'update-backup/snapshot'), marker.roots));
    fs.rmSync(path.join(f.data, OLD[0])); write(path.join(f.data, 'note.txt'), 'after');
    f.seams.probeService = backAt;
    assert.equal((await goBackService({ home: f.home, yes: true }, f.seams)).outcome, 'went_back');
    isBack(f, 'older copy');
    for (const name of OLD) assert.equal(sha(path.join(f.data, name)), f.digests[name], 'it comes back from the copy');
  }
});

test('an older release refuses a saved copy without the backups instead of losing them', async t => {
  const f = fixture(t, { format: true }), done = await f.update();
  const marker = JSON.parse(fs.readFileSync(path.join(done.kept, 'update-backup/snapshot/.snapshot-complete.json'), 'utf8'));
  // Every release since 0.6.2 requires `complete === true`, and since 0.9.90 also `version === 1`: before it stops a service or replaces a file.
  assert.notEqual(marker.complete, true); assert.notEqual(marker.version, 1);
  assert.deepEqual(marker.backups, { dir: DATA, left_out: OLD });
  assert.ok(fs.existsSync(path.join(root, 'src/finished-backups.mjs')), 'the name by which a package shows that it knows such a copy');
  assert.equal(finishedBackups(f.home).dir, DATA);
});
