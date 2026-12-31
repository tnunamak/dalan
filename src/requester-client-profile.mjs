import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownPathFolders } from './cli-name.mjs';
import { TOOLS_ENV } from './mcp-short-list.mjs';

// The one capability table for local requester clients: agents that run `dalan mcp` on the bridge computer.
//
// Each row says what the client gets (native Tasks, push, elicitation, tool-count limit) and where and how its
// MCP configuration is stored. `dalan setup --client ID` prints or merges the entry, `dalan mcp --client ID`
// applies the row's wire behavior, and docs/clients/ is checked against this table by a test.
//
// A row is an operator-selected presentation choice. It is never an identity assertion, an OAuth rule or a grant:
// the client name a peer reports on the wire selects nothing, and authorization stays with the bridge.
// A client without a row still works through plain `dalan mcp` and negotiates from the frames it sends.
//
// Fields
//   tasks         'off'        never offer dalan_delegate or the Tasks capability; use dalan_submit, then wait.
//                 'negotiated' offer them only on a request that itself declares the 2026-07-28 Tasks extension.
//   push          true when Dalan can deliver a completion to the client unprompted. No local client has it today;
//                 results arrive through dalan_wait or dalan_result with the saved request ID.
//   elicitation   true when Dalan relies on the client's MCP elicitation. False means worker questions go through
//                 dalan_questions and dalan_answer, whatever the client itself supports.
//   toolLimit     the client's documented ceiling on tools it will load, or null when none was verified.
//   shell         false when the agent inside the client has no terminal, so installing Dalan, choosing a bridge home and
//                 checking status are steps the person runs. Default true.
//   launch        'path'     the entry runs `dalan`, or npx when setup itself runs under npx, and relies on the client's
//                            PATH (override with `--command`).
//                 'absolute' the client starts the command without a shell or a useful PATH, so the entry names this
//                 Node and this Dalan launcher by absolute path (override with `--command`). When setup runs under npx, that
//                 launcher is in npx's cache, which can be cleaned at any time: the entry names npx by absolute path instead.
//   config        where the entry goes: `format` json|toml, `key` the object path that holds the servers, `file`
//                 the user-level file, and `entry` the builder for the Dalan server value.
//   reload        words that end the sentence "Restart NAME to load it", for a client that needs more than that.
//   source        the primary documentation the row was checked against, with its check date.

const DEFAULT_COMMAND = 'dalan';
// For a person who runs Dalan with npx: npx leaves no `dalan` on PATH, so the client starts it the same way. -y: nobody can
// answer npx's question there.
const SYSTEM_PATH = ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
const NPX_COMMAND = { command: 'npx', args: ['-y', '@tnunamak/dalan'] };
// What a new entry asks of `dalan mcp`: the short tool list. An older Dalan ignores it, which an option would not be.
const entryEnv = home => ({ [TOOLS_ENV]: 'short', ...(home ? { DALAN_HOME: home } : {}) });
const dalanLauncher = fileURLToPath(new URL('../bin/dalan.mjs', import.meta.url));
const WAIT_SECONDS = 300;

const homeDir = env => (typeof env.HOME === 'string' && env.HOME.trim() ? env.HOME.trim() : os.homedir());
const xdgConfig = env => (typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()) || path.join(homeDir(env), '.config');
const underHome = (...parts) => ({ env }) => path.join(homeDir(env), ...parts);

// The usual stdio entry: command, args and an optional env object.
const stdioEntry = extra => ({ command, args, home }) => ({
  ...extra, command, args: [...args], env: entryEnv(home),
});

const row = spec => Object.freeze({
  push: false, elicitation: false, shell: true, launch: 'path', toolLimit: null, runtimeTested: false, ...spec,
});

