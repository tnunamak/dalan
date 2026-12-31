#!/usr/bin/env node
// What a remote agent sends reaches the agent of the owner that gave it the work: a result, a question, a note about the job, and a
// message without a job. A real bridge, the real `dalan mcp` and hook, and a stand-in for each client's own program.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Bridge, repo } from './w6a-bridge-fixture.mjs';

process.env.DALAN_TEST_AGENT_CALL_RULES = JSON.stringify({ graceMs: 0, spacingMs: 0, awayMs: 1500 });
process.env.DALAN_TEST_THREAD_MESSAGE_LOOK_MS = '300';
const SESSION = { codex: '00000000-0000-7000-8000-000000000001', claude: '00000000-0000-4000-8000-000000000002', opencode: 'ses_0123456789abcdef' };
const VARIABLE = { codex: 'CODEX_THREAD_ID', claude: 'CLAUDE_CODE_SESSION_ID', opencode: 'OPENCODE_SESSION_ID' };
const NAMES = ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_PLUGIN_ROOT', 'CLAUDECODE', 'CODEX_THREAD_ID', 'OPENCODE_SESSION_ID', 'T3CODE_THREAD_ID', 'DALAN_WORKER_RUN', 'DALAN_TOOLS', 'DALAN_CONSUMER', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'];
const waitFor = async (look, what, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await delay(50)) { const value = await look(); if (value) return value; } assert.fail(`timed out: ${what}`); };
let root, bridge, lark, bin, folder, n = 0; const open = new Set();

before(async () => {
  root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'reach-')); bin = path.join(root, 'bin'); folder = path.join(root, 'shop');
  fs.mkdirSync(bin); fs.mkdirSync(folder); fs.symlinkSync(process.execPath, path.join(bin, 'node')); fs.symlinkSync(path.join(repo, 'bin/dalan.mjs'), path.join(bin, 'dalan'));
  // As a host it starts `dalan mcp` below itself, as the client does. As a command it writes down how it was called.
  for (const client of ['codex', 'claude', 'opencode']) fs.writeFileSync(path.join(bin, client), `#!${process.execPath}
    const args = process.argv.slice(2);
    if (args[0] === 'host') require('node:child_process').spawn('dalan', args.slice(1), { stdio: 'inherit' }).on('exit', code => process.exit(code ?? 0));
    else if (args.includes('--help')) console.log('queue --thread --message --bg --resume run --session');
    else if (args.includes('--version')) console.log('2.5.0');
    else require('node:fs').appendFileSync(${JSON.stringify(path.join(root, 'calls'))}, JSON.stringify({ client: '${client}', args }) + '\\n');
  `, { mode: 0o700 });
  bridge = new Bridge(root, { lark: {} }); await bridge.start(); lark = (await bridge.pair('lark')).access;
});
after(async () => { for (const host of open) { host.stdin.end(); host.kill('SIGTERM'); } await bridge?.stop(); if (root) fs.rmSync(root, { recursive: true, force: true }); });

