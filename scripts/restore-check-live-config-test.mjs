#!/usr/bin/env node
// restore-check --live-config sidecar safety: real WAL frames, orphan/stale refusal, flag position, DATA==CONFIG.
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { AsStore } from '../src/as-store.mjs';

const check = fileURLToPath(new URL('../src/restore-check.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-check-live-'));
const run = args => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', check, ...args], { encoding: 'utf8' });
const runIn = (tmp, args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', check, ...args], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp } });
const hash = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
let n = 0;
function fixture() {
  const dir = path.join(root, `case${n++}`), data = path.join(dir, 'data'), config = path.join(dir, 'config');
  fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(config, { recursive: true });
  const bridge = new DatabaseSync(path.join(data, 'bridge.db'));
  bridge.exec("CREATE TABLE assignments(request_id TEXT PRIMARY KEY, status TEXT); INSERT INTO assignments VALUES('--live-config','completed')");
  bridge.close();
  return { dir, data, config };
}
// A store with real uncheckpointed WAL frames, copied while still open (stopped-service shape).
function walStore(file, table) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE ${table}(id INTEGER PRIMARY KEY, v TEXT);`);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); // schema in main, as on a long-running stopped service
  db.exec(`INSERT INTO ${table}(v) VALUES('one'),('two')`);
  return db;
}
try {
  // Legit belonging -wal/-shm passes; live files byte-identical afterwards, no new sidecars.
  {
    const { dir, data, config } = fixture();
    const src = walStore(path.join(dir, 'src.sqlite'), 't');
    for (const suffix of ['', '-wal', '-shm']) fs.copyFileSync(path.join(dir, `src.sqlite${suffix}`), path.join(config, `as.sqlite${suffix}`));
    src.close();
    // The live store is read through SQLite, an ordinary reader: it may use the shared-memory index, but never writes the store or its log.
    const before = ['', '-wal'].map(s => hash(path.join(config, `as.sqlite${s}`)));
    const r = run(['--live-config', data, config]);
    assert.equal(r.status, 0, `legit wal: ${r.stderr}`);
    assert.deepEqual(['', '-wal'].map(s => hash(path.join(config, `as.sqlite${s}`))), before, 'live store and log untouched');
    assert.deepEqual(fs.readdirSync(config).sort(), ['as.sqlite', 'as.sqlite-shm', 'as.sqlite-wal']);
  }
  // The state a cleanly stopped service really leaves: an EMPTY -wal and a 32 KiB -shm beside the store. This must restore.
  {
    const { dir, data, config } = fixture();
    const src = walStore(path.join(dir, 'src.sqlite'), 't');
    src.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(path.join(dir, 'src.sqlite'), path.join(config, 'as.sqlite'));
    fs.writeFileSync(path.join(config, 'as.sqlite-wal'), '');
    fs.writeFileSync(path.join(config, 'as.sqlite-shm'), Buffer.alloc(32768));
    src.close();
    const r = run(['--live-config', data, config]);
    assert.equal(r.status, 0, `clean-stop sidecars: ${r.stderr}`);
  }
  // The raw sidecar validation stays for the audit checkpoint, which the service rewrites only on a worker grant change. The login-token
  // database is read through SQLite instead (above and below). Stale/foreign -wal (different store, different schema) beside a main store is refused.
  {
    const { dir, data, config } = fixture();
    const a = walStore(path.join(config, 'workers-audit-checkpoint.sqlite'), 't'); a.close(); // checkpointed main, no wal
    const b = new DatabaseSync(path.join(dir, 'other.sqlite'));
    b.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE other_table(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO other_table(v) VALUES('x')");
    fs.copyFileSync(path.join(dir, 'other.sqlite-wal'), path.join(config, 'workers-audit-checkpoint.sqlite-wal'));
    b.close();
    const r = run(['--live-config', data, config]);
    assert.notEqual(r.status, 0, 'stale foreign wal must be refused');
    assert.match(r.stderr, /workers-audit-checkpoint\.sqlite-wal/);
  }
  // A legitimate WAL whose transaction writes page 1 (the database grows) in a frame that is NOT the commit frame still restores.
  {
    const { dir, data, config } = fixture();
    const src = new DatabaseSync(path.join(dir, 'src.sqlite'));
    src.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); PRAGMA wal_checkpoint(TRUNCATE)');
    src.exec("BEGIN; WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<300) INSERT INTO t(v) SELECT hex(randomblob(900)) FROM c; COMMIT");
    for (const suffix of ['', '-wal']) fs.copyFileSync(path.join(dir, `src.sqlite${suffix}`), path.join(config, `workers-audit-checkpoint.sqlite${suffix}`));
    src.close();
    assert.ok(fs.statSync(path.join(config, 'workers-audit-checkpoint.sqlite-wal')).size > 100000, 'a multi-page WAL');
    const r = run(['--live-config', data, config]);
    assert.equal(r.status, 0, `legit multi-frame wal: ${r.stderr}`);
  }
  // A same-schema WAL from another store, whose page 1 sits in a non-commit frame, is refused by the page-1 identity check (not only by the schema check).
  {
    const { dir, data, config } = fixture();
    const a = walStore(path.join(config, 'workers-audit-checkpoint.sqlite'), 't'); a.close();
    const b = new DatabaseSync(path.join(dir, 'other.sqlite'));
    b.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); PRAGMA wal_checkpoint(TRUNCATE)');
    b.exec("BEGIN; PRAGMA application_id=1234; WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<300) INSERT INTO t(v) SELECT hex(randomblob(900)) FROM c; COMMIT");
    fs.copyFileSync(path.join(dir, 'other.sqlite-wal'), path.join(config, 'workers-audit-checkpoint.sqlite-wal'));
    b.close();
    const r = run(['--live-config', data, config]);
    assert.notEqual(r.status, 0, 'same-schema foreign wal with page 1 in a non-commit frame must be refused');
    assert.match(r.stderr, /identity/);
  }
  // A WAL with a valid header and no committed frame (a service stopped inside its first write) holds nothing: the store restores.
  {
    const { dir, data, config } = fixture();
    const src = walStore(path.join(dir, 'src.sqlite'), 't');
    fs.copyFileSync(path.join(dir, 'src.sqlite'), path.join(config, 'workers-audit-checkpoint.sqlite'));
    fs.writeFileSync(path.join(config, 'workers-audit-checkpoint.sqlite-wal'), fs.readFileSync(path.join(dir, 'src.sqlite-wal')).subarray(0, 32));
    src.close();
    const r = run(['--live-config', data, config]);
    assert.equal(r.status, 0, `header-only wal: ${r.stderr}`);
  }
  // A refusal leaves no copy of the owner's store in the temp folder; a -wal that is a directory is a clean refusal.
  {
    const { dir, data, config } = fixture();
    const a = walStore(path.join(config, 'workers-audit-checkpoint.sqlite'), 't'); a.close();
    const b = new DatabaseSync(path.join(dir, 'other.sqlite'));
    b.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE other_table(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO other_table(v) VALUES('x')");
    fs.copyFileSync(path.join(dir, 'other.sqlite-wal'), path.join(config, 'workers-audit-checkpoint.sqlite-wal'));
    b.close();
    const tmp = path.join(dir, 'tmp'); fs.mkdirSync(tmp);
    assert.notEqual(runIn(tmp, ['--live-config', data, config]).status, 0);
    assert.deepEqual(fs.readdirSync(tmp), [], 'no scratch copy left behind after a refusal');
    fs.rmSync(path.join(config, 'workers-audit-checkpoint.sqlite-wal')); fs.mkdirSync(path.join(config, 'workers-audit-checkpoint.sqlite-wal'));
    const r = runIn(tmp, ['--live-config', data, config]);
    assert.notEqual(r.status, 0); assert.match(r.stderr, /not a regular file/);
  }
  // Orphan -wal and orphan -shm with no main store are refused.
  for (const suffix of ['-wal', '-shm']) {
    const { dir, data, config } = fixture();
    const src = walStore(path.join(dir, 'src.sqlite'), 't');
    fs.copyFileSync(path.join(dir, `src.sqlite${suffix}`), path.join(config, `workers-audit-checkpoint.sqlite${suffix}`));
    src.close();
    const r = run(['--live-config', data, config]);
    assert.notEqual(r.status, 0, `orphan ${suffix} must be refused`);
    assert.match(r.stderr, /orphan/);
  }
  // -journal stays refused under the flag; data-root sidecar stays strict.
  {
    const { data, config } = fixture();
    const a = walStore(path.join(config, 'workers-audit-checkpoint.sqlite'), 't'); a.close();
    fs.writeFileSync(path.join(config, 'workers-audit-checkpoint.sqlite-journal'), 'x');
    assert.notEqual(run(['--live-config', data, config]).status, 0, 'journal refused');
    fs.rmSync(path.join(config, 'workers-audit-checkpoint.sqlite-journal'));
    fs.writeFileSync(path.join(data, 'bridge.db-wal'), 'x');
    assert.notEqual(run(['--live-config', data, config]).status, 0, 'data-root wal refused');
  }
  // The service keeps the login-token database open and writes to it: the check reads a SQLite snapshot of it, verifies the key and every sealed row,
  // and changes neither the store nor its log.
  {
    const { data, config } = fixture();
    fs.chmodSync(config, 0o700);
    const live = new AsStore(path.join(config, 'as.sqlite'));
    try {
      live.upsert('AccessToken', 'tok-1', { aud: 'x', accountId: 'a' }, 600);
      const main = hash(path.join(config, 'as.sqlite'));
      const r = run(['--live-config', data, config]);
      assert.equal(r.status, 0, `open token store: ${r.stderr}`);
      assert.equal(JSON.parse(r.stdout).as_sqlite, 'ok, key verified');
      assert.equal(hash(path.join(config, 'as.sqlite')), main, 'live token store untouched');
    } finally { live.close(); }
  }
  // Flag position: request id literally --live-config is not eaten; double leading flag rejected.
  {
    const { data, config } = fixture();
    const r = run([data, config, '--live-config']);
    assert.equal(r.status, 0, `request id --live-config: ${r.stderr}`);
    assert.match(r.stdout, /"request_id":"--live-config"/);
    assert.notEqual(run(['--live-config', '--live-config', data, config]).status, 0, 'double flag rejected');
  }
  // DATA_ROOT == CONFIG_ROOT under the flag is refused.
  {
    const { data } = fixture();
    const r = run(['--live-config', data, data]);
    assert.notEqual(r.status, 0, 'DATA==CONFIG refused');
    assert.match(r.stderr, /DATA_ROOT == CONFIG_ROOT/);
  }
  console.log('restore-check-live-config-test: ok');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
