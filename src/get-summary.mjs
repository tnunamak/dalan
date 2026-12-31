import { workerRunEvidenceLines } from './worker-runs.mjs';
import { formatUseStates } from './owner-use.mjs';
import { verificationLines, verificationSummary } from './forge-verification.mjs';
import { ordinaryRetentionStatement } from './ordinary-retention.mjs';
import { quoted, REPORT_NOTICE_LINE, workerLines } from './owner-report-return.mjs';
import { shellId } from './answer-owner-receipt.mjs';
import { decideLine } from './inbox.mjs';
import { implementationPatchNote } from './implementation-completion-words.mjs';
import { afterJobCost, showDecisionPrompt } from './after-job-cost.mjs';
import { reportSaysPartial, untestedByDalan } from './build-test-summary.mjs';

// The short terminal view of `dalan get`. Report text comes from a worker, so the caller prints it through
// terminalSafe. A job that is not finished gets the command that moves it on, never a decision.
export function formatGetSummary(job, { id, cli, platform = process.platform }) {
  const state = job.status ?? 'unknown';
  const report = job.report ?? null;
  const waiting = job.waiting_on_answers ?? (job.waiting_on_answer ? [job.waiting_on_answer] : []);
  const lines = [`Job ${id}: ${waiting[0]?.message ?? state}`, ...waiting.slice(1).map(q => `  ${q.message}`)];
  // A completed report that opens by calling itself partial must not read as whole at the top.
  const cameBackInPart = state === 'finished' && reportSaysPartial(report);
  if (cameBackInPart) lines.push(`This job came back in part: the worker's report says so.`);
  if (job.revised_by?.request_id) lines.push(`Correction: ${job.revised_by.request_id}`);
  if (job.target_worker) lines.push(`Worker: ${job.target_worker}`);
  if (job.moved_notice) lines.push(job.moved_notice);
  // Dalan's own word on a job that waits or that it stopped. A message can fail to arrive; this stays with the job.
  if (job.dalan_notice) lines.push(job.dalan_notice);
  if(job.continuation_reason) lines.push('Kept first reason (not a final report). '+REPORT_NOTICE_LINE,workerLines(job.continuation_reason.summary),workerLines(job.continuation_reason.result));
  if(job.worker_unclaimed_ready_look?.message)lines.push(job.worker_unclaimed_ready_look.message);
  if (job.runs?.length) {
    lines.push(`${job.runs.length} attempt${job.runs.length === 1 ? '' : 's'} so far:`);
    for (const [i, run] of job.runs.entries()) lines.push(`  ${i + 1}. ${run.worker}: ${run.words}`, ...(run.note ? [`     ${run.note}`] : []),
      ...(run.partial ? [`     Its partial report (not the result of this job). ${REPORT_NOTICE_LINE}`, workerLines(run.partial)] : []));
  } else if (job.attempts?.list?.length > 1) {
    lines.push(`Attempts (${job.attempts.list.length} of at most ${job.attempts.cap}):`);
    for (const a of job.attempts.list) lines.push(`  ${a.number}. ${a.worker}: ${a.stage}${a.expired ? ' (expired, not proved stopped)' : ''}${a.end_reason ? `, ended ${a.end_reason}${a.tool ? ` (${a.tool})` : ''}` : ''}`);
    if (job.attempts.outcome === 'tool_unavailable') lines.push(`  No attempt left: verified workers were ${job.attempts.verified_workers?.join(', ') || 'none'}`);
  }
  if (job.timing?.first_substantive_at) lines.push(`Work started: ${job.timing.first_substantive_at}`);
  else if (job.timing) lines.push('Work started: unknown (no start receipt observed)');
  if (job.timing?.ended_at) lines.push(`Job ended: ${job.timing.ended_at}`);
  // The line starts "Tests:" when Dalan has something of its own to say about them; a quote alone replaces nothing.
  const tested = typeof job.test_summary === 'string' && job.test_summary.startsWith('Tests:');
  if (!tested && job.host_check_availability?.cause === 'job_execution_mode')
    lines.push(`Owner-host checks: not requested (execution=${job.host_check_availability.execution}). ${job.host_check_availability.owner_action}`);
  if (job.result_delivery?.delivery === 'unknown')
    lines.push(`Result delivery: unknown (${job.result_delivery.uncertain_reason ?? 'no reason recorded'}). The result is recoverable: ${cli} inbox`);
  const wake = job.wake_accounting;
  if (wake?.last_held) lines.push(`Last wake hold: ${wake.last_held.reason}`);
  if (wake?.charged_cap) {
    const {continue: turns, attention: notices} = wake.charged_cap;
    lines.push(`Wake cap charges for this job: ${turns.effects} continuation(s), ${turns.reserved_cost_units} reserved cost unit(s), ${notices.effects} notice(s). This is not a provider bill.`);
  }
  if (report?.outcome && report.outcome !== 'done') lines.push(`Outcome: ${report.outcome}`);
  if (report?.refusal_notice) lines.push(report.refusal_notice);
  const patchNote=implementationPatchNote(report);
  if(patchNote)lines.push(patchNote);
  if (report?.summary || report?.result) lines.push(REPORT_NOTICE_LINE);
  if (job.published_draft?.url) lines.push(`Draft pull request: ${job.published_draft.url}`);
  if (job.no_pull_request) lines.push(job.no_pull_request);
  if (report?.summary) lines.push('Summary:', workerLines(report.summary));
  if (report?.result) lines.push('', workerLines(report.result));
  if (typeof job.test_summary === 'string') lines.push('', job.test_summary);
  const workerRuns = workerRunEvidenceLines(job);
  if (workerRuns.length) lines.push('', ...(platform === 'darwin' && job.worker_runs?.length ? ['The worker says it ran these commands:'] : []), ...workerRuns);
  const checked = verificationLines(job.verification_evidence).filter(line => !tested || line.startsWith('Published head:'));
  if (checked.length) lines.push('', ...checked);
  const verification = tested ? [] : checkEvidenceLines(report?.delegated_result?.verification, report?.delegated_result?.receipts?.e5_check_runs, cli);
  if (verification.length) lines.push('', ...verification);
  if (!report?.retention?.retain_until && (state === 'queued' || state === 'claimed')) lines.push('', ordinaryRetentionStatement);
  if (report?.retention?.retain_until) lines.push('', `Result kept until: ${report.retention.retain_until} (${report.retention.days}-day floor after completion)`);
  // BLOCKED: and QUESTION: progress notes are how a worker asks the owner for something; a running job shows them.
  const asks = state === 'finished' || state === 'cancelled' ? [] : (job.progress ?? []).map(p => p?.note).filter(n => typeof n === 'string' && /^\s*(?:BLOCKED:|QUESTION:)/i.test(n));
  if (waiting.length) lines.push('', `Read the question: ${cli} questions ${id} --json`);
  if (!waiting.length && asks.length) lines.push('', 'Worker asks or is blocked:', ...asks.slice(-3).map(n => `  ${quoted(n.trim())}`), `Answer with: ${cli} note ${id} "TEXT"`);
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const artifacts = (job.artifacts?.length ?? 0) || (job.artifact_ids?.length ?? 0), checks = job.checks?.length ?? 0;
  if (artifacts || checks) lines.push('', `Evidence: ${[artifacts && count(artifacts, 'artifact'), checks && count(checks, 'check')].filter(Boolean).join(', ')}`);
  const use = state === 'finished' ? formatUseStates(job.use_states) : null;
  if (use) lines.push('', use);
  const partial = partialPatch(job);
  const completedPartial = cameBackInPart && completedUnappliedPatch(job) ? report.workspace_evidence.patch_artifact : null;
  const untestedMac = platform === 'darwin' && (partial || completedUnappliedPatch(job)) &&
    (report?.delegated_result?.verification?.state === 'not_run' ||
      (!report?.delegated_result && !job.checks?.length));
  if (untestedMac) {
    const pin = job.assignment?.inputs?.find(input => input.github_repo)?.base_sha;
    const base = /^[a-f0-9]{40}$/.test(pin ?? '') ? pin : 'BASE';
    // A folder name of this job's own, so the printed line runs as it stands.
    const folder = `../check-${id.replace(/[^A-Za-z0-9]/g, '').slice(-8)}`;
    lines.push('', 'Not tested by Dalan. Look and test in a separate folder. Run this in your checkout of the repository:',
      `  git worktree add --detach ${folder} ${base} && ${cli} apply ${id} --dir ${folder}`,
      'This records "applied"; you can still apply it to your own folder.');
  }
  if (partial) lines.push('', `Partial patch: ${partial.size} bytes (the build is still blocked; review before applying).`);
  else if (completedPartial) lines.push('', `Partial patch: ${completedPartial.size} bytes (the worker's report says only part is done; review before applying).`);
  const next = correctionAction(job, cli) ?? (partial || completedPartial ? `${cli} apply ${id} --dir CHECKOUT` : completedUnappliedPatch(job) ? `${cli} apply ${id}` : state === 'finished' ? decisionCommand(job, { id, cli })
    : waiting.length ? waiting.map(q => q.human_only ? 'A human must take the required operator action.'
      : `${cli} answer ${id} ${q.question_id} "TEXT"`).join('\n      ')
    // Waiting alone does not move a job that Dalan has a word on: that word says what does.
    : state === 'cancelled' || state === 'queued' && job.dalan_notice ? null
    : `${cli} wait ${id} --timeout 3600, then ${cli} get ${id}`);
  if (next?.startsWith(`${cli} apply `)) {
    const pin = job.assignment?.inputs?.find(input => input.github_repo);
    if (pin) lines.push('', `Repository for patch: ${pin.github_repo}${pin.base_ref ? ` (${pin.base_ref})` : ''}`);
  }
  if (next) lines.push('', `Next: ${next}`);
  const failed = failedNext(job, {id, cli});
  if (failed) lines.push('', failed);
  if (job.decide_command && next !== job.decide_command) lines.push(decisionNote(job));
  lines.push(`Full record: ${cli} get ${id} --json`);
  if (state === 'finished' && job.result_cost) lines.push(job.result_cost);
  return lines.join('\n');
}

