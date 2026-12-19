import { createHash } from 'node:crypto';

// This is only a correlation stamp on an already authenticated owner response.
// It binds the expected_revision supplied on the wire, not a Store revision
// claim. An ordinary Store answer receipt is revision-agnostic; only the
// native command ledger verifies its expected revision. The stamp confers no
// authority, and neither the command key nor the answer is echoed.
export function answerReceiptProof({id,question_id:questionId,command_key:key,expected_revision:revision,text}={}) {
  if(typeof id!=='string'||typeof questionId!=='string'||typeof key!=='string'||!key||key.length>512||
      typeof text!=='string'||(revision!=null&&(!Number.isSafeInteger(revision)||revision<0)))return null;
  return createHash('sha256').update(JSON.stringify(['dalan-owner-answer-receipt/v1',id,questionId,key,revision??null,text])).digest('hex');
}

// Called only after the owner-authenticated Store command has returned a
// committed, exactly replayed, or stale result. Ordinary replay matches the
// Store's request/question/key/text identity; this stamp binds the current
// envelope, not a historical ordinary revision. Unkeyed replies are unchanged.
export function withAnswerReceipt(result,envelope) {
  if(result?.request_id!==envelope.id||result?.question_id!==envelope.question_id||
    !(result.answered===true&&result.disposition===undefined||result.answered!==true&&result.disposition==='stale')) return result;
  const proof=answerReceiptProof(envelope);
  return proof?{...result,answer_receipt:proof}:result;
}

export function ownerQuestionReadback(listing,job,questionId) {
  if(listing?.request_id!==job||!Array.isArray(listing.questions))return undefined;
  const matches=listing.questions.filter(item=>item?.question_id===questionId);
  return matches.length===1?matches[0]:undefined;
}
