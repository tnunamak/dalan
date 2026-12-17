// W1-01, W1-02, W1-04 (audit ruling 12-15 R1): the tenant condition. With one enrolled tenant behaviour is as today; with two
// or more, every fresh grant and pool admission is refused with the typed tenant_partitions_unbuilt, failing closed. Held work
// (an exact retry of a charged seat) is not a fresh grant and still works.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { enrolledTenants, TENANT_PARTITIONS_UNBUILT } from './w1-tenants.mjs';

process.env.DOT_BRIDGE_RESUME_IDLE_MS = '0';
const subject = 'local-principal', worker = 'dot', claimant = 'w1-tenants';
const start = Date.parse('2026-12-14T00:00:00Z');
const limits = { intervalMs: 600000, maxCount: 3, silenceMs: 1200000, leaseMs: 3600000, laneCapacity: 10 };
const withSwitch = (value, run) => {
  const before = process.env.DALAN_W1_LIVE;
  if (value === null) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = value;
  try { return run(); } finally { if (before === undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = before; }
};

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dalan-w1-tenants-'));
  const store = new Store(path.join(root, 'store.db'), { now: () => start, random: () => 0.5, capacity: 10, limits });
  t.after(() => { if (store.db.isOpen) store.db.close(); rmSync(root, { recursive: true, force: true }); });
  return store;
}
const submit = (store, id) => store.submit({ schema_version: 1, request_id: id, brief: `tenants ${id}`, inputs: [], expected_output: 'Result', execution_scope: 'read-only' },
  { mode: 'none' }, null, 'owner');
const claim = (store, id, acquisition = null) => store.claim(id, claimant, subject, store.capacity, null, worker, acquisition);
const charges = store => store.db.prepare("SELECT count(*) n FROM claims WHERE state='active'").get().n;
const pointers = store => store.db.prepare('SELECT domain,next_index,generation FROM w1_domain_pointer').all();
// What a future enrollment path (or a raw witnessed write) leaves behind: a second tenant row in the pool.
const enrollSecondTenant = store => store.withPoolWitness(() => store.db.prepare('INSERT INTO w1_tenants(pool,tenant,cap_c,generation) VALUES(?,?,NULL,1)').run(worker, 'tenant-b'));
const refusal = (run, code) => { try { run(); } catch (error) { assert.equal(error.code, code, error.message); return JSON.parse(error.message); } assert.fail(`expected ${code}`); };

test('one enrolled tenant: grants are as today and the pool shows one tenant', t => withSwitch('1', () => {
  const store = fixture(t);
  submit(store, 'one-1');
  assert.deepEqual(enrolledTenants(store), ['owner']);
  assert.equal(claim(store, 'one-1').duplicate, false);
  assert.equal(store.pools().pools.find(p => p.pool === worker).enrolled_tenants, 1);
  assert.equal(store.pools().pools.find(p => p.pool === worker).tenant_partitions_unbuilt, false);
}));

test('two enrolled tenants: a fresh grant is refused tenant_partitions_unbuilt, nothing is charged, no position is consumed', t => withSwitch('1', () => {
  const store = fixture(t);
  submit(store, 'two-1'); submit(store, 'two-2');
  enrollSecondTenant(store);
  const before = pointers(store);
  const sequence = store.db.prepare('SELECT service_sequence s FROM assignments WHERE request_id=?').get('two-1').s;
  const body = refusal(() => claim(store, 'two-1'), TENANT_PARTITIONS_UNBUILT);
  assert.equal(body.enrolled_tenants, 2);
  assert.deepEqual(body.tenants, ['owner', 'tenant-b']);
  assert.equal(charges(store), 0, 'nothing was charged');
  assert.deepEqual(pointers(store), before, 'the pointer did not move');
  assert.equal(store.db.prepare('SELECT service_sequence s FROM assignments WHERE request_id=?').get('two-1').s, sequence, 'the queue position is kept');
  assert.equal(store.db.prepare("SELECT status FROM assignments WHERE request_id='two-1'").get().status, 'queued');
  // The listing advice never invites a claim the gate would refuse.
  assert.equal(store.freeLanes(subject, worker), 0);
  assert.equal(store.pools().pools.find(p => p.pool === worker).tenant_partitions_unbuilt, true);
}));

