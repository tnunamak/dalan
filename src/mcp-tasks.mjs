// MCP Tasks projects the bridge's durable job and question state. The signed handle can be
// resolved by a fresh stdio process in the same bridge home without another task database.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { ownerToken } from './owner-capability.mjs';
import { defaultPath, ownerReceiptFile } from './paths.mjs';
import { readDefaultHome } from './default-home.mjs';
import { safeDiagnostic } from './diagnostic.mjs';
import { workerLines } from './terminal-safe.mjs';
import { REPORT_NOTICE_LINE } from './owner-report-return.mjs';
import { MAX_ANSWER_BYTES } from './answer-journal.mjs';
import { liveClaimQuestions } from './live-claim-questions.mjs';

export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
export const TASKS_CAPABILITIES = { extensions: { [TASKS_EXTENSION]: {} } };
const POLL_INTERVAL_MS = 10_000;
const handlePattern = /^(\w[-\w]{7,127})\.([a-f0-9]{32})$/;

// Domain separation keeps the handle distinct from the receipt's owner token.
function taskSignature(requestId) {
  // Match the regular CLI's explicit home, recorded home, then legacy fallback.
  const home = path.resolve(process.env.DALAN_HOME || readDefaultHome() || os.homedir());
  const file = ownerReceiptFile(defaultPath(home, '.local/share/dot-bridge/receipts'), requestId);
  const text = fs.readFileSync(file, 'utf8');
  let receipt;
  try { receipt = JSON.parse(text); } catch { throw new Error('Dalan task receipt is invalid'); }
  if (receipt?.request_id !== requestId || typeof receipt.token !== 'string' || !receipt.token) {
    throw new Error('Dalan task receipt is invalid');
  }
  return ownerToken(receipt.token, `mcp-task:${requestId}`).slice(0, 32);
}

function requestIdFor(taskId) {
  const match = typeof taskId === 'string' && handlePattern.exec(taskId);
  if (!match) throw new TaskError(-32602, 'Unknown Dalan task');
  const [, requestId, signature] = match;
  let expected;
  try { expected = taskSignature(requestId); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new TaskError(-32602, 'Unknown Dalan task');
  }
  if (!timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))) {
    throw new TaskError(-32602, 'Unknown Dalan task');
  }
  return requestId;
}

export class TaskError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function checkRead(reply) {
  if (!reply.isError) return reply.value;
  const { value } = reply;
  if (['unknown_request','owner_access_unavailable'].includes(value?.code) || value?.http_status === 404 ||
      ['assignment not found', 'message not found', 'invalid owner capability'].includes(value?.error)) {
    throw new TaskError(-32602, 'Unknown Dalan task');
  }
  throw new TaskError(-32603, 'Dalan could not read the task. Check the bridge and retry.');
}

function describeJob(row, taskId, dates = []) {
  const lastEvent = row.lifecycle_events?.at(-1);
  const progress = row.progress?.at(-1);
  const lastUpdated = [row.created_at, row.cancelled_at, row.valid_until && row.cancelled_reason === 'expired' ? row.valid_until : null,
    row.report?.created_at, lastEvent?.at, progress?.created_at, ...dates].filter(Boolean)
    .map(value => Date.parse(value)).filter(Number.isFinite);
  const status = { finished: 'completed', cancelled: 'cancelled' }[row.status] ?? 'working';
  // A terminal envelope still carries a result when the worker was blocked or failed.
  const visibleOutcome = status === 'completed' && ['blocked', 'failed'].includes(row.report?.outcome) ? row.report.outcome : row.status;
  const detail = status === 'cancelled' ? row.cancelled_reason
    : status === 'completed' ? row.report?.summary
    // A status poll is not an input form. Only a typed ordinary clarification
    // may supply question text through the separately filtered form path.
    : (typeof progress?.note==='string'&&/^\s*QUESTION:/im.test(progress.note)?null:progress?.note)
      ?? row.claim_denied?.message ?? row.target_worker;
  return {
    taskId, status, statusMessage: safeDiagnostic(`Work ${row.request_id}: ${visibleOutcome}${detail ? ` (${detail})` : ''}`, 500),
    createdAt: row.created_at, lastUpdatedAt: new Date(Math.max(...lastUpdated)).toISOString(),
    ttlMs: null, pollIntervalMs: POLL_INTERVAL_MS,
  };
}