export const REQUESTER_CLIENTS = Object.freeze([
  row({
    id: 'gemini-cli', name: 'Gemini CLI', tasks: 'off', doc: 'gemini-cli.md',
    toolLimit: null,
    config: { format: 'json', key: ['mcpServers'], file: underHome('.gemini', 'settings.json'), entry: stdioEntry({}) },
    source: { url: 'https://geminicli.com/docs/tools/mcp-server/', checkedAt: '2026-12-14' },
  }),
  row({
    id: 'codex-cli', name: 'OpenAI Codex CLI', tasks: 'negotiated', doc: 'codex-cli.md',
    toolTimeoutSec: 340,
    config: {
      format: 'toml', key: ['mcp_servers'],
      file: ({ env }) => path.join((typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim()) || path.join(homeDir(env), '.codex'), 'config.toml'),
      entry: ({ command, args, home }) => ({ command, args: [...args], tool_timeout_sec: 340, env_vars: ['CODEX_HOME', 'DALAN_WORKER_RUN', 'T3CODE_THREAD_ID'], env: entryEnv(home) }),
    },
    source: { url: 'https://learn.chatgpt.com/docs/extend/mcp?surface=cli', checkedAt: '2026-12-14' },
  }),
  row({
    id: 'cursor', name: 'Cursor', tasks: 'off', doc: 'cursor.md',
    config: { format: 'json', key: ['mcpServers'], file: underHome('.cursor', 'mcp.json'), entry: stdioEntry({}) },
    source: { url: 'https://cursor.com/guides/coding-agent-mcp', checkedAt: '2026-12-14' },
  }),
  row({
    id: 'vscode-copilot', name: 'VS Code with GitHub Copilot', tasks: 'off', doc: 'vscode-copilot.md',
    // The packaged `@dalan` agent in the user's agents folder (integrations/harnesses/copilot).
    agentFile: ({ env }) => path.join((typeof env.COPILOT_HOME === 'string' && env.COPILOT_HOME.trim()) || path.join(homeDir(env), '.copilot'), 'agents', 'dalan.agent.md'),
    // VS Code documents 128 tools per chat request; the active harness and tool configuration decide availability.
    toolLimit: { max: 128, scope: 'per chat request' },
    config: {
      format: 'json', key: ['mcpServers'],
      file: ({ env }) => path.join((typeof env.COPILOT_HOME === 'string' && env.COPILOT_HOME.trim()) || path.join(homeDir(env), '.copilot'), 'mcp-config.json'),
      entry: stdioEntry({ type: 'stdio' }),
      // The native Copilot harness enables a server's tools by pattern.
      entryDefaults: { tools: ['*'] },
    },
    source: { url: 'https://code.visualstudio.com/docs/agents/reference/mcp-configuration', checkedAt: '2026-12-14' },
  }),
  row({
    id: 'zed', name: 'Zed', tasks: 'off', doc: 'zed.md',
    // A GUI-built Zed often cannot see the folder npm installs into.
    launch: 'absolute',
    config: {
      format: 'json', key: ['context_servers'],
      // Zed reads settings.json as JSON with comments; setup refuses a file it cannot parse as plain JSON.
      file: ({ env, platform }) => (platform === 'win32'
        ? path.join(env.APPDATA ?? path.join(homeDir(env), 'AppData', 'Roaming'), 'Zed', 'settings.json')
        : path.join(homeDir(env), '.config', 'zed', 'settings.json')),
      entry: stdioEntry({}),
    },
    source: { url: 'https://zed.dev/docs/ai/mcp', checkedAt: '2026-12-14' },
  }),
  row({
    id: 'windsurf', name: 'Windsurf (Cascade)', tasks: 'off', doc: 'windsurf.md',
    // Cascade loads at most 100 tools in total across all configured servers.
    toolLimit: { max: 100, scope: 'across all configured servers' },
    // Newer builds also read a Cortex-managed ~/.config/devin/mcp_config.json; `--path FILE` covers either.
    config: { format: 'json', key: ['mcpServers'], file: underHome('.codeium', 'windsurf', 'mcp_config.json'), entry: stdioEntry({}) },
    source: { url: 'https://docs.windsurf.com/windsurf/cascade/mcp', checkedAt: '2026-12-14' },
  }),
  row({
    id: 'claude-desktop', name: 'Claude Desktop', tasks: 'off', doc: 'claude-desktop.md',
    // Claude Desktop starts stdio servers directly: no shell, no `~` or `$HOME` expansion, no PATH lookup. It reads the
    // file only at startup, so an edit needs a full quit and restart. Native Tasks and elicitation are Claude Code
    // features; the desktop app gives its agent MCP tools only, with no terminal.
    shell: false, launch: 'absolute',
    config: {
      format: 'json', key: ['mcpServers'],
      // The Linux location is community-managed and not in Anthropic's official documentation.
      file: ({ env, platform }) => (platform === 'darwin'
        ? path.join(homeDir(env), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
        : platform === 'win32'
          ? path.join(env.APPDATA ?? path.join(homeDir(env), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
          : path.join(homeDir(env), '.config', 'Claude', 'claude_desktop_config.json')),
      entry: stdioEntry({}),
    },
    source: { url: 'https://modelcontextprotocol.io/quickstart/user', checkedAt: '2026-12-14' },
  }),
  row({
    id: 'opencode', name: 'OpenCode', tasks: 'off', doc: 'opencode.md',
    // The packaged `@dalan` agent (integrations/harnesses/opencode).
    agentFile: ({ env }) => path.join(xdgConfig(env), 'opencode', 'agents', 'dalan.md'),
    toolTimeoutSec: WAIT_SECONDS + 5,
    // OpenCode 2 reads its settings in a background program that goes on when its window closes.
    reload: ' (OpenCode 2 also keeps running in the background: run "opencode service restart")',
    config: {
      // v2.5 reads servers from mcp.servers.<name>; the schema marks the older direct mcp.<name> shape deprecated
      // (https://opencode.ai/config.json), so setup also removes a stale mcp.dalan it wrote earlier.
      format: 'json', key: ['mcp', 'servers'], staleKey: ['mcp'], file: ({ env }) => path.join(xdgConfig(env), 'opencode', 'opencode.json'),
      // OpenCode takes one command array, an enable flag and a timeout in milliseconds.
      entry: ({ command, args, home }) => ({
        type: 'local', command: [command, ...args], enabled: true, timeout: (WAIT_SECONDS + 5) * 1000,
        environment: entryEnv(home),
      }),
    },
    source: { url: 'https://opencode.ai/docs/mcp-servers/', checkedAt: '2026-12-14' },
  }),
]);

const byId = new Map(REQUESTER_CLIENTS.map(client => [client.id, client]));
export const requesterClientIds = () => REQUESTER_CLIENTS.map(client => client.id);

export function requesterClientProfile(id) {
  const profile = byId.get(id);
  if (!profile) throw new Error('Unknown requester client profile; supported: ' + requesterClientIds().join(', '));
  return Object.freeze({ ...profile, instructions: instructionsFor(profile) });
}

function instructionsFor(profile) {
  const tasks = profile.tasks === 'negotiated'
    ? ' Native Tasks are offered only on a request that negotiates them.' : '';
  const shell = profile.shell ? '' : ' The agent has no shell: name the steps that need a terminal instead of running them.';
  const notice = profile.id === 'codex-cli' && !process.env.DALAN_WORKER_RUN ? ' Only the main session can call dalan_wait with call_me_back true to check whether the session can receive a message. If unavailable, wait without it.' : profile.id === 'opencode' ? ' If this session is identified and waking is on, Dalan can notify it with opencode run.' : ' No completion push is configured.';
  return `${profile.name} uses ordinary requester tools. Save the returned request_id. Use dalan_wait or dalan_result to check for completion; reopen the same Dalan home and reuse that ID if the session ends. Use dalan_questions and dalan_answer for clarification.${notice}${tasks}${shell}`;
}

// A literal absolute path with no interpolation or control characters. Clients such as VS Code expand `${...}`.
export function literalAbsolutePath(value) {
  return typeof value === 'string' && value.length <= 4096 && path.isAbsolute(value)
    && !value.includes('${') && !/[\u0000-\u001f\u007f]/u.test(value);
}

// npx by absolute path, for a client that starts it with a short PATH. npx, and Dalan after it, are scripts that look up `node` on
// PATH, so the entry carries a PATH that starts with this Node's folder. Without an npx to name, no entry is better than one that breaks.
function absoluteNpx(profile, env, platform, tail) {
  const nodeFolder = path.dirname(process.execPath);
  const runs = file => { try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; } };
  const command = platform === 'win32' ? undefined
    : [nodeFolder, ...ownPathFolders(env)].map(dir => path.join(dir, NPX_COMMAND.command)).find(file => literalAbsolutePath(file) && runs(file));
  if (!command || !literalAbsolutePath(nodeFolder) || nodeFolder.includes(path.delimiter))
    throw new Error(`${profile.name} needs the absolute path of a program that stays in place, and setup found no npx that it can name. Install Dalan with "npm install -g @tnunamak/dalan", then run: dalan setup --client ${profile.id}`);
  // Dalan runs git and gh; the client's own PATH may hold them, but this entry replaces it.
  const tools = ['git', 'gh'].map(name => ownPathFolders(env).find(dir => literalAbsolutePath(dir) && runs(path.join(dir, name)))).filter(Boolean);
  return { command, args: [...NPX_COMMAND.args, ...tail], path: [...new Set([nodeFolder, ...tools, ...SYSTEM_PATH])].join(path.delimiter) };
}

// The Dalan server value for one client. `command` and `home` come from `--command` and `--home`. Without them the
// command is `dalan`, or npx with `npx: true` (for a `launch: 'absolute'` row: this Node and launcher, or npx, by absolute path), and
// the home is the caller's DALAN_HOME, made absolute.
export function serverEntry(profile, { env = process.env, command, home, npx = false, platform = process.platform } = {}) {
  let launchHome = home, source = '--home';
  if (launchHome === undefined && env.DALAN_HOME) { launchHome = path.resolve(env.DALAN_HOME); source = 'DALAN_HOME'; }
  // Every source of the home is checked the same way: a passed or detected home is written into the client config too.
  if (launchHome !== undefined && !literalAbsolutePath(launchHome))
    throw new Error(`${source} ${JSON.stringify(String(launchHome).slice(0, 80))} needs a literal absolute path; set DALAN_HOME to a plain absolute path or pass --home ABSOLUTE_BRIDGE_HOME`);
  const tail = ['mcp', '--client', profile.id];
  const launch = command !== undefined ? { command, args: tail }
    : profile.launch === 'path' ? npx ? { command: NPX_COMMAND.command, args: [...NPX_COMMAND.args, ...tail] } : { command: DEFAULT_COMMAND, args: tail }
    : npx ? absoluteNpx(profile, env, platform, tail) : { command: process.execPath, args: [dalanLauncher, ...tail] };
  const entry = profile.config.entry({ ...launch, home: launchHome });
  if (launch.path) entry.env = { ...entry.env, PATH: launch.path };
  return profile.config.entryDefaults ? { ...entry, ...structuredClone(profile.config.entryDefaults) } : entry;
}

// Where the client keeps its user-level configuration.
export function configFilePath(profile, { env = process.env, platform = process.platform } = {}) {
  return profile.config.file({ env, platform });
}

// The setup fragment: the entry nested under the client's key path, e.g. {"mcpServers":{"dalan":{...}}}.
export function configFragment(profile, entry) {
  return profile.config.key.reduceRight((inner, key) => ({ [key]: inner }), { dalan: entry });
}

const tomlString = value => JSON.stringify(String(value));
const tomlKey = key => (/^[A-Za-z0-9_-]+$/u.test(key) ? key : tomlString(key));

// TOML text for the one client that stores servers in TOML. Only the shapes this table produces are supported.
export function renderTomlFragment(profile, entry) {
  const header = [...profile.config.key, 'dalan'].map(tomlKey).join('.');
  const lines = [
    '# Copy these tables into your Codex config.toml. Nothing has been written.',
    '# This gives Codex the tools. To let it hand out work by itself, use the plugin instead: dalan service plugins on',
    '# If dalan is already configured, merge the settings or choose a different server name.',
    ...(entry.command === DEFAULT_COMMAND ? ['# Replace "dalan" with its absolute executable path if Codex cannot find it.'] : []),
    `[${header}]`,
  ];
  for (const [name, value] of Object.entries(entry)) {
    if (name === 'env') continue;
    lines.push(`${tomlKey(name)} = ${Array.isArray(value) ? `[${value.map(tomlString).join(', ')}]` : typeof value === 'number' ? value : tomlString(value)}`);
  }
  lines.push('', `[${header}.env]`);
  for (const [name, value] of Object.entries(entry.env)) lines.push(`${tomlKey(name)} = ${tomlString(value)}`);
  if (!entry.env.DALAN_HOME) lines.push('# For a trial or manual bridge, select the exact running home:', '# DALAN_HOME = "/absolute/path/to/the-running-bridge-home"');
  return lines.join('\n') + '\n';
}

// What `dalan setup --client ID` prints on standard output: the paste-ready fragment and nothing else.
export function renderFragment(profile, entry) {
  return profile.config.format === 'toml'
    ? renderTomlFragment(profile, entry)
    : JSON.stringify(configFragment(profile, entry), null, 2) + '\n';
}
