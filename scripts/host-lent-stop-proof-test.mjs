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
import { createLentTools, noteAttachedClaimTools } from '../src/lent-tools.mjs';
import { Store } from '../src/store.mjs';
import { ownerIssuerFingerprint } from '../src/w1-retirement.mjs';
import { createToolRegistry } from '../src/tool-registry.mjs';
import { createHostLentStopObserver, HOST_LENT_STOP_OBSERVER } from '../src/host-lent-stop-observer.mjs';
import { fixtureEdit } from '../src/test-support/witnessed-db.mjs';

const requestId = 'host_lent_stop_fixture', worker = 'dot', subject = 'local-principal';
const command = { name: 'run_fixture', description: 'Run the fixture.', class: 'write',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handler: { kind: 'command', argv: ['/bin/true'], wall_ms: 3_600_000 } };
function submitFixture(store, payload) {
  const tail = Array(25).fill(undefined);
  tail[24] = 'owner-digest';
  return store.submit(payload, { mode: 'none' }, null, 'owner', ...tail);
}
const ACTIVE = { LoadState: 'loaded', ActiveState: 'active', Result: 'success' };
const GONE = { LoadState: 'not-found', ActiveState: 'inactive', Result: 'success' };

async function fixture(t, { start = true, otherWrite = null, observerOptions = {} } = {}) {
  let now = Date.parse('2026-12-14T00:00:00Z'), shown = ACTIVE, acquisitions = 0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-lent-stop-'));
  const store = new Store(':memory:', { now: () => now, capacity: 2, ownerIssuer: ownerIssuerFingerprint('fixture-operator-key') });
  store.limits.workerClaimSilenceMs = { [worker]: 10_000 };
  t.after(() => { store.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const systemd = { available: async () => true, unitName: id => id + '.service', launch: async () => {}, show: async () => shown, stop: async () => true, resetFailed: async () => {} };
  const environments = createLentEnvironments({ file: path.join(root, 'empty.json') });
  const source = { record: value => value };
  const lent = createLentRuns({ store, root, environments, source, systemd, now: () => now });
  const tools = createLentTools({ store, lent, environments, source, now: () => now });
  const registry = createToolRegistry({ store, handlers: tools.handlers, now: () => now });
  const take = () => store.claim(requestId, 'fixture', subject, 8, null, worker, 'attempt-' + ++acquisitions, 20_000);
  submitFixture(store, { schema_version: 1, request_id: requestId, brief: 'Run and observe the fixture.', inputs: [], expected_output: 'Result', execution_scope: 'read-only' });
  const claim = take();
  const prepared = await tools.prepareAttach(registry, [command], { requestId, worker });
  tools.commitAttach(registry, prepared, { requestId, worker });
  if (otherWrite) {
    store.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES(?,?,?,'write',?,?,1,?)")
      .run(otherWrite, 'fixture tool', '{}', JSON.stringify({ kind: 'tool_post' }), '0'.repeat(64), store.stamp());
    store.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,NULL,NULL)').run(otherWrite, worker, store.stamp());
  }
  const startCommand = async () => {
    const tool = registry.listTools(worker).tools.find(x => x.name === command.name);
    return (await registry.callTool({ worker, tool: command.name, class: 'write', args: {}, schema_hash: tool.schema_hash,
      idempotency_key: 'fixture-key', context: { subject } })).result.run_id;
  };
  let run_id = null;
  if (start) {
    run_id = await startCommand();
    for (let n = 0; lent.row(run_id).state !== 'working' && n < 20; n++) await setImmediate();
    assert.equal(lent.row(run_id).state, 'working');
  }
  const observer = createHostLentStopObserver({ store, systemd, ...observerOptions });
  const hold = () => store.db.prepare('SELECT * FROM stop_unproved_holds WHERE request_id=? ORDER BY epoch DESC LIMIT 1').get(requestId);
  const f = { store, lent, run_id, claim, take, observer, hold, startCommand, tools, tick: ms => { now += ms; }, manager: state => { shown = state; },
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

test('missing run evidence is not a nonstart witness and keeps the seat charged', async t => {
  const f = await fixture(t, { start: false });
  f.expire();
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), []);
  assert.equal(f.hold().resolved_at, null);
  assert.equal(f.lane(), 1);
});

test('a command cancelled durably while queued proves nonstart of that exact run', async t => {
  const f = await fixture(t, { start: false });
  const id = await f.startCommand();
  const cancelled = await f.lent.cancel(id,{ worker });
  assert.equal(cancelled.cause, 'cancelled_while_queued');
  assert.equal(cancelled.unit, null);
  f.expire();
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), [requestId]);
  assert.match(f.hold().resolved_by,new RegExp(`: ${id}$`));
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
  const f = await fixture(t);
  f.expire();
  await f.endRun();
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
const assertExactDispatchMarked = f => {
  const claim = f.store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(requestId);
  assert.equal(claim.claim_id, f.claim.claim_id);
  const mark = f.store.exposureMark(claim).basis;
  assert.equal(mark.edge, 'lent_command_dispatch');
  assert.deepEqual(mark.tools, [command.name]);
  assert.deepEqual(mark.kinds, { [command.name]: 'command' });
};

test('a grant revoked after the run started still holds the epoch, and only the observed stop frees it', async t => {
  const f = await fixture(t);
  assertExactDispatchMarked(f);
  f.store.db.prepare('DELETE FROM tool_grants WHERE worker=?').run('@' + worker);
  assert.deepEqual(f.store.outsideEffectTools(f.store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(requestId)), [], 'no live grant remains');
  f.expire();
  assert.match(f.hold().fence_refused, /^exposed_unproven: lent_command_dispatch at \S+ \(run_fixture\)$/);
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
  assertExactDispatchMarked(f);
  removeTool(f, 'run_fixture');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM registered_tools WHERE name='run_fixture'").get().n, 0, 'the tool is gone from the registry');
  f.expire();
  assert.match(f.hold().fence_refused, /^exposed_unproven: lent_command_dispatch at \S+ \(run_fixture\)$/);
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

test('an old mark with no recorded kind stays indeterminate: the current registry kind is not borrowed, and re-marking does not fill it', async t => {
  const f = await fixture(t);
  f.store.markWorkerExposure(worker, 'call_tool_write');
  // An older mark names the tool but recorded no kind; the tool is still registered as a command now.
  f.store.db.prepare('UPDATE claims SET effect_exposed_basis=? WHERE request_id=?').run(JSON.stringify({ edge: 'call_tool_write', tools: ['run_fixture'] }), requestId);
  assert.equal(f.store.registeredToolKind('run_fixture'), 'command', 'the current classification is a command');
  assert.equal(f.store.markWorkerExposure(worker, 'call_tool_write'), 1, 're-marking records the unknown explicitly');
  const claimRow = f.store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(requestId);
  assert.deepEqual(f.store.exposureMark(claimRow).basis.kinds, { run_fixture: 'unknown' }, 'the later kind does not retroactively fill the prior unknown');
  assert.equal(f.store.markWorkerExposure(worker, 'call_tool_write'), 0, 'the unknown is sticky, not filled on a later pass');
  f.expire(); await f.endRun(); f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), [], 'no original evidence it was a command: the hold stays');
  assert.equal(f.hold().resolved_at, null);
});

// Review M-005 (v3 lines 69-70, 223; Amendment 12 item 3): host evidence covers only the host command runs. The observer refuses
// the same epochs the fence refuses for a reason it cannot see past: a job given worker push guidance, and a worker that has not
// declared unmediated_effects. A worker that declares true is proved with the fence's residual, as recordFencedRecovery records it.
const declare = (f, value) => { const entry = f.store.workers.workers.get(worker); if (value === undefined) delete entry.unmediatedEffects; else entry.unmediatedEffects = value; };
const proveReady = async f => { f.expire(); await f.endRun(); f.tick(1_000); };

test('a job given worker push guidance keeps its hold after its host runs end: the push can still land', async t => {
  const f = await fixture(t);
  declare(f, false);
  f.store.transaction(() => f.store.db.prepare("INSERT INTO worker_push_jobs(request_id,asked_by,asked_at,guided_at,guided_worker,guided_branch) VALUES(?,'owner',?,?,?,'b')")
    .run(requestId, f.store.stamp(), f.store.stamp(), worker));
  assert.equal(f.store.workerPushGuided(requestId), true);
  await proveReady(f);
  assert.deepEqual(await f.observer.sweep(), []);
  assert.equal(f.hold().resolved_at, null);
  assert.equal(f.lane(), 1, 'the lane stays held');
});

test('a worker that has not declared unmediated_effects keeps its hold after its host runs end', async t => {
  const f = await fixture(t);
  declare(f, undefined);
  await proveReady(f);
  assert.deepEqual(await f.observer.sweep(), []);
  assert.equal(f.hold().resolved_at, null);
});

test('a worker that declares unmediated effects is proved stopped with the residual recorded; one that declares none has no residual', async t => {
  const open = await fixture(t);
  declare(open, true);
  await proveReady(open);
  assert.deepEqual(await open.observer.sweep(), [requestId]);
  assert.equal(open.hold().resolution, 'stop_proved');
  assert.equal(open.hold().residual, 'worker_unmediated_effects_possible');
  const closed = await fixture(t);
  declare(closed, false);
  await proveReady(closed);
  assert.deepEqual(await closed.observer.sweep(), [requestId]);
  assert.equal(closed.hold().residual, null);
});

// Review M-071 (v3 lines 70, 225): an owner cancel of a held command job keeps the hold with the owner's reason; host proof frees it.
test('a job the owner cancelled while held is freed by the observed stop', async t => {
  const f = await fixture(t);
  declare(f, false);
  f.expire();
  f.store.transaction(() => f.store.cancelInTransaction(requestId, 'owner changed plans', 'owner'));
  assert.equal(f.status(), 'cancelled');
  assert.equal(f.lane(), 1, 'the cancel is a stop request only: the lane stays charged');
  await f.endRun();
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), [requestId]);
  assert.equal(f.hold().resolution, 'stop_proved');
  assert.equal(f.lane(), 2);
  assert.equal(f.status(), 'cancelled', 'the job stays ended');
});

