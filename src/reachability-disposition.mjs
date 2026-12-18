import { assertConsumerReachable } from './consumer.mjs';

const INBOX = 'inbox_only';
const NATIVE = 'native_followed';

// Policy and held follow-ups do not store a verified native decision. Only a
// directly admitted job can use a mode validated by ordinary admission.
export function selectReachabilityDisposition(admission, selectedMode) {
  if (admission === 'policy' || admission === 'held') return INBOX;
  if (admission !== 'direct') throw new TypeError('reachability requires an admission path');
  return selectedMode === NATIVE ? NATIVE : INBOX;
}

export function assertReachableWithDisposition(consumer, disposition, options) {
  if (disposition !== INBOX && disposition !== NATIVE)
    throw new TypeError('reachability requires a selected return disposition');
  return assertConsumerReachable(consumer, { ...options, nativeFollowed: disposition === NATIVE });
}
