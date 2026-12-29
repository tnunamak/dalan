// Jobs that stay with their worker and wait for it much longer than that worker usually lets a job wait. Dalan never passes such a
// job on, so only the owner can let another worker take it. Read-only: it reads what the bridge already records (the worker's own
// pickups in pickup_deadlines, its own pauses in worker_pauses, and the job's ledger and history) and changes nothing.
import { workerRhythm } from './worker-rhythm.mjs';
import { terminalSafeLine } from './terminal-safe.mjs';

const MIN = 60_000;
// Fewer pickups than this in 14 days say too little: the status then says nothing about the worker rather than guess.
const MIN_PICKUPS = 20;
// "Much longer than usual": twice the usual wait and ten minutes more, as for a worker that stopped (src/worker-rhythm.mjs), and
// never under a quarter of an hour.
const GRACE_MS = 10 * MIN, LEAST_MS = 15 * MIN;

/**
 * What is usual for this worker, from its own record, or null when the record is too short. waits: its pickup waits in ms,
 * shortest first (pickupWaits). The usual wait is the one 95 of 100 of them stayed under, or the worker's usual pause between
 * visits when that is longer: a worker that comes once an hour is not late after 40 minutes, also when its last pickups were quick.
 */
export function namedWaitUsual(db, worker, nowMs, waits) {
  if (!(waits?.length >= MIN_PICKUPS)) return null;
  const pickups = waits[Math.ceil(waits.length * 0.95) - 1];
  let rhythm = null;
  try { rhythm = workerRhythm(db, worker, nowMs); } catch {}
  const pause = rhythm ? rhythm.usual * MIN : 0;
  const usual = Math.max(pickups, pause);
  return { usual_ms: usual, late_after_ms: Math.max(LEAST_MS, 2 * usual + GRACE_MS), pickups: waits.length, basis: pause > pickups ? 'pauses' : 'pickups' };
}

// A ledger that lets Dalan pass the job to another worker: such a job names nobody, or names others too (--also-worker).
function passesOn(body) {
  try { const ledger = JSON.parse(body); return ledger.handOver === true && ledger.terminal !== true; } catch { return false; }
}

/**
 * The entry of /status named_job_waits for one worker, or null when no job waits for it alone. jobs: the queued jobs that this
 * worker's claim would be given now (Store.deadlineEligibleJobs), so a job that waits for an answer, a parked question, a pull request
 * block or a copy of its repository is not counted, nor a job still held back (--after), which is not queued yet. usual: namedWaitUsual.
 */
export function namedJobWait(db, worker, jobs, usual, nowMs) {
  const ledger = db.prepare('SELECT body FROM same_job_attempt_ledgers WHERE job=?');
  // Since when it waits for this worker: its last arrival in the queue (sent, given back, or passed to this worker).
  const queuedAt = db.prepare("SELECT max(at) at FROM lifecycle_events INDEXED BY lifecycle_events_request WHERE request_id=? AND type='queued'");
  const staying = jobs.filter(row => { const held = ledger.get(row.request_id); return !held || !passesOn(held.body); })
    .map(row => ({ id: row.request_id, since: [queuedAt.get(row.request_id)?.at, row.created_at].filter(Boolean).sort().at(-1) }))
    .filter(row => Number.isFinite(Date.parse(row.since)))
    .sort((a, b) => a.since.localeCompare(b.since) || a.id.localeCompare(b.id));
  if (!staying.length) return null;
  const oldest = staying[0], waited = Math.max(0, nowMs - Date.parse(oldest.since));
  return { worker, waiting: staying.length, oldest_request_id: oldest.id, oldest_since: oldest.since, oldest_wait_ms: waited,
    usual_ms: usual?.usual_ms ?? null, late_after_ms: usual?.late_after_ms ?? null, pickups: usual?.pickups ?? null,
    late: usual !== null && usual !== undefined && waited > usual.late_after_ms };
}

const minutes = ms => {
  const m = Math.round(ms / MIN);
  return m < 90 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`;
};
const shellWord = value => /^[A-Za-z0-9_.:@%+=,\/-]+$/.test(value) ? value : `'${String(value).replaceAll("'", "'\\''")}'`;

/** One line for each worker whose waiting job is late, for `dalan status`. None while Dalan is paused. */
export function namedWaitLines(status, { cli = 'dalan' } = {}) {
  if (status?.paused === true) return [];
  return (Array.isArray(status?.named_job_waits) ? status.named_job_waits : []).filter(row => row?.late === true).map(row => {
    const at = new Date(Date.parse(row.oldest_since)).toISOString().slice(0, 16).replace('T', ' ');
    const jobs = row.waiting === 1 ? '1 job waits' : `${row.waiting} jobs wait`;
    return terminalSafeLine(`${jobs} for ${row.worker} alone much longer than usual: the oldest, ${row.oldest_request_id}, since ${at} UTC (${minutes(row.oldest_wait_ms)}); `
      + `${row.worker} usually takes a job within ${minutes(row.usual_ms)}. Dalan does not pass these on. For another worker: ${cli} cancel ${shellWord(row.oldest_request_id)}, `
      + `then send it again with --worker NAME, or --also-worker NAME to let either take it.`);
  });
}
