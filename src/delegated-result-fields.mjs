import { excerpt, quoted, terminalSafeLine } from './terminal-safe.mjs';

// Additive delegated result facts (design delegated-builds-amendment, E5).
// This module does not read a report, launch a check, or authorize an effect.

// Only genuinely pre-delegated reports keep their historical interpretation.
// A present but unknown typed value is not a reason to consult legacy evidence.
export function isBridgeVerified(hasDelegatedResult, verificationState, legacyPassed) {
  return hasDelegatedResult ? verificationState === 'passed' : Boolean(legacyPassed);
}
const id = value => typeof value === 'string' && value.trim() === value && value.length > 0;

function hostEvidence(check) {
  if(typeof check?.evidence!=='string') return check?.evidence;
  try { return JSON.parse(check.evidence); } catch { return null; }
}

export const withheldCount=check=>(check?.inputs_withheld??hostEvidence(check)?.inputs_withheld)?.count??0;

// A workspace exit is useful even when the checkout was incomplete. It cannot prove a full pass.
// Callers still bind the run to the right diff, claim, stop proof and (where required) owner plan.
export function fullWorkspacePass(check) {
  const e=hostEvidence(check);
  return check?.status==='completed'&&(check.phase??e?.phase)==='check'&&check.exit_code===0&&
    !check.error&&!check.blocker&&!check.timed_out&&!check.cancelled&&!check.skipped_segments&&!check.skipped_checks&&
    !e?.blocker&&!e?.timed_out&&!e?.cancelled&&!e?.skipped_segments&&!e?.skipped_checks&&
    !check.inputs_withheld&&!e?.inputs_withheld;
}

// Coverage gaps cannot turn a witnessed exit on an incomplete checkout into a test verdict.
export const observedWithheldExit=check=>withheldCount(check)>0&&checkRunOutcome(check)==='ran'&&Number.isSafeInteger(check.exit_code);

// Keep names out of the shared receipt. Only a reader with the original assignment supplies them.
function withheldRun(check,excluded) {
  if(!observedWithheldExit(check)) return null;
  const count=withheldCount(check);
  const names=Array.isArray(excluded)&&excluded.length===count?excluded.slice(0,10).map(({path})=>terminalSafeLine(path)):[];
  if(names.length&&names.length<count) names.push(`and ${count-names.length} more in scope_excluded`);
  const files=count===1?'1 file was':count+' files were';
  return `ran, exit ${check.exit_code}; ${files} held back${names.length?': '+names.join(', '):''}`+
    (check.exit_code?`; the failure may come from ${count===1?'that file':'those files'}`:'');
}

// Skip labels come from command output. A routed message gets counts only.
export function withheldExit(check,excluded) {
  const run=withheldRun(check,excluded);
  if(!run) return null;
  const evidence=hostEvidence(check)??check;
  if(Array.isArray(excluded)&&evidence.check_summary)
    return run+'; '+terminalSafeLine(quoted(excerpt(evidence.check_summary,300)));
  const count=(n,what)=>Number.isSafeInteger(n)&&n>0?`; ${n} skipped ${what}${n===1?'':'s'}`:'';
  return run+count(evidence.skipped_segments,'segment')+count(evidence.skipped_checks,'check');
}

// v3 W5.3: what a host check row proves. Only a completed, unstopped run in the check phase is a test result ('ran').
// A stop by a budget, a start that never happened, a setup phase, a cancel, or a stop the host did not verify says
// nothing about the tests: not_run (no result produced), timed_out (wall budget), or indeterminate (cancelled, or the
// stop is not proven). Exit 125 on such a row is the bridge's stop code, not the command's. The phase stays on the row.
export function checkRunOutcome(check) {
  const status=check?.status;
  if(!['completed','skipped','failed','interrupted','busy'].includes(status)) return null;
  const evidence=hostEvidence(check);
  const blocker=String(check.blocker??check.error??evidence?.blocker??'');
  if(check.timed_out===true||check.timed_out===1||blocker==='budget exceeded: wall') return 'timed_out';
  if(status==='interrupted'||check.cancelled===true||blocker==='host budget stop unverified'||check.stop_verified===false) return 'indeterminate';
  if(status==='busy'||blocker||status==='failed'||check.phase!=='check') return 'not_run';
  return 'ran';
}
export function withCheckOutcome(check,excluded) {
  const outcome=checkRunOutcome(check), summary=withheldRun(check,excluded);
  return outcome?{...check,outcome,...(summary?{check_summary:[summary,check.check_summary].filter(Boolean).join('; ')}:{})}:check;
}
export const HOST_CHECK_EVIDENCE_SCOPE='workspace_observation_not_candidate_verification';

