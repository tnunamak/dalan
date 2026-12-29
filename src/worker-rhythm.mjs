// How long each worker is usually quiet, learned from its own pauses, so that a stop is noticed for a worker that asks every
// minute, one that Dalan wakes and one that comes once an hour, without a list of names or a setting.
// A sign is a call for work or work itself. Reading the tool list or a chat thread is none: another program with the same login does that.
const MIN = 60_000, DAY = 24 * 60, KEEP_MIN = 14 * DAY;
export const PAUSE_MIN = 5;                    // calls at most this many minutes apart are one visit
const USUAL = 0.98, MIN_PAUSES = 12, MIN_RECORD_MIN = 12 * 60;
const LEAST_MIN = 75, MOST_MIN = DAY, GRACE_MIN = 10;
const SIGNS = ['list_pending', 'claim', 'get', 'list_files', 'read_file', 'artifact_chunk', 'checkpoint', 'progress', 'apply_patch', 'run_check',
  'workspace_result', 'ask_question', 'consume_answer', 'ack_message', 'finish', 'release'];
const SIGN = `count>0 AND tool IN ('${SIGNS.join("','")}')`;
const minuteOf = ms => Math.floor(ms / MIN);

export function ensureWorkerPausesTable(db) {
  db.exec('CREATE TABLE IF NOT EXISTS worker_pauses(worker TEXT NOT NULL, started_minute INTEGER NOT NULL, minutes INTEGER NOT NULL CHECK(minutes>0), PRIMARY KEY(worker,started_minute)) WITHOUT ROWID; CREATE TABLE IF NOT EXISTS worker_watch(id INTEGER PRIMARY KEY CHECK(id=1), since_ms INTEGER NOT NULL, seen_ms INTEGER NOT NULL);');
  // The times Dalan was away, [{from,to}], as long as a claim from before them is active. A column here and not a table of its own:
  // releases that already leave this table out of a backup's comparison then leave this out too.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('worker_watch') WHERE name='absences'").get()) db.exec('ALTER TABLE worker_watch ADD COLUMN absences TEXT');
}

// The minute of the newest sign, or null. The calls are kept for two days, so null also means "longer ago than that".
export function lastSignMinute(db, worker) {
  const newest = db.prepare(`SELECT minute FROM worker_calls WHERE worker=? AND subject=? AND ${SIGN} ORDER BY minute DESC LIMIT 1`);
  const minutes = db.prepare('SELECT subject FROM worker_activity WHERE worker=?').all(worker).map(({ subject }) => newest.get(worker, subject)?.minute).filter(Number.isInteger);
  return minutes.length ? Math.max(...minutes) : null;
}

// Before a call is recorded: the pause that it ends. A pause in which Dalan was away says nothing about the worker, also when the call
// comes before Dalan's first look after a start.
export function recordPause(db, worker, tool, nowMs) {
  if (!SIGNS.includes(tool)) return;
  const last = lastSignMinute(db, worker), now = minuteOf(nowMs);
  if (last === null || now - last <= PAUSE_MIN) return;
  const seen = watch(db);
  if (!seen || nowMs - seen.seen_ms > AWAY_MS || last * MIN + MIN <= seen.since_ms) return;
  db.prepare('INSERT OR IGNORE INTO worker_pauses(worker,started_minute,minutes) VALUES(?,?,?)').run(worker, last, now - last);
}

export function pruneWorkerPauses(db, nowMs) {
  db.prepare('DELETE FROM worker_pauses WHERE started_minute<?').run(minuteOf(nowMs) - KEEP_MIN);
}

// The worker's usual pause in minutes, or null with too few pauses or too short a record. The longest pause never counts as usual:
// it happened once, and it may have been a stop.
export function usualPauseMin(db, worker, nowMs) {
  const now = minuteOf(nowMs);
  const rows = db.prepare('SELECT started_minute,minutes FROM worker_pauses WHERE worker=? AND started_minute>=? ORDER BY minutes').all(worker, now - KEEP_MIN);
  if (rows.length < MIN_PAUSES || now - Math.min(...rows.map(r => r.started_minute)) < MIN_RECORD_MIN) return null;
  return rows[Math.min(Math.ceil(USUAL * rows.length), rows.length - 1) - 1].minutes;
}

// {usual, limit} in minutes, or null for a worker without a rhythm, or with pauses so long that silence says nothing within a day.
export function workerRhythm(db, worker, nowMs) {
  const usual = usualPauseMin(db, worker, nowMs);
  if (usual === null) return null;
  const limit = Math.max(LEAST_MIN, 2 * usual + GRACE_MIN);
  return limit <= MOST_MIN ? { usual, limit } : null;
}

// Since when Dalan has watched without a break of more than five minutes (restart, sleep of the computer), in milliseconds.
// It has its own table and not a row in bridge_state: a backup and the way back to an older version compare that table row by row,
// and this row changes every minute.
const AWAY_MS = 5 * MIN, SAVE_MS = 3 * MIN;
// Exactly when Dalan stops taking calls: with it the next start knows how long it was away (Store.creditAbsence).
export function markSeen(db, nowMs) { db.prepare('INSERT INTO worker_watch(id,since_ms,seen_ms) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET seen_ms=max(seen_ms,excluded.seen_ms)').run(nowMs, nowMs); }
// Back again: the time away is dealt with and kept, and a long one still breaks the watch, as in watchTick.
export function markBack(db, nowMs, absences) { db.prepare('UPDATE worker_watch SET since_ms=CASE WHEN ?-seen_ms>? THEN ? ELSE since_ms END,seen_ms=?,absences=? WHERE id=1').run(nowMs, AWAY_MS, nowMs, nowMs, JSON.stringify(absences)); }
export const savedAbsences = db => JSON.parse(db.prepare('SELECT absences FROM worker_watch WHERE id=1').get()?.absences ?? '[]');
export const lastSeenMs = db => watch(db)?.seen_ms ?? null;
const watch = db => db.prepare('SELECT since_ms,seen_ms FROM worker_watch WHERE id=1').get();
// The same for a reader: when Dalan was away for longer than that until just now, it has only begun to watch. Null without a record.
export function watchedSinceMs(db, nowMs) {
  const row = watch(db);
  return !row ? null : nowMs - row.seen_ms > AWAY_MS || nowMs < row.seen_ms ? nowMs : row.since_ms;
}
export function watchTick(db, nowMs) {
  const row = watch(db), since = !row || nowMs - row.seen_ms > AWAY_MS || nowMs < row.seen_ms ? nowMs : row.since_ms;
  // Saved every third minute: that stays inside AWAY_MS, and a restart can only make the watch look shorter, never longer.
  if (row && since === row.since_ms && nowMs - row.seen_ms < SAVE_MS) return since;
  db.prepare('INSERT INTO worker_watch(id,since_ms,seen_ms) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET since_ms=excluded.since_ms,seen_ms=excluded.seen_ms').run(since, nowMs);
  return since;
}
