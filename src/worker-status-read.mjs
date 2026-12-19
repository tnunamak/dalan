import { withholdRequesterText } from './requester-local-context.mjs';

const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const scalar=value=>value===null||typeof value==='string'||typeof value==='boolean'||Number.isFinite(value);
const scalarList=value=>Array.isArray(value)?value.filter(scalar):undefined;
const listOf=project=>value=>Array.isArray(value)?value.filter(object).map(project):undefined;
// Never reuse a broad Store object at this boundary. Every nested record and
// list needs its own visible shape; even a known field cannot carry an object
// unless the worker protocol has a projection for that object.
function pick(value,fields,nested={}) {
  if(!object(value))return value===null?null:undefined;
  const out={};
  for(const field of fields.split(' '))if(Object.hasOwn(value,field)&&scalar(value[field]))out[field]=value[field];
  for(const [field,project] of Object.entries(nested))if(Object.hasOwn(value,field)) {
    const item=project(value[field]);
    if(item!==undefined)out[field]=item;
  }
  return out;
}
const shape=(fields,nested)=>value=>pick(value,fields,nested);
const artifact=shape('id artifact_id kind size sha256 origin_epoch inherited availability');
const assignment=shape('schema_version request_id brief objective stop_rule expected_output execution_scope scope_text paged_read_scope filtered_host_read',{
  inputs:listOf(shape('github_repo base_sha head_sha source_sha input_patch url path artifact_id text body kind name sha256 size')),
  input_files:listOf(shape('alias kind repo commit path artifact_id producer generation projection sha256 size media_type from')),
  protocol:shape('profile retain_until_ms'),
  scope_paths:scalarList,read_paths:scalarList,read_list:scalarList,output_paths:scalarList,deny_path_terms:scalarList,
  checks:scalarList,required_acceptance_checks:scalarList,scope_excluded:listOf(shape('path reason')),
});
const claim=shape('request_id worker epoch state claimed_at last_progress_at last_claim_activity_at lease_expires_at run_deadline_at run_cap_deadline_at heartbeat_interval_ms',{
  stop_unproved:shape('epoch held_at reason'),
});
const question=shape('request_id question_id epoch text asked_at answer answered_at consumed_at disposition decided_at purpose',{
  park:shape('state expires_at end_reason'),
});
const recovery=shape('kind claim_epoch prior_runtime_stop continuity runtime_state context_availability',{
  checkpoint:shape('summary accepted_at epoch sequence evidence',{artifacts:listOf(artifact)}),
  handback_note:shape('summary epoch accepted_at evidence'),
  // Only the prior-result content already qualified by the sealed follow
  // route is useful here, not a receipt identifier or runtime address.
  predecessor:shape('kind reason request_id issuer summary result result_sha256 summary_sha256 runtime_state',{omissions:scalarList}),
  missing_context:scalarList,questions:listOf(shape('question_id purpose epoch state')),
});
const run=shape('run_id tool state run_state started_at ended_at argv_digest out_log_sha256 files_withheld cause',{
  isolation:shape('home network'),exit:shape('code signal timed_out reason'),
  files:listOf(shape('path size sha256')),
});
const statusFields='request_id status target_worker execution review created_at valid_until cancellation_requested authority_revoked';
const unavailableDiagnosticLimit=64;
const declaredCheckId=id=>typeof id==='string'&&id.trim()===id&&
  /^(?:[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}|named\/[1-8])$/.test(id);
