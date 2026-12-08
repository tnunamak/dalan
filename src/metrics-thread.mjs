import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { lifecycleMetrics } from './lifecycle.mjs';

// The owner's metrics read every job and lifecycle event in the window. On a large bridge that takes
// seconds to minutes, so it runs on its own thread with its own read-only connection: the request
// thread keeps serving workers meanwhile. One computation runs at a time. Every caller gets a report
// computed after it asked; callers who ask while one is running share the next computation.
export function createMetricsThread({ file } = {}) {
  const queued = new Map(); // key -> {request, callers}
  let thread, inFlight = null, closed = false;

  const settle = (callers, outcome) => {
    for (const caller of callers) outcome.error ? caller.reject(outcome.error) : caller.resolve(outcome.metrics);
  };

  function next() {
    if (closed || inFlight || !queued.size) return;
    if (!thread) {
      const worker = new Worker(new URL(import.meta.url), { workerData: { role: 'dalan-metrics', file }, execArgv: [] });
      thread = worker;
      worker.on('message', ({ metrics, error }) => {
        const { callers } = inFlight;
        inFlight = null;
        settle(callers, error ? { error: Object.assign(new Error(error.message), { code: error.code }) } : { metrics });
        next();
      });
      worker.on('error', () => {});
      worker.on('exit', () => {
        if (thread !== worker) return;
        thread = null;
        if (inFlight) { const { callers } = inFlight; inFlight = null; settle(callers, { error: new Error('the metrics thread stopped') }); }
        next();
      });
      worker.unref();
    }
    const [key, run] = queued.entries().next().value;
    queued.delete(key);
    inFlight = run;
    thread.postMessage(run.request);
  }

  // request: {since, laneCapacity, limits, workerNames, expiredClaims, nowMs}. Resolves to the metrics object.
  function metrics(request) {
    if (closed) return Promise.reject(new Error('the metrics thread is closed'));
    const key = JSON.stringify([request.since ?? null, request.laneCapacity ?? null]);
    return new Promise((resolve, reject) => {
      const run = queued.get(key);
      if (run) { run.request = request; run.callers.push({ resolve, reject }); }
      else queued.set(key, { request, callers: [{ resolve, reject }] });
      next();
    });
  }

  return {
    metrics,
    close() {
      closed = true;
      const error = new Error('the metrics thread is closed');
      for (const run of queued.values()) settle(run.callers, { error });
      queued.clear();
      return thread?.terminate();
    },
  };
}

if (!isMainThread && workerData?.role === 'dalan-metrics') {
  const db = new DatabaseSync(workerData.file, { readOnly: true });
  db.exec('PRAGMA busy_timeout=5000');
  parentPort.on('message', ({ since, laneCapacity, limits, workerNames, expiredClaims, nowMs }) => {
    // The same inputs lifecycleMetrics reads from the live store, taken on the request thread when asked.
    const view = {
      db, limits, nowMs: () => nowMs,
      workers: { workers: new Map(workerNames.map(name => [name, null])) },
      claims: () => Array.from({ length: expiredClaims }, () => ({ expired: true })),
    };
    try { parentPort.postMessage({ metrics: lifecycleMetrics(view, { since, laneCapacity }) }); }
    catch (error) { parentPort.postMessage({ error: { message: error.message, code: error.code } }); }
  });
}
