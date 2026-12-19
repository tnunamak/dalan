import {parseResumeAddress} from './destinations/index.mjs';

// This is a route ceiling, never proof of a current recipient, host acceptance, or a turn.
// The existing adapters still determine exact binding, qualification, policy and budget on every attempt.
export function ownerNoticeRoute(delivery,returnMode) {
  const version=1;
  if(returnMode==='native_followed')
    return {version,route:'native_follower',open_session:'existing_follower_only',reason:'inbox_only:native_follower_exclusive'};
  // Stored T3 routes predate strict address validation. The T3 adapter still has to prove the actual binding.
  if(typeof delivery==='string'&&delivery.startsWith('t3:')&&delivery.length>3)
    return {version,route:'t3',open_session:'qualified_bound_thread_only'};
  if(typeof delivery==='string'&&delivery.startsWith('resume:')) {
    const target=parseResumeAddress(delivery.slice(7));
    if(target?.harness==='claude')
      return {version,route:'claude_resume',open_session:'inbox_only'};
    return {version,route:'inbox',open_session:'inbox_only',reason:'inbox_only:harness_not_supported'};
  }
  return {version,route:'inbox',open_session:'inbox_only',reason:!delivery||delivery==='none'
    ?'inbox_only:no_wake_binding':'inbox_only:route_not_supported'};
}

export const bridgeMayQueueOwnerWake=notice=>notice.route==='t3'||notice.route==='claude_resume';