// What a check result proves, in words that never turn an exit code into test results (v3 W5).
const EVIDENCE_WORDS = {
  attested_exit: 'attested exit only (the owner host saw each check command exit; no test cases were observed)',
  observed_cases: 'test cases observed independently',
  none: 'none (no check ran)'
};
const checkWords = check => check.reason === 'no_tests_ran' ? 'exited 0 but ran no tests' : check.state === 'passed' ? 'exited 0' : check.state === 'failed' ? 'exited with an error' : `not run${check.reason ? ` (${check.reason})` : ''}`;
const testWords = count => count ? `${count.tests} tests, ${count.pass} passed, ${count.fail} failed, ${count.skipped} skipped as reported by the test runner (not observed)` : 'runner-reported test count unavailable (no test summary printed)';
function runFactLine(check) {
  if (!check.selector) return null;
  const { plan } = check.selector, tool = check.toolchain ?? {};
  return `    plan ${plan.id} v${plan.version}; ${testWords(check.runner_reported_test_count ?? check.test_count)}; node ${tool.node ?? 'unknown'}; environment lock ${tool.environment_lock_sha256 ?? 'none'}; candidate ${check.candidate?.tree_digest ?? 'unknown'}; ${check.started_at} to ${check.finished_at}`;
}
// v3 Amendment 3 item 3: a result whose check ran an owner setup command says its dependencies are not pinned and not offline.
const DEPENDENCY_WORDS = {
  owner_setup: "installed by the owner's setup command at the base commit; not pinned, not offline.",
  base_lockfile: "prepared by the bridge from the base commit's lockfile; not offline.",
  none: 'none (the owner check has no setup command).'
};
export function checkEvidenceLines(verification, receipts, cli = 'dalan') {
  if (!verification?.checks?.length) return [];
  const ran = verification.checks.filter(check => check.state === 'passed' || check.state === 'failed').length;
  const evidence = verification.evidence === 'attested_exit' && ran < verification.checks.length
    ? `attested exit only, for the ${ran} of ${verification.checks.length} checks that ran (no test cases were observed)`
    : EVIDENCE_WORDS[verification.evidence] ?? EVIDENCE_WORDS.none;
  const reason = verification.reason === 'evidence_below_minimum'
    ? 'the owner plan requires observed test cases, and this version of Dalan cannot observe them yet; the check itself did not fail, and the owner can lower the minimum to attested exit' : verification.reason;
  const coverage = verification.coverage;
  const coverageLines = Array.isArray(coverage?.covered) && Array.isArray(coverage?.omitted) ? [
    `  Checks covered: ${coverage.covered.join(', ') || 'none'}.`,
    `  Checks omitted: ${coverage.omitted.join(', ') || 'none'}.`
  ] : [];
  // The newest run of each check is the one the verification used.
  const runOf = new Map((Array.isArray(receipts) ? receipts : []).filter(run => run?.check_id).map(run => [run.check_id, run]));
  return [`Verification: ${verification.state}${reason ? ` (${reason})` : ''}. Evidence: ${evidence}.`,
    ...coverageLines,
    ...verification.checks.flatMap(check => {
      const run = runOf.get(check.check_id), dependencies = check.dependencies ?? run?.dependencies;
      const lines = [`  ${check.check_id}: ${checkWords(check)}; evidence ${check.evidence ?? 'none'}${check.evidence_required === 'observed_cases' ? '; independently observed test cases required' : ''}`, runFactLine(check)].filter(Boolean);
      if (DEPENDENCY_WORDS[dependencies]) lines.push(`    dependencies: ${DEPENDENCY_WORDS[dependencies]}`);
      if (check.state !== 'passed' && run?.output_artifact_id) {
        const tail = typeof run.output_tail === 'string' && run.output_tail ? run.output_tail.split('\n') : [];
        if (tail.length) lines.push(`    last ${tail.length} line${tail.length === 1 ? '' : 's'} of ${run.phase ?? 'check'} output (redacted):`, ...tail.map(line => `      ${line}`));
        lines.push(`    full output: ${cli} artifact ${run.output_artifact_id} --output FILE`);
      }
      return lines;
    })];
}

