// The shared requester-client layer, offline: one capability table (src/requester-client-profile.mjs), one
// `dalan setup --client NAME [--write]` path and one `dalan mcp --client NAME` wire profile. Every client below keeps the
// facts its own quickstart verified; no bridge runs and nothing connects. The Gemini CLI wire and print tests stay with the
// CLI help tests and run against the same layer.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { advertisedToolNames, handleFrame } from '../src/mcp-stdio.mjs';
import {
  REQUESTER_CLIENTS, configFilePath, requesterClientIds, requesterClientProfile, serverEntry,
} from '../src/requester-client-profile.mjs';
import { mergeClientConfig, parseClientSetupArgs, runClientSetup, snapshotConfigFile, writeAtomically } from '../src/requester-client-setup.mjs';
import { npxLayout } from '../src/test-support/npx-layout.mjs';

const repo = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const bin = path.join(repo, 'bin', 'dalan.mjs');
const roots = [];
const scratch = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-client-')); roots.push(dir); return dir; };
process.on('exit', () => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }); });

// A guard that fails the process if setup or printing ever opens a connection.
const guard = 'data:text/javascript,' + encodeURIComponent(`
  import { Socket } from 'node:net';
  Socket.prototype.connect = function () { process.exit(89); };
`);
const cli = (home, args, extraEnv = {}) => spawnSync(process.execPath, ['--import', guard, bin, ...args], {
  env: { PATH: process.env.PATH, HOME: home, DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + home + '/bus', DALAN_HOME: '', DALAN_NO_FOLLOW: '1', ...extraEnv }, encoding: 'utf8', timeout: 20_000,
});
const fixtureEnv = home => ({ HOME: home, DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + home + '/bus', DALAN_HOME: '' });

const EXPECTED = {
  'gemini-cli': { tasks: 'off', file: ['.gemini', 'settings.json'], key: ['mcpServers'] },
  'codex-cli': { tasks: 'negotiated', file: ['.codex', 'config.toml'], key: ['mcp_servers'], format: 'toml' },
  cursor: { tasks: 'off', file: ['.cursor', 'mcp.json'], key: ['mcpServers'] },
  'vscode-copilot': { tasks: 'off', file: ['.copilot', 'mcp-config.json'], key: ['mcpServers'], limit: 128 },
  zed: { tasks: 'off', file: ['.config', 'zed', 'settings.json'], key: ['context_servers'] },
  'claude-desktop': { tasks: 'off', file: ['.config', 'Claude', 'claude_desktop_config.json'], key: ['mcpServers'], shell: false },
  windsurf: { tasks: 'off', file: ['.codeium', 'windsurf', 'mcp_config.json'], key: ['mcpServers'], limit: 100 },
  opencode: { tasks: 'off', file: ['.config', 'opencode', 'opencode.json'], key: ['mcp', 'servers'] },
};

