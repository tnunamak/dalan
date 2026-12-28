import { assertConsumerReachable } from './consumer.mjs';

const INBOX = 'inbox_only';
const NATIVE = 'native_followed';

// A policy job never carries a return decision. A held job is sent by a session that still follows it, as a direct one is, and it is admitted
// again with the same words when the earlier job ends. Should the session be gone by then, the agent above it or the person hears of the
// result (src/work-owner.mjs), so a refusal at that moment would only lose the job.
export function selectReachabilityDisposition(admission, selectedMode) {
  if (admission === 'policy') return INBOX;
  if (admission !== 'direct' && admission !== 'held') throw new TypeError('reachability requires an admission path');
  return selectedMode === NATIVE ? NATIVE : INBOX;
}

export function assertReachableWithDisposition(consumer, disposition, options) {
  if (disposition !== INBOX && disposition !== NATIVE)
    throw new TypeError('reachability requires a selected return disposition');
  return assertConsumerReachable(consumer, { ...options, nativeFollowed: disposition === NATIVE });
}
