// MCP Tasks projects the bridge's durable job and question state. The signed handle can be
// resolved by a fresh stdio process in the same bridge home without another task database.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { ownerToken } from './owner-capability.mjs';
import { defaultPath, ownerReceiptFile } from './paths.mjs';
import { safeDiagnostic } from './diagnostic.mjs';
import { MAX_ANSWER_BYTES } from './answer-journal.mjs';
import { liveClaimQuestions } from './live-claim-questions.mjs';

export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
export const TASKS_CAPABILITIES = { extensions: { [TASKS_EXTENSION]: {} } };
const POLL_INTERVAL_MS = 10_000;
const handlePattern = /^(\w[-\w]{7,127})\.([a-f0-9]{32})$/;

// Domain separation keeps the handle distinct from the receipt's owner token.
function taskSignature(requestId) {
  const home = path.resolve(process.env.DALAN_HOME || os.homedir());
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
  const detail = status === 'cancelled' ? row.cancelled_reason
    : status === 'completed' ? row.report?.summary
    : progress?.note ?? row.claim_denied?.message ?? row.target_worker;
  return {
    taskId, status, statusMessage: safeDiagnostic(`Work ${row.request_id}: ${row.status}${detail ? ` (${detail})` : ''}`, 500),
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
const jobStatuses = new Set(['queued', 'claimed', 'finished', 'cancelled']);
const terminal = row => ['finished', 'cancelled'].includes(row.status);

// A native follow never starts a turn here and never takes a ledger permit; its submit is marked `return_to: none` by the caller
// so the bridge arms no receiver continuation for the same events (v3:434, exclusive native compatibility).
export function createTaskRoute({ submit, readJob, readQuestions, answer, cancel, asResult }) {
  // liveClaimQuestions applies the claim rule; a parked question (v3 W2.3) is live after its asking claim has ended.
  const questionsFor = async row => row.claim
    ? liveClaimQuestions(row, checkRead(await readQuestions(row.request_id)).questions) : [];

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
        const row = checkRead(await readJob(requestId));
        const questions = terminal(row) ? [] : await questionsFor(row);
        const task = { ...complete, ...describeJob(row, params.taskId, questions.map(question => question.asked_at)) };
        if (task.status === 'completed') {
          // Put the report ahead of the assignment and progress history so the tool cap preserves its opening.
          const { request_id, status, target_worker, report, ...history } = row;
          return { ...task, result: { ...complete, ...asResult({ value: { request_id, status, target_worker, report, ...history } }) } };
        }
        if (task.status === 'cancelled' || !questions.length) return task;
        const inputRequests = Object.fromEntries(questions
          .filter(question => (question.purpose ?? 'clarification') === 'clarification' && formSupported(capabilities))
          .map(question => [question.question_id, {
            method: 'elicitation/create',
            params: {
              mode: 'form', message: safeDiagnostic(`Work ${requestId}, question ${question.question_id}: ${question.text}`, 4500),
              requestedSchema: { type: 'object', properties: { answer: { type: 'string', minLength: 1, maxLength: MAX_ANSWER_BYTES } }, required: ['answer'] },
            },
          }]));
        if (Object.keys(inputRequests).length) return { ...task, status: 'input_required', inputRequests };
        return { ...task, statusMessage: `Work ${requestId}: waiting for an answer. Read dalan_questions and answer through the requester or operator.` };
      }

      const row = checkRead(await readJob(requestId, { peek: true }));
      if (method === 'tasks/cancel') {
        if (terminal(row) || !(await cancel(requestId)).isError) return complete;
        // The worker can finish between the read and the cancel. Keep the report in that case.
        if (terminal(checkRead(await readJob(requestId, { peek: true })))) return complete;
        throw new TaskError(-32603, 'Dalan could not cancel the task. Check the job state before retrying.');
      }

      const responses = params.inputResponses;
      if (!responses || typeof responses !== 'object' || Array.isArray(responses)) {
        throw new TaskError(-32602, 'inputResponses must be an object');
      }
      if (terminal(row)) return complete;
      for (const question of await questionsFor(row)) {
        if ((question.purpose ?? 'clarification') !== 'clarification' || !Object.hasOwn(responses, question.question_id)) continue;
        const response = responses[question.question_id];
        if (response?.action === 'decline' || response?.action === 'cancel') continue;
        const text = response?.content?.answer;
        if (response?.action !== 'accept' || typeof text !== 'string') {
          throw new TaskError(-32602, 'A question response needs action accept and a text answer');
        }
        const reply = await answer({ id: requestId, question_id: question.question_id, text });
        if (reply.isError) throw new TaskError(-32603, reply.content[0].text);
      }
      return complete;
    },
  };
}
