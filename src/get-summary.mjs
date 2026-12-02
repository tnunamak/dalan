
// The short terminal view of `dalan get`. Report text comes from a worker, so the caller prints it through
// terminalSafe. A job that is not finished gets the command that moves it on, never a decision.
export function formatGetSummary(job, { id, cli }) {
  const state = job.status ?? 'unknown';
  const report = job.report ?? null;
  const lines = [`Job ${id}: ${state}`];
  if (job.revised_by?.request_id) lines.push(`Correction: ${job.revised_by.request_id}`);
  if (job.target_worker) lines.push(`Worker: ${job.target_worker}`);
  if (report?.outcome && report.outcome !== 'done') lines.push(`Outcome: ${report.outcome}`);
  const workerLines = value => String(value).split(/\r\n|[\n\r\u0085\u2028\u2029]/u);
  if (report?.summary) {
    const [first, ...rest] = workerLines(report.summary);
    lines.push(`Summary: ${first}`, ...rest.map(line => `  | ${line}`));
  }
  if (report?.result) lines.push('', 'Worker report:', ...workerLines(report.result).map(line => `  | ${line}`));
  // BLOCKED: and QUESTION: progress notes are how a worker asks the owner for something; a running job shows them.
  const asks = state === 'finished' || state === 'cancelled' ? [] : (job.progress ?? []).map(p => p?.note).filter(n => typeof n === 'string' && /^\s*(?:BLOCKED:|QUESTION:)/i.test(n));
  if (asks.length) lines.push('', 'Worker asks or is blocked:', ...asks.slice(-3).flatMap(n => workerLines(n.trim()).map(line => `  | ${line}`)), `Answer with: ${cli} note ${id} "TEXT"`);
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const artifacts = (job.artifacts?.length ?? 0) || (job.artifact_ids?.length ?? 0), checks = job.checks?.length ?? 0;
  if (artifacts || checks) lines.push('', `Evidence: ${[artifacts && count(artifacts, 'artifact'), checks && count(checks, 'check')].filter(Boolean).join(', ')}`);
  const next = correctionAction(job, cli) ?? (state === 'finished' ? `${cli} decide ${id} accepted`
    : state === 'cancelled' ? null
    : `${cli} wait ${id} --timeout 3600, then ${cli} get ${id}`);
  if (next) lines.push('', `Next: ${next}`);
  lines.push(`Full record: ${cli} get ${id} --json`);
  return lines.join('\n');
}

const correctionAction = (job, cli) => job?.revised_by?.request_id ? `${cli} get ${job.revised_by.request_id}` : null;

// Piped human output retains the full JSON record and adds only this stderr guidance.
export function formatGetEndNote(job, { id, cli, decideWords }) {
  const correction = correctionAction(job, cli);
  return correction ? `Next: ${correction}` : job?.status === 'finished' ? `decide: ${cli} decide ${id} ${decideWords}` : null;
}

// `dalan wait` on a terminal: one line, in place of the JSON status document.
export function formatWaitLine(result, { id, cli, seconds }) {
  const state = result?.status ?? 'unknown';
  if (state === 'timeout') return `Job ${id}: still open after ${seconds} s. Wait longer with: ${cli} wait ${id} --timeout 3600`;
  const tail = state === 'cancelled' ? '' : `. Read it with: ${cli} get ${id}`;
  return `Job ${id}: ${state}${tail}`;
}
