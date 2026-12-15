import {executeProtocolOwnerCommand} from './protocol-owner-command.mjs';
import {redactSinkText} from './redaction.mjs';

export const REQUESTER_CANCEL_REASON_MAX_BYTES=512;
export function requesterCancelReason(value) {
  if(value===undefined||value===null)return null;
  if(typeof value!=='string'||!value||Buffer.byteLength(value)>REQUESTER_CANCEL_REASON_MAX_BYTES)
    throw new Error(`invalid reason: provide a short cancellation note of 1 to ${REQUESTER_CANCEL_REASON_MAX_BYTES} UTF-8 bytes, or omit reason`);
  // Cancellation reasons are retained in job and lifecycle records.
  return redactSinkText(value);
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
