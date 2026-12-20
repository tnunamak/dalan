// Worker reads may show timing, not grant capabilities or internal clock metadata.
const fields=['request_id','claimant','subject','claimed_at','last_progress_at','last_claim_activity_at','worker','epoch','state','abandoned_at','abandon_reason','lease_expires_at','run_deadline_at','run_cap_deadline_at','heartbeat_interval_ms','activity','destination_revision'];
// A held run must be able to see its own hold, but only the worker-safe
// summary: which epoch is held, since when, and a short reason. Any other
// stop_unproved detail stays internal.
const projectStopUnproved=value=>{
  if(value===null||typeof value!=='object'||Array.isArray(value))return null;
  const out={};
  if(Object.hasOwn(value,'epoch'))out.epoch=value.epoch;
  if(Object.hasOwn(value,'held_at'))out.held_at=value.held_at;
  if(typeof value.reason==='string')out.reason=value.reason.slice(0,200);
  return out;
};
export const projectWorkerClaim=claim=>({...Object.fromEntries(fields.filter(key=>Object.hasOwn(claim,key)).map(key=>[key,claim[key]])),...(Object.hasOwn(claim,'stop_unproved')?{stop_unproved:projectStopUnproved(claim.stop_unproved)}:{})});
export const runCapFields=row=>row.run_cap_deadline_at?{run_cap_deadline_at:row.run_cap_deadline_at}:{};

// Hand-back disposition and work evidence are owner diagnostics, not worker lifecycle fields.
export const projectWorkerLifecycle=events=>events.map(
  ({end_context,end_context_source,work_observation,...event})=>event);
