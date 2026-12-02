#!/usr/bin/env node
// `dalan mcp` is a local stdio MCP server that lets a requester agent submit, wait for and read jobs as tool calls.
// This test runs the real stdio process against a hermetic bridge in a temp home. A built-in demo worker, reached
// through the real OAuth flow, finishes the job so the whole submit -> wait -> result loop is exercised.
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { adminRequest } from '../src/acp-bridge.mjs';
import { defaultPath } from '../src/paths.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { beginPairing, openSession, DEMO_REDIRECT } from '../src/demo-worker.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { startAdapter } from './acp-client.mjs';
import { reservedPort } from '../src/test-support/port.mjs';

import { handleFrame, main, projectAdmission, TOOLS } from '../src/mcp-stdio.mjs';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { updateWorkerRepoPolicy } from '../src/workers.mjs';

const answerQuestion = TOOLS.find(tool => tool.name === 'dalan_answer').inputSchema.properties.question_id;
assert.equal(new RegExp(answerQuestion.pattern).test('-q1'), false, 'question IDs must not start with a dash');
assert.match(TOOLS.find(tool => tool.name === 'dalan_submit').inputSchema.properties.assignment.description, /cannot start with a dash/);

// BEGIN invalid identifier fixture
for (const id of [true, false, {}]) {
  const reply = await handleFrame({jsonrpc:'2.0',method:'ping',id});
  assert.equal(reply.id,null);
  assert.equal(reply.error?.code,-32600);
  assert.equal(reply.result,undefined);
}
for (const id of [1,'a',null]) {
  assert.deepEqual(await handleFrame({jsonrpc:'2.0',method:'ping',id}),{jsonrpc:'2.0',id,result:{}});
}
assert.equal(await handleFrame({jsonrpc:'2.0',method:'ping'}),null);
console.log('PASS stdio validates request identifier types before dispatch');
// END invalid identifier fixture

// Admission is a caller view, including state and outcomes but not host budgets.
for (const state of ['live', 'break', 'no_live_subscription']) {
  const admission = projectAdmission({ start: 'queued', worker_state: state, until: 'later', until_source: 'owner_reported',
    ahead: { count: 1, budget: 'budget-sentinel' },
    latency: { claimed: { n: 1, spend: 'spend-sentinel' } },
    track_record: { worker: 'acme', kind: 'review', n: 2, outcomes: { landed: 1, budget: 'budget-sentinel' }, budget: 'budget-sentinel' },
    spend: 'spend-sentinel', budget: 'budget-sentinel' });
  assert.equal(admission.worker_state, state);
  assert.equal(admission.until_source, 'owner_reported');
  assert.equal(admission.track_record.outcomes.landed, 1);
  assert.doesNotMatch(JSON.stringify(admission), /spend-sentinel|budget-sentinel/);
}

// Small in-memory frames exercise byte counting without a live peer.
{
  const make = id => Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'ping', id }));
  const boundary = make('é');
  const limit = boundary.length;
  const responses = [];
  const input = Readable.from([
    Buffer.from(' '), make('é'), Buffer.from('\n'),
    Buffer.from('   '), make('é'), Buffer.from('\n'),
    boundary.subarray(0, limit - 2), boundary.subarray(limit - 2), Buffer.from('\r'),
    Buffer.from('\n'), make(9),
  ]);
  await main({ input, maxFrameBytes: limit, output: { write: text => responses.push(JSON.parse(text)) } });
  assert.equal(responses.length, 4);
  for (const error of responses.slice(0, 2)) {
    assert.equal(error.id, null);
    assert.equal(error.error?.code, -32600);
  }
  assert.deepEqual(responses.slice(2).map(frame => frame.id).sort(), [9, 'é'].sort());
}

const repo = path.resolve(import.meta.dirname, '..');
const WORKER = 'acme';
const tempRoot = process.env.DOT_BRIDGE_TEST_TMP ?? os.tmpdir();
fs.mkdirSync(tempRoot, { recursive: true });
const home = fs.mkdtempSync(path.join(tempRoot, 'dalan-mcp-'));
const fixtureRepo = path.join(home, 'fixture');
fs.mkdirSync(fixtureRepo);
const git = (...args) => execFileSync('git', args, { cwd: fixtureRepo, encoding: 'utf8' }).trim();
git('init', '-q');
fs.writeFileSync(path.join(fixtureRepo, 'README.md'), 'Pinned fixture.\n');
git('add', 'README.md');
git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture');
const fixtureSha = git('rev-parse', 'HEAD');
let port = null;
const env = { PATH: process.env.PATH, HOME: home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: '0', DALAN_CATALOG_PROFILE: 'protocol-v0', DALAN_GITHUB_URL_EXAMPLE_FIXTURE: fixtureRepo };
const dalan = args => new Promise((resolve, reject) => execFile(process.execPath, [path.join(repo, 'bin/dalan.mjs'), ...args], { env, cwd: repo, timeout: 30_000 },
  (error, stdout, stderr) => error ? reject(new Error(`dalan ${args.slice(0, 2).join(' ')}: ${(stderr || stdout || error.message).trim()}`)) : resolve(stdout)));
