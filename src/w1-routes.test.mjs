// W1-08 (every fresh charge uses the one transactional chooser) and W1-13 (a lost race is typed allocation_contended and keeps the
// target's place). Route trace: ~/.tmp/w1-owner-1214/sec/A/W1-08.txt. Gaps this file pins:
//   A. a takeover of a pull-queue child passes the chooser (it was a no-op: "a pull-child takeover passes no chooser", Muse P3-3);
//   B. a native child's scan_in_progress answer is not stored as a command receipt, so its retry with the same key can finish;
//   C. Store.resume of an expired, stop-proved claim takes a new tail sequence and passes the chooser;
//   D. the pull acquisition route types a lost write race allocation_contended, like the claim route.
import assert from 'node:assert/strict';
import { REPOSITORY_READ_GUIDANCE } from './implementation-patch-guidance.mjs';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { parseWorkers } from './workers.mjs';
import { routingPolicy } from './pull-queue.mjs';
import { withConsumer } from './test-support/fixture-consumer.mjs';
import { pollGeneration } from './w4-returning-poll.mjs';
process.env.DOT_BRIDGE_RESUME_IDLE_MS = '0';

const start = Date.parse('2026-12-15T00:00:00Z');
const subject = 'local-principal', worker = 'dot';
// The go-live switch is read at call time (w1Live), so each test sets it for itself and restores it after: never at load.
// An off test is off whatever the process was started with, and an on test is on.
// Every test restores the value the file was started with, so a test that sets the switch twice cannot leave it changed.
const AMBIENT_W1 = process.env.DALAN_W1_LIVE;
function withW1(t, on) {
  if (on) process.env.DALAN_W1_LIVE = '1'; else delete process.env.DALAN_W1_LIVE;
  t.after(() => { if (AMBIENT_W1 === undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = AMBIENT_W1; });
}
const code = fn => { try { fn(); return 'granted'; } catch (error) { try { return JSON.parse(error.message).error ?? error.message; } catch { return error.message; } } };
const base = path.join(os.homedir(), '.tmp');
mkdirSync(base, { recursive: true });

function ordinary(t, more = {}, jobs = 3) {
  const root = mkdtempSync(path.join(base, 'dalan-w1-routes-'));
  const file = path.join(root, 'store.db');
  let now = start;
  const open = extra => new Store(file, { now: () => now, random: () => 0.5, capacity: 8, limits: { leaseMs: 3600000, laneCapacity: 8 }, ...more, ...extra });
  const store = open();
  const stores = [store];
  t.after(() => { for (const s of stores) if (s.db.isOpen) s.db.close(); rmSync(root, { recursive: true, force: true }); });
  const submit = (id, extra = {}) => store.submit(...withConsumer(Store, [{ schema_version: 1, request_id: id, brief: `route ${id}`, inputs: [], expected_output: 'Result', execution_scope: 'read-only', ...extra },
    { mode: 'none' }, null, 'owner'], 'owner-digest'));
  for (let i = 1; i <= jobs; i++) { submit(`job-${i}`); now += 1000; }
  return { store, submit, tick: ms => { now += ms; }, second: () => { const s = open(); stores.push(s); return s; } };
}

// ---- D / W1-13: a lost write race ----------------------------------------------------------------------------------
test('W1-13: a claim that loses the write race gets allocation_contended and keeps its place', t => {
  withW1(t, true);
  const f = ordinary(t);
  const loser = f.second();
  loser.db.exec('PRAGMA busy_timeout=20');
  const sequence = () => f.store.db.prepare("SELECT service_sequence,passed_over,listed_count,skipped_at FROM assignments WHERE request_id='job-1'").get();
  const before = { ...sequence() };
  f.store.db.exec('BEGIN IMMEDIATE'); // another writer holds the queue
  try { assert.equal(code(() => loser.claim('job-1', 'run', subject, 8, null, worker, 'acq-race')), 'allocation_contended'); }
  finally { f.store.db.exec('ROLLBACK'); }
  assert.deepEqual({ ...sequence() }, before, 'nothing was charged, aged or skipped');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM claims").get().n, 0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM w1_domain_pointer').get().n, 0, 'the pointer did not move');
  assert.equal(code(() => loser.claim('job-1', 'run', subject, 8, null, worker, 'acq-race')), 'granted', 'the same call succeeds once the writer is gone');
});

function pulls(t) {
  const root = mkdtempSync(path.join(base, 'dalan-w1-routes-pull-'));
  const file = path.join(root, 'store.db');
  let now = start;
  const workers = parseWorkers({ workers: { alpha: { unmediated_effects: false }, beta: { unmediated_effects: false } }, default_execution: 'worker' }, { builtin: true });
  const open = () => new Store(file, { workers, destinationProfile: () => workers, admitPolicyWorker: () => {}, now: () => now, capacity: 10, limits: { leaseMs: 3600000, laneCapacity: 8 } });
  const store = open(), stores = [store];
  t.after(() => { for (const s of stores) if (s.db.isOpen) s.db.close(); rmSync(root, { recursive: true, force: true }); });
  const order = id => {
    const payload = { schema_version: 1, request_id: id, brief: `Pull order ${id}`, inputs: [], expected_output: 'One report.', execution_scope: 'read-only' };
    const routing = routingPolicy({ version: 1, allowed_workers: ['alpha', 'beta'], deadline_at: new Date(now + 6 * 3600000).toISOString() }, payload);
    return store.pullQueue.submit(payload, payload, { delivery: { mode: 'none' }, environmentId: '', execution: 'worker', review: false, priority: 'normal', meta: null, consumer: 'owner-digest' }, routing, {}, 'owner-capability-w1-routes');
  };
  const acquire = (s, id, w = 'alpha', acquisitionId = `acq-${id}-${w}`) =>
    s.pullQueue.acquire(id, { worker: w, subject: w, connectionId: null, claimant: w, acquisitionId, capacity: 10, preflight: null, admit: () => {} });
  return { store, order, acquire, tick: ms => { now += ms; }, second: () => { const s = open(); stores.push(s); return s; } };
}

test('W1-13: a pull acquisition that loses the write race gets allocation_contended and creates no child', t => {
  withW1(t, true);
  const f = pulls(t);
  f.order('req_pull_race');
  const loser = f.second();
  loser.db.exec('PRAGMA busy_timeout=20');
  f.store.db.exec('BEGIN IMMEDIATE');
  try { assert.equal(code(() => f.acquire(loser, 'req_pull_race')), 'allocation_contended'); }
  finally { f.store.db.exec('ROLLBACK'); }
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM assignments WHERE request_id='req_pull_race'").get().n, 0, 'no child');
  assert.equal(f.store.db.prepare("SELECT state FROM policy_work_orders WHERE request_id='req_pull_race'").get().state, 'queued');
  assert.ok(f.acquire(loser, 'req_pull_race').claim_id, 'the order is acquired once the writer is gone');
});

// ---- A / W1-08: a takeover of a pull child --------------------------------------------------------------------------------
test('W1-08: a takeover of a pull-queue child takes a new tail sequence and waits behind older queued orders', t => {
  withW1(t, true);
  const f = pulls(t);
  f.order('req_first');
  assert.ok(f.acquire(f.store, 'req_first').claim_id);
  f.order('req_second'); // queued, older than the takeover's new tail sequence
  f.tick(3600000 + 60000);
  const takeover = () => f.store.claim('req_first', 'alpha-second-run', 'alpha', 10, null, 'alpha', 'acq-takeover', 60000);
  assert.equal(code(takeover), 'allocation_order', 'an older queued order of the same pull domain is served first');
  assert.equal(f.store.db.prepare("SELECT status FROM assignments WHERE request_id='req_first'").get().status, 'claimed', 'a refused takeover changes nothing');
  assert.equal(f.store.db.prepare("SELECT epoch FROM claims WHERE request_id='req_first'").get().epoch, 1);
  assert.ok(f.acquire(f.store, 'req_second', 'beta').claim_id, 'the older order is granted (another worker, its own pool)');
  f.store.cancel('req_second');
  // Nothing older waits in alpha's domain once the order is gone: the takeover is granted as a new tail entrant.
  f.store.db.prepare("UPDATE policy_work_orders SET state='cancelled' WHERE request_id='req_second' AND state='queued'").run();
  assert.equal(code(takeover), 'granted');
  assert.equal(f.store.db.prepare("SELECT epoch FROM claims WHERE request_id='req_first'").get().epoch, 2);
});

// ---- B / W1-08: a native child's scan answer is not a grant -------------------------------------------------------------
test('W1-08: a native child whose discovery is still in progress keeps no receipt and its retry with the same key is granted', t => {
  withW1(t, true);
  const f = ordinary(t, { w1Discovery: { window: 1, slicesPerCall: 1 } }, 0);
  const protocol = id => f.submit(id, { protocol: { profile: 'job-v0', source: 'test', scope: 'test', policy: 'test', destination: 'test', retain_until_ms: start + 86400000 } });
  for (const id of ['proto-1', 'proto-2', 'proto-3']) { protocol(id); f.tick(1000); }
  // Block the two older ones so the target is reached only after more than one window.
  f.store.destinationBlockRecheck = () => id => id === 'proto-1' || id === 'proto-2';
  const native = () => f.store.claim('proto-3', 'native', subject, 8, null, worker, 'acq-native', 3600000, { key: 'claim-key-1', revision: 1 });
  assert.equal(code(native), 'scan_in_progress');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM claim_command_receipts').get().n, 0, 'a scan answer is not a command receipt');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM claims").get().n, 0);
  let answer = 'scan_in_progress';
  for (let i = 0; i < 4 && answer === 'scan_in_progress'; i++) answer = code(native);
  assert.equal(answer, 'granted', 'the retry continues the persisted pass and is granted');
});

test('a resumed repository read tells the worker the same about where to read as its first claim did', t => {
  const f = ordinary(t, { resumeIdleMs: 1 }, 1);
  const row = f.store.db.prepare("SELECT payload FROM assignments WHERE request_id='job-1'").get();
  f.store.db.prepare("UPDATE assignments SET payload=? WHERE request_id='job-1'").run(JSON.stringify({ ...JSON.parse(row.payload), execution_scope: 'read-only', inputs: [{ github_repo: 'example/project' }] }));
  f.store.workspaceReads = () => true;
  const first = f.store.claim('job-1', 'run', subject, 8, null, worker, 'acq-held', 60000);
  f.tick(60000 + 1000);
  f.store.listPending(worker, { generation: pollGeneration({ subject }) });
  const again = f.store.resume('job-1', subject);
  for (const answer of [first, again]) assert.ok(answer.guidance.includes(REPOSITORY_READ_GUIDANCE), answer.guidance);
});

// ---- C / W1-08: Store.resume of an expired, stop-proved claim ----------------------------------------------------------------
test('W1-08: Store.resume of an expired claim takes a new tail sequence and passes the chooser', t => {
  withW1(t, true);
  const f = ordinary(t, { resumeIdleMs: 1 }, 3);
  f.store.claim('job-1', 'run', subject, 8, null, worker, 'acq-held', 60000);
  f.tick(60000 + 1000);
  f.store.listPending(worker, { generation: pollGeneration({ subject }) }); // the returning poll that the resume continues
  const resume = () => f.store.resume('job-1', subject);
  // job-2 and job-3 are older than the resumed job's new tail sequence, so they are served first.
  assert.equal(code(resume), 'allocation_order');
  assert.equal(f.store.db.prepare("SELECT epoch FROM claims WHERE request_id='job-1'").get().epoch, 1, 'a refused resume changes nothing');
  f.store.cancel('job-2'); f.store.cancel('job-3');
  assert.equal(code(resume), 'granted');
  assert.equal(f.store.db.prepare("SELECT epoch FROM claims WHERE request_id='job-1'").get().epoch, 2);
});

test('M-239: Store.resume of an expired claim is refused by a verified allocator hold, like a claim', t => {
  withW1(t, true);
  const f = ordinary(t, { resumeIdleMs: 1 }, 1);
  f.store.claim('job-1', 'run', subject, 8, null, worker, 'acq-held', 60000);
  f.tick(60000 + 1000);
  f.store.listPending(worker, { generation: pollGeneration({ subject }) });
  const capability = f.store.db.prepare("SELECT execution FROM assignments WHERE request_id='job-1'").get().execution ?? 'none';
  const hold = f.store.recordAllocatorHold({ pool: worker, realm: worker, capability, issuer: 'provider-observer', authority: 'auth-1',
    until: new Date(start + 3600000).toISOString() });
  assert.equal(code(() => f.store.resume('job-1', subject)), 'allocator_hold', 'expired resume must not skip the allocator gate');
  assert.equal(f.store.db.prepare("SELECT epoch FROM claims WHERE request_id='job-1'").get().epoch, 1, 'a refused resume changes nothing');
  f.store.clearAllocatorHold(hold.id, { issuer: 'provider-observer', authority: 'auth-1' });
  assert.equal(code(() => f.store.resume('job-1', subject)), 'granted', 'resume proceeds once the hold clears');
  assert.equal(f.store.db.prepare("SELECT epoch FROM claims WHERE request_id='job-1'").get().epoch, 2);
});

// ---- Review 3 P2-3: with the go-live switch off every new gate is inert (today's behaviour holds) ---------------------------------
test('W1 off, W1-08: Store.resume of an expired claim keeps its sequence and is granted at once, as before W1', t => {
  withW1(t, false);
  const f = ordinary(t, { resumeIdleMs: 1 }, 3);
  f.store.claim('job-1', 'run', subject, 8, null, worker, 'acq-held', 60000);
  const sequence = () => f.store.db.prepare("SELECT service_sequence s FROM assignments WHERE request_id='job-1'").get().s;
  const before = sequence();
  f.tick(60000 + 1000);
  f.store.listPending(worker, { generation: pollGeneration({ subject }) });
  assert.equal(code(() => f.store.resume('job-1', subject)), 'granted', 'older queued jobs do not make the resume wait (no allocation_order)');
  assert.equal(f.store.db.prepare("SELECT epoch FROM claims WHERE request_id='job-1'").get().epoch, 2);
  assert.equal(sequence(), before, 'the resumed job takes no new tail sequence');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM w1_domain_pointer').get().n, 0, 'the pointer did not move');
});

test('W1 off, W1-08: a takeover of a pull-queue child is granted though an older order waits (no pull-domain order)', t => {
  withW1(t, false);
  const f = pulls(t);
  f.order('req_first');
  assert.ok(f.acquire(f.store, 'req_first').claim_id);
  f.order('req_second');
  f.tick(3600000 + 60000);
  assert.equal(code(() => f.store.claim('req_first', 'alpha-second-run', 'alpha', 10, null, 'alpha', 'acq-takeover', 60000)), 'granted');
  assert.equal(f.store.db.prepare("SELECT epoch FROM claims WHERE request_id='req_first'").get().epoch, 2);
  assert.equal(f.store.db.prepare("SELECT state FROM policy_work_orders WHERE request_id='req_second'").get().state, 'queued', 'the older order still waits');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM w1_domain_pointer').get().n, 0);
});

test('W1 off, W1-08/W1-11: a native child is granted on the first call; there is no discovery pass to answer scan_in_progress', t => {
  withW1(t, false);
  const f = ordinary(t, { w1Discovery: { window: 1, slicesPerCall: 1 } }, 0);
  const protocol = id => f.submit(id, { protocol: { profile: 'job-v0', source: 'test', scope: 'test', policy: 'test', destination: 'test', retain_until_ms: start + 86400000 } });
  for (const id of ['proto-1', 'proto-2', 'proto-3']) { protocol(id); f.tick(1000); }
  f.store.destinationBlockRecheck = () => id => id === 'proto-1' || id === 'proto-2';
  assert.equal(code(() => f.store.claim('proto-3', 'native', subject, 8, null, worker, 'acq-native', 3600000, { key: 'claim-key-1', revision: 1 })), 'granted');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM w1_scan').get().n, 0, 'no discovery pass was stored');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM claims").get().n, 1);
});

// The claim route's allocation_contended wrap is older than A's change and applies whatever the switch says; only the pull
// acquisition's wrap (PullQueue.contended) is new, and it is behind the switch.
test('W1 off, W1-13: a pull acquisition that loses the write race gets the plain database error, not allocation_contended', t => {
  withW1(t, false);
  const f = pulls(t);
  f.order('req_pull_race');
  const loser = f.second();
  loser.db.exec('PRAGMA busy_timeout=20');
  f.store.db.exec('BEGIN IMMEDIATE');
  let result;
  try { result = code(() => f.acquire(loser, 'req_pull_race')); } finally { f.store.db.exec('ROLLBACK'); }
  assert.notEqual(result, 'allocation_contended');
  assert.match(result, /locked|busy/i);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM assignments WHERE request_id='req_pull_race'").get().n, 0, 'no child');
});
