import path from 'node:path';

const ZED_SOURCE = 'https://zed.dev/docs/ai/mcp';

// Local operator-selected requester behavior, never an identity assertion or OAuth rule.
// Setup metadata does not opt a client in to an explicit runtime profile.
const catalogEntry = (metadata, runtime = null) => Object.freeze({ metadata: Object.freeze(metadata), runtime });
const geminiRuntime = Object.freeze({
  id: 'gemini-cli',
  nativeTasks: false,
  instructions: 'Gemini CLI uses ordinary requester tools. Save the returned request_id. Use dalan_wait or dalan_result to check for completion; reopen the same Dalan home and reuse that ID if the session ends. Use dalan_questions and dalan_answer for clarification. No completion push is configured.',
  setup: env => ({ mcpServers: { dalan: {
    command: 'dalan', args: ['mcp', '--client', 'gemini-cli'],
    ...(env.DALAN_HOME ? { env: { DALAN_HOME: path.resolve(env.DALAN_HOME) } } : {}),
  } } }),
});
const profiles = new Map(Object.entries({
  'claude-code': catalogEntry({
    id: 'claude-code', name: 'Claude Code',
    tasks: true, push: true, elicitation: true,
    configHint: 'Register with `claude mcp add --scope user dalan -- "$(command -v dalan)" mcp` (see docs/local-agent-mcp.md).',
    source: 'https://code.claude.com/docs/en/mcp',
  }),
  codex: catalogEntry({
    id: 'codex', name: 'Codex CLI',
    tasks: false, push: false, elicitation: false,
    configHint: 'Add the [mcp_servers.dalan] block to ~/.codex/config.toml (see docs/local-agent-mcp.md).',
    source: 'https://learn.chatgpt.com/docs/models#connect-to-an-mcp-server',
  }),
  'gemini-cli': catalogEntry({
    id: 'gemini-cli', name: 'Gemini CLI',
    tasks: false, push: false, elicitation: false,
    configHint: 'Run `dalan setup --client gemini-cli` to print the local MCP entry.',
    source: 'https://geminicli.com/docs/tools/mcp-server/',
  }, geminiRuntime),
  zed: catalogEntry({
    id: 'zed', name: 'Zed',
    tasks: false, push: false, elicitation: false,
    configHint: 'Add the dalan entry under "context_servers" in the Zed settings file; `dalan setup --client zed` prints or writes it.',
    source: ZED_SOURCE,
  }),
  generic: catalogEntry({
    id: 'generic', name: 'Any MCP client',
    tasks: null, push: null, elicitation: null,
    configHint: 'Register `dalan mcp` as a stdio server. Every feature follows what the client declares in its frames.',
    source: 'docs/local-agent-mcp.md',
  }),
}));

export function requesterProfileMetadata(id) {
  return profiles.get(id)?.metadata ?? null;
}

export function listRequesterProfileMetadata() {
  return [...profiles.values()].map(({ metadata: { id, name, tasks, push, elicitation } }) => ({ id, name, tasks, push, elicitation }));
}

export function requesterClientProfile(id) {
  const profile = profiles.get(id)?.runtime;
  if (!profile) {
    const supported = [...profiles].filter(([, entry]) => entry.runtime).map(([key]) => key);
    throw new Error('Unknown requester client profile; supported: ' + supported.join(', '));
  }
  return profile;
}
