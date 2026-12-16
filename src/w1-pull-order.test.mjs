// W1 ruling (2b): routed work orders on the W1 chooser (docs/design/target-architecture-v3.md W1.1 line 191: "Every fresh
// charge uses the same transactional chooser, including ... scheduled/manual pull"). An order reserves its service sequence
// at admission and its execution child takes it at acquisition. Orders are chosen in their own pull domain per worker and
// execution (v3:191 "if they differ, split profiles"), so a waiting order never refuses ordinary work, and one order offered
// to several workers is granted exactly once.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { Store } from './store.mjs';
import { parseWorkers } from './workers.mjs';
import { routingPolicy } from './pull-queue.mjs';
import { UNNAMED_LEGACY } from './consumer.mjs';
import { withConsumer } from './test-support/fixture-consumer.mjs';

const start = Date.parse('2026-12-15T00:00:00Z');
const owner = 'owner-capability-w1-pull';
const options = (priority, consumer) => ({ delivery: { mode: 'none' }, environmentId: '', execution: 'worker', review: false, priority, meta: null, ...(consumer ? { consumer } : {}) });
const profile = () => parseWorkers({ workers: { alpha: { unmediated_effects: false }, beta: { unmediated_effects: false } }, default_execution: 'worker' }, { builtin: true });
const admit = () => {};

function fixture(t, more = {}) {
  const base = path.join(os.homedir(), '.tmp');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(path.join(base, 'dalan-w1-pull-'));
  const file = path.join(root, 'store.db');
  let now = start;
  const workers = profile();
  const store = new Store(file, { workers, destinationProfile: () => workers, now: () => now, capacity: 10, ...more });
  t.after(() => { if (store.db.isOpen) store.db.close(); rmSync(root, { recursive: true, force: true }); });
  // An order names its reader as a product order does (v3 lines 35, 178); a test of a reader-less order passes null.
  const order = (id, priority = 'normal', allowed = ['alpha', 'beta'], consumer = 'owner-digest') => {
    const payload = { schema_version: 1, request_id: id, brief: `Pull order ${id}`, inputs: [], expected_output: 'One report.', execution_scope: 'read-only' };
    const routing = routingPolicy({ version: 1, allowed_workers: allowed, deadline_at: new Date(now + 3600000).toISOString() }, payload);
    return store.pullQueue.submit(payload, payload, options(priority, consumer), routing, {}, owner);
  };
  const job = id => store.submit(...withConsumer(Store, [{ schema_version: 1, request_id: id, brief: `Ordinary ${id}`, inputs: [], expected_output: 'Result', execution_scope: 'read-only' },
    { mode: 'none' }, null, 'owner', false, null, 'normal', null, undefined, null, 'alpha', 'worker'], 'owner-digest'));
  const acquire = (id, worker = 'alpha', acquisitionId = `acq-${id}-${worker}`) =>
    store.pullQueue.acquire(id, { worker, subject: worker, connectionId: null, claimant: worker, acquisitionId, capacity: 10, preflight: null, admit });
  const refusal = run => { try { run(); } catch (error) { try { return JSON.parse(error.message); } catch { return { message: error.message }; } } return null; };
  const sequence = id => store.db.prepare('SELECT service_sequence FROM policy_work_orders WHERE request_id=?').get(id).service_sequence;
  const childSequence = id => store.db.prepare('SELECT service_sequence FROM assignments WHERE request_id=?').get(id)?.service_sequence;
  const listed = (worker = 'alpha') => store.pullQueue.list(worker, admit).items.map(item => item.request_id);
  return { store, file, order, job, acquire, refusal, sequence, childSequence, listed, tick: ms => { now += ms; } };
}

