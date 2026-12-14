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
import { mergeClientConfig, parseClientSetupArgs, runClientSetup } from '../src/requester-client-setup.mjs';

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
  env: { PATH: process.env.PATH, HOME: home, DALAN_HOME: '', DALAN_NO_FOLLOW: '1', ...extraEnv }, encoding: 'utf8', timeout: 20_000,
});
const fixtureEnv = home => ({ HOME: home, DALAN_HOME: '' });

const EXPECTED = {
  'gemini-cli': { tasks: 'off', file: ['.gemini', 'settings.json'], key: ['mcpServers'] },
  'codex-cli': { tasks: 'negotiated', file: ['.codex', 'config.toml'], key: ['mcp_servers'], format: 'toml' },
  cursor: { tasks: 'off', file: ['.cursor', 'mcp.json'], key: ['mcpServers'] },
  'vscode-copilot': { tasks: 'off', file: ['.copilot', 'mcp-config.json'], key: ['mcpServers'], limit: 128 },
  zed: { tasks: 'off', file: ['.config', 'zed', 'settings.json'], key: ['context_servers'] },
  'claude-desktop': { tasks: 'off', file: ['.config', 'Claude', 'claude_desktop_config.json'], key: ['mcpServers'], shell: false },
  windsurf: { tasks: 'off', file: ['.codeium', 'windsurf', 'mcp_config.json'], key: ['mcpServers'], limit: 100 },
  opencode: { tasks: 'off', file: ['.config', 'opencode', 'opencode.json'], key: ['mcp'] },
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
  assert.deepEqual(entry('cursor'), { command: 'dalan', args: ['mcp', '--client', 'cursor'] });
  assert.deepEqual(entry('vscode-copilot'), { type: 'stdio', command: 'dalan', args: ['mcp', '--client', 'vscode-copilot'], tools: ['*'] });
  assert.deepEqual(entry('opencode'), { type: 'local', command: ['dalan', 'mcp', '--client', 'opencode'], enabled: true, timeout: 305000 });
  assert.deepEqual(entry('codex-cli'), { command: 'dalan', args: ['mcp', '--client', 'codex-cli'], tool_timeout_sec: 340 });
  const homed = serverEntry(requesterClientProfile('opencode'), { env: {}, home: '/b/home', command: '/usr/bin/dalan' });
  assert.deepEqual(homed.command, ['/usr/bin/dalan', 'mcp', '--client', 'opencode']);
  assert.deepEqual(homed.environment, { DALAN_HOME: '/b/home' });
  assert.deepEqual(serverEntry(requesterClientProfile('zed'), { env: { DALAN_HOME: '/e/home' }, command: '/usr/bin/dalan' }),
    { command: '/usr/bin/dalan', args: ['mcp', '--client', 'zed'], env: { DALAN_HOME: '/e/home' } });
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
      assert.match(printed.stdout, /^# .*different.*name/im);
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
    type: 'stdio', command: bin, args: ['mcp', '--client', 'vscode-copilot'], env: { DALAN_HOME: bridge }, tools: ['*'],
  });
  assert.equal(fs.existsSync(bridge), false, 'printing must not initialize a bridge');
  const fromEnv = JSON.parse(cli(home, ['setup', '--client', 'cursor'], { DALAN_HOME: bridge }).stdout);
  assert.deepEqual(fromEnv.mcpServers.dalan.env, { DALAN_HOME: bridge });
  const toml = cli(home, ['setup', '--client', 'codex-cli', '--home', bridge]).stdout;
  assert.match(toml, /^\[mcp_servers\.dalan\.env\]$/m);
  assert.match(toml, new RegExp(`^DALAN_HOME = ${JSON.stringify(bridge).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
});

test('option errors fail before any output, file or connection', () => {
  const home = scratch();
  const bad = [
    ['--client', 'unknown'], ['--client'], ['--client', 'zed', '--client', 'zed'], ['--client', 'zed', '--route', 'fixture'],
    ['--client', 'zed', '--cancel', 'fixture'], ['--client', 'zed', '--path', path.join(home, 'x.json')],
    ['--client', 'zed', '--command', 'relative/dalan'], ['--client', 'zed', '--home', '~/bridge'],
    ['--client', 'zed', '--home', '/h/${HOME}'], ['--client', 'zed', '--write', '--bogus'],
  ];
  for (const args of bad) {
    const run = cli(home, ['setup', ...args]);
    assert.notEqual(run.status, 0, args.join(' '));
    assert.notEqual(run.status, 89, `${args.join(' ')} must not try a connection`);
    assert.equal(run.stdout, '');
  }
  assert.deepEqual(fs.readdirSync(home), []);
  assert.throws(() => parseClientSetupArgs(['--client', 'zed', '--write=1']), /takes no value/);
});

test('--write merges only the dalan entry, keeps everything else and is idempotent', () => {
  for (const row of REQUESTER_CLIENTS.filter(client => client.config.format === 'json')) {
    const home = scratch();
    const file = configFilePath(row, { env: { HOME: home }, platform: 'linux' });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const other = { command: 'fictional-other' };
    const before = { theme: 'dark', [row.config.key[0]]: { other } };
    if (row.config.key.length > 1) throw new Error('table has a nested key path; extend this fixture');
    fs.writeFileSync(file, JSON.stringify(before, null, 2), { mode: 0o640 });
    const first = cli(home, ['setup', '--client', row.id, '--write'], fixtureEnv(home));
    assert.equal(first.status, 0, `${row.id}: ${first.stderr}`);
    assert.match(first.stdout, /Added the dalan entry to/);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(written.theme, 'dark', 'other settings survive');
    assert.deepEqual(written[row.config.key[0]].other, other, 'other servers survive');
    assert.deepEqual(written[row.config.key[0]].dalan, serverEntry(row, { env: {} }));
    assert.equal(fs.statSync(file).mode & 0o777, 0o640, 'an existing file keeps its permissions');
    const bytes = fs.readFileSync(file);
    const second = cli(home, ['setup', '--client', row.id, '--write'], fixtureEnv(home));
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /Already up to date/);
    assert.deepEqual(fs.readFileSync(file), bytes, 'a second run changes nothing');
    const moved = cli(home, ['setup', '--client', row.id, '--write', '--home', path.join(home, 'h2')], fixtureEnv(home));
    assert.match(moved.stdout, /Replaced the dalan entry in/);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))[row.config.key[0]]).sort(), ['dalan', 'other']);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp')), [], 'no temporary file is left');
  }
});

test('--write creates the file for a fresh home and honors --path', () => {
  const home = scratch();
  const created = cli(home, ['setup', '--client', 'windsurf', '--write'], fixtureEnv(home));
  assert.equal(created.status, 0, created.stderr);
  const file = path.join(home, '.codeium', 'windsurf', 'mcp_config.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { mcpServers: { dalan: { command: 'dalan', args: ['mcp', '--client', 'windsurf'] } } });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const elsewhere = path.join(home, 'custom', 'mcp.json');
  assert.equal(cli(home, ['setup', '--client', 'opencode', '--write', '--path', elsewhere], fixtureEnv(home)).status, 0);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(elsewhere, 'utf8')).mcp), ['dalan']);
  assert.equal(fs.existsSync(path.join(home, '.config', 'opencode', 'opencode.json')), false, '--path replaces the default file');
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
  assert.equal(mergeClientConfig('', requesterClientProfile('zed'), { command: 'dalan' }).action, 'added', 'an empty file merges cleanly');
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
  assert.ok(names(await frame(null, 'tools/list', { _meta: modern({}, 'opencode') })).includes('dalan_delegate'));
});

test('dalan mcp --client starts each profile and refuses an unknown one without writing to the wire', () => {
  const home = scratch();
  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fictional', version: '0' } } }) + '\n';
  for (const row of REQUESTER_CLIENTS) {
    const run = spawnSync(process.execPath, [bin, 'mcp', '--client', row.id], { env: { PATH: process.env.PATH, HOME: home, DALAN_HOME: '', DALAN_NO_FOLLOW: '1' }, input, encoding: 'utf8', timeout: 20_000 });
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
const limitCell = row => (row.toolLimit ? `${row.toolLimit.max} ${row.toolLimit.scope === 'per chat request' ? 'per chat request' : 'across all servers'}` : 'None verified');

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
