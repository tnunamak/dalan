// Client capability profiles for the local MCP clients of `dalan mcp`.
//
// Like the client-convenience catalog, this module is declarative and pure: it imports no auth code, opens no
// socket and reads no bridge state. A profile says what a client can do, so Dalan offers exactly that and
// degrades cleanly everywhere else: no native MCP Tasks means the plain submit tools, no push means
// dalan_wait, no elicitation means dalan_questions and dalan_answer, and no shell means the profile says
// which steps belong to a terminal the user operates. Adding or editing an entry changes what Dalan reports
// and prints; it never decides who gets a grant.
import os from 'node:os';
import path from 'node:path';

// The server name the config entry is registered under. It is a label, not authority.
export const SERVER_NAME = 'dalan';

const CLAUDE_DESKTOP = Object.freeze({
  id: 'claude-desktop',
  name: 'Claude Desktop',
  transport: 'stdio',
  configFileName: 'claude_desktop_config.json',
  // Per-platform locations of the config file. `~` is the user's home; on Windows `%APPDATA%` is resolved
  // from the environment with the standard AppData\Roaming fallback. Claude Desktop reads this file only at
  // startup, so an edit needs a full quit and restart.
  configPaths: Object.freeze({
    darwin: '~/Library/Application Support/Claude/claude_desktop_config.json',
    win32: '%APPDATA%\\Claude\\claude_desktop_config.json',
    linux: '~/.config/Claude/claude_desktop_config.json',
  }),
  // Every flag is false today: Claude Desktop launches stdio servers directly (no shell, no environment
  // expansion), the model sees only MCP tools (no host shell or file tools), the MCP tasks extension and
  // server-initiated elicitation are not implemented in the desktop app, and there are no subagents or
  // agent-to-agent messages. Each false must name its own plain-tool fallback, never a guess.
  capabilities: Object.freeze({
    nativeTasks: false, // MCP Tasks (dalan_delegate) are Claude Code 2.1.332+; use dalan_submit and dalan_wait.
    push: false, // nothing wakes an idle desktop client; poll with dalan_wait and dalan_result.
    elicitation: false, // server questions arrive as job state; use dalan_questions and dalan_answer.
    hostShell: false, // the agent has no terminal; installing Dalan and checking status are the user's shell steps.
    chaining: false, // no subagents; one conversation delegates one job at a time.
    messaging: false, // no agent-to-agent messages; results come back through dalan_wait and dalan_result.
  }),
  guidance: Object.freeze({
    delegation: 'Call dalan_submit, keep the request_id, then call dalan_wait until it reports a finished report, question or blocker. Read the report with dalan_result.',
    questions: 'When dalan_wait reports a waiting question, call dalan_questions, show the question to the person, send their reply with dalan_answer and wait again. A human-only question needs the operator action, not an answer.',
    terminal: 'Claude Desktop gives the agent no shell. Installing Dalan, checking dalan status and any dalan try home live in the user\'s own terminal; the agent must say which steps need a terminal instead of running them.',
    config: 'Edit claude_desktop_config.json only: an absolute command path, the "mcp" argument, and no shell syntax. Fully quit and restart Claude Desktop after saving.',
  }),
  evidence: Object.freeze({
    sourceUrl: 'https://modelcontextprotocol.io/quickstart/user',
    checkedAt: '2026-12-14',
    runtimeTested: false,
  }),
});

const PROFILES = Object.freeze({ [CLAUDE_DESKTOP.id]: CLAUDE_DESKTOP });

export function listProfiles() {
  return Object.values(PROFILES).map(profile => ({ id: profile.id, name: profile.name, transport: profile.transport }));
}

export function profileFor(id) {
  return typeof id === 'string' && Object.hasOwn(PROFILES, id) ? PROFILES[id] : null;
}

// Resolve a profile's config path for one platform. `~` uses HOME (or the real home); `%APPDATA%` uses
// APPDATA (or the standard AppData\Roaming child of home). An unknown platform is an error, never a guess.
export function configPathFor(profile, { platform = process.platform, env = {} } = {}) {
  const template = profile?.configPaths?.[platform];
  if (!template) throw new Error(`no config file location is known for ${profile?.id ?? 'this client'} on ${platform}`);
  const home = env.HOME || os.homedir();
  if (template.startsWith('~/') || template === '~') return path.join(home, template.slice(2));
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  return path.join(appData, template.slice('%APPDATA%'.length + 1).replace(/\\/g, path.sep).split(path.sep).filter(Boolean).join(path.sep));
}

// Build one stdio config entry. The command is always absolute because Claude Desktop starts it without a
// shell; env is included only when the caller supplies one, so a service setup stays env-free.
export function entryFor(profile, { command, args = [], env = null } = {}) {
  if (!profile) throw new Error('a client profile is required');
  if (typeof command !== 'string' || command.length === 0 || !path.isAbsolute(command)) throw new Error('the command must be an absolute path');
  const entry = { command, args: [...args] };
  if (env) entry.env = { ...env };
  return entry;
}

// The full config text for a single entry, for printing. It shows the "mcpServers" wrapper; the setup note
// tells the user to merge, not to replace the file.
export function configTextFor(entry, { name = SERVER_NAME } = {}) {
  return `${JSON.stringify({ mcpServers: { [name]: entry } }, null, 2)}\n`;
}

// Merge one entry into an existing config document without touching anything else. Missing or empty text is
// a fresh document; unreadable or invalid text is refused, never overwritten. Returns the new text and says
// whether the entry was added or replaced an existing one under the same name.
export function mergeConfigEntry(existingText, entry, { name = SERVER_NAME } = {}) {
  if (!entry || typeof entry !== 'object') throw new Error('a config entry is required');
  let doc = {};
  const text = typeof existingText === 'string' ? existingText.trim() : '';
  if (text) {
    try { doc = JSON.parse(text); } catch { throw new Error('the existing config is not valid JSON; fix it or move it aside first'); }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('the existing config is not a JSON object; fix it or move it aside first');
  }
  if (doc.mcpServers !== undefined && (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers))) {
    throw new Error('the existing config has no usable "mcpServers" object; fix it or move it aside first');
  }
  const servers = doc.mcpServers ?? {};
  const action = Object.hasOwn(servers, name) ? 'replaced' : 'added';
  const merged = { ...doc, mcpServers: { ...servers, [name]: entry } };
  return { text: `${JSON.stringify(merged, null, 2)}\n`, action };
}