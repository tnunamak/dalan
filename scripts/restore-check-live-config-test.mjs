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

const check = fileURLToPath(new URL('../src/restore-check.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-check-live-'));
const run = args => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', check, ...args], { encoding: 'utf8' });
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
    const before = ['', '-wal', '-shm'].map(s => hash(path.join(config, `as.sqlite${s}`)));
    const r = run(['--live-config', data, config]);
    assert.equal(r.status, 0, `legit wal: ${r.stderr}`);
    assert.deepEqual(['', '-wal', '-shm'].map(s => hash(path.join(config, `as.sqlite${s}`))), before, 'live files untouched');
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
  // Stale/foreign -wal (different store, different schema) beside a main store is refused.
  {
    const { dir, data, config } = fixture();
    const a = walStore(path.join(config, 'as.sqlite'), 't'); a.close(); // checkpointed main, no wal
    const b = new DatabaseSync(path.join(dir, 'other.sqlite'));
    b.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE other_table(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO other_table(v) VALUES('x')");
    fs.copyFileSync(path.join(dir, 'other.sqlite-wal'), path.join(config, 'as.sqlite-wal'));
    b.close();
    const r = run(['--live-config', data, config]);
    assert.notEqual(r.status, 0, 'stale foreign wal must be refused');
    assert.match(r.stderr, /as\.sqlite-wal/);
  }
  // Orphan -wal and orphan -shm with no main store are refused.
  for (const suffix of ['-wal', '-shm']) {
    const { dir, data, config } = fixture();
    const src = walStore(path.join(dir, 'src.sqlite'), 't');
    fs.copyFileSync(path.join(dir, `src.sqlite${suffix}`), path.join(config, `as.sqlite${suffix}`));
    src.close();
    const r = run(['--live-config', data, config]);
    assert.notEqual(r.status, 0, `orphan ${suffix} must be refused`);
    assert.match(r.stderr, /orphan/);
  }
  // -journal stays refused under the flag; data-root sidecar stays strict.
  {
    const { data, config } = fixture();
    const a = walStore(path.join(config, 'as.sqlite'), 't'); a.close();
    fs.writeFileSync(path.join(config, 'as.sqlite-journal'), 'x');
    assert.notEqual(run(['--live-config', data, config]).status, 0, 'journal refused');
    fs.rmSync(path.join(config, 'as.sqlite-journal'));
    fs.writeFileSync(path.join(data, 'bridge.db-wal'), 'x');
    assert.notEqual(run(['--live-config', data, config]).status, 0, 'data-root wal refused');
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
