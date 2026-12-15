// One side of the two-workers-same-moment race in src/w1-pull-order.test.mjs: open its own Store connection on the shared
// file, wait at the barrier until both sides are ready, then acquire the contested order once.
import { workerData, parentPort } from 'node:worker_threads';
import { Store } from '../store.mjs';
import { parseWorkers } from '../workers.mjs';

const workers = parseWorkers({ workers: { alpha: { unmediated_effects: false }, beta: { unmediated_effects: false } }, default_execution: 'worker' }, { builtin: true });
const barrier = new Int32Array(workerData.barrier);
// Open the connections one at a time: two Store constructors on one file at the same instant can meet SQLITE_BUSY during
// startup, which is not the race under test. Only the acquire calls below start together.
while (Atomics.load(barrier, 2) !== workerData.turn) Atomics.wait(barrier, 2, Atomics.load(barrier, 2), 5);
const store = new Store(workerData.file, { workers, destinationProfile: () => workers, capacity: 10, now: () => workerData.now });
Atomics.add(barrier, 2, 1);
Atomics.add(barrier, 0, 1);
while (Atomics.load(barrier, 0) < 2) Atomics.wait(barrier, 1, 0, 5);
let out;
try {
  const receipt = store.pullQueue.acquire('req_contested', { worker: workerData.worker, subject: workerData.worker, connectionId: null,
    claimant: workerData.worker, acquisitionId: 'acq-' + workerData.worker, capacity: 10, preflight: null, admit: () => {} });
  out = { worker: workerData.worker, claim_id: receipt.claim_id };
} catch (error) { out = { worker: workerData.worker, error: error.message }; }
store.db.close();
parentPort.postMessage(out);
