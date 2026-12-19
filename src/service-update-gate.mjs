import { writeProblem } from './http-problems.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireUpdateLock } from './service-update-lock.mjs';

const JOURNAL = 'update-transaction.json';
const ATTEMPT = 'recovery-attempt';
const PHASES = new Set(['prepared', 'switched', 'committed']);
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
// A healthy updater controls its own candidate start. An orphaned candidate
// exits once and the next start stays held; it must never do journal recovery
// from inside the activating service. Malformed records stay held in place.
export const stoppedRecoveryRemedy=home=>`The pending update needs stopped recovery. Stop the managed service and reload the supervisor configuration while stopped, then run \`dalan service recover --home ${home}\` separately. Only after recovery succeeds, reload the supervisor configuration and start the service. A restart alone cannot recover the update.`;

export function updateWindowOpen(home = os.homedir(), { onAbandoned = exitForRecovery, now = Date.now } = {}) {
  let text;
  try { text = fs.readFileSync(path.join(home, JOURNAL), 'utf8'); }
  catch (error) { return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? false : true; }
  let journal;
  try { journal = JSON.parse(text); } catch { return true; }
  if (journal === null || typeof journal !== 'object' || Array.isArray(journal) || !Object.hasOwn(journal, 'phase')) return true;
  const open = journal.phase !== 'prepared' && journal.phase !== 'committed';
  if ((journal.phase === 'prepared' || journal.phase === 'switched') && recoverable(home, journal)) handOnIfAbandoned(home, onAbandoned, now);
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
    (journal.phase !== 'switched' || fs.existsSync(path.join(journal.snapshot, '.snapshot-complete.json')));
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
    let phase, text, mtime;
    try { const file = path.join(home, JOURNAL); text = fs.readFileSync(file, 'utf8'); mtime = fs.statSync(file).mtimeMs; phase = JSON.parse(text)?.phase; } catch { return; }
    if ((phase === 'prepared' || phase === 'switched') && markRecoveryAttempt(home, text, mtime)) onAbandoned(home, phase);
  } finally { release(); }
}
// Recovery is handed over once per journal. `recoverable` only checks what it can see before the work starts, so a later refusal
// would repeat on every start and the service manager would restart the bridge in a loop. After one attempt the bridge stays held
// and refuses calls with the recovery error, as before; `dalan service recover` still runs by hand. The record lives in the update
// backup folder, so a recovery that finishes or is closed (the folder is removed or kept aside) leaves nothing behind, and a journal
// the updater writes again has a new identity. Returns false when this journal was already handed over or the record cannot be made.
function markRecoveryAttempt(home, journalText, mtime) {
  const identity = crypto.createHash('sha256').update(`${mtime}\n${journalText}`).digest('hex');
  const dir = path.join(home, 'update-backup'), file = path.join(dir, ATTEMPT);
  try {
    if (fs.readFileSync(file, 'utf8').trim() === identity) return false;
  } catch (error) { if (error.code !== 'ENOENT') return false; }
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${identity}\n`, { mode: 0o600 });
    return true;
  } catch { return false; }
}
function exitForRecovery(home, phase) {
  console.error(`dalan: update interrupted in phase ${phase}. ${stoppedRecoveryRemedy(home)}`);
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

export const stoppedRecoveryRequired=home=>Object.assign(new Error(stoppedRecoveryRemedy(home)),{code:'update_stopped_recovery_required'});
// Legacy units may lack a pre-start hook. Server startup enforces the same
// hold before opening the Store; a valid release fence is still checked separately.
export function assertUpdateStartup(home) {
  const pending=pendingUpdate(home);
  if(!pending)return;
  const info=fs.lstatSync(path.join(home,JOURNAL),{throwIfNoEntry:false});
  if(!info)return; // The owning updater completed while the status was read.
  if(info.isFile()&&(info.mode&0o777)===0o600&&pending.phase!=='unreadable'&&
      (pending.phase==='committed'||updaterRunning(home)===true))return;
  throw stoppedRecoveryRequired(home);
}

export const UPDATE_RETRY_SECONDS = 15;
export function refuseDuringUpdate(res) {
  writeProblem(res, 503, { code: 'service_updating', error: 'service_updating', retryable: true }, { 'retry-after': String(UPDATE_RETRY_SECONDS) });
}
