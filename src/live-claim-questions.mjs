// A question from an expired or replaced claim grants no authority to answer.
export function liveClaimQuestions(row, questions, now = Date.now()) {
  const claim = row.claim;
  if (row.status !== 'claimed' || claim?.state !== 'active' || !(Date.parse(claim.lease_expires_at) > now)) return [];
  return questions.filter(question => !question.answered_at && question.answer == null && question.disposition!=='declined' &&
    question.epoch === claim.epoch && question.claim_id === claim.claim_id);
}
