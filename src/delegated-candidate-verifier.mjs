import { publicCompanionReceipt, publicOwnerCheckReceipt } from './check-companions.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { prioritizeMaterializedAreas } from './area-coverage.mjs';
import { deriveResultFields } from './delegated-result-fields.mjs';

const id = value => typeof value === 'string' && value.length > 0 && value === value.trim();
const digest = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const sha256 = value => digest(value) && value.length === 64;
const list = value => Array.isArray(value) && Array.from(value).every(id) && new Set(value).size === value.length;

// The facts a reader needs to tie a pass to what ran: issuer, selector, test count, toolchain, candidate, times.
function withRunFacts(check, receipt, seal) {
  if (!receipt || check.check_run_id !== receipt.run_id) return check;
  const plan = { id: receipt.plan_id, version: receipt.plan_version };
  return {
    ...check,
    issuer: { kind: 'owner_host_check', plan },
    selector: { check_id: receipt.check_id, plan },
    ...(receipt.owner_check?{owner_check:receipt.owner_check}:{}),
    result: { state: check.state, reason: check.reason, exit_code: receipt.exit_code },
    // Parsed from candidate-produced runner output: a claim by the runner, not an observed count (v3:672).
    runner_reported_test_count: receipt.test_count, runner_reported_test_count_reason: receipt.test_count_reason,
    toolchain: receipt.toolchain,
    candidate: { tree_digest: seal.tree_digest, patch_sha256: seal.patch_sha256, base_sha: seal.base_sha },
    output_sha256: receipt.output_sha256,
    ...(receipt.host_stop ? {host_stop:receipt.host_stop} : {}),
    started_at: receipt.started_at, finished_at: receipt.finished_at
  };
}

// Bridge-owned facts a runner may add to its receipt: where its output is kept and what dependencies it ran with.
const RECEIPT_FACTS = Object.freeze({
  phase: value => ['setup', 'check', 'not_started'].includes(value),
  dependencies: value => ['none', 'owner_setup', 'base_lockfile'].includes(value),
  output_artifact_id: value => typeof value === 'string' && /^art_[A-Za-z0-9_-]{8,128}$/.test(value),
  output_sha256: sha256,
  output_tail: value => typeof value === 'string' && value.length <= 8192
});
const receiptFacts = output => Object.fromEntries(Object.entries(RECEIPT_FACTS)
  .filter(([key, valid]) => output && Object.hasOwn(output, key) && valid(output[key])).map(([key]) => [key, output[key]]));

const notRun = (check_id, reason) => ({
  check_id, state: 'not_run', reason, check_run_id: null, receipt_ids: []
});

