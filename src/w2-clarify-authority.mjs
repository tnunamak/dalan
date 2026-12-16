// v3 W2.3: "Ordinary model clarification only if opted in and budgeted with exact auto-effect authority."
// A requester model that answers an ordinary clarification needs three things: the owner's opt-in (default off), a remaining budget
// charged against the rooted chain's clarification cap, and exact authority (request, question, epoch and answer digest).
// W2b-72 (R-06c): an answer is a model's unless its author is proven to be a person. Only an answer marked human with operator
// authority (`dalan answer --human`: the operator key and a person typing back the digest at a terminal) skips this gate; an
// unmarked answer through the owner boundary, or one with the operator key alone, passes through here.
import {W2_OWNER} from './w2-effects.mjs';

/** The two clarifications a rooted chain may use (v3 SOUND P3-3/P3-4, v3 line 476). One value for the question cap and the model budget. */
export const CLARIFICATION_LIMIT=2;
export const MODEL_ANSWER_ORIGIN='model';
export const HUMAN_ANSWER_ORIGIN='human';
export const MODEL_NOT_OPTED_IN='model_answer_not_opted_in';
export const MODEL_BUDGET_EXHAUSTED='model_answer_budget_exhausted';
export const HUMAN_ANSWER_NEEDS_OPERATOR='human_answer_needs_operator';
/** W2b-72 (owner ruling): what an answer marked human proves, stored with that answer so audits can count these answers. It proves
 *  the operator key and a terminal; not proof against a local process that holds the operator key. */
export const HUMAN_ANSWER_PROOF='operator_key_and_terminal_confirmation';
/** v3 is silent on protocol jobs here and the W2b-72 brief keeps them unchanged: an unmarked answer to a protocol job keeps the
 *  prior owner rule (a marked model answer is gated there as before). */
export const PROTOCOL_UNMARKED_ANSWER_UNCHANGED=true;

const refusal=(code,message)=>Object.assign(new Error(`${code}: ${message}`),{code});

export function migrateW2ClarifyAuthority(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS w2_clarify_optin(
      owner_ref TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), updated_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS w2_clarify_answers(
      request_id TEXT NOT NULL, question_id TEXT NOT NULL, root_id TEXT NOT NULL, epoch INTEGER NOT NULL,
      answer_digest TEXT NOT NULL, at_ms INTEGER NOT NULL, PRIMARY KEY(request_id,question_id));
    CREATE INDEX IF NOT EXISTS w2_clarify_answers_root ON w2_clarify_answers(root_id);
    CREATE TRIGGER IF NOT EXISTS w2_clarify_answers_no_update BEFORE UPDATE ON w2_clarify_answers BEGIN SELECT RAISE(ABORT,'w2_clarify_answers_immutable'); END;
    CREATE TABLE IF NOT EXISTS w2_human_answers(
      request_id TEXT NOT NULL, question_id TEXT NOT NULL, epoch INTEGER NOT NULL, answer_digest TEXT NOT NULL, proof TEXT NOT NULL,
      at_ms INTEGER NOT NULL, PRIMARY KEY(request_id,question_id));
    CREATE TRIGGER IF NOT EXISTS w2_human_answers_no_update BEFORE UPDATE ON w2_human_answers BEGIN SELECT RAISE(ABORT,'w2_human_answers_immutable'); END;
  `);
}

export const modelClarificationOptedIn=(db,owner=W2_OWNER)=>db.prepare('SELECT enabled FROM w2_clarify_optin WHERE owner_ref=?').get(owner)?.enabled===1;
export function setModelClarificationOptIn(db,enabled,{owner=W2_OWNER,now=Date.now()}={}) {
  if(typeof enabled!=='boolean') throw new Error('invalid model clarification opt-in: use true or false');
  db.prepare(`INSERT INTO w2_clarify_optin(owner_ref,enabled,updated_ms) VALUES(?,?,?)
    ON CONFLICT(owner_ref) DO UPDATE SET enabled=excluded.enabled,updated_ms=excluded.updated_ms`).run(owner,enabled?1:0,now);
  return {enabled};
}

/** Refuses, before anything is written, a model answer that is not opted in, has no exact authority, or has no budget left.
 *  `question` is the stored question row; `rootId` the rooted chain's root; `digest` the sha256 of the answer text. A replay of an
 *  answer that already holds an effect row passes without a second charge. */
export function assertModelAnswer(db,{requestId,question,rootId,digest,authority,owner=W2_OWNER}) {
  // W2b-72 (P2-1): the held answer is looked up first. Its identical replay (same question, same digest) passes before the opt-in and
  // authority gates, so turning the opt-in off does not refuse an answer already given; a new answer meets every gate.
  const held=db.prepare('SELECT answer_digest FROM w2_clarify_answers WHERE request_id=? AND question_id=?').get(requestId,question.question_id);
  if(held&&held.answer_digest===digest) return {charged:false};
  if(!modelClarificationOptedIn(db,owner)) throw refusal(MODEL_NOT_OPTED_IN,'the owner has not allowed a model to answer clarifications; the question stays parked for the owner');
  const exact=authority&&typeof authority==='object'&&authority.request_id===requestId&&authority.question_id===question?.question_id&&
    authority.epoch===question.epoch&&authority.answer_digest===digest;
  if(!exact) throw refusal('model_answer_authority_mismatch','a model answer must name this request, question, epoch and answer digest exactly');
  if(held) return {charged:false};
  const used=db.prepare('SELECT count(*) n FROM w2_clarify_answers WHERE root_id=?').get(rootId).n;
  if(used>=CLARIFICATION_LIMIT) throw refusal(MODEL_BUDGET_EXHAUSTED,`this job chain has already spent its ${CLARIFICATION_LIMIT} model-answered clarifications; the question stays parked for the owner`);
  return {charged:true};
}

/** Called in the answer's own transaction, after the answer is stored: one effect row per answered clarification. */
export function recordModelAnswer(db,{requestId,questionId,rootId,epoch,digest,now=Date.now()}) {
  db.prepare('INSERT OR IGNORE INTO w2_clarify_answers(request_id,question_id,root_id,epoch,answer_digest,at_ms) VALUES(?,?,?,?,?,?)')
    .run(requestId,questionId,rootId,epoch,digest,now);
}

/** W2b-72 (P1-2): called in the answer's own transaction, after an answer marked human is stored, with exactly what it proved. */
export function recordHumanAnswer(db,{requestId,questionId,epoch,digest,now=Date.now()}) {
  db.prepare('INSERT OR IGNORE INTO w2_human_answers(request_id,question_id,epoch,answer_digest,proof,at_ms) VALUES(?,?,?,?,?,?)')
    .run(requestId,questionId,epoch,digest,HUMAN_ANSWER_PROOF,now);
}

/** The origin stored with an answer: {answered_by:'human',proof}, {answered_by:'model'}, or null for one stored without a mark. */
export function answerOriginOf(db,requestId,questionId) {
  const person=db.prepare('SELECT proof FROM w2_human_answers WHERE request_id=? AND question_id=?').get(requestId,questionId);
  if(person) return {answered_by:HUMAN_ANSWER_ORIGIN,proof:person.proof};
  return db.prepare('SELECT 1 FROM w2_clarify_answers WHERE request_id=? AND question_id=?').get(requestId,questionId)?{answered_by:MODEL_ANSWER_ORIGIN}:null;
}
