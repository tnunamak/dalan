#!/usr/bin/env node
// v3 W6.1, "Default and worker modes", row W6a-14: "For the pinned default ... may queue only on that named binding ... No approved
// wait, a never-qualified/stale or revoked route ... yields the matching typed remedy, not a silent reroute." W6's piece is the
// rule that a job pinned to a named worker is never moved to another worker, and that it ends with a typed reason when the
// pinned worker cannot take it. (W1 and W4 own the queue, the deadline and the settlement; this test only watches that no other
// worker ever gets the job.)
// A real bridge on a frozen clock (scripts/w6a-clocked-bridge.mjs) with two paired workers. The other worker is idle, polls all
// the time and has free lanes; the pinned worker is silent. The job must stay with the pinned worker until it ends.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ClockedBridge } from './w6a-clocked-bridge.mjs';
import { resolveContinuingWorker } from '../src/workers.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { spawn } from 'node:child_process';

const MIN = 60000;
const job = (id, validUntil) => JSON.stringify({ schema_version: 1, request_id: id, brief: 'Name one colour.', inputs: [], expected_output: 'One word',
  execution_scope: 'read-only', ...(validUntil ? { valid_until: validUntil } : {}) });
const rows = bridge => bridge.sql('SELECT request_id,target_worker,status,cancelled_reason FROM assignments ORDER BY created_at').map(r => ({ ...r }));
const listing = async (bridge, access) => JSON.parse((await bridge.tool(access, 'list_pending', {})).text).assignments.map(a => a.request_id);

async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-pin-'));
  const bridge = new ClockedBridge(root, { alpha: {}, beta: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  return { bridge, alpha: await bridge.pair('alpha'), beta: await bridge.pair('beta') };
}

test('R-15: a fresh one-worker install admits its first unnamed job and the reply warns that the worker has not picked up yet', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-pin-one-'));
  const bridge = new ClockedBridge(root, { alpha: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  await bridge.pair('alpha');
  const r = bridge.cli(['submit', '--stdin', '--json', '--consumer', 'owner-digest'], job('req_r15_first'));
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.deepEqual(rows(bridge).map(x => [x.target_worker, x.status]), [['alpha', 'queued']], 'admitted and queued, not refused');
  const reply = JSON.parse(r.stdout);
  assert.equal(reply.pickup_warning?.code, 'worker_not_listening', r.stdout);
  assert.equal(reply.pickup_warning.worker, 'alpha');
  assert.match(reply.pickup_warning.message, /no pickup evidence yet/);
  // Named explicitly, the same worker is queued with no warning: a pinned offer is unchanged.
  const pinned = bridge.cli(['submit', '--stdin', '--json', '--worker', 'alpha', '--consumer', 'owner-digest'], job('req_r15_pinned'));
  assert.equal(pinned.code, 0, pinned.stderr + pinned.stdout);
  assert.equal(JSON.parse(pinned.stdout).pickup_warning, undefined);
});


// A continuing successor bound to its worker is not an unpinned choice: even when that worker has no pickup
// evidence and the submit names no worker, the reply must not warn (the remedy it offered cannot be taken).
test('R-15: a bound continuing successor to an unevidenced worker gets no pickup_warning', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-pin-bound-'));
  const bridge = new ClockedBridge(root, { alpha: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  await bridge.pair('alpha');
  const owner = 'owner-r15-bound';
  const submit = body => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ socketPath: adminSocketPath(bridge.data), path: '/submit', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-owner-capability': owner, 'x-operator-key': fs.readFileSync(path.join(bridge.config, 'operator.key'), 'utf8').trim() } },
    res => { let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || '{}') })); });
    req.on('error', reject); req.end(data);
  });
  const continuing = id => ({ assignment: JSON.parse(job(id)), owner_token: owner, delivery: 'none', consumer: 'owner-digest',
    continuing_worker_selection: true, subagent_id: 'sg_' + 'a'.repeat(32) });
  // The first offer is unbound and names no worker, so the unevidenced worker still earns the warning.
  const first = await submit(continuing('req_r15_bound_first'));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.pickup_warning?.code, 'worker_not_listening', JSON.stringify(first.body));
  // The successor is bound to alpha by that offer; a fresh id with no worker field is admitted to alpha silently.
  const successor = await submit({ ...continuing('req_r15_bound_next'), overlap: true });
  assert.equal(successor.status, 200, JSON.stringify(successor.body));
  assert.equal(successor.body.pickup_warning, undefined, JSON.stringify(successor.body));
  assert.deepEqual(rows(bridge).map(x => [x.request_id, x.target_worker, x.status]),
    [['req_r15_bound_first', 'alpha', 'queued'], ['req_r15_bound_next', 'alpha', 'queued']]);
});

