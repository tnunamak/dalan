import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configPathFor, entryFor, mergeConfigEntry, profileFor } from './client-profiles.mjs';

// Local operator-selected requester behavior, never an identity assertion or OAuth rule.
const dalanBin = fileURLToPath(new URL('../bin/dalan.mjs', import.meta.url));
// Claude Desktop reads claude_desktop_config.json only at startup and starts its stdio servers without a
// shell, so its entry needs an absolute command and a full quit and restart after any edit. The capability
// table, the per-platform config path and the merge rule live in the client profile layer.
const claudeDesktop = profileFor('claude-desktop');
const claudeDesktopEntry = env => entryFor(claudeDesktop, {
  command: process.execPath, args: [dalanBin, 'mcp', '--client', 'claude-desktop'],
  ...(env.DALAN_HOME ? { env: { DALAN_HOME: path.resolve(env.DALAN_HOME) } } : {}),
});

const profiles = new Map([
  ['gemini-cli', Object.freeze({
    id: 'gemini-cli',
    nativeTasks: false,
    instructions: 'Gemini CLI uses ordinary requester tools. Save the returned request_id. Use dalan_wait or dalan_result to check for completion; reopen the same Dalan home and reuse that ID if the session ends. Use dalan_questions and dalan_answer for clarification. No completion push is configured.',
    setup: env => ({ mcpServers: { dalan: {
      command: 'dalan', args: ['mcp', '--client', 'gemini-cli'],
      ...(env.DALAN_HOME ? { env: { DALAN_HOME: path.resolve(env.DALAN_HOME) } } : {}),
    } } }),
  })],
  ['claude-desktop', Object.freeze({
    id: 'claude-desktop',
    name: 'Claude Desktop',
    nativeTasks: false,
    capabilities: claudeDesktop.capabilities,
    instructions: 'Claude Desktop uses ordinary requester tools. Save the returned request_id. Nothing pushes a completion: call dalan_wait, and call it again when it reports a timeout. Use dalan_questions and dalan_answer for clarification; a human-only question needs the operator action. The agent has no shell: name the steps that need a terminal instead of running them.',
    configFile: env => configPathFor(claudeDesktop, { env }),
    writeConfig: ({ env, existingText }) => mergeConfigEntry(existingText, claudeDesktopEntry(env)),
    setup: env => ({ mcpServers: { dalan: claudeDesktopEntry(env) } }),
  })],
]);

export function requesterClientProfile(id) {
  const profile = profiles.get(id);
  if (!profile) throw new Error('Unknown requester client profile; supported: ' + [...profiles.keys()].join(', '));
  return profile;
}