const unavailableReasons=new Set([
  'host_execution_unavailable','dependencies_unsupported','owner_check_invalid',
  'pinned_source_unavailable','workspace_policy_unavailable','repository_policy_denied',
  'scope_paths_read_isolation_unavailable','resource_limits_unavailable','sensitive_policy_unavailable',
  'host_check_not_allowlisted','host_check_owner_definition_unavailable','host_check_owner_definition_required',
  'host_budget_missing','invalid_named_check','host_check_definition_changed','named_check_default_missing',
]);
const fixedUnavailableCode=value=>{
  const code=typeof value==='string'?/^([a-z_]{1,80})(?::|$)/.exec(value.slice(0,81))?.[1]:null;
  return unavailableReasons.has(code)?code:'check_unavailable';
};
function holderResponse(response,questions,declared) {
  const out=pick(response,`${statusFields} blocked_reason holds_your_slot uses_your_lane progress_due_at checks_pending check_run_id reason guidance available_checks_error check_guidance host_execution_available host_execution_unavailable_reason tool_guidance pinned_input_error pinned_input_fix`,{
    assignment,claim,owner_notes:listOf(shape('id at text')),progress:listOf(shape('at created_at note blocker worker')),recovery,
    claim_lease:shape('mode renewed epoch lease_expires_at guidance'),question_limit:shape('limit used remaining'),
    available_checks:scalarList,available_tools:scalarList,runs:listOf(run),artifacts:listOf(artifact),
    checks:listOf(shape('check_run_id check_id diff_sha256 status phase exit_code timed_out stop_verified output_artifact_id output_sha256 duration_ms')),
    worker_check_readiness:shape('state runnable repository commit worker_action'),
    host_check_availability:shape('execution cause worker_action'),
    pinned_input_limit:shape('unit maximum observed'),
    pinned_input_bundle:shape('sha256 pin encoding size offset next_offset data_base64'),
  });
  // Only explicitly declared IDs can carry unavailable diagnostics. Runnable
  // descriptions retain their existing shape; unavailable checks get no metadata.
  for(const field of ['available_checks_error','host_execution_unavailable_reason'])
    if(out[field]!=null)out[field]=fixedUnavailableCode(out[field]);
  const available=new Set((out.available_checks??[]).filter(id=>typeof id==='string'));
  const runnable=object(response.available_check_runnable)?response.available_check_runnable:{};
  const notRunnable=[];
  for(const id of declared) {
    if(notRunnable.length>=unavailableDiagnosticLimit)break;
    if(Object.hasOwn(runnable,id)&&runnable[id]?.runnable===false)
      notRunnable.push([id,{runnable:false,reason:fixedUnavailableCode(runnable[id].reason)}]);
  }
  if(object(response.available_check_runnable))out.available_check_runnable=Object.fromEntries([
    ...[...available].filter(id=>Object.hasOwn(runnable,id)&&runnable[id]?.runnable===true)
      .map(id=>[id,{runnable:true,...(Object.hasOwn(runnable[id],'reason')?{reason:null}:{})}]),
    ...notRunnable,
  ]);
  if(object(response.available_check_details))out.available_check_details=Object.fromEntries(
    [...available].filter(id=>runnable[id]?.runnable===true&&Object.hasOwn(response.available_check_details,id)&&
      typeof response.available_check_details[id]==='string').map(id=>[id,response.available_check_details[id]]));
  if(object(response.available_check_errors))out.available_check_errors=Object.fromEntries(notRunnable
    .filter(([id])=>Object.hasOwn(response.available_check_errors,id)).map(([id,{reason}])=>[id,reason]));
  if(questions.length)out.questions=listOf(question)(questions);
  return {...out,report:null};
}
function statusOnly(row) {
  return {...pick(row,statusFields),report:null,
    ...(row.status==='queued'&&row.assignment?{assignment:assignment(withholdRequesterText(row).assignment)}:{}),
    ...((row.report_exists||row.report)?{result_withheld:'This read does not authorize previous work or its receipt. Use the exact receipt recovery or owner route.'}:{})};
}

// Only the current admitted grant can cause private data to be loaded or a
// delivered-note observation to be recorded. Status/read visibility alone is
// not that grant. No later spreading from the original row on the closed path.
export function projectWorkerStatus(store,row,authority,buildPrivate) {
  const grant=store.workerGetPrivateGrant(row,authority);
  if(!grant)return statusOnly(row);
  const {subject,worker,connectionId}=authority;
  if(!store.markNotesSeenByHolder(row.request_id,subject,worker,connectionId,grant.claim_id))
    return statusOnly(row);
  const declared=new Set();
  const response=buildPrivate(grant,ids=>{for(const id of ids)if(declaredCheckId(id))declared.add(id);});
  return holderResponse(response,store.questions(row.request_id),declared);
}
