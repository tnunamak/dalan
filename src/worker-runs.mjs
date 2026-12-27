import {parseWorkerCheckPin} from './worker-check-pin.mjs';

// What a worker with its own computer reports about the code it ran. Every field is the worker's own statement
// (worker_reported). The bridge's own check runs are a separate record and keep their own label.
export const WORKER_RUNS_MAX = 8, RUN_COMMAND_MAX = 512, RUN_TAIL_MAX = 8192, RUN_LIMIT_MAX = 1024;
const text = (value, label, max, allowEmpty) => {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || Buffer.byteLength(value) > max) throw new Error(`invalid runs: ${label} must be a${allowEmpty ? '' : ' non-empty'} string of at most ${max} bytes`);
  return value;
};
export function parseWorkerRuns(runs, runLimit, redact = value => value) {
  if (runs !== undefined && (!Array.isArray(runs) || runs.length > WORKER_RUNS_MAX)) throw new Error(`invalid runs: expected at most ${WORKER_RUNS_MAX} entries`);
  const parsed = (runs ?? []).map((run, index) => {
    if (!run || typeof run !== 'object' || Array.isArray(run) || Object.keys(run).some(key => !['command', 'exit_code', 'output_tail', 'source_pin', 'kind'].includes(key))) throw new Error('invalid runs: each run is {command, exit_code, output_tail, source_pin?, kind?}');
    if (!Number.isInteger(run.exit_code) || run.exit_code < 0 || run.exit_code > 255) throw new Error('invalid runs: exit_code must be an integer from 0 to 255');
    if (run.kind !== undefined && !['check','source_validation'].includes(run.kind)) throw new Error('invalid runs: kind must be check or source_validation');
    const kind=run.kind===undefined?{}:{kind:run.kind};
    const command=text(run.command, 'command', RUN_COMMAND_MAX, false);
    const pin=run.source_pin===undefined?{}:{source_pin:parseWorkerCheckPin(run.source_pin,command,index)};
    return {command:redact(command),exit_code:run.exit_code,output_tail:redact(text(run.output_tail ?? '', 'output_tail', RUN_TAIL_MAX, true)),...pin,...kind};
  });
  const limit = runLimit === undefined ? null : redact(text(runLimit, 'run_limit', RUN_LIMIT_MAX, false));
  return { runs: parsed, run_limit: limit };
}

// The hosted session a job ran in, as the worker says it ended. A session is a start and an end the worker reports;
// the time between a claim and a report is a different measurement and is never used in its place.
export const SESSION_MAX_MS = 24 * 3600 * 1000, SESSION_FUTURE_SLACK_MS = 60 * 1000;
export function parseWorkerSession(session, nowMs) {
  if (session === undefined) return null;
  if (!session || typeof session !== 'object' || Array.isArray(session) || Object.keys(session).some(key => !['started_at', 'ended_at'].includes(key))) throw new Error('invalid session: expected {started_at, ended_at}');
  const instant = (value, label) => {
    const ms = typeof value === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value) ? Date.parse(value) : NaN;
    if (!Number.isFinite(ms)) throw new Error(`invalid session: ${label} must be a UTC ISO timestamp`);
    return ms;
  };
  const start = instant(session.started_at, 'started_at'), end = instant(session.ended_at, 'ended_at');
  if (end < start) throw new Error('invalid session: ended_at is before started_at');
  if (end > nowMs + SESSION_FUTURE_SLACK_MS) throw new Error('invalid session: ended_at is in the future');
  if (end - start > SESSION_MAX_MS) throw new Error('invalid session: longer than 24 hours is not a hosted session');
  return { started_at: new Date(start).toISOString(), ended_at: new Date(end).toISOString(), duration_ms: end - start };
}

