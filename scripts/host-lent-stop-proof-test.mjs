#!/usr/bin/env node
// v3 rows A-28, A-44, A-57: a held job whose only outside effects are host command runs is freed by one thing: the host
// showing every run of that epoch stopped (the run records say ended, and a fresh systemd read after the hold says the unit
// is not active), or showing that none started. Anything else, including a write tool the host cannot see, keeps the hold.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createLentEnvironments } from '../src/lent-env.mjs';
import { createLentRuns } from '../src/lent-run.mjs';
import { createLentTools } from '../src/lent-tools.mjs';
import { Store } from '../src/store.mjs';
import { createToolRegistry } from '../src/tool-registry.mjs';
import { createHostLentStopObserver, HOST_LENT_STOP_OBSERVER } from '../src/host-lent-stop-observer.mjs';
import { fixtureEdit } from '../src/test-support/witnessed-db.mjs';

const requestId = 'host_lent_stop_fixture', worker = 'dot', subject = 'local-principal';
const command = { name: 'run_fixture', description: 'Run the fixture.', class: 'write',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handler: { kind: 'command', argv: ['/bin/true'], wall_ms: 3_600_000 } };
const ACTIVE = { LoadState: 'loaded', ActiveState: 'active', Result: 'success' };
const GONE = { LoadState: 'not-found', ActiveState: 'inactive', Result: 'success' };

async function fixture(t, { start = true, otherWrite = null, observerOptions = {} } = {}) {
  let now = Date.parse('2026-12-14T00:00:00Z'), shown = ACTIVE, acquisitions = 0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-lent-stop-'));
  const store = new Store(':memory:', { now: () => now, capacity: 2 });
  store.limits.workerClaimSilenceMs = { [worker]: 10_000 };
  t.after(() => { store.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const systemd = { available: async () => true, unitName: id => id + '.service', launch: async () => {}, show: async () => shown, stop: async () => true, resetFailed: async () => {} };
  const environments = createLentEnvironments({ file: path.join(root, 'empty.json') });
  const source = { record: value => value };
  const lent = createLentRuns({ store, root, environments, source, systemd, now: () => now });
  const tools = createLentTools({ store, lent, environments, source, now: () => now });
  const registry = createToolRegistry({ store, handlers: tools.handlers, now: () => now });
  const take = () => store.claim(requestId, 'fixture', subject, 8, null, worker, 'attempt-' + ++acquisitions, 20_000);
  store.submit({ schema_version: 1, request_id: requestId, brief: 'Run and observe the fixture.', inputs: [], expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner');
  const claim = take();
  const prepared = await tools.prepareAttach(registry, [command], { requestId, worker });
  tools.commitAttach(registry, prepared, { requestId, worker });
  if (otherWrite) {
    store.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES(?,?,?,'write',?,?,1,?)")
      .run(otherWrite, 'fixture tool', '{}', JSON.stringify({ kind: 'tool_post' }), '0'.repeat(64), store.stamp());
    store.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,NULL,NULL)').run(otherWrite, worker, store.stamp());
  }
  let run_id = null;
  if (start) {
    // A direct call_tool_write: the only way a command tool runs.
    const tool = registry.listTools(worker).tools.find(x => x.name === command.name);
    ({ run_id } = (await registry.callTool({ worker, tool: command.name, class: 'write', args: {}, schema_hash: tool.schema_hash, idempotency_key: 'fixture-key' })).result);
    for (let n = 0; lent.row(run_id).state !== 'working' && n < 20; n++) await setImmediate();
    assert.equal(lent.row(run_id).state, 'working');
  }
  const observer = createHostLentStopObserver({ store, systemd, ...observerOptions });
  const hold = () => store.db.prepare('SELECT * FROM stop_unproved_holds WHERE request_id=? ORDER BY epoch DESC LIMIT 1').get(requestId);
  const f = { store, lent, run_id, claim, take, observer, hold, tick: ms => { now += ms; }, manager: state => { shown = state; },
    lane: () => store.freeLanes(subject, worker, 2, 2), status: () => store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(requestId).status,
    // The worker goes quiet and the lease runs out: the sweep holds the epoch (the fence cannot prove an outside effect stopped).
    expire() { f.tick(5 * 60_000); const swept = store.sweepStaleLeases(); assert.deepEqual([...swept], []); assert.deepEqual(swept.held, [requestId]); },
    // The run ends the way a real one does: exit record, manager inactive, reconcile.
    async endRun() { fs.writeFileSync(path.join(lent.runDir(run_id), 'exit.json'), JSON.stringify({ code: 0, signal: null, ended_at: new Date(now).toISOString() })); shown = { ...GONE, LoadState: 'loaded' }; assert.equal((await lent.reconcile(run_id)).state, 'succeeded'); } };
  return f;
}

test('a still-running host run keeps the hold across sweeps and its lane stays charged', async t => {
  const f = await fixture(t);
  f.expire();
  for (let n = 0; n < 3; n++) { f.tick(60_000); assert.deepEqual(await f.observer.sweep(), []); f.store.sweepStaleLeases(); }
  assert.equal(f.hold().resolved_at, null);
  assert.equal(f.status(), 'claimed');
  assert.equal(f.lane(), 1, 'the held epoch still occupies its lane');
  assert.throws(() => f.take(), /stop_unproved/, 'no other run gets the job');
});

test('once every run of the epoch has ended the next sweep proves the stop and the job requeues', async t => {
  const f = await fixture(t);
  f.expire();
  await f.endRun();
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), [requestId]);
  const row = f.hold();
  assert.equal(row.resolution, 'stop_proved');
  assert.match(row.resolved_by, new RegExp(`^observer:${HOST_LENT_STOP_OBSERVER}: at \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z: ${f.run_id}$`));
  assert.ok(Date.parse(row.resolved_by.match(/ at (\S+): /)[1]) > Date.parse(row.held_at), 'the manager was read after the hold began');
  // The stop request, the revocation and the observed stop are three records; the observer wrote only the third: the hold
  // resolution and its append-only event naming the evidence (W1-22).
  const revocations = f.store.db.prepare("SELECT actor,outcome,reason FROM lifecycle_events WHERE request_id=? AND type='revoke_grant' ORDER BY id").all(requestId);
  assert.deepEqual(revocations.map(e => [e.actor, e.outcome]), [['system', 'done'], [`observer:${HOST_LENT_STOP_OBSERVER}`, 'confirmed']]);
  assert.equal(revocations[1].reason, `stop_proved: ${row.resolved_by}`);
  assert.equal(f.lent.row(f.run_id).cancel_requested_at, null);
  assert.deepEqual([...f.store.sweepStaleLeases()], [requestId], 'the next sweep requeues it');
  assert.equal(f.status(), 'queued');
  assert.equal(f.lane(), 2);
  assert.equal(f.take().epoch, 2);
});

test('a run record that says ended is not enough while the manager still shows the unit active', async t => {
  const f = await fixture(t);
  f.expire();
  await f.endRun();
  f.manager(ACTIVE);
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), []);
  assert.equal(f.hold().resolved_at, null);
});