// v3 W5: what a check result proves. An attested exit is a host-observed exit code from the owner's command; a program can
// exit zero without running any test. Only an independently issued case record is observed_cases. Never round one up to the other.
// A plan that names no minimum for a check requires only an attested exit (v3 W5-27 is silent; the smallest default).
export const DEFAULT_MIN_EVIDENCE='attested_exit';
export function checkEvidenceClass(check) {
  if(check?.state!=='passed'&&check?.state!=='failed') return 'none';
  const cases=check.case_observation;
  return cases?.issuer==='bridge_finish'&&Number.isSafeInteger(cases.count)&&cases.count>0?'observed_cases':'attested_exit';
}
// The weakest evidence among the checks that ran. Nothing ran: none.
export function verificationEvidenceClass(checks) {
  const classes=(checks??[]).map(checkEvidenceClass).filter(c=>c!=='none');
  return !classes.length?'none':classes.includes('attested_exit')?'attested_exit':'observed_cases';
}
// Label stored results, including ones written before the label existed, from their own state.
export function withCheckEvidence(verification) {
  if(!verification||typeof verification!=='object') return verification;
  const label=check=>({...check,evidence:checkEvidenceClass(check)});
  return {...verification,
    ...(Array.isArray(verification.checks)?{checks:verification.checks.map(label)}:{}),
    ...(Array.isArray(verification.acceptance)?{acceptance:verification.acceptance.map(label)}:{}),
    evidence:verificationEvidenceClass([...(Array.isArray(verification.checks)?verification.checks:[]),...(Array.isArray(verification.acceptance)?verification.acceptance:[])])};
}

// Legacy results keep their historical prose. Typed reports keep the raw
// bridge observation, but only delegated_result.verification can say the
// candidate passed or failed.
export function describeHostCheckObservations(rows,delegated,{platform=process.platform,scope_excluded}={}) {
  const checks=rows.map(c=>{const outcome=checkRunOutcome(c);return outcome&&outcome!=='ran'?{...c,outcome}:c;});
  const observedOnly=delegated!=null;
  const stopped={not_run:'not run',timed_out:'timed out',indeterminate:'outcome indeterminate'};
  const word=c=>withheldExit(c,scope_excluded)??(c.status!=='completed'&&stopped[c.outcome]?`${stopped[c.outcome]}${c.blocker?` (${c.blocker})`:''}${c.phase?`, phase ${c.phase.replace('_',' ')}`:''}`:c.status!=='completed'?c.status:c.timed_out?'timed out':
    c.exit_code===null?'outcome unavailable':observedOnly?`observed exit ${c.exit_code}`:
      c.exit_code===0?(c.phase==='check'?'passed':'completed'):`failed (exit ${c.exit_code})`);
  const labels={delivered:observedOnly?'matching recorded diff digest':'delivered diff',
    earlier:'earlier diff',unavailable:'diff unavailable'};
  const said=checks.map(c=>`${c.check_id}${c.phase==='install'?' install phase':''} ${word(c)}${c.duration_ms!=null?` in ${(c.duration_ms/1000).toFixed(1)} s`:''} (${labels[c.diff_relation]}${c.claim_relation==='prior_claim'?'; prior claim':''})`);
  const introduction=observedOnly?'Workspace check observations, not candidate verification':"Checks recorded on the owner's machine";
  return {
    checks:observedOnly?checks.map(check=>({...check,evidence_scope:HOST_CHECK_EVIDENCE_SCOPE,
      evidence:check.phase==='check'&&check.status==='completed'&&check.timed_out!==true&&Number.isSafeInteger(check.exit_code)?'attested_exit':'none'})):checks,
    ...(observedOnly?{check_evidence_scope:HOST_CHECK_EVIDENCE_SCOPE}:{}),
    checks_summary:checks.length?`${introduction}: ${said.join('; ')}.`:platform==='darwin'?'Not tested by Dalan on this Mac: owner-host checks require Linux. Review and test the patch in a separate Git worktree.':"No check ran on the owner's machine for this job. To have tests run on future jobs, the owner can run `dalan checks enable OWNER/REPO`."
  };
}
const version = value => id(value) || (Number.isSafeInteger(value) && value >= 0);
const digest = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const reasonCode = value => typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value);
const checkStates = new Set(['failed', 'not_run', 'passed']);

