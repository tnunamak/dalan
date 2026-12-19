import {createHash} from 'node:crypto';
import {ownerReceiptCapability,signOwnerOccurrence} from './owner-receipt-envelope.mjs';

export const cloudEventWakeProfile='owner-cloudevents-v1';
const types=Object.freeze({
  queued:'dev.dalan.owner.job.queued',reserved:'dev.dalan.owner.job.reserved',
  accepted:'dev.dalan.owner.job.accepted',result_accepted:'dev.dalan.owner.job.result_accepted',started:'dev.dalan.owner.job.started',
  progress:'dev.dalan.owner.job.progress',blocked:'dev.dalan.owner.job.blocked',
  completed:'dev.dalan.owner.job.completed',abandoned:'dev.dalan.owner.job.abandoned',
  cancelled:'dev.dalan.owner.job.cancelled',artifact_ready:'dev.dalan.owner.job.artifact_ready',question_open:'dev.dalan.owner.question.open',
  question_answered:'dev.dalan.owner.question.answered',question_declined:'dev.dalan.owner.question.declined',
  question_consumed:'dev.dalan.owner.question.consumed',
});
export const hasOwnerCloudEventType=kind=>typeof kind==='string'&&Object.hasOwn(types,kind);
const names=/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const jobName=/^[A-Za-z0-9_-]{8,128}$/;

export function ownerWakeEnvelope({bridge_scope,event}){
  // bridge_scope is an opaque, stable non-secret installation namespace. It
  // must not be a private host name, URL, owner token, or destination.
  if(typeof bridge_scope!=='string'||!names.test(bridge_scope))throw Error('invalid_event_bridge_scope');
  const {seq,job_id,kind,at}=event??{},type=hasOwnerCloudEventType(kind)?types[kind]:null;
  if(!Number.isSafeInteger(seq)||seq<1||typeof job_id!=='string'||!jobName.test(job_id)||!type)
    throw Error('invalid_authorized_event_identity');
  if(typeof at!=='string'||!Number.isFinite(Date.parse(at))||new Date(Date.parse(at)).toISOString()!==at)
    throw Error('invalid_authorized_event_time');
  const source='urn:dalan:bridge:'+bridge_scope,
    id='evt_'+createHash('sha256').update(JSON.stringify([source,seq,job_id,type,at])).digest('hex');
  // Deliberately select fields rather than spread any caller/Store payload.
  return {specversion:'1.0',id,source,type,time:at,datacontenttype:'application/json',data:{job_id,sequence:seq}};
}

export function serializeOwnerWake({profile,legacyBody,bridge_scope,event,receiptCapability,route,effect,now}){
  if(receiptCapability!==undefined&&receiptCapability!==ownerReceiptCapability)throw Error('unsupported_owner_receipt_capability');
  if(profile==='legacy'){
    if(receiptCapability!==undefined)throw Error('unsupported_owner_receipt_capability');
    if(typeof legacyBody!=='string')throw Error('legacy_wake_requires_exact_stored_utf8_text');
    return {contentType:'application/json',body:legacyBody};
  }
  if(profile!==cloudEventWakeProfile)throw Error('unsupported_owner_wake_profile');
  const envelope=ownerWakeEnvelope({bridge_scope,event});
  if(receiptCapability===ownerReceiptCapability)return {contentType:'application/cloudevents+json',deliveryId:envelope.id,
    ...signOwnerOccurrence({route,effect,occurrence:envelope,now})};
  return {contentType:'application/cloudevents+json',body:JSON.stringify(envelope),deliveryId:envelope.id};
}
