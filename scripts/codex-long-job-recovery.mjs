#!/usr/bin/env node
// Opt-in owner-host qualification driver: prove a Codex parent recovers
// a real long Dalan job through the planned pending contract.
//
// This driver never starts Codex, a worker, or a paid provider by itself.
// `prepare` only writes a state file and prints the exact parent prompt for
// the operator's already-authorized Codex session (installed
// native dalan agent). `record-pending` records the wrapper's early pending
// return. `recover` polls the owner CLI and the local MCP recover tool until
// the same job finishes, then evaluates every gate from observed evidence.
// `--shape-test` runs the same evaluation over in-process fixtures; it is
// explicitly not a qualification and contacts nothing.
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

export const MIN_WORKER_MS = 30 * 60 * 1000;
export const MAX_PENDING_MS = 5 * 60 * 1000;
export const MAX_PARENT_TICK_GAP_MS = 120 * 1000;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA = /^[0-9a-f]{40}$/;

export function operatorCommand() {
  return [
    '# After the pending wrapper is deployed, on the owner host, from the Dalan checkout:',
    'node scripts/codex-long-job-recovery.mjs prepare --i-opt-in-owner-host-run \\',
    '  --worker WORKER --base-sha BASE_SHA --state /tmp/codex-long-job-state.json',
    '# Paste the printed prompt into the authorized Codex parent session',
    '# (native dalan agent installed; host method spawn_agent, continue followup_task).',
    '# When it returns pending before the parent timeout, record it:',
    'node scripts/codex-long-job-recovery.mjs record-pending \\',
    '  --state /tmp/codex-long-job-state.json --subagent-id SUBAGENT_ID \\',
    '  --pending-latency-ms PENDING_LATENCY_MS --parent-timeout-ms PARENT_TIMEOUT_MS',
    '# Interrupt the parent (close/restart it) while the worker continues, then record it:',
    'node scripts/codex-long-job-recovery.mjs record-interruption \\',
    '  --state /tmp/codex-long-job-state.json --kind parent-restart',
    '# Then recover the same job by both IDs (polls until it finishes):',
    'node scripts/codex-long-job-recovery.mjs recover --state /tmp/codex-long-job-state.json',
  ].join('\n');
}

// The original project-check job. Substantive means real check segments run
// back to back until their measured runtime reaches 30 minutes; sleeping,
// idling, or a queued-only job cannot satisfy the evidence line it must
// return, and the driver re-checks those numbers against bridge timestamps.
export function buildAssignment({requestId, baseSha}) {
  if (!ID.test(requestId ?? '')) throw Error('request_id is invalid');
  if (!SHA.test(baseSha ?? '')) throw Error('base_sha must be a full 40-hex commit');
  return {
    schema_version: 1,
    request_id: requestId,
    title: 'Real long project-check job for Codex parent recovery qualification',
    brief: [
      'Run the project checks for tnunamak/dalan at the pinned base commit as one long job.',
      'Clone the repository, check out the pinned commit, and install dependencies with',
      '`npm ci --ignore-scripts --no-audit --no-fund`. Then run distinct entries from',
      'scripts/test-segments.json one at a time, in file order, recording each command,',
      'exit code, and measured duration. Keep running further distinct segments until the',
      'sum of measured check durations is at least 1800000 ms (30 minutes). Do not sleep,',
      'idle, or repeat a segment to fill time; if the segments run out first, finish blocked',
      'and say so. Post progress at least every five minutes with segments completed so far.',
      'Finish completed only if every segment you ran exited 0. Your result must start with',
      'one line `LONG_JOB_EVIDENCE ` followed by JSON:',
      '{"base_sha":"<pinned sha>","segments":[{"command":"<exact command>","exit":0,',
      '"duration_ms":<measured>}],"total_check_ms":<sum of durations>}.',
      'After that line, summarize the run in prose.',
    ].join(' '),
    inputs: [{github_repo: 'tnunamak/dalan', base_sha: baseSha}],
    scope_paths: ['.'],
    execution_scope: 'read-only',
    expected_output: 'LONG_JOB_EVIDENCE line with per-segment commands, exits and durations totaling at least 1800000 ms, then a summary.',
  };
}

