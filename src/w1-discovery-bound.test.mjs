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
process.env.DALAN_W1_LIVE = '1'; // asserts W1 reporting (the W1 go-live switch, src/w1-chooser.mjs w1Live)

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

test('W1-12: a capacity cut below the queue never lowers N below the positions the domain holds', t => {
  const f = fixture(t, 3);
  for (const id of ['q1', 'q2', 'q3']) f.submit(f.store, id);
  f.store.db.close();
  const cut = f.open(2); // v3 W4.1: a cap cut discards nothing
  assert.equal(code(() => f.submit(cut, 'q4')), 'settlement_capacity_full');
  const d = domain(cut);
  assert.equal(d.queued, 3);
  assert.equal(d.discovery.capacity, 2);
  assert.equal(d.discovery.n, 3, 'N covers what is queued now');
});

test('W1-12: with no readable capacity the profile reports discovery_unqualified and makes no bounded claim', t => {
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
