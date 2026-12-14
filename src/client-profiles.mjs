// Client capability profiles for MCP clients that run `dalan mcp` on the user's computer.
//
// This module is pure data and presentation, like client-convenience.mjs. It imports no auth
// code, opens no files and decides nothing at run time: the MCP server negotiates every call
// from the frames the client actually sends (src/mcp-stdio.mjs), and a profile only records
// what a named client supports so setup prints the right entry and docs can state what each
// client gets. A client that is not listed here still works: it negotiates like the `generic`
// profile. Adding or editing a row changes labels and setup output, and nothing else.
//
// The feature vocabulary answers the questions the brief asks about every client:
//   tasks       native MCP Tasks (io.modelcontextprotocol/tasks); without it, delegation uses
//               the plain dalan_submit tool and the server refuses dalan_delegate.
//   push        the client is told a job finished without asking; without it, the agent calls
//               dalan_wait, which holds up to 300 seconds and can be called again.
//   elicitation the server can ask the user questions through the protocol; without it, the
//               agent shows questions with dalan_questions and answers with dalan_answer.
import { homedir } from 'node:os';
import path from 'node:path';

const ZED_SOURCE = 'https://zed.dev/docs/ai/mcp';

const PROFILES = Object.freeze({
  'claude-code': Object.freeze({
    id: 'claude-code', name: 'Claude Code',
    tasks: true, push: true, elicitation: true,
    configHint: 'Register with `claude mcp add --scope user dalan -- "$(command -v dalan)" mcp` (see docs/local-agent-mcp.md).',
    source: 'https://code.claude.com/docs/en/mcp',
  }),
  codex: Object.freeze({
    id: 'codex', name: 'Codex CLI',
    tasks: false, push: false, elicitation: false,
    configHint: 'Add the [mcp_servers.dalan] block to ~/.codex/config.toml (see docs/local-agent-mcp.md).',
    source: 'https://learn.chatgpt.com/docs/models#connect-to-an-mcp-server',
  }),
  zed: Object.freeze({
    id: 'zed', name: 'Zed',
    tasks: false, push: false, elicitation: false,
    configHint: 'Add the dalan entry under "context_servers" in the Zed settings file; `dalan setup --client zed` prints or writes it.',
    source: ZED_SOURCE,
  }),
  generic: Object.freeze({
    id: 'generic', name: 'Any MCP client',
    tasks: null, push: null, elicitation: null,
    configHint: 'Register `dalan mcp` as a stdio server. Every feature follows what the client declares in its frames.',
    source: 'docs/local-agent-mcp.md',
  }),
});

const deepFreeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
};

// The exact profile row, frozen, or null for an unknown id. Matching is exact and case sensitive;
// callers that accept user text should normalise it first.
export function profileFor(id) {
  return Object.hasOwn(PROFILES, id) ? PROFILES[id] : null;
}

// One frozen summary per known client, in table order. `generic` is always last.
export function listProfiles() {
  return Object.values(PROFILES).map(profile => ({ id: profile.id, name: profile.name, tasks: profile.tasks, push: profile.push, elicitation: profile.elicitation }));
}

// The Zed "context_servers" value for Dalan. Zed starts a local server from `command` with
// `args` and an optional `env` object; a GUI app may not see the folder npm installs into, so
// setup passes the absolute Node executable and the absolute path of bin/dalan.mjs.
export function zedSettingsEntry({ command = 'dalan', args = ['mcp'], env = {} } = {}) {
  if (typeof command !== 'string' || command.length === 0) throw new Error('the Zed entry needs a command');
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw new Error('the Zed entry needs string args');
  if (!env || typeof env !== 'object' || Array.isArray(env)) throw new Error('the Zed entry env must be an object');
  return deepFreeze({ command, args: [...args], env: { ...env } });
}

// The paste-ready settings block for one server id. Pure text; the caller shows it to the user.
export function renderZedSettings(id, entry) {
  if (typeof id !== 'string' || !/^[\w.-]{1,64}$/.test(id)) throw new Error('invalid server id');
  return JSON.stringify({ context_servers: { [id]: entry } }, null, 2);
}

// Merge one server into an existing Zed settings file without touching anything else. Every
// other top-level key and every other context server survives; only this id is replaced.
// Returns {ok:true,text,replaced} or {ok:false,error}; the caller decides whether to write.
export function mergeZedSettings(existingText, { id = 'dalan', entry } = {}) {
  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  let settings = {};
  const text = String(existingText ?? '').trim();
  if (text) {
    try { settings = JSON.parse(text); }
    catch (error) { return { ok: false, error: `the settings file is not plain JSON (${error.message}); add the entry by hand` }; }
    if (!isObject(settings)) return { ok: false, error: 'the settings file is not a JSON object; add the entry by hand' };
  }
  const servers = settings.context_servers;
  if (servers !== undefined && !isObject(servers)) return { ok: false, error: '"context_servers" is not an object; add the entry by hand' };
  const replaced = servers !== undefined && Object.hasOwn(servers, id);
  const next = { ...settings, context_servers: { ...(servers ?? {}), [id]: structuredClone(entry) } };
  return { ok: true, text: `${JSON.stringify(next, null, 2)}\n`, replaced };
}

// Where Zed keeps its settings file: %APPDATA%/Zed on Windows, ~/.config/zed elsewhere.
// `env` and `platform` are injectable so tests never read the real home.
export function zedSettingsPath({ env = process.env, platform = process.platform } = {}) {
  if (platform === 'win32') {
    const appData = env.APPDATA ?? path.join(env.HOME ?? homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Zed', 'settings.json');
  }
  return path.join(env.HOME ?? homedir(), '.config', 'zed', 'settings.json');
}