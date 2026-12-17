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
  const store = new Store(file, { workers, destinationProfile: () => workers, now: () => now, capacity: 10, admitPolicyWorker: admit, ...more });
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

// M-496 (v3 line 210, Amendment 6 item 2): the order page is the acquisition's own chooser decision, as M-492 made the job list.
// On 12-17 a worker was offered orders whose claims then answered queued_no_grant.
const scanning = error => JSON.parse(error.message).error === 'scan_in_progress';
const orderPointer = (f, index) => f.store.db.prepare("INSERT INTO w1_domain_pointer(domain,next_index,generation) VALUES(?,?,1) ON CONFLICT(domain) DO UPDATE SET next_index=excluded.next_index")
  .run(f.store.w1PullDomain('alpha', 'worker'), index);
const chooserState = f => ({ pointers: f.store.db.prepare('SELECT domain,next_index,generation FROM w1_domain_pointer ORDER BY domain').all().map(row => ({ ...row })),
  scans: f.store.db.prepare('SELECT domain,high_water,cursor,best_h,best_l FROM w1_scan ORDER BY domain').all().map(row => ({ ...row })),
  orders: f.store.db.prepare("SELECT request_id,state,child_request_id FROM policy_work_orders ORDER BY request_id").all().map(row => ({ ...row })) });
test('M-496: with W1 live every listed order is granted when acquired in listing order; one the chooser would refuse is not listed', t => {
  withW1(t, true);
  const f = fixture(t, { w1Discovery: { window: 2, slicesPerCall: 1 } });
  // Two orders this worker is not admitted to make the L-first discovery pass for X persist with X as its high-water.
  const admitSome = (worker, payload) => { if (payload.request_id.startsWith('req_b')) throw new Error('fixture: not admitted'); };
  const take = id => f.store.pullQueue.acquire(id, { worker: 'alpha', subject: 'alpha', connectionId: null, claimant: 'alpha', acquisitionId: `acq-${id}`, capacity: 10, preflight: null, admit: admitSome });
  const listed = () => f.store.pullQueue.list('alpha', admitSome).items.map(item => item.request_id);
  for (const id of ['req_b1', 'req_b2', 'req_x']) f.order(id);
  orderPointer(f, 3);
  assert.throws(() => take('req_x'), scanning);
  f.order('req_l1', 'background'); // queues beyond the pass's high-water, so this pass cannot choose it
  const before = chooserState(f);
  assert.deepEqual(listed(), ['req_x'], 'req_l1 would be refused with allocation_order, so it is not listed');
  assert.deepEqual(chooserState(f), before, 'the listing writes no pointer, no discovery slice and no order state');
  const served = [];
  for (let ids = listed(); ids.length; ids = listed()) for (const id of ids) {
    let granted;
    for (;;) { try { granted = take(id); break; } catch (error) { if (!scanning(error)) throw error; } }
    assert.ok(granted.claim_id, `listed ${id} is granted`);
    served.push(id);
  }
  assert.deepEqual(served, ['req_x', 'req_l1'], 'every order is still served, in the chooser order');
});

