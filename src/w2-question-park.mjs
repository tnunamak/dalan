// v3 W2.3: park the need-input, not the worker. A worker's question on an ordinary job ends that run's grant at once:
// the question is parked with its own deadline, the old epoch is fenced, and the lane stays charged until W1 has stop
// proof (the worker releases, or stop is proved; an owner abandon is only a stop request, never proof). An answer
// makes the job input_ready; a new claim at a new epoch consumes the answer exactly once. Expiry, decline and a job
// deadline that passes with an accepted but unconsumed answer each end the job blocked with their own typed reason.
import {createHash} from 'node:crypto';
import { continuingEvent } from './continuing-events.mjs';

// v3 W2.3 proposed default: a parked question waits at most 72 hours, and never past the job's own W4 deadline.
export const QUESTION_PARK_MAX_MS = 72 * 60 * 60 * 1000;
// The W1 stop_unproved hold reason that marks a run fenced by its own question. It is never revived.
export const PARK_HOLD_REASON = 'question_parked';
export const PARK_STATES = Object.freeze(['parked', 'input_ready', 'consumed', 'expired', 'declined', 'retired', 'no_successor']);
const OPEN_STATES = "('parked','input_ready')";

export function migrateQuestionParks(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS question_parks(
      request_id TEXT NOT NULL, question_id TEXT NOT NULL, epoch INTEGER NOT NULL, claim_id TEXT NOT NULL,
      purpose TEXT NOT NULL, respondent TEXT NOT NULL CHECK(respondent IN ('parent_agent','human_owner')),
      checkpoint_seq INTEGER, checkpoint_intent TEXT, parked_at TEXT NOT NULL, expires_ms INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('parked','input_ready','consumed','expired','declined','retired','no_successor')),
      answer_digest TEXT, answered_at TEXT, successor_claim_id TEXT, successor_epoch INTEGER,
      ended_at TEXT, end_reason TEXT,
      PRIMARY KEY(request_id,question_id));
    CREATE INDEX IF NOT EXISTS question_parks_open ON question_parks(request_id) WHERE state IN ${OPEN_STATES};`);
  if(!db.prepare("SELECT 1 FROM pragma_table_info('question_parks') WHERE name='checkpoint_intent'").get())
    db.exec('ALTER TABLE question_parks ADD COLUMN checkpoint_intent TEXT');
  const columns = new Set(db.prepare("PRAGMA table_info(question_parks)").all().map(column => column.name));
  if (!columns.has('reminder_count')) db.exec('ALTER TABLE question_parks ADD COLUMN reminder_count INTEGER NOT NULL DEFAULT 0');
  if (!columns.has('reminder_next_ms')) db.exec('ALTER TABLE question_parks ADD COLUMN reminder_next_ms INTEGER NOT NULL DEFAULT 0');
  db.exec("CREATE INDEX IF NOT EXISTS question_parks_reminder_due ON question_parks(reminder_next_ms,parked_at) WHERE state='parked' AND respondent='parent_agent'");
}

export function questionReminderInterval(value) {
  const minutes = /^\d{1,4}$/.test(value ?? '') ? Number(value) : 10;
  return (minutes >= 1 && minutes <= 1440 ? minutes : 10) * 60_000;
}

export const obligationId = (id, questionId) => `${id}:${questionId}`;
export const openPark = (db, id) =>
  db.prepare(`SELECT * FROM question_parks WHERE request_id=? AND state IN ${OPEN_STATES} ORDER BY rowid DESC LIMIT 1`).get(id) ?? null;
export const parkFor = (db, id, questionId) =>
  db.prepare('SELECT * FROM question_parks WHERE request_id=? AND question_id=?').get(id, questionId) ?? null;
// SQL for list and sweep filters: true while the job is waiting for an answer.
export const PARKED_SQL = alias => `EXISTS(SELECT 1 FROM question_parks qp WHERE qp.request_id=${alias}.request_id AND qp.state='parked')`;
export const OPEN_PARK_SQL = alias => `EXISTS(SELECT 1 FROM question_parks qp WHERE qp.request_id=${alias}.request_id AND qp.state IN ${OPEN_STATES})`;

const typed = (error, message, extra = {}) => Object.assign(new Error(JSON.stringify({ error, message, ...extra })), { code: error });

export const jobParkedRefusal = id => typed('job_parked',
  `Request ${id} is waiting for an answer to its question. It comes back to the queue when the answer arrives. This affects only ${id}.`, { request_id: id });
export const runFencedRefusal = (id, claimId, park) => typed('question_parked',
  `You asked question ${park.question_id} on ${id}, so this run's claim ${claimId} is over. Stop work on this job, and call release with this claim if your tools include it. ${park.state === 'retired' ? 'The earlier job has ended and will not return to the queue.' : 'The job comes back to the queue with the answer, and a new claim continues it.'}`,
  { request_id: id, question_id: park.question_id });
