import { startDoor } from './agent-doors.mjs';

// Sub-agents share the session ID and have a server process each. Only a call that names the session's
// own thread is from the main session; without a thread ID nobody can tell, so there is no callback.
export function codexSession(meta) {
  const id = meta?.sessionId, thread = meta?.threadId;
  const turn = meta?.['x-codex-turn-metadata'];
  if (typeof id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id) || typeof thread !== 'string' ||
      (turn?.session_id !== undefined && turn.session_id !== id)) return null;
  return { root: id.toLowerCase(), child: thread !== id || (turn?.thread_id !== undefined && turn.thread_id !== id) };
}

// Codex supplies the main thread identity in request metadata, sometimes only on its first tool call.
// A helper shares the session ID. Never register on the strength of that ID alone.
export function codexCallbacks(env) {
  let door, closed = false;
  return {
    observe(meta) {
      const session = codexSession(meta);
      if (closed || !session || session.child || door || env.CODEX_THREAD_ID && env.CODEX_THREAD_ID !== session.root) return;
      door = startDoor({ env: { ...env, CODEX_THREAD_ID: session.root }, client: 'codex' });
      // The per-session stdio process also starts the CLI and sends the owner headers for this thread.
      if (door) env.CODEX_THREAD_ID = session.root;
    },
    async status(root) {
      const state = root && door?.address === 'session:codex:' + root && await door.status();
      if (!state) return { error: 'This Codex session cannot be called back. Call dalan_wait again without call_me_back.' };
      if (!state.wake) return { error: 'This Codex session has a door, but waking is off. Call dalan_wait again without call_me_back.' };
      return { message: 'This Codex session has a door. Dalan can send a message when work waits. Each new turn uses your plan. This checks the session only. Use dalan_wait without call_me_back to check the jobs.' };
    },
    close() { closed = true; door?.close(); },
  };
}
