#!/usr/bin/env node
// Route share: the bridge records which entry point admitted each job and reports the share per requester route,
// serving worker and delivery adapter. Real server, real `dalan submit` CLI, real `dalan mcp` stdio process.
// The ACP facade is driven with the owner token it derives (it cannot be launched without T3).
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { reservedPort } from '../src/test-support/port.mjs';
import { adminRequest } from '../src/admin-http-client.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { ownerToken, readOrCreateSecret } from '../src/owner-capability.mjs';
import { beginPairing, openSession, DEMO_REDIRECT } from '../src/demo-worker.mjs';
import { updateWorkerRepoPolicy } from '../src/workers.mjs';
import { ENTRY_ROUTE_HEADER, REQUESTER_ROUTES, ROUTE_UNLABELLED, ROUTE_UNRECORDED } from '../src/requester-route.mjs';
import { fixtureHumanArgs } from '../src/test-support/fixture-human-command.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const WORKER = 'acme';
const home = fs.mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP ?? os.tmpdir(), 'dalan-route-share-'));
const secretFile = path.join(home, 'acp-secret');
const secret = readOrCreateSecret(secretFile);
const dataDir = path.join(home, '.local/share/dalan');
const env = { DOT_ACP_SOCKET: adminSocketPath(dataDir), PATH: process.env.PATH, HOME: home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: '0', DOT_ACP_SECRET_FILE: secretFile };
const dalan = args => { return new Promise((resolve, reject) => execFile(process.execPath, [...fixtureHumanArgs, path.join(repo, 'bin/dalan.mjs'), ...args], { env: env, cwd: repo, timeout: 30_000 },
  (error, stdout, stderr) => error ? reject(new Error(`dalan ${args.slice(0, 2).join(' ')}: ${(stderr || stdout || error.message).trim()}`)) : resolve(stdout))); };