const formSupported = capabilities => {
  const elicitation = capabilities.elicitation;
  return elicitation && typeof elicitation === 'object' && !Array.isArray(elicitation) &&
    (Object.keys(elicitation).length === 0 || Object.hasOwn(elicitation, 'form'));
};

const complete = { resultType: 'complete' };
const jobStatuses = new Set(['queued', 'claimed', 'checking', 'finished', 'cancelled']);
const terminal = row => ['finished', 'cancelled'].includes(row.status);
const nativeReturn = Object.freeze({result_readback:'prepared_for_caller',host_acceptance:'not_observed',
  turn_start:'not_observed',automatic_resume:'not_armed'});
function matchedRead(reply,id) {
  const row=checkRead(reply);
  if(row?.request_id!==id||!jobStatuses.has(row.status))throw new TaskError(-32603,'Dalan could not confirm the matching task status. Check the bridge and retry.');
  return row;
}
const readableTerminal = row => row.status==='finished'&&row.report!=null&&row.w2_return?.state!=='verification_pending';

// A native follow never starts a turn here and never takes a ledger permit; its submit is marked `return_to: none` by the caller
// so the bridge arms no receiver continuation for the same events (v3:434, exclusive native compatibility).
export function createTaskRoute({ submit, readJob, readQuestions, answer, decline, withdraw, asResult }) {
  // liveClaimQuestions applies the claim rule; a parked question (v3 W2.3) is live after its asking claim has ended.
  // The lease and park deadlines are bridge timestamps: compare them with the bridge_time of the same reply, never this process's clock.
  const questionsFor = async row => {
    if (!row.claim) return [];
    const read = checkRead(await readQuestions(row.request_id));
    return liveClaimQuestions(row, read.questions, read.bridge_time);
  };

  return {
    async delegate(args) {
      const requestId = args.assignment.request_id;
      if (typeof requestId !== 'string' || !/^\w[-\w]{7,127}$/.test(requestId)) {
        return { ...complete, ...asResult({ message: 'assignment.request_id must be a valid request ID' }) };
      }
      const admission = await submit(args);
      if (admission.isError) return asResult(admission);
      // A successful transport, a forecast, or an echoed ID alone does not prove a committed job.
      const receipt = admission.value;
      if (!receipt || receipt.request_id !== requestId || typeof receipt.duplicate !== 'boolean' ||
          !jobStatuses.has(receipt.status) || receipt.stored === false || receipt.dry_run === true ||
          ['declined', 'not_sent', 'unconfirmed'].includes(receipt.request_certainty)) {
        return { ...complete, ...asResult({ isError: true, value: {
          request_id: requestId,
          next: 'Dalan could not confirm acceptance for this request. Check the original ID with dalan_result or dalan get in the same bridge home before deciding what to do. Do not delegate again based on this reply.',
        } }) };
      }

      try {
        const taskId = `${requestId}.${taskSignature(requestId)}`;
        const row = checkRead(await readJob(requestId, { peek: true }));
        if (row?.request_id !== requestId || !jobStatuses.has(row.status)) throw new Error('Inconsistent task status');
        const seed = describeJob(row, taskId);
        if (row.status === 'queued' && receipt.admission?.worker_state === 'break') {
          const until = receipt.admission.until ?? 'unknown';
          seed.statusMessage = safeDiagnostic(`Work ${requestId}: queued during worker usage break (expected end: ${until}).`, 500);
        }
        return { resultType: 'task', ...seed };
      } catch {
        // The original admission is known. Do not return a signed handle, receipt or status read error.
        return { ...complete, ...asResult({ value: {
          request_id: requestId,
          next: 'Dalan accepted the job, but a native task handle is unavailable. Do not delegate again. Use dalan_result or dalan get with this request ID in the same bridge home.',
        } }) };
      }
    },

    async request(method, params, capabilities) {
      if (params === null || typeof params !== 'object' || Array.isArray(params)) {
        throw new TaskError(-32602, 'Task params must be an object');
      }
      const requestId = requestIdFor(params.taskId);
      if (method === 'tasks/get') {
        // A native task response may be lost, even when a terminal report was ready.
        // Only an explicit owner result read records receipt or applies acceptance policy.
        // Asking for questions is a separate read. Do not serve its earlier snapshot when the exact claim has since
        // changed: read the task again. A run that parks its own question ends its claim a moment later, so one
        // re-read is expected; work that keeps changing across several reads is refused.
        let row, questions;
        for (let attempt = 0; ; attempt++) {
          row = matchedRead(await readJob(requestId,{peek:true}),requestId);
          if(row.status==='checking'||row.w2_return?.state==='verification_pending')
            return {...complete,...describeJob({...row,status:'checking',report:null},params.taskId),
              statusMessage:`Work ${requestId}: result checks are still settling. No result was returned.`};
          questions = terminal(row) ? [] : await questionsFor(row);
          if(!row.claim||terminal(row)) break;
          const current=checkRead(await readJob(requestId,{peek:true}));
          if(current.status===row.status&&current.claim?.claim_id===row.claim.claim_id&&current.claim?.epoch===row.claim.epoch) break;
          if(attempt>=2) throw new TaskError(-32000,'Work changed while checking questions. Read the task again.');
        }
        const task = { ...complete, ...describeJob(row, params.taskId, questions.map(question => question.asked_at)) };
        if (task.status === 'completed') {
          if(!readableTerminal(row))return {...task,statusMessage:
            `Work ${requestId}: no report was available on this task read. Recover the original ID with dalan_result or dalan get in the same bridge home.`};
          // Put the report ahead of the assignment and progress history so the tool cap preserves its opening.
          const { request_id, status, target_worker, report, ...history } = row;
          // Keep the owner-exact result framing (v3:405, v3:407), including capped()'s over-frame pointer.
          return { ...task, result: { ...complete, ...asResult({ value: { request_id, status, target_worker, report, ...history, native_return:nativeReturn }, allowOwnerExact: true, reportNotice: true }) } };
        }
        if (task.status === 'cancelled' || !questions.length) return task;
        const inputRequests = Object.fromEntries(questions
          .filter(question => (question.purpose ?? 'clarification') === 'clarification' && formSupported(capabilities))
          .map(question => [question.question_id, {
            method: 'elicitation/create',
            params: {
              mode: 'form', message: safeDiagnostic(`Work ${requestId}, question ${question.question_id}. ${REPORT_NOTICE_LINE}\n${workerLines(question.text)}`, 4500),
              requestedSchema: { type: 'object', properties: { answer: { type: 'string', minLength: 1, maxLength: MAX_ANSWER_BYTES } }, required: ['answer'] },
            },
          }]));
        if (Object.keys(inputRequests).length) return { ...task, status: 'input_required', inputRequests };
        return { ...task, statusMessage: `Work ${requestId}: waiting for an answer. Read dalan_questions and answer through the requester or operator.` };
      }

      const row = matchedRead(await readJob(requestId, { peek: true }),requestId);
      if (method === 'tasks/cancel') {
        // v3:406: only unaccepted work is withdrawn here. Accepted work needs the owner's choice of wait or stop, and
        // the task reads cancelled only once the bridge records it (v3:409).
        const accepted = () => ({ ...complete, ...describeJob(row, params.taskId), status: 'working',
          statusMessage: `Work ${requestId}: a worker already accepted this job, so it was not cancelled. Choose one: wait for the result `
            + `(keep reading this task), or withdraw it with dalan_cancel request_id ${requestId}. A withdrawal does not prove the worker `
            + 'stopped; the task shows cancelled only after the bridge records it.' });
        const unresolved = () => ({ ...complete, ...describeJob(row, params.taskId), status: 'working',
          statusMessage: `Work ${requestId}: acceptance_unresolved. This reply does not confirm acceptance or withdrawal. `
            + `Read the original request with dalan_result (request ID ${requestId}) in the same bridge home.` });
        if (terminal(row)||row.status==='checking') return complete;
        if (row.status === 'claimed') return row.offer?.state === 'unresolved' ? unresolved() : accepted();
        const reply = await withdraw(requestId);
        const receipt = reply.isError ? undefined : reply.structuredContent;
        const disposition = receipt?.request_id === requestId ? receipt.disposition : undefined;
        if (disposition === 'withdrawn_while_queued') return complete;
        if (disposition === 'already_accepted') return accepted();
        if (disposition === 'acceptance_unresolved') return unresolved();
        // The worker can finish between the read and the withdrawal. Keep the report in that case.
        if (terminal(matchedRead(await readJob(requestId, { peek: true }),requestId))) return complete;
        throw new TaskError(-32603, 'Dalan could not withdraw the task. Check the job state before retrying.');
      }

      const responses = params.inputResponses;
      if (!responses || typeof responses !== 'object' || Array.isArray(responses)) {
        throw new TaskError(-32602, 'inputResponses must be an object');
      }
      if (terminal(row)||row.status==='checking') return complete;
      const read = row.claim ? checkRead(await readQuestions(requestId)) : { questions: [] };
      const all = read.questions;
      const live = new Set(liveClaimQuestions(row, all, read.bridge_time).map(question => question.question_id));
      // Check every response before any write, so a refused update applies nothing.
      const plan = Object.entries(responses).map(([questionId, response]) => {
        const question = all.find(item => item.question_id === questionId);
        if (!question) throw new TaskError(-32602, `Work ${requestId} has no question ${questionId}`);
        const action = response?.action, text = response?.content?.answer;
        if (!['accept', 'decline', 'cancel'].includes(action) || (action === 'accept' && typeof text !== 'string')) {
          throw new TaskError(-32602, 'A question response needs action accept with a text answer, decline or cancel');
        }
        // A human-only decision is never answered through a form (it has no inputRequest).
        if ((question.purpose ?? 'clarification') !== 'clarification') return null;
        if (live.has(questionId)) return { questionId, action, text };
        if (action === 'cancel') return null;
        // A resend after a lost reply is acknowledged when the bridge already holds exactly that outcome.
        if (action === 'accept' && question.answer === text && question.disposition !== 'declined') return null;
        if (action === 'decline' && question.disposition === 'declined') return null;
        throw new TaskError(-32602, `Work ${requestId}: question ${questionId} is no longer open. Read tasks/get for the open questions.`);
      }).filter(Boolean);
      const dismissed = [];
      for (const { questionId, action, text } of plan) {
        if (action === 'cancel') { dismissed.push(questionId); continue; }
        const reply = action === 'accept'
          ? await answer({ id: requestId, question_id: questionId, text })
          : await decline(requestId, questionId);
        if (reply.isError) throw new TaskError(-32603, reply.content[0].text);
        // Only a committed receipt is applied (v3:64): a stale or conflict disposition is not.
        const receipt = reply.structuredContent;
        const applied = action === 'accept' ? receipt?.answered === true : receipt?.disposition === 'declined';
        if (receipt?.request_id !== requestId || receipt?.question_id !== questionId || !applied) {
          throw new TaskError(-32603, `Work ${requestId}: the ${action === 'accept' ? 'answer' : 'decline'} for question ${questionId} was not applied`
            + ` (${receipt?.disposition ?? 'no receipt'}). Read tasks/get for the open questions.`);
        }
      }
      if (dismissed.length) {
        return { ...complete, statusMessage: `Work ${requestId}: question ${dismissed.join(', ')} was dismissed and stays open. `
          + 'Answer it here, or decline it to end it, or use dalan_questions and dalan_answer.' };
      }
      return complete;
    },
  };
}
