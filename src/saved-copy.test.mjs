// The saved copy of an update: most of it is made while the service runs, and in the end it holds exactly the stopped service's files.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { copyAhead, copyBack, finishCopy } from './saved-copy.mjs';
import { replaceTree, snapshotMarker } from './service-update.mjs';
import { flushDisk } from './disk-flush.mjs';
import { syncRollbackTree } from './restore-start-fence.mjs';

function world(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'saved-copy-')), home = path.join(base, 'home'), target = path.join(base, 'copy');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(target);
  const put = (rel, text, mode = 0o600) => { const file = path.join(home, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); fs.chmodSync(file, mode); return file; };
  // The change time cannot be set back, so a test waits it out: a file counts as settled two seconds after its last change.
  const settle = () => { const until = Date.now() + 2100; while (Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); };
  const exact = (entries, label) => {
    assert.deepEqual(entries, snapshotMarker(target, { '.config': true, '.local': true }).entries, `${label}: what is recorded is what the copy holds`);
    assert.deepEqual(entries, snapshotMarker(home, { '.config': true, '.local': true }).entries, `${label}: and what the stopped service has`);
  };
  return { base, home, target, put, settle, exact };
}
const ROOTS = ['.config', '.local'];

test('after the stop only new and changed files are written, and the copy equals the stopped service', t => {
  const w = world(t), { home, target, put } = w;
  put('.config/limits.json', '{}'); put('.config/run.sh', 'x', 0o700);
  for (let i = 0; i < 50; i++) put(`.local/receipts/${i}`, `receipt ${i}`);
  put('.local/grows', 'a'); put('.local/same-size', 'aaaa'); put('.local/goes', 'x'); put('.local/mode', 'x'); put('.local/becomes-dir', 'x'); put('.local/dir-becomes-file/x', 'x');
  put('.local/gone-dir/deep/x', 'x'); put('.local/moved', 'one'); fs.symlinkSync('grows', path.join(home, '.local/link')); fs.symlinkSync('grows', path.join(home, '.local/link-same'));
  w.settle();
  const ahead = copyAhead(home, target, ROOTS);
  assert.ok(ahead.files.has('.local/receipts/7'));
  // The service goes on working, then stops.
  put('.local/grows', 'ab'); put('.local/new/file', 'new');
  const file = path.join(home, '.local/same-size'), stat = fs.statSync(file); fs.writeFileSync(file, 'bbbb'); fs.utimesSync(file, stat.atime, stat.mtime); // same size, and its time set back
  fs.rmSync(path.join(home, '.local/goes')); fs.chmodSync(path.join(home, '.local/mode'), 0o640);
  fs.rmSync(path.join(home, '.local/becomes-dir')); put('.local/becomes-dir/x', 'x');
  fs.rmSync(path.join(home, '.local/dir-becomes-file'), { recursive: true }); put('.local/dir-becomes-file', 'x');
  fs.rmSync(path.join(home, '.local/gone-dir'), { recursive: true });
  const moved = put('.local/next', 'two'); fs.renameSync(moved, path.join(home, '.local/moved')); // the way settings are written
  fs.rmSync(path.join(home, '.local/link')); fs.symlinkSync('moved', path.join(home, '.local/link'));
  const kept = fs.statSync(path.join(target, '.local/receipts/7')).ino;
  w.exact(finishCopy(home, target, ROOTS, { ahead }), 'after changes');
  assert.equal(fs.statSync(path.join(target, '.local/receipts/7')).ino, kept, 'an unchanged file is not written again');
  assert.equal(fs.readFileSync(path.join(target, '.local/same-size'), 'utf8'), 'bbbb');
});

test('a file changed just before it was read is read again, and so is a damaged or missing early copy', t => {
  const w = world(t), { home, target, put } = w;
  put('.config/a', 'a'); put('.local/b', 'b'); put('.local/c', 'c');
  assert.equal(copyAhead(home, target, ROOTS).files.size, 0, 'nothing here is two seconds old');
  fs.rmSync(target, { recursive: true }); fs.mkdirSync(target); w.settle();
  const ahead = copyAhead(home, target, ROOTS); assert.equal(ahead.files.size, 3);
  fs.rmSync(path.join(target, '.local/b')); fs.writeFileSync(path.join(target, '.local/c'), 'longer');
  const replacement = path.join(target, 'replacement');
  fs.writeFileSync(replacement, 'z', { mode: 0o600 });
  fs.renameSync(replacement, path.join(target, '.config/a')); // same length and permissions
  w.exact(finishCopy(home, target, ROOTS, { ahead }), 'damaged');
});