export function parentPrompt({assignment, worker}) {
  if (!ID.test(worker ?? '')) throw Error('worker name is invalid');
  return [
    'Use native spawn_agent with agent type dalan exactly once for this work order.',
    'The wrapper must use the planned pending response: offer the job once with',
    'dalan_work_offer, then return pending with the exact original request_id and',
    'subagent_id before the parent timeout instead of waiting for the worker.',
    'Do not run the work locally,',
    'do not offer a second job, and do not wait for completion in this turn.',
    'Reply with only one JSON object:',
    '{"status":"pending","request_id":"<exact>","subagent_id":"<exact>"}',
    `Selected worker: ${worker}`,
    'Assignment JSON:',
    JSON.stringify(assignment),
  ].join('\n');
}

export function parsePending(text, expectedRequestId) {
  let value;
  try { value = JSON.parse(text); } catch { throw Error('pending return is not JSON'); }
  if (value?.status !== 'pending') throw Error('pending return status is not "pending"');
  if (value.request_id !== expectedRequestId) throw Error('pending request_id does not match the prepared job');
  if (!ID.test(value.subagent_id ?? '')) throw Error('pending subagent_id is missing or invalid');
  return {status: 'pending', request_id: value.request_id, subagent_id: value.subagent_id};
}

const digest = text => createHash('sha256').update(text, 'utf8').digest('hex');
const recoveryView = report => report && typeof report.result === 'string'
  ? {receipt_id: report.receipt_id ?? null, result_sha256: digest(report.result),
     result_bytes: Buffer.byteLength(report.result, 'utf8')}
  : null;

export function parseEvidenceLine(result) {
  const line = String(result ?? '').split('\n', 1)[0];
  if (!line.startsWith('LONG_JOB_EVIDENCE ')) return null;
  try { return JSON.parse(line.slice('LONG_JOB_EVIDENCE '.length)); } catch { return null; }
}