function partialPatch(job) {
  const report = job?.report, artifact = report?.workspace_evidence?.patch_artifact;
  return job?.status === 'finished' && report?.outcome === 'blocked' &&
    !job.superseded_by && job.review !== true && job.decision?.decision !== 'not_useful' && artifact?.artifact_id && Number.isSafeInteger(artifact.size) && artifact.size > 0 ? artifact : null;
}

const correctionAction = (job, cli) => job?.revised_by?.request_id ? `${cli} get ${job.revised_by.request_id}` : null;
const hasSuccessfulReport = job => ['completed', 'done'].includes(job?.report?.outcome);

// Only a nonempty, bridge-designated workspace patch is a change. A report or
// an arbitrary attachment alone does not establish that there is a patch.
function completedUnappliedPatch(job) {
  const artifact = job?.report?.workspace_evidence?.patch_artifact;
  return job?.status === 'finished' && hasSuccessfulReport(job) &&
    !job.superseded_by && job.review !== true && artifact?.artifact_id && Number.isSafeInteger(artifact.size) && artifact.size > 0 &&
    !job.use_states?.landed?.value && !job.use_states?.used?.value && !job.use_states?.stale?.value &&
    !['applied', 'stale', 'rejected', 'not_useful'].includes(job.decision?.decision);
}

