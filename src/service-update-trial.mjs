// The updater runs this file once under one timeout. Only this helper reads the
// source. Remove its argument and close the database before loading the candidate.
import fs from 'node:fs';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readOwnerKey } from './upgrade-snapshot.mjs';
import { historyState } from './restore-witness.mjs';
import { acquirePrivateLock } from './service-update-lock.mjs';
import { migrationEffect } from './service-update-rehearsal.mjs';

const [live, storeEntry, updater, deadline] = process.argv.splice(2);
const dir = process.env.HOME, copy = path.join(dir, 'bridge.db');
// Hold the directory before checking parentage. If cleanup won the race, the
// updater is already gone and we must never start reading the live database.
const release = acquirePrivateLock(path.join(dir, 'trial.lock'), 'The trial folder is being removed.', { removable: true });
process.once('exit', release);

// The main thread can be inside VACUUM for the entire remaining budget.
// Only signal this process, never the updater or a PID read from disk.
const watch = new Worker(`
  const { parentPort, workerData: { parent, end } } = require('node:worker_threads');
  function check() {
    const left = end - process.hrtime.bigint();
    if (process.ppid !== parent || left <= 0n) process.kill(process.pid, 'SIGKILL');
    else setTimeout(check, Math.min(100, Math.ceil(Number(left) / 1e6)));
  }
  check();
  parentPort.postMessage('ready');
`, { eval: true, execArgv: [], workerData: { parent: Number(updater), end: BigInt(deadline) } });
await once(watch, 'message');
watch.unref();

const step = name => fs.writeSync(2, 'trial-step ' + name + '\n');
step('copy');
const source = new DatabaseSync(live, { readOnly: true });
let schema_from;
try {
  source.exec('PRAGMA busy_timeout=30000');
  schema_from = source.prepare('PRAGMA user_version').get().user_version;
  source.prepare('VACUUM INTO ?').run(copy);
} finally { source.close(); }
fs.chmodSync(copy, 0o600);
const db = new DatabaseSync(copy, { readOnly: true });
try {
  if (db.prepare('PRAGMA user_version').get().user_version !== schema_from) throw new Error('the Store schema changed during rehearsal');
} finally { db.close(); }
if (schema_from >= 52 || fs.existsSync(live + '.secrets/storage.key')) {
  const key = readOwnerKey(live);
  try {
    fs.mkdirSync(copy + '.secrets', { mode: 0o700 });
    fs.writeFileSync(copy + '.secrets/storage.key', key, { mode: 0o600, flag: 'wx' });
  } finally { key.fill(0); }
}
const configDir = path.join(dir, 'config'), witnessDir = path.join(dir, 'witness');
for (const sub of [configDir, witnessDir]) fs.mkdirSync(sub, { mode: 0o700 });

step('before');
let before, migrated;
try { before = historyState(copy); } catch { /* strict rollback comparison */ }
step('open');
const started = performance.now();
const { Store } = await import(pathToFileURL(storeEntry).href);
const store = new Store(copy, { upgradeSnapshot: { configDir, witnessDir } });
const integrity = store.db.prepare('PRAGMA integrity_check').get().integrity_check;
const schema_to = store.db.prepare('PRAGMA user_version').get().user_version;
store.db.close();
const migration_ms = Math.round(performance.now() - started);

step('after');
try { if (before) migrated = migrationEffect(before, historyState(copy, { shape: before.fact_shape })); }
catch { /* strict rollback comparison */ }
process.stdout.write(JSON.stringify({ schema_from, schema_to, integrity, migration_ms, migrated }), () => process.exit(0));
