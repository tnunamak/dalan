#!/usr/bin/env node
// A stranger's agent, in any MCP client, succeeds on its first dalan_status and its first dalan_submit with no failed call.
// Real `dalan mcp` stdio process against a hermetic bridge in a temp home: initialize, tools/list, dalan_status, dalan_submit
// with only {brief, worker}. The first pass has no worker connected, so the replies must say so; the second connects a worker.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { beginPairing, openSession, DEMO_REDIRECT } from '../src/demo-worker.mjs';
import { reservedPort } from '../src/test-support/port.mjs';
import { markTestHuman } from '../src/human-confirmation.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const WORKER = 'acme';
const home = fs.mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP ?? os.tmpdir(), 'dalan-first-mcp-'));
const env = { PATH: process.env.PATH, HOME: home, DALAN_CONSUMER: 'owner-digest', DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: '0', DALAN_CATALOG_PROFILE: 'protocol-v0' };
const dalan = args => { markTestHuman(home); return new Promise((resolve, reject) => execFile(process.execPath, [path.join(repo, 'bin/dalan.mjs'), ...args], { env: env, cwd: repo, timeout: 30_000 },
  (error, stdout, stderr) => error ? reject(new Error(`dalan ${args.slice(0, 2).join(' ')}: ${(stderr || stdout || error.message).trim()}`)) : resolve(stdout))); };
