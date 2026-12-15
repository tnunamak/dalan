// v3 W2.3 and the 12-14 ruling on Amendment 5: the requester's own model answers a worker's question in its
// own turn, through the inbox. The bridge may not start a requester turn by itself (a wake, a resume or any other
// automatic continuation) until host receipt, installation/incarnation and quiet hours are live. This is the one refusal
// every automatic-continuation path calls. Nothing is enabled unconditionally: a caller passes a `store` whose
// `autoContinuationLive()` reports the W2 parts live on this bridge (src/w2-wake-service.mjs `live()`).
export const AUTO_CONTINUATION_ENABLED = false;

export const AUTO_CONTINUATION_REFUSAL = 'auto_continuation_not_enabled';

// binding: the requester binding the caller would continue (thread, installation or job), echoed only as its kind.
export function assertAutoContinuationEnabled(_store, binding = null) {
  if (AUTO_CONTINUATION_ENABLED) return true;
  if (typeof _store?.autoContinuationLive === 'function' && _store.autoContinuationLive() === true) return true;
  const kind = typeof binding?.kind === 'string' ? binding.kind : null;
  throw Object.assign(new Error(JSON.stringify({
    error: AUTO_CONTINUATION_REFUSAL,
    message: 'This bridge does not start a requester turn by itself yet. The requester reads the question in its inbox and answers it in its own turn.',
    ...(kind ? { binding: kind } : {}),
  })), { code: AUTO_CONTINUATION_REFUSAL });
}
