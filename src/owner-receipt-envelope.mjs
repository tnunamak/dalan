// Opt-in extension of owner-cloudevents-v1, never a worker wake, executor grant,
// transport fallback, or host-start authority. No I/O; endpoint qualification and
// scoped journal selection belong to the registered owner adapter.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { signature, validSecret } from './webhooks.mjs';

export const ownerReceiptCapability='owner-receipt-v1';
export const ownerEnvelopeLimit=8192;
const maxQueryMs=60000, skewMs=300000;
const opaque=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{8,128}$/.test(x);
const digest=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const positive=x=>Number.isSafeInteger(x)&&x>0;
const time=x=>positive(x)&&x<=8640000000000000;
const hash=x=>createHash('sha256').update(x).digest('hex');
const types={query:'dev.dalan.owner.receipt.query',response:'dev.dalan.owner.receipt.response'};
const receiverStages=new Set(['not_observed','receiver_stored','uncertain']);
const refuse=reason=>{ throw Error(reason); };
const keyBytes=secret=>Buffer.from(secret.slice(6),'base64');

function scopeOf(route, effect, now) {
  if(route?.capability!==ownerReceiptCapability||route.active!==true||!opaque(route.audience)||!opaque(route.route_id)||
     !opaque(route.installation_id)||!positive(route.incarnation)||!positive(route.generation)||!time(now)||
     !time(route.expires_ms)||now>=route.expires_ms||!opaque(effect?.effect_key)||!digest(effect.body_digest)||
     !opaque(effect.event_id)||effect.audience!==route.audience||effect.generation!==route.generation||effect.route_id!==route.route_id||
     effect.installation_id!==route.installation_id||effect.incarnation!==route.incarnation)
    refuse('owner_receipt_scope_unavailable');
  return {audience:route.audience,route_id:route.route_id,installation_id:route.installation_id,incarnation:route.incarnation,
    generation:route.generation,effect_key:effect.effect_key,event_id:effect.event_id,body_digest:effect.body_digest};
}

function keyFor(route,direction) {
  const {bridge_key:bridge,receiver_key:receiver}=route;
  if(bridge?.usage!=='owner_bridge_signing'||receiver?.usage!=='owner_receiver_receipt'||
     !opaque(bridge.kid)||!opaque(receiver.kid)||bridge.kid===receiver.kid||!validSecret(bridge.secret)||!validSecret(receiver.secret)||
     keyBytes(bridge.secret).equals(keyBytes(receiver.secret)))refuse('owner_receipt_key_unavailable');
  return direction==='response'?receiver:bridge;
}
const equalSignature=(left,right)=>typeof left==='string'&&left.length===right.length&&
  Buffer.byteLength(left)===Buffer.byteLength(right)&&timingSafeEqual(Buffer.from(left),Buffer.from(right));

const structured=(source,id,type,issued,data)=>({specversion:'1.0',id,source,type,time:new Date(issued).toISOString(),
  datacontenttype:'application/json',data});
function signWire(route,operation,envelope,now) {
  const key=keyFor(route,operation), body=JSON.stringify(envelope);
  if(Buffer.byteLength(body)>ownerEnvelopeLimit)refuse('owner_receipt_body_too_large');
  const timestamp=String(Math.floor(now/1000));
  return {body,headers:{'content-type':'application/cloudevents+json','webhook-id':envelope.id,'webhook-timestamp':timestamp,
    'webhook-signature':signature(key.secret,envelope.id,timestamp,body),'dalan-key-id':key.kid}};
}

export function signOwnerOccurrence({route,effect,occurrence,now}) {
  const scope=scopeOf(route,effect,now);
  if(occurrence?.id!==scope.event_id||!/^urn:dalan:bridge:[A-Za-z0-9_-]{8,128}$/.test(occurrence.source??'')||
     !/^dev\.dalan\.owner\.(job|question)\.[a-z_]+$/.test(occurrence.type??'')||
     !time(effect.issued_ms)||!time(effect.expires_ms)||effect.issued_ms>now||
     effect.expires_ms>route.expires_ms||now>=effect.expires_ms)
    refuse('owner_receipt_occurrence_mismatch');
  // Do not trust or spread occurrence data. Route-issued expiry stays byte-identical across delivery attempts.
  return signWire(route,'occurrence',structured(occurrence.source,occurrence.id,occurrence.type,effect.issued_ms,
    {protocol:ownerReceiptCapability,...scope,issued_ms:effect.issued_ms,expires_ms:effect.expires_ms}),now);
}

