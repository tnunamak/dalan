// Requester-side journal for `dalan answer`.
//
// The server applies one answer per question and replays a stored receipt for an exact retry of
// {command_key, expected_revision, text}. A retry that changes the expected revision does not replay: it gets
// a conflict. The requester saves the exact envelope before sending and reuses it after an uncertain reply.
// A definite revision refusal followed by a read of the still-open question permits saving a newer revision.
//
// FROZEN INTERFACE (later PRs, such as the dalan mcp answer tools and the restore check, build on exactly this):
//   prepare(job, questionId, text, deps)  -> prepared
//       Validate the input, then resume the saved attempt or save a new one. Same text resumes. Different text
//       throws answer_text_mismatch with no network call. A new attempt reads the revision once (deps.readRevision)
//       and saves {key, expected_revision, text} before anything is sent. Throws invalid_answer for a blank answer,
//       an invalid question ID, or text over 4096 UTF-8 BYTES (the server counts bytes, not characters). It never truncates.
//   send(prepared, deps)                  -> reply
//       Send the saved envelope (deps.post). A lost reply or timeout re-sends the identical envelope, original key and
//       original expected revision. command_conflict, revision_conflict, answer_conflict
//       and ALREADY_ANSWERED are settled by reading the question back (deps.readQuestion): equal text is confirmed;
//       an ended question settles stale/digest-only, otherwise a different answer is a conflict. A revision_conflict on an
//       open unanswered question can prepare the same answer with a newer revision before retrying. Retention or authority loss marks
//       the journal "unknown" and throws answer_state_unknown; a later run with the same text resumes and re-sends
//       the saved attempt. An unmatched successful response parks that exact attempt for readback only.
//   reconcile(job, questionId, deps)      -> {state, ...}   (never sends an answer)
//       Settle a saved attempt by reading the server back (deps.readQuestion). state is one of:
//       "none" (no journal) | "committed" | "stale" (grant ended; the answer was not applied) | "confirmed" (the server holds our text; the journal is now committed) |
//       "pending" (the server has no answer and the question is still answerable; the saved envelope can still be sent) |
//       "conflict" (the server holds a different answer) | "unknown" (the server cannot be asked).
//   deps: {receiptsDir, io (fs, injectable for tests), readRevision() -> integer|null, post(envelope) -> reply, readQuestion() -> {answer,state?,disposition?,park?:{state,expires_at?}}|undefined,
//          attempts=3, retryDelayMs=200, sleep}. Only the members a function uses are needed.
//   answerThroughJournal(...) is prepare() then send(), for the CLI.
//
// File: <receipts>/<job>.answers/<question>.json, mode 0600, fsync on file and directory.
//   {v:1, job, question_id, key:"answer:<question_id>", text, expected_revision, state}
// A committed or stale entry uses text_sha256 instead of plaintext. Legacy committed entries become digest-only
// when prepare or reconcile touches that question; there is no sweep.
// state: "prepared" (envelope saved, outcome not known) | "committed" (the server applied it or holds the same
// answer) | "unknown" (the server cannot be asked: retention or authority loss).
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { answerReceiptProof } from './answer-owner-receipt.mjs';
import { withPrivateStateLock } from './private-state-transaction.mjs';
import { acquirePrivateLock } from './service-update-lock.mjs';

const JOB_ID = /^[-\w]{8,128}$/;
const QUESTION_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
export const MAX_ANSWER_BYTES = 4096;
const STATES = new Set(['prepared', 'committed', 'stale', 'unknown', 'receipt_unconfirmed']);
const digestOnly = state => state === 'committed' || state === 'stale';
const READBACK = /command_conflict|revision_conflict|answer_conflict|ALREADY_ANSWERED/;
const STATE_LOST = /TOMBSTONE|invalid owner capability|unauthorized|no job ".*" in this bridge home|owner capability/i;

export class AnswerJournalError extends Error {
  constructor(code, message, fix = []) { super(message); this.code = code; this.kind = 'local'; this.fix = fix; }
}

