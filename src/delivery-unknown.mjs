// v3:16 and P6: a notice whose delivery could not be confirmed stays unknown and recoverable through the inbox.
// Every read surface that reports a result notice uses this one typed fact, so none turns the unknown into
// "not delivered" or leaves it out. The stored uncertain_reason is the reason, as the store wrote it.
export const UNKNOWN_NOTICE_STATES=Object.freeze(['uncertain','uncertain_terminal']);
export const RECOVERY_SURFACE='inbox';

export function deliveryUnknown(state,reason) {
  return UNKNOWN_NOTICE_STATES.includes(state)?{delivery:'unknown',uncertain_reason:reason??null,recover:RECOVERY_SURFACE}:null;
}

// A job with no start receipt keeps start unknown. Only an observed receipt says the work began.
export const startReceipt=firstSubstantiveAt=>firstSubstantiveAt?'observed':'unknown';
