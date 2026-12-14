// v3 W2.3 and the Lead ruling of 12-14 on Amendment 5: the requester's own model answers a worker's question in its
// own turn, through the inbox. The bridge may not start a requester turn by itself (a wake, a resume or any other
// automatic continuation) until host receipt, installation/incarnation and quiet hours are live. Until then this is
// the one refusal every automatic-continuation path calls. The W2 continuation owner turns it on when those land.
export const AUTO_CONTINUATION_ENABLED = false;

export const AUTO_CONTINUATION_REFUSAL = 'auto_continuation_not_enabled';

// binding: the requester binding the caller would continue (thread, installation or job), echoed only as its kind.
export function assertAutoContinuationEnabled(_store, binding = null) {
  if (AUTO_CONTINUATION_ENABLED) return true;
  const kind = typeof binding?.kind === 'string' ? binding.kind : null;
  throw Object.assign(new Error(JSON.stringify({
    error: AUTO_CONTINUATION_REFUSAL,
    message: 'This bridge does not start a requester turn by itself yet. The requester reads the question in its inbox and answers it in its own turn.',
    ...(kind ? { binding: kind } : {}),
  })), { code: AUTO_CONTINUATION_REFUSAL });
}
