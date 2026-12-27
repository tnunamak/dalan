// Owner-local diagnostics only. No job body, raw sender token, error text, audit row,
// or change to the decision that already refused/reclaimed the job.
import { createHmac, randomBytes } from 'node:crypto';
const WINDOW = 24 * 60 * 60 * 1000;
const GROUPS = 50, IDS_PER_GROUP = 40;
const decisions = new Set([
  'worker_longest_stated_minutes:stated_minutes_too_long',
  'requester_allowance.max_live:requester_live_text_job',
  'requester_allowance.max_per_window:requester_rate_limit',
  'settlement_capacity:settlement_capacity_full',
  'settlement_relationship_capacity:settlement_capacity_full',
  'worker_max_claims:capacity_full',
  'worker_caller_reserve:capacity_full',
  'worker_max_unstarted_claims:unstarted_claim_limit',
  'max_unstarted_claims:unstarted_claim_limit',
  'worker_run_cap_ms:result_refused',
  'worker_claim_lease_ms:result_refused',
  'claim_lease_ms:result_refused',
  'worker_start_window_ms:result_refused',
  'worker_claim_silence_ms:result_refused',
  'claim_silence_ms:result_refused',
  'claim_silence_ms:takeback',
  'worker_claim_lease_ms:takeback',
  'worker_start_window_ms:unstarted_claim_limit',
  'question_limit:question_limit_reached',
  'worker_claim_min_gap_ms:claim_throttled',
  'worker_lane_capacity:capacity_full',
  'max_claimed_outer_assignments:capacity_full',
  'max_claim_expiries_per_job:job_ended',
  'max_fenced_claim_drops_per_job:job_ended',
  'worker_run_cap_ms:takeback',
  'worker_start_window_ms:takeback',
  'worker_claim_silence_ms:takeback',
  'claim_lease_ms:takeback',
]);
export function limitForSubmitRefusal(error) {
  switch(error?.code) {
    case 'stated_minutes_too_long': return 'worker_longest_stated_minutes';
    case 'requester_live_text_job': return 'requester_allowance.max_live';
    case 'requester_rate_limit': return 'requester_allowance.max_per_window';
    case 'settlement_capacity_full': return error.subreason === 'batch_slot_already_open' ? null :
      error.scope === 'relationship' ? 'settlement_relationship_capacity' : 'settlement_capacity';
    default: return null;
  }
}
export function createOwnerLimitObservations({now=Date.now}={}) {
  const key=randomBytes(32), groups=new Map();
  const digest=(...parts)=>createHmac('sha256',key).update(JSON.stringify(parts)).digest('hex');
  const prune=at=>{
    for(const [group,row] of groups) {
      for(const [id,event] of row.ids) if(event.last<=at-WINDOW) row.ids.delete(id);
      if(row.overflowAt!==null && row.overflowAt<=at-WINDOW) row.overflowAt=null;
      if(row.last<=at-WINDOW || (row.ids.size===0 && row.overflowAt===null)) groups.delete(group);
    }
  };
  const record=({sender,worker,setting,kind,requestId})=>{
    try {
      if(typeof worker!=='string'||!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||
        !decisions.has(setting+':'+kind)||typeof requestId!=='string'||!/^[-\w]{4,128}$/.test(requestId)) return;
      const at=now(); if(!Number.isSafeInteger(at)) return;
      prune(at);
      const group=digest(sender??'unattributed',worker,setting,kind), id=digest(requestId);
      let row=groups.get(group);
      if(!row) {
        if(groups.size>=GROUPS) {
          let oldest=null;
          for(const pair of groups) if(!oldest||pair[1].last<oldest[1].last) oldest=pair;
          groups.delete(oldest[0]);
        }
        row={worker,setting,kind,ids:new Map(),last:at,lastRequestId:requestId,overflowAt:null};
        groups.set(group,row);
      }
      row.last=at; row.lastRequestId=requestId;
      const previous=row.ids.get(id);
      if(previous) previous.last=at;
      else if(row.ids.size<IDS_PER_GROUP) row.ids.set(id,{first:at,last:at});
      else row.overflowAt=at; // upper bound: never inflate count on an unknown duplicate
    } catch { /* best effort, never affect the decision */ }
  };
  const status=currentValue=>{
    try {
      const at=now(); prune(at);
      return [...groups.values()].map(row=>{
        const earliest=Math.min(...[...row.ids.values()].map(e=>e.first>at-WINDOW?e.first:e.last),row.overflowAt??Infinity);
        let value=null; try {value=currentValue(row.setting,row.worker)??null;} catch {}
        return {worker:row.worker,setting:row.setting,kind:row.kind,first_at:new Date(earliest).toISOString(),
          last_at:new Date(row.last).toISOString(),count:row.ids.size,last_request_id:row.lastRequestId,current_value:value,
          ...(row.overflowAt!==null?{count_is_lower_bound:true}:{})};
      });
    } catch {return [];}
  };
  return {record:input=>{try{record(input);}catch{}},status};
}