export const answerNotConsumedRefusal = (id, park) => typed('answer_not_consumed',
  `Question ${park.question_id} on ${id} has its answer, and this run has not read it yet. Call consume_answer with this claim and question_id ${park.question_id} first; ask a new question only after that. This affects only ${id}.`,
  { request_id: id, question_id: park.question_id });
export const parkedHolderRefusal = (id, park) => typed('stop_unproved',
  `Request ${id} has its answer, but the run that asked question ${park.question_id} has not released its claim, and nothing proves it stopped. Pick other work; the job starts when that run releases or its stop is proved. This affects only ${id}.`,
  { request_id: id, epoch: park.epoch });

// Called inside the ask transaction, after the job_questions row is written.
export function parkQuestionInTransaction(store, claim, question) {
  const { db } = store, id = claim.request_id, at = store.stamp(), now = store.nowMs();
  const purpose = question.purpose ?? 'clarification';
  // The W4 obligation clamps to the job's own deadline and refuses one already due (deadline_unverified).
  store.settlement.reserveObligationInTransaction({ kind: 'clarification', obligationId: obligationId(id, question.questionId),
    requestId: id, dueMs: now + QUESTION_PARK_MAX_MS });
  const jobDue = store.settlement.deadlineMs(id);
  const expires = Math.min(now + QUESTION_PARK_MAX_MS, jobDue ?? Infinity);
  const checkpoint = db.prepare('SELECT seq,intent FROM work_checkpoints WHERE request_id=? AND worker=? AND epoch<=? ORDER BY seq DESC LIMIT 1')
    .get(id, claim.worker, claim.epoch);
  db.prepare(`INSERT INTO question_parks(request_id,question_id,epoch,claim_id,purpose,respondent,checkpoint_seq,checkpoint_intent,parked_at,expires_ms,state)
    VALUES(?,?,?,?,?,?,?,?,?,?,'parked')`).run(id, question.questionId, claim.epoch, claim.claim_id, purpose,
    purpose === 'clarification' ? 'parent_agent' : 'human_owner', checkpoint?.seq??null, checkpoint?.intent??null, at, expires);
  // The run's grant ends now: its lease is over and the W1 hold keeps its lane charged until stop proof.
  store.endLeaseNowInTransaction(id, claim.claim_id);
  store.holdStopUnprovedInTransaction(claim, PARK_HOLD_REASON);
  continuingEvent(db, id, 'question_parked', at, claim, `park:${question.questionId}`);
  return { state: 'parked', question_id: question.questionId, expires_at: new Date(expires).toISOString(),
    next: 'release', message: `Question ${question.questionId} is parked. This run is over: stop work on this job, and call release with your claim if your tools include it. The job comes back to the queue when the answer arrives, and a new claim reads the answer with consume_answer.` };
}

export function answerParkedInTransaction(store, park, text, digest) {
  const { db } = store, id = park.request_id, at = store.stamp();
  db.prepare('UPDATE job_questions SET answer=?,answered_at=?,answer_digest=? WHERE request_id=? AND question_id=?').run(text, at, digest, id, park.question_id);
  db.prepare("UPDATE question_parks SET state='input_ready',answer_digest=?,answered_at=? WHERE request_id=? AND question_id=? AND state='parked'")
    .run(digest, at, id, park.question_id);
  store.settlement.settleObligationInTransaction('clarification', obligationId(id, park.question_id), 'completed');
  const claim = { claim_id: park.claim_id, epoch: park.epoch };
  store.lifecycle(id, 'waiting', 'owner', `question:answer:${park.question_id}`, claim);
  continuingEvent(db, id, 'input_ready', at, claim, `input_ready:${park.question_id}`);
  return { request_id: id, question_id: park.question_id, answered: true, answer_digest: digest };
}