test('the open database and finished backups are left out as asked, and without an early copy the whole copy is made', t => {
  const w = world(t), { home, target, put } = w;
  put('.config/a', 'a'); put('.local/bridge.db', 'before'); put('.local/old.bak', 'backup'); w.settle();
  const leaveOut = file => file.endsWith('.bak'), ahead = copyAhead(home, target, ROOTS, { leaveOut, skip: file => file.endsWith('bridge.db') });
  assert.deepEqual([...ahead.files.keys()], ['.config/a']);
  const names = finishCopy(home, target, ROOTS, { leaveOut, ahead }).map(entry => entry.path);
  assert.deepEqual(names, ['.config', '.config/a', '.local', '.local/bridge.db']);
  fs.rmSync(target, { recursive: true }); fs.mkdirSync(target);
  w.exact(finishCopy(home, target, ROOTS), 'no early copy');
});

test('files that vanish while the service runs do not stop the early copy', t => {
  const w = world(t), { home, target, put } = w;
  put('.config/a', 'a'); for (let i = 0; i < 20; i++) put(`.local/${String(i).padStart(2, '0')}`, 'x');
  const real = fs.copyFileSync; t.mock.method(fs, 'copyFileSync', (from, to) => { if (from.endsWith('/03')) for (let i = 3; i < 10; i++) fs.rmSync(path.join(home, `.local/0${i}`), { force: true }); return real(from, to); });
  const ahead = copyAhead(home, target, ROOTS); t.mock.restoreAll();
  w.exact(finishCopy(home, target, ROOTS, { ahead }), 'vanished');
  assert.equal(fs.existsSync(path.join(target, '.local/05')), false);
});

test('each file and folder is flushed to disk, and the marker hashes are the copy\'s own', t => {
  const w = world(t), { home, target, put } = w; put('.config/a', 'a'); put('.local/d/b', 'b');
  const opened = new Map(), flushed = new Set(), open = fs.openSync, sync = fs.fsyncSync;
  t.mock.method(fs, 'openSync', (file, ...rest) => { const fd = open(file, ...rest); opened.set(fd, file); return fd; });
  t.mock.method(fs, 'fsyncSync', fd => { flushed.add(path.relative(target, opened.get(fd))); return sync(fd); });
  const entries = finishCopy(home, target, ROOTS); t.mock.restoreAll();
  assert.deepEqual([...flushed].sort(), ['.config', '.config/a', '.local', '.local/d', '.local/d/b']);
  assert.equal(entries.find(entry => entry.path === '.config/a').sha256, createHash('sha256').update('a').digest('hex'));
});

test('many files are flushed with one flush of the disk, and one by one where that is not possible', t => {
  const w = world(t), { home, target, put } = w; for (let i = 0; i < 510; i++) put(`.local/${i}`, 'x');
  const synced = () => { let n = 0; const real = fs.fsyncSync; t.mock.method(fs, 'fsyncSync', fd => { n++; return real(fd); }); return () => { t.mock.restoreAll(); return n; }; };
  const asked = []; let count = synced();
  finishCopy(home, target, ['.local'], { whole: dir => { asked.push([dir, fs.readdirSync(path.join(target, '.local')).length]); return true; } });
  assert.equal(count(), 0); assert.deepEqual(asked, [[target, 510]], 'asked once, after the last file was written');
  count = synced(); syncRollbackTree(target, fs, { whole: () => false }); assert.equal(count(), 512, 'each file and folder');
  count = synced(); syncRollbackTree(target, fs, { whole: () => true }); assert.equal(count(), 0);
  assert.throws(() => syncRollbackTree(target, fs, { whole: () => { fs.writeFileSync(path.join(target, '.local/3'), 'changed'); return true; } }), /restore_recovery_required/);
  fs.rmSync(target, { recursive: true }); fs.mkdirSync(target); count = synced();
  finishCopy(home, target, ['.local'], { whole: () => false }); assert.equal(count(), 511);
});

test('a flush of the disk counts only when the command says that it worked', () => {
  const run = status => (command, args) => { assert.deepEqual([command, ...args], ['sync', '-f', '/x']); if (status === 'throws') throw new Error('no'); return { status }; };
  assert.deepEqual([0, 1, null, 'throws'].map(status => flushDisk('/x', { platform: 'linux', run: run(status) })), [true, false, false, false]);
  assert.equal(flushDisk('/x', { platform: 'darwin', run: () => { throw new Error('not asked'); } }), false);
});

test('the way-back measurement uses practice data and reports each file stage', async t => {
  const { runMeasurement } = await import('../scripts/way-back-measure.mjs');
  const report = runMeasurement({ files: 12, dbMiB: 1, settleMs: 0 });
  assert.equal(report.files, 12);
  assert.ok(report.databaseBytes > 1024 * 1024);
  const rows = new Map(report.rows.map(row => [row.step, row]));
  assert.ok(rows.get('copyAhead').copies >= 12);
  assert.ok(rows.get('finishCopy').copies > 0);
  assert.ok(rows.get('verify saved and stopped inventories').filesRead >= 24);
  assert.ok(rows.get('replaceTree .local').copies >= 12);
  assert.equal(rows.get('replaceTree .local').service, 'stopped on rollback');
  assert.ok(rows.get('syncRollbackTree .local (measurement only)').fsync > 0);
});

