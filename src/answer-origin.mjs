// v3 W2.3 (v3:476): "Ordinary model clarification only if opted in and budgeted with exact auto-effect authority." W2b-72 (R-06c):
// an answer is a model's unless its author is proven to be a person. `dalan answer` marks every answer as a model's, with the exact
// authority the bridge checks (request, question, epoch and answer digest). Only `dalan answer --human` marks it human: it reads the
// operator key and requires the person-only terminal confirmation that `dalan approve` uses (src/human-confirmation.mjs): a person types
// back the first six characters of the answer's digest, and a pipe is refused. The bridge takes the human mark only with the operator key.
import {createHash} from 'node:crypto';
import {requireHuman} from './human-confirmation.mjs';
import {HUMAN_ANSWER_ORIGIN,MODEL_ANSWER_ORIGIN} from './w2-clarify-authority.mjs';

export const answerDigest=text=>createHash('sha256').update(text).digest('hex');

/** The marker and headers `dalan answer` adds to its journal envelope. `seam` replaces the terminal in tests. */
export async function answerMarking({human=false,id,questionId,epoch,text,questionText='',operatorKey,seam}) {
  const digest=answerDigest(text);
  if(!human) return {body:{answered_by:MODEL_ANSWER_ORIGIN,authority:{request_id:id,question_id:questionId,epoch,answer_digest:digest}},headers:{}};
  const key=operatorKey();
  await requireHuman({digest,what:`answer question ${questionId} on job ${id} as yourself`,
    preview:[`Question ${questionId} on job ${id}`,`question    ${questionText}`,`answer      ${text}`,`digest      ${digest}`].join('\n'),
    ...(seam?{human:seam}:{})});
  return {body:{answered_by:HUMAN_ANSWER_ORIGIN},headers:{'x-operator-key':key}};
}