test('two enrolled tenants: held work is not a fresh grant (an exact retry of a charged seat still works)', t => withSwitch('1', () => {
  const store = fixture(t);
  submit(store, 'held-1');
  const granted = claim(store, 'held-1', 'acq-held');
  enrollSecondTenant(store);
  const retry = claim(store, 'held-1', 'acq-held');
  assert.equal(retry.duplicate, true);
  assert.equal(retry.claim_id, granted.claim_id);
  assert.equal(charges(store), 1);
}));

test('a batch poll with two enrolled tenants grants nothing', async t => {
  await withSwitch('1', async () => {
    const store = fixture(t);
    submit(store, 'batch-1');
    enrollSecondTenant(store);
    const room = store.batchClaimRoom(subject, worker, 10, store.capacity);
    assert.equal(room.available, 0, 'the advice offers no seat');
    assert.equal(charges(store), 0);
  });
});

test('with the W1 switch off a second tenant still refuses a fresh grant (M-410: enforced regardless of the switch)', t => withSwitch(null, () => {
  const store = fixture(t);
  submit(store, 'off-1');
  enrollSecondTenant(store);
  const body = refusal(() => claim(store, 'off-1'), TENANT_PARTITIONS_UNBUILT);
  assert.equal(body.enrolled_tenants, 2);
  assert.equal(charges(store), 0, 'nothing was charged');
  assert.equal(store.freeLanes(subject, worker), 0, 'the advice offers no seat switch-off either');
}));

test('with the W1 switch off held work is still exempt from the tenant gate', t => withSwitch(null, () => {
  const store = fixture(t);
  submit(store, 'off-held-1');
  const granted = claim(store, 'off-held-1', 'acq-off-held');
  enrollSecondTenant(store);
  const retry = claim(store, 'off-held-1', 'acq-off-held');
  assert.equal(retry.duplicate, true);
  assert.equal(retry.claim_id, granted.claim_id);
}));

test('the recorded tenant count alone fails closed, even with no second tenant row (M-410)', t => withSwitch(null, () => {
  const store = fixture(t);
  submit(store, 'recorded-1');
  // What a future enrollment path records in w1_pools before/without a second w1_tenants row.
  store.withPoolWitness(() => store.db.prepare('UPDATE w1_pools SET enrolled_tenants=2,generation=generation+1 WHERE pool=?').run(worker));
  assert.deepEqual(enrolledTenants(store), ['owner'], 'only one tenant row exists');
  const body = refusal(() => claim(store, 'recorded-1'), TENANT_PARTITIONS_UNBUILT);
  assert.equal(body.enrolled_tenants, 2, 'the refusal reports the recorded count');
  assert.equal(store.pools().pools.find(p => p.pool === worker).enrolled_tenants, 2, 'the pool view reports the recorded count');
  assert.equal(store.pools().pools.find(p => p.pool === worker).tenant_partitions_unbuilt, true);
  assert.equal(store.freeLanes(subject, worker), 0);
}));

// R-057 (v3:212, Amendment 1 item 4): only a same-epoch held resume is exempt. A charged request whose lease expired and that
// would take a new epoch is a fresh grant, so with two tenants the tenant gate refuses it before any other check.
test('two enrolled tenants: a charged request whose lease expired is a fresh grant, not a held resume (R-057)', t => withSwitch('1', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dalan-w1-tenants-'));
  const clock = { now: start };
  const store = new Store(path.join(root, 'store.db'), { now: () => clock.now, random: () => 0.5, capacity: 10, limits });
  t.after(() => { if (store.db.isOpen) store.db.close(); rmSync(root, { recursive: true, force: true }); });
  store.fenceRefusal = () => 'native_protocol_job'; // the expiry holds the run (stop unproved): it stays charged
  submit(store, 'expired-1');
  claim(store, 'expired-1', 'acq-expired');
  enrollSecondTenant(store);
  claim(store, 'expired-1', 'acq-expired'); // live lease: held resume, still exempt
  clock.now += 2 * 3600000;
  assert.deepEqual(store.sweepStaleLeases().held, ['expired-1']);
  assert.equal(store.db.prepare("SELECT count(*) n FROM stop_unproved_holds WHERE resolved_at IS NULL").get().n, 1, 'the run is held and charged');
  const body = refusal(() => claim(store, 'expired-1', 'acq-expired-2'), TENANT_PARTITIONS_UNBUILT);
  assert.equal(body.enrolled_tenants, 2);
}));
