#!/usr/bin/env node
// Zed client support, offline: the capability profile row, the plain-tool degradation of the
// local MCP server for a Zed-shaped client, and the `dalan setup --client zed` output. No
// bridge runs; the MCP frames go straight through handleFrame.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { listProfiles, mergeZedSettings, profileFor, renderZedSettings, zedSettingsEntry, zedSettingsPath } from '../src/client-profiles.mjs';
import { parseSetupArgs, runClientSetup, runSetup } from '../src/setup.mjs';
import { requesterClientProfile } from '../src/requester-client-profile.mjs';
import { handleFrame } from '../src/mcp-stdio.mjs';

const collect = () => { const lines = []; return { lines, write: text => lines.push(String(text)), get text() { return lines.join(''); } }; };
const tempHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zed-client-'));

test('the Zed profile records exactly what Zed supports and degrades', () => {
  const zed = profileFor('zed');
  assert.ok(zed, 'zed has a profile');
  assert.equal(zed.name, 'Zed');
  assert.equal(zed.tasks, false, 'Zed has no native MCP Tasks');
  assert.equal(zed.push, false, 'Zed gets no push; the wait tool carries results');
  assert.equal(zed.elicitation, false, 'Zed gets no elicitation; the questions tools carry answers');
  assert.match(zed.configHint, /context_servers/);
  assert.equal(zed.source, 'https://zed.dev/docs/ai/mcp');
  const ids = listProfiles().map(profile => profile.id);
  assert(ids.includes('zed'), 'the table lists zed');
  assert.equal(ids[ids.length - 1], 'generic', 'generic is the fallback and stays last');
  assert.equal(profileFor('nope'), null, 'an unknown client has no row and still negotiates as generic');
  assert.equal(profileFor('Zed'), null, 'matching is exact; callers normalise');
});

test('a Zed-shaped client gets the plain tools and a refused delegation', async () => {
  const init = await handleFrame({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } });
  assert.equal(init.error, undefined);
  assert.deepEqual(init.result.capabilities, { tools: {} }, 'the server advertises tools only');
  const listed = await handleFrame({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const names = listed.result.tools.map(tool => tool.name);
  for (const name of ['dalan_submit', 'dalan_wait', 'dalan_result', 'dalan_questions', 'dalan_answer']) assert(names.includes(name), `plain tool ${name} is offered`);
  assert(!names.includes('dalan_delegate'), 'the Tasks route stays out of the plain tool list');
  // Zed never sends the modern Tasks negotiation, but even a modern frame without the
  // extension must be refused before anything is submitted.
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { tools: {} } };
  const refused = await handleFrame({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'dalan_delegate', arguments: {}, _meta: meta } });
  assert.equal(refused.error.code, -32021, 'delegation without the Tasks extension is refused');
  const taskGet = await handleFrame({ jsonrpc: '2.0', id: 4, method: 'tasks/get', params: { taskId: 'req_1.0'.padEnd(9, 'x') + '.' + '0'.repeat(32), _meta: meta } });
  assert.equal(taskGet.error.code, -32021, 'task methods need the extension too');
});

test('setup prints the Zed settings entry without touching files', () => {
  const home = tempHome();
  const out = collect();
  const result = runClientSetup({ client: 'zed', env: { HOME: home }, platform: 'linux', say: out.write });
  assert.deepEqual({ client: result.client, changed: result.changed, written: result.written }, { client: 'zed', changed: false, written: null });
  assert.equal(result.changed, false);
  assert(out.text.includes(path.join(home, '.config', 'zed', 'settings.json')), 'it names the settings file');
  assert(out.text.includes('"context_servers"'), 'it shows the context_servers block');
  assert(out.text.includes('"dalan"'), 'it names the dalan server');
  assert(out.text.includes('"mcp"'), 'it runs dalan mcp');
  assert(out.text.includes('--write'), 'it points at the merge path');
  assert.equal(fs.existsSync(path.join(home, '.config', 'zed', 'settings.json')), false, 'printing writes nothing');
});

test('setup --write merges the entry and keeps every other server and setting', () => {
  const home = tempHome();
  const settingsPath = path.join(home, '.config', 'zed', 'settings.json');
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({
    theme: 'One Dark',
    context_servers: { github: { command: 'github-mcp' }, remote: { url: 'https://example.com/mcp' } },
  }, null, 2) + '\n');
  const out = collect();
  const result = runClientSetup({ client: 'zed', write: true, env: { HOME: home }, platform: 'linux', say: out.write });
  assert.equal(result.changed, true);
  assert.equal(result.written, settingsPath);
  const written = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(written.theme, 'One Dark', 'top-level settings survive');
  assert.deepEqual(written.context_servers.github, { command: 'github-mcp' }, 'the github server survives');
  assert.deepEqual(written.context_servers.remote, { url: 'https://example.com/mcp' }, 'the remote server survives');
  assert.deepEqual(written.context_servers.dalan.args.slice(-1), ['mcp'], 'the dalan entry runs dalan mcp');
  assert.ok(path.isAbsolute(written.context_servers.dalan.command), 'the entry names an absolute command a GUI app can start');
  // A second run replaces only the dalan entry.
  const again = collect();
  runClientSetup({ client: 'zed', write: true, env: { HOME: home }, platform: 'linux', say: again.write });
  const rewritten = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(Object.keys(rewritten.context_servers).sort(), ['dalan', 'github', 'remote'], 'the merge is idempotent');
  assert(again.text.includes('Replaced'), 'the second run says it replaced the entry');
});