const calls = () => (fs.existsSync(path.join(root, 'calls')) ? fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
const envFor = extra => { const env = { ...bridge.env, PATH: `${bin}:/usr/bin:/bin`, DALAN_NO_FOLLOW: '1', DALAN_HOME: bridge.home }; for (const name of NAMES) delete env[name]; return { ...env, ...extra }; };
const as = client => (client ? { [VARIABLE[client]]: SESSION[client] } : {});
async function dalan(client, ...args) {
  const run = spawn(process.execPath, [path.join(repo, 'bin/dot-worker.mjs'), ...args], { cwd: folder, env: envFor(as(client)), stdio: ['pipe', 'pipe', 'pipe'] }); let out = '', err = '';
  run.stdout.on('data', data => { out += data; }); run.stderr.on('data', data => { err += data; }); run.stdin.end();
  const [code] = await once(run, 'close'); assert.equal(code, 0, `dalan ${args.join(' ')}: ${err}${out}`); return out;
}
const tool = async (name, args) => { const out = await bridge.tool(lark, name, args); assert.equal(out.error, false, out.text); return JSON.parse(out.text); };
/** The client with its `dalan mcp`; Codex names its thread only in a call. */
async function session(client) {
  const args = ['mcp', ...(client === 'claude' ? [] : ['--client', client === 'codex' ? 'codex-cli' : 'opencode'])];
  const host = spawn(process.execPath, [path.join(bin, client), 'host', ...args], { cwd: folder, env: envFor({ ...(client === 'codex' ? {} : as(client)), ...(client === 'claude' ? { CLAUDE_PLUGIN_ROOT: root } : {}) }), stdio: ['pipe', 'ignore', 'ignore'] });
  open.add(host);
  if (client === 'codex') host.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dalan_status', arguments: {}, _meta: { sessionId: SESSION.codex, threadId: SESSION.codex } } }) + '\n');
  await waitFor(async () => JSON.parse(await dalan(null, 'messages', '--json')).places.some(place => place.open && place.key.startsWith(`["${client}"`)), `${client} opens its door`);
  return { async end() { open.delete(host); host.stdin.end(); await once(host, 'close'); } };
}
async function claimed(client) {
  const sent = JSON.parse(await dalan(client, 'submit', '--brief', `Read this and say yes, ${++n}.`, '--worker', 'lark', '--action', 'Use the answer.', '--json')), id = sent.request_id;
  assert.match(sent.your_session, /^(Dalan calls this session when the job stops|This session hears of the result .* Dalan starts no turn for it)/, 'the sender learns how it will hear of the result');
  const { claim_id: claim, epoch } = await tool('claim', { request_id: id, claimant: 'lark' }); return { id, claim, epoch };
}
const finish = job => tool('finish', { request_id: job.id, claim_id: job.claim, outcome: 'completed', summary: 'WORDS OF THE AGENT', result: 'WORDS OF THE AGENT' });
/** The Claude hook that waits: it ends with 2 and the line. */
function hook() {
  const run = spawn('/bin/sh', [path.join(repo, 'integrations/harnesses/claude/listen.sh')], { cwd: folder, env: envFor({}), stdio: ['pipe', 'ignore', 'pipe'] }); let line = ''; run.stderr.on('data', data => { line += data; });
  run.stdin.end(JSON.stringify({ session_id: SESSION.claude })); return once(run, 'close').then(([code]) => ({ code, line }));
}

test('before the yes of the person nothing is started; a finished job is said at the next turn', async () => {
  const codex = await session('codex'), job = await claimed('codex'); await finish(job);
  const late = await tool('notify_owner', { text: 'WORDS: one more thing', about: job.id }); assert.equal(late.state, 'waiting'); await dalan('codex', 'get', late.message_id, '--json');
  assert.deepEqual(calls(), []); assert.match(JSON.parse(await dalan('codex', 'inbox', '--turn', '--json')).notice, new RegExp(job.id));
  await dalan('codex', 'get', job.id, '--json'); await codex.end();
  await dalan(null, 'wake', 'on', '--user-said-yes');
});

for (const client of ['codex', 'opencode']) test(`${client}: a result, a question and a note about a job each start the open session that sent the job, once`, async () => {
  const host = await session(client), told = id => calls().filter(call => call.client === client && call.args.join(' ').includes(id));
  const job = await claimed(client);
  const note = await tool('notify_owner', { text: 'WORDS: half is done', about: job.id }); assert.equal(note.state, 'called', JSON.stringify(note));
  await waitFor(() => told(note.message_id).length, 'the note');
  assert.ok(told(note.message_id)[0].args.includes(SESSION[client]));
  assert.match(await dalan(client, 'get', note.message_id, '--json'), /half is done/); assert.equal((await tool('get', { request_id: note.message_id })).message.state, 'handed_over');
  const ask = (await tool('list_tools', {})).tools.find(entry => entry.name === 'ask_question');
  await tool('call_tool_write', { tool: 'ask_question', idempotency_key: `ask-${job.id}`, schema_hash: ask.schema_hash, arguments: { request_id: job.id, claim_id: job.claim, question_id: 'colour', text: 'WORDS: red or blue?' } });
  await tool('release', { request_id: job.id, claim_id: job.claim, epoch: job.epoch });
  await waitFor(() => told(`dalan questions ${job.id}`).length, 'the question');
  await dalan(client, 'cancel', job.id, '--json');
  const other = await claimed(client); await finish(other); await waitFor(() => told(`dalan get ${other.id}`).length, 'the result');
  assert.ok(calls().every(call => !/WORDS/.test(call.args.join(' '))), 'a bell has no word of a remote agent');
  await dalan(client, 'get', other.id, '--json'); await host.end();
});

test('Claude Code: the waiting hook starts the open session; a closed one is carried on by its own command', async () => {
  const host = await session('claude'); let waiting = hook(); await waitFor(async () => JSON.parse(await dalan(null, 'messages', '--json')).places.some(place => place.can_ring && place.key.startsWith('["claude"')), 'the hook waits');
  const job = await claimed('claude'); await finish(job); const rung = await waiting;
  assert.equal(rung.code, 2); assert.match(rung.line, new RegExp(`dalan get ${job.id}|dalan_result ${job.id}`)); assert.doesNotMatch(rung.line, /WORDS/);
  await dalan('claude', 'get', job.id, '--json');
  const late = await claimed('claude'); await host.end();
  await waitFor(async () => !JSON.parse(await dalan(null, 'messages', '--json')).places.some(place => place.open), 'the door is gone'); await finish(late);
  const call = await waitFor(() => calls().find(one => one.client === 'claude' && one.args.join(' ').includes(late.id)), 'the closed session goes on');
  assert.deepEqual(call.args.slice(0, 3), ['--bg', '--resume', SESSION.claude]); await dalan('claude', 'get', late.id, '--json');
});

test('a message without a job goes to nobody when several agents are known, and to the one that the person chose', async () => {
  const lost = await tool('notify_owner', { text: 'WORDS: the release can wait' }); assert.equal(lost.state, 'waiting'); assert.match(lost.note, /Dalan does not know which one is meant|does not know an agent/);
  assert.match(await dalan(null, 'status'), /1 message from a remote agent that none of your agents has read/);
  const host = await session('codex');
  const here = spawn(process.execPath, [path.join(bin, 'codex'), 'host', 'messages', 'to', 'here'], { cwd: path.join(folder, '..'), env: envFor(as('codex')), stdio: 'ignore' }); assert.deepEqual(await once(here, 'close'), [0, null]);
  assert.match(await dalan(null, 'messages'), /go to Codex in .*shop\./, 'the place of the session, also from another folder');
  const mine = await tool('notify_owner', { text: 'WORDS: for the chosen one' }); assert.equal(mine.state, 'called', JSON.stringify(mine)); await waitFor(() => calls().at(-1).args.join(' ').includes(mine.message_id), 'the chosen agent');
  const before = calls().length; await dalan(null, 'messages', 'to', 'nobody'); assert.match((await tool('notify_owner', { text: 'WORDS: to nobody' })).note, /The owner reads messages there/);
  assert.equal(calls().length, before); await host.end();
  const ids = calls().flatMap(call => call.args.join(' ').match(/dalan (?:get|questions) \S+?(?=\))/g)); assert.equal(new Set(ids).size, ids.length, 'nothing was called twice');
});

