// v3 W1.2 exposed-fenced (W1-22, W1-23) on the product Store: a held epoch (stop unproved) at its job's W4 deadline settles the
// job as terminal execution_unknown, keeps the lane charged and the epoch fenced, appends late output as evidence, and is freed
// only by stop proof, which never reissues the job.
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
import { createHostLentStopObserver } from './host-lent-stop-observer.mjs';

const MIN = 60_000, worker = 'dot', subject = 'local-principal';
const command = { name: 'run_fixture', description: 'Run the fixture.', class: 'write',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handler: { kind: 'command', argv: ['/bin/true'], wall_ms: 3_600_000 } };
const ACTIVE = { LoadState: 'loaded', ActiveState: 'active', Result: 'success' };

// Two jobs on one worker with two lanes. Job A gets a command tool and starts a host run, so the fence alone cannot prove its
// stop; its worker then goes quiet and the sweep holds the epoch. Job B stays an ordinary live claim.
async function fixture(t) {
  let now = Date.parse('2026-12-14T00:00:00Z'), shown = ACTIVE;
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w1-exposure-'));
  const store = new Store(':memory:', { now: () => now, capacity: 2, settlement: { intervalMs: 0, horizonMs: 60 * MIN } });
  store.limits.workerClaimSilenceMs = { [worker]: 10_000 };
  t.after(() => { store.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const systemd = { available: async () => true, unitName: id => id + '.service', launch: async () => {}, show: async () => shown, stop: async () => true, resetFailed: async () => {} };
  const environments = createLentEnvironments({ file: path.join(root, 'empty.json') });
  const source = { record: value => value };
  const lent = createLentRuns({ store, root, environments, source, systemd, now: () => now });
  const tools = createLentTools({ store, lent, environments, source, now: () => now });
  const registry = createToolRegistry({ store, handlers: tools.handlers, now: () => now });
  const submit = id => store.submit({ schema_version: 1, request_id: id, brief: `W1 exposure fixture ${id}.`, inputs: [], expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner');
  let acquisitions = 0;
  const take = id => store.claim(id, 'fixture', subject, 8, null, worker, 'attempt-' + ++acquisitions, 20_000);
  submit('req_w1_job_a'); submit('req_w1_job_b');
  const a = take('req_w1_job_a');
  tools.commitAttach(registry, await tools.prepareAttach(registry, [command], { requestId: 'req_w1_job_a', worker }), { requestId: 'req_w1_job_a', worker });
  const tool = registry.listTools(worker).tools.find(x => x.name === command.name);
  const { run_id } = (await registry.callTool({ worker, tool: command.name, class: 'write', args: {}, schema_hash: tool.schema_hash, idempotency_key: 'fixture-key' })).result;
  for (let n = 0; lent.row(run_id).state !== 'working' && n < 20; n++) await setImmediate();
  assert.equal(lent.row(run_id).state, 'working');
  const f = { store, lent, run_id, a, take,
    observer: createHostLentStopObserver({ store, systemd }),
    tick: ms => { now += ms; },
    hold: () => store.db.prepare("SELECT * FROM stop_unproved_holds WHERE request_id='req_w1_job_a'").get(),
    job: id => ({ ...store.db.prepare('SELECT status,cancelled_reason FROM assignments WHERE request_id=?').get(id) }),
    envelope: id => ({ ...store.db.prepare("SELECT state,outcome FROM settlement_envelopes WHERE kind='job' AND request_id=?").get(id) }),
    freeLanes: () => store.freeLanes(subject, worker, 2, 2),
    // Job A's worker goes quiet; the sweep holds its epoch because a host run of it may still be acting.
    holdA() {
      f.tick(5 * MIN);
      const swept = store.sweepStaleLeases();
      assert.deepEqual(swept.held, ['req_w1_job_a']);
      assert.equal(f.hold().resolved_at, null);
    },
    // The W4 deadline (horizon 60 min after submit) passes and the drain runs, as server maintain() does.
    deadline() { f.tick(60 * MIN); return store.settlement.drain(); },
    async endRun() {
      fs.writeFileSync(path.join(lent.runDir(run_id), 'exit.json'), JSON.stringify({ code: 0, signal: null, ended_at: new Date(now).toISOString() }));
      shown = { LoadState: 'loaded', ActiveState: 'inactive', Result: 'success' };
      assert.equal((await lent.reconcile(run_id)).state, 'succeeded');
    } };
  return f;
}

test('a held epoch at the W4 deadline ends its job as execution_unknown, keeps its lane charged and stays fenced', async t => {
  const f = await fixture(t);
  f.holdA();
  assert.equal(f.freeLanes(), 1, 'before the deadline the held epoch occupies one lane');
  const round = f.deadline();
  assert.ok(round.ended.includes('req_w1_job_a'));
  assert.deepEqual(f.envelope('req_w1_job_a'), { state: 'settled', outcome: 'execution_unknown' }, 'the W4 receipt is execution_unknown');
  assert.deepEqual(f.job('req_w1_job_a'), { status: 'cancelled', cancelled_reason: 'execution_unknown' }, 'the job is terminal');
  assert.equal(f.hold().resolved_at, null, 'the hold stays open');
  assert.equal(f.freeLanes(), 1, 'the lane stays charged after the job ended');
  // The owner reads it with get: the terminal reason, the open hold and the basis note.
  const view = f.store.get('req_w1_job_a');
  assert.equal(view.cancelled_reason, 'execution_unknown');
  assert.equal(view.claim.stop_unproved.epoch, f.a.epoch);
  assert.match(view.progress.map(p => p.note).join('\n'), /execution_unknown: the W4 deadline \S+ passed while epoch 1 was held/);
  // The epoch stays fenced: any call other than finish or readback is refused, and the job is never offered again.
  assert.throws(() => f.store.progress('req_w1_job_a', f.a.claim_id, 'still here', subject, false, worker), /assignment_cancelled/);
  assert.throws(() => f.take('req_w1_job_a'), /cancelled/);
});

test('a job with no held epoch keeps the settlement default at its deadline', async t => {
  const f = await fixture(t);
  f.holdA();
  f.take('req_w1_job_b');
  f.deadline();
  assert.deepEqual(f.envelope('req_w1_job_b'), { state: 'settled', outcome: 'execution_unknown' });
  assert.deepEqual(f.job('req_w1_job_b'), { status: 'cancelled', cancelled_reason: 'settlement_deadline' });
  assert.equal(f.freeLanes(), 1, 'only the held epoch keeps a lane; job B\'s ordinary claim releases its own');
});

test('late output from the held epoch appends as evidence and leaves the receipt unchanged', async t => {
  const f = await fixture(t);
  f.holdA();
  f.deadline();
  // The held epoch may still finish (v3:108); the bridge keeps the output as audit evidence and says so.
  assert.throws(() => f.store.finish('req_w1_job_a', f.a.claim_id, 'completed', 'done late', 'the late result', subject, null, worker),
    /"error":"assignment_cancelled".*reason: execution_unknown.*kept as audit evidence only/);
  assert.throws(() => f.store.finish('req_w1_job_a', f.a.claim_id, 'completed', 'done late', 'a different late result', subject, null, worker), /assignment_cancelled/);
  const rows = f.store.db.prepare("SELECT claim_id,epoch,summary,result FROM late_evidence WHERE request_id='req_w1_job_a'").all();
  assert.deepEqual(rows.map(row => ({ ...row })), [{ claim_id: f.a.claim_id, epoch: f.a.epoch, summary: 'done late', result: 'the late result' }], 'the first late output is kept');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM reports WHERE request_id='req_w1_job_a'").get().n, 0, 'late output is never a result');
  assert.deepEqual(f.envelope('req_w1_job_a'), { state: 'settled', outcome: 'execution_unknown' }, 'the receipt is unchanged');
  assert.equal(f.store.get('req_w1_job_a').late_evidence.summary, 'done late');
  assert.equal(f.hold().resolved_at, null, 'a late finish is not stop proof');
  assert.equal(f.freeLanes(), 1);
});

test('stop proof frees exactly the held lane, only once the host shows the run stopped, and never reissues the job', async t => {
  const f = await fixture(t);
  f.holdA();
  f.deadline();
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), [], 'a run the host still shows active is no stop proof');
  assert.equal(f.hold().resolved_at, null);
  assert.equal(f.freeLanes(), 1);
  await f.endRun();
  f.tick(1_000);
  assert.deepEqual(await f.observer.sweep(), ['req_w1_job_a']);
  const hold = f.hold();
  assert.equal(hold.resolution, 'stop_proved');
  assert.match(hold.resolved_by, new RegExp(`: ${f.run_id}$`), 'the resolution names the host run it observed');
  const event = { ...f.store.db.prepare("SELECT outcome,scope,reason FROM lifecycle_events WHERE request_id='req_w1_job_a' AND type='revoke_grant' AND outcome='confirmed'").get() };
  assert.deepEqual(event, { outcome: 'confirmed', scope: `claim:${f.a.claim_id}@${f.a.epoch}`, reason: `stop_proved: ${hold.resolved_by}` });
  assert.equal(f.freeLanes(), 2, 'exactly the one held lane is released');
  assert.deepEqual([...f.store.sweepStaleLeases()], [], 'the sweep does not reissue an ended job');
  assert.deepEqual(f.job('req_w1_job_a'), { status: 'cancelled', cancelled_reason: 'execution_unknown' });
  assert.deepEqual(f.envelope('req_w1_job_a'), { state: 'settled', outcome: 'execution_unknown' }, 'stop proof does not change the receipt');
  assert.throws(() => f.take('req_w1_job_a'), /cancelled/);
});