// M-279 (v3 line 210): each page restarted the H,H,H,L pointer from the stored one, so a second page was not in the order the
// chooser serves once the first page is acquired. A page now lists only what is granted when acquired in listing order, so a
// later page leaves out the orders that wait behind an earlier page's orders; they are listed, in chooser order, once those are.
test('M-279: orders listed on any page are granted when the pages are acquired in listing order', t => {
  withW1(t, true);
  const f = fixture(t);
  const pad = n => String(n).padStart(2, '0');
  // Page one (50 orders): twelve background then 38 normal, served H,H,H,L twelve times then H,H, so the pointer ends at index 2.
  for (let n = 1; n <= 12; n++) f.order(`req_l${pad(n)}`, 'background');
  for (let n = 1; n <= 38; n++) f.order(`req_h${pad(n)}`);
  // Page two: from pointer index 2 the chooser serves h39, l13, h40, h41.
  for (const [id, priority] of [['req_h39', 'normal'], ['req_l13', 'background'], ['req_h40', 'normal'], ['req_h41', 'normal']]) f.order(id, priority);
  const first = f.store.pullQueue.list('alpha', admit);
  assert.equal(first.items.length, 50);
  assert.ok(first.next_page_request_id);
  const second = f.store.pullQueue.list('alpha', admit, first.next_page_request_id);
  // Each granted child is cancelled at once, so the lane's claim capacity never refuses the next acquisition.
  const take = id => { const granted = f.acquire(id); f.store.transaction(() => f.store.cancelInTransaction(id, 'fixture frees the lane')); return granted; };
  const served = [];
  for (const { request_id } of [...first.items, ...second.items]) {
    assert.ok(take(request_id).claim_id, `listed ${request_id} is granted after ${served.length} earlier grants`);
    served.push(request_id);
  }
  assert.equal(served.length, 50, 'page two waits behind page one, so it lists none of this kind of work yet');
  assert.deepEqual(f.listed(), ['req_h39', 'req_l13', 'req_h40', 'req_h41'], 'once page one is acquired, the rest is listed in chooser order');
  for (const id of f.listed()) assert.ok(take(id).claim_id, `listed ${id} is granted`);
});

// M-501 (v3 line 210, Amendment 6 item 2): one page scans at most 200 orders. When a kind of work had more queued orders than
// that ahead of the order the chooser grants next (here the L turn), page one listed none of that kind of work, so a worker
// that reads only page one saw nothing to claim. Page one now leads with each kind of work's next grant, found from its pointer.
test('M-501: page one lists the chooser\'s next order even when it lies beyond the orders one page scans', t => {
  withW1(t, true);
  const f = fixture(t);
  const pad = n => String(n).padStart(3, '0');
  for (let n = 1; n <= 201; n++) f.order(`req_h${pad(n)}`);
  f.order('req_bg_turn', 'background');
  orderPointer(f, 3); // the pointer is at L: the background order is this kind of work's next grant
  const before = chooserState(f);
  const first = f.store.pullQueue.list('alpha', admit);
  assert.deepEqual(chooserState(f), before, 'the listing writes no pointer, no discovery slice and no order state');
  const ids = first.items.map(item => item.request_id);
  assert.equal(ids[0], 'req_bg_turn', 'the chooser\'s head is listed first');
  assert.ok(ids.length <= 50, 'the page keeps its item cap');
  // A later page does not list the head again (it is on page one); the rest of this kind of work waits behind page one.
  assert.ok(first.next_page_request_id, 'the queue is longer than one page');
  const second = f.store.pullQueue.list('alpha', admit, first.next_page_request_id).items.map(item => item.request_id);
  assert.deepEqual(second, [], 'page two lists nothing of this kind of work: its head is on page one');
  const take = id => { const granted = f.acquire(id); f.store.transaction(() => f.store.cancelInTransaction(id, 'fixture frees the lane')); return granted; };
  for (const [i, id] of ids.entries()) assert.ok(take(id).claim_id, `listed ${id} is granted after ${i} earlier grants`);
  assert.deepEqual(ids.slice(0, 4), ['req_bg_turn', 'req_h001', 'req_h002', 'req_h003'], 'the following orders are in chooser order');
});

