// Read-only failure labels keep bridge facts separate from text reported by a worker.
export const failureTypes=Object.freeze(['expired','owner_cancelled','lease_expired','skipped_by_bridge','worker_blocked','usage_break','usage_cap','provider_refusal','guardian_denied','transport_error','adapter_error','check_failed','unknown']);

export const workerFailureTypes=Object.freeze(['worker_blocked','usage_break','usage_cap','provider_refusal','guardian_denied','transport_error','adapter_error']);
export function validateWorkerFailureType(value,outcome) {
  if(value===undefined)return null;
  if(outcome==='completed'||!workerFailureTypes.includes(value))
    throw Object.assign(new Error('invalid_failure_type: use a worker-reportable failure_type on an unsuccessful finish, or omit it.'),{code:'invalid_failure_type'});
  return value;
}

const reportRules=[
  ['usage_cap',/\b(?:usage|spend(?:ing)?)[- ]+cap\b/i],
  ['usage_break',/usage[- ]?(?:limit|break)|rate[- ]?limit|quota (?:exceeded|exhausted)|worker_break|try again (?:after|at) \d/i],
  ['guardian_denied',/auto-?review|guardian|not approved|paused out of precaution|(?:denied|refused|rejected) by (?:the )?(?:safety|policy|reviewer|approval)/i],
  ['transport_error',/\bE(?:CONNRESET|CONNREFUSED|TIMEDOUT|PIPE|NOTFOUND|HOSTUNREACH)\b|socket hang up|fetch failed|network (?:error|unreachable)|\bHTTP 5\d\d\b|bad gateway|deadline exceeded/i],
  ['adapter_error',/\b(?:adapter|acp)\b[^.\n]{0,40}\b(?:error|failed|crash|refused|invalid)\b|\b(?:error|failed|crash|refused|invalid)\b[^.\n]{0,40}\b(?:adapter|acp)\b/i],
];

// An actual provider refusal wins over any worker-reported label. Prose
// inference below is only a labelled fallback for older workers that send no structured signal.
export function inferWorkerReport({outcome,summary='',result='',failure_type}={}) {
  if(outcome==='completed'||outcome==null) return null;
  if(outcome==='refused_by_provider') return {type:'provider_refusal',source:'worker_reported_outcome'};
  if(workerFailureTypes.includes(failure_type))
    return {type:failure_type,source:'worker_reported_structured'};
  const text=`${summary}\n${result}`;
  for(const [type,pattern] of reportRules) if(pattern.test(text)) return {type,source:'worker_text_inference'};
  if(/^\s*BLOCKED:/im.test(text)||outcome==='blocked') return {type:'worker_blocked',source:'worker_text_inference'};
  return {type:'unknown',source:'worker_text_inference'};
}

// Only facts observed at bridge transitions receive bridge provenance.
export function observeTransition({status,reason,cancelActor,leaseExpired=false,checkFailed=false}={}) {
  if(checkFailed) return {type:'check_failed',source:'bridge_observed_transition'};
  if(status==='cancelled'&&reason==='expired'&&cancelActor==='system') return {type:'expired',source:'bridge_observed_transition'};
  if(status==='cancelled'&&cancelActor==='owner') return {type:'owner_cancelled',source:'bridge_observed_transition'};
  if(leaseExpired) return {type:'lease_expired',source:'bridge_observed_transition'};
  if(status==='cancelled'&&(reason==='skipped_by_worker'||reason==='skipped_by_dot')&&cancelActor==='system') return {type:'skipped_by_bridge',source:'bridge_observed_transition'};
  return null;
}
