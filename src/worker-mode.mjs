import fs from 'node:fs';
import path from 'node:path';
import { privateLockHeld } from './service-update-lock.mjs';

// How a paired worker is woken, as the bridge records it (v3 W6, Default and worker modes: "Setup merely records the qualified mode").
// The owner's declared mode and the evidenced mode are kept apart. Nothing here grants anything or schedules work.
//   push    a verified subscription is live: its callback challenge was answered, and it has not expired or been revoked.
//   poll    the worker's own list_pending calls repeat: POLL_MIN_PULLS calls, in distinct minutes, each at most POLL_MAX_GAP_MIN
//           after the one before, the latest within POLL_FRESH_MIN. The bridge cannot tell a timer from a person who keeps
//           pulling by hand, so this is evidence of repetition, not proof of a timer.
//           `dalan worker run` needs no such evidence: it holds a lock while it runs, so the bridge sees whether it runs now.
//   manual  the owner declared it. Evidence never upgrades a declared manual worker.
//   unknown no evidence, or the evidence has lapsed (asleep, stopped, expired).
// A live callback challenge or repeated pulls measure only transport; neither proves unattended execution.
export const DECLARED_MODES = Object.freeze(['push', 'poll', 'manual']);
export const POLL_MIN_PULLS = 3, POLL_MAX_GAP_MIN = 10, POLL_FRESH_MIN = 30;