// R-120: page two judged "a head" from the queue as it is at page two's read, so an order that became head after page one was
// read (the old head was claimed in between) was left out of page two and was never on page one. The heads are now read once, on
// page one, and ride in the cursor: page two skips only what page one listed.
test('R-120: a head claimed between two page reads leaves the next head on page two, not nowhere', t => {
  withW1(t, true);
  const f = fixture(t);
  const pad = n => String(n).padStart(3, '0');
  for (let n = 1; n <= 60; n++) f.order(`req_h${pad(n)}`);
  f.order('req_l001', 'background');
  orderPointer(f, 2); // one more normal grant, then the L turn
  const first = f.store.pullQueue.list('alpha', admit);
  const firstIds = first.items.map(item => item.request_id);
  assert.equal(firstIds[0], 'req_h001', 'the chooser\'s head leads page one');
  assert.ok(!firstIds.includes('req_l001'), 'the background order lies beyond page one');
  assert.ok(first.next_page_request_id);
  const granted = f.acquire('req_h001'); f.store.transaction(() => f.store.cancelInTransaction('req_h001', 'fixture frees the lane'));
  assert.ok(granted.claim_id);
  const second = f.store.pullQueue.list('alpha', admit, first.next_page_request_id).items.map(item => item.request_id);
  assert.equal(second[0], 'req_l001', 'the order that became head after page one was read is listed first on page two');
  assert.ok(!second.includes('req_h001'));
});

// M-107: a child whose lease ended and was requeued is a fresh grant: it passes the pull-domain
// chooser as a tail entrant, so it cannot jump an older queued order, and its grant commits the pointer.
test('a requeued acquired child does not jump an older queued order', t => {
  withW1(t, true);
  const f = fixture(t);
  f.order('req_child_requeued');
  assert.ok(f.store.pullQueue.acquire('req_child_requeued', { worker: 'alpha', subject: 'alpha', connectionId: null, claimant: 'alpha', acquisitionId: 'acq-child-first', capacity: 10, preflight: null, admit, leaseMs: 1000 }).claim_id);
  f.order('req_order_waiting'); // queued before the child is requeued, so older than its tail sequence
  f.tick(2000); // the child's short lease ends; the fence requeues it at the tail
  f.store.abandon('req_child_requeued', { actor: 'system', reason: 'lease_expired' });
  assert.equal(f.store.db.prepare("SELECT status FROM assignments WHERE request_id='req_child_requeued'").get().status, 'queued');
  assert.ok(f.childSequence('req_child_requeued') > f.sequence('req_order_waiting'), 'requeue gave the child a tail sequence');
  const pointer = () => f.store.db.prepare('SELECT next_index,generation FROM w1_domain_pointer WHERE domain=?').get(f.store.w1PullDomain('alpha', 'worker'));
  const before = pointer();
  const refused = f.refusal(() => f.store.claim('req_child_requeued', 'alpha', 'alpha', 10, null, 'alpha', 'acq-requeued-child'));
  assert.equal(refused.error, 'allocation_order');
  assert.equal(refused.head_request_id, 'req_order_waiting');
  assert.equal(f.store.db.prepare("SELECT status FROM assignments WHERE request_id='req_child_requeued'").get().status, 'queued', 'a refused regrant changes nothing');
  assert.deepEqual(pointer(), before, 'a refusal does not move the pointer');
  assert.ok(f.acquire('req_order_waiting').claim_id, 'the older order is served first');
  const granted = f.store.claim('req_child_requeued', 'alpha', 'alpha', 10, null, 'alpha', 'acq-requeued-child-2');
  assert.ok(granted.claim_id, 'once nothing older waits, the requeued child is granted');
  assert.equal(pointer().generation, before.generation + 2, 'both grants commit the pull-domain pointer');
});

// M-237 (pull half): allocation status must not count a queued pull child in the ordinary domain.
test('allocation status excludes a queued pull child from the ordinary domain', t => {
  withW1(t, true);
  const f = fixture(t);
  f.order('req_child_status');
  assert.ok(f.acquire('req_child_status').claim_id);
  f.store.abandon('req_child_status', { actor: 'system', reason: 'lease_expired' });
  f.job('req_ordinary_status');
  const domains = f.store.w1AllocationStatus().domains.filter(d => d.pool === 'alpha');
  assert.equal(domains.reduce((n, d) => n + d.queued, 0), 1, 'only the ordinary job is counted as queued');
});
