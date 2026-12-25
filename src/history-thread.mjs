import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

// Counts over the whole job history, made beside the one thread that answers everybody. The queries are the same functions the
// Store calls itself; each read sees one snapshot of the database. A read that fails or takes too long rejects, and the Store
// then counts itself as before. The metrics thread is not used for this: one of its reports can take minutes.
const READ_DEADLINE_MS = 30_000;
const spawnThread = file => new Worker(new URL(import.meta.url), { workerData: { role: 'dalan-history', file }, execArgv: [] });

export function createHistoryThread({ file, log = () => {}, createWorker = spawnThread, deadlineMs = READ_DEADLINE_MS }) {
  const waiting = new Map(), sameRead = new Map();
  let thread = null, next = 0;

  function settle(id, outcome) {
    const read = waiting.get(id);
    if (!read) return;
    waiting.delete(id);
    sameRead.delete(read.key);
    clearTimeout(read.timer);
    // The thread makes one read after another: the deadline of the next one starts now.
    for (const other of waiting.values()) other.timer.refresh();
    if (!waiting.size) thread?.unref();
    if (outcome.error) {
      log({ kind: 'history_read_failed', read: read.name, reason: String(outcome.error).slice(0, 200) });
      read.reject(new Error(outcome.error));
    } else read.resolve({ at: read.at, value: outcome.value, cost: outcome.cost });
  }
  function drop(worker, error) {
    if (thread !== worker) return;
    thread = null;
    void worker.terminate();
    for (const id of [...waiting.keys()]) settle(id, { error });
  }
  function start() {
    const worker = createWorker(file);
    worker.on('message', ({ id, ...outcome }) => settle(id, outcome));
    worker.on('error', error => drop(worker, error.message));
    worker.on('exit', () => drop(worker, 'the history thread stopped'));
    return worker;
  }

  /** One read as of `at`. A caller that asks for the same read while it runs shares its answer. Resolves {at, value, cost}. */
  function read(name, at, args = {}) {
    const key = JSON.stringify([name, args]);
    if (sameRead.has(key)) return sameRead.get(key);
    const id = ++next;
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => drop(thread, `no answer after ${deadlineMs} ms`), deadlineMs);
      waiting.set(id, { key, name, at, resolve, reject, timer });
      try {
        thread ??= start();
        thread.ref();
        thread.postMessage({ id, name, at, args });
      } catch (error) { settle(id, { error: error.message }); }
    });
    if (waiting.has(id)) sameRead.set(key, answer);
    return answer;
  }
  return { read };
}

if (!isMainThread && workerData?.role === 'dalan-history') {
  const { HISTORY_READS } = await import('./store.mjs');
  const db = new DatabaseSync(workerData.file, { readOnly: true });
  db.exec('PRAGMA busy_timeout=5000');
  parentPort.on('message', ({ id, name, at, args }) => {
    const started = performance.now();
    try {
      let value;
      db.exec('BEGIN');
      try { value = HISTORY_READS[name](db, at, args); } finally { db.exec('COMMIT'); }
      parentPort.postMessage({ id, value, cost: performance.now() - started });
    } catch (error) { parentPort.postMessage({ id, error: error.message }); }
  });
}
