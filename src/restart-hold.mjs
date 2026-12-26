import { UPDATE_RETRY_SECONDS } from './service-update-gate.mjs';

// One rule for every call that Dalan cannot take while it restarts or updates: the call is not carried out, and the worker is
// told so in a tool result, with the time after which to repeat it. A bare HTTP 503 reads like a broken connection, and a
// worker that believes it lost its connection may give its job up.
// The seconds are advice: a restart takes a few seconds, an update about a minute and a half; a new version confirms itself in
// less than that.
const HOLD_SECONDS = Object.freeze({ bridge_quiescing: 60, service_updating: UPDATE_RETRY_SECONDS });

export function restartHoldReply(code) {
  const seconds = HOLD_SECONDS[code];
  const text = `${code}: Dalan is paused for a restart and did not carry out this call. Wait ${seconds} seconds, then retry the same call with the same arguments; ` +
    'if it gets this answer again, wait and retry again. Your job, claim, questions and uploads are kept. Do not release or end the job because of this answer.';
  return { content: [{ type: 'text', text }], structuredContent: { code, error: text, retryable: true, carried_out: false, retry_after_seconds: seconds }, isError: true };
}

// What a client needs to open a connection. These calls change nothing, so they are answered during the hold as well: a client
// whose first call fails shows its agent no Dalan tools at all.
export const CONNECTING_METHODS = new Set(['initialize', 'ping', 'server/discover', 'tools/list']);
