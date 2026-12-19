// Failures known to come before the host could accept a message, matched by code: in this process (error.code) or as the code
// Dalan's T3 command printed (t3ErrorCode). A send whose process cleanup is unconfirmed is never one. This module is separate from
// src/t3.mjs so the tool registry can classify a failed send without loading the optional T3 module at a default start.
export const preDispatchCode = (error, codes) => !error?.cleanupUnconfirmed && (codes.includes(error?.code) || codes.includes(error?.t3ErrorCode));
export const preDispatchFailure = error => preDispatchCode(error, ['T3_PRE_DISPATCH', 'T3_PRE_DISPATCH_AUTH']);