function withW1(t, on) {
  const before = process.env.DALAN_W1_LIVE;
  if (on) process.env.DALAN_W1_LIVE = '1'; else delete process.env.DALAN_W1_LIVE;
  t.after(() => { if (before === undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = before; });
}

test('an order reserves its place at admission and its child keeps it', t => {
  withW1(t, true);
  const f = fixture(t);
  f.order('req_order_first');
  f.job('req_ordinary_between');
  f.order('req_order_second');
  const ordinary = f.store.db.prepare("SELECT service_sequence FROM assignments WHERE request_id='req_ordinary_between'").get().service_sequence;
  assert.ok(f.sequence('req_order_first') < ordinary && ordinary < f.sequence('req_order_second'), 'one counter orders orders and jobs by arrival');
  const reserved = f.sequence('req_order_first');
  assert.ok(f.acquire('req_order_first').claim_id);
  assert.equal(f.childSequence('req_order_first'), reserved, 'the child takes the reserved sequence, not a tail');
});

test('orders are served oldest first per pull domain; the refusal names the head this worker may take', t => {
  withW1(t, true);
  const f = fixture(t);
  f.order('req_order_old');
  f.order('req_order_new');
  assert.deepEqual(f.listed(), ['req_order_old', 'req_order_new']);
  const refused = f.refusal(() => f.acquire('req_order_new'));
  assert.equal(refused.error, 'allocation_order');
  assert.equal(refused.head_request_id, 'req_order_old');
  assert.equal(f.store.hasAssignment('req_order_new'), false, 'a refused acquisition creates no child');
  assert.equal(f.store.pullQueue.row('req_order_new').state, 'queued');
  assert.ok(f.acquire('req_order_old').claim_id);
  assert.ok(f.acquire('req_order_new').claim_id);
});

test('a waiting order never refuses ordinary work (separate fairness profile)', t => {
  withW1(t, true);
  const f = fixture(t);
  f.order('req_order_waiting');
  f.job('req_ordinary_later');
  const granted = f.store.claim('req_ordinary_later', 'alpha', 'alpha', 10, null, 'alpha', 'acq-ordinary');
  assert.ok(granted.claim_id);
  assert.deepEqual(f.listed(), ['req_order_waiting']);
});

test('the listing follows the H,H,H,L pointer, so the first listed order is the head the gate grants', t => {
  withW1(t, true);
  const f = fixture(t);
  f.order('req_bg', 'background');
  for (const n of [1, 2, 3, 4]) f.order(`req_n${n}`);
  for (const n of [1, 2, 3]) {
    assert.equal(f.listed()[0], `req_n${n}`);
    assert.ok(f.acquire(`req_n${n}`).claim_id);
  }
  // Pointer at L: the background order is the head now, ahead of the older-listed normal one.
  assert.equal(f.listed()[0], 'req_bg');
  assert.equal(f.refusal(() => f.acquire('req_n4')).head_request_id, 'req_bg');
  assert.ok(f.acquire('req_bg').claim_id);
  assert.ok(f.acquire('req_n4').claim_id);
});

test('a discovery slice that does not finish is kept, and no child is created', t => {
  withW1(t, true);
  const f = fixture(t, { w1Discovery: { window: 2, slicesPerCall: 1 } });
  for (const n of [1, 2, 3, 4, 5]) f.order(`req_scan_${n}`);
  f.order('req_bg_head', 'background');
  f.order('req_bg_later', 'background');
  // Move the pointer to L so discovery must pass five normal orders to find the background head: with window 2 and one
  // slice per call that takes several calls.
  f.store.db.prepare("INSERT INTO w1_domain_pointer(domain,next_index,generation) VALUES(?,3,1) ON CONFLICT(domain) DO UPDATE SET next_index=3")
    .run(f.store.w1PullDomain('alpha', 'worker'));
  let result, slices = 0;
  for (let call = 0; call < 10; call++) {
    result = f.refusal(() => f.acquire('req_bg_later'));
    if (result?.error !== 'scan_in_progress') break;
    slices++;
    assert.equal(f.store.hasAssignment('req_bg_later'), false, 'scan in progress creates no child');
    assert.ok(f.store.db.prepare('SELECT 1 FROM w1_scan').get(), 'the progressing slice is persisted');
  }
  assert.ok(slices >= 2, `window 2 needs several slices to pass five orders (saw ${slices})`);
  assert.equal(result.error, 'allocation_order');
  assert.equal(result.head_request_id, 'req_bg_head');
});

test('with W1 off, orders keep today\'s behaviour: any listed order can be acquired', t => {
  withW1(t, false);
  const f = fixture(t);
  f.order('req_off_old');
  f.order('req_off_new');
  assert.ok(f.acquire('req_off_new').claim_id);
  assert.ok(f.acquire('req_off_old').claim_id);
});

// Two workers acquire the same order at the same moment, each through its own Store connection to the same file, released
// together by a shared barrier. Exactly one child, one grant and one pointer advance result, in the winner's domain only.
test('two workers acquiring one order at the same moment: exactly one grant', async t => {
  withW1(t, true);
  const f = fixture(t);
  f.order('req_contested');
  const reserved = f.sequence('req_contested');
  f.store.db.close();
  const barrier = new Int32Array(new SharedArrayBuffer(12));
  const run = (worker, turn) => new Promise((resolve, reject) => {
    const thread = new Worker(new URL('./test-support/w1-pull-race-worker.mjs', import.meta.url),
      { workerData: { file: f.file, worker, turn, barrier: barrier.buffer, now: start }, env: { ...process.env, DALAN_W1_LIVE: '1' } });
    thread.once('message', resolve);
    thread.once('error', reject);
  });
  const results = await Promise.all([run('alpha', 0), run('beta', 1)]);
  t.diagnostic(JSON.stringify(results));
  const winners = results.filter(r => r.claim_id);
  const losers = results.filter(r => r.error);
  assert.equal(winners.length, 1, JSON.stringify(results));
  assert.equal(losers.length, 1, JSON.stringify(results));
  assert.match(losers[0].error, /already acquired|assignment not found|allocation_contended|database is locked|busy/);
  const workers = profile();
  const reopened = new Store(f.file, { workers, destinationProfile: () => workers, capacity: 10, now: () => start });
  try {
    const children = reopened.db.prepare("SELECT request_id,target_worker,service_sequence FROM assignments WHERE request_id='req_contested'").all();
    assert.equal(children.length, 1);
    assert.equal(children[0].target_worker, winners[0].worker);
    assert.equal(children[0].service_sequence, reserved, 'the one child holds the reserved sequence; no second sequence was consumed for it');
    assert.equal(reopened.db.prepare("SELECT count(*) n FROM claims WHERE request_id='req_contested'").get().n, 1);
    const pointers = reopened.db.prepare('SELECT domain,generation FROM w1_domain_pointer').all();
    assert.deepEqual(pointers.map(p => p.domain), [reopened.w1PullDomain(winners[0].worker, 'worker')], 'only the winner\'s pull domain advanced');
    assert.equal(pointers[0].generation, 1);
  } finally { reopened.db.close(); }
});

// Review 1215 P1-1: an order admitted before the contract-v1 cutover with no consumer can never be granted after it (the child insert
// meets legacy_admission_closed), so it must not be the pull domain's head and must not be listed first.
test('after the legacy cutover, an unnamed-legacy order does not hold back a named order', t => {
  withW1(t, true);
  const f = fixture(t, { release: '0.9.84' });
  f.order('req_order_legacy', 'normal', ['alpha', 'beta'], UNNAMED_LEGACY);
  f.order('req_order_named', 'normal', ['alpha', 'beta'], 'owner-digest');
  assert.notEqual(f.listed()[0], 'req_order_legacy', 'the ungrantable legacy order is not listed as the head');
  assert.ok(f.acquire('req_order_named').claim_id, 'the named order is granted');
  assert.match(f.refusal(() => f.acquire('req_order_legacy')).message ?? '', /consumer_required/, 'the child insert itself is refused at admission');
  assert.equal(f.store.hasAssignment('req_order_legacy'), false, 'a refused child leaves no assignments row');
});
test('before the legacy cutover, an unnamed-legacy order keeps its place', t => {
  withW1(t, true);
  const f = fixture(t, { release: '0.9.83' });
  f.order('req_order_legacy', 'normal', ['alpha', 'beta'], UNNAMED_LEGACY);
  f.order('req_order_named', 'normal', ['alpha', 'beta'], 'owner-digest');
  assert.equal(f.refusal(() => f.acquire('req_order_named')).head_request_id, 'req_order_legacy');
  assert.ok(f.acquire('req_order_legacy').claim_id);
});

// R-13 backstop: a pull child must carry its order's consumer; an order with none is refused at child
// admission after the cutover (no row), a named order's child stores that consumer.
test('after the legacy cutover, a pull child of an order with no consumer is refused; a named order stores its consumer', t => {
  withW1(t, true);
  const f = fixture(t, { release: '0.9.84' });
  f.order('req_order_noconsumer', 'normal', ['alpha', 'beta'], null);
  f.order('req_order_named2', 'normal', ['alpha', 'beta'], 'owner-digest');
  assert.ok(f.acquire('req_order_named2').claim_id, 'the named order is granted, not held back by the consumer-less order');
  assert.equal(f.store.db.prepare("SELECT consumer FROM assignments WHERE request_id='req_order_named2'").get().consumer, 'owner-digest');
  assert.match(f.refusal(() => f.acquire('req_order_noconsumer')).message ?? '', /consumer_required/);
  assert.equal(f.store.hasAssignment('req_order_noconsumer'), false, 'a refused child leaves no assignments row');
});
