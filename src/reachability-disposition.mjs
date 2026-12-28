import { assertConsumerReachable } from './consumer.mjs';

const INBOX = 'inbox_only';
const NATIVE = 'native_followed';

// A policy job never carries a return decision. A held job from a session that something follows carries the same one as a direct job, and is
// admitted again with it when the earlier job ends. Should that session be gone by then, the agent above it or the person hears of the
// result (src/work-owner.mjs). A terminal session's route is checked again at that moment: without it the job stays held and is tried again.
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
