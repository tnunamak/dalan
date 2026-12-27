import { projectWorkerClaim, projectWorkerLifecycle } from './worker-claim-projection.mjs';
import { withholdRequesterText } from './requester-local-context.mjs';

const capabilityKeys=new Set(['claim_id','origin_claim_id','acquisition_id']);
function omitWorkerCapabilityKeys(value) {
  if(Array.isArray(value))return value.map(omitWorkerCapabilityKeys);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value)
    .filter(([key])=>!capabilityKeys.has(key)).map(([key,child])=>[key,omitWorkerCapabilityKeys(child)]));
  return value;
}

function holderResponse(response,questions) {
  // Typed hand-back dispositions are owner-visible evidence. Workers receive the unchanged lifecycle reason;
  // release replay returns this metadata only to the exact original authenticated holder.
  if(response.lifecycle_events?.some(event=>event.end_context))
    response={...response,lifecycle_events:projectWorkerLifecycle(response.lifecycle_events)};
  if(response.destination_approval) {
    const {actor,...approval}=response.destination_approval;
    response={...response,destination_approval:approval};
  }
  if(response.owner_notes)response={...response,owner_notes:response.owner_notes.map(({receipt,...note})=>note)};
  if(questions.length)response={...response,questions:questions.map(({claim_id,subject,...question})=>question)};
  const {assignment,publication_authority,publication_source,worker_push,outcome_stages,progress_history,continuation_reason,...rest}=response;
  if(progress_history) {
    const {next_before,...counts}=progress_history;
    rest.progress_history=counts;
  }
  const projected=rest.claim?{...rest,claim:projectWorkerClaim(rest.claim)}:rest;
  return Object.hasOwn(response,'assignment')?{...omitWorkerCapabilityKeys(projected),assignment}:omitWorkerCapabilityKeys(projected);
}

const statusFields=['request_id','status','target_worker','execution','review','created_at','valid_until','cancellation_requested','authority_revoked'];
function statusOnly(row) {
  const selected=Object.fromEntries(statusFields.filter(field=>Object.hasOwn(row,field)).map(field=>[field,row[field]]));
  return {...selected,report:null,
    ...(row.status==='queued'&&row.assignment?{assignment:withholdRequesterText(row).assignment}:{}),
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
  return holderResponse(buildPrivate(grant),store.questions(row.request_id));
}