test('if a practice tree runs out of room while staged, the old tree and the saved copy are left intact', async t => {
  const { replaceTree } = await import('./service-update.mjs');
  const w = world(t), { home, target, put } = w;
  put('.config/a', 'settings');
  put('.local/a', 'saved data', 0o640);
  fs.symlinkSync('a', path.join(home, '.local/link'));
  finishCopy(home, target, ROOTS);
  const roots = { '.config': true, '.local': true };
  const saved = snapshotMarker(target, roots);
  put('.local/a', 'candidate data');
  put('.local/only-in-candidate', 'new file');
  const live = snapshotMarker(home, roots);
  assert.throws(() => replaceTree(path.join(target, '.local'), path.join(home, '.local'), {
    copy(_src, stage) {
      fs.mkdirSync(stage); fs.writeFileSync(path.join(stage, 'part'), 'incomplete');
      throw Object.assign(new Error('practice disk full'), { code: 'ENOSPC' });
    },
  }), { code: 'ENOSPC' });
  assert.deepEqual(snapshotMarker(home, roots), live);
  assert.deepEqual(snapshotMarker(target, roots), saved);
  assert.ok(!fs.readdirSync(home).some(name => name.startsWith('.local.restore-')));
  replaceTree(path.join(target, '.local'), path.join(home, '.local'));
  assert.deepEqual(snapshotMarker(home, roots), saved);
});

// Going back. Each case is something that the newer release may do to the data folder before it fails.
test('going back keeps each file that nobody changed and copies the rest; the result is exactly what was saved', t => {
  const w = world(t), { home, target, put } = w, at = name => path.join(home, '.local/share', name), ino = name => fs.statSync(at(name)).ino;
  for (const name of ['kept', 'deep/er/kept', 'rewritten', 'same-size', 'other-mode', 'removed', 'replaced', 'becomes-folder', 'gone/with-folder', 'db-shm']) put('.local/share/' + name, 'saved ' + name);
  put('.config/settings', '{}'); fs.symlinkSync('kept', at('link')); w.settle();
  const seen = new Map(), ahead = copyAhead(home, target, ROOTS), entries = finishCopy(home, target, ROOTS, { ahead, seen });
  const kept = ino('kept'), deep = ino('deep/er/kept'), shm = ino('db-shm');
  fs.writeFileSync(at('rewritten'), 'longer than what was saved');
  const old = fs.statSync(at('same-size')); fs.writeFileSync(at('same-size'), 'SAVED same-size'); fs.utimesSync(at('same-size'), old.atime, old.mtime); // hides in size and time
  fs.chmodSync(at('other-mode'), 0o644); fs.rmSync(at('removed')); fs.writeFileSync(at('added'), 'new');
  fs.writeFileSync(at('replaced.new'), 'saved replaced'); fs.renameSync(at('replaced.new'), at('replaced'));
  fs.rmSync(at('becomes-folder')); fs.mkdirSync(at('becomes-folder')); fs.rmSync(at('gone'), { recursive: true }); fs.writeFileSync(at('gone'), 'a file now');
  let count; replaceTree(path.join(target, '.local'), path.join(home, '.local'), { copy: (_from, staging) => { count = copyBack(target, home, '.local', staging, seen); } });
  w.exact(entries, 'after going back');
  assert.deepEqual(count, { kept: 2, copied: 8 });
  assert.equal(ino('kept'), kept); assert.equal(ino('deep/er/kept'), deep); assert.notEqual(ino('db-shm'), shm);
  assert.equal(fs.statSync(at('kept')).nlink, 1, 'the old folder is gone, and with it the second name');
  fs.writeFileSync(at('kept'), 'later'); assert.equal(fs.readFileSync(path.join(target, '.local/share/kept'), 'utf8'), 'saved kept', 'the saved copy is a file of its own');
});

test('a way back that stops half-way leaves the live folder and the saved copy whole, and the next one copies what it no longer knows', t => {
  const w = world(t), { home, target, put } = w;
  for (let n = 0; n < 6; n++) put(`.local/share/part-${n}`, `saved ${n}`);
  put('.config/settings', '{}'); w.settle();
  const seen = new Map(), entries = finishCopy(home, target, ROOTS, { seen }), link = fs.linkSync; let links = 0;
  const back = () => { let count; replaceTree(path.join(target, '.local'), path.join(home, '.local'), { copy: (_from, staging) => { count = copyBack(target, home, '.local', staging, seen); } }); return count; };
  fs.linkSync = (...args) => { if (++links === 4) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); return link(...args); };
  try { assert.throws(back, /disk full/); } finally { fs.linkSync = link; }
  w.exact(entries, 'after the failed way back');
  assert.deepEqual(back(), { kept: 3, copied: 3 }); // the three with a second name in between look changed: they are copied
  w.exact(entries, 'after the second way back');
});
