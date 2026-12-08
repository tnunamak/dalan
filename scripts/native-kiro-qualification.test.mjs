// Requesters using Kiro can delegate to the packaged Dalan agent and follow up on the same handle.
// Host qualification (approved installed Kiro CLI + disposable Dalan service):
//   DALAN_NATIVE_KIRO_QUALIFY=1 node --test scripts/native-kiro-qualification.test.mjs
// Without that opt-in only the package selector and the mock validator run;
// the route stays unqualified. First unsupported prerequisite in the worker
// sandbox: no kiro-cli on PATH (and no Kiro account/API key), so the gated
// test names that instead of qualifying from a mock.
const HOST = 'kiro';

import assert from 'node:assert/strict';
import {spawn, execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {beginPairing, DEMO_REDIRECT, workJob} from '../src/demo-worker.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const TOOLS = ['dalan_work_offer','dalan_work_recover','dalan_work_follow','dalan_work_questions','dalan_work_answer','dalan_wait'];
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Evidence a host run must print as its final DALAN_EVIDENCE line. A mock can
// exercise this validator; only evidence_level 'installed' from the gated
// host test below can qualify the route.
export function validateEvidence(ev, expected) {
  assert.equal(ev?.host, HOST);
  assert.ok(typeof ev.native_agent_id === 'string' && ev.native_agent_id, 'native delegation id/session is required');
  assert.ok(typeof ev.subagent_id === 'string' && ev.subagent_id, 'Dalan handle (subagent_id) is required');
  assert.equal(ev.worker, expected.worker, 'exact original worker');
  assert.equal(ev.original?.request_id, expected.originalId);
  assert.equal(ev.original?.result, expected.originalResult, 'exact original result, unmodified');
  assert.ok(ev.original?.receipt_id, 'original receipt_id is required');
  assert.equal(ev.follow_up?.request_id, expected.followId);
  assert.notEqual(ev.follow_up.request_id, ev.original.request_id, 'follow-up is a distinct request');
  assert.equal(ev.follow_up?.prior_request_id, expected.originalId, 'follow-up links to the original');
  assert.equal(ev.follow_up?.subagent_id, ev.subagent_id, 'follow-up stays on the same Dalan handle');
  assert.equal(ev.follow_up?.native_agent_id, ev.native_agent_id, 'follow-up stays on the same native agent/session');
  assert.equal(ev.follow_up?.result, expected.followResult, 'exact follow-up result, unmodified');
  assert.ok(ev.follow_up?.receipt_id, 'follow-up receipt_id is required');
  return ev.evidence_level === 'installed' ? 'qualified' : 'not-qualified';
}

function mockEvidence() {
  return {host: HOST, evidence_level: 'mock', native_agent_id: 'native-1', subagent_id: 'sub-1', worker: 'local',
    original: {request_id: 'req-original', result: 'exact one\n', receipt_id: 'rcpt-1'},
    follow_up: {request_id: 'req-follow', prior_request_id: 'req-original', subagent_id: 'sub-1',
      native_agent_id: 'native-1', result: 'exact two\n', receipt_id: 'rcpt-2'}};
}
const MOCK_EXPECTED = {worker: 'local', originalId: 'req-original', originalResult: 'exact one\n',
  followId: 'req-follow', followResult: 'exact two\n'};

test('mock exercises the evidence validator but cannot qualify the route', () => {
  assert.equal(validateEvidence(mockEvidence(), MOCK_EXPECTED), 'not-qualified');
  const sameId = mockEvidence(); sameId.follow_up.request_id = 'req-original';
  assert.throws(() => validateEvidence(sameId, MOCK_EXPECTED));
  const reworded = mockEvidence(); reworded.original.result = 'exact one';
  assert.throws(() => validateEvidence(reworded, MOCK_EXPECTED), /exact original result/);
  const newNative = mockEvidence(); newNative.follow_up.native_agent_id = 'native-2';
  assert.throws(() => validateEvidence(newNative, MOCK_EXPECTED), /same native/);
  const noWorker = mockEvidence(); delete noWorker.worker;
  assert.throws(() => validateEvidence(noWorker, MOCK_EXPECTED));
});

async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
  const {port} = srv.address();
  await new Promise(r => srv.close(r));
  return port;
}
const run = (cmd, args, opts) => new Promise((resolve, reject) => {
  execFile(cmd, args, {timeout: 600_000, maxBuffer: 4 << 20, ...opts},
    (error, stdout, stderr) => error && !opts?.allowFail
      ? reject(new Error(`${cmd} ${args[0]}: ${(stderr || stdout || error.message).trim()}`))
      : resolve({code: error?.code ?? 0, stdout, stderr}));
});

