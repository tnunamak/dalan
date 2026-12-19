// W1-12 (audit ruling 12-15 R2, refined: the standing W4 admission cap is the settlement capacity; max_queued is per-submit only).
// v3 W1.1: "A qualified profile must prove a finite upper bound N on authorized outstanding positions at a high-water ... otherwise
// report discovery unqualified." Every queued job holds one open settlement envelope, reserved in its submit transaction; the next
// submit past the capacity is refused settlement_capacity_full, so the queued positions of a domain never exceed it.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { W1_DISCOVERY_N_SOURCE, w1DiscoveryQualification } from './w1-chooser.mjs';
// The go-live switch is read at call time (w1Live), so each test sets it for itself and restores it after: never at load.
// Every test restores the value the file was started with, so a test that sets the switch twice cannot leave it changed.
const AMBIENT_W1 = process.env.DALAN_W1_LIVE;
function withW1(t, on) {
  if (on) process.env.DALAN_W1_LIVE = '1'; else delete process.env.DALAN_W1_LIVE;
  t.after(() => { if (AMBIENT_W1 === undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = AMBIENT_W1; });
}

const start = Date.parse('2026-12-15T00:00:00Z');
function fixture(t, capacity = 3) {
  const root = mkdtempSync(path.join(os.homedir(), '.tmp', 'dalan-w1-bound-'));
  const file = path.join(root, 'store.db');
  const stores = [];
  const open = cap => {
    const store = new Store(file, { now: () => start, random: () => 0.5, capacity: 8, limits: { leaseMs: 3600000, laneCapacity: 8 }, settlement: { capacity: cap } });
    stores.push(store);
    return store;
  };
  t.after(() => { for (const s of stores) if (s.db.isOpen) s.db.close(); rmSync(root, { recursive: true, force: true }); });
  const submit = (store, id) => store.submit({ schema_version: 1, request_id: id, brief: `bound ${id}`, inputs: [], expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner');
  return { open, submit, store: open(capacity) };
}
const domain = store => store.w1AllocationStatus().domains.find(d => d.pool === 'dot');
const code = fn => { try { fn(); return 'ok'; } catch (error) { return error.code ?? error.message; } };

test('W1-12: the queued positions of a domain never exceed the settlement capacity, and discovery reports N without promising a slice bound', t => {
  withW1(t, true);
  const f = fixture(t, 9); // M-514: each admitted job holds 3 units (itself plus 2 reserved transition slots), so 3 jobs fill 9
  for (const id of ['q1', 'q2', 'q3']) f.submit(f.store, id);
  assert.equal(code(() => f.submit(f.store, 'q4')), 'settlement_capacity_full', 'the next submit past N is refused');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM assignments WHERE status='queued'").get().n, 3);
  const d = domain(f.store);
  assert.ok(d.queued <= 9);
  assert.deepEqual({ qualified: d.discovery.qualified, state: d.discovery.state, n: d.discovery.n, n_source: d.discovery.n_source, capacity: d.discovery.capacity },
    { qualified: false, state: 'discovery_unqualified', n: 9, n_source: W1_DISCOVERY_N_SOURCE, capacity: 9 });
  assert.equal(d.discovery.reason_code, 'cursor_progress_unproved');
  assert.equal(d.discovery.max_slices_per_pass, undefined);
  assert.equal(d.discovery.max_slices_to_target, undefined);
});

test('W1-12: a capacity cut below the queue reports unqualified (queued_exceeds_capacity) and never inflates N', t => {
  withW1(t, true);
  const f = fixture(t, 9); // M-514: 3 jobs fill 9 units
  for (const id of ['q1', 'q2', 'q3']) f.submit(f.store, id);
  f.store.db.close();
  const cut = f.open(2); // v3 W4.1: a cap cut discards nothing
  assert.equal(code(() => f.submit(cut, 'q4')), 'settlement_capacity_full');
  const d = domain(cut);
  assert.equal(d.queued, 3);
  assert.equal(d.discovery.capacity, 2);
  assert.equal(d.discovery.qualified, false, 'N = capacity does not bound the 3 queued positions, so no bound is claimed');
  assert.equal(d.discovery.state, 'discovery_unqualified');
  assert.equal(d.discovery.reason_code, 'queued_exceeds_capacity');
  assert.equal(d.discovery.n, undefined, 'N is not inflated to the queue');
  // Back within capacity, the same domain proves N again, but not monotonic discovery.
  cut.cancel('q3');
  assert.equal(domain(cut).queued, 2);
  assert.equal(domain(cut).discovery.reason_code, 'cursor_progress_unproved');
  assert.equal(domain(cut).discovery.n, 2);
});

test('W1-12: with no readable capacity the profile reports discovery_unqualified and makes no bounded claim', t => {
  withW1(t, true);
  const f = fixture(t, 3);
  f.submit(f.store, 'q1');
  f.store.settlement = { status: () => ({}) };
  const d = domain(f.store);
  assert.equal(d.discovery.qualified, false);
  assert.equal(d.discovery.state, 'discovery_unqualified');
  assert.equal(d.discovery.n, undefined);
  assert.equal(d.discovery.max_slices_per_pass, undefined);
  assert.deepEqual(w1DiscoveryQualification({ capacity: null }).state, 'discovery_unqualified');
  assert.deepEqual(w1DiscoveryQualification({ capacity: 0 }).qualified, false);
});

// Review 3 P2-1: with the go-live switch off no chooser runs and no bounded scan is enforced, so /status must not promise one.
test('W1-12: with the go-live switch off the discovery report is unqualified (w1_not_live); with it on a readable cap only bounds positions', t => {
  const f = fixture(t, 3);
  f.submit(f.store, 'q1');
  withW1(t, false);
  const off = domain(f.store).discovery;
  assert.deepEqual({ qualified: off.qualified, state: off.state, reason_code: off.reason_code, n: off.n }, { qualified: false, state: 'discovery_unqualified', reason_code: 'w1_not_live', n: undefined });
  withW1(t, true);
  const on = domain(f.store).discovery;
  assert.deepEqual({ qualified: on.qualified, state: on.state, n: on.n }, { qualified: false, state: 'discovery_unqualified', n: 3 });
  assert.equal(w1DiscoveryQualification({ capacity: 3, live: false }).qualified, false);
});

// Review 5 P2-1: the test above sets the switch twice; the file's ambient value must be back after it.
test('the switch is restored to the value the file started with after a test that set it twice', () => {
  assert.equal(process.env.DALAN_W1_LIVE, AMBIENT_W1);
});

// Review 3 P2-2: work-order admission (PullQueue.submit) reserves no settlement envelope and `queued` counts assignments only, so a
// pull domain cannot prove N. It reports unqualified; no admission cap is added.
test('W1-12: a pull (work-order) domain reports discovery_unqualified (pull_orders_unbounded) while an ordinary domain reports finite N = capacity', t => {
  withW1(t, true);
  const f = fixture(t, 3);
  f.submit(f.store, 'q1');
  const pull = f.store.w1PullDomain('dot', 'worker');
  f.store.db.prepare('INSERT INTO w1_domain_pointer(domain,next_index,generation) VALUES(?,0,1)').run(pull);
  const domains = f.store.w1AllocationStatus().domains;
  const pulled = domains.find(d => JSON.stringify([d.pool, d.profile]) === pull);
  const ordinary = domains.find(d => JSON.stringify([d.pool, d.profile]) !== pull && d.pool === 'dot');
  assert.ok(pulled && ordinary, 'both domains are reported');
  assert.deepEqual({ q: pulled.discovery.qualified, state: pulled.discovery.state, reason_code: pulled.discovery.reason_code, n: pulled.discovery.n },
    { q: false, state: 'discovery_unqualified', reason_code: 'pull_orders_unbounded', n: undefined });
  assert.deepEqual({ q: ordinary.discovery.qualified, n: ordinary.discovery.n, capacity: ordinary.discovery.capacity }, { q: false, n: 3, capacity: 3 });
});

// P3-2: /status reads the settlement once; the report reuses the snapshot it is handed.
test('W1-12: w1AllocationStatus reuses a settlement snapshot instead of reading the settlement again', t => {
  withW1(t, true);
  const f = fixture(t, 3);
  f.submit(f.store, 'q1');
  let reads = 0;
  const real = f.store.settlement.status.bind(f.store.settlement);
  f.store.settlement.status = () => { reads++; return real(); };
  const d = f.store.w1AllocationStatus({ settlement: { capacity: 5 } }).domains.find(x => x.pool === 'dot');
  assert.equal(reads, 0, 'the handed snapshot is used');
  assert.equal(d.discovery.n, 5);
  f.store.w1AllocationStatus();
  assert.equal(reads, 1, 'without one it reads the settlement itself');
});

// M-166/M-167 (fw-W1-5b): a persisted discovery pass keeps its high-water when a found head goes
// stale, and its candidates are not trusted under another route's selectable rules. Driven directly
// through w1DiscoverInTransaction with in-memory sources; the w1_scan row is the persisted pass.
function discoverFixture(t, scan) {
  const f = fixture(t, 3);
  const key = JSON.stringify(['dot', 'p_test']);
  f.store.db.prepare('INSERT INTO w1_scan(domain,high_water,cursor,best_h,best_l,slices,pass_started_at) VALUES(?,?,?,?,?,?,?)')
    .run(key, scan.high_water, scan.cursor, scan.best_h ?? null, scan.best_l ?? null, 1, scan.pass_started_at);
  return { store: f.store, key };
}
const row = (request_id, service_sequence, priority = 'normal') => ({ request_id, service_sequence, priority });

test('M-166: a stale found head rescans inside the same high-water instead of capturing a new one', t => {
  const { store, key } = discoverFixture(t, { high_water: 5000, cursor: 2100, best_l: 'stale-l', pass_started_at: '2026-12-15T00:00:00.000Z#route:single' });
  const rows = [row('early-l', 100, 'background'), row('stale-l', 2100, 'background'), row('arrival', 5100, 'background')];
  const pages = [];
  const found = store.w1DiscoverInTransaction(key, 3, { // pointer 3: the ring class is L
    one: id => rows.find(r => r.request_id === id) ?? null,
    page: (after, high, limit) => { pages.push([after, high]); return rows.filter(r => r.service_sequence > after && r.service_sequence <= high).slice(0, limit); },
    highWater: () => 5200,
    selectable: r => r.request_id !== 'stale-l',
    routeKey: 'single',
  });
  assert.equal(found.best.L.request_id, 'early-l', 'the rescan finds the next selectable L head in the prefix');
  assert.ok(pages.length > 0 && pages.every(([, high]) => high === 5000), 'no page reads past the persisted high-water; the arrival at 5100 does not join the pass');
});

test('M-167: a pass persisted under one route is rescanned, not trusted, under another route', t => {
  const { store, key } = discoverFixture(t, { high_water: 5000, cursor: 2100, best_h: 'newer-y', pass_started_at: '2026-12-15T00:00:00.000Z#route:single+handoff' });
  // Under the handoff route older-x was excluded and newer-y was persisted as the H head; on the
  // ordinary route older-x is selectable and must be served first.
  const rows = [row('older-x', 100), row('newer-y', 2000)];
  const found = store.w1DiscoverInTransaction(key, 0, {
    one: id => rows.find(r => r.request_id === id) ?? null,
    page: (after, high, limit) => rows.filter(r => r.service_sequence > after && r.service_sequence <= high).slice(0, limit),
    highWater: () => 5200,
    selectable: () => true,
    routeKey: 'single',
  });
  assert.equal(found.best.H.request_id, 'older-x', 'the ordinary route rescans the prefix instead of granting the handoff route head');
});

// A cached result is a service position, not a durable right attached to a request ID.
// If that ID reenters at the tail after restart, it cannot escape the successor scan.
test('P2-4: reopening does not let a cached request migrate beyond its pass high-water', t => {
  const f = fixture(t);
  const key = JSON.stringify(['dot', 'fixture-tail-reentry']);
  let store = f.store;
  let rows = [row('retry', 1, 'background'), row('blocked-2', 2), row('blocked-3', 3)];
  const pages = [];
  const discover = () => store.transaction(() => store.w1DiscoverInTransaction(key, 0, {
    one: id => rows.find(r => r.request_id === id) ?? null,
    page: (after, high, limit) => {
      pages.push([after, high]);
      return rows.filter(r => r.service_sequence > after && r.service_sequence <= high).slice(0, limit);
    },
    highWater: () => rows.at(-1).service_sequence,
    selectable: r => !r.request_id.startsWith('blocked-'),
    routeKey: 'single',
  }));
  const snapshot = () => ({ ...store.db.prepare('SELECT high_water,cursor,best_l,slices FROM w1_scan WHERE domain=?').get(key) });
  store.w1Discovery = { window: 1, slicesPerCall: 1 };
  assert.deepEqual(discover(), { w1_scan: { high_water: 3, cursor: 1 } });
  const before = { high_water: 3, cursor: 1, best_l: 'retry', slices: 1 };
  assert.deepEqual(snapshot(), before);
  store.db.close();
  store = f.open(3);
  store.w1Discovery = { window: 1, slicesPerCall: 1 };
  assert.deepEqual(snapshot(), before);
  // Position count is bounded, but the implementation can rewind when a cached
  // head moves. Do not advertise a wall on the number of progressing slices.
  withW1(t, true);
  const d = store.w1AllocationStatus().domains.find(x => x.profile === 'fixture-tail-reentry');
  assert.deepEqual([d.discovery.state, d.discovery.reason_code], ['discovery_unqualified', 'cursor_progress_unproved']);
  assert.equal(d.discovery.n, 3, 'the finite position count is still useful and remains proved');
  assert.equal(d.discovery.max_slices_per_pass, undefined);
  assert.equal(d.discovery.max_slices_to_target, undefined);
  // The other old positions disappeared; their empty page still covers the old boundary.
  rows = [row('new-H', 4), row('retry', 5, 'background')];
  let result;
  do {
    result = discover();
    assert.ok(pages.length < 10, 'discovery must not keep rescanning the first cohort');
    if (result.w1_scan) assert.ok(result.w1_scan.cursor <= result.w1_scan.high_water);
  } while (result.w1_scan);
  assert.deepEqual(pages.map(([, high]) => high), [3, 3, 5],
    'an empty page exhausts the old cohort exactly once before reading the successor');
  assert.equal(result.best.H?.request_id, 'new-H');
  assert.equal(result.best.L, null, 'the retry was not selected from its obsolete position');
});

test('a cached head requeued past the high-water cannot hide its older fallback', t => {
  const { store, key } = discoverFixture(t, {
    high_water: 3, cursor: 2, best_l: 'retry', pass_started_at: '2026-12-15T00:00:00.000Z#route:single',
  });
  // The pass cached retry at sequence 1 and skipped checking fallback at
  // sequence 2. Retry is now sequence 4 and cannot stand in for its old spot.
  const rows = [row('fallback', 2, 'background'), row('blocked-h', 3), row('retry', 4, 'background')];
  const pages = [];
  const found = store.transaction(() => store.w1DiscoverInTransaction(key, 0, {
    one: id => rows.find(r => r.request_id === id) ?? null,
    page: (after, high, limit) => {
      pages.push([after, high]);
      return rows.filter(r => r.service_sequence > after && r.service_sequence <= high).slice(0, limit);
    },
    highWater: () => 4,
    selectable: r => r.request_id !== 'blocked-h',
    routeKey: 'single',
  }));
  assert.deepEqual(pages, [[0, 3]], 'the current correct choice requires revisiting the already scanned prefix');
  assert.equal(found.best.H, null);
  assert.equal(found.best.L?.request_id, 'fallback');
});
