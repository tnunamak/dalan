import {executeProtocolOwnerCommand} from './protocol-owner-command.mjs';
import {redactSinkText} from './redaction.mjs';

export const REQUESTER_CANCEL_REASON_MAX_BYTES=512;
const invalidCancelReason=()=>Object.assign(
  new Error(`invalid reason: provide a short cancellation note of 1 to ${REQUESTER_CANCEL_REASON_MAX_BYTES} UTF-8 bytes, or omit reason`),
  {code:'invalid_cancel_reason',local_code:'invalid_cancel_reason'});
export function validateRequesterCancelReason(value) {
  if(value===undefined||value===null)return null;
  if(typeof value!=='string'||!value||value.includes('\u0000')||Buffer.byteLength(value)>REQUESTER_CANCEL_REASON_MAX_BYTES)
    throw invalidCancelReason();
  return value;
}
export function requesterCancelReason(value) {
  const text=validateRequesterCancelReason(value);
  // Cancellation reasons are retained in job and lifecycle records.
  return text===null?null:redactSinkText(text);
}
export function cancelJsonRequested(args) {
  for(let i=0;i<args.length;i++) {
    if(args[i]==='--reason') i++;
    else if(args[i]==='--json') return true;
  }
  return false;
}
export function localCancelArguments(args) {
  let id,reason,hasReason=false;
  for(let i=0;i<args.length;i++) {
    const token=args[i];
    if(token==='--json') continue;
    if(token==='--reason') {
      if(hasReason||i+1>=args.length) throw invalidCancelReason();
      hasReason=true;
      reason=validateRequesterCancelReason(args[++i]);
    } else {
      if(id!==undefined||token.startsWith('--')) throw new Error('usage: dalan cancel ID [--reason TEXT] [--json]');
      id=token;
    }
  }
  if(!id) throw new Error('cancel requires request id');
  return {id,reason};
}

const flatten=receipt=>({...receipt.value,revision:receipt.revision});
export function answerProtocolQuestion(store,id,questionId,text,ownerToken,ctx,authority) {
  return store.transaction(()=>{
    // A human-only question needs operator authority before anything, including a keyed replay of the operator's own
    // receipt: the command ledger returns a prior receipt before the mutation (and its check) runs. Owner first, so a
    // caller without the owner capability learns nothing about the question.
    store.owner(id,ownerToken);
    store.assertAnswerAuthority(id,questionId,authority);
    return flatten(executeProtocolOwnerCommand(store,id,ownerToken,
    {...ctx,operation:'answer',args:{questionId,text}},()=>{
      const value=store.answerQuestionInTransaction(id,questionId,text,false,authority);
      store.protocolEventInTransaction(id,'answered',{question_id:questionId});
      return value;
    }));
  });
}
export function cancelProtocolJob(store,id,reason,ownerToken,ctx) {
  return store.transaction(()=>flatten(executeProtocolOwnerCommand(store,id,ownerToken,
    {...ctx,operation:'cancel',args:{reason}},()=>{
      const row=store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
      if(!row||['finished','cancelled'].includes(row.status))
        throw Object.assign(new Error('TERMINAL: assignment is terminal'),{code:'TERMINAL'});
      const value=store.cancelInTransaction(id,reason);
      store.protocolEventInTransaction(id,'cancelled',{reason});
      return value;
    })));
}
