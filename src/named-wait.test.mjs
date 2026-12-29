// `dalan status` says when a job that stays with its worker waits much longer than that worker usually lets a job wait
// (src/named-wait.mjs). Invented data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { parseWorkers } from './workers.mjs';
import { formatStatusScreen, formatStatusSummary } from './status-summary.mjs';
import { pickupAlertTime } from './adaptive-pickup-alert.mjs';

const MIN = 60_000, origin = Date.parse('2026-12-10T08:00:00Z');
function fixture(t, names = ['fern', 'muse']) {
  const root = mkdtempSync(join(tmpdir(), 'dalan-named-wait-'));
  let now = origin;
  const identity = worker => ({ issuer: 'inert', subject: worker + '_subject', client_id: 'fixture' });
  const workers = parseWorkers({ workers: Object.fromEntries(names.map(worker => [worker, { connections: [identity(worker)] }])), default_execution: 'none' });
  const store = new Store(join(root, 'bridge.db'), { now: () => now, workers });
  t.after(() => { store.db.close(); rmSync(root, { recursive: true, force: true }); });
  const pickup = store.db.prepare("INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms,closed_at,closed_reason) VALUES(?,?,'fixture','known',?,1200000,?,'claimed')");
  let n = 0;
  return {
    store, root,
    advance: minutes => { now += minutes * MIN; },
    at: () => now,
    submit(id, worker) {
      const job = { schema_version: 1, request_id: id, brief: 'fixture waiting job', inputs: [], expected_output: 'fixture', execution_scope: 'read-only' };
      store.submit(job, { mode: 'none' }, null, 'owner', false, null, 'normal', null, job, null, worker);
    },
    // Past pickups of this worker that waited `minutes`, taken over the last days.
    pickups(worker, minutes, count) {
      for (let i = 0; i < count; i++) {
        const closed = now - (i + 1) * 60 * MIN;
        pickup.run(`past-${worker}-${n++}`, worker, new Date(closed - minutes * MIN).toISOString(), new Date(closed).toISOString());
      }
    },
    // A worker that comes once an hour: pauses of `minutes` between its visits over the last day.
    pauses(worker, minutes, count) {
      const insert = store.db.prepare('INSERT INTO worker_pauses(worker,started_minute,minutes) VALUES(?,?,?)');
      for (let i = 1; i <= count; i++) insert.run(worker, Math.floor(now / MIN) - i * (minutes + 1), minutes);
    },
    passOn(id) { store.db.prepare('INSERT INTO same_job_attempt_ledgers(job,revision,body) VALUES(?,1,?)').run(id, JSON.stringify({ handOver: true, attempts: [] })); },
  };
}
const screen = (f, status = f.store.status()) => formatStatusScreen(status, { home: f.root, now: f.at() });
const entry = (status, worker) => status.named_job_waits.find(row => row.worker === worker);

test('many quick pickups and one long one: the long one is not usual, and a job left waiting is named', t => {
  const f = fixture(t);
  f.pickups('fern', 2, 40);
  f.pickups('fern', 300, 1);
  f.submit('waits-long', 'fern');
  f.advance(10);
  let status = f.store.status();
  assert.equal(entry(status, 'fern').usual_ms, 2 * MIN, 'one five-hour wait of 41 does not make five hours usual');
  assert.equal(entry(status, 'fern').late, false, 'ten minutes is not yet much longer than usual');
  assert.doesNotMatch(screen(f, status), /much longer than usual/);
  f.advance(10);
  status = f.store.status();
  assert.deepEqual({ ...entry(status, 'fern') }, { worker: 'fern', waiting: 1, oldest_request_id: 'waits-long', oldest_since: new Date(origin).toISOString(),
    oldest_wait_ms: 20 * MIN, usual_ms: 2 * MIN, late_after_ms: 15 * MIN, pickups: 41, late: true });
  const line = screen(f, status).split('\n').find(l => /much longer than usual/.test(l));
  assert.equal(line, '1 job waits for fern alone much longer than usual: the oldest, waits-long, since 2026-12-10 08:00 UTC (20 min); fern usually takes a job within 2 min. '
    + 'Dalan does not pass these on. For another worker: dalan cancel waits-long, then send it again with --worker NAME, or --also-worker NAME to let either take it.');
  assert.ok(formatStatusSummary(status, { home: f.root, now: f.at() }).includes(line), 'dalan status --all has the same line');
});

