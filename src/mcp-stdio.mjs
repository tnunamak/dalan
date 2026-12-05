// `dalan mcp`: a local MCP server on stdio. It lets an agent on the bridge computer submit jobs, wait for them and read
// their results as tool calls. It is not the worker-facing endpoint in server.mjs. Each tool runs the matching `dalan`
// CLI command with --json, so owner receipts, admin-socket access, assignment checks and verdicts stay in one place.
// Trust is the CLI's: whoever can run `dalan` here (the admin socket) can use these tools.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { redactOutput, redactSinkText } from './redaction.mjs';
import { failureTypes } from './failure-type.mjs';
import { safeDiagnostic } from './diagnostic.mjs';
import { MAX_ANSWER_BYTES } from './answer-journal.mjs';
import { createTaskRoute, TaskError, TASKS_CAPABILITIES, TASKS_EXTENSION } from './mcp-tasks.mjs';

const MODERN_VERSION = '2026-07-28';
const VERSION_META = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO = { name: 'dalan-mcp', version: '1' };
const INSTRUCTIONS = 'Local requester tools for a Dalan bridge: dalan_submit queues a job, dalan_wait waits for it; on a waiting question call dalan_questions, dalan_answer, then dalan_wait again. dalan_result reads the report, dalan_status shows the bridge.';
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const RESULT_CAP_BYTES = 32 * 1024;
export const MAX_INPUT_FRAME_BYTES = 1024 * 1024 + 1;
const WAIT_DEFAULT = 120, WAIT_MAX = 300;
const SUBMIT_NEXT = 'Check dalan_status or dalan_result later, or read the inbox.';
const CLI = path.join(import.meta.dirname, '../bin/dalan.mjs');
const requestId = { type: 'string', pattern: '^\\w[-\\w]{7,127}$', description: 'The request_id of a submitted job; it cannot start with a dash.' };

const submitProperties = {
  assignment: { type: 'object', description: 'The assignment: request_id (8-128 letters, digits, _ or -; cannot start with a dash), brief, inputs (array; [] for none), expected_output, and the other fields `dalan submit` accepts.',
    required: ['request_id'], properties: { request_id: requestId, brief: { type: 'string' }, inputs: { type: 'array' } } },
  task: { type: 'string', description: 'Task text; maps to assignment.brief. Omit when assignment contains brief, objective or stop_rule.' },
  priority_class: { type: 'string', enum: ['normal', 'background'], description: 'Queue priority (default normal).' },
  requirements: { type: 'array', items: { type: 'string' }, description: 'Required supported backend or adapter capability names.' },
  repo: { type: 'string', description: 'GitHub owner/repo; supply with base and an empty assignment.inputs.' },
  base: { type: 'string', description: 'Full pushed commit SHA; supply with repo.' },
  worker: { type: 'string', description: 'Name of the worker to queue for. Optional with a one-worker profile.' },
  execution: { type: 'string', enum: ['none', 'worker', 'host'], description: 'Execution capability for the job.' }
};

