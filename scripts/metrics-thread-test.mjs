// The owner's metrics are computed on their own thread with a read-only connection: same report as the
// inline computation, every caller gets a report computed after it asked, and errors keep their message.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { lifecycleMetrics } from '../src/lifecycle.mjs';
import { createMetricsThread, maxQueuedReports } from '../src/metrics-thread.mjs';

const MIN = 60000, HOUR = 60 * MIN;

test('metrics from the thread match the inline report and see writes made before each call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-metrics-thread-'));
  const file = join(dir, 'bridge.db');
  let now = Date.parse('2026-10-08T00:00:00.000Z');
  const store = new Store(file, { now: () => now, limits: { intervalMs: 10 * MIN, maxCount: 3, silenceMs: 20 * MIN, leaseMs: HOUR } });
  const thread = createMetricsThread({ file });
  const submit = id => store.submit({ schema_version: 1, request_id: id, brief: `metrics ${id}`, inputs: [], scope_paths: [],
    execution_scope: 'read-only', expected_output: 'text' }, { mode: 'none' }, null, 'fixture-owner');
  const request = () => ({ since: new Date(now - HOUR).toISOString(), laneCapacity: 6, limits: store.limits,
    workerNames: [...store.workers.workers.keys()], expiredClaims: store.claims().filter(c => c.expired).length, nowMs: store.nowMs() });
  try {
    submit('job-one');
    now += MIN;
    const fromThread = await thread.metrics(request());
    const inline = lifecycleMetrics(store, { since: new Date(now - HOUR).toISOString(), laneCapacity: 6 });
    assert.deepEqual(fromThread, JSON.parse(JSON.stringify(inline)), 'the thread computes the same report');

    submit('job-two');
    // Two callers who ask at once each get a report that includes everything written before they asked.
    const [first, second] = await Promise.all([thread.metrics(request()), thread.metrics(request())]);
    assert.deepEqual(first, second);
    assert.notDeepEqual(first, fromThread, 'a later call sees the job written after the earlier report');

    await assert.rejects(thread.metrics({ ...request(), since: 'yesterday' }), /since must be an RFC 3339 time with offset/);
  } finally {
    await thread.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a thread that cannot start rejects its callers, and a later request starts it again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-metrics-thread-start-'));
  const file = join(dir, 'bridge.db');
  const store = new Store(file, {});
  let fail = true;
  const thread = createMetricsThread({ file, createWorker: path => {
    if (fail) throw new Error('fixture: no thread');
    return createMetricsThread.spawn(path);
  } });
  const request = { since: null, laneCapacity: 6, limits: store.limits, workerNames: [], expiredClaims: 0, nowMs: store.nowMs() };
  try {
    await assert.rejects(thread.metrics(request), error => error.code === 'metrics_unavailable' && /fixture: no thread/.test(error.message));
    fail = false;
    assert.ok((await thread.metrics(request)).window, 'the next request starts the thread and gets a report');
  } finally {
    await thread.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('requests beyond the waiting limit are refused at once', async () => {
  // A thread that never answers holds the first report, so later windows wait in the queue.
  const { EventEmitter } = await import('node:events');
  const silent = () => Object.assign(new EventEmitter(), { postMessage() {}, unref() {}, terminate: async () => {} });
  const thread = createMetricsThread({ file: 'unused', createWorker: silent });
  const request = since => ({ since, laneCapacity: 6, limits: {}, workerNames: [], expiredClaims: 0, nowMs: 0 });
  const pending = [thread.metrics(request('2026-01-01T00:00:00Z'))];
  for (let i = 0; i < maxQueuedReports; i++) pending.push(thread.metrics(request(`2026-01-02T00:00:0${i}Z`)));
  await assert.rejects(thread.metrics(request('2026-01-03T00:00:00Z')), error => error.code === 'metrics_busy');
  await thread.close();
  await Promise.allSettled(pending);
});