test('with two workers a job with no named worker is refused, and nothing is queued', async t => {
  const { bridge } = await setup(t);
  const r = bridge.cli(['submit', '--stdin', '--json', '--consumer', 'owner-digest'], job('req_pin_none'));
  assert.notEqual(r.code, 0, r.stdout);
  assert.match(r.stderr + r.stdout, /needs a target worker: use --worker NAME/);
  assert.deepEqual(rows(bridge), [], 'no default is guessed');
});

test('a job pinned to one worker is never offered to or claimed by another, and ends with its typed deadline reason', async t => {
  const { bridge, alpha, beta } = await setup(t);
  const deadline = new Date(bridge.nowMs + 20 * MIN).toISOString();
  const sent = bridge.cli(['submit', '--stdin', '--json', '--worker', 'alpha', '--consumer', 'owner-digest'], job('req_pin_expire', deadline));
  assert.equal(sent.code, 0, sent.stderr + sent.stdout);
  assert.deepEqual(rows(bridge).map(r => [r.target_worker, r.status]), [['alpha', 'queued']]);

  // The pinned worker is silent. The other worker is awake and idle, pulling every five minutes for the whole wait.
  for (let minute = 0; minute <= 15; minute += 5) {
    assert.deepEqual(await listing(bridge, beta.access), [], `beta is never offered the pinned job at minute ${minute}`);
    const claim = await bridge.tool(beta.access, 'claim', { request_id: 'req_pin_expire', claimant: 'beta-agent', acquisition_id: `acq_beta_${minute}` });
    assert.ok(claim.error, `beta cannot claim the pinned job at minute ${minute}: ${claim.text}`);
    bridge.advance(5);
  }
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM claims')[0].n, 0, 'no claim exists');
  assert.deepEqual(rows(bridge).map(r => [r.target_worker, r.status]), [['alpha', 'queued']], 'still queued on the pinned worker');

  // Past its deadline the job ends with a typed reason, still bound to the pinned worker, and the idle worker still gets nothing.
  bridge.advance(6); await bridge.tick();
  assert.deepEqual(rows(bridge).map(r => [r.target_worker, r.status, r.cancelled_reason]), [['alpha', 'cancelled', 'expired']]);
  assert.deepEqual(await listing(bridge, beta.access), []);
  assert.deepEqual(await listing(bridge, alpha.access), [], 'the pinned worker is not offered an expired job either');
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM claims')[0].n, 0);
});

test('when the pinned worker is removed its queued job settles worker_authority_revoked and the other worker never sees it', async t => {
  const { bridge, beta } = await setup(t);
  const sent = bridge.cli(['submit', '--stdin', '--json', '--worker', 'alpha', '--consumer', 'owner-digest'], job('req_pin_revoke'));
  assert.equal(sent.code, 0, sent.stderr + sent.stdout);
  assert.deepEqual(await listing(bridge, beta.access), []);
  const removed = bridge.cli(['worker', 'remove', 'alpha', '--json']);
  assert.equal(removed.code, 0, removed.stderr + removed.stdout);
  assert.deepEqual(rows(bridge).map(r => [r.target_worker, r.status, r.cancelled_reason]), [['alpha', 'cancelled', 'worker_authority_revoked']]);
  assert.deepEqual(await listing(bridge, beta.access), [], 'the revoked job is not handed to the remaining worker');
  const claim = await bridge.tool(beta.access, 'claim', { request_id: 'req_pin_revoke', claimant: 'beta-agent', acquisition_id: 'acq_beta_revoked' });
  assert.ok(claim.error, claim.text);
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM claims')[0].n, 0);
});

