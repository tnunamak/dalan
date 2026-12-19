// W1 head of line: what a queued job that cannot be claimed (claim denied by the worker's reviewer, or an unknown owner
// delivery) does to the later jobs of its kind, and how soon a later job is woken once the head is resolved.
// Time is the injected clock: the bound is the re-wake cadence (limits.rewakeMs), never a wall-clock wait.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

process.env.DALAN_CONSUMER ??= 'owner-digest';
await import('./test-support/fixture-consumer-preload.mjs');
const { Store } = await import('./store.mjs');
process.env.DALAN_W1_LIVE = '1';
process.env.DALAN_RESUME_IDLE_MS ??= '0';

const subject = 'local-principal';
const SEC = 1000, MIN = 60_000, HOUR = 3_600_000;
const limits = { intervalMs: 10 * MIN, maxCount: 3, silenceMs: 20 * MIN, leaseMs: HOUR, laneCapacity: 10, rewakeMs: 90 * SEC, rewakeWindowMs: 2 * HOUR };

function fixture(t) {
  const root = mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP ?? path.join(os.homedir(), '.tmp'), 'dalan-w1-hol-'));
  let now = Date.parse('2026-12-14T00:00:00Z');
  const store = new Store(path.join(root, 'store.db'), { now: () => now, random: () => 0.5, capacity: 10, limits });
  t.after(() => { if (store.db.isOpen) store.db.close(); rmSync(root, { recursive: true, force: true }); });
  store.subscribe('sub_a', 'http://127.0.0.1/hook', `whsec_${Buffer.alloc(32, 7).toString('base64')}`, new Date(now + 480 * HOUR).toISOString());
  const submit = id => {
    const assignment = { schema_version: 1, request_id: id, brief: `job ${id}`, inputs: [], expected_output: 'Result', execution_scope: 'read-only' };
    store.submit(assignment, { mode: 'none' }, null, 'owner', false, null, 'normal', null, assignment, null, 'dot', null, 'none');
    now += SEC;
  };
  const claim = (id, claimant = `run-${id}`) => store.claim(id, claimant, subject, store.capacity, null, 'dot', null);
  const code = fn => { try { fn(); return 'granted'; } catch (error) { return error.code ?? String(error.message); } };
  const settle = () => store.db.prepare("UPDATE notifications SET state='delivered',attempt_started_at=COALESCE(attempt_started_at,?) WHERE kind='event' AND state IN ('pending','sending','failed')").run(store.stamp());
  const named = () => store.rewakeCandidates('sub_a', limits).map(row => row.request_id);
  return { store, submit, claim, code, settle, named, tick: ms => { now += ms; }, now: () => now };
}

test('W1 on: a job whose claim the reviewer denied still holds the head of its kind (known limit, not changed here)', t => {
  const f = fixture(t);
  for (const id of ['active', 'denied', 'later']) f.submit(id);
  const run = f.claim('active');
  f.store.progress('active', run.claim_id, 'BLOCKED: the claim of denied was denied by auto-review. I will not retry it.', subject);
  assert.ok(f.store.claimDenial('denied'), 'the denial is recorded');
  assert.equal(f.code(() => f.claim('later')), 'allocation_order', 'the real claim of the later job is refused behind the denied head');
  assert.deepEqual(f.named(), [], 'and nothing is re-woken for it');
});

test('W1 on: once the denied head is resolved, the job behind it is claimable and is woken within one re-wake interval', t => {
  const f = fixture(t);
  for (const id of ['active', 'denied', 'later']) f.submit(id);
  const run = f.claim('active');
  f.store.progress('active', run.claim_id, 'BLOCKED: the claim of denied was denied by auto-review. I will not retry it.', subject);
  f.settle();
  f.store.transaction(() => f.store.cancelInTransaction('denied', 'fixture: owner cancelled the denied job', 'owner'));
  assert.deepEqual(f.named(), ['later'], 'the later job is a re-wake candidate as soon as the head is gone');
  f.tick(limits.rewakeMs);
  f.settle();
  assert.equal(f.store.reannounceQueued(limits).announced, 1, 'one re-wake goes out within one re-wake interval');
  assert.equal(f.code(() => f.claim('later')), 'granted');
});

test('W1 on: a job behind a held owner delivery is claimable and woken within one re-wake interval', t => {
  const f = fixture(t);
  f.submit('held');
  const first = f.claim('held', 'first-run');
  f.store.db.prepare("UPDATE claims SET state='abandoned',abandoned_at=?,abandon_reason='fixture: run ended' WHERE request_id='held'").run(f.store.stamp());
  f.store.db.prepare("UPDATE assignments SET status='queued' WHERE request_id='held'").run();
  assert.ok(first.claim_id);
  f.tick(2 * HOUR);
  f.store.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at,state,attempts,attempt_id,attempt_started_at) VALUES('t3-held','t3','held',?,'sending',1,'attempt-held',?)").run(f.store.stamp(), new Date(f.now()).toISOString());
  f.store.finishAttempt('t3-held', 'attempt-held', 'uncertain', 'no acknowledgement');
  f.submit('later');
  assert.match(f.code(() => f.claim('held')), /uncertain_delivery/);
  assert.deepEqual(f.named(), ['later'], 'the held head does not hide the later job from the re-wake');
  f.settle();
  f.tick(limits.rewakeMs);
  assert.equal(f.store.reannounceQueued(limits).announced, 1, 'the later job is woken within one re-wake interval');
  assert.equal(f.code(() => f.claim('later')), 'granted', 'the real claim of the later job is granted behind the held head');
});
