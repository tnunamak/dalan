const iso=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&
  new Date(Date.parse(value)).toISOString()===value?value:null;

// A worker's signal hook is advised to poll every minute. Wait through three
// intervals with an eligible queue before surfacing a missing pickup poll.
const SIGNAL_PICKUP_GRACE_MS=180_000;

function signalPickupPoll({eligible,oldestEligibleAt,lastPoll,pollingAt,now}) {
  const status=(state,reason)=>({state,expected_within_ms:SIGNAL_PICKUP_GRACE_MS,...(reason?{reason}:{})});
  if(eligible===0)return status('idle');
  if(!Number.isSafeInteger(now))return status('timing_unverified','reference_clock_unavailable');
  if(oldestEligibleAt==null)return status('timing_unverified','oldest_eligible_at_missing');
  const queued=iso(oldestEligibleAt);
  if(queued===null)return status('timing_unverified','oldest_eligible_at_invalid');
  const queueAt=Date.parse(queued);
  if(queueAt>now)return status('timing_unverified','oldest_eligible_at_future');
  // Null means the observed poll history has no row; undefined means it was not supplied.
  if(lastPoll===undefined)return status('timing_unverified','last_poll_at_unavailable');
  if(lastPoll!==null&&pollingAt===null)return status('timing_unverified','last_poll_at_invalid');
  const pollAt=pollingAt===null?-Infinity:Date.parse(pollingAt);
  if(pollAt>now)return status('timing_unverified','last_poll_at_future');
  const overdue=eligible>0&&now-Math.max(queueAt,pollAt)>=SIGNAL_PICKUP_GRACE_MS;
  return status(overdue?'stale':pollAt>=queueAt?'observed':'waiting');
}

export function workerPushStatus({eligible,oldestEligibleAt,liveCount,last,lastPoll,lastExpiry,now,routeManaged,signalPoll=false}){
  const hasVerifiedHistory=iso(last?.verified_at)!==null;
  const pollingAt=iso(lastPoll);
  // Only a timestamp at or before a known reference clock is displayed as observed.
  const observedPollAt=pollingAt!==null&&Number.isSafeInteger(now)&&Date.parse(pollingAt)<=now?pollingAt:null;
  let state='never_verified';
  if(liveCount>0)state='live_verified';
  else if(!routeManaged)state='unmanaged';
  else if(signalPoll)state='signal_poll';
  else if(last?.state==='revoked')state='revoked';
  else if(last?.expires_at&&Date.parse(last.expires_at)<=now)state='expired';
  else if(last?.rotation_blocked)state='rotation_blocked';
  else if(last?.auth_failures>=3)state='callback_auth_failures';
  else if(last)state='not_currently_verified';
  else if(observedPollAt)state='polling_observed_push_unverified';
  const queuedWithout=eligible>0&&liveCount===0&&state!=='signal_poll';
  let pickupPoll;
  if(signalPoll&&liveCount===0) {
    pickupPoll=signalPickupPoll({eligible,oldestEligibleAt,lastPoll,pollingAt,now});
  }
  return {state,eligible_queued:eligible,verified_live_subscriptions:liveCount,
    // Challenges, transport ACKs and polls have no authenticated event-to-claim receipt.
    pickup_qualification:'not_observed',
    pickup_qualification_reason:'event_to_claim_receipt_unavailable',
    queued_without_verified_subscription:queuedWithout,
    ...(pickupPoll?{pickup_poll:pickupPoll}:{}),
    alert:pickupPoll?.state==='stale'?'eligible_work_awaiting_signal_poll':
      queuedWithout?(hasVerifiedHistory&&routeManaged?'queued_without_previously_verified_push':'queued_without_known_live_push'):null,
    last_subscribed_at:iso(last?.verified_at),last_verified_at:iso(last?.verified_at),
    last_expired_at:iso(lastExpiry),last_expiry_boundary_at:iso(last?.expires_at),
    last_callback_2xx_at:iso(last?.last_event_2xx_at),last_poll_at:observedPollAt};
}
