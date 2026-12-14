// A local launch preference, not a client identity, authorization tier, or remote capability negotiation.
const args = Object.freeze(['mcp', '--client', 'cursor']);
export const CURSOR_REQUESTER_PROFILE = Object.freeze({
  nativeTasks: false,
  instructions: 'The Cursor profile does not require native Tasks or push. Save the request ID and use dalan_wait or dalan_result. For questions use dalan_questions and dalan_answer.',
  nativeTasksUnavailable: 'The Cursor requester profile uses plain tools; use dalan_submit, then dalan_wait or dalan_result.',
});

export function requesterProfileForMcpArgs(argv) {
  if (argv.length === 0) return null;
  if (argv.length === 2 && argv[0] === args[1] && argv[1] === args[2]) return CURSOR_REQUESTER_PROFILE;
  throw new Error('usage: dalan mcp [--client cursor]');
}

// Print a template only. Do not resolve or copy an owner home, read Cursor settings, or write any file.
export function cursorRequesterConfig() {
  return { mcpServers: { dalan: { command: 'dalan', args: [...args] } } };
}