const latestAnswerPark=(db,id)=>openPark(db,id)??db.prepare(
  "SELECT * FROM question_parks WHERE request_id=? AND state='consumed' ORDER BY rowid DESC LIMIT 1").get(id);
function parkedQuestion(db,park) {
  const q=db.prepare('SELECT * FROM job_questions WHERE request_id=? AND question_id=?').get(park.request_id,park.question_id);
  const deny=()=>{ throw typed('parked_answer_unverified','The original parked answer or checkpoint cannot be verified; no answer was released.'); };
  if(!q||q.epoch!==park.epoch||typeof q.answer!=='string'||q.answer_digest!==park.answer_digest||
    createHash('sha256').update(q.answer).digest('hex')!==park.answer_digest) deny();
  if(park.checkpoint_seq!==null) {
    const saved=db.prepare('SELECT intent,summary,artifact_refs FROM work_checkpoints WHERE request_id=? AND seq=? AND worker=? AND epoch<=?')
      .get(park.request_id,park.checkpoint_seq,q.worker,park.epoch);
    if(!saved||(park.checkpoint_intent!==null&&park.checkpoint_intent!==saved.intent)) deny();
    let refs;
    try { refs=JSON.parse(saved.artifact_refs); } catch { deny(); }
    if(typeof saved.summary!=='string'||!Array.isArray(refs)||refs.some(x=>typeof x?.artifact_id!=='string')||
      createHash('sha256').update(JSON.stringify([saved.summary,refs.map(x=>x.artifact_id)])).digest('hex')!==saved.intent) deny();
  }
  return q;
}

export function assertParkedAnswerReady(db,id) {
  const park=latestAnswerPark(db,id);
  if(park&&['input_ready','consumed'].includes(park.state)) parkedQuestion(db,park);
}

// A successor claim (a later epoch) reads the parked answer exactly once.
export function consumeParkedInTransaction(store, park, claim) {
  const { db } = store, id = park.request_id;
  if (park.state === 'consumed' && park.successor_claim_id === claim.claim_id) {
    const question=parkedQuestion(db,park);
    return { question_id: park.question_id, question: question.text, answer: question.answer, duplicate: true };
  }
  if (claim.epoch <= park.epoch) throw runFencedRefusal(id, claim.claim_id, park);
  if (park.state === 'declined') return { question_id: park.question_id, answer: null, duplicate: false, disposition: 'declined' };
  if (park.state !== 'input_ready') throw Object.assign(new Error(park.state === 'parked' ? 'NO_ANSWER: question has not been answered' :
    `STALE_EPOCH: this question's answer was already used or the question ended (${park.state})`), { code: park.state === 'parked' ? 'NO_ANSWER' : 'STALE_EPOCH' });
  const question=parkedQuestion(db,park), at=store.stamp();
  db.prepare("UPDATE question_parks SET state='consumed',successor_claim_id=?,successor_epoch=?,ended_at=? WHERE request_id=? AND question_id=? AND state='input_ready'")
    .run(claim.claim_id, claim.epoch, at, id, park.question_id);
  db.prepare('UPDATE job_questions SET consumed_at=? WHERE request_id=? AND question_id=?').run(at, id, park.question_id);
  store.lifecycle(id, 'working', `worker:${claim.subject}`, `question:consume:${park.question_id}`, claim);
  return { question_id: park.question_id, question: question.text, answer: question.answer, duplicate: false };
}

// What a new claim learns about the parked answer it must consume.
export function parkedAnswerForClaim(db, id, epoch) {
  const park=latestAnswerPark(db,id);
  if (!park || epoch <= park.epoch || !['input_ready','consumed'].includes(park.state)) return null;
  const q=parkedQuestion(db,park);
  // An earlier successor read the answer and then stopped: this run gets the same answer to continue with, not a second consume.
  if (park.state === 'consumed') return epoch > park.successor_epoch ? { question_id: park.question_id, question: q.text, answer: q.answer,
    asked_in_epoch: park.epoch, consumed_in_epoch: park.successor_epoch, checkpoint_seq: park.checkpoint_seq, answer_digest:park.answer_digest,
    next: 'An earlier run already consumed this answer. Continue the work with it from the last checkpoint; do not call consume_answer.' } : null;
  if (park.state !== 'input_ready') return null;
  return { question_id: park.question_id, question: q.text, answer: q.answer, asked_in_epoch: park.epoch, checkpoint_seq: park.checkpoint_seq, answer_digest:park.answer_digest,
    next: `Call consume_answer with this claim and question_id ${park.question_id} before you continue; then continue the work from the last checkpoint.` };
}

