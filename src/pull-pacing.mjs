export const maxBatchPull = 8;

// Only a verified built-in principal with a current, owner-established grant
// qualifies. A worker label, external identity or copied id alone cannot opt in.
export function ownerBoundPullWorker(principal, targets) {
  return principal?.builtin===true&&!principal.local&&principal.scopes?.has('dalan.work')===true&&
    !!principal.connection_id&&targets.some(pin=>['worker','subject','issuer','client_id','connection_id']
      .every(key=>typeof pin[key]==='string'&&pin[key].length>0&&pin[key]===principal[key]));
}

// Evidence is descriptive only. It uses the same intersection as the live offer; absent demand uses the advised width, not the service limit.
export function describePullOffer({declared,advised,free,available,ready,handoffSlots=0}) {
  const chosen=declared===undefined?advised:Math.max(0,declared-handoffSlots);
  const next=Math.min(chosen,available,ready,maxBatchPull);
  const limits={worker_slots:chosen,claimable_lanes:available,ready_jobs:ready,batch_cap:maxBatchPull};
  return {next,evidence:{declared_worker_free_slots:declared??null,
    advised_worker_free_slots:declared===undefined?advised:null,effective_worker_slots:chosen,service_free_lanes:free,
    service_claimable_lanes:available,ready_jobs:ready,max_batch_claims:maxBatchPull,
    limiting_inputs:Object.keys(limits).filter(key=>limits[key]===next)}};
}
