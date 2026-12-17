import {createHash} from 'node:crypto';
import {normalizeW2Horizon} from './w2-artifact-retention.mjs';

const idPattern=/^[-\w]{8,128}$/u;
const exact=(row,fields)=>row&&typeof row==='object'&&!Array.isArray(row)&&
  Object.keys(row).length===fields.length&&fields.every(key=>Object.hasOwn(row,key));
const keyFor=(requestId,wire)=>'w2-return:'+createHash('sha256')
  .update(JSON.stringify([requestId,wire.minimum_seconds,wire.accept_seconds??null])).digest('hex');
const conflict=()=>Object.assign(new Error('W2 retention conflicts with the saved original request; use its exact saved consent'),
  {local_code:'w2_submit_receipt_conflict'});

function whole(value,name) {
  if(typeof value!=='string'||!(/^[1-9][0-9]*$/u.test(value))||!Number.isSafeInteger(Number(value)))
    throw new Error(name+' requires positive whole seconds');
  return Number(value);
}

export function parseW2SubmitConsent(requestId,{minimum,shorter}={}) {
  if(minimum===undefined&&shorter===undefined)return null;
  if(!idPattern.test(requestId??''))throw new Error('W2 submit requires one stable request ID');
  if(minimum===undefined)throw new Error('--w2-accept-shorter-seconds requires --w2-retain-seconds');
  const wire={kind:'owner-report',minimum_seconds:whole(minimum,'--w2-retain-seconds'),
    ...(shorter===undefined?{}:{accept_seconds:whole(shorter,'--w2-accept-shorter-seconds')})};
  normalizeW2Horizon(wire);
  return {request_id:requestId,command_key:keyFor(requestId,wire),w2_return:wire};
}

function checkedIntent(requestId,intent) {
  if(!idPattern.test(requestId??'')||!exact(intent,['request_id','command_key','w2_return'])||
    intent.request_id!==requestId)throw conflict();
  try {
    if(!normalizeW2Horizon(intent.w2_return)||intent.command_key!==keyFor(requestId,intent.w2_return))throw conflict();
  } catch {throw conflict();}
  return intent;
}

/** The existing original receipt, never a retry flag or a capability from another job, owns the durable consent. */
export function reconcileW2SubmitConsent(requestId,requested,saved) {
  if(saved===null||saved===undefined)return requested?checkedIntent(requestId,requested):null;
  if(saved.request_id!==requestId)throw conflict();
  if(!Object.hasOwn(saved,'w2_submission')) {
    if(requested)throw conflict(); // A legacy receipt cannot be upgraded by reusing its ID.
    return null;
  }
  const prior=checkedIntent(requestId,saved.w2_submission);
  if(requested) {
    const requestedWire=checkedIntent(requestId,requested).w2_return, savedWire=prior.w2_return;
    if(requestedWire.minimum_seconds!==savedWire.minimum_seconds||
      requestedWire.accept_seconds!==savedWire.accept_seconds)throw conflict();
  }
  return prior;
}

function ordinaryFailure(payload) {
  if(!payload||typeof payload!=='object')
    return 'W2 return requires an ordinary read-only submission';
  if(payload.caller_waiting)
    return 'W2 return cannot be used while the caller is waiting for the result; submit without waiting, or drop the W2 retention flags';
  if(Object.hasOwn(payload,'delivery')&&payload.delivery!=='none')
    return 'W2 return requires no delivery on an ordinary read-only submission; remove the delivery destination, or drop the W2 retention flags';
  if(payload.assignment?.execution_scope!=='read-only')
    return 'W2 return requires a read-only execution scope; change the scope, or drop the W2 retention flags';
  if(payload.assignment?.paged_read_scope)
    return 'W2 return cannot be combined with a paged read scope; remove the paged read scope, or drop the W2 retention flags';
  if(payload.assignment&&Object.hasOwn(payload.assignment,'protocol'))
    return 'W2 return cannot be combined with a continuing-work protocol; remove the protocol, or drop the W2 retention flags';
  if(payload.review)
    return 'W2 return cannot be combined with a review submission; submit without review, or drop the W2 retention flags';
  const forbidden=['routing','tools','revises','follows','supersedes','subagent_id','continuing_worker_selection'];
  const key=forbidden.find(name=>Object.hasOwn(payload,name));
  if(key)return 'W2 return cannot be combined with '+key+' (continuing-work scope); remove it, or drop the W2 retention flags';
  return null;
}

function ordinary(payload) {return ordinaryFailure(payload)===null;}

export function assertW2OrdinarySubmission(payload) {
  const failure=ordinaryFailure(payload);
  if(failure)throw new Error(failure);
}

/** New and retried W2 commands use explicit versioned selectors an older daemon cannot silently downgrade. */
export function w2SubmitEnvelope(path,payload,intent) {
  if(!intent)return {path,payload};
  if(path!=='/submit'&&path!=='/submit-preview')throw conflict(); // Never silently drop W2 consent on another path.
  checkedIntent(payload?.assignment?.request_id,intent);
  assertW2OrdinarySubmission(payload);
  if(Object.hasOwn(payload,'w2_return')||Object.hasOwn(payload,'command_key'))throw conflict();
  return {path:path==='/submit'?'/owner/v1/job/submit-w2':'/owner/v1/job/preview-w2',
    payload:{...payload,command_key:intent.command_key,w2_return:intent.w2_return}};
}

/** This gate runs before legacy normalization, routing, or any write. It grants no new owner authority. */
export function assertW2PrivateSubmission(payload) {
  assertW2OrdinarySubmission(payload);
  checkedIntent(payload.assignment.request_id,{request_id:payload.assignment.request_id,
    command_key:payload.command_key,w2_return:payload.w2_return});
}

export function assertW2SubmitReceipt(intent,reply,{allowLaterStates=true}={}) {
  const selected=normalizeW2Horizon(intent.w2_return), returned=reply?.w2_return;
  const states=allowLaterStates?['pending','admitted','gap','terminal']:['pending'];
  if(reply?.request_id!==intent.request_id||!states.includes(returned?.state)||
    !exact(returned.horizon,['kind','seconds','minimum_seconds'])||
    returned.horizon.kind!==selected.kind||returned.horizon.seconds!==selected.seconds||
    returned.horizon.minimum_seconds!==selected.minimum_seconds) {
    throw Object.assign(new Error('The bridge did not return an exact W2 submit receipt; reconcile the saved original request, with no legacy fallback'),
      {local_code:'w2_submit_unconfirmed',request_certainty:'unconfirmed'});
  }
}

/** Compare recovery to the original keyed consent without changing owner scope or negotiating another horizon. */
export function expectedW2ReadbackHorizon(requestId,savedIntent) {
  if(savedIntent===null||savedIntent===undefined)return null;
  return normalizeW2Horizon(checkedIntent(requestId,savedIntent).w2_return);
}