// Preserve existing names that fit a portable directory entry. The long form uses a separate namespace.
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const fileStem = questionId => questionId.replace(/[^A-Za-z0-9_-]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
export function journalPath(receiptsDir, job, questionId) {
  const legacy = `${fileStem(questionId)}.json`;
  return path.join(receiptsDir, `${job}.answers`,
    Buffer.byteLength(legacy) <= 255 ? legacy : `~${sha256(questionId)}.json`);
}

const modelFilename = (handle, questionId) => `+model+${sha256(JSON.stringify([handle,questionId]))}.json`;
const modelFile = (receiptsDir, job, handle, questionId) => path.join(receiptsDir, `${job}.answers`,modelFilename(handle,questionId));
const modelKey = (handle,questionId,epoch) => `model-answer:${sha256(JSON.stringify([handle,questionId,epoch]))}`;
function validatedModel(entry,file,job) {
  const ok = entry?.kind==='continuing_model' && entry.v===1 && entry.job===job &&
    typeof entry.handle==='string' && /^sg_[A-Za-z0-9_-]{16,128}$/u.test(entry.handle) &&
    typeof entry.question_id==='string' && QUESTION_ID.test(entry.question_id) &&
    Number.isSafeInteger(entry.expected_revision) && entry.expected_revision>=0 &&
    typeof entry.text_sha256==='string' && /^[a-f0-9]{64}$/u.test(entry.text_sha256) &&
    !Object.hasOwn(entry,'text') && STATES.has(entry.state) &&
    entry.key===modelKey(entry.handle,entry.question_id,entry.expected_revision) &&
    path.basename(file)===modelFilename(entry.handle,entry.question_id);
  if (!ok) throw corruptJournal(file);
  return entry;
}

function fsyncDir(dir, io = fs) {
  const fd = io.openSync(dir, 'r');
  try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
}
// Write the bytes to a private temp file in the target directory and fsync it. The caller publishes it.
function stage(file, entry, io = fs) {
  const tmp = path.join(path.dirname(file), `.answer-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  const fd = io.openSync(tmp, 'wx', 0o600);
  try {
    try { io.writeFileSync(fd, JSON.stringify(entry) + '\n'); io.fsyncSync(fd); }
    finally { io.closeSync(fd); }
  } catch (error) {
    try { io.rmSync(tmp, { force: true }); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'answer journal staging failed and temporary cleanup was not confirmed'); }
    throw error;
  }
  return tmp;
}

function parseJournal(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function corruptJournal(file) {
  return new AnswerJournalError('answer_journal_corrupt', `the answer journal ${file} is unreadable. It is the only record of an answer that may already be sent, so it was left as it is`,
    ['read GET /questions with `dalan questions REQUEST_ID` to see whether the question has an answer', 'remove the journal file only after you have checked']);
}

function validatedJournal(entry, file, job, questionId) {
  const legacyText = entry && typeof entry.text === 'string' && !Object.hasOwn(entry, 'text_sha256');
  const committedDigest = digestOnly(entry?.state) && !Object.hasOwn(entry, 'text')
    && typeof entry.text_sha256 === 'string' && /^[a-f0-9]{64}$/u.test(entry.text_sha256);
  const ok = entry && entry.v === 1 && entry.job === job && entry.question_id === questionId && entry.key === `answer:${questionId}`
    && (legacyText || committedDigest) && STATES.has(entry.state)
    && (entry.expected_revision === null || Number.isSafeInteger(entry.expected_revision) && entry.expected_revision >= 0);
  if (!ok) throw corruptJournal(file);
  return entry;
}

export function readJournal(file, job, questionId, io = fs) {
  let text;
  try { text = io.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return validatedJournal(parseJournal(text), file, job, questionId);
}

/** Inspect a directory entry without returning or changing the saved answer. */
export function inspectJournalFile(receiptsDir, job, name, { validateLegacy = false } = {}) {
  const badName = () => new AnswerJournalError('unexpected_journal_name', 'noncanonical answer journal filename');
  const unsafeFile = () => new AnswerJournalError('unsafe_journal_entry', 'answer journal is not a regular file');
  if (!JOB_ID.test(job) || typeof name !== 'string' || path.basename(name) !== name || !name.endsWith('.json')) throw badName();
  const file = path.join(receiptsDir, `${job}.answers`, name);
  const model = name.startsWith('+model+');
  const hashed = name.startsWith('~');
  let questionId;
  if (model) {
    if (!/^\+model\+[a-f0-9]{64}\.json$/u.test(name)) throw badName();
  } else if (hashed) {
    if (!/^~[a-f0-9]{64}\.json$/u.test(name)) throw badName();
  } else {
    try { questionId = decodeURIComponent(name.slice(0, -5)); } catch { throw badName(); }
    if (!QUESTION_ID.test(questionId) || journalPath(receiptsDir, job, questionId) !== file) throw badName();
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw unsafeFile();
  // Retention has always pruned canonical encoded names without reading their contents.
  if (!hashed && !model && !validateLegacy) return { questionId, stat };
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    // Where O_NOFOLLOW is unavailable, verify the opened identity before any data read.
    for (const current of [fs.fstatSync(fd), fs.lstatSync(file)]) {
      if (!current.isFile() || current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino) throw unsafeFile();
    }
    const parsed = parseJournal(fs.readFileSync(fd, 'utf8'));
    if (model) {
      const entry = validatedModel(parsed, file, job);
      return { questionId: entry.question_id, state: entry.state, stat };
    }
    if (hashed) {
      questionId = parsed?.question_id;
      if (typeof questionId !== 'string' || !QUESTION_ID.test(questionId)) throw corruptJournal(file);
      if (journalPath(receiptsDir, job, questionId) !== file) throw badName();
    }
    const { state } = validatedJournal(parsed, file, job, questionId);
    return { questionId, state, stat };
  } finally { fs.closeSync(fd); }
}

// Create every missing directory level and fsync each new directory and its parent, so that after a crash no
// level of the path can be missing while the server already holds the answer.
function mkdirDurable(dir, io) {
  const missing = [];
  for (let d = dir; !io.existsSync(d); d = path.dirname(d)) missing.unshift(d);
  for (const d of missing) {
    try { io.mkdirSync(d, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    fsyncDir(d, io);
    fsyncDir(path.dirname(d), io);
  }
}

// Publish a new journal with no partial file visible. Returns false if another process published first.
// On return true, the file, its directory, and every directory level this call created are durable.
function createJournal(file, entry, io) {
  const dir = path.dirname(file);
  mkdirDurable(dir, io);
  const tmp = stage(file, entry, io);
  try {
    try { io.linkSync(tmp, file); } catch (error) { if (error.code === 'EEXIST') return false; throw error; }
    fsyncDir(dir, io);
    return true;
  } finally { io.rmSync(tmp, { force: true }); }
}
const journalDigest = entry => entry.text_sha256 ?? sha256(entry.text);
function refreshEntry(file, entry, io) {
  let current;
  if(entry.kind==='continuing_model'){
    try{current=validatedModel(parseJournal(io.readFileSync(file,'utf8')),file,entry.job);}
    catch(error){if(error.code==='ENOENT')current=null;else throw error;}
  }else current=readJournal(file,entry.job,entry.question_id,io);
  if(!current||current.key!==entry.key||current.expected_revision!==entry.expected_revision||
    journalDigest(current)!==journalDigest(entry))
    throw new AnswerJournalError('answer_journal_changed','The exact saved answer attempt changed. No journal data was replaced.');
  Object.assign(entry,current);
  if(!Object.hasOwn(current,'text')) delete entry.text;
  return current;
}
function setState(file, entry, state, io = fs, revision = entry.expected_revision) {
  const lock=path.join(path.dirname(file),`.state-${sha256(path.basename(file))}.lock`);
  return withPrivateStateLock(lock,()=>{
    const current=refreshEntry(file,entry,io);
    const target=digestOnly(current.state)||current.state==='receipt_unconfirmed'&&!digestOnly(state)?current.state:state;
    const expected_revision=target==='prepared'?revision:current.expected_revision;
    if(current.state===target&&expected_revision===current.expected_revision&&(!digestOnly(target)||!Object.hasOwn(current,'text')))return target;
    const next={...current,state:target,expected_revision};
    if(digestOnly(target)) {
      next.text_sha256=journalDigest(current);
      delete next.text;
    }
    const tmp=stage(file,next,io);
    try {
      io.renameSync(tmp,file);
      fsyncDir(path.dirname(file),io);
      Object.assign(entry,next);
      if(digestOnly(target)) delete entry.text;
      return target;
    } finally { io.rmSync(tmp,{force:true}); }
  });
}

function classify(error) {
  const message = String(error?.message ?? '');
  if (error?.local_code === 'unknown_request' || STATE_LOST.test(message)) return 'unknown';
  if (error?.kind === 'transport' || error?.kind === 'http' && error.http_status >= 500) return 'transport';
  if (error?.kind === 'http' && READBACK.test(message)) return 'readback';
  return 'refused';
}

function checkIds(job, questionId) {
  if (!JOB_ID.test(String(job))) throw new AnswerJournalError('invalid_answer', `invalid request ID ${JSON.stringify(String(job).slice(0, 140))}`);
  if (typeof questionId !== 'string' || !QUESTION_ID.test(questionId)) throw new AnswerJournalError('invalid_answer', 'invalid question_id: use 1 to 128 letters, digits, . _ : or -');
}
function checkInput(job, questionId, text) {
  checkIds(job, questionId);
  if (typeof text !== 'string' || !text.trim()) throw new AnswerJournalError('invalid_answer', 'answer text must not be blank');
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_ANSWER_BYTES) throw new AnswerJournalError('invalid_answer', `answer text is ${bytes} UTF-8 bytes; the limit is ${MAX_ANSWER_BYTES} bytes (not characters). Nothing was sent or saved; shorten the answer, it is never truncated`);
}

const answered = (job, questionId, extra) => ({ request_id: job, question_id: questionId, answered: true, ...extra });
const unknownError = (job, questionId, file, cause) => new AnswerJournalError('answer_state_unknown',
  `cannot tell whether the answer to ${questionId} on ${job} was applied: ${cause.message}. The saved attempt was kept and nothing new was prepared`,
  ['restore access or retention, then run the same answer command again to resume the saved attempt', `the saved attempt is in ${file}`]);

export async function prepare(job, questionId, text, { receiptsDir, readRevision, io = fs }) {
  checkInput(job, questionId, text);
  const file = journalPath(receiptsDir, job, questionId);
  let entry = readJournal(file, job, questionId, io);
  if (!entry) {
    const expected_revision = await readRevision();
    const fresh = { v: 1, job, question_id: questionId, key: `answer:${questionId}`, text, expected_revision, state: 'prepared' };
    if (createJournal(file, fresh, io)) entry = fresh;
    else { entry = readJournal(file, job, questionId, io); if (!entry) throw new AnswerJournalError('answer_journal_corrupt', 'answer journal vanished while it was created'); }
  }
  const matches = entry.text_sha256 === undefined ? entry.text === text : entry.text_sha256 === sha256(text);
  if (!matches) throw new AnswerJournalError('answer_text_mismatch',
    `question ${questionId} on ${job} already has a saved answer attempt with different text. Nothing was sent. Run the same command with the saved text to finish that attempt`,
    [`the saved attempt is in ${file}`]);
  if (digestOnly(entry.state)) await setState(file, entry, entry.state, io);
  return { job, questionId, file, entry };
}

// A question the server no longer accepts answers for: its park ended (expired, declined, retired, consumed,
// no successor) or its own state/disposition says so. A parked or timed-out question is still answerable.
const ENDED_QUESTION_STATES = new Set(['stale', 'expired', 'declined', 'closed', 'superseded', 'retired', 'no_successor', 'consumed']);
function answerable(question) {
  if (ENDED_QUESTION_STATES.has(question.state) || ENDED_QUESTION_STATES.has(question.disposition)) return false;
  const park = question.park;
  if (!park) return true;
  if (ENDED_QUESTION_STATES.has(park.state)) return false;
  // A deadline in a readback is not a terminal disposition; the local clock
  // may disagree with the bridge. Only the server's closed state settles it.
  return true;
}

// Read the question back and settle the saved attempt. Used by send() after a conflict and by reconcile().
async function settle(prepared, readQuestion, cause, io = fs) {
  const { job, questionId, file, entry } = prepared;
  let question;
  try { question = await readQuestion(); } catch (error) {
    if (classify(error) === 'unknown') {
      const state=await setState(file,entry,'unknown',io);
      if(digestOnly(state)) return {state};
      throw unknownError(job, questionId, file, error);
    }
    throw error;
  }
  refreshEntry(file,entry,io);
  if(digestOnly(entry.state))return {state:entry.state};
  if (question && question.answer === entry.text) {
    const state=await setState(file,entry,'committed',io);
    return {state:state==='committed'?'confirmed':state};
  }
  if (question && typeof question.answer === 'string') return { state: 'conflict', cause };
  if (question && !answerable(question)) return {state:await setState(file,entry,'stale',io),cause};
  return { state: 'pending', cause, open:question?.answer===null&&!question.answered_at&&!question.consumed_at };
}

const terminalReply=(job,questionId,state)=>state==='committed'
  ? answered(job,questionId,{journal:'committed'})
  : {request_id:job,question_id:questionId,disposition:'stale'};

const receiptMismatch=job=>new AnswerJournalError('answer_receipt_mismatch',
  'The bridge did not confirm the exact original answer command. The saved attempt was kept for authenticated question readback, without another send.',
  [`inspect with dalan questions ${job}`]);

async function readUnconfirmed(prepared,readQuestion,io) {
  const {job,questionId}=prepared;
  if(typeof readQuestion!=='function')throw receiptMismatch(job);
  const observed=await settle(prepared,readQuestion,undefined,io);
  if(observed.state==='confirmed'||observed.state==='committed')return answered(job,questionId,{confirmed:true});
  if(observed.state==='stale')return terminalReply(job,questionId,'stale');
  throw receiptMismatch(job);
}

export async function send(prepared, { post, readQuestion, readRevision, io = fs, attempts = 3, retryDelayMs = 200, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const { job, questionId, file, entry } = prepared;
  for (let attempt = 1; ; attempt++) {
    refreshEntry(file,entry,io);
    if(digestOnly(entry.state))return terminalReply(job,questionId,entry.state);
    if(entry.state==='receipt_unconfirmed')return readUnconfirmed(prepared,readQuestion,io);
    const envelope = { id: job, question_id: questionId, text: entry.text, command_key: entry.key, ...(entry.expected_revision === null ? {} : { expected_revision: entry.expected_revision }) };
    const proof=answerReceiptProof(envelope);
    try {
      const reply = await post(envelope);
      const stale=reply?.disposition==='stale'&&reply.answered!==true;
      const committed=reply?.answered===true&&reply.disposition===undefined;
      if(!proof||reply?.request_id!==job||reply?.question_id!==questionId||reply?.answer_receipt!==proof||!(stale||committed)) {
        const state=await setState(file,entry,'receipt_unconfirmed',io);
        if(digestOnly(state))return terminalReply(job,questionId,state);
        throw receiptMismatch(job);
      }
      if(stale) {
        const state=await setState(file,entry,'stale',io);
        return terminalReply(job,questionId,state);
      }
      const state=await setState(file,entry,'committed',io);
      const {answer_receipt: _proof, ...confirmed}=reply;
      return state==='committed'?confirmed:terminalReply(job,questionId,state);
    } catch (error) {
      const kind = classify(error);
      if (kind === 'transport' && attempt < attempts) { await sleep(retryDelayMs * attempt); continue; }
      if (kind === 'transport') throw Object.assign(error, { fix: [`the answer may or may not have been applied; run the same answer command again to re-send the saved attempt (${file})`] });
      if (kind === 'unknown') {
        const state=await setState(file,entry,'unknown',io);
        if(digestOnly(state))return terminalReply(job,questionId,state);
        throw unknownError(job, questionId, file, error);
      }
      if (kind !== 'readback') throw error;
      const settled = await settle(prepared, readQuestion, error, io);
      if (settled.state === 'confirmed'||settled.state==='committed') return answered(job, questionId, { confirmed: true });
      if(settled.state==='stale')return terminalReply(job,questionId,'stale');
      if(attempt<attempts&&settled.open&&(error.code==='revision_conflict'||error.message==='revision_conflict')&&
        Number.isSafeInteger(entry.expected_revision)&&typeof readRevision==='function') {
        const revision=await readRevision();
        if(Number.isSafeInteger(revision)&&revision>entry.expected_revision) {
          await setState(file,entry,'prepared',io,revision);
          continue;
        }
      }
      const holder = settled.state === 'conflict' ? 'a different answer is already recorded for this question' : 'the saved answer is not confirmed';
      // Only the typed refusal token is repeated, never the bridge's prose.
      const token=String(error?.code??'').match(READBACK)?.[0]??String(error?.message??'').match(READBACK)?.[0];
      throw new AnswerJournalError('answer_conflict', `Answer to ${questionId} on ${job} was not confirmed${token?` (${token})`:''}: ${holder}.`,
        [`read the original question with dalan questions ${job}`]);
    }
  }
}

export async function reconcile(job, questionId, { receiptsDir, readQuestion, io = fs }) {
  checkIds(job, questionId);
  const file = journalPath(receiptsDir, job, questionId);
  const entry = readJournal(file, job, questionId, io);
  if (!entry) return { state: 'none' };
  if (digestOnly(entry.state)) {
    return {state:await setState(file,entry,entry.state,io)};
  }
  const settled = await settle({ job, questionId, file, entry }, readQuestion, undefined, io);
  return { state: settled.state };
}

const staleAnswer = () => new AnswerJournalError(
  'answer_stale', 'The answer was not recorded because the question was closed or replaced.'
);

export async function answerThroughJournal({ job, questionId, text, returnStale = false, ...deps }) {
  // The qualified ACP caller treats a resolved promise as confirmation. It may also encounter a stale
  // journal after its plaintext was removed, before the closed question disappears from its listing.
  if (!returnStale && text === undefined) {
    checkIds(job, questionId);
    const file = journalPath(deps.receiptsDir, job, questionId);
    if (readJournal(file, job, questionId, deps.io)?.state === 'stale') throw staleAnswer();
  }
  const reply = await send(await prepare(job, questionId, text, deps), deps);
  // Callers that inspect the typed disposition (the CLI) can opt in to receive it.
  if (reply.disposition === 'stale' && !returnStale) throw staleAnswer();
  return reply;
}

// A continuing model answer stores identity and digest, never plaintext. A
// repeat call must present the same text to reproduce the exact envelope,
// unless readback proves the saved attempt was never committed (no model
// receipt and the question is still answerable), in which case a revised
// answer may supersede it. A definitive refusal (owner not opted in, budget
// exhausted, authority mismatch) commits nothing, so it marks the journal
// stale; a lost reply keeps it prepared until readback settles it.
const DEFINITIVE_REFUSAL=/model_answer_not_opted_in|model_answer_budget_exhausted|model_answer_authority_mismatch/;
const ENDED_MODEL_STATES=['expired','declined','closed','retired','superseded','no_successor','consumed','timed_out','stale'];
function replaceJournal(file,entry,io){
  const tmp=stage(file,entry,io);
  try{ io.renameSync(tmp,file); fsyncDir(path.dirname(file),io); }
  finally{ io.rmSync(tmp,{force:true}); }
  return entry;
}
// Repair a wrong mode (e.g. receipts restored from backup as 0755/0644) when the
// entry is ours and not a symlink; anything else is reported with the exact fix.
function repairMode(target, want, kind) {
  let stat;
  try { stat=fs.lstatSync(target); } catch (error) { if(error.code==='ENOENT') return; throw error; }
  const rightKind=kind==='directory'?stat.isDirectory():stat.isFile();
  const owned=typeof process.getuid!=='function'||stat.uid===process.getuid();
  if(rightKind&&!stat.isSymbolicLink()&&owned&&(stat.mode&0o777)!==want) {
    try { fs.chmodSync(target,want); stat=fs.lstatSync(target); } catch { /* reported below */ }
  }
  if(!rightKind||stat.isSymbolicLink()||(stat.mode&0o777)!==want)
    throw new AnswerJournalError('answer_state_unknown',
      `Could not lock the saved answer safely. Nothing was sent. The model answer lock ${kind} ${target} must be a private ${kind} with mode 0${want.toString(8)}; it is currently mode 0${(stat.mode&0o777).toString(8)}${stat.isSymbolicLink()?' and a symlink':''}.`,
      [`set mode 0${want.toString(8)} on ${target} (for example: chmod 0${want.toString(8)} ${target}), replacing it first if it is a symlink or not a ${kind}, then answer again`]);
}
// Bound how long the lock holder may wait on the bridge, so a hung readback or
// POST cannot wedge this question (or, with per-question locks, any other) for
// the life of the process. A timed-out POST may still land; the prepared
// journal makes the same-text retry reconcile it by readback, as with a lost reply.
const LOCK_HOLD_TIMEOUT_MS=60_000;
// `budget` counts only time spent waiting on the bridge (readback and POST). Local journal writes and their fsyncs are not
// bridge waiting, so a slow disk can no longer spend the allowance before the first POST is even attempted.
function boundedAwait(budget, start, what) {
  if(budget.left<=0) return Promise.reject(new AnswerJournalError('answer_state_unknown',
    `The answer ${what} did not finish within the time one answer may hold its lock. Nothing new was prepared; answer again with the same text to resume the saved attempt.`));
  let timer;
  const began=Date.now();
  return Promise.race([Promise.resolve().then(start),
    new Promise((_,reject)=>{ timer=setTimeout(()=>reject(new AnswerJournalError('answer_state_unknown',
      `The answer ${what} did not finish within the time one answer may hold its lock. It may or may not have been applied; answer again with the same text to resume the saved attempt.`)),budget.left); })])
    .finally(()=>{ clearTimeout(timer); budget.left-=Date.now()-began; });
}
export async function answerContinuingModel({ receiptsDir, job, handle, questionId, text, readQuestion, post, io=fs, lockHoldTimeoutMs=LOCK_HOLD_TIMEOUT_MS }) {
  checkInput(job,questionId,text);
  if (typeof receiptsDir!=='string'||!path.isAbsolute(receiptsDir)||
      typeof handle!=='string'||!/^sg_[A-Za-z0-9_-]{16,128}$/u.test(handle))
    throw new AnswerJournalError('answer_state_unknown','Could not bind the local journal to this continuing work. Nothing was sent.');
  const file=modelFile(receiptsDir,job,handle,questionId), digest=sha256(text);
  // One lock file per question, outside per-job answer directories so it does not obstruct their retention
  // prune; the file count is bounded by the questions answered from these receipts, like the journals.
  // The kernel frees the SQLite lock on process exit, including SIGKILL. Hold it across readback, any
  // replacement, POST and settlement, for at most lockHoldTimeoutMs of bridge waiting.
  const dir=path.join(receiptsDir,'.model-answer-locks');
  const lockFile=path.join(dir,`${sha256(JSON.stringify([job,handle,questionId]))}.sqlite`);
  const busy='another model answer is in progress';
  let unlock;
  try {
    mkdirDurable(dir,fs);
    repairMode(dir,0o700,'directory');
    repairMode(lockFile,0o600,'file');
    unlock=acquirePrivateLock(lockFile,busy);
  } catch(error) {
    if(error.message===busy) throw new AnswerJournalError('answer_busy','Another answer is being checked or sent. Retry after it finishes. Nothing was sent by this call.');
    if(error instanceof AnswerJournalError) throw error;
    throw new AnswerJournalError('answer_state_unknown',
      `Could not lock the saved answer safely. Nothing was sent. Check the model answer lock folder ${dir} (mode 0700) and lock file ${lockFile} (mode 0600): ${error.message}`,
      [`make sure ${dir} is a private directory with mode 0700 and ${lockFile} is a private regular file with mode 0600, then answer again`]);
  }
  const budget={left:Number.isFinite(lockHoldTimeoutMs)&&lockHoldTimeoutMs>0?lockHoldTimeoutMs:LOCK_HOLD_TIMEOUT_MS};
  try {
    return await answerContinuingModelLocked({file,digest,job,handle,questionId,text,io,
      readQuestion:()=>boundedAwait(budget,readQuestion,'readback'),
      post:envelope=>boundedAwait(budget,()=>post(envelope),'post')});
  } finally {
    // An unlock failure (e.g. SQLite ROLLBACK) must never mask the answer
    // result or the original typed error; closing the database and process
    // exit both release the kernel lock.
    try { unlock(); } catch { /* result or original error stands */ }
  }
}
async function answerContinuingModelLocked({file,digest,job,handle,questionId,text,readQuestion,post,io}) {
  const read=()=>{
    let fd;
    try { fd=io.openSync(file,io.constants.O_RDONLY | (io.constants.O_NOFOLLOW??0) | (io.constants.O_NONBLOCK??0)); }
    catch (error) { if(error.code==='ENOENT')return null; throw error; }
    try {
      const stat=io.fstatSync(fd);
      if(!stat.isFile()||stat.size>4096) throw corruptJournal(file);
      return validatedModel(parseJournal(io.readFileSync(fd,'utf8')),file,job);
    } finally { io.closeSync(fd); }
  };
  let entry=read();
  let priorUnresolved=entry?.state==='prepared';
  // Even a local committed receipt cannot substitute for current owner scope,
  // and readback decides whether a different text may supersede the journal.
  const view=await readQuestion();
  if(view?.request_id===job&&Array.isArray(view?.questions)&&view.model_answer_replay!==1)
    throw new AnswerJournalError('answer_replay_unsupported','This bridge does not support model-answer readback, so a lost answer reply could not be recovered safely. Nothing was sent; upgrade the bridge, then answer again.');
  if(view?.request_id!==job||view?.subagent_id!==handle||view?.question_id!==questionId||
      !Number.isSafeInteger(view.epoch)||view.epoch<0||view.model_answer_replay!==1)
    throw new AnswerJournalError('answer_state_unknown','The bridge did not verify the original question and owner scope. Nothing was sent.');
  const reply={request_id:job,question_id:questionId};
  if(view.model_receipt?.answer_digest===digest){
    if(view.model_receipt.epoch!==view.epoch)
      return {...reply,disposition:'stale'};
    // The bridge confirms this text at the current epoch. Settle the journal
    // either way: committed only when the saved attempt is exactly this one,
    // stale when its revision or text differs, so no entry is left prepared
    // to be re-reported on every retry.
    if(entry) setState(file,entry,
      entry.text_sha256===digest&&entry.expected_revision===view.epoch?'committed':'stale',io);
    return {...reply,answered:true,confirmed:true};
  }
  if(view.model_receipt){
    if(entry?.state==='committed'&&entry.text_sha256!==digest)
      throw new AnswerJournalError('answer_text_mismatch','This question already has a saved model answer with different text. Nothing was sent.');
    if(entry&&entry.state!=='committed') setState(file,entry,'stale',io);
    throw new AnswerJournalError('answer_conflict','A different model answer is already recorded for this question. Nothing was sent.');
  }
  if (entry?.state==='committed')
    throw new AnswerJournalError(entry.text_sha256===digest?'answer_state_unknown':'answer_text_mismatch',
      entry.text_sha256===digest?'The saved answer is not confirmed by the bridge. Nothing was sent.'
        :'This question already has a saved model answer with different text. Nothing was sent.');
  if ((entry&&entry.expected_revision!==view.epoch)||ENDED_MODEL_STATES.includes(view.state)) {
    if(entry) setState(file,entry,'stale',io);
    return {...reply,disposition:'stale'};
  }
  if(['answered','input_ready'].includes(view.state)){
    if(entry) setState(file,entry,'stale',io);
    throw new AnswerJournalError('answer_conflict','This question already has an answer. Nothing was sent.');
  }
  if(!['open','parked'].includes(view.state)||view.purpose!=='clarification')
    throw new AnswerJournalError('answer_state_unknown','The saved answer is not confirmed and the exact question is not proved answerable. Nothing was sent.');
  // An answerable question with no receipt does not prove that a prior
  // POST won't land. A prepared attempt owns its exact text/key until a
  // definitive disposition; only its same-text replay may leave this lock.
  if(priorUnresolved&&entry.text_sha256!==digest)
    throw new AnswerJournalError('answer_state_unknown',
      'A saved answer with different text is still unconfirmed. Nothing new was sent. Retry with the original text to recover that attempt.',
      ['use the original text again to check or resume the saved answer; do not revise it while its outcome is unknown']);
  if(!entry||entry.state==='stale'){
    const fresh={v:1,kind:'continuing_model',job,handle,question_id:questionId,expected_revision:view.epoch,
      text_sha256:digest,key:modelKey(handle,questionId,view.epoch),state:'prepared'};
    if(entry) entry=replaceJournal(file,fresh,io);
    else {
      if(createJournal(file,fresh,io)) entry=fresh;
      else { entry=read(); priorUnresolved=true; }
      if(!entry) throw corruptJournal(file);
      if(entry.text_sha256!==digest||entry.state!=='prepared'||entry.expected_revision!==view.epoch)
        throw new AnswerJournalError('answer_state_unknown','The saved attempt changed during readback. Nothing was sent.');
    }
  }
  const exact={id:job,question_id:questionId,text,command_key:entry.key,expected_revision:entry.expected_revision,answered_by:'model',
    authority:{request_id:job,question_id:questionId,epoch:entry.expected_revision,answer_digest:digest}};
  // Each call may send once and only on freshly verified pending evidence.
  // A lost reply leaves the exact envelope recoverable by the next call; a
  // definitive refusal of a fresh send may settle it. Refusing a replay
  // doesn't settle the earlier request, which may still be in flight.
  let observed;
  try { observed=await post(exact); }
  catch(error){
    if(!priorUnresolved&&error?.kind!=='transport'&&DEFINITIVE_REFUSAL.test(`${error?.code??''} ${error?.message??''}`))
      setState(file,entry,'stale',io);
    throw error;
  }
  if(observed?.request_id!==job||observed?.question_id!==questionId||
      (observed.answered!==true&&observed.disposition!=='stale'))
    throw new AnswerJournalError('answer_receipt_mismatch','The bridge did not return the exact answer receipt; recover by reading the saved attempt again.');
  setState(file,entry,observed.disposition==='stale'?'stale':'committed',io);
  return observed;
}