// Ordered, closed reasons from bridge-owned observations. Never use worker
// prose, stdout, historical claims, or a check receipt as proof of E5 here.
// grant_ended_before_finish comes first: a result that arrived after its job's deadline had nothing applied or checked.
export const VERIFICATION_NOT_RUN_REASONS = Object.freeze([
  'grant_ended_before_finish','dependency_preparation_timed_out','scope_paths_read_isolation_unavailable','credential_isolation_unavailable','no_check_for_changed_paths',
  'check_not_allowlisted','host_busy','check_still_running','inputs_withheld','host_execution_not_used','worker_started_check_only','owner_plan_not_recorded'
]);
// The owner leg's reason when the candidate tree tracks hard-sensitive files or paths in the owner's sensitive-paths policy.
// Owner verification runs without masks, so no read grant lets it run (v3 Amendment 3 item 4).
export const OWNER_VERIFICATION_SENSITIVE_PATHS_PRESENT='owner_verification_sensitive_paths_present';
const earliest = observed => VERIFICATION_NOT_RUN_REASONS.find(reason=>observed.has(reason)) ?? 'owner_plan_not_recorded';
const named = value => typeof value==='string'&&/^[A-Za-z0-9_./-]{1,128}$/.test(value);
function classifiedBridgeEvent(event) {
  const error=typeof event.error==='string'?event.error:'';
  if(event.phase==='install'&&(event.timed_out===1||event.timed_out===true||error==='budget exceeded: wall'))
    return 'dependency_preparation_timed_out';
  if(/^scope_paths_read_isolation_unavailable(?::|$)/.test(error)) return 'scope_paths_read_isolation_unavailable';
  if(/^credential_isolation_unavailable(?::|$)/.test(error)) return 'credential_isolation_unavailable';
  if(/^(?:no_default_check|no_check_for_changed_paths|check_path_not_covered)(?::|$)/.test(error))
    return 'no_check_for_changed_paths';
  if(/^(?:host_check_not_allowlisted|check_not_allowlisted)(?::|$)/.test(error)) return 'check_not_allowlisted';
  if(error==='inputs_withheld') return 'inputs_withheld';
  if(event.status==='busy'||/^check_busy(?::|$)/.test(error)) return 'host_busy';
  // Intake does not wait for a check (v3 W5.3 item 2); one still running at the commit never attaches.
  if(event.status==='running') return 'check_still_running';
  return null;
}

/** Additive diagnostics for a newly stored unverified result, never a new plan. */
export function explainUnrunVerification(verification,{execution,checks=[],skipped=[],workerCheck=false,lateFinish=false}={}) {
  if(verification.state!=='not_run'||verification.reason!=='owner_plan_not_recorded') return verification;
  const all=new Set(),counted=new Map();
  const observe=(checkId,reason)=>{
    if(!reason) return;
    all.add(reason);
    if(!named(checkId)) return;
    const reasons=counted.get(checkId)??new Set();
    reasons.add(reason);counted.set(checkId,reasons);
  };
  const finishedCheck=checks.some(row=>row.finish_observation===1&&row.phase==='check');
  for(const row of checks) {
    const workerOnly=!finishedCheck&&!row.finish_observation&&row.phase==='check'&&['completed','failed'].includes(row.status);
    observe(row.check_id,classifiedBridgeEvent(row) ?? (workerOnly?'worker_started_check_only':null));
  }
  for(const value of skipped) {
    if(typeof value!=='string') continue;
    const match=/^check_id=([A-Za-z0-9_./-]{1,128});([\s\S]*)$/.exec(value);
    observe(match?.[1],classifiedBridgeEvent({error:match?.[2]??value}));
  }
  if(lateFinish) all.add('grant_ended_before_finish');
  if(execution==='none'||execution==='worker') all.add('host_execution_not_used');
  if(workerCheck&&!finishedCheck) all.add('worker_started_check_only');
  const reason=earliest(all);
  return reason==='owner_plan_not_recorded' ? verification : {...verification,reason,
    checks:[...counted].map(([check_id,reasons])=>({check_id,state:'not_run',reason:earliest(reasons),
      check_run_id:null,receipt_ids:[]}))};
}

