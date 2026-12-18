import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createT3Destination } from '../src/destinations/t3.mjs';
import { Store } from '../src/store.mjs';
// The W2 gate is open in this fixture: these tests drive the T3 transport; scripts/t3-w2-gate-test.mjs drives the gate.
const openT3Gate={claimThread:()=>({state:'sending',effectKey:'fixture'}),settleThread:()=>({ok:true})};

const requestId = 'req_held_notice_fixture';
const thread = 'thread-held-fixture';
const environment = 'local-fixture';
const row = { request_id: requestId, status: 'claimed', thread_id: thread, environment_id: environment };
const blocker = { id: 'evt_blocker_fixture', kind: 'blocker', request_id: requestId, body: '{"note":"private fixture question"}' };
const noSend = async () => assert.fail('fixture unexpectedly sent a notification');
const started = { attempts: 0, attempt_id: 'fixture_attempt' };

test('a resolved held watch leaves the held-delivery queue even if muted', async t => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  const payload = { schema_version: 1, request_id: requestId, brief: 'Fixture', expected_output: 'Done',
    inputs: [], scope_paths: [], execution_scope: 'read-only' };
  store.submit(payload, { mode: 't3', threadId: thread }, environment, 'fixture-owner');
  const id = 'evt_superseded_watch';
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at) VALUES(?,'watch',?,?)")
    .run(id, requestId, new Date().toISOString());
  store.holdDelivery(id, 'thread held');
  assert.equal(store.heldDeliveries().length, 1);
  const destination = createT3Destination({ w2Wake: openT3Gate, store, quiet: () => 'assignment delivery muted',
    inspectThread: async () => assert.fail('superseded watch does not need inspection') });
  assert.deepEqual(await destination.releaseHeld(), []);
  assert.equal(store.heldDeliveries().length, 0);
  assert.equal(store.get(requestId).delivery.find(item => item.id === id).state, 'suppressed');
});

test('a deleted thread clears the hold and keeps the notification available to a waiter', async t => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  const payload = { schema_version: 1, request_id: requestId, brief: 'Fixture', expected_output: 'Done',
    inputs: [], scope_paths: [], execution_scope: 'read-only' };
  store.submit(payload, { mode: 't3', threadId: thread }, environment, 'fixture-owner');
  store.db.prepare('INSERT INTO notifications(id,kind,request_id,body,created_at) VALUES(?,?,?,?,?)')
    .run(blocker.id, blocker.kind, requestId, blocker.body, new Date().toISOString());
  store.holdDelivery(blocker.id, 'thread held');
  const destination = createT3Destination({ w2Wake: openT3Gate, store, quiet: () => null, inspectThread: async () => ({ state: 'deleted' }) });
  assert.deepEqual(await destination.releaseHeld(), []);
  assert.equal(store.heldDeliveries().length, 0);
  assert.equal(store.claimWaiterDelivery(requestId, 0).id, blocker.id);
});

test('permanently malformed stored messages are suppressed before a send', async () => {
  const logs = [];
  const destination = createT3Destination({ w2Wake: openT3Gate, store: { get: () => row, breakNoticeMoot() { assert.fail('malformed break reached store'); } },
    callT3: noSend, log: entry => logs.push(entry), env: {} });
  for (const [kind, body] of [['blocker', '{"note":"truncated'], ['blocker', '{"note":7}'], ['break', '{']]) {
    const result = await destination.send({ ...blocker, kind, body }, { started });
    assert.deepEqual(result, { state: 'suppressed', reason: 'invalid stored delivery body', sendStarted: false });
  }
  assert.equal(logs.length, 3);
  assert.ok(logs.every(entry => entry.reason === 'invalid stored delivery body'));
});

test('dry-run logs, send failures, and reconciliation omit private text', async () => {
  const logs = [];
  const argv = ['fixture-thread'];
  const store = { get: () => row, paused: () => false };
  const dry = createT3Destination({ w2Wake: openT3Gate, store, env: { DALAN_T3_DRY_RUN: '1' }, callT3: noSend, log: entry => logs.push(entry) });
  assert.equal((await dry.send(blocker, { started, argv })).state, 'delivered');
  assert.deepEqual(logs, [{ kind: 't3_dry_run', event_id: blocker.id, state: 'delivered' }]);

  const backendFailure = async () => { throw new Error('private fixture diagnostic'); };
  const destination = createT3Destination({ w2Wake: openT3Gate, store, env: {}, quiet: () => null, inspectThread: async () => ({ state: 'active' }),
    callT3: backendFailure, reconcileMarker: backendFailure });
  assert.deepEqual(await destination.send(blocker, { started, argv }), { state: 'uncertain', reason: 'T3 send unconfirmed', sendStarted: true });
  assert.deepEqual(await destination.reconcile(blocker, row), { state: 'ambiguous', reason: 'T3 reconciliation unavailable' });
});
