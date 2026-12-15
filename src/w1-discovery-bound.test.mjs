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

test('W1-12: the queued positions of a domain never exceed the settlement capacity, and discovery reports that bound as N', t => {
  withW1(t, true);
  const f = fixture(t, 3);
  for (const id of ['q1', 'q2', 'q3']) f.submit(f.store, id);
  assert.equal(code(() => f.submit(f.store, 'q4')), 'settlement_capacity_full', 'the next submit past N is refused');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM assignments WHERE status='queued'").get().n, 3);
  const d = domain(f.store);
  assert.ok(d.queued <= 3);
  assert.deepEqual({ qualified: d.discovery.qualified, state: d.discovery.state, n: d.discovery.n, n_source: d.discovery.n_source, capacity: d.discovery.capacity },
    { qualified: true, state: 'discovery_qualified', n: 3, n_source: W1_DISCOVERY_N_SOURCE, capacity: 3 });
  // Each pass completes in at most ceil(N/M) x ceil(M/S) progressing slices; a target just beyond H waits for the rest of the pass and one more.
  assert.equal(d.discovery.max_slices_per_pass, Math.ceil(3 / d.discovery.window_m) * Math.ceil(d.discovery.window_m / d.discovery.min_slice_s));
  assert.equal(d.discovery.max_slices_to_target, 2 * d.discovery.max_slices_per_pass);
});

test('W1-12: a capacity cut below the queue reports unqualified (queued_exceeds_capacity) and never inflates N', t => {
  withW1(t, true);
  const f = fixture(t, 3);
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
  // Once the queue is back within the capacity the same domain qualifies again, with N = the capacity exactly.
  cut.cancel('q3');
  assert.equal(domain(cut).queued, 2);
  assert.equal(domain(cut).discovery.qualified, true);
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
test('W1-12: with the go-live switch off the discovery report is unqualified (w1_not_live); with it on and a readable cap it qualifies', t => {
  const f = fixture(t, 3);
  f.submit(f.store, 'q1');
  withW1(t, false);
  const off = domain(f.store).discovery;
  assert.deepEqual({ qualified: off.qualified, state: off.state, reason_code: off.reason_code, n: off.n }, { qualified: false, state: 'discovery_unqualified', reason_code: 'w1_not_live', n: undefined });
  withW1(t, true);
  const on = domain(f.store).discovery;
  assert.deepEqual({ qualified: on.qualified, state: on.state, n: on.n }, { qualified: true, state: 'discovery_qualified', n: 3 });
  assert.equal(w1DiscoveryQualification({ capacity: 3, live: false }).qualified, false);
});

// Review 5 P2-1: the test above sets the switch twice; the file's ambient value must be back after it.
test('the switch is restored to the value the file started with after a test that set it twice', () => {
  assert.equal(process.env.DALAN_W1_LIVE, AMBIENT_W1);
});

// Review 3 P2-2: work-order admission (PullQueue.submit) reserves no settlement envelope and `queued` counts assignments only, so a
// pull domain cannot prove N. It reports unqualified; no admission cap is added.
test('W1-12: a pull (work-order) domain reports discovery_unqualified (pull_orders_unbounded) while an ordinary domain qualifies with N = capacity', t => {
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
  assert.deepEqual({ q: ordinary.discovery.qualified, n: ordinary.discovery.n, capacity: ordinary.discovery.capacity }, { q: true, n: 3, capacity: 3 });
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