// What the owner's `get` adds to a successful result nobody has decided yet. WORD stands for the reader's own choice:
// no decision is suggested, and the line run as it is records nothing.
export function decisionCommand(job, { id, cli, terminalFeedback = false }) {
  if (!showDecisionPrompt(job, terminalFeedback)) return null;
  return decideLine(shellId(id), cli);
}

// Called with the result of an owner-capability read.
export function afterJobFields(job, { id, cli, offerDecision = true }) {
  if (job?.status !== 'finished' || job.request_id !== id || !job.report) return {};
  const command = offerDecision ? decisionCommand(job, {id, cli, terminalFeedback: true}) : null;
  const cost = afterJobCost(job);
  return {
    ...(cost ? { result_cost: cost } : {}),
    ...(hasSuccessfulReport(job) ? {} : {result_outcome: job.report.outcome}),
    ...(command ? {decide_command: command} : {}),
  };
}

function decisionNote(job) {
  if (!job.decide_command) return null;
  const label = job.result_outcome === 'blocked' ? 'Decision on the blocked job'
    : job.result_outcome === 'failed' || job.result_outcome === 'refused_by_provider' ? 'Decision on the failed job'
    : 'Decision';
  return `${label}: ${job.decide_command}`;
}

export function afterJobNote(job) {
  if (job?.status !== 'finished') return null;
  return [job.result_cost, decisionNote(job)].filter(Boolean).join('\n') || null;
}

// Piped human output retains the full JSON record and adds only this stderr guidance.
export function formatGetEndNote(job, options) {
  const base = formatGetBaseNote(job, options);
  const decision = job?.decide_command && !base?.includes(job.decide_command) ? decisionNote(job) : null;
  // What to do comes last, where the eye is.
  return [job?.result_cost, base, decision].filter(Boolean).join('\n') || null;
}

