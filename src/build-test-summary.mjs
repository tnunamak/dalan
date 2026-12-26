import { parseTestSummary } from './delegated-candidate-verifier.mjs';
import { checkRunOutcome, UNTESTED_CAUSES } from './delegated-result-fields.mjs';
import { redactOutput } from './redaction.mjs';
import { excerpt, terminalSafeLine, quoted } from './terminal-safe.mjs';

const code = value => typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : null;
const checkName = value => typeof value === 'string' && /^[A-Za-z0-9_./-]{1,128}$/.test(value) ? value : 'owner check';
const artifact = value => typeof value === 'string' && /^art_[A-Za-z0-9_-]{8,128}$/.test(value) ? value : null;
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const list = value => Array.isArray(value) ? value : [];
const counts = value => value && ['tests','pass','fail','skipped'].every(key=>Number.isSafeInteger(value[key])&&value[key]>=0) ? value : null;
const output = receipts => {
  const ids = [...new Set(receipts.map(run=>artifact(run?.output_artifact_id)).filter(Boolean))];
  return ids.length ? `; output: ${ids.slice(0,3).join(', ')}${ids.length>3?' (more in the full record)':''}` : '; output unavailable';
};
function checkText(label,exit,count) {
  if(!count) return `${label} exited ${exit}; no test count reported`;
  if(count.tests===0) return `${label} selected no tests (no_tests_ran)`;
  return `${label} reported ${count.pass} passed, ${count.fail} failed, ${count.skipped} skipped (${count.tests} test${count.tests===1?'':'s'}; exit ${exit})`;
}