export const TOOLS = [
  { name: 'dalan_submit', title: 'Submit a job',
    description: 'Queue a bounded job for a Dalan worker (same checks as `dalan submit`). Returns the request_id and the bridge verdict. A clarify or reject verdict comes back as an error result with the reasons; fix the assignment and submit again. Resubmitting the same assignment is safe.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['assignment'], properties: {
      ...submitProperties,
      follows: { ...requestId, description: 'A finished predecessor this bridge home owns. Its result is not copied.' },
      dry_run: { type: 'boolean', description: 'Check the assignment and store nothing.' },
      queue_anyway: { type: 'boolean', description: 'Queue even when the bridge would defer or warn.' },
      refuse_defer: { type: 'boolean', description: 'Fail instead of deferring.' } } },
    annotations: { title: 'Submit a job', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'dalan_forecast', title: 'Forecast a job',
    description: 'Check a bounded job and estimate its admission without submitting it or reserving capacity. Returns the same verdict as a submit dry run, plus available queue and worker estimates.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['assignment'], properties: submitProperties },
    annotations: { title: 'Forecast a job', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'dalan_cancel', title: 'Cancel a job',
    description: 'Stop a queued job or ask the worker on a claimed job to stop. The reply states the job’s state.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['request_id'], properties: {
      request_id: requestId,
      reason: { type: 'string', description: 'Optional reason for cancelling the job.' } } },
    annotations: { title: 'Cancel a job', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } },
  { name: 'dalan_accept', title: 'Accept or reject a job result',
    description: 'Record an accept or reject verdict for a job result as its requester, using the existing CLI checks.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['request_id', 'verdict'], properties: {
      request_id: requestId, verdict: { type: 'string', enum: ['accept', 'reject'] },
      note: { type: 'string', description: 'Optional note explaining the verdict.' } } },
    annotations: { title: 'Accept or reject a job result', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'dalan_correct', title: 'Correct an earlier job',
    description: 'Submit a new job to correct an earlier job you submitted. This cancels nothing; the earlier job’s result can no longer be accepted. Returns the new request_id and verdict.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['revises', 'assignment'], properties: {
      revises: requestId, ...submitProperties } },
    annotations: { title: 'Correct an earlier job', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'dalan_wait', title: 'Wait for a job',
    description: `Wait for a job to reach a stop (finished, blocker, question, cancelled, worker_break). Returns after at most timeout_seconds (default ${WAIT_DEFAULT}, maximum ${WAIT_MAX}) with the current state; status "timeout" means it is still running, so call again. If dalan_wait reports a waiting question: call dalan_questions, then dalan_answer, then dalan_wait again.`,
    inputSchema: { type: 'object', additionalProperties: false, required: ['request_id'], properties: {
      request_id: requestId,
      timeout_seconds: { type: 'integer', minimum: 1, maximum: WAIT_MAX, default: WAIT_DEFAULT, description: `Seconds to wait; values above ${WAIT_MAX} are lowered to ${WAIT_MAX}.` } } },
    annotations: { title: 'Wait for a job', readOnlyHint: true, openWorldHint: false } },
  { name: 'dalan_result', title: 'Read a job result',
    description: `Read the current state of a job, with the worker's report once it has finished. Secrets are redacted and output is capped at ${RESULT_CAP_BYTES / 1024} KiB.`,
    inputSchema: { type: 'object', additionalProperties: false, required: ['request_id'], properties: { request_id: requestId } },
    annotations: { title: 'Read a job result', readOnlyHint: true, openWorldHint: false } },
  { name: 'dalan_questions', title: 'Read job questions',
    description: 'Read identified questions with the local owner receipt. Several can be open at once; answer each by its question_id, then wait again. Human-only questions still require operator action.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: requestId } },
    annotations: { title: 'Read job questions', readOnlyHint: true, openWorldHint: false } },
  { name: 'dalan_answer', title: 'Answer a job question',
    description: 'Answer an identified clarification through the CLI answer journal. Exact retries reuse the saved envelope; different text for the same saved attempt is refused. Then call dalan_wait again. This cannot answer human-only questions with owner authority alone.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'question_id', 'text'], properties: {
      id: requestId,
      question_id: { type: 'string', pattern: '^(?!-)[A-Za-z0-9_.:-]{1,128}$' },
      text: { type: 'string', description: `Nonblank answer, at most ${MAX_ANSWER_BYTES} UTF-8 bytes. Text beginning with a dash is not supported by the CLI.` } } },
    annotations: { title: 'Answer a job question', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'dalan_status', title: 'Bridge status',
    description: 'Show the bridge status (`dalan status --json`): queue, workers and health.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: { title: 'Bridge status', readOnlyHint: true, openWorldHint: false } }
];
const submitTool = TOOLS[0];
const { dry_run: _dryRun, ...delegateProperties } = submitTool.inputSchema.properties;
const delegateTool = {
  ...submitTool,
  name: 'dalan_delegate',
  title: 'Delegate a job',
  description: 'Delegate a bounded job to a Dalan worker and get the report when it finishes. Requires the MCP Tasks extension. Pass a unique assignment.request_id and keep it to recover a job after a disconnect. Resubmitting the same assignment is safe.',
  inputSchema: { ...submitTool.inputSchema, properties: delegateProperties },
  annotations: { ...submitTool.annotations, title: 'Delegate a job' },
};

