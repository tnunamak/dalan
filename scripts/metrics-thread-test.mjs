// The owner's metrics are computed on their own thread with a read-only connection: same report as the
// inline computation, every caller gets a report computed after it asked, and errors keep their message.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { lifecycleMetrics } from '../src/lifecycle.mjs';
import { createMetricsThread, maxQueuedReports, snapshotExpiredClaims } from '../src/metrics-thread.mjs';
import { maxMetricsDeadlineMs, metricsClientTimeoutMs, metricsDeadlineFromEnv } from '../src/metrics-deadline.mjs';

const MIN = 60000, HOUR = 60 * MIN;

test('metrics deadline defaults to ten minutes and the client outlasts a full queue at the maximum deadline', () => {
  assert.equal(metricsDeadlineFromEnv(''), 600_000);
  assert.equal(metricsDeadlineFromEnv('137000'), 137_000);
  assert.equal(metricsDeadlineFromEnv('999'), 600_000);
  assert.equal(metricsDeadlineFromEnv('1e6'), 600_000);
  assert.equal(metricsDeadlineFromEnv(String(maxMetricsDeadlineMs + 1)), 600_000);
  assert.equal(metricsDeadlineFromEnv(String(maxMetricsDeadlineMs)), maxMetricsDeadlineMs);
  assert.equal(metricsClientTimeoutMs, (maxQueuedReports + 1) * maxMetricsDeadlineMs + 30_000);
  const cli = readFileSync(new URL('../bin/dot-worker.mjs', import.meta.url), 'utf8');
  assert.match(cli, /request\('\/metrics'[^\n]+,metricsClientTimeoutMs\)/);
});

test('metrics snapshot and store agree for wall, same-boot, foreign-boot and invalid leases', () => {
  const nowMs = Date.parse('2026-01-04T00:00:00.000Z'), monotonic = 50, boot = 'current-fixture';
  const past = new Date(nowMs - 1).toISOString(), future = new Date(nowMs + 1).toISOString();
  const storeClock = {
    leaseBootId: boot, nowMs: () => nowMs, monotonicNow: () => monotonic,
    leaseMonotonicDeadline: Store.prototype.leaseMonotonicDeadline,
  };
  const cases = [
    ['wall past', past, null, null, true],
    ['wall future', future, null, null, false],
    ['same boot ignores past wall', past, boot, 51, false],
    ['same boot expires at equality', future, boot, 50, true],
    ['foreign boot uses past wall', past, 'foreign-fixture', 500, true],
    ['foreign boot uses future wall', future, 'foreign-fixture', 1, false],
    ['invalid wall fails closed', 'invalid', boot, 500, true],
  ];
  for (const [label, wall, leaseBoot, deadline, expired] of cases) {
    const claim = { lease_deadline_at: wall, lease_boot_id: leaseBoot, lease_deadline_monotonic_ms: deadline };
    const db = { prepare: () => ({ all: () => [claim] }) };
    // The snapshot mirrors the lease deadline; silence expiry (limits.json worker_claim_silence_ms) is applied by the store's sweep.
    assert.equal(Store.prototype.deadlineExpired.call(storeClock, claim), expired, label);
    assert.equal(snapshotExpiredClaims(db, nowMs, monotonic, boot).length, expired ? 1 : 0, label);
  }
});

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

function silentWorker() {
  const worker = new EventEmitter();
  worker.sent = [];
  worker.stops = 0;
  worker.postMessage = request => worker.sent.push(request);
  worker.unref = () => {};
  worker.terminate = async () => { worker.stops++; };
  return worker;
}