const log = path.join(home, 'server.log');
let server, mcp;
const stdoutLines = [];
const stderrChunks = [];
const pending = new Map();
const send = frame => mcp.stdin.write(`${JSON.stringify(frame)}\n`);
let nextId = 1;
const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  const timer = setTimeout(() => reject(new Error(`no response to ${method}`)), 60_000);
  pending.set(id, value => { clearTimeout(timer); resolve(value); });
  send({ jsonrpc: '2.0', id, method, params });
});
const call = async (name, args) => {
  const response = await rpc('tools/call', { name, arguments: args });
  assert.equal(response.error, undefined, `tools/call ${name} must not be a transport error: ${JSON.stringify(response.error)}`);
  return response.result;
};
const textOf = result => JSON.parse(result.content[0].text);
try {
  const started = await reservedPort({ start: async candidate => {
    port = candidate; env.DALAN_PORT = String(candidate);
    fs.rmSync(path.join(home, '.config'), { recursive: true, force: true });
    fs.rmSync(path.join(home, '.local'), { recursive: true, force: true });
    await dalan(['init', '--worker', WORKER, '--public-url', `http://127.0.0.1:${port}`]);
    const workersFile = path.join(home, '.config/dalan/workers.json');
    const workers = JSON.parse(fs.readFileSync(workersFile, 'utf8'));
    workers.workers[WORKER].adapter = 'protocol-v0';
    fs.writeFileSync(workersFile, JSON.stringify(workers), { mode: 0o600 });
    updateWorkerRepoPolicy(workersFile, WORKER, 'allow', 'example/fixture');
    const fd = fs.openSync(log, 'w', 0o600);
    server = spawn(process.execPath, [path.join(repo, 'src/server.mjs')], { env, cwd: repo, stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    for (let i = 0; i < 300; i++) {
      const output = fs.readFileSync(log, 'utf8');
      if (/MCP listening/.test(output)) return server;
      if (server.exitCode !== null) {
        if (/EADDRINUSE/.test(output)) throw Object.assign(new Error(output), { code: 'EADDRINUSE' });
        throw new Error(`server did not start:\n${output}`);
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`server did not start:\n${fs.readFileSync(log, 'utf8')}`);
  } });
  port = started.port; server = started.value;
  const configDir = path.join(home, '.config/dalan');
  const secret = /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(path.join(configDir, 'env'), 'utf8'))[1];
  const mcpUrl = `http://127.0.0.1:${port}/${secret}/mcp`;
  await dalan(['connect', 'allow-callback', 'http://127.0.0.1/callback']);
  await dalan(['connect', 'start', '--worker', WORKER]);
  const pairing = await beginPairing(mcpUrl);
  await dalan(['connect', 'approve', pairing.code, '--worker', WORKER, '--confirm-redirect', DEMO_REDIRECT, '--replace']);
  const workerCall = await openSession(mcpUrl, await pairing.complete());

  mcp = spawn(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'mcp'], { env, cwd: repo, stdio: ['pipe', 'pipe', 'pipe'] });
  mcp.stderr.on('data', chunk => stderrChunks.push(String(chunk)));
  readline.createInterface({ input: mcp.stdout }).on('line', line => {
    stdoutLines.push(line);
    const frame = JSON.parse(line); // stdout carries protocol frames only: anything else throws here
    assert.equal(frame.jsonrpc, '2.0');
    pending.get(frame.id)?.(frame);
    pending.delete(frame.id);
  });

  // initialize: version negotiation like the main server.
  const init = (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })).result;
  assert.equal(init.protocolVersion, '2025-06-18');
  assert.ok(init.capabilities.tools);
  assert.equal(init.serverInfo.name, 'dalan-mcp');
  const unknown = (await rpc('initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 'test', version: '0' } })).result;
  assert.equal(unknown.protocolVersion, '2025-11-25');
  const tasks = 'io.modelcontextprotocol/tasks';
  const taskOffer = (await rpc('initialize', { protocolVersion: '2025-11-25',
    capabilities: { extensions: { [tasks]: {} } }, clientInfo: { name: 'test', version: '0' } })).result;
  assert.equal(taskOffer.capabilities.extensions?.[tasks], undefined);
  assert.equal((await rpc('tasks/get', { taskId: 'unallocated-fixture' })).error.code, -32601);
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  // tools/list: exact names, schemas and annotations.
  const tools = (await rpc('tools/list', {})).result.tools;
  assert.deepEqual(tools.map(t => t.name).sort(), ['dalan_accept', 'dalan_answer', 'dalan_cancel', 'dalan_correct', 'dalan_forecast', 'dalan_questions', 'dalan_result', 'dalan_status', 'dalan_submit', 'dalan_wait']);
  const byName = Object.fromEntries(tools.map(t => [t.name, t]));
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object', tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.ok(tool.description.length > 20, tool.name);
  }
  for (const name of ['dalan_status', 'dalan_result', 'dalan_wait', 'dalan_questions']) assert.equal(byName[name].annotations.readOnlyHint, true, name);
  assert.deepEqual(byName.dalan_submit.inputSchema.properties.priority_class.enum, ['normal', 'background']);
  assert.equal(byName.dalan_submit.inputSchema.properties.requirements.type, 'array');
  assert.equal(byName.dalan_submit.annotations.readOnlyHint, false);
  assert.equal(byName.dalan_forecast.annotations.readOnlyHint, true);
  assert.equal(byName.dalan_forecast.annotations.idempotentHint, true);
  assert.equal(byName.dalan_submit.annotations.destructiveHint, false);
  assert.deepEqual(byName.dalan_wait.inputSchema.required, ['request_id']);
  assert.equal(byName.dalan_wait.inputSchema.properties.timeout_seconds.maximum, 300);

  assert.deepEqual(byName.dalan_questions.inputSchema.required, ['id']);
  assert.deepEqual(byName.dalan_answer.inputSchema.required, ['id', 'question_id', 'text']);
  // Test the answer identifier boundary as data only: invalid inputs are
  // never sent through the child runner. The normal answer roundtrip below
  // separately proves that a valid question ID still works.
  const qidPattern = new RegExp(byName.dalan_answer.inputSchema.properties.question_id.pattern);
  assert.doesNotMatch('-fixture', qidPattern);
  assert.doesNotMatch('fixture' + String.fromCharCode(0) + 'question', qidPattern);
  assert.match('fixture-question:1', qidPattern);
  assert.equal(byName.dalan_answer.annotations.readOnlyHint, false);
  assert.equal(byName.dalan_answer.annotations.idempotentHint, true);
  assert.match(byName.dalan_wait.description, /dalan_questions.*dalan_answer.*dalan_wait/);
  for (const [name, destructiveHint] of [['dalan_cancel', true], ['dalan_accept', false], ['dalan_correct', false]]) {
    const { annotations: { readOnlyHint, destructiveHint: destructive, idempotentHint, openWorldHint } } = byName[name];
    assert.deepEqual({ readOnlyHint, destructive, idempotentHint, openWorldHint },
      { readOnlyHint: false, destructive: destructiveHint, idempotentHint: true, openWorldHint: false }, name);
  }
  assert.deepEqual(byName.dalan_correct.inputSchema.properties.assignment, byName.dalan_submit.inputSchema.properties.assignment);
  // Validation errors must be local, before an unknown job can reach the CLI.
  for (const [args, message] of [
    [{ id: 'req_unknown_validation', question_id: 'q1', text: '' }, /must not be blank/],
    [{ id: 'req_unknown_validation', question_id: 'q1', text: '   ' }, /must not be blank/],
    [{ id: 'req_unknown_validation', question_id: 'q1', text: 'x'.repeat(4097) }, /4096 UTF-8 bytes/],
    [{ id: 'req_unknown_validation', question_id: 'q1', text: 'é'.repeat(2049) }, /4096 UTF-8 bytes/],
    [{ id: 'req_unknown_validation', question_id: '../q1', text: 'ok' }, /question_id/],
    [{ id: 'req_unknown_validation', text: 'ok' }, /question_id/],
    [{ id: 'req_unknown_validation', question_id: 'q1', text: 42 }, /text/],
    [{ id: 'req_unknown_validation', question_id: 'q1', text: '-option' }, /dash/],
  ]) {
    const invalid = await call('dalan_answer', args);
    assert.equal(invalid.isError, true); assert.match(invalid.content[0].text, message);
  }
  assert.equal((await call('dalan_questions', {})).isError, true);
  assert.equal((await call('dalan_questions', { id: 'bad/id' })).isError, true);
  assert.equal((await call('dalan_questions', { id: 'req_unknown_validation', extra: true })).isError, true);

  // dalan_status reaches the bridge through the admin socket.
  const status = await call('dalan_status', {});
  assert.notEqual(status.isError, true, JSON.stringify(status));
  assert.equal(typeof textOf(status), 'object');

  // submit -> worker finishes -> wait -> result
  const requestId = `req_${randomUUID()}`;
  const assignment = { schema_version: 1, request_id: requestId, brief: 'Report the exact phrase: mcp roundtrip report.', inputs: [], expected_output: 'Text report.', execution_scope: 'read-only' };
  // Malformed, inert fixture names must be rejected by the adapter, not by the CLI.
  const workerRefusal = await call('dalan_submit', { assignment, worker: '-x', execution: 'none' });
  assert.equal(workerRefusal.isError, true);
  assert.match(workerRefusal.content[0].text, /worker name must not start with a dash/);
  for (const [name, args] of [
    ['dalan_wait', { request_id: '-fixture-id' }],
    ['dalan_result', { request_id: '-fixture-id' }],
    ['dalan_questions', { id: '-fixture-id' }],
  ]) {
    const refused = await call(name, args);
    assert.equal(refused.isError, true, name);
    assert.match(refused.content[0].text, /is not a valid request id.*cannot start with a dash/, name);
  }
  const forecast = await call('dalan_forecast', { assignment, execution: 'none' });
  assert.notEqual(forecast.isError, true, JSON.stringify(forecast));
  const forecastAnswer = textOf(forecast);
  assert.equal(forecastAnswer.verdict,'admissible');
  assert.ok(forecastAnswer.admission);
  assert.ok(Object.keys(forecastAnswer).every(key=>['verdict','reasons','admission','track_record'].includes(key)));
  assert.equal((await call('dalan_result', { request_id: requestId })).isError, true, 'forecast did not queue the request');
  const invalid = { ...assignment, brief: '' };
  const badForecast = await call('dalan_forecast', { assignment: invalid, execution: 'none' });
  const dryRun = await call('dalan_submit', { assignment: invalid, execution: 'none', dry_run: true });
  assert.equal(badForecast.isError, true);
  assert.equal(dryRun.isError, true);
  assert.equal(textOf(badForecast).verdict, textOf(dryRun).verdict);
  assert.deepEqual(textOf(badForecast).reasons, textOf(dryRun).reasons);

  // The CLI verbs: `dalan forecast` is a dry-run submit and queues nothing; `dalan correct` refuses a flag in the request id slot.
  const cli = (args, input) => new Promise(resolve => { const child = execFile(process.execPath, [path.join(repo, 'bin/dalan.mjs'), ...args], { env, cwd: repo }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })); if (input !== undefined) child.stdin.end(input); });
  const cliId = `req_${randomUUID()}`;
  const cliForecast = await cli(['forecast', '--stdin', '--execution', 'none', '--json'], JSON.stringify({ ...assignment, request_id: cliId }));
  assert.equal(cliForecast.code, 0, cliForecast.stderr);
  const cliEnvelope=JSON.parse(cliForecast.stdout);
  assert.equal(cliEnvelope.verdict,forecastAnswer.verdict);
  assert.deepEqual(cliEnvelope.reasons,forecastAnswer.reasons);
  // The MCP answer is the CLI envelope's forecast fields for the same input: every key it carries is a CLI key with the
  // same value, so the check follows the envelope as it grows. The track record and the admission snapshot each carry
  // an `at` clock time taken per call, so those two are compared without it.
  const withoutAt = ({ at, ...record }) => {
    assert.equal(typeof at, 'string');
    assert.equal(new Date(at).toISOString(), at);
    return record;
  };
  const comparable = (key, value) => key === 'track_record' || key === 'admission' ? withoutAt(value) : value;
  for (const key of Object.keys(forecastAnswer)) {
    assert.ok(Object.hasOwn(cliEnvelope, key), `MCP forecast key ${key} is missing from the CLI envelope`);
    assert.deepEqual(comparable(key, cliEnvelope[key]), comparable(key, forecastAnswer[key]), `forecast ${key} differs between the CLI and MCP`);
  }
  assert.equal(Object.hasOwn(forecastAnswer, 'track_record'), Object.hasOwn(cliEnvelope, 'track_record'));
  assert.equal((await call('dalan_result', { request_id: cliId })).isError, true, 'dalan forecast did not queue the request');
  const noJob=await cli(['forecast']);
  assert.equal(noJob.code,1,noJob.stderr+noJob.stdout);
  for(const option of ['--file','--stdin','--brief']) assert.ok((noJob.stderr+noJob.stdout).includes(option),option);
  const badId=await cli(['correct','bad id','--json']);
  assert.equal(badId.code,2,badId.stderr+badId.stdout);
  assert.match(JSON.parse(badId.stderr).error,/usage: dalan correct REQUEST_ID/);
  for (const bad of [['correct', '--revises', 'req_aaaaaaaa'], ['correct', '--dry-run'], ['correct']]) {
    const run = await cli(bad);
    assert.equal(run.code, 2, `${bad.join(' ')}: ${run.stderr}`);
    assert.match(run.stderr, /usage: dalan correct REQUEST_ID/);
  }

  const unavailable = await call('dalan_submit', { assignment: { ...assignment, request_id: `req_${randomUUID()}` }, execution: 'none', requirements: ['immutable_input_snapshot'] });
  assert.equal(unavailable.isError, true);
  assert.match(unavailable.content[0].text, /capability_not_available: immutable_input_snapshot/);
  const pinnedId = `req_${randomUUID()}`;
  const pinned = await call('dalan_submit', { assignment: { schema_version: 1, request_id: pinnedId, inputs: [], execution_scope: 'read-only', scope_paths: ['README.md'], expected_output: 'Text report.' },
    task: 'Read README.md and report its title.', execution: 'none', priority_class: 'background', requirements: ['identified_questions'], repo: 'example/fixture', base: fixtureSha });
  assert.notEqual(pinned.isError, true, JSON.stringify(pinned));
  assert.equal(textOf(pinned).request_id, pinnedId);
  const invalidCapability = await call('dalan_submit', { assignment: { ...assignment, request_id: `req_${randomUUID()}` },
    execution: 'none', requirements: ['identified_questions,identified_questions'] });
  assert.equal(invalidCapability.isError, true);
  assert.match(invalidCapability.content[0].text, /requirements.*capability names/);
  const pinnedDb = new DatabaseSync(path.join(home, '.local/share/dalan/bridge.db'), { readOnly: true });
  try {
    const row = pinnedDb.prepare('SELECT priority, required_capabilities, payload FROM assignments WHERE request_id=?').get(pinnedId);
    assert.equal(row.priority, 'background');
    assert.deepEqual(JSON.parse(row.required_capabilities), ['identified_questions']);
    const payload = JSON.parse(row.payload);
    assert.match(payload.brief, /^Read README\.md and report its title\./);
    assert.deepEqual(payload.inputs, [{ github_repo: 'example/fixture', base_sha: fixtureSha, head_sha: fixtureSha }]);
    assert.ok(JSON.stringify(textOf(pinned)).includes(pinnedId));
  } finally { pinnedDb.close(); }
  // Native CLI and ACP use the same real bridge and inspect its durable assignment payload.
  const nativeTask = 'Inspect the fixture without changing it.';
  const nativeJob = { ...assignment, brief: nativeTask, scope_paths: ['.'],
    inputs: [{ github_repo: 'example/fixture', base_sha: fixtureSha, head_sha: fixtureSha }] };
  const nativeId = `req_${randomUUID()}`;
  const nativeArgs = ['submit', '--stdin', '--background', '--execution', 'none', '--require-capability',
    'identified_questions,identified_questions', '--json'];
  const nativeInput = JSON.stringify({ ...nativeJob, request_id: nativeId });
  const native = await cli(nativeArgs, nativeInput);
  assert.equal(native.code, 0, native.stderr);
  assert.equal(JSON.parse(native.stdout).request_id, nativeId);
  const nativeRetry = await cli(nativeArgs, nativeInput);
  assert.equal(JSON.parse(nativeRetry.stdout).duplicate, true);
  const nativeView = JSON.parse(await dalan(['get', nativeId, '--json']));
  assert.equal(nativeView.priority, 'background');
  assert.deepEqual(nativeView.required_capabilities, ['identified_questions']);
  assert.equal(nativeView.assignment.brief, nativeTask);
  assert.deepEqual(nativeView.assignment.inputs, nativeJob.inputs);
  await dalan(['cancel', nativeId]);
  await dalan(['cancel', pinnedId]);

  const producer = path.join(home, 'acp-producer.json');
  fs.writeFileSync(producer, JSON.stringify({ repo_selection: { exclude: [] }, deny_path_terms: [] }));
  const acp = startAdapter({ ...env, DOT_ACP_SOCKET: adminSocketPath(path.join(home, '.local/share/dalan')),
    DALAN_ACP_BUILD_OWNERS: 'example', DALAN_ACP_REPO_CONFIG: producer,
    DOT_ACP_WORKER: WORKER, DOT_ACP_HEARTBEAT_MS: '50' }, fixtureRepo);
  const acpId = `acp-${randomUUID()}`;
  const acpTask = `Inspect the pinned repository example/fixture@${fixtureSha.toUpperCase()}.`;
  const acpText = `[dot-decision:${acpId}]\npriority: background\nrequires: identified_questions, identified_questions\n${acpTask}`;
  try {
    await acp.init();
    const session = (await acp.newSession(fixtureRepo)).sessionId;
    const turn = acp.prompt(session, acpText);
    const deadline = Date.now() + 8000;
    while (!acp.updates.some(update => update.sessionUpdate === 'agent_message_chunk')) {
      assert.ok(Date.now() < deadline, 'no child admission: ' + acp.stderr());
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const first = acp.updates.find(update => update.sessionUpdate === 'agent_message_chunk');
    assert.ok(first.content.text.startsWith(`Work ${acpId}. Admission: queued`), first.content.text);
    const acpRow = JSON.parse(await dalan(['get', acpId, '--json']));
    assert.equal(acpRow.priority, 'background');
    assert.deepEqual(acpRow.required_capabilities, ['identified_questions']);
    assert.ok(acpRow.assignment.brief.startsWith(acpTask));
    assert.deepEqual(acpRow.assignment.inputs, nativeJob.inputs);
    const grant = await workerCall('claim', { request_id: acpId, claimant: 'acme-agent' });
    const correction = await acp.prompt(session, 'Change the scope.');
    assert.match(correction.error?.message ?? '', /Same-session handoff is unavailable/);
    const successor = `req_${randomUUID()}`;
    const corrected = await call('dalan_correct', { revises: acpId, assignment: { ...assignment, request_id: successor },
      execution: 'none' });
    assert.equal(textOf(corrected).request_id, successor);
    assert.equal(textOf(await call('dalan_result', { request_id: successor })).revises.request_id, acpId);
    await workerCall('get', { request_id: acpId }); // expose revision note to the worker
    await workerCall('finish', { request_id: acpId, claim_id: grant.claim_id, outcome: 'completed',
      result: 'Original ACP report.' });
    assert.equal((await turn).result?.stopReason, 'end_turn');
    const stale = await call('dalan_accept', { request_id: acpId, verdict: 'accept' });
    assert.equal(stale.isError, true);
    assert.match(stale.content[0].text, /stale_revision/);
    await dalan(['cancel', successor]);
  } finally {
    acp.kill('SIGKILL');
    await acp.exited;
  }

  for (const name of ['dalan_forecast', 'dalan_submit']) {
    const previewId = `req_${randomUUID()}`;
    const preview = await call(name, { assignment: { ...assignment, request_id: previewId }, execution: 'none', priority_class: 'background', ...(name === 'dalan_submit' ? { dry_run: true } : {}) });
    assert.notEqual(preview.isError, true, JSON.stringify(preview));
    assert.equal((await call('dalan_result', { request_id: previewId })).isError, true, 'background preview stores no assignment');
  }
  const submitted = await call('dalan_submit', { assignment, execution: 'none', priority_class: 'background', requirements: [] });
  assert.notEqual(submitted.isError, true, JSON.stringify(submitted));
  assert.ok(JSON.stringify(textOf(submitted)).includes(requestId), 'submit returns the request id');
  assert.equal(textOf(submitted).recovery.get, `dalan get ${requestId}`);

  const db = new DatabaseSync(path.join(home, '.local/share/dalan/bridge.db'), { readOnly: true });
  const stored = db.prepare('SELECT priority, required_capabilities, payload FROM assignments WHERE request_id=?').get(requestId);
  db.close();
  assert.equal(stored.priority, 'background');
  assert.equal(stored.required_capabilities, null);
  assert.equal(JSON.parse(stored.payload).brief, assignment.brief);
  assert.ok(textOf(submitted).admission.track_record);
  assert.equal(textOf(submitted).admission.worker_state, 'no_live_subscription');
  const taskId = `req_${randomUUID()}`;
  const { brief: ignoredBrief, ...taskAssignment } = { ...assignment, request_id: taskId };
  const taskSubmit = await call('dalan_submit', { assignment: taskAssignment, task: 'Report the named task.', execution: 'none' });
  assert.notEqual(taskSubmit.isError, true, JSON.stringify(taskSubmit));
  assert.equal(textOf(await call('dalan_result', { request_id: taskId })).assignment.brief, 'Report the named task.');
  for (const field of ['brief', 'objective', 'stop_rule']) {
    const conflictId = `req_${randomUUID()}`;
    const conflict = await call('dalan_submit', { assignment: { ...taskAssignment, request_id: conflictId, [field]: 'Different instructions.' }, task: 'Original instructions.', execution: 'none' });
    assert.equal(conflict.isError, true, `${field} must conflict with task`);
    assert.equal((await call('dalan_result', { request_id: conflictId })).isError, true, 'conflicting task stores no assignment');
  }
  const partialRepo = await call('dalan_submit', { assignment: taskAssignment, repo: 'example/repo' });
  assert.equal(partialRepo.isError, true);
  assert.match(partialRepo.content[0].text, /repo and base/);

  // A resubmission of the same assignment is idempotent, as in the CLI.
  const again = await call('dalan_submit', { assignment, execution: 'none', priority_class: 'background', requirements: [] });
  assert.notEqual(again.isError, true, JSON.stringify(again));

  const early = await call('dalan_wait', { request_id: requestId, timeout_seconds: 1 });
  assert.notEqual(early.isError, true, 'a wait timeout is a state, not an error');
  assert.equal(textOf(early).status, 'timeout');
  const notFinished = await call('dalan_result', { request_id: requestId });
  assert.notEqual(notFinished.isError, true);
  assert.notEqual(textOf(notFinished).status, 'finished');

  const { claim_id } = await workerCall('claim', { request_id: requestId, claimant: 'acme-agent' });
  // openSession is a real generic worker client; questions-v1 exposes identified questions.
  const questionId = 'roundtrip.question';
  await workerCall('ask_question', { request_id: requestId, claim_id, question_id: questionId, text: 'Which report phrase?', purpose: 'clarification' });
  const waiting = await call('dalan_wait', { request_id: requestId, timeout_seconds: 1 });
  assert.notEqual(waiting.isError, true);
  assert.equal(textOf(waiting).status, 'question');
  const questions = await call('dalan_questions', { id: requestId });
  assert.notEqual(questions.isError, true);
  assert.ok(textOf(questions).questions.some(q => q.question_id === questionId));
  // Exactly 4096 UTF-8 bytes is allowed. Preserve the exact text through the CLI journal.
  const answerText = 'é'.repeat(2048);
  const answerArgs = { id: requestId, question_id: questionId, text: answerText };
  const answered = await call('dalan_answer', answerArgs);
  assert.notEqual(answered.isError, true, JSON.stringify(answered));
  assert.notEqual((await call('dalan_answer', answerArgs)).isError, true, 'exact retry uses saved journal');
  const mismatch = await call('dalan_answer', { ...answerArgs, text: 'different' });
  assert.equal(mismatch.isError, true);
  assert.match(mismatch.content[0].text, /answer_text_mismatch|different text/);
  const answeredQuestions = textOf(await call('dalan_questions', { id: requestId }));
  assert.equal(answeredQuestions.questions.find(q => q.question_id === questionId).answer, answerText);
  await workerCall('consume_answer', { request_id: requestId, claim_id, question_id: questionId });
  await workerCall('finish', { request_id: requestId, claim_id, outcome: 'completed', summary: 'mcp roundtrip report', result: 'mcp roundtrip report' });
  const waited = await call('dalan_wait', { request_id: requestId, timeout_seconds: 20 });
  assert.notEqual(waited.isError, true, JSON.stringify(waited));
  assert.equal(textOf(waited).status, 'finished');
  const result = await call('dalan_result', { request_id: requestId });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.equal(textOf(result).status, 'finished');
  assert.equal(textOf(result).report.result, 'mcp roundtrip report');
  assert.deepEqual(result.structuredContent, textOf(result));
  const accepted = await call('dalan_accept', { request_id: requestId, verdict: 'accept', note: 'fixture accepts' });
  assert.notEqual(accepted.isError, true, JSON.stringify(accepted));
  // Seed final-claim check and owner apply evidence in this fixture's DB. Both requester routes must
  // carry the independent passing-check total even when that very same job is also landed.
  const dataDir=defaultPath(home,'.local/share/dot-bridge');
  const evidenceStore=new Store(path.join(dataDir,'bridge.db'));
  try {
    evidenceStore.lifecycle(requestId,'check_passed','system','fixture final-claim check');
    evidenceStore.decide(requestId,'applied');
  } finally {evidenceStore.db.close();}
  const countedAssignment={...assignment,request_id:`req_${randomUUID()}`};
  const countedForecast=await call('dalan_forecast',{assignment:countedAssignment,execution:'none'});
  assert.notEqual(countedForecast.isError,true,JSON.stringify(countedForecast));
  const countedRecord=textOf(countedForecast).admission.track_record;
  assert.equal(countedRecord.accepted,1,'recorded owner acceptance reaches the MCP admission');
  assert.equal(countedRecord.check_passed,1,'a landed result still counts as checked passing');
  assert.equal(countedRecord.outcomes.landed,1);
  assert.equal(countedRecord.outcomes.check_passed,0,'the exclusive outcome bucket stays separate');
  // Earlier caller and ACP scenarios leave three cancellations and two completed jobs.
  // The history includes all five, independently of the one accepted/checked/landed result.
  assert.equal(countedRecord.n,5);
  assert.equal(countedRecord.outcomes.owner_cancelled,3);
  assert.equal(countedRecord.outcomes.finished_unchecked,1);
  assert.equal(Object.values(countedRecord.outcomes).reduce((sum,n)=>sum+n,0),countedRecord.n);
  assert.equal(countedRecord.window_days,7);
  assert.deepEqual(countedRecord.session_duration,{source:'unobserved',n:0,p50_ms:null});
  const countedCli=await cli(['forecast','--stdin','--execution','none','--json'],JSON.stringify(countedAssignment));
  assert.equal(countedCli.code,0,countedCli.stderr);
  assert.deepEqual(JSON.parse(countedCli.stdout).admission.track_record,countedRecord,'CLI and MCP share the public record');
  assert.equal(typeof textOf(countedForecast).admission.latency.censored.expired_unclaimed,'number');
  const savedOwner=JSON.parse(fs.readFileSync(path.join(dataDir,'receipts',createHash('sha256').update(requestId).digest('hex')+'.json'),'utf8'));
  const attachRoute=`/get?id=${encodeURIComponent(requestId)}&peek=1&admission=1`;
  await assert.rejects(adminRequest(adminSocketPath(dataDir),attachRoute,{token:'wrong-owner'}),/invalid owner capability/);
  const attached=await adminRequest(adminSocketPath(dataDir),attachRoute,{token:savedOwner.token});
  assert.equal(attached.admission.status,'finished');
  assert.equal(attached.admission.start,undefined,'a finished attachment must not claim it is queued');
  assert.deepEqual(attached.admission.track_record,countedRecord,'authenticated attachment uses the same measured record');
  assert.equal(textOf(await call('dalan_result',{request_id:requestId})).admission,undefined,'ordinary polling does not fetch history');
  // Inject inert malformed accounting at the actual admin -> CLI -> MCP boundary.
  const socket=adminSocketPath(dataDir),realSocket=path.join(path.dirname(socket),'r'+randomUUID().slice(0,6)+'.s');
  const privateMarker='C1_MALFORMED_REPLY_SENTINEL';
  const proxy=http.createServer((req,res)=>{
    const upstream=http.request({socketPath:realSocket,path:req.url,method:req.method,headers:req.headers,agent:false},reply=>{
      let body='';reply.on('data',chunk=>{body+=chunk;});reply.on('end',()=>{
        const value=JSON.parse(body);
        if(req.url==='/status') {
          value.host_accounting={host_spend:privateMarker};
          value.subscription.workerHostSpend=privateMarker;
          value.budget.host_spend=privateMarker;
          for(const worker of Object.values(value.by_worker)) worker.worker_host_budget=privateMarker;
        }
        if(value.admission) {
          value.new_host_accounting={host_spend:privateMarker};
          if(value.reasons?.[0]) value.reasons[0].worker_host_budget=privateMarker;
          for(const key of ['duplicate','stored','dry_run','withdraw_prior','revision','retry_after_seconds','submission_warnings'])value[key]={host_spend:privateMarker};
          value.warnings=[{host_spend:privateMarker},'public fixture warning'];
          value.admission.track_record.accepted={host_spend:privateMarker};
          value.budget={window:'rolling_24h',calls_cap:50,bytes_cap:1024,host_spend:privateMarker};
        }
        res.writeHead(reply.statusCode,{'content-type':'application/json'});res.end(JSON.stringify(value));
      });
    });upstream.on('error',error=>{res.writeHead(500);res.end(JSON.stringify({error:error.message}));});req.pipe(upstream);
  });
  fs.renameSync(socket,realSocket);
  try {
    await new Promise((resolve,reject)=>{proxy.once('error',reject);proxy.listen(socket,resolve);});
    const cliStatus=await cli(['status','--json']);
    assert.equal(cliStatus.code,0,cliStatus.stderr);
    const mcpStatus=await call('dalan_status',{});
    assert.notEqual(mcpStatus.isError,true,JSON.stringify(mcpStatus));
    for(const status of [JSON.parse(cliStatus.stdout),textOf(mcpStatus)]) {
      assert.doesNotMatch(JSON.stringify(status),new RegExp(privateMarker));
      assert.ok(Number.isSafeInteger(status.budget.calls_cap),'bridge call cap stays public');
      assert.ok(Object.keys(status.by_worker).length,'worker diagnostics stay visible');
    }
    const noisyCli=await cli(['forecast','--stdin','--execution','none','--json'],JSON.stringify(countedAssignment));
    assert.equal(noisyCli.code,0,noisyCli.stderr);assert.doesNotMatch(noisyCli.stdout,new RegExp(privateMarker));
    const cleanCli=JSON.parse(noisyCli.stdout);assert.equal(cleanCli.budget.calls_cap,50);
    assert.equal(cleanCli.admission.track_record.accepted,undefined);
    const noisyMcp=await call('dalan_forecast',{assignment:countedAssignment,execution:'none'});
    assert.notEqual(noisyMcp.isError,true,JSON.stringify(noisyMcp));assert.doesNotMatch(JSON.stringify(noisyMcp),new RegExp(privateMarker));
    assert.deepEqual(cleanCli.warnings,['public fixture warning']);
    const cliReceipt=await cli(['submit','--stdin','--execution','none','--json'],JSON.stringify({...countedAssignment,request_id:`req_${randomUUID()}`}));
    assert.equal(cliReceipt.code,0,cliReceipt.stderr+cliReceipt.stdout);
    assert.doesNotMatch(cliReceipt.stdout+cliReceipt.stderr,new RegExp(privateMarker));
    assert.equal(JSON.parse(cliReceipt.stdout).status,'queued');
    const mcpReceipt=await call('dalan_submit',{assignment:{...countedAssignment,request_id:`req_${randomUUID()}`},execution:'none'});
    assert.notEqual(mcpReceipt.isError,true,JSON.stringify(mcpReceipt));
    assert.doesNotMatch(JSON.stringify(mcpReceipt),new RegExp(privateMarker));
    assert.equal(textOf(mcpReceipt).status,'queued');
    assert.deepEqual(textOf(mcpReceipt).warnings,['public fixture warning']);

  } finally {
    if(proxy.listening)await new Promise(resolve=>proxy.close(resolve));
    fs.renameSync(realSocket,socket);
  }



  // Correction records lineage but does not cancel the predecessor; cancellation is separate.
  const cancelId = `req_${randomUUID()}`;
  const revisedId = `req_${randomUUID()}`;
  assert.notEqual((await call('dalan_submit', { assignment: { ...assignment, request_id: cancelId }, execution: 'none' })).isError, true);
  const runningGrant = await workerCall('claim', { request_id: cancelId, claimant: 'acme-agent' });
  await workerCall('ask_question', { request_id: cancelId, claim_id: runningGrant.claim_id, question_id: 'correction.pending', text: 'Which label?' });
  const correctionArgs = { revises: cancelId, assignment: { ...assignment, request_id: revisedId, brief: 'Use the revised inputs.' }, execution: 'none' };
  const revised = await call('dalan_correct', correctionArgs);
  // Deliberately discard the first receipt for reconciliation.
  const recovered = await call('dalan_correct', correctionArgs);
  assert.equal(textOf(recovered).request_id, revisedId);
  assert.equal(textOf(recovered).duplicate, true);
  const prior = textOf(await call('dalan_result', { request_id: cancelId }));
  assert.equal(prior.status, 'claimed');
  assert.equal(prior.revised_by?.request_id, revisedId);
  assert.equal(textOf(await call('dalan_questions', { id: cancelId })).questions[0].question_id, 'correction.pending');
  assert.notEqual(revised.isError, true, JSON.stringify(revised));
  assert.equal(textOf(revised).request_id, revisedId);
  assert.notEqual(revisedId, cancelId);
  assert.equal(JSON.parse(await dalan(['get', revisedId, '--json'])).revises?.request_id, cancelId);
  const cliPrior=`req_${randomUUID()}`, cliReplacement=`req_${randomUUID()}`;
  const created=await call('dalan_submit',{assignment:{...assignment,request_id:cliPrior},execution:'none'});
  assert.notEqual(created.isError,true,JSON.stringify(created));
  const corrected=await cli(['correct',cliPrior,'--stdin','--execution','none','--json'],
    JSON.stringify({...assignment,request_id:cliReplacement}));
  assert.equal(corrected.code,0,corrected.stderr+corrected.stdout);
  assert.equal(JSON.parse(corrected.stdout).request_id,cliReplacement);
  const storedCliReplacement = JSON.parse(await dalan(['get',cliReplacement,'--json']));
  assert.equal(storedCliReplacement.revises?.request_id, cliPrior);
  assert.equal(storedCliReplacement.execution?.mode ?? storedCliReplacement.execution, 'none');
  const correctedResult=await call('dalan_result',{request_id:cliReplacement});
  assert.notEqual(correctedResult.isError,true,JSON.stringify(correctedResult));
  assert.equal(textOf(correctedResult).status,'queued');
  assert.equal(textOf(await call('dalan_result', { request_id: cancelId })).status, 'claimed');
  const cancelled = await call('dalan_cancel', { request_id: cancelId, reason: 'fixture cleanup' });
  assert.notEqual(cancelled.isError, true, JSON.stringify(cancelled));
  const cancellation = textOf(cancelled);
  assert.equal(cancellation.status, 'cancelled', JSON.stringify(cancellation));
  const replayedCancel = textOf(await call('dalan_cancel', { request_id: cancelId, reason: 'fixture cleanup' }));
  assert.equal(replayedCancel.authority_revoked, true);
  assert.equal(replayedCancel.compute_stopped, false);
  await assert.rejects(workerCall('progress', { request_id: cancelId, claim_id: runningGrant.claim_id, note: 'Late progress' }), /terminal|cancelled/);
  await assert.rejects(workerCall('finish', { request_id: cancelId, claim_id: runningGrant.claim_id,
    outcome: 'completed', summary: 'Late finish', result: 'Late finish' }), /assignment_cancelled/);
  const withdrawn = textOf(await call('dalan_result', { request_id: cancelId }));
  assert.equal(withdrawn.status, 'cancelled');
  assert.equal(withdrawn.report, null);
  assert.ok(withdrawn.late_evidence);
  assert.equal(withdrawn.lifecycle_events.filter(event => event.type === 'withdraw_work').length, 1);
  assert.equal(textOf(await call('dalan_result', { request_id: revisedId })).status, 'queued');
  assert.equal((await call('dalan_accept', { request_id: 'req_unknown_verdict', verdict: 'accept' })).isError, true);
  // These malformed identifiers are data, not real CLI options. The shared
  // argument diagnostic is emitted before the owner operation can spawn.
  for (const id of ['-fixture-id', '-x']) {
    for (const [name, args] of [
      ['dalan_cancel', { request_id: id }],
      ['dalan_accept', { request_id: id, verdict: 'accept' }],
      ['dalan_correct', { revises: id, assignment: { ...assignment, request_id: revisedId } }],
      ['dalan_answer', { id, question_id: 'fixture-question', text: 'fixture answer' }],
    ]) {
      const refused = await call(name, args);
      assert.equal(refused.isError, true, name);
      assert.match(refused.content[0].text, /is not a valid request id.*cannot start with a dash/, name);
    }
  }
  // Read schema and harmless boundary fixtures; no external command or target.
  for(const name of ['dalan_result','dalan_wait','dalan_questions']) {
    const key=name==='dalan_questions'?'id':'request_id';
    const spec=byName[name].inputSchema.properties[key];
    assert.match(spec.description,/cannot start with a dash/,name);
    const pattern=new RegExp(spec.pattern);
    for(const prefix of ['r','1','_']) {
      for(const length of [8,128]) {
        assert.match(prefix+'-'+'a'.repeat(length-2),pattern,name);
      }
    }
    assert.doesNotMatch('r-'+'a'.repeat(5),pattern,name);
    assert.doesNotMatch('r-'+'a'.repeat(127),pattern,name);
    for(const length of [7,129]) {
      const id='r-'+'a'.repeat(length-2);
      const reply=await call(name,{[key]:id});
      assert.equal(reply.isError,true,name);
      assert.match(reply.content[0].text,/not a valid request id/,name);
    }
  }
  for(const prefix of ['r','1','_']) {
    for(const length of [8,128]) {
      const id=prefix+'-'+'a'.repeat(length-2);
      for(const [name,args] of [
        ['dalan_result',{request_id:id}],
        ['dalan_wait',{request_id:id,timeout_seconds:1}],
        ['dalan_questions',{id}],
      ]) {
        const reply=await call(name,args);
        assert.equal(reply.isError,true,name+' must perform the lookup');
        // Result lookup also supports messages; an unknown job can reach that fallback.
        const notFound=name==='dalan_result'?/assignment not found|message not found|no job/i:/assignment not found|no job/i;
        assert.match(reply.content[0].text,notFound,name+' must reach not-found handling');
      }
    }
  }
  for (const bad of ['-option', 'contains\u0000nul']) {
    for (const [name, args] of [
      ['dalan_cancel', { request_id: revisedId, reason: bad }],
      ['dalan_accept', { request_id: revisedId, verdict: 'reject', note: bad }],
    ]) {
      const refused = await call(name, args);
      assert.equal(refused.isError, true, name);
      assert.match(refused.content[0].text, /dash or contain NUL/);
    }
  }
  assert.equal(textOf(await call('dalan_result', { request_id: revisedId })).status, 'queued');

  // An ACP owner signer is authentication material, not a saved CLI submission.
  assert.ok(fs.existsSync(defaultPath(home, '.config/dot-bridge/acp-secret')));
  for (const priority_class of ['normal', 'background']) {
    for (const name of ['dalan_forecast', 'dalan_submit']) {
      const previewId = `req_${randomUUID()}`;
      const preview = await call(name, { assignment: { ...assignment, request_id: previewId },
        execution: 'none', priority_class, ...(name === 'dalan_submit' ? { dry_run: true } : {}) });
      assert.notEqual(preview.isError, true, JSON.stringify(preview));
      const db = new DatabaseSync(defaultPath(home, '.local/share/dot-bridge/bridge.db'), {readOnly:true});
      try { assert.equal(db.prepare('SELECT count(*) AS n FROM assignments WHERE request_id=?').get(previewId).n, 0); }
      finally { db.close(); }
    }
  }

  // The actual registry handler commits a protocol refusal without transforming its text into result JSON.
  const refusalId = `req_${randomUUID()}`;
  const refusalSubmit = await call('dalan_submit', { assignment: { ...assignment, request_id: refusalId,
    protocol: { profile: 'job-v0', source: 'fixture-source', scope: 'fixture-scope', policy: 'fixture-policy',
      destination: 'owner', retain_until_ms: Date.now() + 60_000 } }, execution: 'none' });
  assert.notEqual(refusalSubmit.isError, true, JSON.stringify(refusalSubmit));
  const refusalGrant = await workerCall('claim', { request_id: refusalId, claimant: 'acme-agent',
    command_key: 'fixture-claim', expected_revision: 1 });
  const raw = '  Refusé par la politique.\r\n\nContactez votre équipe.  \n';
  const { tools: registered } = await workerCall('list_tools', {});
  const protocolRefusal = registered.find(tool => tool.name === 'finish_protocol_provider_refusal');
  assert.ok(protocolRefusal, 'protocol provider refusals must be advertised through the registry');
  const finish = { tool: protocolRefusal.name, schema_hash: protocolRefusal.schema_hash, idempotency_key: 'fixture-provider-refusal',
    arguments: { request_id: refusalId, claim_id: refusalGrant.claim_id, epoch: refusalGrant.epoch,
      expected_revision: refusalGrant.revision, source: 'fixture-source', policy: 'fixture-policy', result: raw } };
  await assert.rejects(workerCall('finish', { request_id: refusalId, claim_id: refusalGrant.claim_id,
    command_key: 'untyped-refusal', expected_revision: refusalGrant.revision, outcome: 'refused_by_provider', result: raw }), /invalid outcome|outcome must be/);
  await assert.rejects(workerCall('call_tool_write', { ...finish, arguments: { ...finish.arguments, policy: 'different-policy' } }), /binding_mismatch/);
  const refusal = await workerCall('call_tool_write', finish);
  assert.deepEqual(await workerCall('call_tool_write', finish), refusal);
  await assert.rejects(workerCall('call_tool_write', { ...finish, arguments: { ...finish.arguments, result: raw.trim() } }), /idempotency_conflict/);
  for (const got of [
    JSON.parse(await dalan(['get', refusalId, '--json'])).report,
    textOf(await call('dalan_result', { request_id: refusalId })).report,
  ]) {
    assert.equal(got.outcome, 'refused_by_provider');
    assert.equal(got.result, raw);
    assert.equal(got.receipt_id, refusal.receipt_id);
  }
  for (const waited of [
    JSON.parse(await dalan(['wait', refusalId, '--timeout', '1', '--json'])),
    textOf(await call('dalan_wait', { request_id: refusalId, timeout_seconds: 1 })),
  ]) {
    assert.equal(waited.outcome, 'refused_by_provider');
    assert.equal(waited.report_result, raw);
  }
  const refusalDb = new DatabaseSync(path.join(home, '.local/share/dalan/bridge.db'), { readOnly: true });
  try {
    const bound = refusalDb.prepare('SELECT identity, receipt FROM immutable_result_bindings WHERE job=?').get(refusalId);
    assert.equal(JSON.parse(bound.identity).result, raw);
    assert.equal(JSON.parse(bound.receipt).receipt_id, refusal.receipt_id);
  } finally { refusalDb.close(); }

  // A long sequence of escaped characters in a bounded refusal still arrives intact.
  const escapedId = `req_${randomUUID()}`;
  const escapedJob = await call('dalan_submit', { assignment: { ...assignment, request_id: escapedId }, execution: 'none' });
  assert.equal(escapedJob.isError, undefined, JSON.stringify(escapedJob));
  const escapedGrant = await workerCall('claim', { request_id: escapedId, claimant: 'acme-agent' });
  const legacyRefusal = registered.find(tool => tool.name === 'finish_provider_refusal');
  assert.ok(legacyRefusal);
  const escaped = 'Provider declined.\n' + '\x01'.repeat(7000);
  await workerCall('call_tool_write', { tool: legacyRefusal.name, schema_hash: legacyRefusal.schema_hash,
    idempotency_key: 'fixture-escaped-refusal', arguments: { request_id: escapedId, claim_id: escapedGrant.claim_id, result: escaped } });
  const escapedRead = textOf(await call('dalan_result', { request_id: escapedId }));
  assert.equal(escapedRead.report.result, escaped);
  assert.equal(escapedRead.details_omitted, true);
  const escapedWait = textOf(await call('dalan_wait', { request_id: escapedId, timeout_seconds: 1 }));
  assert.equal(escapedWait.report_result, escaped);
  assert.equal(escapedWait.details_omitted, true);

  // Redaction and the size cap apply to a finished report.
  const bigId = `req_${randomUUID()}`;
  await call('dalan_submit', { assignment: { ...assignment, request_id: bigId }, execution: 'none' });
  const bigClaim = await workerCall('claim', { request_id: bigId, claimant: 'acme-agent' });
  const secretLine = `token ${'ghp_'}${'a1B2c3D4e5F6g7H8i9J0k1L2'}`;
  await workerCall('finish', { request_id: bigId, claim_id: bigClaim.claim_id, outcome: 'completed', summary: 'big', result: `${secretLine}\n${'x'.repeat(60_000)}` });
  const big = await call('dalan_result', { request_id: bigId });
  assert.notEqual(big.isError, true, JSON.stringify(big).slice(0, 500));
  assert.ok(!big.content[0].text.includes('a1B2c3D4e5F6g7H8i9J0k1L2'), 'secrets are redacted');
  assert.ok(big.content[0].text.length <= 34_000, `capped: ${big.content[0].text.length}`);
  assert.match(big.content[0].text, /truncated/);
  const rejected = await call('dalan_accept', { request_id: bigId, verdict: 'reject', note: 'fixture rejects' });
  assert.notEqual(rejected.isError, true, JSON.stringify(rejected));

  // A refused submission is a tool result with isError, carrying the CLI's verdict.
  const refused = await call('dalan_submit', { assignment: { ...assignment, request_id: `req_${randomUUID()}`, brief: '' }, execution: 'none', dry_run: true });
  assert.equal(refused.isError, true, JSON.stringify(refused));
  assert.match(refused.content[0].text, /"verdict":\s*"(clarify|reject)"/);
  const badShape = await call('dalan_submit', { assignment: { schema_version: 1, brief: 'no id' } });
  assert.equal(badShape.isError, true);
  assert.match(badShape.content[0].text, /request_id/);

  // Bad arguments and unknown ids are tool errors, not crashes or transport errors.
  const noId = await call('dalan_wait', {});
  assert.equal(noId.isError, true);
  const extra = await call('dalan_status', { surprise: true });
  assert.equal(extra.isError, true);
  const unknownRequest = await call('dalan_result', { request_id: 'req_does_not_exist' });
  assert.equal(unknownRequest.isError, true);
  const unknownTool = await rpc('tools/call', { name: 'nope', arguments: {} });
  assert.equal(unknownTool.error.code, -32602);
  assert.equal((await rpc('no/such', {})).error.code, -32601);
  assert.deepEqual((await rpc('ping', {})).result, {});

  // A malformed frame gets a parse error and the process keeps serving.
  const parseError = new Promise(resolve => pending.set(null, resolve));
  mcp.stdin.write('{this is not json\n');
  const parsed = await parseError;
  assert.equal(parsed.error.code, -32700);
  assert.equal(parsed.id, null);
  assert.equal(mcp.exitCode, null, 'the process survives a malformed frame');
  assert.equal(typeof (await call('dalan_status', {})).content[0].text, 'string');

  // Closing stdin ends the process cleanly.
  mcp.stdin.end();
  const code = await new Promise(resolve => mcp.once('exit', resolve));
  assert.equal(code, 0);
  assert.ok(stdoutLines.length > 10);
  console.log('dalan-mcp-test: ok');
} finally {
  if (mcp && mcp.exitCode === null) mcp.kill('SIGKILL');
  if (server && server.exitCode === null) { server.kill('SIGTERM'); await new Promise(resolve => server.once('exit', resolve)); }
  if (process.exitCode) console.error(`mcp stderr:\n${stderrChunks.join('')}\nserver log:\n${fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''}`);
  fs.rmSync(home, { recursive: true, force: true });
}
