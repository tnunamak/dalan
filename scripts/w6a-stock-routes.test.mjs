#!/usr/bin/env node
// v3 W6.2 and Amendment 4, row W6a-21: "At this pin no such direct-act issuer is established for stock Claude Code Agent/Tasks, Codex
// spawn/follow-up, T3/ACP, generic MCP, Gemini/A2A or other v3 harnesses ... Without trusted input integration they are
// confirmation-required or explicit manual, not silently advertised as W7 native direct intent ... no inherited capabilities from a
// manifest or another harness." "In v1 every route is confirmation-required."
// This file reads the words an owner or a requester agent actually receives, from running code over a temp home: the bridge's status
// (JSON and text), its worker-facing MCP tool list, the `dalan mcp` stdio server's instructions and tool list, the help pages, and
// the A2A agent card. It then checks that none claims a direct act, that every stock route is unqualified, and that a harness's
// capabilities come from its own profile and its own frames, never from its name or from another harness.
// (The static scan of source files and profile data is in w6a-pairing-grants-nothing.test.mjs.)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Bridge, repo } from './w6a-bridge-fixture.mjs';
import { REQUESTER_CLIENTS } from '../src/requester-client-profile.mjs';
import { callerRoutes, callerRouteLines } from '../src/caller-route-status.mjs';
import { createA2aRequester } from '../src/a2a-requester.mjs';
import { formatStatusSummary } from '../src/status-summary.mjs';
import { until, childOutput } from '../src/test-support/until.mjs';

const DIRECT_CLAIM = /\bW7\b|direct[\s_-]*intent|one[\s_-]*sentence|native[\s_-]*direct|direct[\s_-]*act|trusted[\s_-]*input[\s_-]*(is|are)[\s_-]*(proved|established)/i;
const text = value => (typeof value === 'string' ? value : JSON.stringify(value));
const assertNoClaim = (where, value) => assert.doesNotMatch(text(value), DIRECT_CLAIM, `${where} claims direct intent or W7`);

// A `dalan mcp` stdio server: send the frames, collect the replies by id, stop it by its own PID.
async function stdioServer(home, args, clientInfo, capabilities = {}, extension = null) {
  const child = spawn(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'mcp', ...args], { cwd: repo, env: { PATH: process.env.PATH, HOME: home, DALAN_TOOLS: 'full' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const replies = new Map(); let buffer = '';
  child.stdout.on('data', chunk => { buffer += chunk; for (let i; (i = buffer.indexOf('\n')) >= 0;) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); if (line.trim()) { const m = JSON.parse(line); if (m.id !== undefined) replies.set(m.id, m); } } });
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const reply = async id => { await until(() => replies.has(id), childOutput(child), { timeoutMs: 5000, label: 'the awaited output' }).catch(() => {}); assert.ok(replies.has(id), `no reply to ${id}`); return replies.get(id).result; };
  try {
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities, clientInfo, ...(extension ? { _meta: extension } : {}) } });
    const initialize = await reply(1);
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/list', params: {} });
    return { initialize, tools: (await reply(2)).tools };
  } finally { child.kill('SIGTERM'); }
}
// A request in the 2026-07-28 form, which is where Tasks are negotiated: with or without the Tasks extension in the client's own frame.
async function modernTools(home, args, extensions) {
  const child = spawn(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'mcp', ...args], { cwd: repo, env: { PATH: process.env.PATH, HOME: home, DALAN_TOOLS: 'full' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  child.stdout.on('data', chunk => { buffer += chunk; });
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { ...(extensions ? { extensions } : {}) } } } }) + '\n');
    await until(() => buffer.includes('\n'), childOutput(child), { timeoutMs: 5000, label: 'the awaited output' }).catch(() => {});
    return JSON.parse(buffer.split('\n')[0]).result.tools.map(tool => tool.name);
  } finally { child.kill('SIGTERM'); }
}
const shape = ({ initialize, tools }) => ({ capabilities: initialize.capabilities, instructions: initialize.instructions, tools: tools.map(tool => tool.name).sort() });

