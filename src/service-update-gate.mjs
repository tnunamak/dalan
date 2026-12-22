import { writeProblem } from './http-problems.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireUpdateLock } from './service-update-lock.mjs';

const JOURNAL = 'update-transaction.json';
const ATTEMPT = 'recovery-attempt';
const PHASES = new Set(['prepared', 'switched', 'committed', 'forward_retaining']);
// What a refused rollback leaves (src/service-update.mjs `keepForward`); the same names src/service.mjs `isServiceHomeEntry` accepts.
const KEPT = /^update-backup\.kept-[0-9TZ]+-[0-9]+$/;
const real = dir => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } };

// An update window is open from the moment the updater records phase 'switched' (service stopped, snapshot complete) until it
// records 'committed' or finishes a rollback and removes the journal. Rollback restores the snapshot, so any mutation the
// candidate acknowledged inside the window would be lost. The server therefore refuses every mutating entry while it is open.
// A journal of unknown shape or phase can also mean interrupted work. Only the updater's two known nonblocking phases
// release the gate; unreadable or invalid evidence keeps mutations on hold.
//
// The updater holds the update lock from before it writes the journal until after it removes it. A 'prepared' or 'switched'
// journal whose lock is free therefore means the updater died part way (the timer limit, an out-of-memory kill). Nothing else
// would reconcile it before the next daily run: a candidate refuses every call, or an old bridge stays sealed after its drain.
// v3 (docs/design/target-architecture-v3.md:790): a crash at any point restarts held and reconciles that exact transaction. So the
// server hands itself to recovery: by default it exits with an error, its service manager (systemd Restart=on-failure, launchd
// KeepAlive) starts it again, and the start runs `dalan service recover` first, under the lock. Only journals eligible for
// recovery trigger this handoff; the managed pre-start stops without retry if recovery cannot reconcile a journal.
export function updateWindowOpen(home = os.homedir(), { onAbandoned = exitForRecovery, now = Date.now } = {}) {
  let text;
  try { text = fs.readFileSync(path.join(home, JOURNAL), 'utf8'); }
  catch (error) { return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? false : true; }
  let journal;
  try { journal = JSON.parse(text); } catch { return true; }
  if (journal === null || typeof journal !== 'object' || Array.isArray(journal) || !Object.hasOwn(journal, 'phase')) return true;
  const held = automaticRecoveryHeld(home, text);
  // A committed go-back still has to select the older release: serve nothing until its recovery has run.
  const open = held || journal.phase !== 'prepared' && journal.phase !== 'committed' || journal.phase === 'committed' && journal.owner_go_back === true;
  if (!held && (journal.phase === 'prepared' || journal.phase === 'switched' || journal.cleanup_confirmed === true) && recoverable(home, journal)) handOnIfAbandoned(home, onAbandoned, now);
  return open;
}

// The checks `dalan service recover` makes before it acts (src/service-update.mjs readJournal), so a hand-on never meets a refusal.
function recoverable(home, journal) {
  try {
    const info = fs.lstatSync(path.join(home, JOURNAL));
    if (!info.isFile() || (info.mode & 0o777) !== 0o600) return false;
  } catch { return false; }
  const own = real(home);
  return typeof journal.home === 'string' && real(journal.home) === own &&
    typeof journal.oldRepo === 'string' && typeof journal.oldVersion === 'string' &&
    !!journal.oldReceipt && typeof journal.oldReceipt === 'object' && journal.oldReceipt.schema_version === 1 && !!journal.oldReceipt.unit &&
    !!journal.oldCatalogs && typeof journal.oldCatalogs === 'object' &&
    typeof journal.snapshot === 'string' && path.join(real(path.dirname(journal.snapshot)), path.basename(journal.snapshot)) === path.join(own, 'update-backup', 'snapshot') &&
    // Undoing a switch needs the complete saved copy; without it recovery refuses, and a restart would only repeat the refusal.
    (journal.phase !== 'switched' || journal.cleanup_confirmed === true || fs.existsSync(path.join(journal.snapshot, '.snapshot-complete.json')) ||
      (typeof journal.keep_forward?.name==='string'&&KEPT.test(journal.keep_forward.name)&&
        fs.existsSync(path.join(own,journal.keep_forward.name,'update-backup','snapshot','.snapshot-complete.json'))));
}

