// Measure the file work of an update and a way back, in a home made for this run.
// No service, install, real database or existing home is opened.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { copyAhead, copyBack, finishCopy } from '../src/saved-copy.mjs';
import { snapshotMarker, replaceTree } from '../src/service-update.mjs';
import { syncNamedDirectory, syncRollbackTree } from '../src/restore-start-fence.mjs';
import { flushDisk } from '../src/disk-flush.mjs';
import { writeAtomic } from '../src/as-files.mjs';

const ROOTS = ['.config', '.local'], roots = { '.config': true, '.local': true };
const DATA = '.local/share/practice', MIB = 1024 * 1024;
const put = (file, bytes, mode = 0o600) => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, bytes); fs.chmodSync(file, mode);
};
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Count what the real functions ask of fs; don't add any disk reads to count them.
function measure(rows, step, service, run) {
  const row = { step, service, ms: 0, copies: 0, writes: 0, filesRead: 0, readCalls: 0, readBytes: 0,
    checks: 0, fsync: 0, diskFlushAsked: 0, diskFlushWorked: 0, diskFlushMs: 0 };
  const original = {}, read = new Set();
  const watch = (name, fn) => {
    original[name] = fs[name]; fs[name] = (...args) => fn(original[name], args);
  };
  for (const [name, counter] of [['copyFileSync', 'copies'], ['writeFileSync', 'writes'],
    ['statSync', 'checks'], ['lstatSync', 'checks'], ['fstatSync', 'checks'], ['fsyncSync', 'fsync']]) {
    watch(name, (f, args) => { row[counter]++; return f(...args); });
  }
  watch('readSync', (f, args) => {
    const n = f(...args); row.readCalls++; row.readBytes += n;
    if (n && !read.has(args[0])) { row.filesRead++; read.add(args[0]); }
    return n;
  });
  watch('closeSync', (f, args) => { read.delete(args[0]); return f(...args); });
  const whole = dir => {
    row.diskFlushAsked++;
    const start = performance.now(), ok = flushDisk(dir);
    row.diskFlushMs += Math.round(performance.now() - start);
    row.diskFlushWorked += Number(ok);
    return ok;
  };
  const from = performance.now();
  try { return run(whole); }
  finally {
    row.ms = Math.round(performance.now() - from);
    for (const [name, f] of Object.entries(original)) fs[name] = f;
    rows.push(row);
  }
}

function practiceHome(home, files, dbMiB) {
  const sizes = Array.from({ length: 6 }, (_, i) => Buffer.alloc((i + 1) * 1024, i + 1));
  put(path.join(home, '.config/practice.txt'), 'settings', 0o640);
  for (let i = 0; i < files; i++) put(path.join(home, DATA, 'parts-' + i % 4, String(i)), sizes[i % 6], i % 11 ? 0o600 : 0o640);
  const db = path.join(home, DATA, 'practice.db');
  fs.mkdirSync(path.dirname(db), { recursive: true });
  const sql = new DatabaseSync(db);
  try {
    sql.exec('CREATE TABLE practice (body BLOB); BEGIN');
    const add = sql.prepare('INSERT INTO practice VALUES (zeroblob(?))');
    for (let i = 0; i < dbMiB; i++) add.run(MIB);
    sql.exec('COMMIT');
  } finally { sql.close(); }
  put(path.join(home, DATA, 'changed'), 'before copy');
  put(path.join(home, DATA, 'removed'), 'before copy');
  fs.chmodSync(path.join(home, DATA), 0o750);
  fs.symlinkSync('changed', path.join(home, DATA, 'link'));
  fs.symlinkSync('no-such-file', path.join(home, DATA, 'dangling'));
  return fs.statSync(db).size;
}

