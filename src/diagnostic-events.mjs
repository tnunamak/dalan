import { createHash } from 'node:crypto';
import { canonicalTaskKind, fromStoredSource, objectiveSources } from './objectives.mjs';
import { REFUSAL_ACCEPTABILITY } from './refusal-acceptability.mjs';

const requestIdLabel=value=>typeof value==='string'&&/^[-\w]{8,128}$/.test(value)?value:null;
const taskFamilies=new Set(['review','audit-review','audit','fix-loop','build','implementation']);
const privateLabel=value=>typeof value==='string'&&value.length<=512&&value.trim()
  ?createHash('sha256').update(value.trim()).digest('hex'):null;
export const submissionLogLabels=body=>{
  const id=body?.assignment?.request_id,meta=body?.meta;
  const source=fromStoredSource(meta?.source),taskKind=canonicalTaskKind(meta?.task_kind);
  return {request_id:requestIdLabel(id),
    source:objectiveSources.includes(source)?source:null,task_kind:taskFamilies.has(taskKind)?taskKind:null,
    objective_key_sha256:privateLabel(meta?.objective_key),revision_sha256:privateLabel(meta?.revision)};
};
const extraReasons=new Set(['worker_push_changed','t3_metadata_timeout','invalid_assignment','invalid_delivery','receipt_conflict']);
export function logReasonCodes(reasons) {
  const known=code=>typeof code==='string'&&(Object.hasOwn(REFUSAL_ACCEPTABILITY,code)||extraReasons.has(code));
  return [...new Set((Array.isArray(reasons)?reasons:[]).slice(0,32).map(r=>known(r?.code)?r.code:'refused'))];
}
const numericFields=['brief','instructions','expected_output','notes','selected_context_bytes','selected_context_limit'];
const numbers=value=>Object.fromEntries(numericFields.filter(k=>Number.isSafeInteger(value?.[k])&&value[k]>=0).map(k=>[k,value[k]]));
export function logSubmissionBytes(value) {
  if(!value||typeof value!=='object')return null;
  return {...numbers(value),...Object.fromEntries(['after_expansion','over_by','limits'].filter(k=>value[k]&&typeof value[k]==='object').map(k=>[k,numbers(value[k])]))};
}
const alertClasses=new Set(['uncertain_delivery','settlement_fault','runner_gone','parent_stale','claim_denied','skipped_by_worker',
  'usage_over_estimate','worker_break','paused','pause_suspected','stale_claims','unclaimed_queued','steward_stale','steward_failing',
  'steward_publication_refused','transport_failing','worker_push_missing','delivery_blocks_job','worker_silent','worker_cannot_work','held_stop_unproved','legacy_stranded','worker_push_held_lane',
  'settlement_service_unverified','clock_unverified','backup_unproved','backup_check_interrupted','pickup_deadline','dot_liveness','denial_mentioned']);
export const localAlertEvent=message=>{
  const prefix=typeof message==='string'?/^[a-z_]+(?=:)/.exec(message)?.[0]:undefined;
  return {kind:'alert',alert_class:alertClasses.has(prefix)?prefix:'attention'};
};

const t3Codes=new Set(['T3_PRE_DISPATCH','T3_PRE_DISPATCH_AUTH','T3_AUDIENCE_CHANGED','T3_USAGE','T3_TICKET',
  'THREAD_NOT_FOUND','THREAD_DELETED','THREAD_ARCHIVED','THREAD_SETTLED','THREAD_WAIT_TIMEOUT','t3_rate_limit']);
export const t3AuditFailure=error=>{
  const code=error?.t3ErrorCode??error?.code;
  return t3Codes.has(code)?`error: ${code}`:'error: unavailable';
};

// The request log does not carry the exception that the owner notice may need.
export function startupHeldLogEvent(item) {
  const status=['queued','claimed'].includes(item?.status)?item.status:null;
  const worker=typeof item?.worker==='string'&&/^[a-z][a-z0-9_-]{0,31}$/.test(item.worker)?item.worker:null;
  return {kind:'worker_authority_revoked_held',request_id:requestIdLabel(item?.request_id),worker,status,
    error_class:status===null?'scan_unavailable':'settlement_unavailable'};
}