// Pure gate evaluation over observed facts. `mode` is 'owner-host' for a real
// run and 'shape-test' for fixtures; fixtures can never qualify.
export function evaluateEvidence(input) {
  const failures = [];
  const fail = (gate, why) => { failures.push(`${gate}: ${why}`); return false; };
  const byRequest = recoveryView(input.byRequestReport);
  const bySubagent = recoveryView(input.bySubagentReport);
  const evidence = parseEvidenceLine(input.byRequestReport?.result);
  const segments = Array.isArray(evidence?.segments) ? evidence.segments : [];
  const segmentMs = segments.reduce((sum, s) => sum + (Number(s?.duration_ms) || 0), 0);
  const distinct = new Set(segments.map(s => s?.command)).size;
  const ticks = [...(input.parentTicksMs ?? [])].sort((a, b) => a - b);
  const maxGap = ticks.length > 1
    ? Math.max(...ticks.slice(1).map((t, i) => t - ticks[i])) : null;

  const gates = {};
  gates.pending_early =
    input.pending?.status === 'pending' &&
    input.pending.request_id === input.requestId &&
    ID.test(input.pending.subagent_id ?? '') &&
    Number.isFinite(input.wrapperElapsedMs) &&
    input.wrapperElapsedMs <= MAX_PENDING_MS &&
    input.wrapperElapsedMs < input.workerDurationMs &&
    (!Number.isFinite(input.parentTimeoutMs) || input.wrapperElapsedMs < input.parentTimeoutMs)
    || fail('pending_early', 'pending response did not expose both exact IDs before the parent timeout and well before the worker finished');
  gates.one_job_identity =
    input.byRequestId === input.requestId && input.bySubagentId === input.requestId
    || fail('one_job_identity', 'recovery observations do not all name the prepared request_id');
  gates.worker_claim_observed =
    Boolean(input.workerClaimAt) && Boolean(input.workerFinishedAt)
    || fail('worker_claim_observed', 'bridge claim/finish timestamps were not both observed');
  gates.substantive_duration =
    input.workerDurationMs >= MIN_WORKER_MS &&
    evidence?.base_sha === input.baseSha &&
    segments.length >= 2 && distinct === segments.length &&
    segments.every(s => s.exit === 0 && !/\bsleep\b/.test(String(s.command))) &&
    segmentMs >= MIN_WORKER_MS && evidence.total_check_ms === segmentMs
    || fail('substantive_duration', 'worker wall time or measured distinct check segments total under 30 minutes, or evidence line is inconsistent');
  gates.parent_responsive =
    ticks.length >= 2 && maxGap !== null && maxGap <= MAX_PARENT_TICK_GAP_MS
    || fail('parent_responsive', 'parent responsiveness ticks are missing or gapped over 120 seconds during the wait');
  gates.exact_recovery =
    Boolean(byRequest?.receipt_id) && byRequest.receipt_id === bySubagent?.receipt_id &&
    byRequest.result_sha256 === bySubagent.result_sha256 &&
    byRequest.result_bytes === bySubagent.result_bytes
    || fail('exact_recovery', 'receipt or result bytes differ between request_id and subagent_id recovery');
  gates.host_method_recorded =
    input.hostMethod === 'spawn_agent/followup_task'
    || fail('host_method_recorded', 'actual host method was not recorded as spawn_agent/followup_task');
  gates.interruption_before_recovery =
    (input.interruptions ?? []).length >= 1
    || fail('interruption_before_recovery', 'no parent interruption was recorded before recovery');
  gates.one_submission =
    input.submissions === 1
    || fail('one_submission', 'exactly one actual submission was not established');
  gates.no_synthetic_worker =
    input.mode === 'owner-host' && input.syntheticWorker !== true
    || fail('no_synthetic_worker', input.mode === 'owner-host'
      ? 'worker was synthetic' : 'shape-test fixtures cannot qualify a real run');

  return {
    schema_version: 1,
    kind: 'codex-long-job-recovery',
    mode: input.mode,
    qualified: Object.values(gates).every(Boolean),
    identity: {request_id: input.requestId, subagent_id: input.pending?.subagent_id ?? null,
      native_agent_id: input.nativeAgentId ?? null},
    host_method: input.hostMethod ?? null,
    submissions: input.submissions ?? null,
    timing: {
      pending_latency_ms: input.wrapperElapsedMs ?? null,
      parent_timeout_ms: input.parentTimeoutMs ?? null,
      worker_claim_at: input.workerClaimAt ?? null,
      worker_finished_at: input.workerFinishedAt ?? null,
      worker_duration_ms: input.workerDurationMs ?? null,
      measured_check_ms: segmentMs,
      min_worker_ms: MIN_WORKER_MS,
      parent_wait_ms: ticks.length > 1 ? ticks.at(-1) - ticks[0] : null,
    },
    parent: {responsive_ticks: ticks.length, max_tick_gap_ms: maxGap,
      interruptions: input.interruptions ?? []},
    recovery: {by_request_id: byRequest, by_subagent_id: bySubagent,
      exact_match: gates.exact_recovery},
    gates,
    failures,
  };
}

