// Ordinary built-in Dot webhooks have a durable transport ACK, not a
// provider run receipt. Never join callback, claim, or tool activity by time.
const WINDOW_MS=86_400_000, MAX_SUBSCRIPTIONS=8, MAX_CALLBACKS_PER_SUBSCRIPTION=12;
const iso=ms=>new Date(ms).toISOString();
export const webhookAckBinding=(sub,environment)=>`webhook\0${sub.id}\0${sub.url}\0${sub.worker}\0${sub.principal}\0${environment}`;

// Both queries are bounded; use the subscription/state/wake-time index,
// not the unbounded retained jobs series. Exclude retired/legacy bindings;
// an ACK from another environment, body, or event is not ours. The repeated
// wake_kind term is not redundant for SQLite: notifications_wake_time (the
// index with the time column) is partial on IN ('submit','rewake','owner_note'),
// and a partial index is usable only when the query repeats its WHERE terms.
// Without the broader term the planner cannot use the time range and sorts
// retained history on every status read despite the LIMIT; the narrower term
// still excludes owner_note rows from the result.
export const RECENT_CALLBACKS_SQL=`SELECT id,body FROM notifications WHERE subscription_id=? AND state='delivered'
    AND kind='event' AND wake_kind IN ('submit','rewake')
    AND wake_kind IN ('submit','rewake','owner_note')
    AND COALESCE(attempt_started_at,created_at)>=?
    ORDER BY COALESCE(attempt_started_at,created_at) DESC LIMIT ?`;
export function readWorkerCallbacks(store, since) {
  const subs=store.db.prepare(`SELECT id,url,worker,principal,connection,state,expires_at
    FROM subscriptions WHERE worker='dot' AND state='active' AND connection IS NOT NULL AND expires_at>?
    ORDER BY id LIMIT ?`).all(store.stamp(),MAX_SUBSCRIPTIONS+1);
  const recent=store.db.prepare(RECENT_CALLBACKS_SQL);
  let truncated=subs.length>MAX_SUBSCRIPTIONS;
  const candidates=[];
  for(const sub of subs.slice(0,MAX_SUBSCRIPTIONS)) {
    if(!store.subscriptionActive(sub)||!store.namedWakeSubscription(sub)) continue;
    const found=recent.all(sub.id,since,MAX_CALLBACKS_PER_SUBSCRIPTION+1);
    truncated ||= found.length>MAX_CALLBACKS_PER_SUBSCRIPTION;
    for(const item of found.slice(0,MAX_CALLBACKS_PER_SUBSCRIPTION)) candidates.push({item,sub});
  }
  return {candidates,truncated};
}

export function createWorkerCallbackEvidence({store,ackLedger,environment,read=readWorkerCallbacks}) {
  let lastSuccess=null, unavailableObservedSince=null, lastObservedGap=null;
  return ()=>{
    const now=store.nowMs(), observedAt=iso(now), since=iso(now-WINDOW_MS);
    // We have no authenticated receiver-side join. A zero, or the start of
    // an outage inferred from empty results, would claim more than we know.
    const runner_monitor={state:'not_instrumented',observed_at:observedAt,covered_since:null,
      covered_through:null,outage_since:null,reason:'callback_run_identity_unavailable'};
    const base={observed_at:observedAt,window_start:since,admitted_and_started:null,runner_monitor};
    try {
      const {candidates,truncated}=read(store,since);
      let accepted=0,latest=null;
      for(const {item,sub} of candidates) {
        if(typeof item.body!=='string')continue;
        const at=ackLedger.acknowledgedAt(ackLedger.key(item.id,item.body,webhookAckBinding(sub,environment())));
        const stamp=Date.parse(at);
        if(!Number.isFinite(stamp)||stamp<now-WINDOW_MS||stamp>now)continue;
        accepted++;
        if(latest===null||stamp>latest)latest=stamp;
      }
      lastSuccess=observedAt;
      if(unavailableObservedSince!==null) {
        lastObservedGap={first_observed_unavailable_at:unavailableObservedSince,observed_available_again_at:observedAt};
        unavailableObservedSince=null;
      }
      return {...base,accepted_not_observed:accepted,acceptance_unverified:candidates.length-accepted,
        latest_accepted_at:latest===null?null:iso(latest),
        callback_monitor:{state:'sampled',observed_at:observedAt,last_success_at:lastSuccess,
          unavailable_observed_since:null,last_observed_gap:lastObservedGap,truncated,inspected:candidates.length}};
    } catch {
      unavailableObservedSince??=observedAt;
      return {...base,accepted_not_observed:null,acceptance_unverified:null,latest_accepted_at:null,
        callback_monitor:{state:'unavailable',observed_at:observedAt,last_success_at:lastSuccess,
          unavailable_observed_since:unavailableObservedSince,last_observed_gap:lastObservedGap}};
    }
  };
}