// Probing the lock opens a small SQLite file, so a home is probed at most this often.
const ABANDON_CHECK_MS = 10_000;
const lastCheck = new Map();
function handOnIfAbandoned(home, onAbandoned, now) {
  const at = now(), last = lastCheck.get(home);
  if (last !== undefined && at - last < ABANDON_CHECK_MS) return;
  lastCheck.set(home, at);
  let release;
  try { release = acquireUpdateLock(home); } catch { return; } // a running updater, or a lock that cannot be judged: leave it
  // Holding the lock: no updater can start, and one that finished just now has removed or settled its journal.
  try {
    let journal, text, mtime;
    try { const file = path.join(home, JOURNAL); text = fs.readFileSync(file, 'utf8'); mtime = fs.statSync(file).mtimeMs; journal = JSON.parse(text); } catch { return; }
    const phase=journal?.phase;
    const cleanup=phase==='committed'&&journal.cleanup_confirmed===true;
    if ((phase==='prepared'||phase==='switched'||cleanup) && recoverable(home,journal) && markRecoveryAttempt(home,text,mtime)) onAbandoned(home,phase);
  } finally { release(); }
}
// Recovery is handed over once per journal. `recoverable` only checks what it can see before the work starts, so a later refusal
// would repeat on every start and the service manager would restart the bridge in a loop. After one attempt the bridge stays held
// and refuses calls with the recovery error, as before; `dalan service recover` still runs by hand. The record lives in the update
// backup folder, so a recovery that finishes or is closed (the folder is removed or kept aside) leaves nothing behind, and a journal
// the updater writes again has a new identity. Returns false when this journal was already handed over or the record cannot be made.
function attemptIdentity(text, mtime) {
  return crypto.createHash('sha256').update(`${mtime}\n${text}`).digest('hex');
}
// An active fallback folder holds saved data only when it holds the snapshot; a recovery-attempt marker or a rehearsal scratch folder
// left by a crash has none to lose, and the next update clears them.
export function activeFallbackHoldsData(home) {
  const root=path.join(home,'update-backup'), info=fs.lstatSync(root,{throwIfNoEntry:false});
  if(!info)return false;
  if(!info.isDirectory())return true;
  try { return !!fs.lstatSync(path.join(root,'snapshot'),{throwIfNoEntry:false}); }
  catch { return true; }
}
function attemptFile(home) { return path.join(home, 'update-backup', ATTEMPT); }
function readAttempt(home) {
  const file = attemptFile(home), root = path.dirname(file);
  const rootStat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!rootStat) return '';
  if (!rootStat.isDirectory() || (rootStat.mode & 0o077) !== 0) throw new Error('update backup must be private');
  const fileStat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!fileStat) return '';
  if (!fileStat.isFile() || (fileStat.mode & 0o777) !== 0o600 || fileStat.size > 80) throw new Error('invalid recovery attempt marker');
  return fs.readFileSync(file, 'utf8').trim();
}
export function automaticRecoveryHeld(home, text) {
  try {
    const file = path.join(home, JOURNAL), mtime = fs.statSync(file).mtimeMs;
    return readAttempt(home) === `started:${attemptIdentity(text ?? fs.readFileSync(file, 'utf8'), mtime)}`;
  } catch { return true; }
}
// Called only while holding the update lock. An older gate mark is a handoff, not the pre-start attempt itself.
export function beginAutomaticRecovery(home) {
  try {
    const journal = path.join(home, JOURNAL);
    const info = fs.lstatSync(journal);
    if (!info.isFile() || (info.mode & 0o777) !== 0o600) return false;
    const identity = attemptIdentity(fs.readFileSync(journal, 'utf8'), info.mtimeMs);
    const started = `started:${identity}`;
    if (readAttempt(home) === started) return false;
    const file = attemptFile(home);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${started}\n`, { mode: 0o600 });
    return true;
  } catch { return false; }
}
function markRecoveryAttempt(home, journalText, mtime) {
  const identity = attemptIdentity(journalText, mtime);
  try {
    const existing = readAttempt(home);
    if (existing === identity || existing === `started:${identity}`) return false;
    const file = attemptFile(home);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${identity}\n`, { mode: 0o600 });
    return true;
  } catch { return false; }
}
function exitForRecovery(home, phase) {
  console.error(`dalan: an update stopped part way (phase ${phase}) and no updater is running. Exiting so the service manager starts this bridge again; the start runs \`dalan service recover --home ${home}\` first, which finishes or undoes that update.`);
  process.exit(75);
}

// What the updater's journal says, for status and readiness: its phase and when it was last written; null when there is none.
// Reads the journal's phase only.
export function pendingUpdate(home, now = Date.now()) {
  let info;
  try { info = fs.lstatSync(path.join(home, JOURNAL)); }
  catch (error) { return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? null : { phase: 'unreadable', since: null, age_s: null }; }
  let phase = 'unreadable';
  if (info.isFile()) { try { const value = JSON.parse(fs.readFileSync(path.join(home, JOURNAL), 'utf8'))?.phase; if (PHASES.has(value)) phase = value; } catch { /* reported as unreadable */ } }
  return { phase, since: info.mtime.toISOString(), age_s: Math.max(0, Math.round((now - info.mtimeMs) / 1000)) };
}
// Private journal evidence, not a public status or a substitute for the actual migration.
export const validBackupMigration = value => /^[a-f0-9]{32}$/.test(value?.update_id??'')&&
  Number.isSafeInteger(value.schema_from)&&value.schema_from>0&&
  Number.isSafeInteger(value.schema_to)&&value.schema_to>=value.schema_from;
export function pendingBackupMigration(home) {
  const file=path.join(home,JOURNAL);
  let fd;
  try {
    fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const st=fs.fstatSync(fd);
    if(!st.isFile()||(st.mode&0o777)!==0o600||st.uid!==process.getuid()||st.size>256*1024)return null;
    const tx=JSON.parse(fs.readFileSync(fd,'utf8'));
    return tx.phase==='switched'&&typeof tx.home==='string'&&real(tx.home)===real(home)&&validBackupMigration(tx.backup_migration)
      ?tx.backup_migration:null;
  } catch {return null;}
  finally {if(fd!==undefined)fs.closeSync(fd);}
}

// Folders a refused rollback kept (the journal and the saved copy), oldest first.
export function keptUpdates(home) {
  try { return fs.readdirSync(home).filter(name => KEPT.test(name)).sort().map(name => path.join(home, name)); } catch { return []; }
}
// Whether an updater holds the update lock now: true, false, or null when it cannot be told.
export function updaterRunning(home) {
  let release;
  try { release = acquireUpdateLock(home); } catch (error) { return /already running/.test(error.message) ? true : null; }
  release();
  return false;
}

export const UPDATE_RETRY_SECONDS = 15;
export function refuseDuringUpdate(res) {
  writeProblem(res, 503, { code: 'service_updating', error: 'service_updating', retryable: true }, { 'retry-after': String(UPDATE_RETRY_SECONDS) });
}
