import assert from 'node:assert/strict';
import { withAnswerReceipt } from '../answer-owner-receipt.mjs';

// The fake bridge survives facade restarts. Record the accepted command in
// that bridge's state before responding, and keep the answer on owner readback.
export function fixtureOwnerAnswers(job) {
  const recorded=new Map();
  return {
    record(envelope) {
      assert.equal(envelope.id,job);
      const {question_id:questionId,text}=envelope;
      const reply=withAnswerReceipt({request_id:job,question_id:questionId,answered:true},envelope);
      assert.ok(reply.answer_receipt,'fixture answer requires a complete keyed command');
      const prior=recorded.get(questionId);
      if(prior) {
        assert.equal(reply.answer_receipt,prior.reply.answer_receipt,'fixture answer conflict');
        return {...prior.reply};
      }
      recorded.set(questionId,{reply,text});
      return {...reply};
    },
    listing(questions) {
      const visible=new Map(questions.map(question=>[question.question_id,question]));
      for(const [questionId,{text}] of recorded) {
        const question=visible.get(questionId)??{question_id:questionId,purpose:'clarification'};
        visible.set(questionId,{...question,answer:text,answered_at:'fixture'});
      }
      return {request_id:job,questions:[...visible.values()]};
    },
  };
}