export function signOwnerReceiptQuery({route,effect,now,queryId=randomBytes(18).toString('base64url')}) {
  const scope=scopeOf(route,effect,now);
  if(!opaque(queryId))refuse('owner_receipt_query_invalid');
  const id='evt_'+hash(JSON.stringify([scope.route_id,scope.effect_key,queryId]));
  return signWire(route,'query',structured('urn:dalan:owner:bridge:'+scope.route_id,id,types.query,now,
    {protocol:ownerReceiptCapability,...scope,query_id:queryId,issued_ms:now,expires_ms:Math.min(route.expires_ms,now+maxQueryMs)}),now);
}
function openWire(route,operation,wire,now) {
  const key=keyFor(route,operation),{body,headers}=wire??{};
  if(typeof body!=='string'||!body.isWellFormed()||Buffer.byteLength(body)>ownerEnvelopeLimit)refuse('owner_receipt_body_invalid');
  const id=headers?.['webhook-id'], stamp=headers?.['webhook-timestamp'];
  if(!opaque(id)||typeof stamp!=='string'||!/^[0-9]{1,13}$/.test(stamp)||Math.abs(Number(stamp)*1000-now)>skewMs||
     headers?.['dalan-key-id']!==key.kid||!equalSignature(headers?.['webhook-signature'],signature(key.secret,id,stamp,body)))
    refuse('owner_receipt_signature_invalid');
  let event;
  try {event=JSON.parse(body);} catch {refuse('owner_receipt_body_invalid');}
  if(event?.id!==id||event.specversion!=='1.0'||(operation!=='occurrence'&&event.type!==types[operation])||event.datacontenttype!=='application/json')
    refuse('owner_receipt_operation_mismatch');
  return event;
}

export function verifyOwnerOccurrence({route,effect,occurrence,wire,now}) {
  openWire(route,'occurrence',wire,now);
  if(wire.body!==signOwnerOccurrence({route,effect,occurrence,now}).body)refuse('owner_receipt_occurrence_mismatch');
  return {event_id:occurrence.id,effect_key:effect.effect_key,transport_only:true};
}

export function verifyOwnerReceiptQuery({route,effect,wire,now}) {
  const scope=scopeOf(route,effect,now);
  const event=openWire(route,'query',wire,now),d=event.data;
  if(d?.protocol!==ownerReceiptCapability||event.source!=='urn:dalan:owner:bridge:'+scope.route_id||
     Object.entries(scope).some(([k,v])=>d[k]!==v)||!opaque(d.query_id)||!time(d.issued_ms)||!time(d.expires_ms)||
     event.time!==new Date(d.issued_ms).toISOString()||event.id!=='evt_'+hash(JSON.stringify([scope.route_id,scope.effect_key,d.query_id]))||
     d.issued_ms>now||now>=d.expires_ms||d.expires_ms-d.issued_ms>maxQueryMs||d.expires_ms>route.expires_ms)
    refuse('owner_receipt_query_mismatch');
  return {query_id:d.query_id,issued_ms:d.issued_ms,expires_ms:d.expires_ms};
}

export function signOwnerReceiptAnswer({route,effect,query,observation,now}) {
  const scope=scopeOf(route,effect,now);
  const q=verifyOwnerReceiptQuery({route,effect,wire:query,now});
  if(observation&&(Object.entries(scope).some(([k,v])=>observation[k]!==v)||
     !time(observation.recorded_ms)||!receiverStages.has(observation.stage)||
     (observation.stage==='receiver_stored'?!opaque(observation.receipt_id):observation.receipt_id!==null)))
    refuse('owner_receipt_stage_unavailable');
  // Read the immutable scoped record as of query issue: replay does not expose a
  // later acceptance, and a query never creates/modifies the receiver record.
  const seen=observation&&observation.recorded_ms<=q.issued_ms?observation:null;
  const stage=seen?.stage??'not_observed',receiptId=seen?.receipt_id??null;
  const id='evt_'+hash(JSON.stringify([scope.route_id,scope.effect_key,q.query_id,stage,receiptId]));
  return signWire(route,'response',structured('urn:dalan:owner:receiver:'+scope.route_id,id,types.response,q.issued_ms,
    {protocol:ownerReceiptCapability,...scope,query_id:q.query_id,stage,receipt_id:receiptId}),now);
}

export function verifyOwnerReceiptAnswer({route,effect,query,wire,now}) {
  const scope=scopeOf(route,effect,now);
  const q=verifyOwnerReceiptQuery({route,effect,wire:query,now});
  const event=openWire(route,'response',wire,now),d=event.data;
  const observed=Date.parse(event.time);
  if(d?.protocol!==ownerReceiptCapability||event.source!=='urn:dalan:owner:receiver:'+scope.route_id||
     Object.entries(scope).some(([k,v])=>d[k]!==v)||d.query_id!==q.query_id||
     observed!==q.issued_ms||
     !receiverStages.has(d.stage)||(d.stage==='receiver_stored'?!opaque(d.receipt_id):d.receipt_id!==null)||
     event.id!=='evt_'+hash(JSON.stringify([scope.route_id,scope.effect_key,q.query_id,d.stage,d.receipt_id])))
    refuse('owner_receipt_answer_mismatch');
  return {stage:d.stage,receipt_id:d.receipt_id,host_start_proven:false,retry_authorized:false};
}
