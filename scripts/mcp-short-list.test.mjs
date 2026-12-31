// The short tool list, the default of `dalan mcp`. It changes what `dalan mcp` shows and never what a direct call does, and
// dalan_more cannot send, cancel, publish or remove a job, or record a verdict.
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { handleFrame, advertisedToolNames } from '../src/mcp-stdio.mjs';
import { MORE_RUNS, SHORT_LIST, shortListHandler, shortListOn } from '../src/mcp-short-list.mjs';
import { REQUESTER_CLIENTS, requesterClientProfile, serverEntry } from '../src/requester-client-profile.mjs';
import { mergeClientConfig } from '../src/requester-client-setup.mjs';

const bin = path.resolve(import.meta.dirname, '../bin/dalan.mjs');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-short-list-'));
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
const env = { PATH: process.env.PATH, HOME: home, DALAN_HOME: '', DALAN_NO_FOLLOW: '1' };
const request = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });

// The real process, one run per list of frames.
function serve(frames, { tools, client } = {}) {
  const run = spawnSync(process.execPath, [bin, 'mcp', ...(client ? ['--client', client] : [])], {
    env: { ...env, ...(tools === undefined ? {} : { DALAN_TOOLS: tools }) }, encoding: 'utf8', timeout: 60_000,
    input: frames.map(frame => JSON.stringify(frame) + '\n').join(''),
  });
  assert.equal(run.status, 0, run.stderr);
  const replies = run.stdout.trim().split('\n').map(JSON.parse);
  return { bytes: run.stdout, replies: new Map(replies.map(reply => [reply.id, reply])) };
}
const START = [request(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} }), request(2, 'tools/list')];