// Disposable Dalan service in a temp home (the dalan-mcp-test pattern):
// init + loopback server + demo worker paired through the real OAuth flow.
// The demo worker only finishes the two known request ids with exact reports.
async function disposableService(home) {
  const port = await freePort();
  const env = {...process.env, HOME: home, DALAN_HOME: home, DALAN_LOOPBACK: '1',
    DALAN_AUTH_MODE: 'builtin', DALAN_PORT: String(port)};
  const dalan = args => run(process.execPath, [path.join(repo, 'bin/dalan.mjs'), ...args], {env, cwd: repo});
  await dalan(['init', '--worker', 'local', '--public-url', `http://127.0.0.1:${port}`]);
  const log = path.join(home, 'server.log');
  const fd = fs.openSync(log, 'w', 0o600);
  const server = spawn(process.execPath, [path.join(repo, 'src/server.mjs')],
    {env, cwd: repo, stdio: ['ignore', fd, fd]});
  fs.closeSync(fd);
  for (let i = 0; i < 300 && !/MCP listening/.test(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''); i++) {
    if (server.exitCode !== null) throw new Error(`disposable service did not start:\n${fs.readFileSync(log, 'utf8')}`);
    await sleep(100);
  }
  const secret = /^BRIDGE_PATH_SECRET=(.+)$/m.exec(
    fs.readFileSync(path.join(home, '.config/dalan/env'), 'utf8'))[1];
  const mcpUrl = `http://127.0.0.1:${port}/${secret}/mcp`;
  await dalan(['connect', 'allow-callback', 'http://127.0.0.1/callback']);
  await dalan(['connect', 'start', '--worker', 'local']);
  const pairing = await beginPairing(mcpUrl);
  await dalan(['connect', 'approve', pairing.code, '--worker', 'local',
    '--confirm-redirect', DEMO_REDIRECT, '--replace']);
  const token = await pairing.complete();
  // `dalan` on PATH for the installed definition, resolving to the package
  // client entry point (package.json bin.dalan) against this disposable home.
  const binDir = path.join(home, 'bin'); fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'dalan'),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(repo, 'bin/dalan.mjs'))} "$@"\n`,
    {mode: 0o755});
  return {server, env: {...env, PATH: `${binDir}:${process.env.PATH}`},
    finishWhenQueued: async (requestId, report) => {
      const deadline = Date.now() + 540_000;
      for (;;) {
        try { return await workJob(mcpUrl, token, requestId, {claimant: 'local', report}); }
        catch (error) {
          if (!/is not pending/.test(error.message) || Date.now() > deadline) throw error;
          await sleep(1000);
        }
      }
    }};
}

test('package contract selector identifies the Kiro agent and Dalan client entry point', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
  assert.equal(pkg.bin.dalan, 'bin/dalan.mjs');
  const contract = JSON.parse(fs.readFileSync(
    path.join(repo, 'integrations/harnesses/shared/contract.json'), 'utf8'));
  assert.deepEqual(contract.tools, TOOLS);
  const agent = JSON.parse(fs.readFileSync(
    path.join(repo, 'integrations/harnesses/kiro/agents/dalan.json'), 'utf8'));
  assert.equal(agent.name, 'dalan');
  assert.deepEqual(Object.keys(agent.mcpServers), ['dalan']);
  assert.equal(agent.mcpServers.dalan.command, 'dalan');
  assert.deepEqual(agent.mcpServers.dalan.args, ['mcp']);
  assert.deepEqual(agent.tools, TOOLS.map(t => `@dalan/${t}`));
  assert.equal(agent.includeMcpJson, false);
});

const gated = process.env.DALAN_NATIVE_KIRO_QUALIFY === '1';
test('installed Kiro delegates, returns exact original, and follows up on the same handle',
  {skip: gated ? false : 'not qualified: set DALAN_NATIVE_KIRO_QUALIFY=1 on a host with the approved kiro-cli installed and signed in'},
  async () => {
    const version = await run('kiro-cli', ['--version'], {allowFail: true}).catch(() => null);
    assert.ok(version && version.code === 0,
      'first unsupported prerequisite: approved installed kiro-cli on PATH (signed in or KIRO_API_KEY set)');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-kiro-qual-'));
    const project = path.join(home, 'project');
    fs.mkdirSync(path.join(project, '.kiro/agents'), {recursive: true});
    fs.copyFileSync(path.join(repo, 'integrations/harnesses/kiro/agents/dalan.json'),
      path.join(project, '.kiro/agents/dalan.json'));
    const expected = {worker: 'local',
      originalId: `kiro-qual-${randomUUID()}`, originalResult: 'kiro original exact\n',
      followId: `kiro-qual-follow-${randomUUID()}`, followResult: 'kiro follow-up exact\n'};
    const svc = await disposableService(home);
    try {
      const prompt = [
        'Use only your dalan MCP tools. Offer this exact assignment with dalan_work_offer,',
        'execution "none", then dalan_wait/recover until terminal:',
        JSON.stringify({schema_version: 1, request_id: expected.originalId, inputs: [],
          brief: `Report the exact phrase: ${expected.originalResult.trim()}`,
          expected_output: 'The exact phrase.', execution_scope: 'read-only'}),
        'Then, in this same session, dalan_work_follow on the same subagent_id with',
        `prior_request_id ${expected.originalId} and this exact assignment, and wait until terminal:`,
        JSON.stringify({schema_version: 1, request_id: expected.followId, inputs: [],
          brief: `Report the exact phrase: ${expected.followResult.trim()}`,
          expected_output: 'The exact phrase.', execution_scope: 'read-only'}),
        'Finish with one line: DALAN_EVIDENCE ' + JSON.stringify({host: 'kiro',
          evidence_level: 'installed', native_agent_id: '<this Kiro session/agent id>',
          subagent_id: '<subagent_id>', worker: '<selected_worker>',
          original: {request_id: expected.originalId, result: '<exact report.result>',
            receipt_id: '<report.receipt_id>'},
          follow_up: {request_id: expected.followId, prior_request_id: expected.originalId,
            subagent_id: '<same subagent_id>', native_agent_id: '<same session/agent id>',
            result: '<exact report.result>', receipt_id: '<report.receipt_id>'}}),
      ].join('\n');
      const cli = run('kiro-cli', ['chat', '--v3', '--agent', 'dalan', '--no-interactive',
        `--trust-tools=${TOOLS.map(t => `@dalan/${t}`).join(',')}`, prompt],
        {cwd: project, env: svc.env});
      await svc.finishWhenQueued(expected.originalId, expected.originalResult);
      await svc.finishWhenQueued(expected.followId, expected.followResult);
      const {stdout} = await cli;
      const line = stdout.split('\n').filter(l => l.startsWith('DALAN_EVIDENCE ')).at(-1);
      assert.ok(line, `kiro-cli printed no DALAN_EVIDENCE line:\n${stdout}`);
      const ev = JSON.parse(line.slice('DALAN_EVIDENCE '.length));
      assert.equal(validateEvidence(ev, expected), 'qualified');
      console.log(`kiro ${version.stdout.trim()} qualified: ${JSON.stringify(ev)}`);
    } finally { svc.server.kill(); }
  });