test('an epoch that started no host run is proved by non-start and records none', async t => {
  const f = await fixture(t, { start: false });
  f.expire();
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), [requestId]);
  assert.match(f.hold().resolved_by, /^observer:host-lent-runs: at \S+: none$/);
  assert.deepEqual([...f.store.sweepStaleLeases()], [requestId]);
  assert.equal(f.lane(), 2);
});

test('a held job that also has a write tool the host cannot see stays held', async t => {
  const f = await fixture(t, { otherWrite: 'fixture_publish' });
  f.expire();
  await f.endRun();
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), []);
  assert.match(f.hold().fence_refused, /fixture_publish/);
  assert.equal(f.hold().resolved_at, null);
});

test('a host check of the job that is running or not verified stopped keeps the hold', async t => {
  const f = await fixture(t, { start: false });
  f.expire();
  const insert = f.store.db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified) VALUES(?,?,?,?,?,?,?,?)");
  insert.run('chk-running', requestId, f.claim.claim_id, 'c', 'd', 'running', f.store.stamp(), null);
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), []);
  f.store.db.prepare("UPDATE check_jobs SET status='failed',finished_at=? WHERE id='chk-running'").run(f.store.stamp());
  assert.deepEqual(await f.observer.sweep(), [], 'finished but its stop is not verified');
  f.store.db.prepare("UPDATE check_jobs SET stop_verified=1 WHERE id='chk-running'").run();
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), [requestId]);
});

test('only an open hold of the claim\'s current epoch is resolved', async t => {
  const f = await fixture(t, { start: false });
  f.expire();
  f.tick(1_000);
  fixtureEdit(f.store.db, () => f.store.db.prepare('UPDATE stop_unproved_holds SET epoch=? WHERE request_id=?').run(f.claim.epoch + 1, requestId));
  assert.deepEqual(await f.observer.sweep(), [], 'a row of another epoch is not resolved');
  fixtureEdit(f.store.db, () => f.store.db.prepare('UPDATE stop_unproved_holds SET epoch=? WHERE request_id=?').run(f.claim.epoch, requestId));
  f.store.db.prepare("UPDATE stop_unproved_holds SET resolved_at=?,resolution='holder_returned' WHERE request_id=?").run(f.store.stamp(), requestId);
  assert.deepEqual(await f.observer.sweep(), [], 'a closed row is not resolved again');
  assert.equal(f.hold().resolution, 'holder_returned');
});

test('a native protocol job is left alone', async t => {
  const f = await fixture(t, { start: false });
  f.expire();
  f.store.isProtocolJob = id => id === requestId;
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), []);
  assert.equal(f.hold().resolved_at, null);
});