test('a slow report reaches its own deadline, then the next report starts on a fresh worker', async () => {
  const workers = [];
  const thread = createMetricsThread({ file: 'unused', deadlineMs: 25, createWorker: () => {
    const worker = silentWorker(); workers.push(worker); return worker;
  } });
  try {
    const late = thread.metrics({ since: 'first' });
    const queued = thread.metrics({ since: 'second' });
    await assert.rejects(late, { code: 'metrics_deadline' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(workers[0].stops, 1);
    assert.equal(workers[1].sent[0].since, 'second');
    workers[0].emit('message', { metrics: 'obsolete' });
    workers[1].emit('message', { metrics: 'current' });
    assert.equal(await queued, 'current');
  } finally { await thread.close(); }
});

test('disconnect discards a queued caller and stops running work only after its last caller leaves', async () => {
  const workers = [];
  const thread = createMetricsThread({ file: 'unused', createWorker: () => {
    const worker = silentWorker(); workers.push(worker); return worker;
  } });
  const first = new AbortController(), queued = new AbortController(), shared = new AbortController();
  try {
    const running = thread.metrics({ since: 'run' }, { signal: first.signal });
    const dropped = thread.metrics({ since: 'drop' }, { signal: queued.signal });
    const share = thread.metrics({ since: 'shared' }, { signal: shared.signal });
    const other = thread.metrics({ since: 'shared' });
    queued.abort();
    await assert.rejects(dropped, { code: 'metrics_aborted' });
    shared.abort();
    await assert.rejects(share, { code: 'metrics_aborted' });
    first.abort();
    await assert.rejects(running, { code: 'metrics_aborted' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(workers[0].stops, 1);
    assert.deepEqual(workers[1].sent.map(x => x.since), ['shared']);
    workers[1].emit('message', { metrics: 42 });
    assert.equal(await other, 42);
  } finally { await thread.close(); }
});

test('a report uses its snapshot cutoff for outcomes, checks and queue pickups', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-metrics-as-of-'));
  const file = join(dir, 'bridge.db');
  let now = Date.parse('2026-10-08T01:00:00.000Z');
  const cutoff = now;
  const store = new Store(file, { now: () => now });
  const thread = createMetricsThread({ file });
  try {
    now -= MIN;
    store.submit({ schema_version: 1, request_id: 'before', brief: 'fixture work',
      inputs: [], scope_paths: [], execution_scope: 'read-only', expected_output: 'text' }, { mode: 'none' }, null, 'fixture-owner');
    const s = store.db.prepare("INSERT INTO lifecycle_events(request_id,claim_id,epoch,type,at,actor,source,reason) VALUES('before','fixture',1,?,?,'worker:dot','live',?)");
    s.run('check_passed', new Date(cutoff).toISOString(), null);
    s.run('claimed', new Date(cutoff + 1).toISOString(), null);
    s.run('check_failed', new Date(cutoff + 2).toISOString(), null);
    s.run('completed', new Date(cutoff + 3).toISOString(), 'outcome=completed');
    const metrics = await thread.metrics({ since: new Date(now - MIN).toISOString(), laneCapacity: 6,
      limits: store.limits, workerNames: [], nowMs: cutoff });
    assert.equal(metrics.window.until, new Date(cutoff).toISOString());
    assert.equal(metrics.checks.passed.value, 1);
    assert.equal(metrics.checks.failed.value, 0);
    assert.equal(metrics.throughput.completed.value, 0);
    assert.equal(metrics.acceptance.finished.value, 0);
    assert.equal(metrics.queue_latency.still_queued.value, 1);
    assert.equal(metrics.lane_utilization.last_24h.pickup_wait.n.value, 0);
  } finally {
    await thread.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an old queued job and an expired claim stay visible despite later closure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-metrics-window-'));
  const file = join(dir, 'bridge.db'), cutoff = Date.parse('2026-10-08T01:00:00.000Z'), week = 7 * 24 * HOUR;
  let now = cutoff - 8 * 24 * HOUR;
  const store = new Store(file, { now: () => now, limits: {intervalMs: 10 * MIN, maxCount: 3, silenceMs: 20 * MIN, leaseMs: MIN} });
  const thread = createMetricsThread({ file });
  const submit = id => store.submit({ schema_version: 1, request_id: id, brief: 'fixture work',
    inputs: [], scope_paths: [], execution_scope: 'read-only', expected_output: 'text' }, { mode: 'none' }, null, 'fixture-owner');
  const read = () => thread.metrics({ since: new Date(cutoff - week).toISOString(), laneCapacity: 6,
    limits: store.limits, workerNames: [], nowMs: cutoff });
  try {
    submit('older-queue-fixture');
    // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order, so the job
    // that must stay queued is put in its own profile; the two later jobs are then each at the head of theirs.
    store.db.prepare('UPDATE assignments SET required_capabilities=? WHERE request_id=?').run('["w1-fixture-other"]', 'older-queue-fixture');
    now = cutoff - 4 * MIN;
    submit('old-lease-fixture');
    store.claim('old-lease-fixture', 'fixture-worker', 'local-principal', 6);
    now = cutoff - 3 * MIN;
    submit('renewed-lease-fixture');
    const renewed = store.claim('renewed-lease-fixture', 'fixture-worker', 'local-principal', 6);
    const before = await read();
    assert.equal(before.lane_utilization.last_7d.idle_while_queued.ms, week);
    assert.equal(before.orphaned_claims.current.value, 2);
    now = cutoff + 1000;
    store.cancel('older-queue-fixture', 'fixture cancellation');
    store.abandon('old-lease-fixture', { actor: 'operator', reason: 'fixture detach' });
    // A legacy renewal overwrites the old deadline without leaving historical lease data.
    store.refreshClaimActivity('renewed-lease-fixture', renewed.claim_id);
    const after = await read();
    assert.deepEqual(after.lane_utilization.last_7d, before.lane_utilization.last_7d);
    assert.equal(after.orphaned_claims.current.value, 1);
    assert.equal(after.orphaned_claims.expiry_unknown_at_cutoff.value, 1);
  } finally {
    await thread.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the report does not present later transport attempts as cutoff evidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-metrics-delivery-'));
  const file = join(dir, 'bridge.db'), cutoff = Date.parse('2026-10-08T01:00:00.000Z');
  let now = cutoff - MIN;
  const store = new Store(file, { now: () => now });
  const thread = createMetricsThread({ file });
  const id = 'fixture-result-cutoff';
  try {
    store.submit({ schema_version: 1, request_id: id, brief: 'fixture work', inputs: [],
      execution_scope: 'read-only', expected_output: 'text' },
    { mode: 't3', threadId: 'c9e992a5-49bc-47ac-ab51-cc22e83602e5' }, 'fixture-environment', 'fixture-owner');
    const claim = store.claim(id, 'fixture-worker', 'local-principal', 6);
    store.finish(id, claim.claim_id, 'completed', 'fixture report', 'fixture result');
    const deliveryId = store.get(id).result_delivery.event_id;
    now = cutoff + 1000;
    const attempt = store.startAttempt(deliveryId, []);
    assert.ok(attempt);
    store.finishAttempt(deliveryId, attempt.attempt_id, 'delivered');
    const after = await thread.metrics({ since: new Date(cutoff - HOUR).toISOString(), laneCapacity: 6,
      limits: store.limits, workerNames: [], nowMs: cutoff });
    const row = after.uncertain_deliveries.rows.find(row => row.work_id === id);
    assert.equal(row.state, 'uncertain');
    assert.deepEqual(row.transport, [{ delivery_id: deliveryId, state: null, attempts: null,
      unknown_reason: 'no transport state recorded at the report cutoff' }]);
  } finally {
    await thread.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only the normalized read-only metrics route is outside admin restart accounting', () => {
  const server = readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  assert.match(server, /const metricsRead=url\.pathname==='\/metrics'&&req\.method==='GET';/);
  const admin = server.slice(server.indexOf('const adminServer='), server.indexOf('let reconciliationFlight='));
  const normalize = admin.indexOf('url.pathname=operation.legacy;');
  const classify = admin.indexOf('const metricsRead=');
  const fence = admin.indexOf('if(sealing()||(quiescing()');
  const track = admin.indexOf('if(!metricsRead){tracked=true;admittedInFlight++;}');
  const run = admin.indexOf('if(metricsRead) {');
  assert.ok(normalize >= 0 && normalize < classify && classify < fence && fence < track && track < run);
  assert.match(admin, /finally \{ [^}\n]*if\(tracked\)admittedInFlight--; \}/);
});