const job = brief => ({ schema_version: 1, request_id: `req_${randomUUID()}`, brief, inputs: [], expected_output: 'Text report.', execution_scope: 'read-only' });
let server, mcp;
const pending = new Map();
try {
  const started = await reservedPort({ start: async candidate => {
    env.DALAN_PORT = String(candidate);
    fs.rmSync(path.join(home, '.config'), { recursive: true, force: true });
    fs.rmSync(path.join(home, '.local'), { recursive: true, force: true });
    await dalan(['init', '--worker', WORKER, '--public-url', `http://127.0.0.1:${candidate}`]);
    const workersFile = path.join(home, '.config/dalan/workers.json');
    const workers = JSON.parse(fs.readFileSync(workersFile, 'utf8'));
    workers.workers[WORKER].adapter = 'protocol-v0';
    fs.writeFileSync(workersFile, JSON.stringify(workers), { mode: 0o600 });
    updateWorkerRepoPolicy(workersFile, WORKER, 'allow', 'example/fixture');
    const log = path.join(home, 'server.log'), fd = fs.openSync(log, 'w', 0o600);
    const child = spawn(process.execPath, [path.join(repo, 'src/server.mjs')], { env, cwd: repo, stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    for (let i = 0; i < 300; i++) {
      const output = fs.readFileSync(log, 'utf8');
      if (/MCP listening/.test(output)) return child;
      if (child.exitCode !== null) {
        if (/EADDRINUSE/.test(output)) throw Object.assign(new Error(output), { code: 'EADDRINUSE' });
        throw new Error(`server did not start:\n${output}`);
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('server did not start');
  } });
  server = started.value;
  // The continuing offer needs a live worker connection, as in the stdio MCP test.
  const secretPath = /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(path.join(home, '.config/dalan/env'), 'utf8'))[1];
  const mcpUrl = `http://127.0.0.1:${env.DALAN_PORT}/${secretPath}/mcp`;
  await dalan(['connect', 'allow-callback', 'http://127.0.0.1/callback']);
  await dalan(['connect', 'start', '--worker', WORKER]);
  const pairing = await beginPairing(mcpUrl);
  await dalan(['connect', 'approve', pairing.code, '--worker', WORKER, '--confirm-redirect', DEMO_REDIRECT, '--replace']);
  await openSession(mcpUrl, await pairing.complete());
  const socket = env.DOT_ACP_SOCKET;
  const db = () => new DatabaseSync(path.join(dataDir, 'bridge.db'), { readOnly: true });
  const routeOf = id => { const d = db(); try { return d.prepare('SELECT requester_route r FROM assignments WHERE request_id=?').get(id).r; } finally { d.close(); } };

  // 1. CLI submit.
  const cliJob = job('route share: submitted from the CLI');
  const file = path.join(home, 'cli-job.json');
  fs.writeFileSync(file, JSON.stringify(cliJob));
  await dalan(['submit', '--file', file, '--worker', WORKER, '--execution', 'none', '--consumer', 'owner-digest', '--json']);
  assert.equal(routeOf(cliJob.request_id), 'cli');

  // 2. MCP stdio: dalan_submit, then dalan_work_offer, through the real stdio process.
  mcp = spawn(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'mcp'], { env, cwd: repo, stdio: ['pipe', 'pipe', 'pipe'] });
  readline.createInterface({ input: mcp.stdout }).on('line', line => { const frame = JSON.parse(line); pending.get(frame.id)?.(frame); pending.delete(frame.id); });
  let nextId = 1;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++, timer = setTimeout(() => reject(new Error(`no response to ${method}`)), 60_000);
    pending.set(id, value => { clearTimeout(timer); resolve(value); });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const mcpJob = job('route share: submitted through MCP stdio');
  const submitted = (await rpc('tools/call', { name: 'dalan_submit', arguments: { assignment: mcpJob, worker: WORKER, execution: 'none', consumer: 'owner-digest' } })).result;
  assert.notEqual(submitted.isError, true, JSON.stringify(submitted));
  assert.equal(routeOf(mcpJob.request_id), 'mcp_stdio');
  const offerJob = { ...job('route share: continuing work offer'), objective: 'Route share fixture.', stop_rule: 'Stop after the report.' };
  const offered = (await rpc('tools/call', { name: 'dalan_work_offer', arguments: { assignment: offerJob, execution: 'none' } })).result;
  assert.notEqual(offered.isError, true, JSON.stringify(offered));
  assert.equal(routeOf(offerJob.request_id), 'work_offer');

  // 3. The ACP facade proves itself with the owner token only it derives for an acp- id.
  const post = body => adminRequest(socket, '/submit', { method: 'POST', payload: { worker: WORKER, execution: 'none', delivery: 'none', consumer: 'owner-digest', ...body } });
  const acpJob = { ...job('route share: T3 child through the ACP facade'), request_id: `acp-${randomBytes(12).toString('hex')}` };
  await post({ assignment: acpJob, owner_token: ownerToken(secret, acpJob.request_id) });
  assert.equal(routeOf(acpJob.request_id), 't3_child');

  // 4. Forgery: a route named in the body or meta, or with a bad token, never decides the route.
  const forged = job('route share: forged route fields');
  await post({ assignment: { ...forged, requester_route: 't3_child' }, requester_route: 't3_child', route: 'work_offer', owner_token: randomBytes(32).toString('hex') });
  assert.equal(routeOf(forged.request_id), ROUTE_UNLABELLED, 'a body field must not name the route');
  // An ACP-shaped id with a token that is not the derived one is not ACP.
  const fakeAcp = { ...job('route share: acp-shaped id, wrong token'), request_id: `acp-${randomBytes(12).toString('hex')}` };
  await post({ assignment: fakeAcp, owner_token: randomBytes(32).toString('hex') });
  assert.equal(routeOf(fakeAcp.request_id), ROUTE_UNLABELLED);
  // A signed-entry header with a wrong signature is ignored, and the header cannot claim a route that has its own proof.
  const badHeader = job('route share: unsigned entry header');
  const rawPost = (body, headers) => new Promise(async (resolve, reject) => {
    const { default: nodeHttp } = await import('node:http');
    const bytes = JSON.stringify({ worker: WORKER, execution: 'none', delivery: 'none', consumer: 'owner-digest', ...body });
    const req = nodeHttp.request({ socketPath: socket, path: '/submit', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(bytes), ...headers } },
      res => { let out = ''; res.on('data', c => out += c); res.on('end', () => res.statusCode === 200 ? resolve(JSON.parse(out)) : reject(new Error(`${res.statusCode} ${out}`))); });
    req.on('error', reject); req.end(bytes);
  });
  await rawPost({ assignment: badHeader, owner_token: randomBytes(32).toString('hex') }, { [ENTRY_ROUTE_HEADER]: `cli.${'0'.repeat(64)}` });
  assert.equal(routeOf(badHeader.request_id), ROUTE_UNLABELLED, 'an unsigned header must not name the route');
  const reclaim = job('route share: header claiming a route that needs its own proof');
  const { entryRouteHeader } = await import('../src/requester-route.mjs');
  await rawPost({ assignment: reclaim, owner_token: randomBytes(32).toString('hex') },
    { [ENTRY_ROUTE_HEADER]: entryRouteHeader(secret, 'cli', reclaim.request_id)[ENTRY_ROUTE_HEADER].replace(/^cli/, 't3_child') });
  assert.equal(routeOf(reclaim.request_id), ROUTE_UNLABELLED);

  // 5. An older row has no route: report it as unrecorded.
  const legacy = job('route share: row from before the column');
  await post({ assignment: legacy, owner_token: randomBytes(32).toString('hex') });
  {
    const writer = new DatabaseSync(path.join(dataDir, 'bridge.db'));
    writer.exec('PRAGMA busy_timeout=5000');
    writer.prepare('UPDATE assignments SET requester_route=NULL WHERE request_id=?').run(legacy.request_id);
    writer.close();
  }

  // 5b. A requeued job (R-148): claims holds one row per job, so a job whose claim was abandoned is not served; one with an active claim is, under that worker.
  {
    const { routeShareReport } = await import('../src/requester-route.mjs');
    const mem = new DatabaseSync(':memory:');
    mem.exec('CREATE TABLE assignments (request_id TEXT, requester_route TEXT, target_worker TEXT, delivery_adapter TEXT, created_at TEXT); CREATE TABLE claims (request_id TEXT PRIMARY KEY, worker TEXT, state TEXT);');
    for (const id of ['req_requeued', 'req_served']) mem.prepare('INSERT INTO assignments VALUES (?,?,?,?,?)').run(id, 'cli', 'target', 'none', '2026-01-01T00:00:00Z');
    mem.prepare('INSERT INTO claims VALUES (?,?,?)').run('req_requeued', 'worker-a', 'abandoned');
    mem.prepare('INSERT INTO claims VALUES (?,?,?)').run('req_served', 'worker-b', 'active');
    const report = routeShareReport(mem, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z');
    assert.equal(report.total, 2, 'each job counts once');
    assert.deepEqual(report.by_route, { cli: 2 });
    const bucket = (worker, served) => report.buckets.find(b => b.worker === worker && b.served === served);
    assert.equal(bucket('target', false)?.jobs, 1, 'the requeued job shows its target worker, not served');
    assert.equal(bucket('worker-b', true)?.jobs, 1, 'the active claim serves its job');
    assert.equal(report.buckets.find(b => b.worker === 'worker-a'), undefined, 'an abandoned claim serves nothing');
    mem.close();
  }

  // 6. The report.
  const metrics = JSON.parse(await dalan(['metrics', '--json']));
  const share = metrics.route_share;
  assert.ok(share, 'dalan metrics --json has route_share');
  assert.equal(share.total, 9);
  assert.deepEqual(share.by_route, { cli: 1, mcp_stdio: 1, work_offer: 1, t3_child: 1, [ROUTE_UNLABELLED]: 4, [ROUTE_UNRECORDED]: 1 });
  assert.deepEqual(Object.keys(share.by_route).filter(k => ![ROUTE_UNLABELLED, ROUTE_UNRECORDED].includes(k)).every(k => REQUESTER_ROUTES.includes(k)), true);
  assert.deepEqual(share.by_delivery_adapter, { none: 9 });
  for (const bucket of share.buckets) { assert.equal(bucket.worker, WORKER); assert.equal(bucket.served, false); }
  assert.equal(share.buckets.find(b => b.requester_route === 'cli').jobs, 1);
  const human = await dalan(['metrics']);
  assert.match(human, /route_share=\s*cli:1,/);
  assert.match(human, /unlabelled:4/);
  assert.match(human, /unrecorded:1/);
  console.log('PASS requester route share: 9 jobs, 4 authenticated routes, 4 unlabelled, 1 unrecorded');
} finally {
  mcp?.kill('SIGTERM'); server?.kill('SIGTERM');
  await new Promise(r => setTimeout(r, 300));
  fs.rmSync(home, { recursive: true, force: true });
}
