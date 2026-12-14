// Backup and restore of the bridge database file (`dalan backup`, `dalan restore`). No server, no network.
// A copy is made with VACUUM INTO, so it is complete and consistent while the bridge runs. A restore only ever moves the
// current database aside under a kept name; nothing here deletes a database.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { PRE_UPGRADE_SUFFIX, stampOf } from './pre-migration-backup.mjs';

const MANUAL_SUFFIX = /\.backup-(\d{8}T\d{6}Z)(?:-(\d+))?\.bak$/;
const SIDECARS = ['-wal', '-shm', '-journal'];
const isoOfStamp = s => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`;
const fail = (code, message) => Object.assign(new Error(message), { code });

// Read what a database file holds without changing it. A file that is not a SQLite database gives `error`.
export function inspectDatabase(file, { integrity = false } = {}) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const schema = db.prepare('PRAGMA user_version').get().user_version;
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    const info = { schema, has_jobs_table: tables.has('assignments'), size: fs.statSync(file).size };
    if (integrity) info.integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
    return info;
  } catch (error) {
    return { error: error.message, size: fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0 };
  } finally { db?.close(); }
}

// `dalan backup`: a consistent copy of the live database at `out`, mode 0600.
export function backupDatabase(dbFile, { out, now = Date.now() } = {}) {
  if (!fs.existsSync(dbFile)) throw fail('no_database', `there is no bridge database at ${dbFile}; check DALAN_HOME`);
  const dir = path.dirname(dbFile), base = path.basename(dbFile), stamp = stampOf(now);
  let dest = out ? path.resolve(out) : path.join(dir, `${base}.backup-${stamp}.bak`);
  if (!out) for (let n = 1; fs.existsSync(dest); n++) dest = path.join(dir, `${base}.backup-${stamp}-${n}.bak`);
  if (fs.existsSync(dest)) throw fail('backup_exists', `${dest} already exists; choose another --out so an earlier backup is not overwritten`);
  if (!fs.statSync(path.dirname(dest), { throwIfNoEntry: false })?.isDirectory()) throw fail('backup_failed', `the folder ${path.dirname(dest)} does not exist; create it first`);
  const source = new DatabaseSync(dbFile);
  try {
    source.exec('PRAGMA busy_timeout=30000');
    // SQLite accepts an empty target file, so the copy never exists with wider permissions than 0600.
    fs.closeSync(fs.openSync(dest, 'wx', 0o600));
    source.prepare('VACUUM INTO ?').run(dest);
  } catch (error) {
    try { fs.unlinkSync(dest); } catch { /* nothing was created */ }
    throw fail('backup_failed', `could not copy the database to ${dest}: ${error.message}. Check that the folder is writable and has free space.`);
  } finally { source.close(); }
  fs.chmodSync(dest, 0o600);
  const info = inspectDatabase(dest, { integrity: true });
  if (info.error || info.integrity !== 'ok') {
    try { fs.unlinkSync(dest); } catch { /* ignore */ }
    throw fail('backup_failed', `the copy at ${dest} did not pass its own check (${info.error ?? info.integrity}); it was removed. Try again.`);
  }
  return { path: dest, size: info.size, schema: info.schema };
}

// Pre-upgrade copies and manual backups beside the database (and in `extraDirs`), newest first.
export function listCopies(dbFile, supported, { extraDirs = [] } = {}) {
  const base = path.basename(dbFile), entries = [];
  // Beside the database only the names this tool makes count. In a folder the person names (a backup disk), any Dalan database counts,
  // because `dalan backup --out` takes any file name.
  for (const [dir, anyName] of [[path.dirname(dbFile), false], ...extraDirs.map(dir => [dir, true])]) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const pre = !anyName && name.startsWith(`${base}.`) ? PRE_UPGRADE_SUFFIX.exec(name.slice(base.length)) : null;
      const man = pre || anyName || !name.startsWith(`${base}.`) ? null : MANUAL_SUFFIX.exec(name.slice(base.length));
      const match = pre ?? man;
      if (!match && !anyName) continue;
      const file = path.join(dir, name), stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || (anyName && (SIDECARS.some(tail => name.endsWith(tail)) || file === dbFile))) continue;
      const info = inspectDatabase(file);
      const readable = !info.error && info.has_jobs_table && info.schema > 0;
      if (anyName && !readable) continue;
      const at = match ? isoOfStamp(match[pre ? 2 : 1]) : stat.mtime.toISOString().replace(/\.\d+Z$/, 'Z');
      entries.push({ path: file, kind: pre ? 'pre-upgrade' : 'backup', at, seq: Number(match?.[pre ? 3 : 2] ?? 0),
        size: stat.size, schema: info.error ? null : info.schema,
        openable: readable && info.schema <= supported,
        ...(!readable ? { problem: 'not a readable Dalan database' } : info.schema > supported ? { problem: `schema ${info.schema} is newer than this Dalan supports (${supported})` } : {}) });
    }
  }
  return entries.sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq || b.path.localeCompare(a.path)).map(({ seq, ...rest }) => rest);
}

// The fix sentence for a database that is newer than this Dalan, used by the refusal in store.mjs. Never throws.
export function schemaRefusalFix(dbFile, supported) {
  try {
    const copy = dbFile ? listCopies(dbFile, supported).find(entry => entry.openable) : null;
    if (copy) return `Fix: stop the service, then run \`dalan restore ${copy.path}\` to go back to the copy made at ${copy.at} (schema ${copy.schema}); \`dalan restore --list\` shows every copy. Or install the Dalan version that upgraded this database, or a newer one.`;
  } catch { /* fall through to the general fix */ }
  return 'Fix: stop the service, then run `dalan restore --list` to see the copies this Dalan can open, or install the Dalan version that upgraded this database, or a newer one.';
}

