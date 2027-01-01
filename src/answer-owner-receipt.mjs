import { createHash } from 'node:crypto';

// This is only a correlation stamp on an already authenticated owner response.
// It grants no authority, and neither the command key nor the answer is echoed.
export function answerReceiptProof({id,question_id:questionId,command_key:key,expected_revision:revision,text}={}) {
  if(typeof id!=='string'||typeof questionId!=='string'||typeof key!=='string'||!key||key.length>512||
      typeof text!=='string'||(revision!=null&&(!Number.isSafeInteger(revision)||revision<0)))return null;
  return createHash('sha256').update(JSON.stringify(['dalan-owner-answer-receipt/v1',id,questionId,key,revision??null,text])).digest('hex');
}

// Called only after the owner-authenticated Store command has returned a
// committed or exactly replayed result. Unkeyed replies keep their old shape.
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

export const shellId=id=>/^[A-Za-z0-9._:-]+$/.test(id)?id:"'"+id.replaceAll("'","'\"'\"'")+"'";
// Only a pending clarification gets a suggested command, never an owner-only decision.
export function ownerQuestionCommands(listing,job) {
  if(listing?.available===false||!Array.isArray(listing?.questions))return listing;
  const now=Date.parse(listing.bridge_time);
  return {...listing,questions:listing.questions.map(q=>{
    if(typeof q?.question_id!=='string'||!q.question_id||q.question_id.startsWith('-')||q.answered_at||q.answer!=null||q.consumed_at||
      q.answerable===false||q.disposition==='declined'||q.purpose&&q.purpose!=='clarification'||
      q.park&&(q.park.state!=='parked'||q.park.respondent==='human_owner'||Date.parse(q.park.expires_at)<=now))return q;
    return {...q,answer_command:`dalan answer ${shellId(job)} ${shellId(q.question_id)} "YOUR ANSWER"`};
  })};
}
