// Worker reads may show timing, not grant capabilities or internal clock metadata.
const fields=['request_id','claimant','subject','claimed_at','last_progress_at','last_claim_activity_at','worker','epoch','state','abandoned_at','abandon_reason','lease_expires_at','run_deadline_at','run_cap_deadline_at','heartbeat_interval_ms','activity','destination_revision'];
export const projectWorkerClaim=claim=>Object.fromEntries(fields.filter(key=>Object.hasOwn(claim,key)).map(key=>[key,claim[key]]));
export const runCapFields=row=>row.run_cap_deadline_at?{run_cap_deadline_at:row.run_cap_deadline_at}:{};
