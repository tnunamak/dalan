import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createLentEnvironments } from './lent-env.mjs';
import { createLentRuns } from './lent-run.mjs';
import { createLentTools } from './lent-tools.mjs';
import { Store } from './store.mjs';
import { createToolRegistry } from './tool-registry.mjs';
import { compileSchema, validateValue } from './schema-subset.mjs';
import { createSavedTools } from './saved-tools.mjs';

const requestId = 'lent_activity_fixture', worker = 'dot', subject = 'local-principal';
// The attached lent command acts outside the claim fence, so expiry holds the job (stop_unproved) instead of requeueing it.
// `expired` lists what a sweep expired: requeued ids plus held ids.
const expired = store => { const swept = store.sweepStaleLeases(); return [...swept, ...(swept.held ?? [])]; };
const heldReason = (store, claim) => store.stopUnprovedHold(requestId, claim.claim_id)?.reason;
const command = {
  name: 'run_fixture', description: 'Run the fixture.', class: 'write',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handler: { kind: 'command', argv: ['/bin/true'], wall_ms: 60_000 },
};

async function fixture(t, { claimMs = 20_000, hardMs = null, wallMs = command.handler.wall_ms, capMs = null } = {}) {
  let now = Date.parse('2026-12-12T23:55:00Z'), shown = { LoadState: 'loaded', ActiveState: 'active', Result: 'success' };
  let starts = 0, acquisitions = 0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lent-claim-'));
  const store = new Store(':memory:', { now: () => now });
  store.limits.workerClaimSilenceMs = { [worker]: 10_000 };
  if (capMs !== null) store.limits.workerRunCapMs = { [worker]: capMs };
  t.after(() => { store.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const systemd = {
    available: async () => true, unitName: id => id + '.service',
    launch: async () => { starts++; }, show: async () => shown,
    stop: async () => true, resetFailed: async () => {},
  };
  const environments = createLentEnvironments({ file: path.join(root, 'empty.json') });
  const source = { record: value => value };
  const lent = createLentRuns({ store, root, environments, source, systemd, now: () => now });
  const tools = createLentTools({ store, lent, environments, source, now: () => now });
  const registry = createToolRegistry({ store, handlers: tools.handlers, now: () => now });
  const take = () => store.claim(requestId, 'lent-fixture', subject, 8, null, worker, 'attempt-' + ++acquisitions, claimMs, null, null, null, hardMs);
  store.submit({ schema_version: 1, request_id: requestId, brief: 'Run and observe the fixture.', inputs: [],
    expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner');
  const claim = take();
  const prepared = await tools.prepareAttach(registry, [{ ...command, handler: { ...command.handler, wall_ms: wallMs } }], { requestId, worker });
  tools.commitAttach(registry, prepared, { requestId, worker });
  const call = async (name, args, who = worker) => {
    const tool = registry.listTools(who).tools.find(x => x.name === name);
    return (await registry.callTool({ worker: who, tool: name, class: tool.class, args, schema_hash: tool.schema_hash,
      ...(tool.class === 'write' ? { idempotency_key: 'fixture-key' } : {}) })).result;
  };
  const { run_id } = await call(command.name, {});
  for (let n = 0; lent.row(run_id).state !== 'working' && n < 20; n++) await setImmediate();
  const current = () => store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(requestId);
  assert.equal(lent.row(run_id).state, 'working');
  return { store, lent, registry, run_id, claim, take, call, current, starts: () => starts,
    tick: ms => { now += ms; }, manager: state => { shown = state; }, now: () => now };
}

test('a quiet active lent run survives silence and renews its normal lease', async t => {
  const f = await fixture(t);
  const deadline = Date.parse(f.current().lease_deadline_at);
  f.tick(12_000);
  assert.deepEqual(f.store.sweepStaleLeases(), []);
  assert.equal(f.current().state, 'active');
  await f.lent.reconcile(f.run_id);
  assert.ok(Date.parse(f.current().lease_deadline_at) > deadline);
  assert.equal(f.current().last_successful_work_at, new Date(f.now()).toISOString());
  assert.equal(f.starts(), 1);
});

test('new output counts once if the manager is unavailable', async t => {
  const f = await fixture(t);
  f.manager(null);
  f.tick(11_000);
  fs.appendFileSync(path.join(f.lent.runDir(f.run_id), 'out.log'), 'local fixture progress\n');
  await f.lent.reconcile(f.run_id);
  const renewed = f.current().lease_deadline_at;
  assert.equal(f.current().last_successful_work_at, new Date(f.now()).toISOString());
  f.tick(1_000);
  await f.lent.reconcile(f.run_id);
  assert.equal(f.current().lease_deadline_at, renewed);
});

test('ordinary silence expiry applies after the run ends', async t => {
  const f = await fixture(t);
  f.tick(12_000);
  const time = new Date(f.now()).toISOString();
  fs.writeFileSync(path.join(f.lent.runDir(f.run_id), 'exit.json'), JSON.stringify({ code: 0, signal: null, ended_at: time }));
  f.manager({ LoadState: 'loaded', ActiveState: 'inactive', Result: 'success' });
  assert.equal((await f.lent.reconcile(f.run_id)).state, 'succeeded');
  assert.equal(f.current().last_successful_work_at, time);
  f.tick(9_999);
  assert.deepEqual(f.store.sweepStaleLeases(), []);
  f.tick(1);
  assert.deepEqual(expired(f.store), [requestId]);
  assert.match(heldReason(f.store, f.claim), /^silent:/);
});

test('the lent wall limit and a separate hard claim deadline still win', async t => {
  const wall = await fixture(t, { claimMs: 120_000 });
  wall.tick(60_000);
  const before = wall.current().lease_deadline_at;
  await wall.lent.reconcile(wall.run_id); // A stale manager result cannot buy more time after the wall limit.
  assert.equal(wall.current().lease_deadline_at, before);
  assert.deepEqual(expired(wall.store), [requestId]);
  const hard = await fixture(t, { hardMs: 5_000 });
  hard.tick(4_500);
  await hard.lent.reconcile(hard.run_id);
  assert.equal(Date.parse(hard.current().lease_deadline_at), hard.now() + 500);
  hard.tick(500);
  assert.deepEqual(expired(hard.store), [requestId]);
});

test('reclaim follows the same run despite newer receipts without lending it to the new lease', async t => {
  const f = await fixture(t);
  f.store.releaseWorkerClaim(requestId, f.claim.claim_id, f.claim.epoch, 'Reconnect', { subject, worker });
  const next = f.take();
  assert.equal(next.epoch, f.claim.epoch + 1);
  const insert = f.store.db.prepare(`INSERT INTO lent_runs(id,worker,request_id,tool,schema_hash,idempotency_key,inputs_digest,args_digest,argv,env_name,dir,state,resources,wall_ms,sources,plan,created_at)
    VALUES(?,?,?,'fixture','h','k','i','a','[]','default',?,'succeeded','[]',1000,'{}','{}',?)`);
  for (let n = 0; n < 21; n++) insert.run(n.toString(16).padStart(16,'0'), worker, 'other_fixture', f.lent.runDir(f.run_id), new Date(f.now()+n+1).toISOString());
  const first = (await f.call('run_follow', {})).runs[0];
  assert.equal(first.request_id, requestId);
  assert.equal(first.run_id, f.run_id);
  assert.equal(f.starts(), 1);
  assert.equal(f.store.get(requestId).claim.epoch, next.epoch);
  assert.equal(f.lent.forRequest(requestId)[0].id, f.run_id);
  assert.equal((await f.call('run_follow', { run_id: first.run_id })).state, 'working');
  f.registry.grant('run_follow', 'muse');
  assert.deepEqual((await f.call('run_follow', {}, 'muse')).runs, []);
  f.tick(10_000);
  await f.lent.reconcile(f.run_id);
  assert.equal(f.current().last_successful_work_at, null);
  assert.deepEqual(expired(f.store), [requestId]);
});

test('a 20s lent lease survives the 30s reconcile gap without extending ordinary grants', async t => {
  const f = await fixture(t);
  const other = 'plain_grant_fixture';
  f.store.submit({ schema_version: 1, request_id: other, brief: 'Ordinary lease control.', inputs: [],
    expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner');
  f.store.claim(other, 'plain-fixture', subject, 8, null, worker, 'plain-attempt', 20_000);
  f.tick(30_000);
  assert.deepEqual(f.store.sweepStaleLeases(), [other]);
  assert.equal(f.store.assertClaim(requestId, f.claim.claim_id, subject, worker).epoch, f.claim.epoch);
  await f.lent.reconcile(f.run_id);
  assert.equal(Date.parse(f.current().lease_deadline_at), f.now() + 20_000);
});

test('a known wrapper exit ends the claim hold even if the manager is unreachable', async t => {
  const f = await fixture(t, { claimMs: 120_000 });
  f.manager(null);
  f.tick(12_000);
  fs.writeFileSync(path.join(f.lent.runDir(f.run_id), 'exit.json'), JSON.stringify({ code: 0, signal: null, ended_at: new Date(f.now()).toISOString() }));
  assert.equal((await f.lent.reconcile(f.run_id)).state, 'working', 'unverified unit still reserves resources');
  assert.deepEqual(expired(f.store), [requestId]);
  assert.match(heldReason(f.store, f.claim), /^silent:/);
});

test('stale manager evidence cannot hold or revive a grant until a longer run wall limit', async t => {
  const f = await fixture(t, { claimMs: 20_000, wallMs: 180_000 });
  f.manager(null);
  f.tick(30_000);
  await f.lent.reconcile(f.run_id);
  assert.deepEqual(f.store.sweepStaleLeases(), [], 'one missed observation allows a bounded confirmation interval');
  f.tick(30_001);
  f.manager({ LoadState: 'loaded', ActiveState: 'active', Result: 'success' });
  await f.lent.reconcile(f.run_id);
  const swept = f.store.sweepStaleLeases();
  assert.deepEqual([...swept], [], 'the lent command is outside the claim fence, so expiry does not requeue it');
  assert.deepEqual(swept.held, [requestId], 'late positive observation cannot resurrect an expired claim; it is held for its run');
  assert.equal(f.store.stopUnprovedHold(requestId, f.claim.claim_id).fence_refused, 'outside_effect_tools: run_fixture');
});

test('a capped claim is held at run end while its lent command keeps working, until its stop is proved', async t => {
  const f = await fixture(t, { capMs: 60_000, wallMs: 180_000 });
  f.tick(30_000);
  await f.lent.reconcile(f.run_id);
  f.tick(29_999);
  await f.lent.reconcile(f.run_id);
  assert.deepEqual(f.store.sweepStaleLeases(), []);
  f.tick(1);
  const swept = f.store.sweepStaleLeases();
  assert.deepEqual([...swept], []);
  assert.deepEqual(swept.held, [requestId]);
  assert.match(f.store.stopUnprovedHold(requestId, f.claim.claim_id).reason, /^run_cap_ended/);
  assert.throws(() => f.take(), /stop_unproved/);
  assert.throws(() => f.store.abandon(requestId, { actor: 'operator', reason: 'owner accepts overlap' }), e => e.code === 'disabled' && /retirement_refused/.test(e.message));
  f.store.transaction(() => f.store.resolveStopUnprovedInTransaction(requestId, f.claim.claim_id, 'stop_proved', 'fixture: stop proved'));
  assert.deepEqual([...f.store.sweepStaleLeases()], [requestId]);
  assert.equal(f.current().state, 'abandoned');
  assert.equal(f.lent.row(f.run_id).state, 'working');
  const next = f.take();
  assert.equal(next.epoch, f.claim.epoch + 1);
  assert.equal((await f.call('run_follow', {})).runs[0].run_id, f.run_id);
  assert.equal((await f.call('run_follow', { run_id: f.run_id })).state, 'working');
  await f.lent.reconcile(f.run_id);
  assert.equal(f.current().last_successful_work_at, null, 'old activity cannot renew the successor');
  assert.equal(f.starts(), 1);
});

test('each host tool definition in the guide passes the same check as an attachment', async t => {
  const guide=fs.readFileSync(new URL('../docs/features/host-tools.md',import.meta.url),'utf8');
  const definitions=[...guide.matchAll(/^```json\n([\s\S]*?)^```$/gm)].map(match=>JSON.parse(match[1]));
  assert.ok(definitions.length);
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const environments=createLentEnvironments(), lent={systemd:{available:async()=>true}};
  const tools=createLentTools({store,lent,environments}), registry=createToolRegistry({store,handlers:tools.handlers});
  for(const spec of definitions)await tools.prepareAttach(registry,[spec],{requestId,worker,validateOnly:true});
  const calls=[...guide.matchAll(/call_tool_write` with `([^`]+)`/g)].map(match=>JSON.parse(match[1]));
  assert.ok(calls.length);
  for(const call of calls) {
    const spec=definitions.find(tool=>tool.name===call.tool);
    assert.deepEqual(validateValue(compileSchema(spec.inputSchema),call.arguments),[]);
  }
  const saved=createSavedTools({configDir:os.tmpdir()});
  t.mock.method(Date,'now',()=>Date.UTC(2026,11,1));
  const limits=guide.match(/^"saved_limits": (.+)$/m);
  saved.definitionOf({...definitions[0],saved_limits:JSON.parse(limits[1])});
});
