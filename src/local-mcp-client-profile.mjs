// Local requester MCP presentation only. This registry never grants access or selects
// an OAuth issuer, worker, host capability or destination by client name.
export const LOCAL_MCP_PROFILE_ENV = 'DALAN_MCP_CLIENT_PROFILE';
const CODEX_CLI = Object.freeze({
  id: 'codex-cli',
  transport: 'stdio',
  taskAdvertisement: 'negotiated-only',
  resultDelivery: 'wait-or-poll',
  questions: 'plain-tools',
  toolTimeoutSeconds: 340,
});

export function localMcpClientProfile(id) {
  return id === CODEX_CLI.id ? CODEX_CLI : null;
}

export function printLocalMcpConfiguration(profile) {
  if (profile !== CODEX_CLI) throw new Error('Unknown local MCP requester profile');
  return [
    '# Copy these tables into your Codex config.toml. Nothing has been written.',
    '# If dalan is already configured, merge the settings or choose a different server name.',
    '# Replace "dalan" with its absolute executable path if Codex cannot find it.',
    '[mcp_servers.dalan]',
    'command = "dalan"',
    'args = ["mcp"]',
    'tool_timeout_sec = ' + profile.toolTimeoutSeconds,
    '',
    '[mcp_servers.dalan.env]',
    LOCAL_MCP_PROFILE_ENV + ' = "' + profile.id + '"',
    '# For a trial or manual bridge, select the exact running home:',
    '# DALAN_HOME = "/absolute/path/to/the-running-bridge-home"',
    '',
  ].join('\n');
}
