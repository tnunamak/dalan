// v3 W2.3 and the 12-14 ruling on Amendment 5: the requester's own model answers a worker's question in its
// own turn, through the inbox, and the bridge may start a requester turn by itself (a wake, a resume or any other
// automatic continuation) only when the owner has opted in. This is the one refusal every automatic-continuation path
// calls (Amendment 5 item 2). The switch is on since this release, because host receipt, installation/incarnation and
// quiet hours are live. The owner's `dalan wake on` is still required: nothing wakes for an owner who has not opted in
// (the default without consent is zero). A test may pass `enabled: false` to drive the refusal in a scratch store.
export const AUTO_CONTINUATION_ENABLED = true;

export const AUTO_CONTINUATION_REFUSAL = 'auto_continuation_not_enabled';

// binding: the requester binding the caller would continue (thread, installation or job), echoed only as its kind.
export function assertAutoContinuationEnabled(_store, binding = null, { enabled = AUTO_CONTINUATION_ENABLED } = {}) {
  if (enabled === true) return true;
  const kind = typeof binding?.kind === 'string' ? binding.kind : null;
  throw Object.assign(new Error(JSON.stringify({
    error: AUTO_CONTINUATION_REFUSAL,
    message: 'This bridge does not start a requester turn by itself yet. The requester reads the question in its inbox and answers it in its own turn.',
    ...(kind ? { binding: kind } : {}),
  })), { code: AUTO_CONTINUATION_REFUSAL });
}
