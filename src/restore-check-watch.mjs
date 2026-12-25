// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0
import { Worker } from 'node:worker_threads';

// This worker observes the parent pipe independently of synchronous SQLite work.
// It can stop only its own process; no inherited or discovered PID can be signaled.
export function watchRestoreParent(fd) {
  const ready = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { writeSync } = require('node:fs');
    const { workerData: { fd, ready } } = require('node:worker_threads');
    const beat = Buffer.from([0]);
    function verify() {
      try { writeSync(fd, beat); }
      catch { process.kill(process.pid, 'SIGKILL'); }
    }
    verify();
    Atomics.store(ready, 0, 1);
    Atomics.notify(ready, 0);
    setInterval(verify, 100);
  `, { eval: true, execArgv: [], workerData: { fd, ready } });
  // Fail closed before reading copies if the watcher did not start. Node's
  // normal check timeout still applies and no secret is ever sent on this pipe.
  if (Atomics.wait(ready, 0, 0, 1000) === 'timed-out' && Atomics.load(ready, 0) === 0)
    process.kill(process.pid, 'SIGKILL');
  worker.unref();
}