test('the table has one row per client with the facts each quickstart verified', () => {
  assert.deepEqual(requesterClientIds().sort(), Object.keys(EXPECTED).sort());
  for (const row of REQUESTER_CLIENTS) {
    const want = EXPECTED[row.id];
    assert.equal(row.tasks, want.tasks, `${row.id} native Tasks`);
    assert.equal(row.shell, want.shell ?? true, `${row.id} agent shell`);
    assert.equal(row.push, false, `${row.id} has no Dalan completion push`);
    assert.equal(row.elicitation, false, `${row.id} questions use the Dalan question tools`);
    assert.equal(row.toolLimit?.max ?? null, want.limit ?? null, `${row.id} tool limit`);
    assert.equal(row.config.format, want.format ?? 'json');
    assert.deepEqual(row.config.key, want.key);
    assert.equal(configFilePath(row, { env: { HOME: '/home/u' }, platform: 'linux' }), path.join('/home/u', ...want.file));
    assert.match(row.source.url, /^https:\/\//);
    assert.match(row.source.checkedAt, /^\d{4}-\d\d-\d\d$/);
    assert.equal(row.runtimeTested, false, 'no row claims a live client session was tested');
    assert.ok(Object.isFrozen(row));
  }
  assert.throws(() => requesterClientProfile('nope'), /Unknown requester client profile; supported: gemini-cli, codex-cli/);
});

test('client-specific config locations follow the client environment', () => {
  const at = (id, env, platform = 'linux') => configFilePath(requesterClientProfile(id), { env, platform });
  assert.equal(at('codex-cli', { HOME: '/h', CODEX_HOME: '/c' }), '/c/config.toml');
  assert.equal(at('vscode-copilot', { HOME: '/h', COPILOT_HOME: '/cp' }), '/cp/mcp-config.json');
  assert.equal(at('opencode', { HOME: '/h', XDG_CONFIG_HOME: '/x' }), '/x/opencode/opencode.json');
  assert.equal(at('zed', { HOME: '/h', APPDATA: 'C:\\AppData' }, 'win32'), path.join('C:\\AppData', 'Zed', 'settings.json'));
  assert.equal(at('claude-desktop', { HOME: '/h' }, 'darwin'), '/h/Library/Application Support/Claude/claude_desktop_config.json');
  assert.equal(at('claude-desktop', { HOME: '/h', APPDATA: 'C:\\AppData' }, 'win32'), path.join('C:\\AppData', 'Claude', 'claude_desktop_config.json'));
  assert.equal(at('claude-desktop', { HOME: '/h' }, 'linux'), '/h/.config/Claude/claude_desktop_config.json');
});

test('the Dalan tools fit every documented tool-count limit', () => {
  for (const row of REQUESTER_CLIENTS.filter(client => client.toolLimit)) {
    const count = advertisedToolNames({ withDelegate: row.tasks !== 'off' }).length;
    assert.ok(count <= row.toolLimit.max, `${row.id}: ${count} tools against ${row.toolLimit.max}`);
  }
});

test('server entries carry the client launch shape and only an explicit home', () => {
  const entry = id => serverEntry(requesterClientProfile(id), { env: { DALAN_HOME: '' } });
  assert.deepEqual(entry('cursor'), { command: 'dalan', args: ['mcp', '--client', 'cursor'], env: { DALAN_TOOLS: 'short' } });
  assert.deepEqual(entry('vscode-copilot'), { type: 'stdio', command: 'dalan', args: ['mcp', '--client', 'vscode-copilot'], env: { DALAN_TOOLS: 'short' }, tools: ['*'] });
  assert.deepEqual(entry('opencode'), { type: 'local', command: ['dalan', 'mcp', '--client', 'opencode'], enabled: true, timeout: 305000, environment: { DALAN_TOOLS: 'short' } });
  assert.deepEqual(entry('codex-cli'), { command: 'dalan', args: ['mcp', '--client', 'codex-cli'], tool_timeout_sec: 340, env_vars: ['CODEX_HOME', 'DALAN_WORKER_RUN', 'T3CODE_THREAD_ID'], env: { DALAN_TOOLS: 'short' } });
  const homed = serverEntry(requesterClientProfile('opencode'), { env: {}, home: '/b/home', command: '/usr/bin/dalan' });
  assert.deepEqual(homed.command, ['/usr/bin/dalan', 'mcp', '--client', 'opencode']);
  assert.deepEqual(homed.environment, { DALAN_TOOLS: 'short', DALAN_HOME: '/b/home' });
  assert.deepEqual(serverEntry(requesterClientProfile('zed'), { env: { DALAN_HOME: '/e/home' }, command: '/usr/bin/dalan' }),
    { command: '/usr/bin/dalan', args: ['mcp', '--client', 'zed'], env: { DALAN_TOOLS: 'short', DALAN_HOME: '/e/home' } });
  // DALAN_HOME gets the same literal-path check as --home: clients such as VS Code expand ${...}.
  assert.throws(() => serverEntry(requesterClientProfile('vscode-copilot'), { env: { DALAN_HOME: '/x/${HOME}' } }), /DALAN_HOME ".*" needs a literal absolute path; set DALAN_HOME to a plain absolute path or pass --home/);
  assert.throws(() => serverEntry(requesterClientProfile('cursor'), { env: { DALAN_HOME: '/x/\u0007' } }), /DALAN_HOME ".*" needs a literal absolute path; set DALAN_HOME to a plain absolute path or pass --home/);
  // R-147: a home that did not come from DALAN_HOME (a detected one) is checked the same way, and the message names it.
  assert.throws(() => serverEntry(requesterClientProfile('cursor'), { env: {}, home: '/srv/${HOME}/dalan' }), /--home "\/srv\/\$\{HOME\}\/dalan" needs a literal absolute path; set DALAN_HOME/);
  assert.deepEqual(serverEntry(requesterClientProfile('cursor'), { env: { DALAN_HOME: 'relative-home' } }).env, { DALAN_TOOLS: 'short', DALAN_HOME: path.resolve('relative-home') });
  // Apps that start servers without a shell or a PATH lookup get this Node and this launcher by absolute path.
  for (const id of ['zed', 'claude-desktop']) {
    const absolute = serverEntry(requesterClientProfile(id), { env: {} });
    assert.equal(absolute.command, process.execPath, id);
    assert.deepEqual(absolute.args, [bin, 'mcp', '--client', id], id);
    assert.ok(requesterClientProfile(id).launch === 'absolute' && path.isAbsolute(absolute.args[0]));
  }
});

test('print mode shows a mergeable fragment for each client and touches nothing', () => {
  const home = scratch();
  for (const row of REQUESTER_CLIENTS) {
    const printed = cli(home, ['setup', '--client', row.id]);
    assert.equal(printed.status, 0, `${row.id}: ${printed.stderr}`);
    assert.equal(printed.stderr, '', `${row.id} prints nothing but the fragment`);
    if (row.config.format === 'toml') {
      assert.match(printed.stdout, /^\[mcp_servers\.dalan\]$/m);
      assert.match(printed.stdout, /^command = "dalan"$/m);
      assert.match(printed.stdout, /^args = \["mcp", "--client", "codex-cli"\]$/m);
      assert.match(printed.stdout, /^tool_timeout_sec = 340$/m);
      assert.match(printed.stdout, /^env_vars = \["CODEX_HOME", "DALAN_WORKER_RUN", "T3CODE_THREAD_ID"\]$/m);
      assert.match(printed.stdout, /^# .*different.*name/im);
      assert.match(printed.stdout, /^# Replace "dalan" with its absolute executable path/m);
      assert.doesNotMatch(printed.stdout, /bearer_token_env_var|https?:\/\//u);
    } else {
      const fragment = JSON.parse(printed.stdout);
      let holder = fragment;
      for (const key of row.config.key) holder = holder[key];
      assert.deepEqual(Object.keys(fragment), [row.config.key[0]]);
      assert.deepEqual(holder.dalan, serverEntry(row, { env: {} }));
    }
  }
  assert.deepEqual(fs.readdirSync(home), [], 'printing creates no file, directory or bridge home');
});

test('print mode takes the bridge home and executable from flags or the environment', () => {
  const home = scratch();
  const bridge = path.join(home, 'bridge home');
  const flagged = JSON.parse(cli(home, ['setup', '--client', 'vscode-copilot', '--command', bin, '--home', bridge]).stdout);
  assert.deepEqual(flagged.mcpServers.dalan, {
    type: 'stdio', command: bin, args: ['mcp', '--client', 'vscode-copilot'], env: { DALAN_TOOLS: 'short', DALAN_HOME: bridge }, tools: ['*'],
  });
  assert.equal(fs.existsSync(bridge), false, 'printing must not initialize a bridge');
  const fromEnv = JSON.parse(cli(home, ['setup', '--client', 'cursor'], { DALAN_HOME: bridge }).stdout);
  assert.deepEqual(fromEnv.mcpServers.dalan.env, { DALAN_TOOLS: 'short', DALAN_HOME: bridge });
  const toml = cli(home, ['setup', '--client', 'codex-cli', '--home', bridge]).stdout;
  assert.match(toml, /^\[mcp_servers\.dalan\.env\]$/m);
  assert.match(toml, new RegExp(`^DALAN_HOME = ${JSON.stringify(bridge).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  const tomlAbsolute = cli(home, ['setup', '--client', 'codex-cli', '--command', bin]).stdout;
  assert.ok(tomlAbsolute.includes(`command = ${JSON.stringify(bin)}`));
  assert.doesNotMatch(tomlAbsolute, /Replace "dalan"/);
});

test('option errors fail before any output, file or connection', () => {
  const home = scratch();
  const bad = [
    ['--client', 'unknown'], ['--client'], ['--client', 'zed', '--client', 'zed'], ['--client', 'zed', '--route', 'fixture'],
    ['--client', 'zed', '--cancel', 'fixture'], ['--client', 'zed', '--path', path.join(home, 'x.json')],
    ['--client', 'zed', '--command', 'relative/dalan'], ['--client', 'zed', '--home', '~/bridge'],
    ['--client', 'zed', '--home', '/h/${HOME}'], ['--client', 'zed', '--write', '--bogus'],
    ['--client', 'zed', '--replace-existing'], ['--client', 'zed', '--write', '--replace-existing=yes'],
  ];
  for (const args of bad) {
    const run = cli(home, ['setup', ...args]);
    assert.notEqual(run.status, 0, args.join(' '));
    assert.notEqual(run.status, 89, `${args.join(' ')} must not try a connection`);
    assert.equal(run.stdout, '');
  }
  const badEnvHome = cli(home, ['setup', '--client', 'vscode-copilot', '--write'], { DALAN_HOME: '/x/${HOME}' });
  assert.notEqual(badEnvHome.status, 0);
  assert.equal(badEnvHome.stdout, '');
  assert.deepEqual(fs.readdirSync(home), []);
  assert.throws(() => parseClientSetupArgs(['--client', 'zed', '--write=1']), /takes no value/);
  assert.throws(() => parseClientSetupArgs(['--client', 'zed', '--replace-existing']), /requires --write/);
  assert.throws(() => parseClientSetupArgs(['--client', 'zed', '--write', '--replace-existing=yes']), /takes no value/);
});

test('setup adds, preserves, previews and only explicitly replaces the dalan entry', () => {
  for (const row of REQUESTER_CLIENTS.filter(client => client.config.format === 'json')) {
    const home = scratch();
    const env = fixtureEnv(home);
    const file = configFilePath(row, { env, platform: 'linux' });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const nest = inner => row.config.key.reduceRight((value, name) => ({ [name]: value }), inner);
    const other = { command: 'fictional-other' };
    const before = { theme: 'dark', ...nest({ other }) };
    fs.writeFileSync(file, JSON.stringify(before, null, 2), { mode: 0o640 });
    // The host's umask can strip the group-read bit at creation.
    fs.chmodSync(file, 0o640);
    assert.equal(fs.statSync(file).mode & 0o777, 0o640, 'the disposable fixture starts at 0640');

    const originalHome = path.join(home, 'previous-bridge');
    const originalCommand = path.join(home, 'previous-launcher');
    const originalArgs = ['setup', '--client', row.id, '--home', originalHome, '--command', originalCommand];
    const first = cli(home, [...originalArgs, '--write'], env);
    assert.equal(first.status, 0, `${row.id}: ${first.stderr}`);
    assert.match(first.stdout, /Added the dalan entry to/);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    const oldEntry = serverEntry(row, { env: {}, home: originalHome, command: originalCommand });
    assert.deepEqual(written, { theme: 'dark', ...nest({ other, dalan: oldEntry }) });
    assert.equal(fs.statSync(file).mode & 0o777, 0o640, 'an existing file keeps its permissions');

    const bytes = `${JSON.stringify(written)}\n\n`;
    fs.writeFileSync(file, bytes);
    const second = cli(home, [...originalArgs, '--write'], env);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /Already up to date/);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes, 'equivalent JSON is not rewritten');

    const targetHome = path.join(home, 'different-bridge');
    const retarget = ['setup', '--client', row.id, '--home', targetHome];
    const desired = serverEntry(row, { env: {}, home: targetHome });
    const conflict = cli(home, [...retarget, '--write', '--path', file], env);
    assert.equal(conflict.status, 1, conflict.stderr);
    assert.equal(conflict.stdout, '');
    assert.match(conflict.stderr, /existing dalan entry.*differs\. Nothing was written/);
    assert.match(conflict.stderr, /without --write or --path/);
    assert.match(conflict.stderr, /--replace-existing/);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes, 'conflict does not write or reformat the file');
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    assert.deepEqual(mergeClientConfig(bytes, row, desired), { action: 'conflict' }, 'conflict carries no config');

    const preview = cli(home, retarget, env);
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout), nest({ dalan: desired }));
    assert.equal(fs.readFileSync(file, 'utf8'), bytes, 'preview is nonmutating');

    const moved = cli(home, [...retarget, '--write', '--path', file, '--replace-existing'], env);
    assert.equal(moved.status, 0, moved.stderr);
    assert.match(moved.stdout, /Replaced the dalan entry in/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { theme: 'dark', ...nest({ other, dalan: desired }) });
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    for (const result of [second, conflict, preview, moved]) {
      assert(!(result.stdout + result.stderr).includes(originalHome), 'old environment stays private');
      assert(!(result.stdout + result.stderr).includes(originalCommand), 'old command stays private');
    }
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp')), [], 'no temporary file is left');
  }
});

test('--write creates the file for a fresh home and honors --path', () => {
  const home = scratch();
  const created = cli(home, ['setup', '--client', 'windsurf', '--write'], fixtureEnv(home));
  assert.equal(created.status, 0, created.stderr);
  const file = path.join(home, '.codeium', 'windsurf', 'mcp_config.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { mcpServers: { dalan: { command: 'dalan', args: ['mcp', '--client', 'windsurf'], env: { DALAN_TOOLS: 'short' } } } });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const elsewhere = path.join(home, 'custom', 'mcp.json');
  assert.equal(cli(home, ['setup', '--client', 'opencode', '--write', '--path', elsewhere], fixtureEnv(home)).status, 0);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(elsewhere, 'utf8')).mcp.servers), ['dalan']);
  assert.equal(fs.existsSync(path.join(home, '.config', 'opencode', 'opencode.json')), false, '--path replaces the default file');
});

test('under npx the entry starts Dalan with npx, because npx leaves no `dalan` to start', () => {
  const home = scratch(), { bin: npx } = npxLayout(home, bin);
  // What npx gives the program it runs: its own temporary folder on PATH, and npm_command=exec.
  const run = args => spawnSync(process.execPath, ['--import', guard, path.join(npx, 'dalan'), 'setup', ...args], {
    env: { ...fixtureEnv(home), PATH: `${npx}${path.delimiter}${process.env.PATH}`, npm_command: 'exec' }, encoding: 'utf8', timeout: 20_000,
  });
  const written = run(['--client', 'opencode', '--write']);
  assert.equal(written.status, 0, written.stderr);
  const file = path.join(home, '.config', 'opencode', 'opencode.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).mcp.servers.dalan.command, ['npx', '-y', '@tnunamak/dalan', 'mcp', '--client', 'opencode']);
  assert.match(written.stdout, /Restart OpenCode to load it \(OpenCode 2 .*"opencode service restart"\)\./);
  const cursor = JSON.parse(run(['--client', 'cursor']).stdout).mcpServers.dalan;
  assert.deepEqual([cursor.command, cursor.args], ['npx', ['-y', '@tnunamak/dalan', 'mcp', '--client', 'cursor']]);
  const toml = run(['--client', 'codex-cli']).stdout;
  assert.match(toml, /^command = "npx"\nargs = \["-y", "@tnunamak\/dalan", "mcp", "--client", "codex-cli"\]$/m);
  assert.doesNotMatch(toml, /Replace "dalan"/);
  assert.match(run(['--client', 'codex-cli', '--write']).stderr, /`npx @tnunamak\/dalan setup --client codex-cli`/);
  assert.equal(JSON.parse(run(['--client', 'cursor', '--command', '/opt/dalan']).stdout).mcpServers.dalan.command, '/opt/dalan', '--command still wins');
});

test('installed CLI setup stays installed even inside a program started by npm exec', () => {
  const home = scratch(), own = path.join(home, 'installed');
  fs.mkdirSync(own);
  fs.symlinkSync(bin, path.join(own, 'dalan'));
  for (const id of ['zed', 'claude-desktop']) {
    const printed = cli(home, ['setup', '--client', id], { PATH: `${own}${path.delimiter}${process.env.PATH}`, npm_command: 'exec' });
    assert.equal(printed.status, 0, printed.stderr);
    const entry = JSON.parse(printed.stdout)[requesterClientProfile(id).config.key[0]].dalan;
    assert.equal(entry.command, process.execPath, id);
    assert.deepEqual(entry.args, [bin, 'mcp', '--client', id]);
  }
});

test('under npx, a client that needs absolute paths gets npx by its path, which starts with a short PATH', () => {
  const home = scratch(), { bin: npxBin } = npxLayout(home, bin);
  // gh in a folder of the user's own: the entry replaces the client's PATH, so it must name that folder.
  const own = path.join(home, 'own-bin');
  fs.mkdirSync(own);
  fs.writeFileSync(path.join(own, 'gh'), '#!/bin/sh\n', { mode: 0o755 });
  const env = { ...fixtureEnv(home), PATH: [npxBin, own, process.env.PATH].join(path.delimiter), npm_command: 'exec' };
  // The package that npx starts, as a folder that already has it finds it: no registry and no cache.
  const here = path.join(home, 'here'), dalan = path.join(here, 'node_modules', '@tnunamak', 'dalan');
  fs.mkdirSync(path.join(here, 'node_modules', '.bin'), { recursive: true });
  fs.mkdirSync(dalan, { recursive: true });
  fs.writeFileSync(path.join(here, 'package.json'), JSON.stringify({ name: 'here', version: '1.0.0', dependencies: { '@tnunamak/dalan': '1.0.0' } }));
  fs.writeFileSync(path.join(dalan, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: '1.0.0', bin: { dalan: 'dalan.mjs' } }));
  fs.writeFileSync(path.join(dalan, 'dalan.mjs'), '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n', { mode: 0o755 });
  fs.symlinkSync('../@tnunamak/dalan/dalan.mjs', path.join(here, 'node_modules', '.bin', 'dalan'));
  for (const id of ['zed', 'claude-desktop']) {
    const written = spawnSync(process.execPath, ['--import', guard, path.join(npxBin, 'dalan'), 'setup', '--client', id, '--write'], { env, encoding: 'utf8', timeout: 20_000 });
    assert.equal(written.status, 0, written.stderr);
    const profile = requesterClientProfile(id), file = path.join(home, ...EXPECTED[id].file);
    const entry = JSON.parse(fs.readFileSync(file, 'utf8'))[profile.config.key[0]].dalan;
    assert.ok(path.isAbsolute(entry.command) && path.basename(entry.command) === 'npx', entry.command);
    assert.deepEqual(entry.args, ['-y', '@tnunamak/dalan', 'mcp', '--client', id]);
    assert.ok(entry.env.PATH.split(path.delimiter).includes(own), entry.env.PATH);
    assert.doesNotMatch(JSON.stringify(entry), /_npx|bin\/dalan\.mjs/, 'nothing that a cleaned cache takes away');
    const started = spawnSync(entry.command, entry.args, { cwd: here, env: { HOME: home, PATH: '/usr/bin:/bin', ...entry.env }, encoding: 'utf8', timeout: 20_000 });
    assert.equal(started.stdout.trim().split('\n').at(-1), JSON.stringify(['mcp', '--client', id]), started.stderr);
  }
  // Without an npx to name, setup says what to do and gives no entry.
  assert.throws(() => serverEntry(requesterClientProfile('zed'), { env: {}, npx: true, platform: 'win32' }), /Zed needs the absolute path .*npm install -g @tnunamak\/dalan.*dalan setup --client zed/);
  // Run from a checkout, the command to repeat is one that works.
  const checkout = cli(home, ['setup', '--client', 'codex-cli', '--write'], { ...fixtureEnv(home), PATH: '/usr/bin:/bin' });
  assert.ok(checkout.stderr.includes(`Run \`node '${fs.realpathSync(bin)}' setup --client codex-cli\``), checkout.stderr);
});

test('--write refuses a file it cannot merge and leaves it untouched', () => {
  const home = scratch();
  const env = fixtureEnv(home);
  const settings = path.join(home, '.config', 'zed', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  const cases = [
    ['{ // commented\n  "theme": 1 }\n', /not plain JSON/],
    ['{ this is not json', /not plain JSON/],
    ['[]', /not a JSON object/],
    ['{"context_servers": 3}', /"context_servers" is not an object/],
  ];
  for (const [text, message] of cases) {
    fs.writeFileSync(settings, text);
    const run = cli(home, ['setup', '--client', 'zed', '--write'], env);
    assert.notEqual(run.status, 0, text);
    assert.match(run.stderr, message);
    assert.equal(fs.readFileSync(settings, 'utf8'), text, 'the unreadable file is left as it was');
  }
  const broken = '{"context_servers":{"dalan":{"env":{"DALAN_HOME":not-a-json-value}}}}';
  fs.writeFileSync(settings, broken);
  const cannotReplace = cli(home, ['setup', '--client', 'zed', '--write', '--replace-existing'], env);
  assert.equal(cannotReplace.status, 1);
  assert.equal(cannotReplace.stdout, '');
  assert.equal(cannotReplace.stderr, `dalan: ${settings} is not plain JSON; add the entry by hand\n`);
  assert.equal(fs.readFileSync(settings, 'utf8'), broken);
  assert.equal(mergeClientConfig('', requesterClientProfile('zed'), { command: 'dalan' }).action, 'added', 'an empty file merges cleanly');
});

test('--write follows a symlinked settings file to its target and refuses a dangling link', () => {
  const home = scratch();
  const real = path.join(home, 'dotfiles', 'settings.json');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real, '{"theme":"dark"}\n');
  const link = path.join(home, 'settings.json');
  fs.symlinkSync(real, link);
  const lines = [];
  const result = runClientSetup({ argv: ['--client', 'zed', '--write', '--path', link], env: fixtureEnv(home), out: { write() {} }, say: line => lines.push(line) });
  assert.equal(result.action, 'added');
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the symlink itself is preserved');
  assert.equal(JSON.parse(fs.readFileSync(real, 'utf8')).theme, 'dark');
  assert.ok(JSON.parse(fs.readFileSync(real, 'utf8')).context_servers.dalan, 'entry landed in the symlink target');
  assert.match(lines.join('\n'), /Added the dalan entry to/);
  const dangling = path.join(home, 'dangling.json');
  fs.symlinkSync(path.join(home, 'nowhere.json'), dangling);
  assert.throws(
    () => runClientSetup({ argv: ['--client', 'zed', '--write', '--path', dangling], env: fixtureEnv(home), out: { write() {} }, say() {} }),
    /dangling symlink/,
  );
  assert.ok(fs.lstatSync(dangling).isSymbolicLink(), 'the dangling link is left alone');
  assert.equal(fs.existsSync(path.join(home, 'nowhere.json')), false, 'nothing is created at the dangling target');
});

test('compare-and-replace refuses when the file changed after the snapshot', () => {
  const home = scratch();
  const file = path.join(home, 'settings.json');
  fs.writeFileSync(file, '{"theme":"dark"}\n');
  const snapshot = snapshotConfigFile(file);
  fs.writeFileSync(file, '{"theme":"light"}\n');
  assert.throws(() => writeAtomically(file, '{"theme":"merged"}\n', snapshot), /changed while setup was running; nothing was written/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"theme":"light"}\n', "the client's newer save survives");
  const fresh = snapshotConfigFile(file);
  writeAtomically(file, '{"theme":"merged"}\n', fresh);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"theme":"merged"}\n', 'an unchanged file is replaced');
  const absent = path.join(home, 'absent.json');
  const absentSnapshot = snapshotConfigFile(absent);
  fs.writeFileSync(absent, '{"theme":"dark"}\n');
  assert.throws(() => writeAtomically(absent, '{}\n', absentSnapshot), /changed while setup was running/);
  assert.equal(fs.readFileSync(absent, 'utf8'), '{"theme":"dark"}\n', 'a file created meanwhile survives');
});

test('removing only a stale entry is reported as a removal, not a replacement', () => {
  const profile = requesterClientProfile('opencode');
  assert.deepEqual(profile.config.staleKey, ['mcp'], 'opencode moved its server list under mcp.servers');
  const entry = serverEntry(profile, { env: {} });
  const text = JSON.stringify({ mcp: { dalan: entry, servers: { dalan: entry, other: { command: 'other' } } } });
  const merged = mergeClientConfig(text, profile, entry);
  assert.equal(merged.action, 'removed-stale');
  assert.deepEqual(JSON.parse(merged.text), { mcp: { servers: { dalan: entry, other: { command: 'other' } } } });
  const home = scratch();
  const file = path.join(home, 'opencode.json');
  fs.writeFileSync(file, text);
  const lines = [];
  const result = runClientSetup({ argv: ['--client', 'opencode', '--write', '--path', file], env: fixtureEnv(home), out: { write() {} }, say: line => lines.push(line) });
  assert.equal(result.action, 'removed-stale');
  assert.match(lines.join('\n'), /Removed the old entry from/);
  assert.doesNotMatch(lines.join('\n'), /Replaced the dalan entry/);
});

test('TOML clients are print-only and --write says why', () => {
  const home = scratch();
  const config = path.join(home, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  const original = '# Fictional existing entry\n[mcp_servers.other]\ncommand = "other-fixture"\n';
  fs.writeFileSync(config, original);
  const run = cli(home, ['setup', '--client', 'codex-cli', '--write'], { ...fixtureEnv(home), CODEX_HOME: path.dirname(config) });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /TOML.*merge the printed entry by hand/);
  const forced = cli(home, ['setup', '--client', 'codex-cli', '--write', '--replace-existing'], { ...fixtureEnv(home), CODEX_HOME: path.dirname(config) });
  assert.equal(forced.status, 1);
  assert.match(forced.stderr, /TOML.*merge the printed entry by hand/);
  assert.equal(fs.readFileSync(config, 'utf8'), original);
  assert.throws(() => runClientSetup({ argv: ['--client', 'codex-cli', '--write'], env: { HOME: home }, out: { write() {} }, say() {} }), /TOML/);
});

// Wire behavior, in process: each row's `tasks` setting decides what the local server offers.
const modern = (capabilities, name) => ({
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': capabilities,
  ...(name ? { 'io.modelcontextprotocol/clientInfo': { name, version: '0' } } : {}),
});
const TASKS = { extensions: { 'io.modelcontextprotocol/tasks': {} } };
const frame = (clientProfile, method, params = {}) => handleFrame({ jsonrpc: '2.0', id: 1, method, params }, { clientProfile });
const names = reply => reply.result.tools.map(tool => tool.name);
const PLAIN = ['dalan_submit', 'dalan_wait', 'dalan_result', 'dalan_questions', 'dalan_answer', 'dalan_work_follow'];

test('a client row with tasks "off" uses ordinary tools whatever the request declares', async () => {
  for (const row of REQUESTER_CLIENTS.filter(client => client.tasks === 'off')) {
    const profile = requesterClientProfile(row.id);
    const init = await frame(profile, 'initialize', { protocolVersion: '2025-11-25', capabilities: { roots: {}, elicitation: {} }, clientInfo: { name: `fictional-${row.id}`, version: '0' } });
    assert.deepEqual(init.result.capabilities, { tools: {} }, row.id);
    assert.match(init.result.instructions, new RegExp(row.name.replace(/[()]/g, '.')));
    assert.match(init.result.instructions, /dalan_wait or dalan_result/);
    if (!row.shell) assert.match(init.result.instructions, /no shell/, `${row.id} says the agent has no terminal`);
    for (const params of [{}, { _meta: modern(TASKS) }, { _meta: modern({ elicitation: {}, sampling: {} }) }]) {
      const listed = names(await frame(profile, 'tools/list', params));
      for (const tool of PLAIN) assert.ok(listed.includes(tool), `${row.id} ${tool}`);
      assert.ok(!listed.includes('dalan_delegate'), `${row.id} hides dalan_delegate`);
    }
    const discovered = (await frame(profile, 'server/discover', { _meta: modern(TASKS) })).result;
    assert.ok(!JSON.stringify(discovered).includes('io.modelcontextprotocol/tasks'), `${row.id} discovery omits Tasks`);
    for (const [method, params] of [['tools/call', { name: 'dalan_delegate', arguments: {} }], ['tasks/get', { taskId: 'fixture' }],
      ['tools/call', { name: 'dalan_work_offer', arguments: { require_native_tasks: true } }]]) {
      const denied = await frame(profile, method, { _meta: modern(TASKS), ...params });
      assert.equal(denied.error.code, -32021, `${row.id} ${method}`);
      assert.match(denied.error.message, /dalan_submit.*dalan_result/);
    }
    for (const unavailable of ['resources/list', 'sampling/createMessage']) {
      assert.equal((await frame(profile, unavailable, { _meta: modern(TASKS) })).error.code, -32601, unavailable);
    }
  }
});

test('Codex CLI offers native Tasks only on a request that negotiates them', async () => {
  const profile = requesterClientProfile('codex-cli');
  const plain = { _meta: modern({ elicitation: {}, sampling: {}, experimental: { tasks: {} } }, 'codex-mcp-client') };
  const catalog = names(await frame(profile, 'tools/list', plain));
  for (const tool of PLAIN) assert.ok(catalog.includes(tool), tool);
  assert.ok(!catalog.includes('dalan_delegate'));
  assert.equal((await frame(profile, 'server/discover', plain)).result.capabilities?.extensions, undefined);
  assert.equal((await frame(profile, 'tools/call', { ...plain, name: 'dalan_delegate' })).error.code, -32021);
  const negotiated = { _meta: modern(TASKS) };
  assert.ok(names(await frame(profile, 'tools/list', negotiated)).includes('dalan_delegate'));
  assert.ok(Object.hasOwn((await frame(profile, 'server/discover', negotiated)).result.capabilities.extensions, 'io.modelcontextprotocol/tasks'));
  assert.match((await frame(profile, 'initialize', { protocolVersion: '2025-06-18', capabilities: { elicitation: {} }, clientInfo: { name: 'codex-mcp-client', version: '0' } })).result.instructions, /negotiate/);
});

test('with no profile, the client name a peer reports selects nothing', async () => {
  const meta = { _meta: modern(TASKS, 'cursor-vscode') };
  assert.ok(names(await frame(undefined, 'tools/list', meta)).includes('dalan_delegate'));
  // The name selects nothing either way: a client that did not declare Tasks is not offered dalan_delegate.
  assert.ok(!names(await frame(null, 'tools/list', { _meta: modern({}, 'opencode') })).includes('dalan_delegate'));
});

test('dalan mcp --client starts each profile and refuses an unknown one without writing to the wire', () => {
  const home = scratch();
  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fictional', version: '0' } } }) + '\n';
  for (const row of REQUESTER_CLIENTS) {
    const run = spawnSync(process.execPath, [bin, 'mcp', '--client', row.id], { env: { PATH: process.env.PATH, HOME: home, DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + home + '/bus', DALAN_HOME: '', DALAN_NO_FOLLOW: '1' }, input, encoding: 'utf8', timeout: 20_000 });
    assert.equal(run.status, 0, `${row.id}: ${run.stderr}`);
    assert.match(JSON.parse(run.stdout).result.instructions, /ordinary requester tools/);
  }
  for (const args of [['--client', 'unknown'], ['--client'], ['extra']]) {
    const run = spawnSync(process.execPath, [bin, 'mcp', ...args], { env: { PATH: process.env.PATH, HOME: home, DALAN_NO_FOLLOW: '1' }, input, encoding: 'utf8', timeout: 20_000 });
    assert.notEqual(run.status, 0, args.join(' '));
    assert.equal(run.stdout, '', 'a CLI error must not write on the wire');
  }
  assert.deepEqual(fs.readdirSync(home), [], 'starting a profile creates no local state');
});

// The docs are checked against the table so a changed row cannot leave a guide or the matrix saying something else.
const read = file => fs.readFileSync(path.join(repo, file), 'utf8');
const shellCell = row => (row.shell ? 'Yes' : 'No');
const taskCell = row => (row.tasks === 'off' ? 'No' : 'Only when a request negotiates them');
const limitCell = row => (row.toolLimit ? `${row.toolLimit.max} ${row.toolLimit.scope === 'per chat request' ? 'per chat request' : 'across all servers'}` : 'None known');

test('the client matrix page matches the capability table row for row', () => {
  const page = read('docs/clients/README.md');
  const rows = new Map([...page.matchAll(/^\| `([a-z-]+)` \| (.+) \|$/gm)].map(match => [match[1], match[2].split(' | ')]));
  assert.deepEqual([...rows.keys()].sort(), requesterClientIds().sort(), 'the page lists exactly the table rows');
  for (const row of REQUESTER_CLIENTS) {
    const [tasks, push, elicitation, shell, limit, config, guide] = rows.get(row.id);
    assert.equal(tasks, taskCell(row), `${row.id} Tasks cell`);
    assert.equal(push, row.push ? 'Yes' : 'No', `${row.id} push cell`);
    assert.equal(elicitation, row.elicitation ? 'Yes' : 'Not used', `${row.id} elicitation cell`);
    assert.equal(shell, shellCell(row), `${row.id} agent shell cell`);
    assert.equal(limit, limitCell(row), `${row.id} tool limit cell`);
    assert.ok(config.includes(row.config.format.toUpperCase()), `${row.id} format cell`);
    assert.ok(config.includes(`\`${row.config.key[0]}\``), `${row.id} key cell`);
    assert.ok(guide.includes(`(${row.doc})`), `${row.id} guide link`);
  }
});

test('every client has a guide that names its setup command, source and what it does not verify', () => {
  for (const row of REQUESTER_CLIENTS) {
    const guide = read(`docs/clients/${row.doc}`);
    assert.ok(guide.includes(`dalan setup --client ${row.id}`), `${row.doc} shows the setup command`);
    assert.match(guide, /Native MCP Tasks|native MCP Tasks|MCP Tasks/, `${row.doc} states the Tasks position`);
    assert.match(guide, /https:\/\//, `${row.doc} cites its sources`);
    assert.doesNotMatch(guide, /dalan client-config|DALAN_MCP_CLIENT_PROFILE/, `${row.doc} uses only the shared setup path`);
  }
  const readme = read('README.md');
  assert.ok(readme.includes('docs/clients/README.md'), 'the README front door links the client matrix');
  for (const row of REQUESTER_CLIENTS) assert.ok(read('docs/local-agent-mcp.md').includes(`clients/${row.doc}`), `${row.doc} is linked from the local MCP guide`);
});

test('setup writes the bridge home it finds: a trial home or a recorded service home, and an explicit home still wins', () => {
  const home = scratch();
  const trial = path.join(home, '.local/share/dalan-trial');
  fs.mkdirSync(trial, { recursive: true });
  fs.writeFileSync(path.join(trial, '.dalan-trial'), '');
  const env = fixtureEnv(home);
  // Every JSON client and the printed codex-cli TOML name the trial home, and stderr says which home that is.
  const gemini = cli(home, ['setup', '--client', 'gemini-cli', '--write'], env);
  assert.equal(gemini.status, 0, gemini.stderr);
  assert.match(gemini.stdout, /your trial bridge home /);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8')).mcpServers.dalan.env, { DALAN_TOOLS: 'short', DALAN_HOME: trial });
  assert.equal(cli(home, ['setup', '--client', 'opencode', '--write'], env).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), 'utf8')).mcp.servers.dalan.environment, { DALAN_TOOLS: 'short', DALAN_HOME: trial });
  const toml = cli(home, ['setup', '--client', 'codex-cli'], env).stdout;
  assert.match(toml, new RegExp(`^DALAN_HOME = ${JSON.stringify(trial).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  // A home recorded by `dalan service install` is preferred over the trial home; --home beats both.
  const service = path.join(home, 'service-home');
  fs.mkdirSync(path.join(service, '.config'), { recursive: true });
  fs.mkdirSync(path.join(home, '.config', 'dalan'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'dalan', 'home'), `${service}\n`);
  assert.equal(JSON.parse(cli(home, ['setup', '--client', 'cursor'], env).stdout).mcpServers.dalan.env.DALAN_HOME, service);
  assert.equal(JSON.parse(cli(home, ['setup', '--client', 'cursor', '--home', '/b/home'], env).stdout).mcpServers.dalan.env.DALAN_HOME, '/b/home');
  // With no bridge home anywhere the entry names none.
  const bare = scratch();
  assert.deepEqual(JSON.parse(cli(bare, ['setup', '--client', 'cursor'], fixtureEnv(bare)).stdout).mcpServers.dalan.env, { DALAN_TOOLS: 'short' });
});