test('setup --write refuses a settings file it cannot merge and says so', () => {
  const home = tempHome();
  const settingsPath = path.join(home, '.config', 'zed', 'settings.json');
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, '{ // commented\n  "theme": 1 }\n');
  assert.throws(() => runClientSetup({ client: 'zed', write: true, env: { HOME: home }, platform: 'linux', say: () => {} }), /not plain JSON/);
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), '{ // commented\n  "theme": 1 }\n', 'the unreadable file is left untouched');
});

test('the setup argument contract guards --client and --write', () => {
  assert.deepEqual(parseSetupArgs(['--client', 'zed']), { route: undefined, cancel: undefined, client: 'zed', write: false });
  assert.throws(() => parseSetupArgs(['--write']), /--write needs --client/);
  assert.throws(() => parseSetupArgs(['--client']), /--client needs a name/);
  assert.throws(() => parseSetupArgs(['--client', 'zed', '--route', 'main']), /exactly one/);
  const out = collect();
  assert.throws(() => runClientSetup({ client: 'nope', env: { HOME: tempHome() }, say: out.write }), /no setup entry for client "nope"/);
  assert.throws(() => runClientSetup({ client: 'nope', write: true, env: { HOME: tempHome() }, say: out.write }), /no setup entry/);
});

test('one setup path preserves Gemini JSON, keeps Zed write explicit, and does not select new MCP profiles', async () => {
  const env = { HOME: '/fictional-client-home', DALAN_HOME: '/fictional-dalan-home' };
  const out = collect();
  assert.deepEqual(await runSetup({ argv: ['--client', 'gemini-cli'], env, out }), { route: null, changed: false, client: 'gemini-cli' });
  assert.deepEqual(JSON.parse(out.text), { mcpServers: { dalan: {
    command: 'dalan', args: ['mcp', '--client', 'gemini-cli'], env: { DALAN_HOME: path.resolve(env.DALAN_HOME) },
  } } });
  const zed = collect();
  assert.equal((await runSetup({ argv: ['--client=zed'], env, out: zed })).changed, false);
  assert.match(zed.text, /context_servers/);
  assert.match(zed.text, /--client zed --write/);
  for (const id of ['gemini-cli', 'codex']) {
    const denied = collect();
    await assert.rejects(runSetup({ argv: ['--client', id, '--write'], env, out: denied }), /--write is only supported with --client zed/);
    assert.equal(denied.text, '');
  }
  assert.throws(() => parseSetupArgs(['--client=zed', '--client', 'gemini-cli']), /only one requester client profile/);
  assert.throws(() => parseSetupArgs(['--client', '--write']), /--client needs a name/);
  for (const id of ['zed', 'codex', 'claude-code', 'generic']) assert.throws(() => requesterClientProfile(id), /supported: gemini-cli$/);
});

test('the Zed entry and settings path helpers behave', () => {
  const entry = zedSettingsEntry({ command: 'dalan', args: ['mcp'], env: { DALAN_HOME: '/h' } });
  assert.deepEqual(entry, { command: 'dalan', args: ['mcp'], env: { DALAN_HOME: '/h' } });
  assert.throws(() => zedSettingsEntry({ command: '' }), /needs a command/);
  assert.throws(() => zedSettingsEntry({ args: [1] }), /string args/);
  assert.throws(() => renderZedSettings('bad id!', entry), /invalid server id/);
  assert.equal(mergeZedSettings('', { entry }).ok, true, 'an empty settings file merges cleanly');
  assert.equal(mergeZedSettings('[]', { entry }).ok, false, 'a non-object file is refused');
  assert.equal(mergeZedSettings('{"context_servers": 3}', { entry }).ok, false, 'a broken context_servers is refused');
  assert.deepEqual(zedSettingsPath({ env: { HOME: '/home/u' }, platform: 'linux' }), '/home/u/.config/zed/settings.json');
  assert.deepEqual(zedSettingsPath({ env: { APPDATA: 'C:\\AppData' }, platform: 'win32' }), path.join('C:\\AppData', 'Zed', 'settings.json'));
});