test('red check: without the ended-run condition a run the records still show working would be called stopped', async t => {
  const f = await fixture(t, { observerOptions: { runEnded: () => true } });
  f.expire();
  f.manager({ ...GONE, LoadState: 'loaded' }); // the unit is gone from the manager, but no reconcile has recorded the end
  assert.equal(f.lent.row(f.run_id).state, 'working');
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), [requestId], 'the condition is what held it');
  const guarded = await fixture(t);
  guarded.expire();
  guarded.manager({ ...GONE, LoadState: 'loaded' });
  guarded.tick(1_000);
  assert.deepEqual(await guarded.observer.sweep(), [], 'with the condition on, the same state stays held');
  assert.equal(guarded.hold().resolved_at, null);
});

// W1-22 (v3 W1.2): after exposure an epoch is released only by qualified exact-continuity evidence. A grant revoked after the
// run started does not take the exposure back: the Store's disclosure mark keeps the epoch held, and the observer reads the
// marked tools, so the same observed stop that frees a live-granted epoch frees this one, and nothing else does.
test('a grant revoked after the run started still holds the epoch, and only the observed stop frees it', async t => {
  const f = await fixture(t);
  assert.equal(f.store.markWorkerExposure(worker, 'call_tool_write'), 1, 'the tool edge marked the epoch before the dispatch');
  f.store.db.prepare('DELETE FROM tool_grants WHERE worker=?').run('@' + worker);
  assert.deepEqual(f.store.outsideEffectTools(f.store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(requestId)), [], 'no live grant remains');
  f.expire();
  assert.match(f.hold().fence_refused, /^exposed_unproven: call_tool_write at \S+ \(run_fixture\)$/);
  f.tick(60_000);
  assert.deepEqual(await f.observer.sweep(), [], 'the run is still working: no evidence, the hold stays');
  assert.equal(f.hold().resolved_at, null);
  assert.equal(f.lane(), 1);
  await f.endRun();
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), [requestId]);
  assert.equal(f.hold().resolution, 'stop_proved');
  assert.deepEqual([...f.store.sweepStaleLeases()], [requestId]);
  assert.equal(f.lane(), 2);
});

// Review P2-4 (W1-22): the mark records each marked tool's handler kind, so a command tool the owner removes afterwards can still be
// proved stopped. Before this, the observer looked the kind up in the live registry, found nothing, and held the lane forever.
const removeTool = (f, name) => {
  f.store.db.prepare('DELETE FROM tool_grants WHERE tool=?').run(name);
  f.store.db.prepare('DELETE FROM registered_tools WHERE name=?').run(name);
};

test('a marked command tool removed from the registry afterwards can still be proved stopped from the recorded kind', async t => {
  const f = await fixture(t);
  assert.equal(f.store.markWorkerExposure(worker, 'call_tool_write'), 1);
  removeTool(f, 'run_fixture');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM registered_tools WHERE name='run_fixture'").get().n, 0, 'the tool is gone from the registry');
  f.expire();
  assert.match(f.hold().fence_refused, /^exposed_unproven: call_tool_write at \S+ \(run_fixture\)$/);
  f.tick(60_000);
  assert.deepEqual(await f.observer.sweep(), [], 'the run is still working: no evidence, the hold stays');
  await f.endRun();
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), [requestId], 'every run of the epoch has ended, so the stop is proved from the recorded kind');
  assert.equal(f.hold().resolution, 'stop_proved');
  const claimRow = f.store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(requestId);
  assert.deepEqual(f.store.exposureMark(claimRow).basis.kinds, { run_fixture: 'command' }, 'the mark recorded the kind at mark time');
});

test('fails closed: a marked tool whose kind was never recorded, or whose kind changed, keeps the hold when the registry no longer shows a command', async t => {
  // An older mark (written before kinds were recorded) names the tool only; once the tool is gone nothing says it was a command.
  const old = await fixture(t);
  old.store.markWorkerExposure(worker, 'call_tool_write');
  old.store.db.prepare('UPDATE claims SET effect_exposed_basis=? WHERE request_id=?').run(JSON.stringify({ edge: 'call_tool_write', tools: ['run_fixture'] }), requestId);
  removeTool(old, 'run_fixture');
  old.expire(); await old.endRun(); old.tick(1_000);
  assert.deepEqual(await old.observer.sweep(), [], 'an unknown kind keeps the hold');
  assert.equal(old.hold().resolved_at, null);
  // The name was re-registered as another kind and marked again: not only a command, so the hold stays.
  const swapped = await fixture(t);
  swapped.store.markWorkerExposure(worker, 'call_tool_write');
  removeTool(swapped, 'run_fixture');
  swapped.store.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES('run_fixture','x','{}','write',?,?,1,?)")
    .run(JSON.stringify({ kind: 'tool_post' }), '0'.repeat(64), swapped.store.stamp());
  swapped.store.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,NULL,NULL)').run('run_fixture', worker, swapped.store.stamp());
  assert.equal(swapped.store.markWorkerExposure(worker, 'call_tool_write'), 1, 'a changed kind updates the mark');
  swapped.expire(); await swapped.endRun(); swapped.tick(1_000);
  assert.deepEqual(await swapped.observer.sweep(), [], 'a name that was a command and is now another kind is not provable');
  assert.equal(swapped.hold().resolved_at, null);
});