const ANSI = /\u001b\[[0-9;]*m/g;
const SUMMARY_LINE = /^\s*(?:ℹ|#)\s+(tests|pass|fail|skipped)\s+(\d+)\s*$/gm;
/**
 * Read the runner's own summary ("ℹ tests 2 / ℹ pass 2 / ℹ fail 0 / ℹ skipped 0"
 * from the node test runner, or the same "# tests" lines of TAP). Returns
 * {test_count,test_count_reason}: a count only when every figure was printed;
 * otherwise null with reason no_test_summary. A count is never guessed.
 */
export function parseTestSummary(output) {
  const text = Buffer.isBuffer(output) ? output.toString('utf8') : typeof output === 'string' ? output : '';
  const seen = {};
  for (const [, name, value] of text.replace(ANSI, '').matchAll(SUMMARY_LINE)) seen[name] = Number(value);
  const complete = ['tests', 'pass', 'fail', 'skipped'].every(name => Number.isSafeInteger(seen[name]));
  return complete ? { test_count: { tests: seen.tests, pass: seen.pass, fail: seen.fail, skipped: seen.skipped }, test_count_reason: null }
    : { test_count: null, test_count_reason: 'no_test_summary' };
}

/**
 * Internal bridge-only stage; not wired to finish. None of these inputs may
 * come from report prose or a worker workspace. The caller owns the frozen
 * requirements and the fresh, worker-inaccessible, materialized candidate.
 * Capture them at their authoritative sources and persist the returned run
 * receipts before making either the candidate or its verification public.
 *
 * frozen: {plan:{id,version,checks:string[]}, acceptance:string[]}
 * candidate: {request_id,report_id,base_sha,patch_sha256,tree_digest,materialized_path}
 * stillPermitted: current owner policy for one already-frozen check -> true or false
 * readTreeDigest: digest the materialized tree at its exact path -> digest
 * runCheck: exact bridge-owned {check_id,run_id,materialized_path} ->
 *   {state:'exited', exit_code:number}, or a non-exit state on infrastructure issues
 * endedReceipts: receipts of an earlier attempt that a restart cut off; the checks they name are not run again
 * The injected runner must isolate source-derived outputs and return only after
 * the process has stopped. A pre/post digest does not replace workspace isolation.
 */
export async function verifyMaterializedCandidate({frozen, candidate, stillPermitted, readTreeDigest, runCheck, reserveRunId = () => randomUUID(), endedReceipts = []} = {}) {
  const { plan, acceptance } = frozen ?? {};
  const planInput = plan == null ? null : {
    id: plan.id,
    version: plan.version,
    ...(Object.hasOwn(plan,'min_evidence') ? {min_evidence:plan.min_evidence} : {}),
    ...(Object.hasOwn(plan,'allow_partial') && plan.allow_partial === true ? {allow_partial:true} : {}),
    checks: Array.isArray(plan.checks) ? [...plan.checks] : plan.checks
  };
  const basic = { legacyOutcome: 'completed', hasCandidate: Boolean(candidate), candidateDigest: candidate?.tree_digest };
  const empty = reason => {
    const { verification } = deriveResultFields({ ...basic, plan: planInput });
    return { verification: { ...verification, state: 'not_run', reason }, receipts: [] };
  };
  const hasValidVersion = version => id(version) || (Number.isSafeInteger(version) && version >= 0);
  if (!planInput) return empty('owner_plan_not_recorded');
  if (!id(planInput.id) || !hasValidVersion(planInput.version) || !list(planInput.checks) || !list(acceptance)) {
    return empty('owner_requirements_invalid');
  }
  const ownerChecks = planInput.checks;
  const mandatory = [...acceptance];
  const required = [...new Set([...ownerChecks, ...mandatory])];
  if (required.length === 0) return empty('owner_plan_empty');
  if (!candidate) return empty('candidate_not_recorded');
  if (!sha256(candidate.execution_input_sha256)) return empty('host_immutable_snapshot_unavailable');

  const seal = Object.freeze({
    request_id: candidate.request_id,
    report_id: candidate.report_id,
    base_sha: candidate.base_sha,
    patch_sha256: candidate.patch_sha256,
    tree_digest: candidate.tree_digest,
    materialized_path: candidate.materialized_path
  });
  if (!id(seal.request_id) || !id(seal.report_id) || !digest(seal.base_sha) ||
      !sha256(seal.patch_sha256) || !digest(seal.tree_digest) ||
      !id(seal.materialized_path) || !isAbsolute(seal.materialized_path)) {
    return empty('candidate_identity_not_recorded');
  }
  if ([stillPermitted, readTreeDigest, runCheck].some(operation => typeof operation !== 'function')) {
    return empty('verifier_unavailable');
  }

  const routing=prioritizeMaterializedAreas(frozen,candidate,required);
  // A check that ended before the restart keeps its result, a failure above all: a second run could hide it.
  const receipts = endedReceipts.filter(receipt => required.includes(receipt.check_id) && receipt.request_id === seal.request_id &&
    receipt.report_id === seal.report_id && receipt.candidate_tree_digest === seal.tree_digest &&
    receipt.plan_id === planInput.id && receipt.plan_version === planInput.version);
  const ended = new Set(receipts.map(receipt => receipt.check_id));
  const comments = new Map();
  let treeProblem = null;
  // Uncertainty fence (r091 W5): a check whose stop is not verified, or a runner lost mid-check, may
  // still be running. No later check launches on an assumed stop; each carries the uncertainty reason.
  let stopUncertainty = null;
  const readDigest = async () => {
    try {
      const observed = await readTreeDigest(seal);
      return digest(observed) ? observed : null;
    } catch {
      return null;
    }
  };
  const compare = observed => observed === null ? 'candidate_digest_unavailable'
    : observed !== seal.tree_digest ? 'candidate_changed' : null;

  for (const check_id of routing?.order??required) {
    if (ended.has(check_id)) continue;
    if (stopUncertainty) {
      comments.set(check_id, stopUncertainty);
      continue;
    }
    if (treeProblem) {
      comments.set(check_id, treeProblem);
      continue;
    }
    const start = await readDigest();
    treeProblem = compare(start);
    if (treeProblem) {
      comments.set(check_id, treeProblem);
      continue;
    }

    // Re-read policy immediately before each invocation; the frozen plan
    // still includes checks the current configuration no longer permits.
    let allowed;
    try { allowed = await stillPermitted(check_id); } catch { /* fail closed */ }
    if (allowed !== true) {
      comments.set(check_id, allowed === false ? 'permission_withdrawn' : 'permission_unavailable');
      continue;
    }

    const run_id = reserveRunId(check_id);
    if (!run_id) {
      comments.set(check_id, 'verification_interrupted_unconfirmed');
      continue;
    }
    const started_at = new Date().toISOString();
    let output, runnerLost = false;
    try {
      output = await runCheck({ check_id, run_id, materialized_path: seal.materialized_path });
    } catch { runnerLost = true; /* infrastructure failure is not a product check failure */ }
    const finished_at = new Date().toISOString();
    const end = await readDigest();
    treeProblem = compare(end);
    const observedExit = output?.host_stop !== 'unverified' && output?.state === 'exited' && Number.isSafeInteger(output.exit_code) &&
      output.exit_code >= 0 && output.exit_code <= 255 ? output.exit_code : null;
    const attest = output?.execution_input_sha256===candidate.execution_input_sha256;
    const exit=attest?observedExit:null;
    const attestationReason=observedExit!==null&&!attest
      ? sha256(output?.execution_input_sha256)?'host_execution_input_mismatch':'host_immutable_snapshot_unavailable'
      : null;
    const summary = parseTestSummary(output?.output);
    const definition=Object.hasOwn(frozen.checkDigests??{},check_id)?frozen.checkDigests[check_id]:undefined;
    const ownerCheck=sha256(definition)?publicOwnerCheckReceipt(output?.owner_check,{plan:definition,base:seal.base_sha}):null;
    // Legacy host output may carry only the companion receipt (no frozen digest
    // entry, or no owner_check wrapper). Keep it when it validates against this
    // base (and the frozen plan, when one is frozen) instead of dropping it.
    const companion=ownerCheck?.companion??publicCompanionReceipt(output?.companion??output?.owner_check?.companion,
      {plan:sha256(definition)?definition:ownerCheck?.plan_digest,base:seal.base_sha});
    // A zero exit that ran no tests is not a pass (only when the summary was read and says zero). It did not check the
    // change, and it is not a test failure either, so it is not run (v3 W5.4: separate test failures from other failures).
    const noTests = exit === 0 && !treeProblem && summary.test_count?.tests === 0;
    // A typed not-run reason from the runner (timeout, cancel, unverified stop, changed definition,
    // unavailable host) is the check's reason, not a generic bridge_check_not_run.
    const runnerReason = exit === null && output?.state === 'not_run' &&
      typeof output.reason === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(output.reason) ? output.reason : null;
    const unverifiedStop = runnerLost || runnerReason === 'host_stop_unverified' || output?.host_stop === 'unverified';
    if (unverifiedStop) stopUncertainty = 'host_stop_unverified';
    const reason = treeProblem ?? attestationReason ?? (exit === null ? runnerReason ?? (runnerLost ? 'host_stop_unverified' : 'bridge_check_not_run') : noTests ? 'no_tests_ran' : exit === 0 ? null : 'bridge_check_failed');
    const state = treeProblem || exit === null || noTests ? 'not_run' : exit === 0 ? 'passed' : 'failed';
    receipts.push({
      request_id: seal.request_id, report_id: seal.report_id,
      plan_id: planInput.id, plan_version: planInput.version,
      candidate_tree_digest: seal.tree_digest,
      ...(Number.isSafeInteger(candidate.epoch)&&candidate.epoch>0?{candidate_epoch:candidate.epoch}:{}),
      check_id, run_id, exit_code: exit, start_tree_digest: start, end_tree_digest: end,
      ...(exit!==null&&typeof candidate.execution_input_sha256==='string'&&
        output.execution_input_sha256===candidate.execution_input_sha256?
        {execution_input_sha256:output.execution_input_sha256,immutable_input_snapshot:'verified'}:{}),
      ...summary,
      toolchain: { node: output?.toolchain?.node ?? null, environment_lock_sha256: output?.toolchain?.environment_lock_sha256 ?? null },
      output_sha256: output?.output == null ? null : createHash('sha256').update(output.output).digest('hex'),
      started_at, finished_at,
      // A saved output artifact's digest replaces the raw one: it names bytes the owner can read.
      ...receiptFacts(output),
      ...(ownerCheck?{owner_check:ownerCheck}:{}),...(companion?{companion}:{}),
      ...(unverifiedStop ? {host_stop:'unverified'} : output?.host_stop==='verified' ? {host_stop:'verified'} : {}),
      state, reason
    });
  }

  // These are newly observed bridge-owned facts, not adopted worker runs.
  // The caller must persist them with the candidate before publishing.
  const effectivePlan = { ...planInput, checks: required };
  const { verification } = deriveResultFields({
    ...basic, candidateDigest: seal.tree_digest, plan: effectivePlan,
    bridgeChecks: receipts.map(receipt => ({
      issuer: 'bridge_finish', checkId: receipt.check_id, runId: receipt.run_id,
      candidateDigest: receipt.candidate_tree_digest, planId: receipt.plan_id,
      planVersion: receipt.plan_version, state: receipt.state, reason: receipt.reason
    }))
  });
  const runs = new Map(receipts.map(receipt => [receipt.check_id, receipt]));
  const byId = new Map(verification.checks.map(check => [check.check_id, withRunFacts(check, runs.get(check.check_id), seal)]));
  const row = check_id => comments.has(check_id) ? notRun(check_id, comments.get(check_id)) : byId.get(check_id);
  return {
    verification: {
      ...verification,
      ...(treeProblem ? {state: 'not_run', reason: treeProblem} : {}),
      ...(stopUncertainty ? {state:'not_run',reason:treeProblem??stopUncertainty,host_stop:'unverified'} : {}),
      ...(routing?{area_routing:{mode:routing.mode,reason:routing.reason,prioritized_checks:routing.prioritized_checks,
        full_plan_required:true}}:{}),
      checks: ownerChecks.map(row),
      acceptance: mandatory.map(row)
    },
    receipts
  };
}
