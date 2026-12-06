const iso=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&
  new Date(Date.parse(value)).toISOString()===value?value:null;

export function workerPushStatus({eligible,liveCount,last,lastPoll,lastExpiry,now,routeManaged,signalPoll=false}){
  const hasVerifiedHistory=iso(last?.verified_at)!==null;
  const pollingAt=iso(lastPoll);
  let state='never_verified';
  if(liveCount>0)state='live_verified';
  else if(!routeManaged)state='unmanaged';
  else if(!last&&signalPoll)state='signal_poll';
  else if(last?.state==='revoked')state='revoked';
  else if(last?.expires_at&&Date.parse(last.expires_at)<=now)state='expired';
  else if(last?.rotation_blocked)state='rotation_blocked';
  else if(last?.auth_failures>=3)state='callback_auth_failures';
  else if(last)state='not_currently_verified';
  else if(pollingAt)state='polling_observed_push_unverified';
  const queuedWithout=eligible>0&&liveCount===0&&state!=='signal_poll';
  return {state,eligible_queued:eligible,verified_live_subscriptions:liveCount,
    queued_without_verified_subscription:queuedWithout,
    alert:queuedWithout?(hasVerifiedHistory&&routeManaged?'queued_without_previously_verified_push':'queued_without_known_live_push'):null,
    last_subscribed_at:iso(last?.verified_at),last_verified_at:iso(last?.verified_at),
    last_expired_at:iso(lastExpiry),last_expiry_boundary_at:iso(last?.expires_at),
    last_callback_2xx_at:iso(last?.last_event_2xx_at),last_poll_at:pollingAt};
}
