// Requester-side journal for `dalan answer`.
//
// The server applies one answer per question and replays a stored receipt for an exact retry of
// {command_key, expected_revision, text}. A retry that changes the expected revision does not replay: it gets
// revision_conflict. So the requester must remember the exact envelope it first tried to send, and re-send those
// bytes, never a refreshed copy. This module saves that envelope before the first send.
//
// FROZEN INTERFACE (later PRs, such as the dalan mcp answer tools and the restore check, build on exactly this):
//   prepare(job, questionId, text, deps)  -> prepared
//       Validate the input, then resume the saved attempt or save a new one. Same text resumes. Different text
//       throws answer_text_mismatch with no network call. A new attempt reads the revision once (deps.readRevision)
//       and saves {key, expected_revision, text} before anything is sent. Throws invalid_answer for a blank answer,
//       an invalid question ID, or text over 4096 UTF-8 BYTES (the server counts bytes, not characters). It never truncates.
//   send(prepared, deps)                  -> reply
//       Send the saved envelope (deps.post). A lost reply or timeout re-sends the identical envelope, original key and
//       original expected revision, never a refreshed one. command_conflict, revision_conflict, answer_conflict
//       and ALREADY_ANSWERED are settled by reading the question back (deps.readQuestion): equal text is confirmed;
//       an ended question settles stale/digest-only, otherwise a different answer is a conflict. Retention or authority loss marks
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
  const hashed = name.startsWith('~');
  let questionId;
  if (hashed) {
    if (!/^~[a-f0-9]{64}\.json$/u.test(name)) throw badName();
  } else {
    try { questionId = decodeURIComponent(name.slice(0, -5)); } catch { throw badName(); }
    if (!QUESTION_ID.test(questionId) || journalPath(receiptsDir, job, questionId) !== file) throw badName();
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw unsafeFile();
  // Retention has always pruned canonical encoded names without reading their contents.
  if (!hashed && !validateLegacy) return { questionId, stat };
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    // Where O_NOFOLLOW is unavailable, verify the opened identity before any data read.
    for (const current of [fs.fstatSync(fd), fs.lstatSync(file)]) {
      if (!current.isFile() || current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino) throw unsafeFile();
    }
    const parsed = parseJournal(fs.readFileSync(fd, 'utf8'));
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
  const current=readJournal(file,entry.job,entry.question_id,io);
  if(!current||current.key!==entry.key||current.expected_revision!==entry.expected_revision||
    journalDigest(current)!==journalDigest(entry))
    throw new AnswerJournalError('answer_journal_changed','The exact saved answer attempt changed. No journal data was replaced.');
  Object.assign(entry,current);
  if(!Object.hasOwn(current,'text')) delete entry.text;
  return current;
}
function setState(file, entry, state, io = fs) {
  const lock=path.join(path.dirname(file),`.state-${sha256(path.basename(file))}.lock`);
  return withPrivateStateLock(lock,()=>{
    const current=refreshEntry(file,entry,io);
    const target=digestOnly(current.state)||current.state==='receipt_unconfirmed'&&!digestOnly(state)?current.state:state;
    if(current.state===target&&(!digestOnly(target)||!Object.hasOwn(current,'text')))return target;
    const next={...current,state:target};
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
  const expires = park.expires_ms ?? (park.expires_at ? Date.parse(park.expires_at) : NaN);
  return !(Number.isFinite(expires) && expires <= Date.now());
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
  return { state: 'pending', cause };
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

export async function send(prepared, { post, readQuestion, io = fs, attempts = 3, retryDelayMs = 200, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const { job, questionId, file, entry } = prepared;
  refreshEntry(file,entry,io);
  if(digestOnly(entry.state)) return terminalReply(job,questionId,entry.state);
  if(entry.state==='receipt_unconfirmed')return readUnconfirmed(prepared,readQuestion,io);
  // The envelope is frozen here. A retry sends these exact fields: same key, same expected revision, same text.
  const envelope = { id: job, question_id: questionId, text: entry.text, command_key: entry.key, ...(entry.expected_revision === null ? {} : { expected_revision: entry.expected_revision }) };
  const proof=answerReceiptProof(envelope);
  for (let attempt = 1; ; attempt++) {
    refreshEntry(file,entry,io);
    if(digestOnly(entry.state))return terminalReply(job,questionId,entry.state);
    if(entry.state==='receipt_unconfirmed')return readUnconfirmed(prepared,readQuestion,io);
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
      const holder = settled.state === 'conflict' ? 'a different answer is already recorded for this question' : 'the saved answer is not confirmed';
      throw new AnswerJournalError('answer_conflict', `Answer to ${questionId} on ${job} was not confirmed: ${holder}.`,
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

export async function answerThroughJournal({ job, questionId, text, ...deps }) {
  return send(await prepare(job, questionId, text, deps), deps);
}
