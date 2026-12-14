import path from 'node:path';
import { parseArgs } from 'node:util';

// Explicit local requester profile, never inferred from claimed MCP clientInfo or OAuth redirects.
export const vscodeCopilotRequester = Object.freeze({
  id: 'vscode-copilot',
  nativeTasks: false,
  instructions: 'This VS Code Copilot profile uses ordinary tools. Wait or check the same request ID; a finished job does not start a new Copilot turn.',
});

export const usesClientFlag = argv => argv.some(arg => arg === '--client' || arg.startsWith('--client='));
const setupUsage = 'usage: dalan setup --client vscode-copilot --command ABSOLUTE_DALAN [--home ABSOLUTE_BRIDGE_HOME]';
const mcpUsage = 'usage: dalan mcp [--client vscode-copilot]';

function options(argv, definitions, usage) {
  try {
    return parseArgs({ args: argv, options: definitions, strict: true, allowPositionals: false }).values;
  } catch {
    throw new Error(usage);
  }
}
const string = { type: 'string' };
function profile(id, usage) {
  if (id !== vscodeCopilotRequester.id) throw new Error(usage);
  return vscodeCopilotRequester;
}
function literalPath(value) {
  // Native Copilot accepts interpolations, but the paths printed here are literal.
  return typeof value === 'string' && value.length <= 4096
    && path.isAbsolute(value) && !value.includes('${') && !/[\u0000-\u001f\u007f]/.test(value);
}
export function vscodeCopilotConfig(argv) {
  const { client, command, home } = options(argv, { client: string, command: string, home: string }, setupUsage);
  const selected = profile(client, setupUsage);
  if (!literalPath(command) || (home !== undefined && !literalPath(home))) throw new Error(setupUsage);
  return { mcpServers: { dalan: {
    type: 'stdio', command, args: ['mcp', '--client', selected.id], tools: ['*'],
    ...(home !== undefined && { env: { DALAN_HOME: home } }),
  } } };
}
export function stdioClientProfile(argv) {
  return profile(options(argv, { client: string }, mcpUsage).client, mcpUsage);
}