function resultOutcome({ legacyOutcome, hasCandidate, noChange }) {
  if (legacyOutcome === 'refused_by_provider' || legacyOutcome === 'refused') return 'refused';
  if (hasCandidate === false && noChange === true) return 'no_change';
  if (legacyOutcome === 'completed') return hasCandidate === false ? 'no_candidate' : 'completed';
  return hasCandidate === true ? 'partial' : 'blocked';
}

function normalizePlan(plan) {
  if (plan == null) return { reason: 'owner_plan_not_recorded', plan: null, checks: [] };
  // Admission could not read or validate the owner's plan and froze only that reason: name it, never "no plan" (v3:48).
  if (Object.hasOwn(plan, 'plan_unavailable')) return { reason: plan.plan_unavailable === 'owner_verification_config_unavailable'
    ? 'owner_verification_config_unavailable' : 'owner_plan_invalid', plan: null, checks: [] };
  if (!id(plan.id) || !version(plan.version) || !Array.isArray(plan.checks) ||
      !Array.from(plan.checks).every(id) || new Set(plan.checks).size !== plan.checks.length) {
    return { reason: 'owner_plan_invalid', plan: null, checks: [] };
  }
  const minimums = Object.hasOwn(plan,'min_evidence') ? plan.min_evidence : {};
  if (!minimums || typeof minimums !== 'object' || Array.isArray(minimums) ||
      Object.entries(minimums).some(([key,value]) =>
        !plan.checks.includes(key) || !['attested_exit','observed_cases'].includes(value))) {
    return { reason: 'owner_plan_invalid', plan: null, checks: [] };
  }
  const reference = { id: plan.id, version: plan.version,
    ...(Object.keys(minimums).length ? {min_evidence:{...minimums}} : {}),
    ...(Object.hasOwn(plan,'allow_partial') && plan.allow_partial === true ? {allow_partial:true} : {}) };
  return {
    reason: plan.checks.length ? null : 'owner_plan_empty',
    plan: reference,
    checks: [...plan.checks]
  };
}

function recordsForPlan(rows, plan, checks, candidateDigest) {
  const planned = new Set(checks);
  const byRun = new Map();
  const conflicts = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    // Issuer is stamped by the Store adapter, never derived from report text,
    // a worker_runs row, or a worker's run_check on its mutable workspace.
    if (row?.issuer !== 'bridge_finish' || row.planId !== plan.id ||
        row.planVersion !== plan.version || row.candidateDigest !== candidateDigest ||
        !planned.has(row.checkId) || !id(row.runId) || !checkStates.has(row.state)) continue;
    const prior = byRun.get(row.runId);
    if (prior && (prior.checkId !== row.checkId || prior.state !== row.state)) {
      conflicts.add(row.runId);
    } else if (!prior) {
      byRun.set(row.runId, row);
    }
  }
  const byCheck = new Map();
  for (const row of byRun.values()) {
    if (conflicts.has(row.runId)) continue;
    const group = byCheck.get(row.checkId) ?? [];
    group.push(row);
    byCheck.set(row.checkId, group);
  }
  return byCheck;
}

function plannedCheck(checkId, observations, missingReason) {
  // Preserve a witnessed failure; a missing receipt never erases it. An
  // explicitly unavailable check is also not repaired by weaker evidence.
  const row = observations.find(check => check.state === 'failed') ??
    observations.find(check => check.state === 'not_run') ?? observations[0];
  if (!row) {
    return { check_id: checkId, state: 'not_run', reason: missingReason, check_run_id: null, receipt_ids: [], evidence: 'none' };
  }
  const receipts = Array.isArray(row.receiptIds) ? row.receiptIds.filter(id) : [];
  const reason = row.state === 'passed' ? null :
    reasonCode(row.reason) ? row.reason : row.state === 'failed' ? 'bridge_check_failed' : 'bridge_check_not_run';
  // Distinct attempts stay distinct (r091 W5): red then green is labelled flaky and both attempts are
  // shown; the witnessed failure above still decides the row, never a latest-wins rewrite.
  const attempts = observations.length > 1 ? observations.map(attempt => ({
    run_id: attempt.runId, state: attempt.state,
    reason: attempt.state === 'passed' ? null : reasonCode(attempt.reason) ? attempt.reason
      : attempt.state === 'failed' ? 'bridge_check_failed' : 'bridge_check_not_run'
  })) : null;
  return {
    check_id: checkId, state: row.state, reason, check_run_id: row.runId,
    receipt_ids: [...new Set([row.runId, ...receipts])], evidence: checkEvidenceClass({ state: row.state, case_observation: row.caseObservation }),
    ...(attempts ? { attempts, ...(attempts.some(attempt => attempt.state === 'failed') &&
      attempts.some(attempt => attempt.state === 'passed') ? { flaky: true } : {}) } : {})
  };
}

