import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { defaultPath } from './paths.mjs';
import { historyState } from './restore-witness.mjs';
import { readOwnerKey } from './upgrade-snapshot.mjs';

const BASE_TIMEOUT_MS = 120_000, GIB = 1024 ** 3;
const MAX_SCALED_TIMEOUT_MS = 1_800_000;
export const MAX_REHEARSAL_TIMEOUT_SECONDS = 3600;
export function rehearsalTimeoutMs(copyBytes, minimumSeconds) {
  if (minimumSeconds !== undefined && (!Number.isSafeInteger(minimumSeconds) || minimumSeconds < 1 || minimumSeconds > MAX_REHEARSAL_TIMEOUT_SECONDS))
    throw new Error("rehearsal timeout must be a whole number of seconds from 1 to " + MAX_REHEARSAL_TIMEOUT_SECONDS);
  const scaled = Math.min(MAX_SCALED_TIMEOUT_MS, BASE_TIMEOUT_MS + Math.ceil(BASE_TIMEOUT_MS * copyBytes / GIB));
  return Math.max(scaled, (minimumSeconds ?? 0) * 1000);
}

// Runs inside the candidate's own node process: open the copy with the candidate's Store (which migrates it), then check it.
const CHILD = `
import { pathToFileURL } from 'node:url';
const [storeEntry, copy, config, witness] = process.argv.slice(2);
const { Store } = await import(pathToFileURL(storeEntry).href);
const store = new Store(copy, { upgradeSnapshot: { configDir: config, witnessDir: witness } });
const check = store.db.prepare('PRAGMA integrity_check').get().integrity_check;
const schema = store.db.prepare('PRAGMA user_version').get().user_version;
store.db.close();
process.stdout.write(JSON.stringify({ schema_to: schema, integrity: check }));
process.exit(0);
`;

const userVersion = file => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare('PRAGMA user_version').get().user_version; } finally { db.close(); } };

// A schema number alone misses changes to the layout. Count pages in use, including
// committed WAL pages, so a checkpoint or a large free list does not look like growth.
export function trialDatabase(file) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return { identity: null, bytes: 0 };
  if (!stat.isFile()) throw new Error('The service database must be a regular file.');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('BEGIN');
    const pragma = name => db.prepare('PRAGMA ' + name).get()[name];
    const layout = db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all();
    const bytes = (pragma('page_count') - pragma('freelist_count')) * pragma('page_size');
    const hash = createHash('sha256').update(JSON.stringify([String(stat.dev), String(stat.ino), pragma('user_version'), layout]));
    if (fs.lstatSync(file + '.secrets/storage.key', { throwIfNoEntry: false })) {
      const key = readOwnerKey(file);
      try { hash.update(key); } finally { key.fill(0); }
    }
    return { identity: hash.digest('hex'), bytes };
  } finally { db.close(); }
}

// The candidate must never read or write the owner's real home: its home is the rehearsal folder, so os.homedir() and XDG paths
// resolve inside it. The copy sits outside the default database location, so the default-home migration guard does not apply.
const privateHome = dir => ({ HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_DATA_HOME: path.join(dir, 'data'), XDG_STATE_HOME: path.join(dir, 'state'), XDG_CACHE_HOME: path.join(dir, 'cache') });

// Node's execFile error.message embeds argv. Keep it out of the owner-facing error.
// Only summarize stderr and safe failure metadata, never that error.message.
function childFailure(stderr, error) {
  const lines = String(stderr).split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^at\s/.test(line));
  const first = lines.find(line => /^(?:\w*Error|Exception)(?:\s*[:[]|$)/.test(line)) ?? lines[0];
  if (first) return first.slice(0, 600);
  if (error.signal) return "the rehearsal process stopped with " + error.signal;
  if (typeof error.code === "number") return "the rehearsal process exited with code " + error.code + " without reporting an error";
  return "the rehearsal process could not run" + (/^[A-Z0-9_]+$/.test(error.code ?? "") ? " (" + error.code + ")" : "");
}

function runChild(node, args, timeout, dir, copyBytes, cappedByDeadline) {
  return new Promise((resolve, reject) => {
    execFile(node, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 1 << 20, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', NODE_ENV: 'production', ...privateHome(dir) } },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        if (error.killed && error.signal === 'SIGKILL' && !error.code) {
          const seconds = timeout / 1000;
          const size = (copyBytes / GIB).toFixed(2) + ' GiB (' + copyBytes + ' bytes)';
          const longer = Math.min(MAX_REHEARSAL_TIMEOUT_SECONDS, Math.max(Math.ceil(seconds) + 1, Math.ceil(seconds * 1.5)));
          const hint = seconds < longer
            ? 'Retry with dalan service update --retry --rehearsal-timeout-seconds ' + longer + ' for a longer rehearsal limit.'
            : 'The rehearsal already reached the maximum manual limit; try again when the host has less work.';
          return reject(new Error('The migration rehearsal reached its ' + seconds + ' second time limit on a ' + size + ' database copy and was stopped. '
            + (cappedByDeadline ? 'The overall update deadline limited this run; retry earlier on a quieter host. ' : '') + hint));
        }
        return reject(new Error('the candidate could not open a copy of your database: ' + childFailure(stderr, error)));
      });
  });
}

// Compare both databases over the columns that existed before the migration.
export function migrationEffect(before, after) {
  const mark = ({ schema, history_digest, fact_digest }) => ({ schema, history_digest, fact_digest });
  return { before: mark(before), after: mark(after) };
}

