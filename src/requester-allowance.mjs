import fs from 'node:fs';
import os from 'node:os';
import { defaultPath } from './paths.mjs';

// v3 W6.2: requesters that do not hold the owner key share one live text job and three independently
// initiated text jobs per ten minutes between them (not per requester), unless the owner approves more. Approval is a `requester_allowance` entry in
// limits.json: an object with any of max_live, max_per_window, window_minutes, or the string "off" to lift the cap.
export const DEFAULT_REQUESTER_ALLOWANCE = Object.freeze({ maxLive: 1, maxPerWindow: 3, windowMs: 10 * 60_000 });

const whole = (value, low, high) => Number.isSafeInteger(value) && value >= low && value <= high;

// Returns null when the owner lifted the cap, otherwise the effective limits. Mirrors limits.mjs: mode 0600, loud on bad values.
export function loadRequesterAllowance(file = defaultPath(os.homedir(), '.config/dot-bridge/limits.json')) {
  // Open once with O_NOFOLLOW and fstat the descriptor: no symlink following, and the mode checked is the file read.
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
  catch (error) {
    if (error.code === 'ENOENT') return DEFAULT_REQUESTER_ALLOWANCE;
    if (error.code === 'ELOOP') throw new Error('limits policy must not be a symlink');
    throw error;
  }
  let value;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error('limits policy must be mode 0600');
    value = JSON.parse(fs.readFileSync(fd, 'utf8')).requester_allowance;
  } finally { fs.closeSync(fd); }
  if (value === undefined) return DEFAULT_REQUESTER_ALLOWANCE;
  if (value === 'off') return null;
  const known = ['max_live', 'max_per_window', 'window_minutes'];
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !known.includes(key)))
    throw new Error('invalid requester_allowance');
  const maxLive = value.max_live ?? DEFAULT_REQUESTER_ALLOWANCE.maxLive;
  const maxPerWindow = value.max_per_window ?? DEFAULT_REQUESTER_ALLOWANCE.maxPerWindow;
  const windowMinutes = value.window_minutes ?? DEFAULT_REQUESTER_ALLOWANCE.windowMs / 60_000;
  if (!whole(maxLive, 1, 1000) || !whole(maxPerWindow, 1, 10000) || !whole(windowMinutes, 1, 1440))
    throw new Error('invalid requester_allowance');
  return { maxLive, maxPerWindow, windowMs: windowMinutes * 60_000 };
}

export function migrateRequesterAllowance(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS requester_allowance_events(
    request_id TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS requester_allowance_events_at ON requester_allowance_events(at);`);
}

// A text job reads no repository: one answer, no checkout. Anything with a repository input is repository work.
export const isTextJob = assignment =>
  assignment?.execution_scope === 'read-only' && !(assignment.inputs ?? []).some(input => typeof input?.github_repo === 'string');

const refusal = (code, message, fix, retryAfterSeconds) => Object.assign(new Error(`${code}: ${message}`), {
  code, verdict: 'reject', retry_after_seconds: retryAfterSeconds,
  reasons: [{ code, field: 'requester', message, fix }]
});

// Events only matter inside the widest configurable window (1440 minutes) or while their job is live; prune the rest
// so the table stays bounded. Live jobs keep their event however old, so the live count never loses one.
const pruneRequesterEvents = (db, nowMs) => db.prepare(`DELETE FROM requester_allowance_events
  WHERE at<=? AND request_id NOT IN (SELECT request_id FROM assignments WHERE status IN ('queued','claimed'))`)
  .run(nowMs - 1440 * 60_000);

// Call in the same synchronous step as the submit it guards, then record the committed job with recordRequesterJob.
export function assertRequesterAllowance(db, allowance, nowMs) {
  pruneRequesterEvents(db, nowMs);
  if (allowance === null) return;
  const live = db.prepare(`SELECT count(*) n FROM requester_allowance_events e JOIN assignments a ON a.request_id=e.request_id
    WHERE a.status IN ('queued','claimed')`).get().n;
  if (live >= allowance.maxLive) {
    throw refusal('requester_live_text_job', `requesters without the owner key share an allowance of ${allowance.maxLive} live text job${allowance.maxLive === 1 ? '' : 's'} at a time (shared by all requesters without the owner key, not per requester), and ${live} ${live === 1 ? 'is' : 'are'} still running`,
      'wait for the live job to finish (dalan wait ID), or ask the bridge owner to approve more with requester_allowance in limits.json', 60);
  }
  const since = nowMs - allowance.windowMs;
  const recent = db.prepare('SELECT count(*) n, min(at) oldest FROM requester_allowance_events WHERE at>?').get(since);
  if (recent.n >= allowance.maxPerWindow) {
    const retry = Math.max(1, Math.ceil((recent.oldest + allowance.windowMs - nowMs) / 1000));
    throw refusal('requester_rate_limit', `requesters without the owner key share an allowance of ${allowance.maxPerWindow} independently initiated text jobs per ${allowance.windowMs / 60_000} minutes (shared by all requesters without the owner key, not per requester), and ${recent.n} started in that time`,
      `try again in ${retry} s, or ask the bridge owner to approve more with requester_allowance in limits.json`, retry);
  }
}

export function recordRequesterJob(db, requestId, nowMs) {
  db.prepare('INSERT OR IGNORE INTO requester_allowance_events VALUES(?,?)').run(requestId, nowMs);
}

// One plain line for `dalan status`: what a requester without the owner key may do right now. A bad setting shows its error.
export function describeRequesterAllowance(file) {
  try {
    const allowance = loadRequesterAllowance(file);
    if (allowance === null) return 'off (the owner lifted the cap)';
    const jobs = n => `${n} text job${n === 1 ? '' : 's'}`;
    return `${allowance.maxLive} live ${jobs(allowance.maxLive).replace(/^\d+ /, '')}, ${allowance.maxPerWindow} new per ${allowance.windowMs / 60_000} minutes, shared by all requesters without the owner key (the owner key is exempt)`;
  } catch (error) { return `unreadable (${String(error.message).slice(0, 120)})`; }
}
