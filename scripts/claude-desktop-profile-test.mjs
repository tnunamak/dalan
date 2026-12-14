// Claude Desktop client profile and the `dalan setup --client claude-desktop` output. Offline and pure:
// the capability layer must describe exactly what the client supports, the requester profile must offer the
// plain-tool path, and setup must print a mergeable fragment or merge one entry without ever touching the
// user's other servers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { configPathFor, configTextFor, entryFor, listProfiles, mergeConfigEntry, profileFor, SERVER_NAME } from '../src/client-profiles.mjs';
import { requesterClientProfile } from '../src/requester-client-profile.mjs';
import { parseSetupArgs, runSetup } from '../src/setup.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const tempRoot = process.env.DOT_BRIDGE_TEST_TMP ?? path.join(os.homedir(), '.tmp');
fs.mkdirSync(tempRoot, { recursive: true });
const tmp = fs.mkdtempSync(path.join(tempRoot, 'dcdes-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const profile = profileFor('claude-desktop');
const requester = requesterClientProfile('claude-desktop');
const dalanBin = path.join(repo, 'bin', 'dalan.mjs');

test('the Claude Desktop profile exists and describes exactly the supported client', () => {
  assert.ok(profile, 'claude-desktop has a profile');
  assert.equal(profile.id, 'claude-desktop');
  assert.equal(profile.name, 'Claude Desktop');
  assert.equal(profile.transport, 'stdio');
  assert.deepEqual({ ...profile.capabilities }, {
    nativeTasks: false, push: false, elicitation: false, hostShell: false, chaining: false, messaging: false,
  });
  // Every missing feature must name its plain-tool fallback, and the no-shell profile must say which steps
  // belong to a terminal.
  assert.match(profile.guidance.delegation, /dalan_submit/);
  assert.match(profile.guidance.delegation, /dalan_wait/);
  assert.match(profile.guidance.delegation, /dalan_result/);
  assert.match(profile.guidance.questions, /dalan_questions/);
  assert.match(profile.guidance.questions, /dalan_answer/);
  assert.match(profile.guidance.terminal, /terminal/);
  assert.match(profile.guidance.config, /claude_desktop_config\.json/i);
  assert.match(profile.evidence.sourceUrl, /^https:\/\//);
  assert.ok(!Number.isNaN(Date.parse(`${profile.evidence.checkedAt}T00:00:00Z`)), 'evidence date is real');
});

test('the requester profile offers the plain-tool path and carries the capability table', () => {
  assert.equal(requester.id, 'claude-desktop');
  assert.equal(requester.name, 'Claude Desktop');
  assert.equal(requester.nativeTasks, false);
  assert.deepEqual({ ...requester.capabilities }, { ...profile.capabilities });
  assert.match(requester.instructions, /Claude Desktop/);
  assert.match(requester.instructions, /dalan_wait/);
  assert.match(requester.instructions, /dalan_questions/);
  assert.match(requester.instructions, /terminal/);
});

test('the profile list is exact and unknown clients are refused, never guessed', () => {
  assert.ok(listProfiles().some(p => p.id === 'claude-desktop'));
  assert.equal(profileFor('cursor'), null);
  assert.equal(profileFor(undefined), null);
  assert.throws(() => requesterClientProfile('cursor'), /Unknown requester client profile/);
});

test('the config file location resolves per platform without a shell', () => {
  const env = { HOME: '/home/u', APPDATA: 'C:\\Users\\u\\AppData\\Roaming' };
  assert.equal(configPathFor(profile, { platform: 'darwin', env }), path.join('/home/u', 'Library/Application Support/Claude/claude_desktop_config.json'));
  assert.equal(configPathFor(profile, { platform: 'linux', env }), path.join('/home/u', '.config/Claude/claude_desktop_config.json'));
  assert.equal(configPathFor(profile, { platform: 'win32', env }), path.join(env.APPDATA, 'Claude', 'claude_desktop_config.json'));
  // Without APPDATA the standard AppData\Roaming child of home is used.
  assert.equal(configPathFor(profile, { platform: 'win32', env: { HOME: '/home/u' } }), path.join('/home/u', 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json'));
  assert.throws(() => configPathFor(profile, { platform: 'sunos', env }), /no config file location/);
  assert.equal(requester.configFile({ HOME: '/home/u' }), path.join('/home/u', '.config/Claude/claude_desktop_config.json'));
});

test('the config entry is an absolute command with the mcp argument, and env only when given', () => {
  const entry = entryFor(profile, { command: '/usr/bin/node', args: ['/srv/dalan/bin/dalan.mjs', 'mcp'] });
  assert.deepEqual(entry, { command: '/usr/bin/node', args: ['/srv/dalan/bin/dalan.mjs', 'mcp'] });
  const withEnv = entryFor(profile, { command: '/usr/bin/node', args: ['mcp'], env: { DALAN_HOME: '/home/u/trial' } });
  assert.deepEqual(withEnv.env, { DALAN_HOME: '/home/u/trial' });
  assert.throws(() => entryFor(profile, { command: 'dalan', args: ['mcp'] }), /absolute path/);
  assert.throws(() => entryFor(null, { command: '/usr/bin/node' }), /profile is required/);
  const printed = configTextFor(entry);
  assert.deepEqual(Object.keys(JSON.parse(printed)), ['mcpServers']);
  assert.deepEqual(JSON.parse(printed).mcpServers[SERVER_NAME], entry);
  // The registered entry keeps the plain-tool client argument and an absolute command.
  const registered = requester.setup({}).mcpServers.dalan;
  assert.ok(path.isAbsolute(registered.command), 'the command is absolute');
  assert.deepEqual(registered.args, [dalanBin, 'mcp', '--client', 'claude-desktop']);
  assert.equal('env' in registered, false, 'a service install needs no env');
  assert.deepEqual(requester.setup({ DALAN_HOME: '/home/u/trial' }).mcpServers.dalan.env, { DALAN_HOME: '/home/u/trial' });
});

test('merging one entry keeps every other server and top-level setting', () => {
  const existing = JSON.stringify({
    mcpServers: { filesystem: { command: 'npx' }, github: { command: 'gh-mcp' } },
    globalShortcut: false,
  });
  const entry = entryFor(profile, { command: '/usr/bin/node', args: ['mcp'] });
  const first = mergeConfigEntry(existing, entry);
  assert.equal(first.action, 'added');
  const doc = JSON.parse(first.text);
  assert.deepEqual(doc.mcpServers.filesystem, { command: 'npx' });
  assert.deepEqual(doc.mcpServers.github, { command: 'gh-mcp' });
  assert.deepEqual(doc.mcpServers[SERVER_NAME], entry);
  assert.equal(doc.globalShortcut, false);
  const second = mergeConfigEntry(first.text, entryFor(profile, { command: '/other/node', args: ['mcp'] }));
  assert.equal(second.action, 'replaced');
  const again = JSON.parse(second.text);
  assert.deepEqual(again.mcpServers[SERVER_NAME], { command: '/other/node', args: ['mcp'] });
  assert.deepEqual(again.mcpServers.github, { command: 'gh-mcp' });
  // A fresh document is allowed; an unreadable one is refused, never overwritten.
  assert.equal(mergeConfigEntry('', entry).action, 'added');
  assert.equal(mergeConfigEntry(null, entry).action, 'added');
  assert.throws(() => mergeConfigEntry('{oops', entry), /not valid JSON/);
  assert.throws(() => mergeConfigEntry('[]', entry), /not a JSON object/);
  assert.throws(() => mergeConfigEntry('{"mcpServers": 7}', entry), /mcpServers/);
});

const setupRun = async ({ argv, env, configPath }) => {
  let out = '';
  let err = '';
  const result = await runSetup({ argv, env, out: { write: t => { out += t; } }, err: { write: t => { err += t; } }, interactive: false, configPath });
  return { out, err, result };
};

test('dalan setup --client claude-desktop prints a mergeable fragment and the file location', async () => {
  const env = { HOME: '/home/u' };
  const { out, err, result } = await setupRun({ argv: ['--client', 'claude-desktop'], env });
  assert.equal(result.client, 'claude-desktop');
  assert.equal(result.changed, false);
  // Standard output stays a JSON fragment any tool can merge; the notes go to standard error.
  const fragment = JSON.parse(out);
  assert.deepEqual(Object.keys(fragment), ['mcpServers']);
  assert.deepEqual(Object.keys(fragment.mcpServers), ['dalan']);
  assert.ok(path.isAbsolute(fragment.mcpServers.dalan.command));
  assert.deepEqual(fragment.mcpServers.dalan.args, [dalanBin, 'mcp', '--client', 'claude-desktop']);
  assert.match(err, /claude_desktop_config\.json/);
  assert.match(err, /mcpServers/);
  assert.match(err, /restart/i);
  assert.match(err, /terminal/i);
});

test('dalan setup --client claude-desktop --write merges into the file and keeps the other servers', async () => {
  const configPath = path.join(tmp, 'claude_desktop_config.json');
  fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { filesystem: { command: 'npx' } }, theme: 'dark' }));
  const env = { HOME: path.join(tmp, 'home'), DALAN_HOME: path.join(tmp, 'trial home') };
  const first = await setupRun({ argv: ['--client', 'claude-desktop', '--write'], env, configPath });
  assert.equal(first.result.written, true);
  const doc = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(doc.mcpServers.filesystem, { command: 'npx' }, 'the other server survives');
  assert.equal(doc.theme, 'dark', 'top-level settings survive');
  assert.deepEqual(doc.mcpServers[SERVER_NAME].env, { DALAN_HOME: path.resolve(env.DALAN_HOME) });
  assert.deepEqual(doc.mcpServers[SERVER_NAME].args, [dalanBin, 'mcp', '--client', 'claude-desktop']);
  assert.match(first.out, /Added/);
  const second = await setupRun({ argv: ['--client', 'claude-desktop', '--write'], env, configPath });
  assert.equal(second.result.written, true);
  assert.match(second.out, /Replaced/);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers[SERVER_NAME], doc.mcpServers[SERVER_NAME]);
  // An unreadable config is refused, not overwritten.
  fs.writeFileSync(configPath, '{oops');
  await assert.rejects(setupRun({ argv: ['--client', 'claude-desktop', '--write'], env, configPath }), /not valid JSON/);
  assert.equal(fs.readFileSync(configPath, 'utf8'), '{oops');
});

test('a client without a config file refuses --write, and the options stay exclusive', async () => {
  await assert.rejects(setupRun({ argv: ['--client', 'gemini-cli', '--write'], env: { HOME: tmp } }), /has none/);
  assert.throws(() => parseSetupArgs(['--write']), /--write needs --client NAME/);
  assert.throws(() => parseSetupArgs(['--client', 'claude-desktop', '--client', 'gemini-cli']), /only one requester client profile/);
  assert.throws(() => parseSetupArgs(['--client', 'claude-desktop', '--route', 'x']), /Choose either --client, --cancel, or --route/);
  assert.throws(() => parseSetupArgs(['--client', 'claude-desktop', '--cancel', 'op']), /Choose either --client, --cancel, or --route/);
});

test('dalan mcp --client claude-desktop serves the plain tools and refuses native Tasks', () => {
  // A socket guard proves the handshake never needs a running bridge.
  const guard = 'data:text/javascript,' + encodeURIComponent(`
    import { Socket } from 'node:net';
    Socket.prototype.connect = function () { process.exit(89); };
  `);
  const home = fs.mkdtempSync(path.join(tmp, 'mcp-home-'));
  const req = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const stdin = [
    req(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fictional-claude-desktop', version: '0' } }),
    req(2, 'tools/list', {}),
    req(3, 'tasks/get', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } } }, taskId: 'fictional-task' }),
  ].join('\n') + '\n';
  const child = spawnSync(process.execPath, ['--import', guard, path.join(repo, 'bin', 'dalan.mjs'), 'mcp', '--client', 'claude-desktop'], {
    env: { ...process.env, HOME: home, DALAN_HOME: '' }, input: stdin, encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(child.status, 0, child.stderr);
  const frames = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  const byId = id => frames.find(frame => frame.id === id);
  assert.match(byId(1).result.instructions, /Claude Desktop/);
  assert.match(byId(1).result.instructions, /dalan_wait/);
  const names = byId(2).result.tools.map(tool => tool.name);
  assert.ok(names.includes('dalan_submit') && names.includes('dalan_wait') && names.includes('dalan_result'), 'the plain tools are offered');
  assert.ok(!names.includes('dalan_delegate'), 'native Tasks are not offered');
  assert.equal(byId(3).error.code, -32021, 'a Tasks call is refused with the plain-tool message');
});