function verificationFor({ hasCandidate, candidateDigest, plan: suppliedPlan, bridgeChecks }) {
  const { reason: planReason, plan, checks } = normalizePlan(suppliedPlan);
  if (planReason) return { state: 'not_run', reason: planReason, plan, checks: [], acceptance: [] };
  const missingReason = hasCandidate !== true ? 'candidate_not_recorded' :
    digest(candidateDigest) ? null : 'candidate_identity_not_recorded';
  const rows = missingReason ? new Map() : recordsForPlan(bridgeChecks, plan, checks, candidateDigest);
  const observed = checks.map(checkId => {
    const check = plannedCheck(checkId, rows.get(checkId) ?? [], missingReason ?? 'bridge_check_missing');
    const minimum = plan.min_evidence?.[checkId] ?? DEFAULT_MIN_EVIDENCE;
    return check.evidence === 'attested_exit' && minimum === 'observed_cases'
      ? {...check, evidence_required: minimum, evidence_reason: 'evidence_below_minimum'} : check;
  });
  const insufficient = observed.some(check => check.evidence_reason === 'evidence_below_minimum');
  const coverage = plan.allow_partial === true && !missingReason ? {
    covered: observed.filter(check => check.state !== 'not_run' && !check.evidence_reason).map(check => check.check_id),
    omitted: observed.filter(check => check.state === 'not_run').map(check => check.check_id)
  } : null;
  const state = observed.some(check => check.state === 'failed') ? 'failed' :
    !insufficient && observed.every(check => check.state === 'passed') ? 'passed' :
    coverage?.covered.length && coverage.omitted.length ? 'partial' : 'not_run';
  const reason = state === 'passed' ? null : state === 'failed' ? 'required_check_failed' :
    state === 'partial' ? insufficient ? 'evidence_below_minimum' : 'required_checks_omitted' :
    insufficient ? 'evidence_below_minimum' : missingReason ?? 'required_checks_not_run';
  return { state, reason, plan, checks: observed, acceptance: [], ...(coverage ? {coverage} : {}) };
}

function unappliedResults(values) {
  const seen = new Set();
  const entries = [];
  for (const row of Array.isArray(values) ? values : []) {
    if (!id(row?.result_id) || !reasonCode(row.reason) || seen.has(row.result_id)) continue;
    seen.add(row.result_id);
    entries.push({ result_id: row.result_id, reason: row.reason });
  }
  return entries;
}

/**
 * Internal Store-only normalized input:
 * - legacyOutcome/legacyReason: the exact facts produced by the old path.
 * - hasCandidate/noChange/candidateDigest: facts evidenced by the bridge; omit unknowns.
 * - plan: {id, version, checks: [owner-required check IDs]}, one exact owner plan.
 * - bridgeChecks: [{issuer: 'bridge_finish', checkId, runId, candidateDigest,
 *   planId, planVersion, state, reason?, receiptIds?}]. The adapter stamps
 *   issuer only from attributable persisted finish-verifier check-phase receipts,
 *   never from a result, worker claim, build log text, or unsealed working check.
 * - notApplied: [{result_id, reason}], only existing attributable exclusions.
 * No frozen acceptance plan or landing is supplied in this additive step.
 */
export function deriveResultFields(input) {
  const legacy_projection = { outcome: input.legacyOutcome };
  if (Object.hasOwn(input, 'legacyReason')) legacy_projection.reason = input.legacyReason;
  return {
    result_outcome: resultOutcome(input),
    verification: verificationFor(input),
    landing: { state: 'not_requested' },
    not_applied: unappliedResults(input.notApplied),
    legacy_projection
  };
}

/** Existing consumers keep their old facts, not an inference from a new outcome. */
export function projectLegacyResult(fields) {
  const legacy = fields.legacy_projection;
  return Object.hasOwn(legacy, 'reason') ? { outcome: legacy.outcome, reason: legacy.reason } : { outcome: legacy.outcome };
}
