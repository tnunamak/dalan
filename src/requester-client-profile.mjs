import path from 'node:path';

// Local operator-selected requester behavior, never an identity assertion or OAuth rule.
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
]);

export function requesterClientProfile(id) {
  const profile = profiles.get(id);
  if (!profile) throw new Error('Unknown requester client profile; supported: ' + [...profiles.keys()].join(', '));
  return profile;
}
