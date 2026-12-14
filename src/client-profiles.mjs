// Capability profiles for the MCP clients that can run `dalan mcp` on this computer. One entry per client says what that
// client supports, so Dalan offers exactly what the client can use and degrades cleanly where it cannot: a client without
// native MCP Tasks delegates with `dalan_submit` and follows the job with `dalan_wait` instead of `dalan_delegate`; a
// client without elicitation answers worker questions with `dalan_questions` and `dalan_answer`. The table is data, like
// client-conveniences.json: adding a client adds an entry and changes no code path. `toolLimit` is the client's ceiling on
// tools loaded from all configured servers at once, shared across servers, so a large entry here can push another server's
// tools out. Evidence dates record when the client's documented behavior was last checked, not when this file changed.
import os from 'node:os';
import path from 'node:path';

// The Windsurf editor's Cascade agent. Its documented config file holds an `mcpServers` map of stdio servers
// (`command`, `args`, `env`); remote servers use `serverUrl`/`url` with `headers`, which Dalan does not need locally.
// Cascade exposes ordinary MCP tools only: no MCP Tasks extension, no elicitation and no push notifications, so every
// delegated job is followed by waiting. Cascade loads at most 100 tools in total across all configured servers.
const WINDSURF = Object.freeze({
  id: 'windsurf',
  name: 'Windsurf (Cascade)',
  serverKey: 'dalan',
  config: Object.freeze({
    fileLabel: 'mcp_config.json',
    // Classic Windsurf editor location. Newer builds also read a Cortex-managed
    // ~/.config/devin/mcp_config.json; `dalan client-config --path` covers either.
    filePath: home => path.join(home, '.codeium', 'windsurf', 'mcp_config.json'),
    wrapperKey: 'mcpServers',
  }),
  features: Object.freeze({ nativeTasks: false, elicitation: false, push: false }),
  toolLimit: 100,
  evidence: Object.freeze({
    sourceUrl: 'https://docs.windsurf.com/windsurf/cascade/mcp',
    checkedAt: '2026-12-14',
  }),
});

export const CLIENT_PROFILES = Object.freeze([WINDSURF]);

export function profileFor(id) {
  return CLIENT_PROFILES.find(profile => profile.id === String(id ?? '').toLowerCase()) ?? null;
}

// The mcpServers value that registers this Dalan package with the client. A service made by
// `dalan service install` needs no environment; a trial bridge needs its home, passed as `env`.
export function serverEntry({ command = 'dalan', args = ['mcp'], env = null } = {}) {
  const entry = { command, args: [...args] };
  if (env && Object.keys(env).length) entry.env = { ...env };
  return entry;
}

// Plain-text capability lines for a setup screen, in the same spirit as approvalFacts: what the client
// gets, and exactly which Dalan tools replace the features it lacks.
export function capabilityFacts(profile) {
  const facts = [
    ['Client', profile.name],
    ['Delegation', profile.features.nativeTasks
      ? 'native MCP Tasks: dalan_delegate, followed by tasks/get'
      : 'no native MCP Tasks: dalan_submit, then dalan_wait until the job finishes'],
    ['Completion', profile.features.push
      ? 'the client is notified when the job finishes'
      : 'no push notifications: dalan_wait returns when the job finishes, a question arrives or the wait times out'],
    ['Questions', profile.features.elicitation
      ? 'the client can show worker questions itself'
      : 'worker questions arrive through dalan_wait and are answered with dalan_questions and dalan_answer'],
    ['Tool limit', `the client loads at most ${profile.toolLimit} tools in total across all configured servers`],
    ['Evidence', `${profile.evidence.sourceUrl} (checked ${profile.evidence.checkedAt})`],
  ];
  return facts;
}

// Whether a server exposing `toolCount` tools fits the client's shared ceiling, leaving `otherTools` tools
// already loaded from the user's other servers. Returns { ok, remaining, overflow }.
export function toolFit(profile, { toolCount, otherTools = 0 }) {
  const remaining = Math.max(0, profile.toolLimit - otherTools);
  return { ok: toolCount <= remaining, remaining, overflow: Math.max(0, toolCount - remaining) };
}

// The user's default Windsurf config path under a home directory.
export function windsurfConfigPath(home = os.homedir()) {
  return WINDSURF.config.filePath(home);
}