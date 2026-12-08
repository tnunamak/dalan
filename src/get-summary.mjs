
const quoted = (value, prefix = '    | ') => String(value).split(/\r\n|\n|\r/u).map(line => prefix + line);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

/** Keep worker claims and the host's check receipts in distinct, source-labelled sections. */
function checkEvidenceLines(job) {
  const snapshot = job.report?.workspace_evidence;
  const runs = (job.worker_runs ?? []).filter(run => run.source === 'worker_reported');
  const checks = snapshot?.checks ?? [];
  const lines = [];
  if (runs.length || job.worker_run_limit) {
    lines.push('', 'Worker-reported runs (not host-verified):');
    for (const run of runs) {
      lines.push('  Command:', ...quoted(run.command), `  Exit: ${run.exit_code}`);
      if (run.output_tail) lines.push('  Bounded output tail:', ...quoted(run.output_tail));
    }
    if (job.worker_run_limit) lines.push('  Worker-reported limit:', ...quoted(job.worker_run_limit));
  }
  if (checks.length) {
    lines.push('', 'Host check records:');
    for (const check of checks) {
      const receipt = check.evidence;
      const runId = check.check_run_id ?? check.id;
      const ran = receipt?.execution === 'host' && receipt.trust === 'bridge_verified' &&
        receipt.input_phase === 'check' && Number.isInteger(check.exit_code);
      lines.push(`  ${check.check_id} (run ${runId ?? 'unknown'}): ${check.status}${ran ? ` exit ${check.exit_code} (bridge_verified)` : ' (no verified check execution)'}`);
      if (!ran || !digest(receipt.input_diff_sha256)) continue;
      const patch = snapshot.patch_artifact?.sha256;
      const applies = digest(patch) && patch === receipt.input_diff_sha256 &&
        (snapshot.diff_sha256 == null || snapshot.diff_sha256 === patch);
      lines.push(`    Tested diff: ${receipt.input_diff_sha256}${applies ? ' (matches returned patch)' : ' (does not verify the returned patch)'}`);
    }
  }
  return lines;
}

// The short terminal view of `dalan get`. Report text comes from a worker, so the caller prints it through
// terminalSafe. A job that is not finished gets the command that moves it on, never a decision.
export function formatGetSummary(job, { id, cli }) {
  const state = job.status ?? 'unknown';
  const report = job.report ?? null;
  const lines = [`Job ${id}: ${state}`];
  if (job.revised_by?.request_id) lines.push(`Correction: ${job.revised_by.request_id}`);
  if (job.target_worker) lines.push(`Worker: ${job.target_worker}`);
  if (report?.outcome && report.outcome !== 'done') lines.push(`Outcome: ${report.outcome}`);
  if (report?.summary) {
    const [first, ...rest] = quoted(report.summary, '');
    lines.push(`Summary: ${first}`, ...rest.flatMap(line => quoted(line)));
  }
  if (report?.result) lines.push('', 'Worker report:', ...quoted(report.result));
  // BLOCKED: and QUESTION: progress notes are how a worker asks the owner for something; a running job shows them.
  const asks = state === 'finished' || state === 'cancelled' ? [] : (job.progress ?? []).map(p => p?.note).filter(n => typeof n === 'string' && /^\s*(?:BLOCKED:|QUESTION:)/i.test(n));
  if (asks.length) lines.push('', 'Worker asks or is blocked:', ...asks.slice(-3).map(n => `  ${n.trim()}`), `Answer with: ${cli} note ${id} "TEXT"`);
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const artifacts = (job.artifacts?.length ?? 0) || (job.artifact_ids?.length ?? 0), checks = job.checks?.length ?? 0;
  if (artifacts || checks) lines.push('', `Evidence: ${[artifacts && count(artifacts, 'artifact'), checks && count(checks, 'check')].filter(Boolean).join(', ')}`);
  lines.push(...checkEvidenceLines(job));
  const next = correctionAction(job, cli) ?? (state === 'finished' ? (hasSuccessfulReport(job) ? `${cli} decide ${id} accepted` : null)
    : state === 'cancelled' ? null
    : `${cli} wait ${id} --timeout 3600, then ${cli} get ${id}`);
  if (next) lines.push('', `Next: ${next}`);
  lines.push(`Full record: ${cli} get ${id} --json`);
  return lines.join('\n');
}

const correctionAction = (job, cli) => job?.revised_by?.request_id ? `${cli} get ${job.revised_by.request_id}` : null;
const hasSuccessfulReport = job => ['completed', 'done'].includes(job?.report?.outcome);

// Piped human output retains the full JSON record and adds only this stderr guidance.
export function formatGetEndNote(job, { id, cli, decideWords }) {
  const correction = correctionAction(job, cli);
  return correction ? `Next: ${correction}` : job?.status === 'finished' && hasSuccessfulReport(job) ? `decide: ${cli} decide ${id} ${decideWords}` : null;
}

// `dalan wait` on a terminal: one line, in place of the JSON status document.
export function formatWaitLine(result, { id, cli, seconds }) {
  const state = result?.status ?? 'unknown';
  if (state === 'timeout') return `Job ${id}: still open after ${seconds} s. Wait longer with: ${cli} wait ${id} --timeout 3600`;
  const tail = state === 'cancelled' ? '' : `. Read it with: ${cli} get ${id}`;
  return `Job ${id}: ${state}${tail}`;
}