// A SafeError carries a message written by Dalan; any other thrown value is a crash whose text never reaches the client.
class SafeError extends Error {}
const fail = (message, detail) => Object.assign(new SafeError(message), { detail });
// Untrusted names appear in a message only when they are plain identifiers.
const shown = name => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) ? `"${name}"` : '(name withheld)';

function validate(tool, args) {
  if (args === undefined) args = {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw fail('arguments must be an object');
  const { properties = {}, required = [] } = tool.inputSchema;
  for (const key of Object.keys(args)) if (!(key in properties)) throw fail(`unknown argument ${shown(key)} for ${tool.name}`);
  for (const key of required) if (args[key] === undefined) throw fail(`missing required argument "${key}"`);
  for (const [key, value] of Object.entries(args)) {
    const spec = properties[key];
    if (spec.type === 'object' ? !value || typeof value !== 'object' || Array.isArray(value)
      : spec.type === 'integer' ? !Number.isInteger(value) : spec.type === 'array' ? !Array.isArray(value) : typeof value !== spec.type) throw fail(`argument "${key}" must be ${spec.type === 'object' ? 'an object' : `a ${spec.type}`}`);
    if (spec.type === 'array' && value.some(item => typeof item !== 'string' || !item || item.includes(',') || item.includes('\u0000'))) throw fail(`argument "${key}" must contain nonempty capability names`);
    if (spec.enum && !spec.enum.includes(value)) throw fail(`argument "${key}" must be one of ${spec.enum.join(', ')}`);
    if (spec.pattern && !new RegExp(spec.pattern).test(value)) throw fail(`argument "${key}" is not a valid request id (8-128 letters, digits, _ or -; cannot start with a dash)`);
    if (spec.type === 'string' && value.startsWith('--')) throw fail(`argument "${key}" must not start with --`);
  }
  return args;
}

// Run `dalan <args> --json`. stdout and stderr are collected, never forwarded: stdout of this process is the protocol.
function runCli(args, { input, timeoutMs = 60_000, env = process.env } = {}) {
  return new Promise(resolve => {
    let child;
    try { child = spawn(process.execPath, [CLI, ...args, '--json'], { env, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch { resolve({ code: null, termination: 'exec_failed' }); return; }
    let stdout = '', stderr = '', done = false;
    const finish = value => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => {
      finish({ code: null, termination: 'deadline', timeoutMs });
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', () => finish({ code: null, termination: 'exec_failed' }));
    child.on('close', (code, signal) => finish({ code, signal, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}
const parseJson = text => { try { return JSON.parse(text); } catch { return undefined; } };
// stderr may hold warnings before the final error JSON line.
const lastJsonLine = text => text.trim().split('\n').reverse().map(parseJson).find(v => v && typeof v === 'object');

const RETRYABLE_CLI_READS = new Set(['forecast', 'wait', 'get', 'questions', 'status']);
export function cliError(run, label) {
  if (run.termination === 'deadline') {
    return { isError: true, value: { code: 'cli_deadline', retryable: RETRYABLE_CLI_READS.has(label),
      error: `dalan ${label} did not answer within ${Math.round(run.timeoutMs / 1000)}s` } };
  }
  if (run.termination === 'exec_failed') {
    return { isError: true, value: { code: 'cli_exec_failed', retryable: false, error: `could not start dalan ${label}` } };
  }
  const body = run.code === null ? undefined : lastJsonLine(run.stderr) ?? lastJsonLine(run.stdout);
  if (body) return { isError: true, value: body };
  const exit = run.signal ? ` (signal ${run.signal})` : run.code === null ? '' : ` (exit ${run.code})`;
  return { isError: true, message: `${label} failed${exit}: ${safeDiagnostic((run.stderr || run.stdout).trim(), 4000) || 'no output'}` };
}

function capped(value) {
  const text = JSON.stringify(redactOutput(value));
  if (Buffer.byteLength(text) <= RESULT_CAP_BYTES) return { text, structured: JSON.parse(text) };
  const cut = Buffer.from(text).subarray(0, RESULT_CAP_BYTES).toString('utf8').replace(/�$/, '');
  // The note is part of the frame the client sees, so it is redacted too.
  return { text: `${cut}\n${redactSinkText(`[truncated: output was ${Buffer.byteLength(text)} bytes, cap is ${RESULT_CAP_BYTES}. Read the rest with \`dalan get ${value.request_id ?? 'REQUEST_ID'} --json\` or fetch artifacts with \`dalan artifact\`.]`)}` };
}

// The one exit for tool results: every message and value is redacted, success or error.
const asResult = ({ isError, value, message }) => {
  if (message !== undefined) return { content: [{ type: 'text', text: redactSinkText(message) }], isError: true };
  const { text, structured } = capped(value);
  return { content: [{ type: 'text', text }], ...(structured && typeof structured === 'object' ? { structuredContent: structured } : {}), ...(isError ? { isError: true } : {}) };
};

const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
const claimDurationProjection = value => pick(value, ['source', 'n', 'min_samples', 'p50_ms']);
const sessionLengthProjection = value => pick(value, ['source', 'n', 'min_samples', 'window_days', 'p50_ms']);
const reasonCountProjection = value => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(failureTypes.filter(key => Object.hasOwn(value, key) &&
      Number.isSafeInteger(value[key]) && value[key] >= 0).map(key => [key, value[key]]))
  : undefined;
const recordProjection = record => {
  const reasons = reasonCountProjection(record.unable_to_run_reasons);
  return { ...pick(record, ['worker', 'kind', 'window_days', 'n', 'accepted', 'check_passed']),
    ...(record.claim_to_report ? { claim_to_report: claimDurationProjection(record.claim_to_report) } : {}),
    ...(reasons === undefined ? {} : { unable_to_run_reasons: reasons }),
    ...(record.session_length ? { session_length: sessionLengthProjection(record.session_length) } : {}),
    ...(record.outcomes ? { outcomes: pick(record.outcomes, ['landed', 'check_passed', 'checks_failed', 'refused_by_provider', 'unable_to_run', 'owner_cancelled', 'finished_unchecked']) } : {}) };
};
export function projectAdmission(admission) {
  const answer = pick(admission, ['start', 'worker_state', 'until', 'until_source', 'at']);
  if (admission.ahead) answer.ahead = pick(admission.ahead, ['count', 'oldest_age_ms']);
  if (admission.latency) {
    const latency = admission.latency;
    answer.latency = pick(latency, ['worker', 'kind', 'window_days', 'min_samples']);
    if (latency.censored) answer.latency.censored = pick(latency.censored, ['expired_unclaimed', 'cancelled_unclaimed', 'claimed_not_started', 'finished_unobserved_start']);
    for (const key of ['claimed', 'started']) if (latency[key]) answer.latency[key] = pick(latency[key], ['n', 'p50_ms', 'p90_ms', 'insufficient_history']);
  }
  if (admission.track_record) answer.track_record = recordProjection(admission.track_record);
  if (admission.claim_to_report) answer.claim_to_report = claimDurationProjection(admission.claim_to_report);
  if (admission.session_length) answer.session_length = sessionLengthProjection(admission.session_length);
  return answer;
}
const projectAnswer = value => ({ ...value, ...(value.admission ? { admission: projectAdmission(value.admission) } : {}),
  ...(value.track_record ? { track_record: recordProjection(value.track_record) } : {}) });

const forecastAnswer = value => Object.fromEntries(['verdict', 'reasons', 'admission', 'track_record']
  .filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));

async function submit(args, extraFlags = [], {forecast = false} = {}) {
  if (args.worker?.startsWith('-') || args.worker?.includes('\u0000')) throw fail('worker name must not start with a dash or contain NUL');
  if ((args.repo === undefined) !== (args.base === undefined)) throw fail('repo and base must be supplied together');
  if (args.task !== undefined && ['brief', 'objective', 'stop_rule'].some(field => args.assignment[field] !== undefined)) throw fail('supply task or assignment brief/objective/stop_rule, not both');
  if (args.repo !== undefined && (!Array.isArray(args.assignment.inputs) || args.assignment.inputs.length)) throw fail('repo and base require empty assignment.inputs');
  const assignment = { ...args.assignment, ...(args.task !== undefined ? { brief: args.task } : {}),
    ...(args.repo !== undefined ? { inputs: [{ github_repo: args.repo, base_sha: args.base, head_sha: args.base }] } : {}) };
  const flags = [...extraFlags, ...(forecast ? ['--dry-run'] : [])];
  if (args.worker) flags.push('--worker', args.worker);
  if (args.execution) flags.push('--execution', args.execution);
  if (args.priority_class === 'background') flags.push('--background');
  if (args.requirements?.length) flags.push('--require-capability', args.requirements.join(','));
  for (const [key, flag] of [['dry_run', '--dry-run'], ['queue_anyway', '--queue-anyway'], ['refuse_defer', '--refuse-defer']]) if (!forecast && args[key]) flags.push(flag);
  const run = await runCli(['submit', '--stdin', ...flags], { input: JSON.stringify(assignment) });
  const value = run.code === null ? undefined : parseJson(run.stdout);
  // A dry run exits non-zero for clarify, reject and defer but still prints the verdict on stdout.
  if (value !== undefined) return { value: projectAnswer(forecast ? forecastAnswer(value) : { ...value, next: SUBMIT_NEXT }), isError: run.code !== 0 && (value.verdict ? value.verdict !== 'admissible' : true) };
  const error = cliError(run, forecast ? 'forecast' : 'submit');
  if (error.value !== undefined) error.value = projectAnswer(forecast && error.value.verdict ? forecastAnswer(error.value) : error.value);
  return error;
}

async function ownerTransition(command, id, flag, text) {
  if (text?.startsWith('-') || text?.includes('\u0000')) throw fail(flag.slice(2) + ' text must not start with a dash or contain NUL');
  const run = await runCli([command, id, ...(text === undefined ? [] : [flag, text])]);
  const value = run.code === 0 ? parseJson(run.stdout) : undefined;
  return value !== undefined ? asResult({ value }) : asResult(cliError(run, command));
}

async function readCli(command, id, flags = []) {
  const run = await runCli([command, id, ...flags]);
  const value = run.code === 0 ? parseJson(run.stdout) : undefined;
  return value !== undefined ? { value } : cliError(run, command);
}
const readJob = (id, { peek = false } = {}) => readCli('get', id, peek ? ['--peek'] : []);
const readQuestions = id => readCli('questions', id);
const submitJob = (args, flags = []) => submit(args, [...flags, ...(args.follows ? ['--follows', args.follows] : [])]);

const handlers = {
  async dalan_submit(args) { return asResult(await submitJob(args)); },
  async dalan_forecast(args) { return asResult(await submit(args, [], { forecast: true })); },
  async dalan_correct(args) { return asResult(await submit(args, ['--revises', args.revises])); },
  dalan_cancel: args => ownerTransition('cancel', args.request_id, '--reason', args.reason),
  dalan_accept: args => ownerTransition(args.verdict, args.request_id, '--note', args.note),
  async dalan_wait(args) {
    const seconds = Math.min(args.timeout_seconds ?? WAIT_DEFAULT, WAIT_MAX);
    const run = await runCli(['wait', args.request_id, '--timeout', String(Math.max(1, seconds))], { timeoutMs: (seconds + 30) * 1000 });
    // wait exits 3, 4, 5 and 124 for non-finished states; the JSON on stdout is the state, not a failure.
    const value = run.code === null ? undefined : parseJson(run.stdout);
    return value !== undefined ? asResult({ value }) : asResult(cliError(run, 'wait'));
  },
  async dalan_result(args) { return asResult(await readJob(args.request_id)); },
  async dalan_questions(args) { return asResult(await readQuestions(args.id)); },
  async dalan_answer(args) {
    if (!args.text.trim()) throw fail('answer text must not be blank');
    if (Buffer.byteLength(args.text) > MAX_ANSWER_BYTES) throw fail(`answer text exceeds ${MAX_ANSWER_BYTES} UTF-8 bytes; nothing was sent or saved`);
    // The CLI treats leading dashes as options and argv cannot carry NUL.
    if (args.text.startsWith('-') || args.text.includes('\u0000')) throw fail('answer text must not start with a dash or contain NUL');
    if (args.question_id.startsWith('-') || args.question_id.includes('\u0000')) throw fail('question_id must not start with a dash or contain NUL');
    const run = await runCli(['answer', args.id, args.question_id, args.text]);
    const value = run.code === 0 ? parseJson(run.stdout) : undefined;
    return value !== undefined ? asResult({ value }) : asResult(cliError(run, 'answer'));
  },
  async dalan_status() {
    const run = await runCli(['status']);
    const value = run.code === 0 ? parseJson(run.stdout) : undefined;
    return value !== undefined ? asResult({ value }) : asResult(cliError(run, 'status'));
  }
};

const tasks = createTaskRoute({
  submit: args => submitJob(args, args.priority_class === 'background' ? [] : ['--caller-waiting']), readJob, readQuestions,
  answer: args => callTool('dalan_answer', args), cancel: requestId => callTool('dalan_cancel', { request_id: requestId }), asResult,
});

async function invokeTool(tool, rawArgs, call) {
  try { return await call(validate(tool, rawArgs)); }
  catch (error) {
    if (error instanceof TaskError) throw error;
    if (error instanceof SafeError) return asResult({ message: error.message });
    // Python MCP SDK pattern: the client gets the tool name and an error id; the redacted detail goes to the local log.
    const id = randomUUID().slice(0, 8);
    process.stderr.write(`dalan mcp: ${tool.name}: error ${id}: ${safeDiagnostic(error.stack ?? error, 4000)}\n`);
    return asResult({ message: `Error executing tool ${tool.name} (error id ${id}; details are in the dalan mcp log)` });
  }
}
export async function callTool(name, rawArgs) {
  const tool = TOOLS.find(t => t.name === name);
  return tool ? invokeTool(tool, rawArgs, handlers[name]) : null;
}

const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: { code, message: redactSinkText(message), ...(data ? { data: redactOutput(data) } : {}) } });
const taskMethods = new Set(['tasks/get', 'tasks/update', 'tasks/cancel']);

// One JSON-RPC message in, zero or one frame out.
export async function handleFrame(message) {
  const candidateId = message?.id;
  if (candidateId !== undefined && candidateId !== null && typeof candidateId !== 'string' &&
      (typeof candidateId !== 'number' || !Number.isFinite(candidateId))) return rpcError(null, -32600, 'invalid request');
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return rpcError(message?.id ?? null, -32600, 'invalid request');
  const { id, method, params } = message;
  if (id === undefined) return null; // notification
  // Validate task parameters before negotiating from metadata that a malformed frame cannot carry.
  if ((taskMethods.has(method) || method === 'tasks/result') && !isRecord(params)) {
    return rpcError(id, -32602, 'Task params must be an object');
  }
  const meta = params?._meta;
  const modern = method === 'server/discover' || (isRecord(meta) && (Object.hasOwn(meta, VERSION_META) || Object.hasOwn(meta, CLIENT_CAPABILITIES)));
  const capabilities = meta?.[CLIENT_CAPABILITIES];
  if (modern) {
    const version = meta?.[VERSION_META];
    if (typeof version !== 'string' || !isRecord(capabilities)) return rpcError(id, -32602, 'Missing MCP protocol version or client capabilities');
    if (version !== MODERN_VERSION) {
      return rpcError(id, -32022, 'Unsupported protocol version', { supported: [MODERN_VERSION, ...PROTOCOL_VERSIONS], requested: version });
    }
  }
  const ok = result => ({ jsonrpc: '2.0', id, result: modern
    ? { resultType: 'complete', ...result, _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO } } : result });
  const hasTasks = modern && isRecord(capabilities.extensions) && Object.hasOwn(capabilities.extensions, TASKS_EXTENSION)
    && isRecord(capabilities.extensions[TASKS_EXTENSION]);
  const missingTasks = () => rpcError(id, -32021, 'Dalan delegation requires the MCP Tasks extension',
    { requiredCapabilities: TASKS_CAPABILITIES });
  try {
    if (taskMethods.has(method) && modern) {
      return hasTasks ? ok(await tasks.request(method, params, capabilities)) : missingTasks();
    }
    switch (method) {
      case 'server/discover': return ok({ supportedVersions: [MODERN_VERSION], capabilities: { tools: {}, ...TASKS_CAPABILITIES },
        instructions: `${INSTRUCTIONS} Use dalan_delegate to follow a job as an MCP task when the client supports the Tasks extension.` });
      case 'initialize': return ok({ protocolVersion: PROTOCOL_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: modern ? [...TOOLS, delegateTool] : TOOLS });
      case 'tools/call': {
        if (typeof params?.name !== 'string') return rpcError(id, -32602, 'tools/call requires a tool name');
        if (params.name === delegateTool.name) {
          return hasTasks ? ok(await invokeTool(delegateTool, params.arguments, tasks.delegate)) : missingTasks();
        }
        const result = await callTool(params.name, params.arguments);
        return result ? ok(result) : rpcError(id, -32602, `unknown tool "${params.name}"`);
      }
      default: return rpcError(id, -32601, `method not found: ${method}`);
    }
  } catch (error) {
    if (error instanceof TaskError) return rpcError(id, error.code, error.message);
    throw error;
  }
}

// One reusable bounded byte buffer; don't decode a frame that exceeded the
// limit. The extra byte admits CRLF without charging the CR to the JSON body.
async function* inputFrames(input, limit) {
  const frame = Buffer.allocUnsafe(limit + 1);
  let used = 0, discard = false;
  const read = () => {
    const size = used && frame[used - 1] === 13 ? used - 1 : used;
    return discard || size > limit ? null : frame.subarray(0, size).toString('utf8');
  };
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let offset = 0; offset < bytes.length;) {
      const newline = bytes.indexOf(10, offset);
      const end = newline === -1 ? bytes.length : newline;
      if (!discard) {
        if (end - offset > frame.length - used) discard = true;
        else {
          bytes.copy(frame, used, offset, end);
          used += end - offset;
        }
      }
      if (newline === -1) break;
      yield read();
      used = 0;
      discard = false;
      offset = newline + 1;
    }
  }
  if (used || discard) yield read();
}

export async function main({ input = process.stdin, output = process.stdout, maxFrameBytes = MAX_INPUT_FRAME_BYTES } = {}) {
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0 || maxFrameBytes > MAX_INPUT_FRAME_BYTES) {
    throw new RangeError('invalid stdio frame limit');
  }
  const inflight = new Set();
  const write = frame => output.write(`${JSON.stringify(frame)}\n`);
  for await (const line of inputFrames(input, maxFrameBytes)) {
    if (line === null) { write(rpcError(null, -32600, 'request frame exceeds byte limit')); continue; }
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); }
    catch { write(rpcError(null, -32700, 'parse error')); continue; }
    // Requests run concurrently: a long dalan_wait must not block a ping or another tool.
    const work = handleFrame(message).then(frame => { if (frame) write(frame); }, error => {
      process.stderr.write(`dalan mcp: ${safeDiagnostic(error.stack ?? error, 4000)}\n`); write(rpcError(message?.id ?? null, -32603, 'internal error'));
    }).finally(() => inflight.delete(work));
    inflight.add(work);
  }
  await Promise.all(inflight);
}