function countJobs(file, newerThan) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    if (newerThan !== undefined) return db.prepare('SELECT COUNT(*) AS n FROM assignments WHERE created_at > ?').get(newerThan ?? '').n;
    const row = db.prepare('SELECT COUNT(*) AS jobs, MAX(created_at) AS newest FROM assignments').get();
    return { jobs: row.jobs, newest: row.newest };
  } catch { return null; } finally { db?.close(); }
}

// `dalan restore FILE`: check it and describe the plan; with `apply`, put it in place and keep the database it replaces.
// `isRunning`, `stopHelp` and `startHelp` come from the caller, which knows how this home is served.
export function restoreDatabase(dbFile, source, { supported, apply = false, isRunning = () => false, stopHelp = '', startHelp = '', configRoot = null, now = Date.now() } = {}) {
  const file = path.resolve(source);
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw fail('restore_no_file', `${file} is not a file; run \`dalan restore --list\` to see the copies`);
  if (fs.existsSync(dbFile) && fs.realpathSync(file) === fs.realpathSync(dbFile)) throw fail('restore_is_live', 'that file is the live database; choose a backup copy');
  const found = inspectDatabase(file, { integrity: true });
  if (found.error) throw fail('restore_unreadable', `${file} is not a readable SQLite database (${found.error}); nothing was changed`);
  if (found.integrity !== 'ok') throw fail('restore_corrupt', `${file} failed SQLite integrity_check (${String(found.integrity).split('\n')[0]}); nothing was changed. Try an older copy: dalan restore --list`);
  if (!found.has_jobs_table || found.schema < 1) throw fail('restore_not_bridge', `${file} is a SQLite database but not a Dalan bridge database; nothing was changed`);
  if (found.schema > supported) throw fail('restore_too_new', `${file} is schema ${found.schema}, newer than this Dalan supports (${supported}); nothing was changed. Install the Dalan version that created it, or pick an older copy: dalan restore --list`);
  const backup = { path: file, schema: found.schema, size: found.size, ...countJobs(file) };
  const current = fs.existsSync(dbFile) ? { path: dbFile, ...countJobs(dbFile) } : null;
  const plan = { backup, current, jobs_not_in_backup: current && current.jobs != null ? (backup.newest ? countJobs(dbFile, backup.newest) : current.jobs) : null, applied: false };
  if (!apply) return plan;
  if (isRunning()) throw fail('restore_service_running', `the Dalan service for this home is running, and it must be stopped before its database is replaced. ${stopHelp} Then run this command again.`);
  const dir = path.dirname(dbFile), base = path.basename(dbFile), stamp = stampOf(now);
  let aside = path.join(dir, `${base}.replaced-${stamp}`);
  for (let n = 1; fs.existsSync(aside); n++) aside = path.join(dir, `${base}.replaced-${stamp}-${n}`);
  const temp = path.join(dir, `${base}.restoring-${process.pid}`);
  // Copy first: a failed copy leaves the current database exactly where it was.
  try { fs.copyFileSync(file, temp, fs.constants.COPYFILE_EXCL); fs.chmodSync(temp, 0o600); }
  catch (error) { try { fs.unlinkSync(temp); } catch { /* none */ } throw fail('restore_copy_failed', `could not copy ${file} into ${dir}: ${error.message}; nothing was changed`); }
  const moved = [];
  try {
    for (const tail of ['', ...SIDECARS]) {
      if (fs.existsSync(dbFile + tail)) { fs.renameSync(dbFile + tail, aside + tail); moved.push(tail); }
    }
    fs.renameSync(temp, dbFile);
  } catch (error) {
    for (const tail of moved.reverse()) try { fs.renameSync(aside + tail, dbFile + tail); } catch { /* the message below still names the kept files */ }
    try { fs.unlinkSync(temp); } catch { /* none */ }
    throw fail('restore_failed', `could not put the backup in place: ${error.message}. The current database was put back; nothing was lost.`);
  }
  plan.applied = true;
  plan.moved_aside = moved.length ? aside : null;
  plan.start_help = startHelp;
  if (configRoot) {
    const check = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('./restore-check.mjs', import.meta.url)), dir, configRoot], { encoding: 'utf8' });
    plan.restore_check = { ok: check.status === 0, output: (check.status === 0 ? check.stdout : check.stderr || check.stdout).trim() };
  }
  return plan;
}
