// Jobs that stay with their worker and wait for it much longer than that worker usually lets a job wait. Dalan never passes such a
// job on, so only the owner can let another worker take it. Read-only: it reads what the bridge already records (the worker's own
// pickups in pickup_deadlines, its own pauses in worker_pauses, and the job's ledger and history) and changes nothing.
import { usualPauseMin, watchedSinceMs } from './worker-rhythm.mjs';
import { eligibleWaitMs, scannedSinceOpened } from './pickup-evidence.mjs';
import { terminalSafeLine } from './terminal-safe.mjs';

const MIN = 60_000;
// Fewer pickups than this in 14 days say too little: the status then says nothing about the worker rather than guess.
const MIN_PICKUPS = 20;
// "Much longer than usual": twice the usual wait and ten minutes more, as for a worker that stopped (src/worker-rhythm.mjs), and
// never under a quarter of an hour.
const GRACE_MS = 10 * MIN, LEAST_MS = 15 * MIN;
// A worker that comes less than once a day has no habit that two weeks can show.
const LONGEST_PAUSE_MIN = 24 * 60;
const LOOKED_AT = 20;

/**
 * What is usual for this worker, from its own record, or null when the record is too short. waits: its pickup waits in ms,
 * shortest first (pickupWaits). The usual wait is the one 95 of 100 of them stayed under, or the worker's usual pause between
 * visits when that is longer: a worker that comes once an hour is not late after 40 minutes, also when its last pickups were quick.
 */
export function namedWaitUsual(db, worker, nowMs, waits) {
  if (!(waits?.length >= MIN_PICKUPS)) return null;
  const pickups = waits[Math.ceil(waits.length * 0.95) - 1];
  let pause = 0;
  try { pause = Math.min(usualPauseMin(db, worker, nowMs) ?? 0, LONGEST_PAUSE_MIN) * MIN; } catch {}
  const usual = Math.max(pickups, pause);
  return { usual_ms: usual, late_after_ms: Math.max(LEAST_MS, 2 * usual + GRACE_MS), pickups: waits.length, basis: pause > pickups ? 'pauses' : 'pickups' };
}

// A ledger that lets Dalan pass the job to another worker: such a job names nobody, or names others too (--also-worker), and a second
// worker was allowed for it. A job that only this worker may have stays, whatever else its ledger permits.
function passesOn(body, worker) {
  try { const ledger = JSON.parse(body); return ledger.handOver === true && ledger.terminal !== true && ledger.routes.some(route => route.worker !== worker); } catch { return false; }
}

/**
 * The entry of /status named_job_waits for one worker, or null when no job waits for it alone. jobs: the queued jobs that this
 * worker's claim would be given now (Store.deadlineEligibleJobs), so a job that waits for an answer, a parked question, a pull request
 * block or a copy of its repository is not counted, nor a job still held back (--after), which is not queued yet. usual: namedWaitUsual.
 * The wait is the one that the pickup alert uses (eligibleWaitMs): time in which Dalan was paused, or the worker had no free place or
 * could not have had the job, does not count. Nor does anything before Dalan last came back from an absence, or before this pickup
 * record: the record does not say how much of that was absence. So the wait can be told too short, never too long. It is null when
 * Dalan has no such record; then nothing is called late.
 * canTake: the worker has a free place now, as far as Dalan knows. A worker without one is not late.
 */
export function namedJobWait(db, worker, jobs, usual, nowMs, canTake) {
  // Two reads for all jobs together: the status runs on the bridge's only thread, also with thousands of waiting jobs.
  const ids = JSON.stringify(jobs.map(row => row.request_id));
  const ledgers = new Map(db.prepare('SELECT job,body FROM same_job_attempt_ledgers WHERE job IN (SELECT value FROM json_each(?))').all(ids).map(row => [row.job, row.body]));
  const open = new Map(db.prepare('SELECT * FROM pickup_deadlines WHERE request_id IN (SELECT value FROM json_each(?)) AND closed_at IS NULL').all(ids).map(row => [row.request_id, row]));
  const since = watchedSinceMs(db, nowMs);
  const waited = row => {
    if (since === null || row?.worker !== worker || row.capacity_state !== 'known') return null;
    const before = Math.max(0, since - Date.parse(row.opened_at));
    return Math.max(0, eligibleWaitMs({ ...row, carried_wait_ms: 0 }, nowMs) - before);
  };
  const staying = jobs.filter(row => { const held = ledgers.get(row.request_id); return !held || !passesOn(held, worker); })
    .map(row => ({ id: row.request_id, at: row.created_at, pickup: open.get(row.request_id) }))
    .map(job => ({ ...job, waited: waited(job.pickup) }))
    .sort((a, b) => (b.waited ?? -1) - (a.waited ?? -1) || a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  if (!staying.length) return null;
  // Behind a very long queue the record of a job may have gaps. The longest-waiting few are looked at; when all have gaps, nothing is called late.
  const longest = staying.slice(0, LOOKED_AT).find(job => job.waited !== null && scannedSinceOpened(db, job.pickup)) ?? { ...staying[0], waited: null };
  return { worker, waiting: staying.length, longest_request_id: longest.id, longest_wait_ms: longest.waited,
    usual_ms: usual?.usual_ms ?? null, late_after_ms: usual?.late_after_ms ?? null, pickups: usual?.pickups ?? null,
    late: canTake && !!usual && longest.waited !== null && longest.waited > usual.late_after_ms };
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
    const others = row.waiting > 1 ? ` In all, ${row.waiting} jobs wait for ${row.worker} alone.` : '';
    return terminalSafeLine(`${row.longest_request_id} waits for ${row.worker} alone much longer than usual: ${minutes(row.longest_wait_ms)} in which ${row.worker} could have taken it; `
      + `${row.worker} usually takes a job within ${minutes(row.usual_ms)}. Dalan does not pass it on.${others} For another worker: ${cli} cancel-if-queued ${shellWord(row.longest_request_id)}. `
      + `Only if that answers "cancelled": true, send it again with --worker NAME, or with --worker ${shellWord(row.worker)} --also-worker NAME to let either take it.`);
  });
}
