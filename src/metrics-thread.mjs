import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { lifecycleMetrics } from './lifecycle.mjs';
import { metricsDeadlineFromEnv } from './metrics-deadline.mjs';
import { createWorkerIdleReporter } from './worker-declared-idle.mjs';

// Reports run serially on a read-only worker. A caller that arrives after a run starts
// shares only a later snapshot; disconnected callers do not keep a queued or running report alive.
export const maxQueuedReports = 8;
export const maxCallersPerReport = 256;
const monotonicMs = () => Number(process.hrtime.bigint()) / 1e6;
const metricsError = (code, message) => Object.assign(new Error(message), { code });
const spawnThread = (file, clock) => new Worker(new URL(import.meta.url), { workerData: { role: 'dalan-metrics', file, clock }, execArgv: [] });

export function createMetricsThread({ file, clock, createWorker = spawnThread, deadlineMs = metricsDeadlineFromEnv() } = {}) {
  const queued = new Map();
  let thread, inFlight = null, stopping = null, closed = false;

  function settle(run, { error, metrics }) {
    clearTimeout(run.timer);
    for (const caller of run.callers) {
      caller.cleanup();
      if (error) caller.reject(error); else caller.resolve(metrics);
    }
    run.callers.clear();
  }

  function finishRun(outcome) {
    const run = inFlight;
    inFlight = null;
    settle(run, outcome);
  }

  function stopThread() {
    const worker = thread;
    thread = null;
    if (worker) stopping = worker.terminate().catch(() => {}).finally(() => { stopping = null; next(); });
    return stopping;
  }

  function start() {
    const worker = createWorker(file, clock);
    thread = worker;
    worker.on('message', ({ metrics, error }) => {
      if (thread !== worker || !inFlight) return;
      finishRun(error ? { error: metricsError(error.code, error.message) } : { metrics });
      next();
    });
    worker.on('error', () => {});
    worker.on('exit', () => {
      if (thread !== worker) return;
      thread = null;
      if (inFlight) finishRun({ error: metricsError('metrics_unavailable', 'the metrics thread stopped') });
      next();
    });
    worker.unref();
  }

  function next() {
    if (closed || inFlight || stopping || !queued.size) return;
    const [key, run] = queued.entries().next().value;
    queued.delete(key);
    inFlight = run;
    try {
      if (!thread) start();
      run.timer = setTimeout(() => {
        if (inFlight !== run) return;
        finishRun({ error: metricsError('metrics_deadline', 'the metrics report reached its computation deadline; retry with a shorter window') });
        // SQLite queries are synchronous in the worker. Termination discards the read-only run.
        // Do not start another worker until this one has stopped.
        stopThread();
      }, deadlineMs);
      thread.postMessage(run.request);
    } catch (error) {
      finishRun({ error: metricsError('metrics_unavailable', `the metrics thread could not start: ${error.message}`) });
      stopThread();
      for (const other of queued.values()) settle(other, { error: metricsError('metrics_unavailable', 'the metrics thread could not start') });
      queued.clear();
    }
  }

  function metrics(request, { signal } = {}) {
    const aborted = () => metricsError('metrics_aborted', 'the metrics caller disconnected');
    if (signal?.aborted) return Promise.reject(aborted());
    if (closed) return Promise.reject(new Error('the metrics thread is closed'));
    const key = JSON.stringify([request.since ?? null, request.laneCapacity ?? null]);
    const existing = queued.get(key);
    if (existing ? existing.callers.size >= maxCallersPerReport : queued.size >= maxQueuedReports)
      return Promise.reject(metricsError('metrics_busy', 'too many metrics reports are waiting; try again shortly'));
    return new Promise((resolve, reject) => {
      const run = existing ?? { request, callers: new Set() };
      const onAbort = () => {
        if (!run.callers.delete(caller)) return;
        caller.cleanup();
        reject(aborted());
        if (run.callers.size) return;
        if (inFlight === run) {
          finishRun({});
          stopThread();
        } else if (queued.get(key) === run) queued.delete(key);
      };
      const caller = { resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) };
      run.request = request;
      run.callers.add(caller);
      if (!existing) queued.set(key, run);
      signal?.addEventListener('abort', onAbort, { once: true });
      next();
    });
  }

  return {
    metrics,
    close() {
      closed = true;
      const error = new Error('the metrics thread is closed');
      for (const run of queued.values()) settle(run, { error });
      queued.clear();
      if (inFlight) finishRun({ error });
      return stopThread();
    },
  };
}

export function snapshotExpiredClaims(db, nowMs, monotonic, bootId) {
  const until = new Date(nowMs).toISOString();
  const claims = db.prepare(`SELECT c.lease_deadline_at, c.lease_boot_id, c.lease_deadline_monotonic_ms
    FROM claims c JOIN assignments a USING(request_id)
    WHERE a.status='claimed' AND a.created_at<=? AND c.state='active' AND +c.claimed_at<=?`).all(until, until);
  return claims.flatMap(claim => {
    const wall = Date.parse(claim.lease_deadline_at), deadline = Number(claim.lease_deadline_monotonic_ms);
    const expired = !Number.isFinite(wall) || (bootId && claim.lease_boot_id === bootId && Number.isFinite(deadline)
      ? monotonic >= deadline : nowMs >= wall);
    return expired ? [{ expired: true }] : [];
  });
}

if (!isMainThread && workerData?.role === 'dalan-metrics') {
  const db = new DatabaseSync(workerData.file, { readOnly: true });
  const { clock } = workerData;
  db.exec('PRAGMA busy_timeout=5000');
  parentPort.on('message', ({ since, laneCapacity, limits, workerNames, nowMs: fixtureNow, includeWorkerIdle }) => {
    let answer;
    try {
      db.exec('BEGIN');
      try {
        // BEGIN is deferred: the first read fixes the WAL snapshot. Sample the bridge clock
        // immediately afterwards, not when the HTTP request was queued.
        db.prepare('SELECT id FROM lifecycle_retention WHERE id=1').get();
        const elapsed = monotonicMs();
        const nowMs = clock ? Math.floor(clock.offsetMs + elapsed) : fixtureNow ?? Date.now();
        const view = {
          db, limits, nowMs: () => nowMs,
          workers: { workers: new Map(workerNames.map(name => [name, null])) },
          claims: () => snapshotExpiredClaims(db, nowMs, elapsed, clock?.bootId),
        };
        const metrics = lifecycleMetrics(view, { since, laneCapacity });
        if (includeWorkerIdle) metrics.worker_declared_idle = createWorkerIdleReporter(view).metrics(workerNames, nowMs);
        answer = { metrics };
      } finally { db.exec('COMMIT'); }
    } catch (error) { answer = { error: { message: error.message, code: error.code } }; }
    parentPort.postMessage(answer);
  });
}
createMetricsThread.spawn = spawnThread;
