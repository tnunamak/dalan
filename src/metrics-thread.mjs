import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { lifecycleMetrics } from './lifecycle.mjs';

// The owner's metrics read every job and lifecycle event in the window. On a large bridge that takes
// seconds to minutes, so it runs on its own thread with its own read-only connection: the request
// thread keeps serving workers meanwhile. One computation runs at a time. Every caller gets a report
// computed after it asked; callers who ask while one is running share the next computation.
export const maxQueuedReports = 8;
export const maxCallersPerReport = 256;

const spawnThread = file => new Worker(new URL(import.meta.url), { workerData: { role: 'dalan-metrics', file }, execArgv: [] });

export function createMetricsThread({ file, createWorker = spawnThread } = {}) {
  const queued = new Map(); // key -> {request, callers}
  let thread, inFlight = null, closed = false;

  const settle = (callers, outcome) => {
    for (const caller of callers) outcome.error ? caller.reject(outcome.error) : caller.resolve(outcome.metrics);
  };

  function start() {
    const worker = createWorker(file);
    thread = worker;
    worker.on('message', ({ metrics, error }) => {
      if (thread !== worker || !inFlight) return;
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

  // Runs from request handlers and from thread events, so a failure to start or reach the thread must
  // reject the waiting callers rather than throw. The next request tries to start the thread again.
  function next() {
    if (closed || inFlight || !queued.size) return;
    const [key, run] = queued.entries().next().value;
    queued.delete(key);
    inFlight = run;
    try {
      if (!thread) start();
      thread.postMessage(run.request);
    } catch (error) {
      inFlight = null;
      const failed = thread; thread = null;
      failed?.terminate().catch(() => {});
      settle(run.callers, { error: Object.assign(new Error(`the metrics thread could not start: ${error.message}`), { code: 'metrics_unavailable' }) });
      for (const other of queued.values()) settle(other.callers, { error: new Error('the metrics thread could not start') });
      queued.clear();
    }
  }

  // request: {since, laneCapacity, limits, workerNames, expiredClaims, nowMs}. Resolves to the metrics object.
  function metrics(request) {
    if (closed) return Promise.reject(new Error('the metrics thread is closed'));
    const key = JSON.stringify([request.since ?? null, request.laneCapacity ?? null]);
    const run = queued.get(key);
    if (run ? run.callers.length >= maxCallersPerReport : queued.size >= maxQueuedReports)
      return Promise.reject(Object.assign(new Error('too many metrics reports are waiting; try again shortly'), { code: 'metrics_busy' }));
    return new Promise((resolve, reject) => {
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
      if (inFlight) { settle(inFlight.callers, { error }); inFlight = null; }
      const stopping = thread; thread = null;
      return stopping?.terminate();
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
    // One read transaction: every query sees the same database snapshot, as the inline report did.
    let answer;
    try {
      db.exec('BEGIN');
      try { answer = { metrics: lifecycleMetrics(view, { since, laneCapacity }) }; }
      finally { db.exec('COMMIT'); }
    } catch (error) { answer = { error: { message: error.message, code: error.code } }; }
    parentPort.postMessage(answer);
  });
}
createMetricsThread.spawn = spawnThread;
