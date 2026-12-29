import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { defaultPath } from './paths.mjs';
import { fileURLToPath } from 'node:url';
import { acquirePrivateLock } from './service-update-lock.mjs';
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

const steps = { copy: 'copying the database', before: 'checking data before opening the copy', open: 'opening the copy', after: 'checking data after opening the copy' };
const timedOut = detail => Object.assign(new Error(detail), { updateOutcome: 'update_deadline_reached', detail });

function runChild(run, node, args, timeout, dir, copyBytes, cappedByDeadline) {
  return new Promise((resolve, reject) => {
    const deadline = process.hrtime.bigint() + BigInt(timeout) * 1_000_000n;
    run(node, [...args, String(process.pid), String(deadline)], { cwd: dir, timeout, killSignal: 'SIGKILL', maxBuffer: 1 << 20, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', NODE_ENV: 'production', ...privateHome(dir) } },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const progress = /^trial-step (copy|before|open|after)$/gm;
        const step = [...String(stderr).matchAll(progress)].at(-1)?.[1] ?? 'copy';
        if (error.signal === 'SIGKILL' && !error.code && (error.killed || process.hrtime.bigint() >= deadline)) {
          const seconds = timeout / 1000;
          const longer = Math.min(MAX_REHEARSAL_TIMEOUT_SECONDS, Math.ceil(seconds * 1.5));
          const hint = cappedByDeadline ? 'The overall update deadline limited preparation. Retry when the computer is less busy.' :
            seconds < longer ? 'Retry with dalan service update --retry --rehearsal-timeout-seconds ' + longer + '.' : 'Retry when the computer is less busy.';
          return reject(timedOut(`Update preparation reached its ${seconds} second time limit while ${steps[step]}. The database copy was estimated at ${(copyBytes / GIB).toFixed(2)} GiB (${copyBytes} bytes). The service kept running. ${hint}`));
        }
        stderr = String(stderr).replace(progress, '');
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
export async function rehearseMigration({ home, candidate, node = process.execPath, timeout, minimumSeconds, databaseBytes, remainingMs = () => Infinity, run = execFile }) {
  rehearsalTimeoutMs(0, minimumSeconds); // Validate the option even when no database exists.
  const dataDir = defaultPath(home, '.local/share/dot-bridge');
  const live = path.join(dataDir, 'bridge.db');
  if (!fs.existsSync(live)) return null;
  if (!fs.existsSync(path.join(candidate, 'src/store.mjs'))) throw new Error('the candidate package has no database migration entry (src/store.mjs), so its migration cannot be rehearsed');
  const copyBytes = databaseBytes ?? fs.statSync(live).size;
  const requestedTimeout = timeout ?? rehearsalTimeoutMs(copyBytes, minimumSeconds);
  const backup = path.join(home, 'update-backup');
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  const dir = path.join(backup, `rehearsal-${randomBytes(6).toString('hex')}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    fs.writeFileSync(path.join(dir, 'trial.lock'), '', { flag: 'wx', mode: 0o600 });
    const budget = Math.floor(remainingMs());
    if (!(budget > 0)) throw timedOut('Update preparation ran out of time before the trial. The service kept running. Retry when the computer is less busy.');
    const childTimeout = Math.min(requestedTimeout, budget);
    const args = [fileURLToPath(new URL('./service-update-trial.mjs', import.meta.url)), live, path.join(candidate, 'src/store.mjs')];
    const out = JSON.parse(await runChild(run, node, args, childTimeout, dir, copyBytes, budget <= requestedTimeout));
    if (out.integrity !== 'ok') throw new Error(`the migrated copy failed its integrity check (${String(out.integrity).slice(0, 200)})`);
    if (!Number.isInteger(out.schema_from) || !Number.isInteger(out.schema_to)) throw new Error('the candidate did not report a schema version');
    if (!Number.isSafeInteger(out.migration_ms) || out.migration_ms < 0) throw new Error('the trial did not report its duration');
    const { schema_from, schema_to, migration_ms, migrated } = out;
    return { schema_from, schema_to, ok: true, migration_ms, ...(migrated ? { migrated } : {}) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// The plain words after a finished update. The time is that of the new version opening the copy, without the time to make the copy.
export function rehearsalLines(rehearsal) {
  return Number.isFinite(rehearsal?.migration_ms)
    ? [`Before the switch, the new version opened a copy of your data without a fault. That took ${(rehearsal.migration_ms / 1000).toFixed(1)} seconds.`] : [];
}

// The update lock can be released before an orphan notices its parent is gone.
// The trial holds a separate SQLite lock until exit. Older folders have no lock.
export function removeStaleRehearsals(home) {
  const backup = path.join(home, 'update-backup');
  let names;
  try {
    if (!fs.lstatSync(backup).isDirectory()) return 0;
    names = fs.readdirSync(backup, { withFileTypes: true });
  } catch { return 0; }
  let removed = 0;
  for (const entry of names) {
    const { name } = entry;
    if (!entry.isDirectory() || !/^rehearsal-[0-9a-f]{12}$/.test(name)) continue;
    const dir = path.join(backup, name), file = path.join(dir, 'trial.lock');
    let release;
    try {
      const info = fs.lstatSync(file, { throwIfNoEntry: false });
      if (info) {
        if (info.nlink !== 1) continue;
        release = acquirePrivateLock(file, 'The trial is still running.', { removable: true });
      }
      fs.rmSync(dir, { recursive: true, force: true });
      removed++;
    } catch { /* busy or unreadable, retry at the next managed start or update */ }
    finally { release?.(); }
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
