// Claude Desktop client profile and the `dalan setup --client claude-desktop` output. Offline and pure:
// the profile must describe exactly what the client supports, and setup must print or merge one entry
// without ever touching the user's other servers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configPathFor, configTextFor, entryFor, listProfiles, mergeConfigEntry, profileFor, SERVER_NAME } from '../src/client-profiles.mjs';
import { parseSetupArgs, runSetup } from '../src/setup.mjs';

const tempRoot = process.env.DOT_BRIDGE_TEST_TMP ?? path.join(os.homedir(), '.tmp');
fs.mkdirSync(tempRoot, { recursive: true });
const tmp = fs.mkdtempSync(path.join(tempRoot, 'dcdes-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const profile = profileFor('claude-desktop');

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

test('the profile list is exact and unknown clients are refused, never guessed', () => {
  assert.deepEqual(listProfiles(), [{ id: 'claude-desktop', name: 'Claude Desktop', transport: 'stdio' }]);
  assert.equal(profileFor('cursor'), null);
  assert.equal(profileFor(undefined), null);
  assert.equal(profileFor('claude-desktop'), profile);
});

test('the config file location resolves per platform without a shell', () => {
  const env = { HOME: '/home/u', APPDATA: 'C:\\Users\\u\\AppData\\Roaming' };
  assert.equal(configPathFor(profile, { platform: 'darwin', env }), path.join('/home/u', 'Library/Application Support/Claude/claude_desktop_config.json'));
  assert.equal(configPathFor(profile, { platform: 'linux', env }), path.join('/home/u', '.config/Claude/claude_desktop_config.json'));
  assert.equal(configPathFor(profile, { platform: 'win32', env }), path.join(env.APPDATA, 'Claude', 'claude_desktop_config.json'));
  // Without APPDATA the standard AppData\Roaming child of home is used.
  assert.equal(configPathFor(profile, { platform: 'win32', env: { HOME: '/home/u' } }), path.join('/home/u', 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json'));
  assert.throws(() => configPathFor(profile, { platform: 'sunos', env }), /no config file location/);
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

test('dalan setup --client claude-desktop prints the entry and its file location', async () => {
  const env = { HOME: '/home/u' };
  let out = '';
  const result = await runSetup({ argv: ['--client', 'claude-desktop'], env, out: { write: t => { out += t; } }, interactive: false });
  assert.equal(result.client, 'claude-desktop');
  assert.equal(result.written, false);
  assert.ok(out.includes(path.join('/home/u', 'Library/Application Support/Claude/claude_desktop_config.json'))
    || out.includes('/home/u/.config/Claude/claude_desktop_config.json')
    || out.includes('claude_desktop_config.json'), `the config file location is printed: ${out}`);
  assert.match(out, /"mcpServers"/);
  assert.match(out, /"dalan"/);
  assert.match(out, /"mcp"/);
  assert.match(out, /restart/i);
  assert.match(out, /terminal/i);
});

test('dalan setup --client claude-desktop --write merges into the file and keeps the other servers', async () => {
  const configPath = path.join(tmp, 'claude_desktop_config.json');
  fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { filesystem: { command: 'npx' } }, theme: 'dark' }));
  const env = { HOME: path.join(tmp, 'home'), DALAN_HOME: path.join(tmp, 'trial home') };
  let out = '';
  const write = t => { out += t; };
  const first = await runSetup({ argv: ['--client', 'claude-desktop', '--write'], env, out: { write }, interactive: false, configPath });
  assert.equal(first.written, true);
  const doc = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(doc.mcpServers.filesystem, { command: 'npx' }, 'the other server survives');
  assert.equal(doc.theme, 'dark', 'top-level settings survive');
  assert.deepEqual(doc.mcpServers[SERVER_NAME].env, { DALAN_HOME: path.resolve(env.DALAN_HOME) });
  assert.match(doc.mcpServers[SERVER_NAME].args.at(-1), /mcp$/);
  assert.ok(path.isAbsolute(doc.mcpServers[SERVER_NAME].command));
  assert.match(out, /Added/);
  const second = await runSetup({ argv: ['--client', 'claude-desktop', '--write'], env, out: { write: () => {} }, interactive: false, configPath });
  assert.equal(second.written, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers[SERVER_NAME], doc.mcpServers[SERVER_NAME]);
  // An unreadable config is refused, not overwritten.
  fs.writeFileSync(configPath, '{oops');
  await assert.rejects(runSetup({ argv: ['--client', 'claude-desktop', '--write'], env, out: { write: () => {} }, interactive: false, configPath }), /not valid JSON/);
  assert.equal(fs.readFileSync(configPath, 'utf8'), '{oops');
});

test('the client branch rejects mixed and unknown options', () => {
  assert.throws(() => parseSetupArgs(['--write']), /--write needs --client/);
  assert.throws(() => parseSetupArgs(['--client']), /--client needs a client name/);
  assert.throws(() => parseSetupArgs(['--client', 'claude-desktop', '--route', 'x']), /not both/);
  assert.throws(() => parseSetupArgs(['--client', 'claude-desktop', '--cancel', 'op']), /not both/);
  assert.deepEqual(parseSetupArgs(['--client=claude-desktop', '--write']), { route: undefined, cancel: undefined, client: 'claude-desktop', write: true });
});