export function shapeTestEvidence() {
  const baseSha = '0'.repeat(40);
  const segments = [
    {command: 'node scripts/fixture-a.mjs', exit: 0, duration_ms: 1_000_000},
    {command: 'node scripts/fixture-b.mjs', exit: 0, duration_ms: 900_000},
  ];
  const result = `LONG_JOB_EVIDENCE ${JSON.stringify({base_sha: baseSha, segments, total_check_ms: 1_900_000})}\nfixture summary`;
  const report = {receipt_id: 'report_fixture', result, outcome: 'completed'};
  return evaluateEvidence({
    mode: 'shape-test', syntheticWorker: true, baseSha,
    requestId: 'codex-long-job-fixture',
    pending: {status: 'pending', request_id: 'codex-long-job-fixture', subagent_id: 'sg_fixture'},
    wrapperElapsedMs: 42_000, parentTimeoutMs: 300_000,
    hostMethod: 'spawn_agent/followup_task', submissions: 1,
    workerClaimAt: '2026-01-01T00:00:00.000Z', workerFinishedAt: '2026-01-01T00:32:00.000Z',
    workerDurationMs: 1_920_000,
    parentTicksMs: [0, 60_000, 120_000], interruptions: [{kind: 'parent-restart', at: '2026-01-01T00:10:00.000Z'}],
    byRequestId: 'codex-long-job-fixture', bySubagentId: 'codex-long-job-fixture',
    byRequestReport: report, bySubagentReport: {...report},
  });
}

function argValue(args, name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}
const readState = path => JSON.parse(readFileSync(path, 'utf8'));
const writeState = (path, state) => writeFileSync(path, JSON.stringify(state, null, 2) + '\n', {mode: 0o600});

function runJson(command, argv, {input, timeoutMs = 30_000} = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, argv, {stdio: ['pipe', 'pipe', 'pipe']});
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', v => stdout += v);
    child.stderr.setEncoding('utf8').on('data', v => stderr += v);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(Error(`${command} ${argv.join(' ')} exited ${code}: ${stderr.trim().slice(0, 500)}`));
      try { resolvePromise(JSON.parse(stdout)); }
      catch { reject(Error(`${command} ${argv.join(' ')} did not return JSON`)); }
    });
    child.stdin.end(input);
  });
}

async function recover(state, {dalanBin, pollSeconds, timeoutSeconds}) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  const ticks = [];
  const interruptions = [...(state.interruptions ?? [])];
  let row = null;
  for (;;) {
    ticks.push(Date.now());
    try {
      row = await runJson(dalanBin, ['get', state.assignment.request_id, '--json']);
    } catch (err) {
      interruptions.push({at: new Date().toISOString(), error: String(err.message).slice(0, 300)});
      if (Date.now() > deadline) throw err;
    }
    if (row?.report) break;
    if (Date.now() > deadline) throw Error('timed out waiting for the original job to finish; IDs are preserved in the state file');
    await new Promise(r => setTimeout(r, pollSeconds * 1000));
  }
  const rpc = await runJson(dalanBin, ['mcp'], {input: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: {name: 'dalan_work_recover',
      arguments: {subagent_id: state.pending.subagent_id, request_id: state.assignment.request_id}},
  }) + '\n'});
  const recovered = rpc?.result?.structuredContent;
  if (!recovered?.report) throw Error('dalan_work_recover returned no report for the saved IDs');
  const claimAt = row.claim?.claimed_at ?? null;
  const finishedAt = row.report.created_at ?? row.report.finished_at ?? null;
  return evaluateEvidence({
    mode: 'owner-host', syntheticWorker: false,
    baseSha: state.assignment.inputs[0].base_sha,
    requestId: state.assignment.request_id,
    pending: state.pending, wrapperElapsedMs: state.pending_latency_ms ?? state.wrapper_elapsed_ms,
    parentTimeoutMs: state.parent_timeout_ms ?? null,
    hostMethod: state.host_method ?? null, submissions: state.submissions ?? null,
    nativeAgentId: state.native_agent_id ?? null,
    workerClaimAt: claimAt, workerFinishedAt: finishedAt,
    workerDurationMs: claimAt && finishedAt ? Date.parse(finishedAt) - Date.parse(claimAt) : null,
    parentTicksMs: ticks, interruptions,
    byRequestId: row.request_id, bySubagentId: recovered.request_id,
    byRequestReport: row.report, bySubagentReport: recovered.report,
  });
}