test('what a bridge owner and a requester agent read never claims a direct act, and stock routes stay unqualified', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-routes-'));
  const bridge = new Bridge(root, { lark: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const lark = await bridge.pair('lark');

  // Everything the owner reads from the running bridge.
  const status = bridge.status();
  const statusText = bridge.cli(['status']).stdout;
  const summary = formatStatusSummary(status, { home: bridge.home });
  const workerFacing = await bridge.rpc(lark.access, 'tools/list');
  const workerInit = await bridge.rpc(lark.access, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } });
  assert.ok(Array.isArray(workerFacing.result?.tools) && workerFacing.result.tools.length > 0, JSON.stringify(workerFacing).slice(0, 200));
  const helps = ['help --all', 'submit --help', 'setup --help', 'mcp --help', 'connect --help', 'try --help'].map(args => bridge.cli(args.split(' ')).stdout);
  for (const help of helps) assert.notEqual(help, '', 'every help page prints');
  const requesterHome = path.join(root, 'requester-home'); fs.mkdirSync(requesterHome);
  const plain = await stdioServer(requesterHome, [], { name: 'probe', version: '1' });
  const named = await stdioServer(requesterHome, ['--client', 'codex-cli'], { name: 'probe', version: '1' });

  // The A2A agent card, from the real module with an in-memory store: both card versions.
  const a2a = createA2aRequester({ db: new DatabaseSync(':memory:'), endpoint: 'https://fixture.invalid/a2a', worker: 'lark', credential: () => 'x', admin: async () => ({}), authorize: () => false });
  const cards = [a2a.card('1.0'), a2a.card('0.3')];

  const surfaces = { 'status json': status, 'status text': statusText, 'status summary': summary, 'worker tools/list': workerFacing, 'worker initialize': workerInit,
    ...Object.fromEntries(helps.map((help, i) => [`help ${i}`, help])), 'dalan mcp instructions': plain.initialize.instructions, 'dalan mcp tools': plain.tools,
    'dalan mcp --client instructions': named.initialize.instructions, 'dalan mcp --client tools': named.tools, 'a2a card': cards };
  for (const [where, value] of Object.entries(surfaces)) assertNoClaim(where, value);

  // Every stock harness route in the owner's status is unqualified: nothing is offered as a native direct route in v1.
  // The owner's only worker is `lark`, so the routes that exist only for the two hosted workers are not listed.
  const routes = callerRoutes(undefined, { workers: ['lark'] });
  assert.notEqual(routes, 'unavailable');
  assert.deepEqual(status.caller_routes.map(r => [r.route_id, r.qualified]), routes.map(r => [r.route_id, r.qualified]), 'status shows the shipped route records');
  for (const id of ['chatgpt-dots', 'muse-hosted', 't3-child-worker-a', 't3-child-worker-b']) assert.ok(!status.caller_routes.some(r => r.route_id === id), `${id} is not listed for an owner without that worker`);
  const STOCK = ['claude-code-terminal', 'codex-lane', 'mcp-stdio', 'cli'];
  for (const id of STOCK) {
    const route = status.caller_routes.find(r => r.route_id === id);
    assert.ok(route, `${id} is listed`);
    assert.equal(route.qualified, false, `${id} is not qualified in v1`);
    assert.ok(route.reason, `${id} says why`);
  }
  for (const line of callerRouteLines(status.caller_routes).filter(l => !/Caller routes/.test(l))) assert.match(line, /: unqualified/, line);
  assert.match(summary, /unqualified/);

  // Naming a harness on the wire selects nothing: the same server, whatever client name or --client flag, has the same tools unless
  // the client's own frame declares an extension. A client that does not declare Tasks is never offered them.
  const claimed = await stdioServer(requesterHome, [], { name: 'codex-cli', version: '9' }, { elicitation: {}, tasks: {} });
  assert.deepEqual(shape(claimed).tools, shape(plain).tools, 'a client name or its own capability claim does not add tools');
  assert.deepEqual(shape(named).tools, shape(plain).tools, '--client codex-cli without a Tasks declaration adds no Tasks tool');
  assert.ok(!shape(plain).tools.includes('dalan_delegate'), 'no Tasks tool for a client that did not declare Tasks');
  // Tasks are advertised only to a client whose own request declares the extension: not by default, not by --client, not by name.
  for (const server of [plain, named, claimed]) {
    assert.deepEqual(server.initialize.capabilities, { tools: {} }, 'no Tasks capability without the extension in the client frame');
    assert.doesNotMatch(server.initialize.instructions, /Use dalan_delegate to follow a job as an MCP task/);
  }
  const gemini = await stdioServer(requesterHome, ['--client', 'gemini-cli'], { name: 'probe', version: '1' });
  assert.deepEqual(gemini.initialize.capabilities, { tools: {} });
  assert.ok(!(await modernTools(requesterHome, [], null)).includes('dalan_delegate'), 'a modern client without the Tasks extension is not offered Tasks');
  assert.ok(!(await modernTools(requesterHome, ['--client', 'codex-cli'], null)).includes('dalan_delegate'), '--client codex-cli alone is not the extension');
  assert.ok(!(await modernTools(requesterHome, ['--client', 'gemini-cli'], { 'io.modelcontextprotocol/tasks': {} })).includes('dalan_delegate'), 'a profile that turns Tasks off keeps them off');
});

test('a requester client profile carries only its own claims: nothing inherited, nothing true without its own source', () => {
  const capabilityFlags = ['push', 'elicitation'];
  assert.ok(REQUESTER_CLIENTS.length >= 8);
  for (const client of REQUESTER_CLIENTS) {
    assert.ok(client.source?.url && client.source?.checkedAt, `${client.id} names its own source and check date`);
    for (const flag of capabilityFlags) assert.equal(client[flag], false, `${client.id}.${flag}: no local client has this capability today`);
    assert.ok(['off', 'negotiated'].includes(client.tasks), `${client.id}.tasks is off or negotiated, never always`);
    assert.equal(client.runtimeTested, false, `${client.id} has no live observation record, so it is shown as unobserved`);
  }
  // Rows are separate objects: no profile reaches another through a shared object, so one harness's flags cannot be another's.
  const seen = new Set();
  for (const client of REQUESTER_CLIENTS) for (const part of [client, client.config, client.source]) { assert.ok(!seen.has(part), `${client.id} shares an object with another row`); seen.add(part); }
  assert.equal(new Set(REQUESTER_CLIENTS.map(c => c.id)).size, REQUESTER_CLIENTS.length, 'one row per client');
  // The conveniences carry the same rule: no client is runtime tested yet, so none is qualified by inheritance.
  const conveniences = JSON.parse(fs.readFileSync(path.join(repo, 'src/client-conveniences.json'), 'utf8'));
  for (const client of conveniences.clients) assert.equal(client.evidence?.runtimeTested, false, `${client.id} convenience claims a live test`);
});
