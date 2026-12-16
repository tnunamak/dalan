// After the legacy cutover (Amendment 6 W1-19) a queued unnamed-legacy job gets no fresh grant. The
// status queue counts, the pickup list and list_pending must say so: a job no claim can start is
// neither "queued live" work (dispatch_gap), nor an offer a worker is told to claim first.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { UNNAMED_LEGACY } from './consumer.mjs';
import { withConsumer } from './test-support/fixture-consumer.mjs';
import { W1_LEGACY_ADMISSION_CUTOVER_RELEASE as CUTOVER } from './w1-chooser.mjs';
process.env.DALAN_W1_LIVE = '1';

const start = Date.parse('2026-12-15T00:00:00Z');
const limits = { intervalMs: 600000, maxCount: 3, silenceMs: 1200000, leaseMs: 3600000, laneCapacity: 10 };
const BEFORE = (([a, b, c]) => `${a}.${b}.${c - 1}`)(CUTOVER.split('.').map(Number));
const body = id => ({ schema_version: 1, request_id: id, brief: `legacy status ${id}`, inputs: [], expected_output: 'Result', execution_scope: 'read-only' });

function fixture(t) {
  const root = mkdtempSync(path.join(os.homedir(), '.tmp', 'dalan-w1-legacy-status-'));
  const file = path.join(root, 'store.db');
  let now = start;
  const stores = [];
  const open = release => { const s = new Store(file, { now: () => now, random: () => 0.5, capacity: 10, limits, release }); stores.push(s); return s; };
  t.after(() => { for (const s of stores) if (s.db.isOpen) s.db.close(); rmSync(root, { recursive: true, force: true }); });
  return { open, tick: (ms = 1000) => { now += ms; } };
}
const listed = store => store.listPending('dot').filter(x => x.kind === 'assignment').map(x => x.request_id);

test('after the cutover a queued unnamed-legacy job is not queued-live, not listed and opens no pickup', t => {
  const { open, tick } = fixture(t);
  const before = open(BEFORE);
  for (const id of ['LEG1', 'LEG2']) { before.submit(...withConsumer(Store, [body(id), { mode: 'none' }, null, 'owner'], UNNAMED_LEGACY)); tick(); }
  before.submit(...withConsumer(Store, [body('NAMED'), { mode: 'none' }, null, 'owner'], 'owner-digest'));
  assert.deepEqual(listed(before), ['LEG1', 'LEG2', 'NAMED'], 'before the cutover legacy work is offered');
  assert.equal(before.status().dispatch.queued_live, 3);
  before.db.close();

  const after = open(CUTOVER);
  assert.deepEqual(listed(after), ['NAMED'], 'list_pending offers only what a claim can start');
  const status = after.status();
  assert.equal(status.dispatch.queued_live, 1, 'dispatch counts only claimable queued work');
  assert.equal(status.by_worker['dot'].queued_live, 1);
  assert.deepEqual(after.deadlineEligibleJobs('dot').map(row => row.request_id), ['NAMED'], 'no pickup deadline opens for a job no grant can follow');
});

test('after the cutover only unnamed-legacy work queued: no wake, no admission slot used, no unclaimed alarm', t => {
  const { open, tick } = fixture(t);
  const before = open(BEFORE);
  for (const id of ['LEG1', 'LEG2']) { before.submit(...withConsumer(Store, [body(id), { mode: 'none' }, null, 'owner'], UNNAMED_LEGACY)); tick(); }
  assert.equal(before.hasWakeFor('dot'), true, 'before the cutover legacy work wakes the worker');
  assert.equal(before.admissionQueueCounts('dot', 'normal', false).queued, 2);
  before.db.close();

  const after = open(CUTOVER);
  tick(3 * 3600000);
  assert.equal(after.hasWakeFor('dot'), false, 'a worker is not woken for work no claim can start');
  assert.equal(after.admissionQueueCounts('dot', 'normal', false).queued, 0, 'refused work takes no admission room');
  assert.equal(after.unclaimedAfterReannounce(limits, 'dot').count, 0, 'refused work is not reported as unclaimed');
  assert.ok(!after.liveness(limits, undefined, 'dot').items.some(i => i.request_id.startsWith('LEG')), 'refused work is not classified as waiting on the worker');
});

// R-13 backstop: after the cutover no new row may be created whose final consumer is unnamed-legacy,
// whether the caller passes it explicitly or passes none; the refusal writes no row.
test('after the cutover a new job with no consumer (or unnamed-legacy) is refused consumer_required, no row', t => {
  const { open } = fixture(t);
  const after = open(CUTOVER);
  assert.throws(() => after.submit(...withConsumer(Store, [body('LEGNEW'), { mode: 'none' }, null, 'owner'], UNNAMED_LEGACY)), /consumer_required/);
  assert.equal(after.db.prepare("SELECT count(*) n FROM assignments WHERE request_id='LEGNEW'").get().n, 0);
  const raw = Store.prototype.submitInTransaction.unwrapped ?? Store.prototype.submitInTransaction;
  assert.throws(() => after.transaction(() => raw.call(after, body('NONEW'), { mode: 'none' }, null, 'owner')), /consumer_required/);
  assert.equal(after.db.prepare("SELECT count(*) n FROM assignments WHERE request_id='NONEW'").get().n, 0);
});

test('before the cutover the legacy stamp still works for a new job with no consumer', t => {
  const { open } = fixture(t);
  const before = open(BEFORE);
  before.submit(...withConsumer(Store, [body('LEGBEFORE'), { mode: 'none' }, null, 'owner'], UNNAMED_LEGACY));
  assert.equal(before.db.prepare("SELECT consumer FROM assignments WHERE request_id='LEGBEFORE'").get().consumer, UNNAMED_LEGACY);
  const raw = Store.prototype.submitInTransaction.unwrapped ?? Store.prototype.submitInTransaction;
  before.transaction(() => raw.call(before, body('NONEBEFORE'), { mode: 'none' }, null, 'owner'));
  assert.equal(before.db.prepare("SELECT consumer FROM assignments WHERE request_id='NONEBEFORE'").get().consumer, UNNAMED_LEGACY);
});