// Review M-072 (v3 line 236): a pass reads at most 50 holds, but older holds the observer cannot prove never starve a newer one.
test('more than 50 older unprovable holds do not starve a newer provable hold', async t => {
  const f = await fixture(t);
  declare(f, false);
  const stuck = Array.from({ length: 60 }, (_, n) => `stuck_${String(n).padStart(2, '0')}`);
  for (const id of stuck) {
    submitFixture(f.store, { schema_version: 1, request_id: id, brief: 'Stay held.', inputs: [], expected_output: 'Result', execution_scope: 'read-only' });
    // An ended job whose hold names no claim of its own: the observer can never prove it.
    f.store.transaction(() => f.store.cancelInTransaction(id, 'execution_unknown', 'system'));
    fixtureEdit(f.store.db, () => f.store.db.prepare("INSERT INTO stop_unproved_holds(request_id,claim_id,epoch,worker,subject,reason,held_at) VALUES(?,?,1,?,?,'fixture: not provable',?)")
      .run(id, 'missing-' + id, worker, subject, f.store.stamp()));
    f.tick(1);
  }
  f.expire();
  await f.endRun();
  f.tick(1_000);
  const resolved = [...await f.observer.sweep(), ...await f.observer.sweep()];
  assert.deepEqual(resolved, [requestId], 'the newer hold is examined within two passes');
  assert.equal(f.hold().resolution, 'stop_proved');
});