export function ensureWorkerModeTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS worker_modes(
    worker TEXT PRIMARY KEY, declared_mode TEXT CHECK(declared_mode IN ('push','poll','manual')), declared_at TEXT,
    evidenced_mode TEXT NOT NULL CHECK(evidenced_mode IN ('push','poll','manual','unknown')), evidence TEXT NOT NULL, since TEXT NOT NULL);`);
}

export function parseDeclaredMode(value) {
  if (value === undefined || value === null) return null;
  if (!DECLARED_MODES.includes(value)) throw new Error(`mode must be one of ${DECLARED_MODES.join(', ')}`);
  return value;
}

// Whether the runner (`dalan worker run`) that signed in as this connection runs now: 'running', 'stopped', or null when the
// worker's connection is not a runner's. The system frees the lock also when the runner is killed. `folder` is the runner's own.
export function runnerState(folder, clientId) {
  try {
    if (JSON.parse(fs.readFileSync(path.join(folder, 'sign-in.json'), 'utf8')).client_id !== clientId) return null;
    return privateLockHeld(path.join(folder, 'lock.sqlite')) ? 'running' : 'stopped';
  } catch { return null; }
}

function observe(db, worker, now, declared, runner) {
  if (declared === 'manual') return { mode: 'manual', evidence: 'the owner declared this worker manual at pairing' };
  const sub = db.prepare("SELECT id,verified_at FROM subscriptions WHERE worker=? AND state='active' AND expires_at>? AND verified_at IS NOT NULL ORDER BY verified_at DESC,id DESC LIMIT 1")
    .get(worker, new Date(now).toISOString());
  if (sub) return { mode: 'push', evidence: `subscription ${sub.id} answered its callback challenge at ${sub.verified_at}` };
  if (runner === 'running') return { mode: 'poll', evidence: 'its runner (dalan worker run) is running' };
  if (runner === 'stopped') return { mode: 'unknown', evidence: 'its runner (dalan worker run) is not running' };
  const minutes = db.prepare("SELECT DISTINCT minute FROM worker_calls WHERE worker=? AND tool='list_pending' AND count>0 ORDER BY minute DESC LIMIT ?").all(worker, POLL_MIN_PULLS).map(r => r.minute);
  const nowMinute = Math.floor(now / 60000);
  if (minutes.length === POLL_MIN_PULLS) {
    const gaps = minutes.slice(1).map((m, i) => minutes[i] - m);
    if (gaps.every(g => g <= POLL_MAX_GAP_MIN) && nowMinute - minutes[0] <= POLL_FRESH_MIN)
      return { mode: 'poll', evidence: `${POLL_MIN_PULLS} list_pending calls in distinct minutes at most ${POLL_MAX_GAP_MIN} minutes apart, latest at ${new Date(minutes[0] * 60000).toISOString()}` };
    if (gaps.every(g => g <= POLL_MAX_GAP_MIN)) return { mode: 'unknown', evidence: `pulls stopped: the latest list_pending was at ${new Date(minutes[0] * 60000).toISOString()}` };
    return { mode: 'unknown', evidence: `pulls are irregular: ${POLL_MIN_PULLS} recent list_pending calls in distinct minutes, but a gap exceeds ${POLL_MAX_GAP_MIN} minutes, latest at ${new Date(minutes[0] * 60000).toISOString()}` };
  }
  return { mode: 'unknown', evidence: 'no verified subscription and no repeated pulls recorded' };
}

// Recompute from the evidence and write only when the evidenced mode or its evidence changes.
export function refreshWorkerMode(db, worker, now = Date.now(), runner = null) {
  const row = db.prepare('SELECT * FROM worker_modes WHERE worker=?').get(worker);
  const seen = observe(db, worker, now, row?.declared_mode ?? null, runner);
  const at = new Date(now).toISOString();
  if (!row) db.prepare('INSERT INTO worker_modes(worker,declared_mode,declared_at,evidenced_mode,evidence,since) VALUES(?,NULL,NULL,?,?,?)').run(worker, seen.mode, seen.evidence, at);
  else if (row.evidenced_mode !== seen.mode || row.evidence !== seen.evidence)
    db.prepare('UPDATE worker_modes SET evidenced_mode=?,evidence=?,since=? WHERE worker=?').run(seen.mode, seen.evidence, row.evidenced_mode === seen.mode ? row.since : at, worker);
  return { ...workerModeView(db, worker), ...(runner ? { runner } : {}) };
}

// The owner's own statement. Declaring a mode records it; it never starts a worker or grants anything.
export function declareWorkerMode(db, worker, mode, now = Date.now()) {
  const at = new Date(now).toISOString();
  db.prepare(`INSERT INTO worker_modes(worker,declared_mode,declared_at,evidenced_mode,evidence,since) VALUES(?,?,?,'unknown','not yet evidenced',?)
    ON CONFLICT(worker) DO UPDATE SET declared_mode=excluded.declared_mode,declared_at=excluded.declared_at`).run(worker, mode, at, at);
  return refreshWorkerMode(db, worker, now);
}

// One view shape for every caller, so a submit preview cannot drift from the real submit.
function workerModeViewOf(declared_mode, evidenced_mode, evidence, since) {
  return { declared_mode, evidenced_mode, evidence, since,
    unattended: false,
    ...(evidenced_mode === 'manual' || evidenced_mode === 'unknown' ? { unattended_note: evidenced_mode === 'manual' ? 'manual: someone must start this worker; it is not unattended' : 'unknown: nothing shows this worker runs without someone starting it' } : { unattended_note:'transport observed; independently verified trigger and substantive start are not observed' }) };
}

export function workerModeView(db, worker) {
  const row = db.prepare('SELECT * FROM worker_modes WHERE worker=?').get(worker);
  return workerModeViewOf(row?.declared_mode ?? null, row?.evidenced_mode ?? 'unknown',
    row?.evidence ?? 'no verified subscription and no repeated pulls recorded', row?.since ?? null);
}

// The same view refreshWorkerMode would return, computed without writing worker_modes: a submit
// preview must agree with the real submit while recording nothing.
export function readOnlyWorkerMode(db, worker, now = Date.now(), runner = null) {
  const row = db.prepare('SELECT * FROM worker_modes WHERE worker=?').get(worker);
  const seen = observe(db, worker, now, row?.declared_mode ?? null, runner);
  return { ...workerModeViewOf(row?.declared_mode ?? null, seen.mode, seen.evidence,
    row?.evidenced_mode === seen.mode ? row.since : null), ...(runner ? { runner } : {}) };
}
