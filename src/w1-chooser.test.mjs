// W1.1 transactional chooser on the product Store (docs/design/target-architecture-v3.md W1.1):
// service sequence FIFO, one persisted H,H,H,L pointer per domain, typed allocation_order,
// a persisted discovery pass and held resume outside the chooser.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { admissionConsumer, UNNAMED_LEGACY } from './consumer.mjs';
import { withConsumer } from './test-support/fixture-consumer.mjs';
import { pollGeneration } from './w4-returning-poll.mjs';
import * as chooser from './w1-chooser.mjs';
import { W1_SERVICE_RING, W1_PRIORITY_CLASS, W1_LEGACY_ADMISSION_CUTOVER_RELEASE, w1ClassCompare, w1Domain, w1LegacyAdmissionClosed, w1Status } from './w1-chooser.mjs';
import { W1_LEGACY_CLAIMS_COUNT_AGAINST_K } from './w1-pool.mjs';
process.env.DALAN_W1_LIVE = '1'; // asserts W1 order or caps (the W1 go-live switch, src/w1-chooser.mjs w1Live)

process.env.DOT_BRIDGE_RESUME_IDLE_MS = '0';
test('M-006: status reports W1 order and caps not enforced while the switch is off', t => {
  const before = process.env.DALAN_W1_LIVE;
  t.after(() => { if (before === undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = before; });
  delete process.env.DALAN_W1_LIVE;
  assert.deepEqual(w1Status(), { live: false, enforced: false, notice: 'W1 order and caps are not enforced (DALAN_W1_LIVE is not 1)' });
  process.env.DALAN_W1_LIVE = '1';
  assert.deepEqual(w1Status(), { live: true, enforced: true, notice: null });
});
const subject = 'local-principal', worker = 'dot', claimant = 'w1-fixture';
const start = Date.parse('2026-12-14T00:00:00Z');
const limits = { intervalMs: 600000, maxCount: 3, silenceMs: 1200000, leaseMs: 3600000, laneCapacity: 10 };

function fixture(t, options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dalan-w1-chooser-'));
  const file = path.join(root, 'store.db');
  let now = start;
  const stores = [];
  const open = (more = {}) => {
    const store = new Store(file, { now: () => now, random: () => 0.5, capacity: 10, limits, ...options, ...more });
    stores.push(store);
    return store;
  };
  t.after(() => {
    for (const store of stores) if (store.db.isOpen) store.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { open, tick: (ms = 1000) => { now += ms; } };
}
// A job admitted before the cutover with no consumer: stored unnamed-legacy on purpose (the test runner names null ones).
const submitLegacy = (store, id) => store.submit(...withConsumer(Store, [{ schema_version: 1, request_id: id, brief: `W1 chooser ${id}`, inputs: [],
  expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner'], UNNAMED_LEGACY));
function submit(store, id, priority = 'normal') {
  store.submit({ schema_version: 1, request_id: id, brief: `W1 chooser ${id}`, inputs: [], expected_output: 'Result', execution_scope: 'read-only' },
    { mode: 'none' }, null, 'owner', false, null, priority);
}
const claim = (store, id, acquisition = null) => store.claim(id, claimant, subject, store.capacity, null, worker, acquisition);
const head = store => store.listPending(worker).find(item => item.kind === 'assignment' && !item.blocked)?.request_id;
const row = (store, id) => store.db.prepare('SELECT status,service_sequence,created_at FROM assignments WHERE request_id=?').get(id);
const pointers = store => store.db.prepare('SELECT domain,next_index,generation FROM w1_domain_pointer ORDER BY domain').all();
const charges = store => store.db.prepare("SELECT count(*) n FROM claims WHERE state='active'").get().n;
const domainKey = store => w1Domain(store.db.prepare("SELECT target_worker,execution,required_capabilities FROM assignments LIMIT 1").get()).key;
const free = (store, id) => store.transaction(() => store.cancelInTransaction(id, 'fixture frees the lane'));
// The release just before the legacy cutover and the cutover itself, so moving the constant moves these tests with it.
const CUTOVER = W1_LEGACY_ADMISSION_CUTOVER_RELEASE;
const BEFORE_CUTOVER = (([major, minor, patch]) => `${major}.${minor}.${patch - 1}`)(CUTOVER.split('.').map(Number));
const classOf = id => id.startsWith('L') ? 'L' : 'H';

test('constants are the amendment names', () => {
  assert.deepEqual(W1_SERVICE_RING, ['H', 'H', 'H', 'L']);
  assert.deepEqual(W1_PRIORITY_CLASS, { normal: 'H', background: 'L' });
  // M-403: one definition of the legacy-claims rule, in the pool module that counts against K.
  assert.equal(W1_LEGACY_CLAIMS_COUNT_AGAINST_K, true);
  assert.equal('W1_LEGACY_CLAIMS_COUNT_AGAINST_K' in chooser, false, 'the chooser does not redefine the pool constant');
});

test('a row with no service sequence lists after numbered rows, never first (M-403)', () => {
  const rows = [
    { request_id: 'A-null', service_sequence: null },
    { request_id: 'B-two', service_sequence: 2 },
    { request_id: 'C-one', service_sequence: 1 },
    { request_id: 'D-null', service_sequence: null },
  ];
  assert.deepEqual(rows.sort(w1ClassCompare()).map(row => row.request_id), ['C-one', 'B-two', 'A-null', 'D-null']);
});

test('with both classes queued, grants follow H,H,H,L then H,H; listing and batch agree', t => {
  const { open, tick } = fixture(t);
  const store = open();
  // Interleave arrivals so FIFO alone would alternate classes.
  for (const id of ['H1', 'L1', 'H2', 'L2', 'H3', 'L3', 'H4', 'H5']) { submit(store, id, id.startsWith('L') ? 'background' : 'normal'); tick(); }
  assert.deepEqual(store.ordinaryBatchReady(worker, 6).map(item => item.request_id), ['H1', 'H2', 'H3', 'L1', 'H4', 'H5'],
    'batch planning uses the same chooser order');
  const served = [];
  for (let i = 0; i < 6; i++) {
    const id = head(store);
    assert.equal(claim(store, id).request_id, id);
    served.push(id);
  }
  assert.deepEqual(served, ['H1', 'H2', 'H3', 'L1', 'H4', 'H5']);
  assert.deepEqual(served.map(classOf), ['H', 'H', 'H', 'L', 'H', 'H']);
  assert.deepEqual(pointers(store).map(p => [p.next_index, p.generation]), [[2, 6]]);
});

test('with only L queued, L is served and the pointer advances past the L position', t => {
  const { open, tick } = fixture(t);
  const store = open();
  submit(store, 'H1'); tick(); submit(store, 'L1', 'background'); tick();
  claim(store, 'H1');
  assert.deepEqual(pointers(store).map(p => p.next_index), [1]);
  assert.equal(head(store), 'L1');
  claim(store, 'L1');
  assert.deepEqual(pointers(store).map(p => [p.next_index, p.generation]), [[0, 2]], 'served at ring index 3, stored (3 + 1) mod 4');
});

test('an exact-ID claim of a non-head returns allocation_order and moves nothing', t => {
  const { open, tick } = fixture(t);
  const store = open();
  submit(store, 'H1'); tick(); submit(store, 'H2'); tick(); submit(store, 'L1', 'background'); tick();
  const before = row(store, 'H2');
  for (const id of ['H2', 'L1']) {
    assert.throws(() => claim(store, id), error => {
      const body = JSON.parse(error.message);
      assert.equal(body.error, 'allocation_order');
      assert.equal(error.code, 'allocation_order');
      assert.ok(!error.message.includes('H1'), 'the refusal does not disclose another request');
      return true;
    });
  }
  assert.deepEqual(pointers(store), []);
  assert.equal(charges(store), 0);
  assert.deepEqual(row(store, 'H2'), before, 'a refusal never consumes the queue position');
  assert.equal(claim(store, 'H1').request_id, 'H1');
});

test('a refused claim of the head (capability) moves nothing', t => {
  const { open, tick } = fixture(t);
  const store = open();
  store.db.exec("UPDATE assignments SET required_capabilities=NULL");
  submit(store, 'H1'); tick(); submit(store, 'H2'); tick();
  store.db.prepare("UPDATE assignments SET required_capabilities='[\"gpu\"]'").run();
  store.admitClaimCapabilities = () => { throw new Error('capability_refused: fixture worker lacks gpu'); };
  assert.throws(() => claim(store, 'H1'), /capability_refused/);
  assert.deepEqual(pointers(store), []);
  assert.equal(row(store, 'H1').status, 'queued');
  delete store.admitClaimCapabilities;
  claim(store, 'H1');
  assert.deepEqual(pointers(store).map(p => p.next_index), [1]);
});

test('a requeued granted item takes a new tail sequence but keeps created_at', t => {
  const { open, tick } = fixture(t);
  const store = open();
  submit(store, 'H1'); tick(); submit(store, 'H2'); tick(); submit(store, 'H3'); tick();
  const before = row(store, 'H1');
  claim(store, 'H1');
  store.abandon('H1', { reason: 'fixture requeue' });
  const after = row(store, 'H1');
  assert.equal(after.status, 'queued');
  assert.equal(after.created_at, before.created_at, 'original arrival stays visible');
  assert.ok(after.service_sequence > row(store, 'H3').service_sequence, 'retry joins behind waiting work');
  assert.deepEqual(store.listPending(worker).filter(item => item.kind === 'assignment').map(item => item.request_id), ['H2', 'H3', 'H1']);
});

test('held resume does not move the pointer even when the domain is full', t => {
  const { open, tick } = fixture(t, { capacity: 1 });
  const store = open();
  submit(store, 'H1'); tick(); submit(store, 'H2'); tick();
  const grant = claim(store, 'H1', 'acq-held');
  const pointer = pointers(store);
  const again = claim(store, 'H1', 'acq-held');
  assert.equal(again.duplicate, true);
  assert.equal(again.claim_id, grant.claim_id);
  assert.deepEqual(pointers(store), pointer, 'held work neither debits nor advances the pointer');
  assert.throws(() => claim(store, 'H2'), /capacity|claims/i, 'the domain is full for new work');
  assert.deepEqual(pointers(store), pointer);
});

test('caller_waiting orders no job: H stays FIFO by service sequence (Amendment 6 W1-10)', t => {
  const { open, tick } = fixture(t);
  const store = open();
  submit(store, 'H1'); tick(); submit(store, 'H2'); tick();
  store.db.prepare('UPDATE assignments SET caller_waiting=1 WHERE request_id=?').run('H2');
  assert.equal(head(store), 'H1');
  assert.throws(() => claim(store, 'H2'), error => error.code === 'allocation_order');
  assert.ok(claim(store, 'H1').claim_id);
});

for (const live of [false, true]) for (const surface of ['list_pending', 'admission forecast']) {
  test(`caller_waiting does not change cross-domain ${surface} (W1 ${live ? 'on' : 'off'})`, t => {
    const saved = process.env.DALAN_W1_LIVE;
    t.after(() => { if (saved === undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = saved; });
    if (live) process.env.DALAN_W1_LIVE = '1'; else delete process.env.DALAN_W1_LIVE;
    const { open, tick } = fixture(t);
    const store = open();
    submit(store, 'L-first', 'background');
    submit(store, 'H-older');
    submit(store, 'H-waiting');
    // Same timestamp forces rowid to break the tie across separate fairness domains.
    store.db.prepare("UPDATE assignments SET caller_waiting=1,required_capabilities=? WHERE request_id='H-waiting'").run('["fixture-profile"]');
    assert.notEqual(store.w1DomainOf(store.db.prepare("SELECT * FROM assignments WHERE request_id='H-older'").get()).key,
      store.w1DomainOf(store.db.prepare("SELECT * FROM assignments WHERE request_id='H-waiting'").get()).key);
    if (surface === 'list_pending') {
      const expected = ['H-older', 'H-waiting', 'L-first'];
      assert.deepEqual(store.listPending().map(row => row.request_id), expected);
      assert.deepEqual(store.queuedRows().map(row => row.request_id), expected);
      return;
    }
    assert.equal(store.admissionAnswer(worker, 'read-only', 'normal', { excludeIds: ['H-waiting'] }).ahead.count, 1);
    assert.equal(store.admissionAnswer(worker, 'read-only', 'normal', { excludeIds: ['H-older'] }).ahead.count, 0);
    tick();
    assert.equal(store.admissionAnswer(worker, 'read-only', 'normal', { callerWaiting: true }).ahead.count, 2);
  });
}

test('legacy admission ends at the contract-v1 cutover; a held legacy claim keeps its rights (Amendment 6 W1-19)', t => {
  assert.equal(W1_LEGACY_ADMISSION_CUTOVER_RELEASE, '0.9.84');
  assert.equal(w1LegacyAdmissionClosed('0.9.80'), false);
  assert.equal(w1LegacyAdmissionClosed('0.9.81'), false);
  assert.equal(w1LegacyAdmissionClosed('0.9.83'), false);
  assert.equal(w1LegacyAdmissionClosed('0.9.84'), true);
  assert.equal(w1LegacyAdmissionClosed('0.10.0'), true);
  // M-403: a prerelease of the cutover is before it; a prerelease past it, and build metadata, are not.
  assert.equal(w1LegacyAdmissionClosed('0.9.84-rc1'), false);
  assert.equal(w1LegacyAdmissionClosed('0.9.85-rc1'), true);
  assert.equal(w1LegacyAdmissionClosed('0.9.84+build.1'), true);
  const { open, tick } = fixture(t);
  const before = open({ release: BEFORE_CUTOVER });
  // submit names no consumer, so these rows are legacy (consumer unnamed-legacy).
  submitLegacy(before, 'H1'); tick(); submitLegacy(before, 'H2'); tick(); submitLegacy(before, 'H3'); tick();
  before.db.prepare("UPDATE assignments SET consumer='owner-digest' WHERE request_id='H3'").run();
  const held = claim(before, 'H1', 'acq-legacy');
  assert.ok(held.claim_id, 'before the cutover a legacy job is still granted');
  before.db.close();
  const after = open({ release: CUTOVER });
  const pointer = pointers(after);
  assert.throws(() => claim(after, 'H2'), error => {
    assert.equal(error.code, 'legacy_admission_closed');
    assert.equal(JSON.parse(error.message).cutover_release, CUTOVER);
    return true;
  });
  assert.deepEqual(pointers(after), pointer, 'a refused legacy claim moves nothing');
  assert.equal(row(after, 'H2').status, 'queued');
  const again = claim(after, 'H1', 'acq-legacy');
  assert.equal(again.duplicate, true, 'the held legacy claim resumes outside the chooser');
  assert.equal(again.claim_id, held.claim_id);
  assert.ok(claim(after, 'H3').claim_id, 'the stranded legacy job does not hide later eligible work');
});

// Amendment 6 W1-19 with Amendment 5 (v3 lines 61, 64, 69): after the contract-v1 cutover a held legacy claim keeps its
// rights with the W1 switch off or on. Its holder resumes it, and after its lease lapses it is resumed or taken over;
// only a queued legacy job, which holds nothing, gets no fresh grant, and a new submit with no consumer is refused.
const withW1 = (t, on) => {
  const before = process.env.DALAN_W1_LIVE;
  if (on) process.env.DALAN_W1_LIVE = '1'; else delete process.env.DALAN_W1_LIVE;
  t.after(() => { if (before === undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = before; });
};
for (const on of [false, true]) {
  test(`a held legacy claim stays held after the cutover and continues only by its holder or after stop proof (W1 ${on ? 'on' : 'off'})`, t => {
    withW1(t, on);
    const { open, tick } = fixture(t, { resumeIdleMs: 1 });
    const before = open({ release: BEFORE_CUTOVER });
    // submit names no consumer, so these rows are legacy (consumer unnamed-legacy).
    submitLegacy(before, 'H1'); tick(); submitLegacy(before, 'H2'); tick(); submitLegacy(before, 'Q1'); tick();
    const h1 = claim(before, 'H1', 'acq-h1'), h2 = claim(before, 'H2', 'acq-h2');
    before.db.close();
    const after = open({ release: CUTOVER });
    // Falsifier guard (v3 line 64): the queued legacy job gets no fresh grant.
    assert.throws(() => claim(after, 'Q1'), error => error.code === 'legacy_admission_closed');
    const again = claim(after, 'H1', 'acq-h1');
    assert.deepEqual([again.claim_id, again.duplicate], [h1.claim_id, true], 'the live holder continues');
    // Both leases lapse and the bridge's lease sweep runs: neither job is freed into the queue, where it could never start.
    tick(limits.leaseMs + 60000);
    const swept = after.sweepStaleLeases();
    assert.deepEqual(swept, []);
    assert.deepEqual([...swept.held].sort(), ['H1', 'H2']);
    for (const [id, c] of [['H1', h1], ['H2', h2]]) {
      assert.equal(row(after, id).status, 'claimed');
      assert.equal(after.stopUnprovedHold(id, c.claim_id).fence_refused, 'legacy_held_claim');
    }
    assert.deepEqual(after.sweepStaleLeases(), [], 'a later sweep does not free it either');
    // The holder comes back under its own claim and continues the same epoch.
    const back = claim(after, 'H1', 'acq-h1');
    assert.deepEqual([back.claim_id, back.epoch, back.duplicate], [h1.claim_id, h1.epoch, true]);
    // Without stop proof no new epoch starts: not a resume by the same credential, not another credential's takeover.
    const code = fn => { try { fn(); return 'granted'; } catch (error) { try { return JSON.parse(error.message).error; } catch { return error.message; } } };
    assert.equal(code(() => claim(after, 'H2', 'acq-h2-new')), 'stop_unproved');
    assert.equal(code(() => after.claim('H2', 'second-run', 'second-principal', after.capacity, null, worker, 'acq-take')), 'stop_unproved');
    // With stop proof the held claim may be resumed under a new epoch or taken over, with the switch off or on.
    after.transaction(() => after.resolveStopUnprovedInTransaction('H2', h2.claim_id, 'stop_proved', 'fixture: stop proved'));
    const resumed = claim(after, 'H2', 'acq-h2-resume');
    assert.ok(resumed.claim_id && resumed.resumed && resumed.epoch > h2.epoch, 'the same credential resumes it under a new epoch');
    tick(limits.leaseMs + 60000);
    after.sweepStaleLeases();
    const hold = after.stopUnprovedHold('H2', resumed.claim_id);
    assert.equal(hold?.fence_refused, 'legacy_held_claim', 'the resumed epoch is held again when its lease lapses');
    after.transaction(() => after.resolveStopUnprovedInTransaction('H2', resumed.claim_id, 'stop_proved', 'fixture: stop proved'));
    const taken = after.claim('H2', 'second-run', 'second-principal', after.capacity, null, worker, 'acq-take');
    assert.ok(taken.claim_id && taken.claim_id !== resumed.claim_id, 'another credential takes the stopped legacy claim over');
    assert.equal(row(after, 'Q1').status, 'queued');
    // Falsifier guard: a new contract-v1 submit with no consumer is refused at admission (the server's own check).
    assert.throws(() => admissionConsumer(undefined, 1, !w1LegacyAdmissionClosed(after.w1Release)), error => error.code === 'consumer_required');
  });
}

// M-399 (v3 Amendment 6 item 2 and falsifier, unconditional): even on a pre-cutover release a held legacy claim is
// never freed by the epoch_fenced_no_outside_effect basis; it leaves only by stop proof or retirement.
test('a held legacy claim is not freed by fencing on a pre-cutover release', t => {
  const { open, tick } = fixture(t, { resumeIdleMs: 1 });
  const store = open({ release: BEFORE_CUTOVER });
  assert.equal(w1LegacyAdmissionClosed(store.w1Release), false, 'pre-cutover release');
  submitLegacy(store, 'H1'); tick();
  const held = claim(store, 'H1', 'acq-legacy-pre-cutover');
  assert.ok(held.claim_id, 'before the cutover a legacy job is still granted');
  tick(limits.leaseMs + 60000);
  const swept = store.sweepStaleLeases();
  assert.deepEqual(swept, [], 'the fencing basis does not free a held legacy claim pre-cutover');
  assert.deepEqual([...swept.held], ['H1']);
  assert.equal(row(store, 'H1').status, 'claimed');
  assert.equal(store.stopUnprovedHold('H1', held.claim_id).fence_refused, 'legacy_held_claim');
  assert.deepEqual(store.sweepStaleLeases(), [], 'a later sweep does not free it either');
});

// v3 W1.1 with the switch off there is no chooser: the returning poll (list_pending and the wake check) only reads.
test('with the W1 switch off, the returning poll writes nothing for an idle claim', t => {
  withW1(t, false);
  const { open, tick } = fixture(t, { resumeIdleMs: 1 });
  const store = open();
  // Nothing else is queued, so hasWakeFor reaches the idle-claim check instead of answering from the queue.
  submit(store, 'H1'); tick();
  claim(store, 'H1', 'acq-h1');
  tick(limits.leaseMs + 60000);
  assert.equal(store.hasQueuedFor([worker]), false);
  assert.equal(store.idleClaims(worker).length, 1);
  const writes = [];
  const exec = store.db.exec.bind(store.db), prepare = store.db.prepare.bind(store.db);
  const record = sql => { if (/^\s*(UPDATE|INSERT|DELETE|REPLACE|SAVEPOINT)\b/i.test(sql)) writes.push(sql.trim().slice(0, 60)); };
  store.db.exec = sql => { record(sql); return exec(sql); };
  store.db.prepare = sql => { record(sql); return prepare(sql); };
  t.after(() => { store.db.exec = exec; store.db.prepare = prepare; });
  assert.equal(store.hasWakeFor(worker), true, 'the idle claim is a wake');
  store.listPending(worker, { generation: pollGeneration({ subject }) });
  assert.deepEqual(writes, []);
});

test('the discovery cursor persists across reopen and reaches a target beyond the first window', t => {
  const { open, tick } = fixture(t, { w1Discovery: { window: 2, slicesPerCall: 1 } });
  const blockedIds = new Set(['B1', 'B2']);
  const block = store => { store.destinationBlockRecheck = () => id => blockedIds.has(id); return store; };
  let store = block(open());
  for (const id of ['B1', 'B2', 'T']) { submit(store, id); tick(); }
  assert.throws(() => claim(store, 'T'), error => JSON.parse(error.message).error === 'scan_in_progress');
  const scan = store.db.prepare('SELECT high_water,cursor FROM w1_scan').get();
  assert.deepEqual({ ...scan }, { high_water: row(store, 'T').service_sequence, cursor: row(store, 'B2').service_sequence });
  assert.equal(charges(store), 0);
  const partial = store.w1AllocationStatus().domains[0].scan;
  assert.equal(partial.state, 'scan_in_progress');
  tick(60_000); // Elapsed time and status reads are not durable scan or grant opportunities.
  assert.deepEqual(store.w1AllocationStatus().domains[0].scan, partial);
  assert.deepEqual(pointers(store), []);
  assert.equal(charges(store), 0);
  submit(store, 'N1'); // a new arrival queues beyond the high-water and does not restart the pass
  store.db.close();
  store = block(open());
  assert.deepEqual({ ...store.db.prepare('SELECT high_water,cursor FROM w1_scan').get() }, { ...scan }, 'restart resumes the same cursor and boundary');
  assert.equal(claim(store, 'T').request_id, 'T');
  assert.equal(store.db.prepare('SELECT count(*) n FROM w1_scan').get().n, 0, 'a grant ends the pass');
  const status = store.w1AllocationStatus().domains.find(d => d.pool === worker);
  // This trace progressed, but the runtime cannot promise it on paths that revalidate or rewind.
  assert.equal(status.discovery.qualified, false);
  assert.equal(status.discovery.reason_code, 'cursor_progress_unproved');
  assert.equal(status.discovery.bound_source, 'w4_admission_bound');
  assert.equal(status.discovery.n_source, 'w4_settlement_capacity');
  assert.equal(status.pointer_index, 1);
});

test('bound: a target with b ahead in its class is selected within 4(b+1) grants', t => {
  const { open, tick } = fixture(t);
  const store = open();
  // Target is L with b = 2 older L positions ahead of it; H work keeps arriving.
  for (const id of ['L1', 'L2', 'LT']) { submit(store, id, 'background'); tick(); }
  let n = 0;
  for (let i = 0; i < 12; i++) { submit(store, `H${++n}`); tick(); }
  const b = 2;
  let grants = 0, selected = false;
  while (grants < 4 * (b + 1) && !selected) {
    const id = head(store);
    claim(store, id);
    grants++;
    selected = id === 'LT';
    free(store, id);
    submit(store, `H${++n}`); tick(); // new H arrivals never restore b
  }
  assert.ok(selected, `target not selected within ${4 * (b + 1)} grants`);
  assert.ok(grants <= 4 * (b + 1));
  assert.equal(domainKey(store), pointers(store)[0].domain);
});

// W1-19 row (b): a direct Store submit with no consumer, bypassing the test runner's fixture default (its unwrapped method).
const submitUnnamed = (store, id) => {
  const raw = Store.prototype.submitInTransaction.unwrapped ?? Store.prototype.submitInTransaction;
  return store.transaction(() => raw.call(store, { schema_version: 1, request_id: id, brief: `W1 chooser ${id}`, inputs: [],
    expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner'));
};
test('W1-19: from the legacy cutover the Store refuses a new job with no consumer; before it, the job is stored unnamed-legacy', t => {
  const { open } = fixture(t);
  const before = open({ release: BEFORE_CUTOVER });
  submitUnnamed(before, 'U0');
  assert.equal(before.db.prepare('SELECT consumer FROM assignments WHERE request_id=?').get('U0').consumer, UNNAMED_LEGACY);
  before.db.close();
  const after = open({ release: CUTOVER });
  assert.throws(() => submitUnnamed(after, 'U1'), error => error.code === 'consumer_required');
  assert.equal(after.hasAssignment('U1'), false, 'nothing is stored');
  assert.equal(submitUnnamed(after, 'U0').duplicate, true, 'an exact retry of a job admitted before the cutover still gets its receipt');
});

// W1-19 P2: after the cutover a queued legacy job is never granted, so it is not offered either, with the W1 switch off or on.
const listed = store => store.listPending(worker).filter(item => item.kind === 'assignment').map(item => item.request_id);
for (const on of [false, true]) {
  test(`W1-19: after the legacy cutover a queued legacy job is not listed or counted as pending (W1 ${on ? 'on' : 'off'})`, t => {
    withW1(t, on);
    const { open, tick } = fixture(t);
    const before = open({ release: BEFORE_CUTOVER });
    // H1 names its consumer itself, so the test does not depend on the test runner's fixture default.
    submitLegacy(before, 'Q0'); tick();
    before.submit(...withConsumer(Store, [{ schema_version: 1, request_id: 'H1', brief: 'W1 chooser H1', inputs: [], expected_output: 'Result',
      execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner'], 'owner-digest')); tick();
    assert.deepEqual(listed(before), ['Q0', 'H1'], 'before the cutover the legacy job is still offered');
    before.db.close();
    const after = open({ release: CUTOVER });
    assert.deepEqual(listed(after), ['H1']);
    assert.equal(head(after), 'H1');
    assert.equal(after.hasQueuedFor([worker]), true, 'the named job still wakes the worker');
    assert.deepEqual(after.listPending(worker, { batch: true }).filter(item => item.kind === 'assignment').map(item => item.request_id), ['H1'], 'the batch listing that claim-next uses agrees');
    assert.throws(() => claim(after, 'Q0'), error => error.code === 'legacy_admission_closed');
    assert.ok(claim(after, 'H1').claim_id);
    // Only the legacy job is left queued: nothing is listed, counted or woken for it.
    assert.deepEqual(listed(after), []);
    assert.equal(after.hasQueuedFor([worker]), false, 'a never-grantable legacy job does not wake the worker');
    assert.equal(after.hasWakeFor(worker), false);
  });
}

// W1-18 (v3 W1.1 "What the bound says"): a successful contender's retry joins behind the target, so it cannot restore b, and new
// arrivals of either class do not either. Both classes, every target class, every b from 0 to 3, contenders requeued after each grant.
for (const targetClass of ['H', 'L']) for (const b of [0, 1, 2, 3]) {
  test(`bound with retries: a ${targetClass} target with b=${b} ahead in its class is selected within 4(b+1) grants`, t => {
    const { open, tick } = fixture(t);
    const store = open();
    const priority = cls => cls === 'L' ? 'background' : 'normal';
    let n = 0;
    const add = cls => { const id = `${cls}${++n}`; submit(store, id, priority(cls)); tick(); return id; };
    for (let i = 0; i < b; i++) add(targetClass);
    const target = add(targetClass);
    add(targetClass === 'H' ? 'L' : 'H'); add(targetClass === 'H' ? 'L' : 'H'); // the other class is always waiting too
    let grants = 0, selected = false;
    while (!selected && grants < 4 * (b + 1) + 4) {
      const id = head(store);
      claim(store, id);
      grants++;
      selected = id === target;
      if (selected) break;
      free(store, id); // the contender ends and its retry (a new request of the same class) takes a new tail sequence behind the target
      add(classOf(id)); add(classOf(id) === 'L' ? 'H' : 'L'); // and new work of either class keeps arriving
    }
    assert.ok(selected, `target not selected within the bound`);
    assert.ok(grants <= 4 * (b + 1), `selected after ${grants} grants, bound ${4 * (b + 1)}`);
  });
}

// M-492 (v3 line 210, Amendment 6 item 2): the offer is the claim's own chooser decision. On 12-17 a worker was offered
// orders the chooser then refused with allocation_order, and claimed nothing for 20 minutes with W1 live.
const offered = store => store.listPending(worker).filter(item => item.kind === 'assignment' && !item.blocked).map(item => item.request_id);
const scanning = error => JSON.parse(error.message).error === 'scan_in_progress';
const grant = (store, id) => { for (;;) { try { return claim(store, id); } catch (error) { if (!scanning(error)) throw error; } } };
const scans = store => store.db.prepare('SELECT domain,high_water,cursor,best_h,best_l FROM w1_scan ORDER BY domain').all().map(row => ({ ...row }));
test('M-492: with W1 live every listed order is granted when claimed in listing order; one the chooser would refuse is not listed', t => {
  const { open, tick } = fixture(t, { w1Discovery: { window: 2, slicesPerCall: 1 } });
  const store = open();
  store.destinationBlockRecheck = () => id => id === 'B1' || id === 'B2';
  for (const id of ['H1', 'H2', 'H3']) { submit(store, id); tick(); }
  for (const id of offered(store)) assert.equal(claim(store, id).request_id, id);
  // The pointer is at the L position. Two blocked rows make the L-first pass persist with X as its high-water.
  for (const id of ['B1', 'B2', 'X']) { submit(store, id); tick(); }
  assert.throws(() => claim(store, 'X'), scanning);
  submit(store, 'L1', 'background'); tick(); // queues beyond the pass's high-water, so this pass cannot choose it
  const before = { pointers: pointers(store), scans: scans(store) };
  assert.deepEqual(offered(store), ['X'], 'L1 would be refused with allocation_order, so it is not offered');
  assert.deepEqual({ pointers: pointers(store), scans: scans(store) }, before, 'the offer writes no pointer and no discovery slice');
  const served = [];
  for (let ids = offered(store); ids.length; ids = offered(store)) for (const id of ids) {
    assert.equal(grant(store, id).request_id, id, `listed ${id} is granted`);
    served.push(id);
  }
  assert.deepEqual(served, ['X', 'L1'], 'every order is still served, in the chooser order');
});

test('M-492: during a discovery pass the offer lists the row whose claim continues it, not the rows it would then refuse', t => {
  const { open, tick } = fixture(t, { w1Discovery: { window: 2, slicesPerCall: 1 } });
  const store = open();
  store.destinationBlockRecheck = () => id => id === 'B1' || id === 'B2';
  for (const id of ['B1', 'B2', 'T', 'U']) { submit(store, id); tick(); }
  assert.deepEqual(offered(store), ['T'], 'a claim of U would be refused with allocation_order once the pass ends');
  assert.deepEqual(scans(store), [], 'listing persists no discovery slice');
  assert.throws(() => claim(store, 'T'), scanning);
  assert.throws(() => claim(store, 'U'), error => error.code === 'allocation_order');
  assert.equal(claim(store, 'T').request_id, 'T');
  assert.deepEqual(offered(store), ['U']);
});

// M-237: protocol jobs have their own profile, FIFO and ring (Amendment 6 item 2), so allocation
// status must count them in the protocol domain, not the ordinary one.
test('allocation status counts protocol jobs in their own domain', t => {
  const { open, tick } = fixture(t);
  const store = open();
  submit(store, 'H1'); tick();
  for (const id of ['P1', 'P2']) {
    store.submit({ schema_version: 1, request_id: id, brief: `Protocol ${id}`, inputs: [], expected_output: 'Result', execution_scope: 'read-only',
      protocol: { profile: 'job-v0', source: 'test', scope: 'test', policy: 'test', destination: 'test', retain_until_ms: start + 86400000 } },
      { mode: 'none' }, null, 'owner', false, null, 'normal');
    tick();
  }
  const base = store.db.prepare("SELECT target_worker,execution,required_capabilities FROM assignments WHERE request_id='H1'").get();
  const domains = store.w1AllocationStatus().domains;
  const ordinary = domains.find(d => d.profile === w1Domain({ ...base, protocol_job: 0 }).profile);
  const protocol = domains.find(d => d.profile === w1Domain({ ...base, protocol_job: 1 }).profile);
  assert.equal(ordinary?.queued, 1, 'the ordinary domain counts only the ordinary job');
  assert.equal(protocol?.queued, 2, 'the protocol domain counts both protocol jobs');
  assert.equal(protocol?.discovery.queued ?? protocol?.queued, 2);
});