test('an incomplete manager reply is not stop evidence for a recorded ended run', async t => {
  const f = await fixture(t);
  f.expire();
  await f.endRun();
  f.manager({ LoadState: 'loaded' });
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), []);
  assert.equal(f.hold().resolved_at, null);
  assert.equal(f.lane(), 1);
  f.manager(GONE);
  assert.deepEqual(await f.observer.sweep(), [requestId]);
});

test('the authorized command dispatch writes its epoch exposure before the positive run receipt', async t => {
  const f = await fixture(t);
  const mark=f.store.exposureMark({request_id:requestId,claim_id:f.claim.claim_id});
  assert.equal(mark.basis.edge,'lent_command_dispatch');
  assert.deepEqual(mark.basis.tools,[command.name]);
  assert.equal(f.lent.row(f.run_id).claim_epoch,f.claim.epoch);
});


test('both claim and Get attach an exact epoch mark for the authorized tool names they show', async t => {
  for(const get of [false,true]){
    const f=await fixture(t,{start:false});
    const response=get?f.store.get(requestId):f.claim;
    assert.equal(noteAttachedClaimTools(f.store,response,{worker,subject,names:f.tools.attachedNames(requestId)}),true);
    const mark=f.store.exposureMark({request_id:requestId,claim_id:f.claim.claim_id});
    assert.equal(mark.basis.edge,get?'attached_tools_get':'attached_tools_grant');
    assert.deepEqual(mark.basis.tools,[command.name],'read and fenced cancel verbs add no outside authority');
  }
});