export async function main(argv) {
  const [command, ...args] = argv;
  if (!command || command === '--help') { console.log(operatorCommand()); return 0; }
  if (command === '--shape-test') {
    const evidence = shapeTestEvidence();
    console.log(JSON.stringify(evidence, null, 2));
    return evidence.gates.exact_recovery && !evidence.qualified ? 0 : 1;
  }
  if (command === 'prepare') {
    if (!args.includes('--i-opt-in-owner-host-run'))
      throw Error('refusing: pass --i-opt-in-owner-host-run to prepare an owner-host run');
    const statePath = argValue(args, '--state');
    if (!statePath) throw Error('--state is required');
    const assignment = buildAssignment({
      requestId: `codex-long-job-${randomUUID()}`,
      baseSha: argValue(args, '--base-sha'),
    });
    if (existsSync(statePath)) throw Error('state file already exists; refusing a second submission for this qualification');
    const worker = argValue(args, '--worker');
    const prompt = parentPrompt({assignment, worker});
    writeState(statePath, {assignment, worker, host_method: 'spawn_agent/followup_task', submissions: 1, interruptions: [], prepared_at: new Date().toISOString()});
    console.log(prompt);
    console.error(`\nState written to ${statePath}. Paste the prompt above into the authorized Codex parent, then run record-pending.`);
    return 0;
  }
  if (command === 'record-pending') {
    const statePath = argValue(args, '--state');
    if (!statePath) throw Error('--state is required');
    const state = readState(statePath);
    const wrapperElapsedMs = Number(argValue(args, '--pending-latency-ms') ?? argValue(args, '--wrapper-elapsed-ms'));
    if (!Number.isFinite(wrapperElapsedMs) || wrapperElapsedMs < 0)
      throw Error('--pending-latency-ms must be a non-negative number');
    state.pending = parsePending(JSON.stringify({
      status: 'pending', request_id: state.assignment.request_id,
      subagent_id: argValue(args, '--subagent-id'),
    }), state.assignment.request_id);
    state.pending_latency_ms = wrapperElapsedMs;
    const parentTimeoutMs = Number(argValue(args, '--parent-timeout-ms'));
    if (!Number.isFinite(parentTimeoutMs) || parentTimeoutMs <= wrapperElapsedMs)
      throw Error('--parent-timeout-ms must exceed the pending latency');
    state.parent_timeout_ms = parentTimeoutMs;
    state.native_agent_id = argValue(args, '--native-agent-id') ?? null;
    state.pending_recorded_at = new Date().toISOString();
    writeState(statePath, state);
    console.log(JSON.stringify(state.pending));
    return 0;
  }
  if (command === 'record-interruption') {
    const statePath = argValue(args, '--state');
    if (!statePath) throw Error('--state is required');
    const state = readState(statePath);
    if (!state.pending) throw Error('no pending return recorded; interrupt only after pending');
    const kind = argValue(args, '--kind') ?? 'parent-restart';
    if (!ID.test(kind)) throw Error('--kind is invalid');
    state.interruptions = [...(state.interruptions ?? []), {kind, at: new Date().toISOString()}];
    writeState(statePath, state);
    console.log(JSON.stringify(state.interruptions.at(-1)));
    return 0;
  }
  if (command === 'recover') {
    const statePath = argValue(args, '--state');
    if (!statePath) throw Error('--state is required');
    const state = readState(statePath);
    if (!state.pending) throw Error('no pending return recorded; run record-pending first');
    const evidence = await recover(state, {
      dalanBin: argValue(args, '--dalan-bin') ?? 'dalan',
      pollSeconds: Number(argValue(args, '--poll-seconds') ?? 30),
      timeoutSeconds: Number(argValue(args, '--timeout-seconds') ?? 7200),
    });
    console.log(JSON.stringify(evidence, null, 2));
    return evidence.qualified ? 0 : 3;
  }
  throw Error(`unknown command ${command}; run with --help`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then(
    code => { process.exitCode = code; },
    err => { console.error(String(err?.message ?? err)); process.exitCode = 2; },
  );
}