const TASKS = { extensions: { 'io.modelcontextprotocol/tasks': {} } };
const modern = capabilities => ({ 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': capabilities });
const short = shortListHandler(handleFrame);
const call = (name, args, { handler = short, meta, ...options } = {}) =>
  handler(request(7, 'tools/call', { name, ...(args === undefined ? {} : { arguments: args }), ...(meta ? { _meta: meta } : {}) }), options);
const more = (tool, args, options) => call('dalan_more', { ...(tool === undefined ? {} : { tool }), ...(args === undefined ? {} : { arguments: args }) }, options);
const textOf = reply => reply.result.content[0].text;

test('without the variable, or with an unknown value, the short list is shown; full shows every tool', () => {
  const plain = serve(START);
  for (const tools of ['', 'FULL', 'short']) assert.equal(serve(START, { tools }).bytes, plain.bytes, JSON.stringify(tools));
  assert.deepEqual(plain.replies.get(2).result.tools.map(tool => tool.name), [...SHORT_LIST]);
  // Someone whose agent names a tool that is now hidden is told where to look.
  assert.match(plain.replies.get(1).result.instructions, /a Dalan tool that you do not see, tell your user: .*sets DALAN_TOOLS to full/);
  // A Claude Code plugin installed before its entry asked for the full list keeps it; an explicit choice wins.
  assert.equal(shortListOn({ CLAUDE_PLUGIN_ROOT: '/plugin' }), false);
  assert.equal(shortListOn({ CLAUDE_PLUGIN_ROOT: '/plugin', DALAN_TOOLS: 'short' }), true);
  const full = serve(START, { tools: 'full' });
  const names = full.replies.get(2).result.tools.map(tool => tool.name);
  assert.equal(names.length, 27);
  assert.ok(!names.includes('dalan_more'));
  assert.match(full.replies.get(1).result.instructions, /dalan_work_offer/);
});

test('the short list is eleven tools under 10,000 bytes, with one way to send, for every client', () => {
  for (const client of [undefined, ...REQUESTER_CLIENTS.map(row => row.id)]) {
    const { replies } = serve(START, { tools: 'short', client });
    const tools = replies.get(2).result.tools;
    assert.deepEqual(tools.map(tool => tool.name), [...SHORT_LIST], client);
    assert.equal(tools.length, 11);
    const size = Buffer.byteLength(JSON.stringify(tools));
    assert.ok(size < 10_000, `${client}: ${size} bytes`);
    const { instructions } = replies.get(1).result;
    assert.match(instructions, /dalan_submit, then dalan_wait, then dalan_result/);
    assert.doesNotMatch(instructions, /dalan_work_|dalan_delegate/);
    assert.ok(instructions.includes("A verdict is your user's: ask them first; do not run dalan decide, accept or reject for them."), client);
    const submit = tools[0].inputSchema;
    assert.deepEqual(submit.required, ['brief']);
    assert.deepEqual(Object.keys(submit.properties), ['brief', 'repo', 'base', 'execution_scope', 'publication', 'base_ref', 'execution', 'worker', 'follows', 'after', 'consumer', 'tools', 'request_id']);
    assert.equal(tools.at(-1).annotations.destructiveHint, true);
  }
});

test('every field of the flat form is an argument of the full dalan_submit, with the same allowed values', async () => {
  const full = (await handleFrame(request(1, 'tools/list'))).result.tools.find(tool => tool.name === 'dalan_submit').inputSchema.properties;
  const flat = (await short(request(1, 'tools/list'))).result.tools[0].inputSchema.properties;
  for (const [name, spec] of Object.entries(flat)) {
    assert.ok(full[name], name);
    assert.equal(spec.type, full[name].type, name);
    for (const value of spec.enum ?? []) assert.ok(full[name].enum.includes(value), `${name} ${value}`);
  }
});

test('the flat form keeps the full form\'s warnings about a reading job and about sending unpushed work', async () => {
  const tool = async handler => (await handler(request(1, 'tools/list'))).result.tools.find(row => row.name === 'dalan_submit');
  const [full, flat] = [await tool(handleFrame), await tool(short)];
  for (const said of [/reading job \(a report, no patch\)/, /set execution_scope to implementation/]) {
    assert.match(full.description, said);
    assert.match(flat.description, said);
  }
  for (const form of [full, flat]) assert.match(form.inputSchema.properties.base.description, /use it only when your user asked for that work to be sent/);
});

test('a modern Tasks client gets the same eleven names and no second way to send', async () => {
  const meta = modern(TASKS);
  const listed = await short(request(1, 'tools/list', { _meta: meta }));
  assert.deepEqual(listed.result.tools.map(tool => tool.name), [...SHORT_LIST]);
  assert.equal(listed.result.cacheScope, 'private');
  const found = await short(request(2, 'server/discover', { _meta: meta }));
  assert.doesNotMatch(found.result.instructions, /dalan_delegate/);
});

test('all 27 names answer a direct call under the short list', () => {
  const names = advertisedToolNames({ withDelegate: false });
  assert.equal(names.length, 27);
  const { replies } = serve(names.map((name, i) => request(i + 1, 'tools/call', { name, arguments: {} })), { tools: 'short' });
  names.forEach((name, i) => {
    const reply = replies.get(i + 1);
    assert.equal(reply.error, undefined, `${name}: ${reply.error?.message}`);
    assert.ok(reply.result.content.length, name);
  });
});

// Every child process and every continuing-work action of `run`, so a refusal can be shown to have done nothing.
async function recording(run, reply = () => ({})) {
  const spawned = [], worked = [];
  const original = childProcess.spawn;
  childProcess.spawn = (_file, argv) => {
    const child = new EventEmitter();
    child.stdin = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
    child.stdin.end = input => queueMicrotask(() => {
      const command = argv.slice(1);
      spawned.push({ command, input });
      child.stdout.emit('data', JSON.stringify(reply(command, input)));
      child.emit('close', 0, null);
    });
    return child;
  };
  syncBuiltinESMExports();
  const requesterWork = async (name, args) => { worked.push({ name, args }); return { content: [{ type: 'text', text: 'ran' }] }; };
  try { await run({ requesterWork }); }
  finally { childProcess.spawn = original; syncBuiltinESMExports(); }
  return { spawned, worked };
}

const ID = 'req_fixture_short_list', HANDLE = 'sg_' + 'a'.repeat(22);
const work = { execution_scope: 'read-only', request_id: ID, schema_version: 1, inputs: [], expected_output: 'Text.', brief: 'Read.' };
// Real arguments for each tool that dalan_more must not run.
const SHUT = {
  dalan_accept: { request_id: ID, verdict: 'accept' },
  dalan_untell: { message_id: ID },
  dalan_correct: { revises: ID, brief: 'Again.' },
  dalan_delegate: { brief: 'Read.' },
  dalan_work_offer: { assignment: work },
  dalan_work_follow: { assignment: work, subagent_id: HANDLE, prior_request_id: ID },
  dalan_work_correct: { assignment: work, subagent_id: HANDLE, prior_request_id: ID },
  dalan_work_withdraw: { subagent_id: HANDLE, request_id: ID, command_key: 'k' },
  dalan_work_use: { subagent_id: HANDLE, request_id: ID, use: 'accepted' },
  dalan_work_answer: { subagent_id: HANDLE, request_id: ID, question_id: 'q1', text: 'a' },
};
const VERDICTS = ['dalan_accept', 'dalan_work_use'];

test('every name is in the short list, run by dalan_more, or refused by it', () => {
  const sorted = names => [...names].sort();
  assert.deepEqual(sorted(advertisedToolNames()), sorted([...SHORT_LIST.filter(name => name !== 'dalan_more'), ...MORE_RUNS, ...Object.keys(SHUT)]));
});

test('dalan_more sends, cancels, removes and records nothing, before it looks at the arguments', async () => {
  const meta = modern(TASKS);
  const ran = await recording(async options => {
    for (const [name, args] of Object.entries(SHUT)) {
      for (const given of [args, undefined, {}, { bogus: 1 }, { require_native_tasks: true }]) {
        for (const request of [meta, modern({})]) {
          const reply = await more(name, given, { ...options, meta: request });
          assert.equal(reply.result.isError, true, `${name} ${textOf(reply)}`);
          assert.equal(reply.result.structuredContent.code, 'not_run_by_dalan_more', `${name} ${textOf(reply)}`);
          assert.equal(reply.result.resultType, 'complete');
        }
      }
    }
    for (const name of SHORT_LIST.filter(name => name !== 'dalan_more')) {
      const reply = await more(name, {}, options);
      assert.equal(reply.result.isError, true, name);
      assert.ok(textOf(reply).includes(`call ${name} by its own name`), `${name} ${textOf(reply)}`);
    }
    const tell = await more('dalan_tell', { text: 'Start something else.', worker: 'alpha' }, options);
    assert.equal(tell.result.structuredContent.code, 'not_run_by_dalan_more');
    assert.match(textOf(tell), /outside any job.*request_id/);
  });
  assert.deepEqual(ran, { spawned: [], worked: [] });
});

test('a verdict is left to the user by name; other refusals name the short-list tool or the command', async () => {
  const next = async name => (await more(name, SHUT[name])).result.structuredContent.next;
  for (const name of VERDICTS) assert.match(await next(name), /^Ask your user to run: dalan .*; do not run it for them\.$/, name);
  for (const name of Object.keys(SHUT).filter(name => !VERDICTS.includes(name))) assert.doesNotMatch(await next(name), /your user/, name);
  assert.match(await next('dalan_work_answer'), /^Call dalan_answer/);
  assert.match(await next('dalan_work_offer'), /^Call dalan_submit/);
  assert.match(await next('dalan_work_withdraw'), /dalan cancel-if-queued REQUEST_ID.*dalan_cancel also stops a job that is already running/);
  const listed = textOf(await more());
  assert.match(listed, /^dalan_accept: .*Ask your user to run: dalan accept REQUEST_ID .*; do not run it for them\.$/m);
  assert.doesNotMatch(listed, /You run it/);
});

test('dalan_more lists the names, says how to use one, and runs it as a direct call would', async () => {
  const listed = textOf(await more());
  for (const name of MORE_RUNS) assert.match(listed, new RegExp(`^${name}: `, 'm'));
  for (const name of ['dalan_work_use', 'dalan_work_offer', 'dalan_submit', 'dalan_cancel']) assert.doesNotMatch(listed, new RegExp(`^${name}:`, 'm'));
  for (const [tool, args] of [['', {}], ['', undefined], [undefined, {}]]) assert.equal(textOf(await more(tool, args)), listed, JSON.stringify([tool, args]));

  const how = (await more('dalan_tell')).result.structuredContent;
  assert.deepEqual(how.inputSchema.required, ['text']); assert.match(how.description, /Give request_id or reply_to/);

  const ran = await recording(async options => {
    await more('dalan_tell', { text: 'Keep Node 20.', request_id: ID }, options);
    await call('dalan_tell', { text: 'Keep Node 20.', request_id: ID }, { handler: handleFrame, ...options });
    await more('dalan_work_recover', { request_id: ID, contract_version: 1 }, options);
  });
  assert.deepEqual(ran.spawned[0].command, ran.spawned[1].command);
  assert.equal(ran.spawned[0].command[0], 'tell');
  assert.deepEqual(ran.worked, [{ name: 'dalan_work_recover', args: { request_id: ID } }]);

  for (const [tool, args] of [['no_such_tool', {}], ['dalan_more', {}], [undefined, { text: 'x' }], ['dalan_tell', '{"text":"x"}']]) {
    assert.equal((await more(tool, args)).result.isError, true, String(tool));
  }
});

test('a wrong contract version and an artifact limit are refused as in a direct call', async () => {
  const same = async (name, args) => {
    const direct = await call(name, args, { handler: handleFrame });
    assert.deepEqual(await more(name, args), direct, name);
    return direct;
  };
  const version = await same('dalan_work_recover', { request_id: ID, contract_version: 99 });
  assert.equal(version.result.isError, true);
  assert.match(textOf(version), /contract/i);

  const big = { id: 'art_' + 'a'.repeat(12), sha256: 'a'.repeat(64), size: 600 * 1024 };
  const ran = await recording(async () => {
    const limit = await same('dalan_artifact', { request_id: ID, artifact_id: big.id });
    assert.equal(limit.result.structuredContent.code, 'work_artifact_inline_limit');
  }, () => ({ request_id: ID, artifacts: [big] }));
  assert.deepEqual(ran.spawned.map(run => run.command[0]), ['get', 'get']);
});

test('the flat form and the nested form send the same job, and two values for one field are refused', async () => {
  const fields = { request_id: ID, execution_scope: 'implementation', publication: 'patch_only' };
  const ran = await recording(async () => {
    await call('dalan_submit', { brief: 'Fix it.', worker: 'alpha', ...fields });
    await call('dalan_submit', { worker: 'alpha', assignment: { brief: 'Fix it.', ...fields } }, { handler: handleFrame });
    for (const [field, value] of Object.entries({ request_id: 'req_fixture_other_one', execution_scope: 'read-only', publication: 'draft' })) {
      const reply = await call('dalan_submit', { brief: 'Fix it.', ...fields, assignment: { [field]: value } });
      assert.match(textOf(reply), /given twice with different values/, field);
    }
  }, () => ({ request_id: ID, status: 'queued' }));
  const sent = ran.spawned.filter(run => run.command[0] === 'submit').map(run => JSON.parse(run.input));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
});

test('a new entry asks for the short list, and an entry made before is left as it is', () => {
  for (const row of REQUESTER_CLIENTS) {
    const profile = requesterClientProfile(row.id);
    for (const options of [{ env: {} }, { env: {}, home: '/b/home' }]) {
      const entry = serverEntry(profile, options);
      const variables = entry.env ?? entry.environment;
      assert.equal(variables.DALAN_TOOLS, 'short', row.id);
      // The command does not change, so an older Dalan starts with this entry and ignores the variable.
      assert.deepEqual((entry.args ?? entry.command).slice(-3), ['mcp', '--client', row.id], row.id);
      if (row.config.format !== 'json') continue;

      const old = structuredClone(entry);
      const key = old.env ? 'env' : 'environment';
      delete old[key].DALAN_TOOLS;
      if (!Object.keys(old[key]).length) delete old[key];
      const file = own => JSON.stringify(row.config.key.reduceRight((inner, part) => ({ [part]: inner }), { dalan: own }));
      for (const own of [old, { ...old, [key]: { ...old[key], DALAN_TOOLS: 'full' } }]) {
        assert.deepEqual(mergeClientConfig(file(own), profile, entry), { action: 'unchanged', text: file(own) }, row.id);
      }
      const replaced = mergeClientConfig(file(old), profile, entry, 'f', { replaceExisting: true });
      assert.equal(replaced.action, 'replaced', row.id);
      assert.ok(replaced.text.includes('"DALAN_TOOLS": "short"'), row.id);
      // Any other difference is still a conflict.
      assert.equal(mergeClientConfig(file({ ...old, [key]: { DALAN_HOME: '/another' } }), profile, entry).action, 'conflict', row.id);
    }
  }
});

test('consumer and tools given to the short dalan_submit reach the job as from the full one', async () => {
  const ran = await recording(async () => {
    for (const handler of [short, handleFrame]) await call('dalan_submit', { brief: 'Read.', worker: 'alpha', request_id: ID, consumer: 'owner-digest', tools: ['unit'] }, { handler });
  }, () => ({ request_id: ID, status: 'queued' }));
  const sent = ran.spawned.filter(run => run.command[0] === 'submit');
  assert.equal(sent.length, 2);
  assert.ok(sent[0].command.includes('owner-digest') && sent[0].command.includes('unit'), sent[0].command.join(' '));
  assert.deepEqual(sent[0], sent[1]);
});

test('an unknown value of the setting is named once on stderr, and the short list is shown', () => {
  for (const [value, warned] of [['Short', true], ['compact', true], ['full', false], ['short', false], ['', false]]) {
    const run = spawnSync(process.execPath, [bin, 'mcp'], { env: { ...env, DALAN_TOOLS: value }, encoding: 'utf8', timeout: 20_000, input: JSON.stringify(request(1, 'tools/list')) + '\n' });
    assert.equal(run.stderr.split('\n').filter(line => line.includes('DALAN_TOOLS')).length, warned ? 1 : 0, `${value}: ${run.stderr}`);
    assert.equal(JSON.parse(run.stdout).result.tools.length, value === 'full' ? 27 : 11, value);
  }
});

test('an entry in the client\'s old place moves as it is', () => {
  const rows = REQUESTER_CLIENTS.filter(row => row.config.staleKey);
  assert.ok(rows.length);
  for (const row of rows) {
    const profile = requesterClientProfile(row.id);
    const entry = serverEntry(profile, { env: {} });
    const nest = (keys, value) => keys.reduceRight((inner, part) => ({ [part]: inner }), value);
    const old = { type: 'local', command: ['dalan', 'mcp', '--client', row.id], enabled: true, timeout: 305000 };
    for (const own of [old, { ...old, environment: { DALAN_TOOLS: 'full' } }]) {
      const merged = mergeClientConfig(JSON.stringify(nest(row.config.staleKey, { dalan: own })), profile, entry, 'f');
      let holder = JSON.parse(merged.text);
      for (const part of row.config.key) holder = holder[part];
      assert.deepEqual(holder.dalan, own, row.id);
      const asked = JSON.parse(mergeClientConfig(JSON.stringify(nest(row.config.staleKey, { dalan: own })), profile, entry, 'f', { replaceExisting: true }).text);
      assert.deepEqual(row.config.key.reduce((holder, part) => holder[part], asked).dalan, entry, row.id);
    }
  }
});

test('setup asks for the full list where the packaged @dalan agent is installed', () => {
  const rows = REQUESTER_CLIENTS.filter(row => row.agentFile);
  assert.deepEqual(rows.map(row => row.id).sort(), ['opencode', 'vscode-copilot']);
  for (const row of rows) {
    const agentHome = fs.mkdtempSync(path.join(home, 'agent-'));
    const at = { ...env, HOME: agentHome };
    const setup = () => spawnSync(process.execPath, [bin, 'setup', '--client', row.id], { env: at, encoding: 'utf8', timeout: 20_000 });
    assert.match(setup().stdout, /DALAN_TOOLS/, row.id);
    const file = row.agentFile({ env: at });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'agent');
    const run = setup();
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /"DALAN_TOOLS": "full"/, row.id);
    assert.match(run.stderr, /asks for the full list: DALAN_TOOLS set to full\./, row.id);

    // An entry that already asks for the short list is not up to date beside the agent file, and each way out works.
    const config = row.config.file({ env: at, platform: process.platform });
    const holder = doc => row.config.key.reduce((part, key) => part[key], doc).dalan;
    const read = () => holder(JSON.parse(fs.readFileSync(config, 'utf8')));
    const write = (...more) => spawnSync(process.execPath, [bin, 'setup', '--client', row.id, '--write', ...more], { env: at, encoding: 'utf8', timeout: 20_000 });
    fs.rmSync(file);
    assert.equal(write().status, 0, row.id);
    fs.writeFileSync(file, 'agent');
    const kept = write();
    assert.equal(kept.status, 0, kept.stderr);
    assert.doesNotMatch(kept.stdout, /Already up to date/, row.id);
    assert.match(kept.stdout, /does not set DALAN_TOOLS to full.*Set it in the entry, or run this command again with --replace-existing\./s, row.id);
    const short = fs.readFileSync(config, 'utf8');
    assert.equal(write('--replace-existing').status, 0, row.id);
    assert.equal((read().env ?? read().environment)?.DALAN_TOOLS, 'full', row.id);
    assert.match(write().stdout, /Already up to date/, row.id);
    const removed = JSON.parse(short);
    delete (holder(removed).env ?? holder(removed).environment).DALAN_TOOLS;
    fs.writeFileSync(config, JSON.stringify(removed));
    assert.match(write().stdout, /does not set DALAN_TOOLS to full/, row.id);

    // A conflict does not promise the short list there.
    fs.writeFileSync(config, JSON.stringify(row.config.key.reduceRight((inner, key) => ({ [key]: inner }), { dalan: { command: 'other' } })));
    assert.doesNotMatch(write().stderr, /asks for the short tool list/, row.id);

    // An entry in the old place is said to have moved.
    if (row.config.staleKey) {
      fs.writeFileSync(config, JSON.stringify(row.config.staleKey.reduceRight((inner, key) => ({ [key]: inner }), { dalan: holder(removed) })));
      assert.match(write().stdout, /Moved your dalan entry, as it was, to its new place in/, row.id);
    }
  }
});

test('the names the short list points to are ones it can reach', async () => {
  const handle = shortListHandler(handleFrame);
  const submit = (await handle(request(1, 'tools/list'))).result.tools[0].inputSchema.properties;
  const pointed = /See (dalan_more), tool (dalan_tools)\./.exec(submit.tools.description);
  assert.ok(pointed, submit.tools.description);
  const reached = await handle(request(2, 'tools/call', { name: pointed[1], arguments: { tool: pointed[2] } }));
  assert.equal(reached.result.structuredContent.name, 'dalan_tools');
  // A reply's advice asks for execution host; the flat form takes it.
  assert.deepEqual(submit.execution.enum, ['host']);
});

test('a second setup over an old entry writes nothing and reports no conflict', () => {
  const file = path.join(home, 'gemini.json');
  const text = '{"mcpServers":{"dalan":{"command":"dalan","args":["mcp","--client","gemini-cli"]}}}';
  fs.writeFileSync(file, text);
  const run = spawnSync(process.execPath, [bin, 'setup', '--client', 'gemini-cli', '--write', '--path', file], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout + run.stderr, /Already up to date/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
});