let server, mcp, nextId = 1, passed = false;
const pending = new Map();
const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  const timer = setTimeout(() => reject(new Error(`no response to ${method}`)), 60_000);
  pending.set(id, value => { clearTimeout(timer); resolve(value); });
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
});
const call = async (name, args) => {
  const response = await rpc('tools/call', { name, arguments: args });
  assert.equal(response.error, undefined, `${name} must not be a transport error: ${JSON.stringify(response.error)}`);
  return response.result;
};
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
    server = spawn(process.execPath, [path.join(repo, 'src/server.mjs')], { env, cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    return await new Promise((resolve, reject) => {
      const take = chunk => { output += chunk; if (/MCP listening/.test(output)) resolve(server); };
      server.stdout.on('data', take); server.stderr.on('data', take);
      server.once('exit', () => reject(Object.assign(new Error(`server did not start:\n${output}`), /EADDRINUSE/.test(output) ? { code: 'EADDRINUSE' } : {})));
    });
  } });
  const port = started.port; server = started.value;
  mcp = spawn(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'mcp'], { env: { ...env, DALAN_HOME: home, DALAN_TOOLS: 'full' }, cwd: repo, stdio: ['pipe', 'pipe', 'pipe'] });
  readline.createInterface({ input: mcp.stdout }).on('line', line => { const frame = JSON.parse(line); pending.get(frame.id)?.(frame); pending.delete(frame.id); });

  const init = (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'generic', version: '0' } })).result;
  assert.ok(init.capabilities.tools);
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const tools = Object.fromEntries((await rpc('tools/list', {})).result.tools.map(tool => [tool.name, tool]));

  // The schema states the shorthand, every default and the allowed values; nothing but the job text is demanded.
  const submit = tools.dalan_submit.inputSchema;
  assert.deepEqual(submit.required, []);
  assert.equal(submit.properties.brief.type, 'string');
  const shape = submit.properties.assignment.properties;
  assert.deepEqual(shape.schema_version.enum, [1, 2]);
  assert.deepEqual(shape.execution_scope.enum, ['read-only', 'implementation']);
  assert.match(submit.properties.assignment.description, /schema_version 1.*execution_scope "read-only"/s);
  assert.deepEqual(tools.dalan_correct.inputSchema.required, ['revises']);

  // First status: no failed call, and the verdict comes first and says no worker is connected.
  const status = await call('dalan_status', {});
  assert.notEqual(status.isError, true, JSON.stringify(status));
  assert.equal(status.content[0].text.startsWith('{"verdict":{"summary":"Not healthy: '), true, status.content[0].text.slice(0, 120));
  assert.equal(status.structuredContent.verdict.healthy, false);
  assert.deepEqual(status.structuredContent.verdict.workers_connected, []);
  assert.match(status.structuredContent.verdict.next, /connect a worker/);
  assert.ok(status.structuredContent.by_worker, 'the telemetry still follows the verdict');

  // First submit: only {brief, worker}. It succeeds, lists what it filled in, and leads with the no-worker warning.
  const first = await call('dalan_submit', { brief: 'What does a database index do?', worker: WORKER });
  assert.notEqual(first.isError, true, JSON.stringify(first));
  assert.equal(first.content[0].text.startsWith('{"warning":"Queued, but no worker is connected'), true, first.content[0].text.slice(0, 160));
  const value = first.structuredContent;
  assert.match(value.request_id, /^req_/);
  assert.equal(value.status, 'queued');
  assert.ok(value.filled_in.some(line => line.startsWith('execution_scope: "read-only"')), JSON.stringify(value.filled_in));
  const stored = JSON.parse((await call('dalan_result', { request_id: value.request_id })).content[0].text);
  assert.equal(stored.assignment.brief, 'What does a database index do?');
  assert.equal(stored.assignment.execution_scope, 'read-only');

  // A bare assignment {brief} works the same way, and an explicit assignment keeps what it sets.
  const bare = await call('dalan_submit', { assignment: { brief: 'Name one sorting algorithm.' }, worker: WORKER });
  assert.notEqual(bare.isError, true, JSON.stringify(bare));
  const explicit = await call('dalan_submit', { assignment: { request_id: 'req_explicit_0001', brief: 'Name one search algorithm.', expected_output: 'One word.' }, worker: WORKER });
  assert.notEqual(explicit.isError, true, JSON.stringify(explicit));
  assert.equal(JSON.parse((await call('dalan_result', { request_id: 'req_explicit_0001' })).content[0].text).assignment.expected_output, 'One word.');

  // Nothing to run is a clear refusal that names the shape to send; the brief is stated once.
  const none = await call('dalan_submit', { worker: WORKER });
  assert.equal(none.isError, true);
  assert.match(none.content[0].text, /\{"brief":"\.\.\.","worker":"NAME"\}/);
  const twice = await call('dalan_submit', { brief: 'one', task: 'two', worker: WORKER });
  assert.equal(twice.isError, true);

  // Connect a worker: the verdict turns healthy and a new job carries no warning.
  const configDir = path.join(home, '.config/dalan');
  const secret = /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(path.join(configDir, 'env'), 'utf8'))[1];
  const mcpUrl = `http://127.0.0.1:${port}/${secret}/mcp`;
  await dalan(['connect', 'allow-callback', 'http://127.0.0.1/callback']);
  await dalan(['connect', 'start', '--worker', WORKER]);
  const pairing = await beginPairing(mcpUrl);
  await dalan(['connect', 'approve', pairing.code, '--worker', WORKER, '--confirm-redirect', DEMO_REDIRECT, '--replace']);
  const workerCall = await openSession(mcpUrl, await pairing.complete());
  await workerCall('list_pending', {});
  const healthy = (await call('dalan_status', {})).structuredContent.verdict;
  assert.equal(healthy.healthy, true, JSON.stringify(healthy));
  assert.deepEqual(healthy.workers_connected, [WORKER]);
  assert.match(healthy.summary, /^Healthy: /);
  const second = await call('dalan_submit', { brief: 'What does a hash map do?', worker: WORKER });
  assert.notEqual(second.isError, true, JSON.stringify(second));
  assert.equal(second.structuredContent.warning, undefined, 'a connected worker leaves no warning');
  console.log('first-mcp-calls-test: ok');
  passed = true;
} finally {
  // kill() only sends SIGTERM; wait for both children to actually exit (SIGKILL after 10 s)
  // before removing home, or a still-exiting child writing under home races the remove (ENOTEMPTY).
  const waitForExit = child => !child || child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise(resolve => {
    // SIGKILL after 10 s; stop waiting 5 s after that, so a child that never reports exit cannot hang the test.
    let giveUp;
    const timer = setTimeout(() => { child.kill('SIGKILL'); giveUp = setTimeout(resolve, 5_000); }, 10_000);
    child.once('exit', () => { clearTimeout(timer); clearTimeout(giveUp); resolve(); });
  });
  const exits = [waitForExit(mcp), waitForExit(server)];
  mcp?.kill();
  server?.kill();
  await Promise.all(exits);
  // A leftover after a passing run still fails; after a failing run it must not replace the original error.
  try { fs.rmSync(home, { recursive: true, force: true }); } catch (error) { if (passed) throw error; }
}