function failedNext(job, {id, cli}) {
  if (job?.status !== 'finished' || job.decision || job.superseded_by || job.revised_by || partialPatch(job) || !['failed','blocked','refused_by_provider'].includes(job.report?.outcome)) return null;
  const repo = job.assignment?.inputs?.find(input => input.github_repo)?.github_repo;
  const same = repo ? ` --repo ${repo}${job.assignment.execution_scope === 'implementation' ? ' --change' : ''}` : '';
  const paths = job.assignment?.scope_paths, more = repo && (Array.isArray(paths) && paths.some(p => p !== '.') || job.assignment.inputs.some(input => input.base_ref));
  // With a decide line of its own the job already says how to close it, with every word that fits.
  return `To try again: ${cli} submit --follows ${shellId(id)}${same} --brief "TEXT"${more ? '\n  (it takes the whole repository from its default branch; name the paths and the branch again)' : ''}${job.decide_command ? '' : `\nTo clear this result: ${cli} decide ${shellId(id)} not_useful`}`;
}

function formatGetBaseNote(job, { id, cli }) {
  const correction = correctionAction(job, cli);
  if (correction) return `Next: ${correction}`;
  const pin = job.assignment?.inputs?.find(input => input.github_repo);
  const destination = pin ? `Repository for patch: ${pin.github_repo}${pin.base_ref ? ` (${pin.base_ref})` : ''}\n` : '';
  if (partialPatch(job)) return `${destination}Partial patch (build still blocked): ${cli} apply ${id} --dir CHECKOUT`;
  if (job?.status === 'finished' && reportSaysPartial(job.report) && completedUnappliedPatch(job))
    return `${destination}Partial patch (the worker's report says only part is done): ${cli} apply ${id} --dir CHECKOUT`;
  const decide = job?.decision || job?.superseded_by || job?.revised_by ? null : `decide: ${decideLine(shellId(id), cli)}`;
  if (completedUnappliedPatch(job)) return `${destination}Next: ${cli} apply ${id}${decide ? `\nor ${decide}` : ''}`;
  return job?.status === 'finished' && hasSuccessfulReport(job) ? decide : failedNext(job, {id, cli});
}

// `dalan wait` on a terminal: one line, in place of the JSON status document.
export function formatWaitLine(result, options) {
  return [formatWaitBase(result, options), afterJobNote(result)].filter(Boolean).join('\n');
}

function formatWaitBase(result, { id, cli, seconds }) {
  const state = result?.status ?? 'unknown';
  if (state === 'timeout' && result.verification_evidence?.state==='pending') return `Job ${id}: ${verificationSummary(result.verification_evidence)}. Check with: ${cli} get ${id}`;
  if (state === 'timeout') return `Job ${id}: still open after ${seconds} s. Wait longer with: ${cli} wait ${id} --timeout 3600${result.how_it_starts ? `\n${result.how_it_starts}` : ''}${result.worker_unclaimed_ready_look?.message ? `\n${result.worker_unclaimed_ready_look.message}` : ''}${result.dalan_notice ? `\n${result.dalan_notice}` : ''}`;
  // Who had the job before, in a line of its own.
  const moved = result?.moved_notice ? `\n${result.moved_notice}` : '';
  if (result?.refusal_notice) return `Job ${id}: ${result.refusal_notice} Read the report with: ${cli} get ${id}${moved}`;
  if (state === 'cancelled' && result.dalan_notice) return `Job ${id}: cancelled. ${result.dalan_notice}${moved}`;
  const tail = state === 'cancelled' ? '' : `. Read it with: ${cli} get ${id}`;
  const verified=result?.delegated_result?.verification;
  const settled=['passed','failed','not_run'].includes(verified?.state)&&verified.reason!=='verification_pending';
  const label=state==='finished'&&settled&&Object.hasOwn(EVIDENCE_WORDS,verified.evidence)
    ? ` (owner check ${verified.state}; ${verified.evidence})` : '';
  const evidence=verificationSummary(result?.verification_evidence);
  const outcome=result?.outcome??result?.delegated_result?.legacy_projection?.outcome;
  const cameBackInPart=state==='finished'&&reportSaysPartial({outcome,summary:result?.report_summary,result:result?.report_result});
  return `Job ${id}: ${state}${cameBackInPart?` \u2014 came back in part: the worker's report says so`:''}${label}${evidence?` (${evidence})`:''}${tail}${untestedByDalan(result?.test_summary)?`\n${result.test_summary}`:''}${result?.no_pull_request ? `\n${result.no_pull_request}` : ''}${result?.implementation_patch_note ? `\n${result.implementation_patch_note}` : ''}${result?.worker_unclaimed_ready_look?.message ? `\n${result.worker_unclaimed_ready_look.message}` : ''}${state!=='cancelled'&&result?.dalan_notice ? `\n${result.dalan_notice}` : ''}${moved}`;
}