test('a new worker with too little history: counted in JSON, never called late', t => {
  const f = fixture(t);
  f.pickups('muse', 1, 19);
  f.submit('for-new', 'muse');
  f.advance(24 * 60);
  const status = f.store.status();
  assert.deepEqual({ ...entry(status, 'muse') }, { worker: 'muse', waiting: 1, oldest_request_id: 'for-new', oldest_since: new Date(origin).toISOString(),
    oldest_wait_ms: 24 * 60 * MIN, usual_ms: null, late_after_ms: null, pickups: null, late: false });
  assert.doesNotMatch(screen(f, status), /much longer than usual/);
});

test('an hourly worker is not late after 40 minutes, also when its last pickups were quick', t => {
  const f = fixture(t);
  f.pickups('fern', 1, 30);
  f.pauses('fern', 58, 24);
  f.submit('hourly', 'fern');
  f.advance(40);
  let status = f.store.status();
  assert.equal(entry(status, 'fern').usual_ms, 58 * MIN, 'its usual pause between visits counts');
  assert.equal(entry(status, 'fern').late, false);
  assert.doesNotMatch(screen(f, status), /much longer than usual/);
  f.advance(90);
  status = f.store.status();
  assert.equal(entry(status, 'fern').late, true);
  assert.match(screen(f, status), /hourly, since 2026-12-10 08:00 UTC \(2 h\); fern usually takes a job within 58 min/);
});

test('two workers, one late: one line, for that one; a job Dalan may pass on is not counted', t => {
  const f = fixture(t);
  f.pickups('fern', 3, 25);
  f.pickups('muse', 3, 25);
  f.submit('fern-1', 'fern');
  f.advance(1);
  f.submit('fern-2', 'fern');
  f.submit('moves', 'fern');
  f.passOn('moves');
  f.advance(29);
  f.submit('muse-fresh', 'muse');
  f.advance(2);
  const status = f.store.status();
  assert.equal(entry(status, 'fern').waiting, 2, 'the job with a hand-over ledger names nobody and is left out');
  assert.equal(entry(status, 'fern').late, true);
  assert.equal(entry(status, 'muse').late, false);
  const lines = screen(f, status).split('\n').filter(l => /much longer than usual/.test(l));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^2 jobs wait for fern alone much longer than usual: the oldest, fern-1, since 2026-12-10 08:00 UTC \(32 min\);/);
});

test('paused: no line, and nothing counted', t => {
  const f = fixture(t);
  f.pickups('fern', 2, 30);
  f.submit('paused-job', 'fern');
  f.advance(60);
  assert.equal(entry(f.store.status(), 'fern').late, true);
  f.store.setPause('fixture pause');
  const status = f.store.status();
  assert.deepEqual(status.named_job_waits, []);
  assert.doesNotMatch(screen(f, status), /much longer than usual/);
  assert.doesNotMatch(formatStatusSummary(status, { home: f.root, now: f.at() }), /much longer than usual/);
});

test('the status JSON gains named_job_waits and keeps every other field as it was', t => {
  const f = fixture(t);
  f.pickups('fern', 2, 30);
  f.submit('json-job', 'fern');
  f.advance(60);
  const status = f.store.status();
  assert.ok(Array.isArray(status.named_job_waits));
  // The pickup alert time in by_worker is the one the alert itself computes, unchanged by the shared read.
  for (const worker of ['fern', 'muse'])
    assert.deepEqual(status.by_worker[worker].pickup_alert, pickupAlertTime(f.store.db, worker, f.store.limits, f.at()));
  for (const view of Object.values(status.by_worker)) assert.equal(Object.hasOwn(view, 'named_job_waits'), false, 'no field inside by_worker changes');
});
