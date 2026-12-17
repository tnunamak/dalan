// v3 W2.3 and Amendment 5: the requester's own model answers a worker's question in its own turn, through the inbox, and the
// bridge may start a requester turn by itself (a wake, a resume or any other automatic continuation) only when the owner has
// opted in. This is the release switch every automatic-continuation path calls. v3:62 (Amendment 5 item 4) lets a release set it
// true; from then on the per-binding gate of item 2 (v3:60, `continuationPartsLive` in src/wake.mjs) is the only gate, and it
// refuses each binding whose host receipt, installation and incarnation, or quiet hours are not live or have no recorded W2.4
// pass. The owner's `dalan wake on` is still required: nothing wakes for an owner who has not opted in (the default without
// consent is zero). A test may pass `enabled: false` to drive the refusal in a scratch store.
export const AUTO_CONTINUATION_ENABLED = true;

export const AUTO_CONTINUATION_REFUSAL = 'auto_continuation_not_enabled';

// binding: what the caller would continue, echoed only as its kind ('resume' for a finished result, 'blocker' for a worker's question, 't3' for a T3 thread turn).
export function assertAutoContinuationEnabled(binding = null, { enabled = AUTO_CONTINUATION_ENABLED } = {}) {
  if (enabled === true) return true;
  const kind = typeof binding?.kind === 'string' ? binding.kind : null;
  throw Object.assign(new Error(JSON.stringify({
    error: AUTO_CONTINUATION_REFUSAL,
    message: 'This bridge does not start a requester turn by itself yet. The requester reads the question in its inbox and answers it in its own turn.',
    ...(kind ? { binding: kind } : {}),
  })), { code: AUTO_CONTINUATION_REFUSAL });
}
