#!/usr/bin/env node
// An agent without a job writes to its owner; the owner finds, reads and answers it in the CLI; the agent gets the answer.
// A real bridge process, the real sign-in of a worker, and the real command. No chat thread is set, so the inbox is the only way.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { Bridge } from './w6a-bridge-fixture.mjs';

let root, bridge, lark, duet, first;
const words = 'I can take the second part too.\nShall I?';
const call = async (access, name, args) => { const out = await bridge.tool(access, name, args); assert.equal(out.error, false, out.text); return JSON.parse(out.text); };
const cli = (...args) => { const out = bridge.cli(args); assert.equal(out.code, 0, out.stderr + out.stdout); return out; };

before(async () => {
  root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'agent-message-'));
  bridge = new Bridge(root, { lark: {}, duet: {} });
  await bridge.start();
  lark = (await bridge.pair('lark')).access; duet = (await bridge.pair('duet')).access;
});
after(async () => { await bridge?.stop(); if (root) fs.rmSync(root, { recursive: true, force: true }); });

test('an agent with no job and no special right writes, and learns that the message is saved', async () => {
  assert.deepEqual((await call(lark, 'list_pending', {})).assignments, []);
  first = await call(lark, 'notify_owner', { text: words });
  assert.match(first.message_id, /^amsg_/); assert.equal(first.state, 'waiting');
  assert.match(first.note, /^It is saved on the owner's own list\. Dalan does not know an agent that the owner uses\./);
});

// What each kind of user hears without a chat thread, and with nobody asking for the inbox.
const repo = path.dirname(import.meta.dirname);
const clean = () => { const env = { ...bridge.env }; for (const key of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_PLUGIN_ROOT', 'CODEX_THREAD_ID', 'T3CODE_THREAD_ID', 'DALAN_WORKER_RUN', 'DALAN_TOOLS']) delete env[key]; return env; };
const as = (env, ...args) => JSON.parse(spawnSync(process.execPath, ['bin/dot-worker.mjs', ...args, '--json'], { cwd: repo, env: { ...clean(), ...env }, encoding: 'utf8' }).stdout).notice;
const CLAUDE = { CLAUDE_CODE_SESSION_ID: '00000000-0000-4000-8000-000000000001' };
const heard = text => new RegExp(`1 message from the user's own remote agents: ${first.message_id} from lark`).test(text ?? '');
/** The tool server that every client starts: its welcome text, and its first reply. */
async function client(args = [], env = {}, name = 'dalan_status', input = {}) {
  const mcp = spawn(process.execPath, ['bin/dalan.mjs', 'mcp', ...args], { cwd: repo, env: { ...clean(), ...env }, stdio: ['pipe', 'pipe', 'ignore'] }), open = new Map(); let n = 0;
  readline.createInterface({ input: mcp.stdout }).on('line', line => { const frame = JSON.parse(line); open.get(frame.id)?.(frame.result); });
  const ask = (method, params) => new Promise((done, no) => { const id = ++n; setTimeout(() => no(new Error(`no answer to ${method}`)), 30_000).unref(); open.set(id, done); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  try {
    const hello = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '0' } });
    return { hello: hello.instructions, reply: await ask('tools/call', { name, arguments: input }) };
  } finally { mcp.stdin.end(); await once(mcp, 'exit'); }
}
test('an agent of the user hears of it by itself, whatever its client, and never hears the words as its own instruction', async () => {
  const start = as(CLAUDE, 'inbox', '--notice'), turn = as(CLAUDE, 'inbox', '--turn');
  for (const text of [start, turn]) { assert.ok(heard(text), text); assert.doesNotMatch(text, /second part/); }
  for (const [name, args, env] of [['a client without a profile', []], ['Codex', ['--client', 'codex-cli']], ['the plugin of Codex', ['--client', 'codex-cli'], { DALAN_CODEX_TOOL_TIMEOUT_SEC: '600', DALAN_TOOLS: 'full' }], ['the short list', [], { DALAN_TOOLS: 'short' }]]) {
    const { hello } = await client(args, env); assert.ok(heard(hello.slice(0, 250)), `${name}: ${hello.slice(0, 300)}`);
  }
  assert.ok(!heard((await client([], { CLAUDE_PLUGIN_ROOT: root })).hello), 'the plugin has hooks that say it');
  assert.ok(!heard((await client([], { DALAN_WORKER_RUN: '1' })).hello), 'a worker in its job is not the agent of the user');
});

test('the inbox lists it until it is opened; a look with --peek does not open it', async () => {
  assert.match(cli('inbox').stdout, new RegExp(`${first.message_id}.*lark`));
  const listed = cli('inbox', '--json').json().agent_messages;
  assert.equal(listed.total, 1); assert.equal(listed.items[0].worker, 'lark');
  assert.equal(cli('get', first.message_id, '--peek', '--json').json().text, words);
  assert.equal(cli('inbox', '--json').json().agent_messages.total, 1);
  assert.equal(cli('get', first.message_id, '--json').json().text, words);
  assert.equal(cli('inbox', '--json').json().agent_messages, undefined);
  assert.equal(as(CLAUDE, 'inbox', '--turn'), null, 'read once is enough');
  const now = await call(lark, 'get', { request_id: first.message_id });
  assert.equal(now.message.state, 'handed_over'); assert.equal(now.message.you_wrote, words); assert.match(now.message.note, /cannot see whether it was read/);
  assert.match(cli('messages').stdout, new RegExp(`Handed over, no answer yet[^]*${first.message_id}`));
  assert.ok(!heard((await client()).hello));
});

test('the answer reaches the agent that wrote, with the ID of its message, and nobody else', async () => {
  cli('tell', '--reply', first.message_id, 'Yes, take it.', '--json');
  const got = (await call(lark, 'list_pending', {})).assignments.find(item => item.in_reply_to === first.message_id);
  assert.ok(got, 'the answer is in list_pending');
  assert.equal((await call(lark, 'get', { request_id: got.message_id })).message.text, 'Yes, take it.');
  assert.doesNotMatch(JSON.stringify(await call(duet, 'list_pending', {})), new RegExp(first.message_id));
  assert.equal(cli('get', first.message_id, '--json').json().replies[0].text, 'Yes, take it.');
  assert.equal((await call(lark, 'get', { request_id: first.message_id })).message.answers[0].text, 'Yes, take it.', 'also in another chat of the same account');
  assert.doesNotMatch(cli('messages').stdout, new RegExp(first.message_id));
});

test('an answer to a message that does not exist, or with a second addressee, is refused', () => {
  assert.notEqual(bridge.cli(['tell', '--reply', 'amsg_00000000-0000-4000-8000-000000000000', 'Hello']).code, 0);
  assert.notEqual(bridge.cli(['tell', '--reply', first.message_id, '--worker', 'duet', 'Hello']).code, 0);
});

test('the person chooses who hears of messages, and only the person allows that an agent is started', () => {
  assert.match(cli('messages').stdout, /Nothing waits\.[^]*Dalan starts none of your agents/);
  assert.match(cli('messages', 'to', 'nobody').stdout, /You read them here/); assert.match(cli('messages', 'to', 'last').stdout, /Dalan knows no agent of yours yet/);
  const refused = bridge.cli(['wake', 'on']); assert.notEqual(refused.code, 0); assert.match(refused.stderr, /Ask them[^]*--user-said-yes/);
  assert.equal(cli('messages', '--json').json().wake, false);
  assert.match(cli('wake', 'on', '--user-said-yes').stdout, /Dalan may start your agent/); assert.equal(cli('messages', '--json').json().wake, true);
  assert.match(cli('wake', 'off').stdout, /Dalan starts none/);
});

test('an agent without a shell lists, opens and answers a message with the tools of the short list', async () => {
  const sent = await call(lark, 'notify_owner', { text: 'Which branch?' });
  const run = async (name, args) => { const mcp = await client([], {}, name, args); return mcp.reply; };
  assert.ok(JSON.stringify(await run('dalan_inbox', {})).includes(sent.message_id));
  assert.match(JSON.stringify(await run('dalan_result', { request_id: sent.message_id })), /Which branch\?/);
  assert.equal((await call(lark, 'get', { request_id: sent.message_id })).message.state, 'handed_over'); // confirmed after its reply was out, before it ended
  const reply = await run('dalan_more', { tool: 'dalan_tell', arguments: { text: 'main', reply_to: sent.message_id } }); assert.notEqual(reply.isError, true, JSON.stringify(reply));
  assert.equal((await call(lark, 'get', { request_id: sent.message_id })).message.answers[0].text, 'main');
});