test('a pin outranks capacity: the pinned worker is kept even when another worker is free, and an ineligible pin fails instead of falling back', () => {
  const free = { worker: 'beta', free_lanes: 4, admission_ms: 0, ahead: 0 }, busy = { worker: 'alpha', free_lanes: 0, admission_ms: 900000, ahead: 7 };
  assert.equal(resolveContinuingWorker({ pin: 'alpha', candidates: [busy, free] }), 'alpha', 'the busy pinned worker stays chosen');
  assert.throws(() => resolveContinuingWorker({ pin: 'alpha', candidates: [free] }), error => error.continuing_selection_code === 'no_eligible_worker',
    'a pin that is not eligible fails with a typed code, not a different worker');
  assert.throws(() => resolveContinuingWorker({ pin: 'beta', boundTarget: 'alpha', candidates: [free] }), error => error.continuing_selection_code === 'continuing_worker_conflict',
    'a job already bound to a worker is not re-pinned elsewhere');
  assert.equal(resolveContinuingWorker({ boundTarget: 'alpha', candidates: [free] }), 'alpha', 'a bound job stays bound');
});

test('R-15: the submit preview carries the pickup_warning and writes no worker_modes', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-pin-preview-'));
  const bridge = new ClockedBridge(root, { alpha: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  await bridge.pair('alpha');
  const modes = () => bridge.sql('SELECT * FROM worker_modes ORDER BY worker').map(r => ({ ...r }));
  const before = modes();
  const preview = await new Promise((resolve, reject) => {
    const data = JSON.stringify({ assignment: JSON.parse(job('req_r15_preview')), owner_token: 'owner-r15-preview', delivery: 'none', consumer: 'owner-digest', dry_run: true });
    const req = http.request({ socketPath: adminSocketPath(bridge.data), path: '/submit-preview', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-owner-capability': 'owner-r15-preview', 'x-operator-key': fs.readFileSync(path.join(bridge.config, 'operator.key'), 'utf8').trim() } },
    res => { let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || '{}') })); });
    req.on('error', reject); req.end(data);
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.pickup_warning?.code, 'worker_not_listening', JSON.stringify(preview.body));
  assert.equal(preview.body.pickup_warning.worker, 'alpha');
  assert.deepEqual(modes(), before, 'preview must not write worker_modes');
  assert.deepEqual(rows(bridge), [], 'preview stores nothing');
});

test('R-15: a legacy unnamed submit to the unevidenced default worker is queued with the pickup_warning', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-pin-legacy-'));
  const home = path.join(root, 'home'), config = path.join(home, '.config/dot-bridge'), data = path.join(home, '.local/share/dot-bridge');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 }); fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  // No workers.json: the legacy profile, where submitTarget returns undefined and the job goes to the default worker.
  const repoRoot = path.resolve(new URL('..', import.meta.url).pathname);
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: repoRoot,
    env: { HOME: home, PATH: process.env.PATH, DALAN_PORT: '0', DALAN_ALLOW_INSECURE_PUBLIC: '1', DALAN_BIND_HOST: '127.0.0.1', DALAN_LEGACY_PROFILE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); } fs.rmSync(root, { recursive: true, force: true }); });
  let out = '', errors = '', port;
  child.stdout.on('data', b => { out += b; port = Number(/MCP listening on [^\n]+:(\d+)/.exec(out)?.[1]); });
  child.stderr.on('data', b => { errors += b; });
  if (!port && child.exitCode === null) await new Promise(r => { child.stdout.on('data', () => { if (port) r(); }); child.once('exit', r); });
  assert.ok(port, errors);
  const reply = await new Promise((resolve, reject) => {
    const bytes = JSON.stringify({ assignment: JSON.parse(job('req_r15_legacy')), owner_token: 'owner-r15-legacy', delivery: 'none', execution: 'none', consumer: 'owner-digest' });
    const req = http.request({ socketPath: path.join(data, 'admin.sock'), path: '/submit', method: 'POST', headers: { 'content-type': 'application/json' } },
      res => { let body = ''; res.on('data', b => { body += b; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) })); });
    req.on('error', reject); req.end(bytes);
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.pickup_warning?.code, 'worker_not_listening', JSON.stringify(reply.body));
  assert.equal(reply.body.pickup_warning.worker, 'dot');
});