const REASONS = {
  question_unanswered: 'question_unanswered: the worker asked a question that was not answered before its deadline',
  question_declined: 'question_declined: the owner declined to answer the worker\'s question',
  input_ready_deadline: 'input_ready_deadline: the question was answered, but no new run read the answer before its deadline',
};

// Ends the parked job blocked, with the bridge as the reporter. state: the park's final state.
export function endParkedJobInTransaction(store, park, reason, state) {
  const { db } = store, id = park.request_id, at = store.stamp();
  db.prepare(`UPDATE question_parks SET state=?,ended_at=?,end_reason=? WHERE request_id=? AND question_id=? AND state IN ${OPEN_STATES}`)
    .run(state, at, reason, id, park.question_id);
  const claim = { claim_id: park.claim_id, epoch: park.epoch };
  continuingEvent(db, id, 'blocked', at, claim, reason);
  const a = db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
  if (a?.status === 'queued' || a?.status === 'claimed') store.systemTerminalReportInTransaction(id, claim, 'blocked', REASONS[reason],
    `${REASONS[reason]}. Question ${park.question_id} was asked in epoch ${park.epoch}.${state === 'no_successor' ? ' The accepted answer is kept on the question.' : ''}`, reason);
}

// A finish or cancel supersedes any parked question: it is retired and its deadline obligation settled.
export function retireParksInTransaction(store, id, outcome = 'cancelled') {
  const { db } = store, at = store.stamp();
  for (const park of db.prepare(`SELECT * FROM question_parks WHERE request_id=? AND state IN ${OPEN_STATES}`).all(id)) {
    db.prepare("UPDATE question_parks SET state='retired',ended_at=?,end_reason=? WHERE request_id=? AND question_id=?").run(at, outcome, id, park.question_id);
    store.settlement.settleObligationInTransaction('clarification', obligationId(id, park.question_id), outcome);
  }
}

// Registered once per Store: the W4 drain ends a due question and a due job with an open park.
export function registerParkSettlement(store) {
  store.settlement.registerKind('clarification', e => {
    const park = store.db.prepare("SELECT * FROM question_parks WHERE request_id=? AND request_id||':'||question_id=?").get(e.request_id, e.obligation_id);
    if (park?.state === 'parked') endParkedJobInTransaction(store, park, 'question_unanswered', 'expired');
    return { outcome: 'expired' };
  });
  store.settlement.onJobDeadline((e, a) => {
    const park = openPark(store.db, e.request_id);
    if (!park) return null;
    if (park.state === 'parked')
      return { outcome: 'blocked', end: () => endParkedJobInTransaction(store, park, 'question_unanswered', 'expired') };
    // A later run holds the answered job: it is not a no-successor end. Leave it to the ordinary claimed-job
    // deadline (the held-epoch hook, else the settlement default), whose finish path keeps the holder's output.
    if (store.db.prepare("SELECT 1 FROM claims WHERE request_id=? AND state='active' AND epoch>?").get(e.request_id, park.epoch))
      return null;
    return { outcome: 'blocked', end: () => endParkedJobInTransaction(store, park, 'input_ready_deadline', 'no_successor') };
  });
}

// v3 W2.3 cap input for the W2 continuation owner: clarifications issued on a job chain's root (the root and every
// correction or follow-up descending from it).
export function clarificationsUsed(db, rootRef) {
  return db.prepare(`WITH RECURSIVE chain(id) AS (
      VALUES(?) UNION
      SELECT r.request_id FROM job_revisions r JOIN chain c ON r.prior_id=c.id UNION
      SELECT f.request_id FROM job_follows f JOIN chain c ON f.prior_id=c.id)
    SELECT count(*) n FROM chain c JOIN job_questions q ON q.request_id=c.id WHERE q.purpose='clarification'`).get(rootRef).n;
}
