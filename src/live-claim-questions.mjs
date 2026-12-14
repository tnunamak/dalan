// A question from an expired or replaced claim grants no authority to answer. A parked question (v3 W2.3) is the
// exception: its run is over by design, and the question stays answerable until its own deadline while the job is open.
export function liveClaimQuestions(row, questions, now = Date.now()) {
  const open = question => !question.answered_at && question.answer == null && question.disposition !== 'declined';
  const parked = ['queued', 'claimed'].includes(row.status)
    ? questions.filter(question => open(question) && question.park?.state === 'parked' && Date.parse(question.park.expires_at) > now) : [];
  const claim = row.claim;
  if (row.status !== 'claimed' || claim?.state !== 'active' || !(Date.parse(claim.lease_expires_at) > now)) return parked;
  return [...parked, ...questions.filter(question => open(question) && !question.park &&
    question.epoch === claim.epoch && question.claim_id === claim.claim_id)];
}