// Offline migration rehearsal. Copies the live database with VACUUM INTO into a private folder under the home's update-backup/,
// has the candidate package migrate and check that copy, then deletes it. The live database and its folder are only read.
// Returns null when there is no database to rehearse on; otherwise { schema_from, schema_to, ok: true, migration_ms, migrated }, or throws.
// `migrated` is the migrationEffect of the candidate's open on the copy, so a rollback can compare the live database with the saved copy taken
// after the old service stopped without counting the migration's own rewrites as new owner facts (M-506). It is best effort: without it the
// rollback requires unchanged history and facts. The copy itself is never the reference: it is taken before the drain and the stop, so the old service
// may still commit rows after it.
export async function rehearseMigration({ home, candidate, node = process.execPath, timeout, minimumSeconds, remainingMs = () => Infinity }) {
  rehearsalTimeoutMs(0, minimumSeconds); // Validate the option even when no database exists.
  const dataDir = defaultPath(home, '.local/share/dot-bridge');
  const live = path.join(dataDir, 'bridge.db');
  if (!fs.existsSync(live)) return null;
  if (!fs.existsSync(path.join(candidate, 'src/store.mjs'))) throw new Error('the candidate package has no database migration entry (src/store.mjs), so its migration cannot be rehearsed');
  const sourceVersion=userVersion(live);
  const liveKey=sourceVersion>=52||fs.existsSync(`${live}.secrets/storage.key`)?readOwnerKey(live):null;
  const backup = path.join(home, 'update-backup');
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  const dir = path.join(backup, `rehearsal-${randomBytes(6).toString('hex')}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    const copy = path.join(dir, 'bridge.db');
    const source = new DatabaseSync(live, { readOnly: true });
    try { source.exec('PRAGMA busy_timeout=30000'); source.prepare('VACUUM INTO ?').run(copy); } finally { source.close(); }
    fs.chmodSync(copy, 0o600);
    // The Store reads the storage key from <db>.secrets; the copy gets its own private copy of that key.
    const copySecrets=`${copy}.secrets`;
    if(liveKey){
      fs.mkdirSync(copySecrets,{mode:0o700});
      fs.writeFileSync(path.join(copySecrets,'storage.key'),liveKey,{mode:0o600,flag:'wx'});
    }
    for (const sub of ['config', 'witness']) fs.mkdirSync(path.join(dir, sub), { mode: 0o700 });
    const schema_from = userVersion(copy);
    if(schema_from!==sourceVersion)throw new Error('the Store schema changed during rehearsal; no update was selected');
    let premigration;
    try { premigration = historyState(copy); } catch { /* version-1 fallback */ }
    // The time the candidate took to open and migrate the copy: the switch gives the live start at least this long (MIGRATION_HEALTH_FACTOR).
    const copyBytes = fs.statSync(copy).size;
    const requestedTimeout = timeout ?? rehearsalTimeoutMs(copyBytes, minimumSeconds);
    const budget = Math.floor(remainingMs());
    if (!(budget > 0)) throw new Error('The update deadline expired while preparing the database copy, before the migration rehearsal started. Retry with dalan service update --retry.');
    const childTimeout = Math.min(requestedTimeout, budget);
    const childScript = path.join(dir, 'rehearse.mjs');
    fs.writeFileSync(childScript, CHILD, { mode: 0o600, flag: 'wx' });
    const started = performance.now();
    const out = JSON.parse(await runChild(node, [childScript, path.join(candidate, 'src/store.mjs'), copy, path.join(dir, 'config'), path.join(dir, 'witness')], childTimeout, dir, copyBytes, childTimeout < requestedTimeout));
    const migration_ms = Math.max(0, Math.round(performance.now() - started));
    if (out.integrity !== 'ok') throw new Error(`the migrated copy failed its integrity check (${String(out.integrity).slice(0, 200)})`);
    if (!Number.isInteger(out.schema_to)) throw new Error('the candidate did not report a schema version');
    let migrated;
    try { if (premigration) migrated = migrationEffect(premigration, historyState(copy, { shape: premigration.fact_shape })); } catch { /* version-1 fallback */ }
    return { schema_from, schema_to: out.schema_to, ok: true, migration_ms, ...(migrated ? { migrated } : {}) };
  } finally { liveKey?.fill(0);fs.rmSync(dir, { recursive: true, force: true }); }
}

// The plain words after a finished update. The time is that of the new version opening the copy, without the time to make the copy.
export function rehearsalLines(rehearsal) {
  return Number.isFinite(rehearsal?.migration_ms)
    ? [`Before the switch, the new version opened a copy of your data without a fault. That took ${(rehearsal.migration_ms / 1000).toFixed(1)} seconds.`] : [];
}

// A crash during a rehearsal leaves its copy of the database and storage key behind. The caller holds the update lock,
// so no rehearsal is running: every rehearsal-* folder under update-backup/ is stale. The saved copy (snapshot) is left alone.
export function removeStaleRehearsals(home) {
  const backup = path.join(home, 'update-backup');
  let names;
  try { names = fs.readdirSync(backup); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!/^rehearsal-[0-9a-f]+$/.test(name)) continue;
    try { fs.rmSync(path.join(backup, name), { recursive: true, force: true }); removed++; } catch { /* retried at the next update */ }
  }
  return removed;
}

// What the old bridge already holds as unresolved, which stays fenced across the cutover: notifications whose delivery is uncertain.
// Read-only and best effort; an unreadable database gives null and never blocks an update.
export function carriedUncertain(home) {
  const live = path.join(defaultPath(home, '.local/share/dot-bridge'), 'bridge.db');
  if (!fs.existsSync(live)) return null;
  let db;
  try {
    db = new DatabaseSync(live, { readOnly: true });
    db.exec('PRAGMA busy_timeout=5000');
    const count = state => db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE state = ?').get(state).n;
    return { uncertain_deliveries: count('uncertain'), uncertain_deliveries_terminal: count('uncertain_terminal') };
  } catch { return null; } finally { try { db?.close(); } catch { /* nothing to close */ } }
}
