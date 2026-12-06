import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { assignmentInput, pinnedMirrorReady } from './projects.mjs';

const refreshMs = 10_000;
const expiresMs = 30_000;
const maxPins = 4_096;

// Offers are advisory. Only the admission and claim paths prove the exact pin synchronously.
export function createPinOfferReadiness({ now = Date.now } = {}) {
  const observations = new Map();
  const queued = new Map();
  let thread, inFlight;
  let closed = false;

  function keyFor(assignment, worker) {
    if (!assignment?.inputs?.some(input => input?.github_repo !== undefined)) return null;
    const { github_repo, base_sha, head_sha } = assignmentInput(assignment);
    return [worker, github_repo, base_sha, head_sha ?? null];
  }

  function save(key, ready) {
    observations.delete(key);
    observations.set(key, { ready, time: now() });
    if (observations.size > maxPins) observations.delete(observations.keys().next().value);
  }

  function next() {
    if (closed || inFlight || !queued.size) return;
    if (!thread) {
      const worker = new Worker(new URL(import.meta.url), { workerData: 'pin-offer-readiness', execArgv: [] });
      thread = worker;
      worker.on('message', ready => {
        const { key, previous } = inFlight;
        inFlight = null;
        if (observations.get(key) === previous) save(key, ready === true);
        next();
      });
      worker.on('error', () => {});
      worker.on('exit', () => {
        if (thread !== worker) return;
        thread = null;
        if (inFlight && observations.get(inFlight.key) === inFlight.previous) save(inFlight.key, false);
        inFlight = null;
        next();
      });
      worker.unref();
    }
    const [key, tuple] = queued.entries().next().value;
    queued.delete(key);
    inFlight = { key, previous: observations.get(key) };
    thread.postMessage(tuple);
  }

  function ready(assignment, worker) {
    let tuple;
    try { tuple = keyFor(assignment, worker); } catch { return false; }
    if (!tuple) return true;
    const key = JSON.stringify(tuple);
    const current = observations.get(key);
    const age = current ? now() - current.time : Infinity;
    if (age >= refreshMs && inFlight?.key !== key && !queued.has(key) && queued.size < maxPins) {
      queued.set(key, tuple);
      next();
    }
    return current?.ready === true && age >= 0 && age < expiresMs;
  }

  function verify(assignment, worker) {
    const available = pinnedMirrorReady(assignment, worker);
    let tuple;
    try { tuple = keyFor(assignment, worker); } catch { return false; }
    if (tuple) save(JSON.stringify(tuple), available);
    return available;
  }

  return { ready, verify, close() { closed = true; queued.clear(); return thread?.terminate(); } };
}

if (!isMainThread && workerData === 'pin-offer-readiness') {
  parentPort.on('message', ([worker, github_repo, base_sha, head_sha]) => {
    parentPort.postMessage(pinnedMirrorReady({
      execution_scope: 'read-only',
      inputs: [{ github_repo, base_sha, ...(head_sha ? { head_sha } : {}) }],
    }, worker));
  });
}