test('a text that did not get out is not handed over: a closed pipe, a full disk, an MCP client that is gone', async () => {
  await dalan(null, 'messages', 'to', 'nobody'); const say = async () => (await tool('notify_owner', { text: `WORDS ${++n}` })).message_id, state = async id => (await tool('get', { request_id: id })).message.state;
  const command = [process.execPath, path.join(repo, 'bin/dot-worker.mjs'), 'get'], shell = (id, how) => spawnSync('/bin/bash', ['-c', `"$@" ${how}`, 'probe', ...command, id, '--json'], { cwd: folder, env: envFor({}), encoding: 'utf8' });
  const [pipe, full, gone, read] = await Promise.all([say(), say(), say(), say()]);
  shell(pipe, '| head -c0'); assert.equal(await state(pipe), 'waiting', 'a closed pipe');
  assert.notEqual(shell(full, '> /dev/full').status, 0); assert.equal(await state(full), 'waiting', 'a full disk');
  const ask = async (id, closed) => { const host = spawn(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'mcp'], { cwd: folder, env: envFor({}), stdio: ['pipe', 'pipe', 'ignore'] }); let out = ''; if (closed) host.stdout.destroy(); else host.stdout.on('data', data => { out += data; });
    host.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dalan_result', arguments: { request_id: id } } }) + '\n'); if (!closed) await waitFor(() => out.includes('WORDS'), 'the reply'); host.stdin.end(); await once(host, 'close'); };
  await Promise.all([ask(gone, true), ask(read, false)]); assert.equal(await state(gone), 'waiting', 'an MCP client that is gone'); assert.equal(await state(read), 'handed_over');
});

test('a job that was sent with "no delivery" calls nobody, and is on the list', async () => {
  const host = await session('codex'), sent = JSON.parse(await dalan('codex', 'submit', '--brief', `Quiet ${++n}.`, '--worker', 'lark', '--action', 'Read it later.', '--deliver', 'none', '--json')), before = calls().length;
  assert.match(sent.your_session, /Dalan starts no turn for it/); const { claim_id: claim } = await tool('claim', { request_id: sent.request_id, claimant: 'lark' }); await finish({ id: sent.request_id, claim });
  const loud = await claimed('codex'); await finish(loud); await waitFor(() => calls().some(call => call.args.join(' ').includes(loud.id)), 'the ordinary job calls');
  assert.ok(!calls().slice(before).some(call => call.args.join(' ').includes(sent.request_id))); assert.match(await dalan('codex', 'inbox', '--all'), new RegExp(sent.request_id)); await host.end();
});
