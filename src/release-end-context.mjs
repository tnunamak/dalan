// What the runner's release says before the last line of a command that ended at once, so that the bridge can quote it.
export const COMMAND_SAID=' It said: ';
// How that release begins when the agent printed only its own message about a used-up allowance.
export const COMMAND_AT_LIMIT='The command printed only a usage-limit message';
// The same when the agent said it only in its own log. The reason is Dalan's text; nothing of the log is passed on.
export const COMMAND_MET_LIMIT='The command met its usage limit';
export const LIMIT_IN_LOG='The usage limit of its model is reached.';
const DETAILS=Object.freeze({
  handed_back:Object.freeze(['run_ending','no_worker_started','refused','checkpoint_partial','unspecified']),
  tool_unavailable:Object.freeze(['workspace_unavailable','required_tool_missing','unspecified']),
});
export function normalizeReleaseEndContext(value) {
  if(value===undefined)return null; // Missing on old clients; never infer from notes.
  if(!value || typeof value!=='object' || Array.isArray(value) ||
    Object.keys(value).some(key=>key!=='end_kind'&&key!=='detail') ||
    !Object.hasOwn(DETAILS,value.end_kind) || !DETAILS[value.end_kind].includes(value.detail)) {
    throw Object.assign(new Error('invalid release end context'),{code:'release_end_context_invalid'});
  }
  return {contract_version:1,end_kind:value.end_kind,detail:value.detail};
}
export function matchReleaseEndContext(recorded,requested) {
  if(recorded===JSON.stringify(requested) || (recorded===null&&requested===null))return;
  throw Object.assign(new Error('release end context differs from the recorded disposition'),{code:'release_end_context_conflict'});
}

// A windowed receipt summary; counts are not ratios and do not infer external execution from a missing row.
export function summarizeReleaseFill(grants, returns, {start,at,slots,complete}) {
  const returnCounts={before_observed_work:0,after_observed_work:0,unknown:0};
  const reasons={},sequence_disagreements={};
  let observed=0,attestedOnly=0,settled=0;
  const parse=raw=>{
    if(typeof raw!=='string')return null;
    try{return JSON.parse(raw);}catch{return null;}
  };
  for(const grant of grants){
    const qualified=grant.last_successful_work_at||grant.started_at||parse(grant.work_observation_json)?.classification==='after_observed_work';
    if(qualified)observed++;
    else if(grant.attested)attestedOnly++;
    if(grant.settled)settled++;
  }
  for(const row of returns){
    const detail=parse(row.end_context_json),work=parse(row.work_observation_json);
    const classification=detail&&Object.hasOwn(returnCounts,work?.classification)?work.classification:'unknown';
    returnCounts[classification]++;
    const reason=detail?`${detail.end_kind}:${detail.detail}`:'legacy_unlabelled';
    reasons[reason]=(reasons[reason]??0)+1;
    if(work?.sequence_disagreement)sequence_disagreements[work.sequence_disagreement]=(sequence_disagreements[work.sequence_disagreement]??0)+1;
  }
  return {source:'bridge_grant_lifecycle_and_release_receipts',window:{from:start,through:at},complete,
    attempted_reservations:{count:slots,source:'recorded_batch_slot_reservations_only',all_routes:null},
    grants:{denominator:grants.length,committed_grants:grants.length,observed_starts:observed,
      worker_attested_only_starts:attestedOnly,unobserved_or_unknown:grants.length-observed-attestedOnly,settled_results:settled},
    voluntary_returns:{denominator:returns.length,...returnCounts,reasons,sequence_disagreements},
    before_observed_is_not_no_work:true};
}