// What one job cost the worker that ran it: the model, the tokens, the money and the wall time it spent. Every field is
// optional and is the worker's own statement (worker_reported): the bridge cannot see a provider's meter.
export const USAGE_FIELDS = ['model', 'input_tokens', 'output_tokens', 'cost_usd', 'wall_ms'];
export const USAGE_MODEL_MAX = 128, USAGE_TOKENS_MAX = 1e12, USAGE_COST_USD_MAX = 1e6;
export function parseWorkerUsage(usage, redact = value => value) {
  if (usage === undefined) return null;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage) || Object.keys(usage).some(key => !USAGE_FIELDS.includes(key)))
    throw new Error(`invalid usage: expected {${USAGE_FIELDS.join(', ')}}`);
  const count = (label, max) => {
    const value = usage[label];
    if (value === undefined) return null;
    if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new Error(`invalid usage: ${label} must be a whole number from 0 to ${max}`);
    return value;
  };
  const { model } = usage;
  if (model !== undefined && (typeof model !== 'string' || !model.trim() || Buffer.byteLength(model) > USAGE_MODEL_MAX || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(model)))
    throw new Error(`invalid usage: model must be a non-empty single-line string of at most ${USAGE_MODEL_MAX} bytes`);
  const cost = usage.cost_usd;
  if (cost !== undefined && (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0 || cost > USAGE_COST_USD_MAX))
    throw new Error(`invalid usage: cost_usd must be a number from 0 to ${USAGE_COST_USD_MAX}`);
  const parsed = { model: model === undefined ? null : redact(model), input_tokens: count('input_tokens', USAGE_TOKENS_MAX),
    output_tokens: count('output_tokens', USAGE_TOKENS_MAX), cost_usd: cost ?? null, wall_ms: count('wall_ms', SESSION_MAX_MS) };
  if (Object.values(parsed).every(value => value === null)) throw new Error(`invalid usage: name at least one of ${USAGE_FIELDS.join(', ')}`);
  return parsed;
}

// Usage is ancillary evidence. Once the authenticated finish has a stored result, replay
// checks that result in Store; a second copy of usage neither replaces it nor revalidates it.
export function parseFinishUsage(usage, existingReport, redact) {
  return existingReport ? null : parseWorkerUsage(usage, redact);
}

// Requester views reuse stored, redacted evidence. Keep the raw bounded record in get --json;
// display only a small inert preview so a worker tail cannot create new report headings.
const RUN_PREVIEW_BYTES = 512;
const quoteText = value => JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029]/gu,
  c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const oneLine = value => /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value) ? quoteText(value) : value;

export function workerRunEvidenceLines(row) {
  const runs = (row.worker_runs ?? []).slice(0, WORKER_RUNS_MAX);
  const lines = [];
  if ((runs.length || row.worker_run_limit) && row.report?.receipt_id)
    lines.push(`Result receipt: ${oneLine(row.report.receipt_id)}`);
  if (runs.length) {
    lines.push(`worker runs (worker_reported, not checked by the bridge): ${runs.map(run => `${oneLine(run.command)} exit ${run.exit_code}`).join('; ')}`);
    runs.forEach((run, index) => {
      if (!run.output_tail) return;
      const bytes = Buffer.from(run.output_tail);
      const preview = bytes.subarray(Math.max(0, bytes.length - RUN_PREVIEW_BYTES)).toString();
      lines.push(`  output ${index + 1} (quoted worker data${bytes.length > RUN_PREVIEW_BYTES ? '; tail preview truncated' : ''}): ${quoteText(preview)}`);
    });
  }
  const pins=row.report?.workspace_evidence?.worker_pin_checks??[];
  for(const pin of pins.slice(0,WORKER_RUNS_MAX))
    lines.push(`  worker run ${pin.run_index+1} source (worker_reported): ${pin.repository}@${pin.commit}, tree ${pin.tree}`);
  if (row.worker_run_limit) lines.push(`worker run limit (worker_reported): ${oneLine(row.worker_run_limit)}`);
  // v3 Amendment 12: what the worker says it pushed. Its own statement; never a W3-verified publication.
  for (const item of (row.worker_published ?? []).slice(0, WORKER_RUNS_MAX))
    lines.push(`worker_published (worker_reported, not a W3-verified publication, never merged by Dalan): ${item.kind === 'pull_request' ? 'PR ' + oneLine(item.url) : 'branch ' + oneLine(item.ref)}`);
  return lines;
}
