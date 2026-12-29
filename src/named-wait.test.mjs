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
import { namedWaitUsual } from './named-wait.mjs';
import { watchTick } from './worker-rhythm.mjs';

const MIN = 60_000, origin = Date.parse('2026-12-10T08:00:00Z');
function fixture(t, names = ['fern', 'muse']) {
  const root = mkdtempSync(join(tmpdir(), 'dalan-named-wait-'));
  let now = origin, full = false;
  const identity = worker => ({ issuer: 'inert', subject: worker + '_subject', client_id: 'fixture' });
  const workers = parseWorkers({ workers: Object.fromEntries(names.map(worker => [worker, { connections: [identity(worker)] }])), default_execution: 'none' });
  const store = new Store(join(root, 'bridge.db'), { now: () => now, workers });
  store.db.exec('PRAGMA synchronous=OFF'); // invented data: no write has to survive a power cut
  // Each worker calls for work by itself, so Dalan knows its free places and records since when it could have had a job.
  store.signalPollSubject = worker => worker + '_subject';
  const look = () => { watchTick(store.db, now); for (const worker of names) store.recordPickupPoll({ worker, freeSlots: 2 }); store.sweepDispatchDeadlines(); };
  // Every place of the worker is taken: the bridge's own answer to that question.
  const placesTaken = store.allDeadlineLanesStarted.bind(store);
  store.allDeadlineLanesStarted = (worker, capacity) => full || placesTaken(worker, capacity);
  t.after(() => { store.db.close(); rmSync(root, { recursive: true, force: true }); });
  const pickup = store.db.prepare("INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms,closed_at,closed_reason) VALUES(?,?,'fixture','known',?,1200000,?,'claimed')");
  let n = 0;
  return {
    store, root,
    // Dalan's own look, once a minute, as the service does.
    away: minutes => { now += minutes * MIN; },
    advance: minutes => { for (let i = 0; i < minutes; i++) { now += MIN; look(); } },
    full: value => { full = value; },
    at: () => now,
    submit(id, worker) {
      const job = { schema_version: 1, request_id: id, brief: 'fixture waiting job', inputs: [], expected_output: 'fixture', execution_scope: 'read-only' };
      store.submit(job, { mode: 'none' }, null, 'owner', false, null, 'normal', null, job, null, worker);
      look();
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
    passOn(id, routes = [{ worker: 'another' }]) { store.db.prepare('INSERT INTO same_job_attempt_ledgers(job,revision,body) VALUES(?,1,?)').run(id, JSON.stringify({ handOver: true, attempts: [], routes })); },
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
  assert.deepEqual({ ...entry(status, 'fern') }, { worker: 'fern', waiting: 1, longest_request_id: 'waits-long',
    longest_wait_ms: 20 * MIN, usual_ms: 2 * MIN, late_after_ms: 15 * MIN, pickups: 41, late: true });
  const line = screen(f, status).split('\n').find(l => /much longer than usual/.test(l));
  assert.equal(line, 'waits-long waits for fern alone much longer than usual: 20 min in which fern could have taken it; fern usually takes a job within 2 min. '
    + 'Dalan does not pass it on. For another worker: dalan cancel-if-queued waits-long. Only if that answers "cancelled": true, send it again with --worker NAME, or with --worker fern --also-worker NAME to let either take it.');
  assert.ok(formatStatusSummary(status, { home: f.root, now: f.at() }).includes(line), 'dalan status --all has the same line');
});

test('a job whose record permits passing it on, but knows no second worker, waits for this worker alone', t => {
  const f = fixture(t);
  f.pickups('fern', 3, 25);
  f.submit('fern-minutes', 'fern');
  f.passOn('fern-minutes', [{ worker: 'fern' }]);
  f.advance(31);
  const row = entry(f.store.status(), 'fern');
  assert.deepEqual([row.waiting, row.longest_request_id, row.late], [1, 'fern-minutes', true]);
});

test('a new worker with too little history: counted in JSON, never called late', t => {
  const f = fixture(t);
  f.pickups('muse', 1, 19);
  f.submit('for-new', 'muse');
  f.advance(3 * 60);
  const status = f.store.status();
  assert.deepEqual({ ...entry(status, 'muse') }, { worker: 'muse', waiting: 1, longest_request_id: 'for-new',
    longest_wait_ms: 3 * 60 * MIN, usual_ms: null, late_after_ms: null, pickups: null, late: false });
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
  assert.match(screen(f, status), /hourly waits for fern alone much longer than usual: 2 h in which fern could have taken it; fern usually takes a job within 58 min/);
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
  assert.match(lines[0], /^fern-1 waits for fern alone much longer than usual: 32 min in which fern could have taken it;.* In all, 2 jobs wait for fern alone\./);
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

test('time in which the worker could not take the job is no wait: after a pause, and with every place taken', t => {
  const f = fixture(t);
  f.pickups('fern', 2, 30);
  f.submit('held-back', 'fern');
  f.store.setPause('fixture pause');
  f.advance(60);
  f.store.setPause(null);
  f.advance(1);
  let status = f.store.status();
  assert.ok(entry(status, 'fern').longest_wait_ms <= 3 * MIN, `the pause does not count: ${entry(status, 'fern').longest_wait_ms}`);
  assert.equal(entry(status, 'fern').late, false);
  assert.doesNotMatch(screen(f, status), /much longer than usual/);
  f.full(true);
  f.advance(60);
  status = f.store.status();
  assert.equal(entry(status, 'fern').late, false, 'a worker with no free place is not late');
  f.full(false);
  f.advance(1);
  status = f.store.status();
  assert.equal(entry(status, 'fern').late, false, 'nor does the time with no free place count afterwards');
  f.advance(20);
  assert.equal(entry(f.store.status(), 'fern').late, true, 'its own time counts');
});

test('time in which Dalan itself was away is no wait: at the first look after it, and later', t => {
  const f = fixture(t);
  f.pickups('fern', 2, 30);
  f.submit('slept', 'fern');
  f.advance(5);
  f.away(60);
  assert.equal(entry(f.store.status(), 'fern').late, false, 'before the first look');
  f.advance(3);
  let row = entry(f.store.status(), 'fern');
  assert.equal(row.late, false);
  assert.ok(row.longest_wait_ms <= 3 * MIN, String(row.longest_wait_ms));
  f.advance(20);
  row = entry(f.store.status(), 'fern');
  assert.equal(row.late, true, 'then its own time counts again');
});

test('a wait record that the scan does not reach is not trusted', t => {
  const f = fixture(t);
  f.pickups('fern', 2, 30);
  // Without a sweep: it would close the invented rows, which have no job.
  f.store.sweepDispatchDeadlines = () => {};
  const other = f.store.db.prepare("INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms) VALUES(?,'elsewhere','fixture','known',?,1200000)");
  for (let i = 0; i < 205; i++) other.run(`before-${i}`, new Date(f.at()).toISOString());
  f.submit('beyond', 'fern');
  f.advance(60);
  const row = entry(f.store.status(), 'fern');
  assert.equal(row.waiting, 1);
  assert.equal(row.longest_wait_ms, null);
  assert.equal(row.late, false);
});

test('places taken since Dalan came back are no wait', t => {
  const f = fixture(t);
  f.pickups('fern', 2, 30);
  f.submit('slept-full', 'fern');
  f.advance(1);
  f.away(60);
  f.full(true);
  f.advance(17);
  f.full(false);
  let row = entry(f.store.status(), 'fern');
  assert.equal(row.late, false);
  assert.ok(row.longest_wait_ms <= 2 * MIN, String(row.longest_wait_ms));
  f.advance(20);
  row = entry(f.store.status(), 'fern');
  assert.equal(row.late, true, 'then its own time counts');
});

test('a wait record that the scan missed at first is not trusted later either', t => {
  const f = fixture(t);
  f.pickups('fern', 2, 30);
  f.store.sweepDispatchDeadlines = () => {};
  const other = f.store.db.prepare("INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms) VALUES(?,'elsewhere','fixture','known',?,1200000)");
  for (let i = 0; i < 205; i++) other.run(`before-${i}`, new Date(f.at()).toISOString());
  f.submit('beyond-break', 'fern');
  f.advance(60);
  f.store.db.prepare("UPDATE pickup_deadlines SET closed_at=?,closed_reason='claimed' WHERE worker='elsewhere'").run(new Date(f.at()).toISOString());
  const row = entry(f.store.status(), 'fern');
  assert.equal(row.late, false);
  assert.equal(row.longest_wait_ms, null);
});

test('a job without a record of its wait is counted and never called late', t => {
  const f = fixture(t);
  f.pickups('fern', 2, 30);
  f.submit('no-record', 'fern');
  f.advance(60);
  f.store.db.prepare("DELETE FROM pickup_deadlines WHERE request_id='no-record'").run();
  const row = entry(f.store.status(), 'fern');
  assert.equal(row.waiting, 1);
  assert.equal(row.longest_wait_ms, null);
  assert.equal(row.late, false);
});

test('a damaged connection record of the worker calls nothing late and does not cost the status', t => {
  const f = fixture(t);
  f.pickups('fern', 2, 30);
  f.submit('damaged', 'fern');
  f.advance(60);
  assert.equal(entry(f.store.status(), 'fern').late, true);
  f.store.lostWakeChannel = () => { throw new Error('inert damage'); };
  f.store.signalPollSubject = () => null;
  assert.equal(entry(f.store.status(), 'fern').late, false);
});

test('a worker that comes twice a day is not late between its visits', t => {
  const f = fixture(t);
  f.pickups('fern', 1, 30);
  f.pauses('fern', 720, 26);
  assert.equal(namedWaitUsual(f.store.db, 'fern', f.at(), Array(30).fill(MIN)).usual_ms, 720 * MIN);
  // Two absences of six days between hourly visits do not make six days usual.
  f.pickups('muse', 1, 30);
  f.pauses('muse', 60, 10);
  const insert = f.store.db.prepare('INSERT INTO worker_pauses(worker,started_minute,minutes) VALUES(?,?,?)');
  for (const days of [13, 7]) insert.run('muse', Math.floor(f.at() / MIN) - days * 1440, 6 * 1440);
  assert.equal(namedWaitUsual(f.store.db, 'muse', f.at(), Array(30).fill(MIN)).usual_ms, 1440 * MIN);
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
