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
    return [...new Set(copied)].filter(name => OLD.includes(name)).sort(); // one made in the last two seconds is copied again after the stop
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

test('go-back refuses a mismatched saved release before service control', async t => {
  const f = fixture(t, { format: true });
  assert.equal((await f.update()).outcome, 'updated');
  const active = fs.realpathSync(path.join(f.home, 'current'));
  write(path.join(f.data, 'note.txt'), 'after');
  write(path.join(f.oldRepo, 'package.json'), { name: '@tnunamak/dalan', version: '9.9.9' });
  let controlled = false;
  f.seams.controlService = async () => { controlled = true; throw new Error('unexpected service control'); };
  await assert.rejects(goBackService({ home: f.home, yes: true }, f.seams), /saved release version does not match its update record/);
  assert.equal(controlled, false);
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), active);
  assert.equal(fs.readFileSync(path.join(f.data, 'note.txt'), 'utf8'), 'after');
  assert.equal(f.journal(), null);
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

test('a backup that is damaged after the space was checked goes into the copy only when there is space for it', async t => {
  for (const damaged of [true, false]) {
    const f = fixture(t), { controlService } = f.seams, file = path.join(f.data, OLD[0]); let stopped = false;
    f.seams.freeBytes = () => stopped ? 1e6 : 1e12;
    f.seams.controlService = async (receipt, action) => {
      if (action === 'stop' && !stopped) { stopped = true; if (damaged) { fs.truncateSync(file, fs.statSync(file).size - 1); f.digests[OLD[0]] = sha(file); } }
      // The refused update starts the old service again, so the seam must not count that as the new one.
      if (!(damaged && action === 'restart')) return controlService(receipt, action);
    };
    if (!damaged) { assert.equal((await f.update()).outcome, 'updated', 'nothing changed, so nothing more is asked for'); continue; }
    await assert.rejects(f.update(), /Free some space/);
    isBack(f, 'refused for space');
    for (const name of OLD) assert.equal(sha(path.join(f.data, name)), f.digests[name]);
  }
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

// A stop (kill) at one disk step, without a process for each: the n-th change on disk is still made, then nothing changes any more, whatever the
// code does with the error. A folder is deleted file by file, so a stop inside a deletion is a step of its own. Without fsync, for speed.
function stopAt(t, n, run) {
  const real = Object.fromEntries(['renameSync', 'copyFileSync', 'mkdirSync', 'rmdirSync', 'unlinkSync', 'linkSync', 'symlinkSync', 'writeFileSync', 'openSync', 'rmSync', 'chmodSync'].map(name => [name, fs[name]]));
  let steps = 0, stopped = false; const mocks = [t.mock.method(fs, 'fsyncSync', () => {})];
  const gone = () => { stopped = true; throw new Error('stopped here'); };
  const step = (name, args) => { if (stopped) gone(); const done = real[name](...args); if (++steps === n) gone(); return done; };
  for (const name of Object.keys(real)) mocks.push(t.mock.method(fs, name, (...args) => {
    if (name === 'openSync' && (args[1] === undefined || args[1] === 'r' || typeof args[1] === 'number' && !(args[1] & (fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_RDWR)))) return real.openSync(...args);
    if (name === 'chmodSync') { if (stopped) gone(); return real.chmodSync(...args); }
    if (name !== 'rmSync') return step(name, args);
    if (stopped) gone();
    const remove = file => {
      const info = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!info) { if (args[1]?.force) return; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }
      if (!info.isDirectory()) return step('unlinkSync', [file]);
      for (const entry of fs.readdirSync(file)) remove(path.join(file, entry));
      step('rmdirSync', [file]);
    };
    remove(args[0]);
  }));
  let value, error;
  const end = () => { for (const mock of mocks) mock.mock.restore(); return { steps, stopped, value, error }; };
  try { value = run(gone); } catch (caught) { error = caught; return end(); }
  if (typeof value?.then !== 'function') return end();
  return value.then(done => { value = done; return end(); }, caught => { value = undefined; error = caught; return end(); });
}

const CUTS = {
  'an update that went back by itself': { automatic: true },
  'an update that went back by itself, with the checkpoints in the settings folder': { automatic: true, witness: '.config/checkpoints', stride: 4 },
  'go-back by hand': {},
  'go-back by hand, with the checkpoints in the data folder': { witness: '.local/share/checkpoints', stride: 4 },
};
for (const [way, { automatic = false, witness, stride = 1 }] of Object.entries(CUTS)) test(`a stop at any step, and a second one during the recovery, loses no backup and ends in a working state: ${way}`, async t => {
  const saved = process.env.DALAN_WITNESS_DIR; let f;
  t.after(() => { if (saved === undefined) delete process.env.DALAN_WITNESS_DIR; else process.env.DALAN_WITNESS_DIR = saved; });
  if (witness) { // the folder must be known before the first backup is made
    const parent = path.join(process.env.HOME, '.tmp'), make = fs.mkdtempSync;
    const once = t.mock.method(fs, 'mkdtempSync', (...args) => { const dir = make(...args); if (String(args[0]).startsWith(path.join(parent, 'dalan-in-place-'))) process.env.DALAN_WITNESS_DIR = path.join(fs.realpathSync(dir), 'home', witness); return dir; });
    f = fixture(t, { format: !automatic }); once.mock.restore();
  } else f = fixture(t, { format: !automatic });
  const names = [...OLD], add = name => { names.push(name); f.digests[name] = sha(path.join(f.data, name)); return name; };
  let failed;
  if (automatic) {
    // The process ends while the new release starts: it has saved the state before its change of the data, and more was backed up.
    const { controlService } = f.seams;
    const cut = await stopAt(t, Infinity, gone => {
      f.seams.controlService = async (receipt, action) => {
        if (action !== 'restart') return controlService(receipt, action);
        const live = new Store(f.db, { allowDefaultHomeMigration: true });
        try { failed = path.basename(backupBeforeMigration(live.db, f.db, SCHEMA, { now: Date.UTC(2026, 0, 8), key: snapshotKey(readOwnerKey(f.db)), witnessRoot: witnessRootFor(f.home), configRoot: f.config, managedUpdate: true, updateBackupId: f.journal().backup_migration.update_id })); } finally { live.db.close(); }
        add(f.backup({ now: Date.UTC(2026, 0, 9) }));
        write(path.join(f.config, 'my-notes.json'), 'edited by the owner');
        gone();
      };
      return f.update();
    });
    assert.equal(cut.stopped, true); assert.equal(f.journal().phase, 'switched'); assert.ok(failed);
  } else {
    assert.equal((await f.update()).outcome, 'updated');
    for (const file of backupsUnder(f.data)) if (!names.includes(path.basename(file))) add(path.basename(file));
    add(f.backup({ now: Date.UTC(2026, 0, 9) }));
  }
  write(path.join(f.data, 'note.txt'), 'after');
  const newest = path.join(witnessRootFor(f.home), 'newest'); write(newest, 'written after the update');
  const start = path.join(f.parent, 'start'); fs.cpSync(f.home, start, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
  const again = () => { fs.rmSync(f.home, { recursive: true, force: true }); fs.cpSync(start, f.home, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true }); };
  const seams = { ...f.seams, probeService: backAt, controlService: async () => {} };
  const goBack = () => automatic ? recoverService({ home: f.home, automatic: true }) : goBackService({ home: f.home, yes: true }, seams);
  // What follows a stop: the service manager starts the service. An undo gets one attempt by itself until it has begun to replace files, so a stop
  // while it still reads the saved copy leaves the next start held; then the owner finishes with `dalan service recover`. What had not begun, begins.
  const nextStart = () => recoverService({ home: f.home, automatic: true });
  let helped = 0;
  const finish = async label => {
    let outcome = nextStart().outcome;
    if (outcome === 'held') { assert.ok(automatic && !f.journal().restore_started, `${label}: a start finishes it without help`); helped++; outcome = recoverService({ home: f.home }).outcome; }
    if (outcome === 'nothing_pending' && fs.readFileSync(path.join(f.data, 'note.txt'), 'utf8') === 'after') outcome = (await goBack()).outcome;
    assert.ok(['recovered', 'nothing_pending', 'went_back'].includes(outcome), `${label}: ${outcome}`);
    isBack(f, label); keptAll(f, label, names);
    if (failed) assert.equal(fs.existsSync(path.join(f.data, failed)), false, `${label}: the failed release's own copy goes with its data`);
    assert.equal(fs.readFileSync(newest, 'utf8'), 'written after the update', label);
    if (automatic) assert.ok(fs.readdirSync(f.home).filter(name => name.startsWith('update-backup.kept-')).flatMap(name => ['changed-config', 'changed-config.replaced'].map(dir => path.join(f.home, name, dir, 'dot-bridge/my-notes.json'))).some(file => fs.existsSync(file)), `${label}: the owner's edited settings are kept`);
  };
  const quiet = [t.mock.method(console, 'error', () => {}), t.mock.method(fs, 'fsyncSync', () => {})];
  again(); const whole = await stopAt(t, Infinity, goBack); assert.equal(whole.error, undefined); await finish('without a stop');
  const cut = async first => { again(); const { stopped } = await stopAt(t, first, goBack); assert.equal(stopped, true); };
  // Every step once; after some of them the recovery is stopped too, at a step that moves along. UPDATE_STOP_PAIRS=i/n instead runs share i of n of
  // all pairs of a first and a second step, for a change of the order: about an hour of work in all.
  const share = process.env.UPDATE_STOP_PAIRS?.split('/').map(Number); let seen = 0;
  for (let first = 1; first <= whole.steps; first += share ? 1 : stride) {
    if (!share) { await cut(first); await finish(`stopped at step ${first} of ${whole.steps}`); }
    for (let second = 1; second <= whole.steps + 20; second++) {
      if (share ? (first * 1000 + second * 7) % share[1] !== share[0] : first % 5 || second !== 1 + first * 7 % whole.steps) continue;
      await cut(first);
      const { stopped } = await stopAt(t, second, nextStart);
      if (!stopped) { again(); break; }
      seen++; await finish(`stopped at step ${first}, then at step ${second} of the recovery`);
    }
  }
  for (const mock of quiet) mock.mock.restore();
  t.diagnostic(`${whole.steps} steps, ${seen} second stops, ${helped} finished with the command`);
});

test('the long part of the saved copy is made while the service runs, and what changed until the stop is in it', async t => {
  const f = fixture(t, { healthy: false }), pending = path.join(f.home, 'update-backup/snapshot.pending'), seen = [];
  for (let i = 0; i < 20; i++) write(path.join(f.data, `receipts/${i}`), `receipt ${i}`);
  const realNow = Date.now; t.mock.method(Date, 'now', () => realNow() + 3000); // a file changed in the last two seconds is always copied again
  const control = f.seams.controlService;
  f.seams.controlService = async (receipt, action) => {
    if (action === 'stop' && !seen.length) {
      const early = path.join(pending, DATA, 'receipts/7');
      seen.push(fs.readFileSync(early, 'utf8'), fs.statSync(early).ino, fs.existsSync(path.join(pending, DATA, 'bridge.db')));
      write(path.join(f.data, 'receipts/7'), 'written last'); write(path.join(f.data, 'receipts/new'), 'new'); fs.rmSync(path.join(f.data, 'receipts/8'));
    }
    if (action === 'restart' && seen.length === 3) { // the new release writes, then fails its health check
      const saved = path.join(f.home, 'update-backup/snapshot', DATA); seen.push(fs.readFileSync(path.join(saved, 'receipts/7'), 'utf8'), fs.existsSync(path.join(saved, 'receipts/8')));
      write(path.join(f.data, 'receipts/9'), 'by the new release');
    }
    return control(receipt, action);
  };
  await assert.rejects(f.update(), /health/);
  assert.deepEqual([seen[0], seen[2], seen[3], seen[4]], ['receipt 7', true, 'written last', false]);
  assert.deepEqual(['7', 'new', '9'].map(name => fs.readFileSync(path.join(f.data, 'receipts', name), 'utf8')), ['written last', 'new', 'receipt 9'], 'going back restores the last state of the old release');
  assert.equal(fs.existsSync(path.join(f.data, 'receipts/8')), false); keptAll(f, 'went back');
});

test('an update that could not go back in time ends before the service is stopped, and leaves no copy behind', async t => {
  const f = fixture(t), calls = []; let clock = Date.now();
  for (let i = 0; i < 12; i++) write(path.join(f.data, `receipts/${i}`), `receipt ${i}`);
  f.seams.now = () => clock; const real = fs.copyFileSync;
  f.seams.controlService = async (_receipt, action) => { calls.push(action); };
  t.mock.method(fs, 'copyFileSync', (...args) => { if (String(args[1]).includes('snapshot.pending')) clock += 60_000; return real(...args); });
  await assert.rejects(f.update(), error => error.updateOutcome === 'update_deadline_reached' && /the service kept running/.test(error.message));
  assert.deepEqual(calls, []); assert.equal(f.journal(), null);
  assert.equal(fs.existsSync(path.join(f.home, 'update-backup/snapshot.pending')), false);
});

test('what a killed update had copied is gone before the next one looks for room', async t => {
  const f = fixture(t), left = path.join(f.home, 'update-backup/snapshot.pending/data/file'); let there = null;
  write(left, 'left by a killed update');
  f.seams.freeBytes = () => { there ??= fs.existsSync(left); return 1e12; };
  await f.update(); assert.equal(there, false);
});

test('after going back to a release without plugin updates, the message names no command that it lacks', async () => {
  const { goBackPluginNotice } = await import('../src/status-summary.mjs');
  const notice = goBackPluginNotice({ newer_marketplace: '0.9.144' }, '0.9.143');
  assert.match(notice, /did not go back, and Dalan 0\.9\.143 cannot change it\. After the next update, run dalan service plugins on\./);
  assert.equal(goBackPluginNotice({}, '0.9.143'), null);
});

for (const mode of ['compatible','needs approval','missing builder','turned off again']) {
  test('go-back after first enabling plugins on the new release: '+mode, async t=>{
    const { configureRequesterPlugins, requesterPluginStatus } = await import('../src/requester-plugins.mjs');
    const { formatStatusScreen, formatStatusSummary } = await import('../src/status-summary.mjs');
    const f = fixture(t,{format:true}), home=f.home;
    if(!['missing builder','turned off again'].includes(mode)) {
      fs.cpSync(path.join(root,'integrations/harnesses'),path.join(f.oldRepo,'integrations/harnesses'),{recursive:true});
      fs.copyFileSync(path.join(root,'src/requester-wait-budget.mjs'),path.join(f.oldRepo,'src/requester-wait-budget.mjs'));
      const tools=mode==='compatible'?['dalan_wait']:['dalan_wait','fixture_extra_tool'];
      write(path.join(f.oldRepo,'src/mcp-stdio.mjs'),'export const advertisedToolNames=()=>'+JSON.stringify(tools));
    }
    const done=await f.update();
    assert.equal(done.outcome,'updated');
    await configureRequesterPlugins({home,candidate:root,version:'1.0.1',action:'on',account:home});
    if(mode==='turned off again') await configureRequesterPlugins({home,candidate:root,version:'1.0.1',action:'off',account:home});
    const current=path.join(home,'requester-integrations/local/current'), before=fs.readlinkSync(current);
    assert.equal((await goBackService({home},f.seams)).outcome,'go_back_requires_yes');
    assert.equal(fs.readlinkSync(current),before);
    f.seams.probeService=backAt;
    const result=await goBackService({home,yes:true},f.seams);
    assert.equal(result.outcome,'went_back');
    isBack(f,mode);
    const plugins=requesterPluginStatus(home,'1.0.0',{account:home});
    if(mode==='compatible') {
      assert.match(fs.readlinkSync(current),/^1\.0\.0-/);
      assert.doesNotMatch(result.message,/plugins (on|accept)/);
    } else {
      assert.equal(fs.readlinkSync(current),before);
      const command=mode==='needs approval'?'dalan service plugins accept '+plugins.review.token:'dalan service plugins on';
      for(const text of [result.message,...[formatStatusScreen,formatStatusSummary].map(format=>format({requester_plugins:plugins},{home}))])
        assert.ok(text.includes(command),text);
    }
  });
}