// The word as a statement about the work: alone, in capitals, before a colon or a dash, or with a word for the work. "Partial
// refunds are now supported" is a finished change.
const PARTIAL_WORK=/^partial(?:ly)?\**(?:\s*(?:$|[:;,.(–—/[]|-\s)|\s+(?:slice|patch|results?|work|change|implementation|delivery|review|report|answer|solution|fix(?:es)?|progress|completion|success|coverage|only|done|complete|completed|implemented|finished|reviewed|tested|verified|fixed|addressed|resolved|working|still)\b)/i;
// "Partial progress is now shown": the sentence says that something is there for the user, so "partial" names a thing. Only these
// words count; anything else after "now" or "already" may still speak of unfinished work and keeps the mark.
const NOW_THERE=/^[^:;,.(–—/[]*\b(?:can now|(?:is|are) now (?:shown|listed|supported|available|handled|possible)|(?:was|were) already (?:there|in place|supported|available))\b/i;
const saysPartial=line=>{ const text=line.replace(/^[-+*# \t]+/,''); return !NOW_THERE.test(text)&&(/^PARTIAL(?:LY)?\b/.test(text)||PARTIAL_WORK.test(text)); };

// A worker may summarize completed parts before naming the part still missing.
// Quote its first explicit marker outside code, not infer an outcome from prose.
function partialQuote(report) {
  if(!['completed','done'].includes(report?.outcome)) return null;
  let fence=null;
  for(const raw of String(redactOutput(report.summary??'')).split(/[\r\n\u000b\u000c\u0085\u2028\u2029]/)) {
    const line=raw.trim(),marker=/^(`{3,}|~{3,})(.*)$/.exec(line);
    if(fence){
      if(marker&&marker[1][0]===fence[0]&&marker[1].length>=fence.length&&!marker[2].trim())fence=null;
      continue;
    }
    if(marker){fence=marker[1];continue;}
    if(!saysPartial(line))continue;
    return terminalSafeLine(quoted(excerpt(line,160)));
  }
  return null;
}

// Why a change came back with no test result, in the reader's words. One reason per result. A code without words of its own gets
// the general sentence, so a new code can never leave a result without a line.
const WHY_NOT_TESTED = {
  host_execution_not_used: 'Dalan was not set to test this job',
  // The finer reasons that admission records (src/check-readiness.mjs, untestedCause).
  sent_without_tests: 'The job was sent with an execution mode in which Dalan runs no tests',
  no_check: 'No check is set up for this repository; `dalan checks enable OWNER/REPO` sets one up',
  no_automatic_check: 'This repository has checks, but none that starts by itself; `dalan checks enable OWNER/REPO` adds one',
  default_check_not_automatic: 'This repository\'s check does not start by itself yet; `dalan checks enable OWNER/REPO` with the same options turns that on',
  host_checks_unavailable: 'Dalan\'s computer could not run checks when the job was sent; `dalan doctor` there says why',
  part_of_repository: 'The job was limited to a part of the repository, and a check reads all of it',
  files_held_back: 'Files that may hold secrets were held back from the job, and a check needs the whole repository',
  check_not_ready: 'The repository\'s check was not ready when the job was sent',
  no_change_to_check: 'There is nothing to test: the job delivered no change',
  no_changes: 'There is nothing to test: the job delivered no change',
  owner_plan_not_recorded: 'No check was planned for this job',
  bridge_verification_not_recorded: 'No check was planned for this job',
  owner_plan_empty: 'The check plan for this repository names no check',
  grant_ended_before_finish: 'The result came after the job\'s deadline',
  worker_started_check_only: 'Only the worker ran checks, and Dalan does not count those',
  no_check_for_changed_paths: 'No check covers the files that changed',
  no_tests_ran: 'The check ended without running a test',
  no_tests_selected: 'The check found no test for this change',
  checks_skipped: 'The check was skipped',
  check_not_allowlisted: 'The check is not allowed on Dalan\'s computer',
  inputs_withheld: 'Files that may hold secrets were held back, so the check could not run on the whole change',
  owner_verification_sensitive_paths_present: 'The repository holds files marked as sensitive, so Dalan did not run its check',
  scope_paths_read_isolation_unavailable: 'The job was limited to a part of the repository, and a check reads all of it',
  host_busy: 'Dalan\'s computer was busy with other checks',
  check_still_running: 'The check was still running when the worker finished',
  check_timed_out: 'The check ran out of time',
  verification_timed_out: 'The check ran out of time',
  dependency_preparation_timed_out: 'Preparing the dependencies ran out of time',
  dependency_preparation_failed: 'The dependencies could not be prepared',
  setup_cancelled: 'The check was stopped before it finished',
  verification_cancelled: 'The check was stopped before it finished',
  verification_interrupted: 'The check was interrupted',
  verification_interrupted_unconfirmed: 'The check was interrupted',
  host_stop_unverified: 'It is not certain that the check stopped, so its result does not count',
  patch_does_not_apply: 'The change does not apply to the commit the job started from',
  required_checks_omitted: 'Only some of the planned checks ran',
  evidence_below_minimum: 'The check ran, but it did not show the test cases that the plan asks for',
  check_receipt_absent: 'The record of the check does not match this result',
  verification_receipt_mismatch: 'The record of the check does not match this result',
  verification_permission_changed: 'The permission for the check changed while it ran',
  verification_permission_unavailable: 'The permission for the check could not be read when it ended',
};
// A check started, but what it said cannot be used. Everything else in the table means that no test ran.
const NO_RESULT = new Set(['host_stop_unverified','check_timed_out','evidence_below_minimum','verification_permission_changed','verification_permission_unavailable']);
export const whyNotTested = reason => `${Object.hasOwn(WHY_NOT_TESTED,reason) ? WHY_NOT_TESTED[reason] : 'Dalan could not run its check on this change'} (${reason}).`;

// The one checks line `get`, the MCP result and ACP show: what Dalan itself saw of the tests, then, apart from it, the quote.
export function buildTestSummary(job) {
  if(job?.status==='checking') return null;
  const partial=partialQuote(job?.report);
  return [testEvidence(job)?.line,partial&&`The worker's own summary calls this partial: ${partial}.`].filter(Boolean).join(' ')||null;
}

// The same two facts in short, for a one-line listing. tests: passed, failed, none (no check ran) or unconfirmed, by Dalan's
// own checks only; null when the job is not a finished code change. untested_reason: the one reason behind none or unconfirmed.
export function completionFacts(job) {
  const done=['completed','done'].includes(job?.report?.outcome);
  const seen=done&&job.assignment?.execution_scope==='implementation'?testEvidence(job)??{state:'none'}:null;
  return {tests:seen?.state??null,...(seen?.reason?{untested_reason:seen.reason}:{}),partial:partialQuote(job?.report)};
}

// Only bridge evidence on the exact report; never infer what ran from the
// worker's result text or promote a workspace observation to owner verification.
function testEvidence(job) {
  const report=job?.report, delegated=report?.delegated_result, v=delegated?.verification;
  const found=(state,line)=>({state,line});
  const untested=(reason,state='none')=>({state,reason,line:`Tests: ${state==='none'?'not run by Dalan':'no result from Dalan'}. ${whyNotTested(reason)}`});
  if(job?.assignment?.execution_scope!=='implementation'||!report||job.status==='checking') return null;
  // A result from before Dalan recorded its checks, or one whose record cannot be read.
  if(!v) return untested('bridge_verification_not_recorded');
  if(v.reason==='verification_pending'||
      list(delegated.obligations).some(r=>r.kind==='verification'&&r.state==='open'&&r.operation_id===report.receipt_id+':verification')) return null;
  const receipts=list(delegated.receipts?.e5_check_runs);
  const exact=list(v.checks).filter(c=>c?.selector&&c.check_run_id&&['passed','failed'].includes(c.state));
  if(exact.length&&['passed','failed','partial'].includes(v.state)) {
    // A selector names the nominal plan; it is not proof. Owner verification
    // is claimed only when every shown check has exactly one durable E5
    // receipt bound to this job, report, plan, candidate tree, run and exit.
    const proof=exact.map(c=>{
      const sameRun=receipts.filter(r=>r?.run_id===c.check_run_id);
      const r=sameRun.length===1?sameRun[0]:null;
      return r&&r.check_id===c.check_id&&c.selector.check_id===c.check_id&&
        r.plan_id===c.selector.plan?.id&&r.plan_version===c.selector.plan?.version&&
        (job.request_id==null||r.request_id===job.request_id)&&
        (report.receipt_id==null||r.report_id===report.receipt_id)&&
        (c.candidate?.tree_digest==null||r.candidate_tree_digest===c.candidate.tree_digest)&&
        r.state===c.state&&Number.isSafeInteger(r.exit_code)&&
        (c.state==='passed'?r.exit_code===0:r.exit_code!==0)&&
        (c.result?.exit_code==null||r.exit_code===c.result.exit_code)?r:null;
    });
    if(proof.some(r=>!r)) return untested('check_receipt_absent','unconfirmed');
    const lines=exact.map(c=>checkText(checkName(c.check_id),c.result?.exit_code??(c.state==='passed'?0:'nonzero'),counts(c.runner_reported_test_count)));
    const state=exact.some(c=>c.state==='failed')?'failed':v.state==='passed'?'passed':'none';
    const said=`${lines.slice(0,3).join('; ')}${lines.length>3?'; more checks in the full record':''}${output(proof)}.`;
    if(state!=='none') return found(state,`Tests: ${state}. Dalan checked the finished change: ${said}`);
    const partly=untested(code(v.reason)??'required_checks_omitted','unconfirmed');
    return {...partly,line:`${partly.line} What ran: ${said}`};
  }
  const ev=report.workspace_evidence, patch=ev?.patch_artifact;
  const digest=patch?.kind==='patch'&&patch.sha256===ev.diff_sha256&&sha(patch.sha256)?patch.sha256:null;
  const rows=list(ev?.checks).filter(c=>digest&&c?.evidence?.input_phase==='check'&&c.evidence.input_diff_sha256===digest);
  const latest=new Map(rows.map(c=>[c.check_id,c]));
  const checked=[...latest.values()].filter(c=>c.status==='completed'&&c.stop_verified===true&&checkRunOutcome(c)==='ran'&&Number.isSafeInteger(c.exit_code));
  if(checked.length) {
    const lines=checked.map(c=>checkText(checkName(c.check_id),c.exit_code,counts(parseTestSummary(c.output_preview).test_count)));
    const prepared=checked.some(c=>sha(c.evidence?.host_budget?.dependencies?.lock_sha256))?'; dependencies prepared from the base lockfile':'';
    const ownerReason=v.reason&&v.reason!=='owner_plan_not_recorded'&&code(v.reason)?`; separate owner verification: ${v.reason}`:'';
    const empty=c=>counts(parseTestSummary(c.output_preview).test_count)?.tests===0;
    const state=checked.some(c=>c.exit_code!==0)?'failed':checked.every(empty)?'none':'passed';
    const said=`A check in the worker's folder, not independent verification: ${lines.slice(0,3).join('; ')}${lines.length>3?'; more checks in the full record':''}${prepared}${ownerReason}${output(checked)}.`;
    if(state!=='none') return found(state,`Tests: ${state}. ${said}`);
    const nothing=untested('no_tests_ran');
    return {...nothing,line:`${nothing.line} ${said}`};
  }
  const skipped=list(ev?.checks_skipped).at(-1)?.reason?.match(/^[a-z][a-z0-9_]{0,63}(?=$|:|;)/)?.[0];
  const outcome=[...latest.values()].at(-1);
  const workspaceReason=outcome?.status==='skipped'?'checks_skipped'
    :outcome&&checkRunOutcome(outcome)==='timed_out'?'check_timed_out'
    :outcome&&checkRunOutcome(outcome)==='indeterminate'?'host_stop_unverified':code(skipped);
  const stored=(v.reason==='owner_plan_not_recorded'||!v.reason?workspaceReason:null)??code(v.reason)??'check_not_run';
  const reason=stored==='host_execution_not_used'&&UNTESTED_CAUSES.includes(v.cause)?v.cause:stored;
  return untested(reason,NO_RESULT.has(reason)?'unconfirmed':'none');
}