export function runMeasurement({ files = 1000, dbMiB = 8, settleMs = 2100, copyAll = false } = {}) {
  assert.ok(Number.isSafeInteger(files) && files > 0 && files <= 180000, 'files must be 1 to 180000');
  assert.ok(Number.isSafeInteger(dbMiB) && dbMiB >= 0 && dbMiB <= 2400, 'database MiB must be 0 to 2400');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-way-back-'));
  const home = path.join(base, 'home'), data = path.join(home, DATA), ready = path.join(base, 'saved');
  let saved = path.join(base, 'saved.pending');
  const rows = [];
  try {
    const disk = fs.statfsSync(base, { bigint: true });
    // Three complete trees may coexist before the old tree is removed.
    const needed = BigInt(3 * (files * 8192 + (dbMiB + 16) * MIB));
    assert.ok(disk.bavail * disk.bsize > needed, 'not enough free space for this practice run');
    fs.mkdirSync(saved);
    const databaseBytes = measure(rows, 'make practice home', 'not part of update', () => practiceHome(home, files, dbMiB));
    sleep(settleMs);
    const ahead = measure(rows, 'copyAhead', 'running', whole => copyAhead(home, saved, ROOTS, { whole }));
    put(path.join(data, 'changed'), 'changed while running');
    fs.rmSync(path.join(data, 'removed'));
    put(path.join(data, 'added'), 'added while running');
    const seen = new Map(), inventory = measure(rows, 'finishCopy', 'stopped', whole => finishCopy(home, saved, ROOTS, { ahead, whole, seen }));
    measure(rows, 'write and promote saved marker', 'stopped', () => {
      writeAtomic(path.join(saved, '.snapshot-complete.json'), JSON.stringify({ complete: true, version: 1, roots, entries: inventory }));
      syncNamedDirectory(saved, fs);
      fs.renameSync(saved, ready); saved = ready;
      syncNamedDirectory(base, fs);
    });
    measure(rows, 'verify saved and stopped inventories', 'stopped', () => {
      assert.deepEqual(snapshotMarker(saved, roots).entries, inventory);
      assert.deepEqual(snapshotMarker(home, roots).entries, inventory);
    });
    // The candidate changed files during its trial, then the service stopped again.
    put(path.join(data, 'changed'), 'candidate replaced this');
    fs.rmSync(path.join(data, 'added'));
    put(path.join(data, 'candidate-only'), 'candidate added this');
    measure(rows, 'verify saved inventory before way back', 'stopped on rollback', () => {
      assert.deepEqual(snapshotMarker(saved, roots).entries, inventory);
    });
    for (const root of ROOTS) measure(rows, 'replaceTree ' + root, 'stopped on rollback', () => {
      replaceTree(path.join(saved, root), path.join(home, root), root === '.local' && !copyAll ? { copy: (_from, staging) => copyBack(saved, home, root, staging, seen) } : {});
    });
    measure(rows, 'verify restored inventory (measurement only)', 'not part of update', () => {
      assert.deepEqual(snapshotMarker(home, roots).entries, inventory);
    });
    // This is a separate measurement, not an extra flush of the production way back.
    measure(rows, 'syncRollbackTree .local (measurement only)', 'not part of update', whole => {
      syncRollbackTree(path.join(home, '.local'), fs, { whole });
    });
    return { files, databaseBytes, earlyFiles: ahead.files.size, inventoryEntries: inventory.length, rows };
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const copyAll = process.argv.includes('--copy-all'), [files = '1000', dbMiB = '8', ...extra] = process.argv.slice(2).filter(arg => arg !== '--copy-all');
  assert.equal(extra.length, 0, 'usage: node scripts/way-back-measure.mjs [files] [database-MiB] [--copy-all]');
  const report = runMeasurement({ files: Number(files), dbMiB: Number(dbMiB), copyAll });
  console.log(JSON.stringify(report, null, 2));
  console.log('replaceTree includes its copy, flush and activation; its internal whole-disk call is not counted in diskFlushAsked.');
  console.log('Only the file operations are timed, not the service switch, transaction journal, migration, or recovery checks.');
}
