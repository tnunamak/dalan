import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { deriveResultFields } from './delegated-result-fields.mjs';

const id = value => typeof value === 'string' && value.length > 0 && value === value.trim();
const digest = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const sha256 = value => digest(value) && value.length === 64;
const list = value => Array.isArray(value) && Array.from(value).every(id) && new Set(value).size === value.length;

const notRun = (check_id, reason) => ({
  check_id, state: 'not_run', reason, check_run_id: null, receipt_ids: []
});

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
 * The injected runner must isolate source-derived outputs and return only after
 * the process has stopped. A pre/post digest does not replace workspace isolation.
 */
export async function verifyMaterializedCandidate({frozen, candidate, stillPermitted, readTreeDigest, runCheck} = {}) {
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

  const receipts = [];
  const comments = new Map();
  let treeProblem = null;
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

  for (const check_id of required) {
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

    const run_id = randomUUID();
    let output;
    try {
      output = await runCheck({ check_id, run_id, materialized_path: seal.materialized_path });
    } catch { /* infrastructure failure is not a product check failure */ }
    const end = await readDigest();
    treeProblem = compare(end);
    const observedExit = output?.state === 'exited' && Number.isSafeInteger(output.exit_code) &&
      output.exit_code >= 0 && output.exit_code <= 255 ? output.exit_code : null;
    const attest = output?.execution_input_sha256===candidate.execution_input_sha256;
    const exit=attest?observedExit:null;
    const attestationReason=observedExit!==null&&!attest
      ? sha256(output?.execution_input_sha256)?'host_execution_input_mismatch':'host_immutable_snapshot_unavailable'
      : null;
    const reason = treeProblem ?? attestationReason ?? (exit === null ? 'bridge_check_not_run' : exit === 0 ? null : 'bridge_check_failed');
    const state = treeProblem || exit === null ? 'not_run' : exit === 0 ? 'passed' : 'failed';
    receipts.push({
      request_id: seal.request_id, report_id: seal.report_id,
      plan_id: planInput.id, plan_version: planInput.version,
      candidate_tree_digest: seal.tree_digest,
      check_id, run_id, exit_code: exit, start_tree_digest: start, end_tree_digest: end,
      ...(exit!==null&&typeof candidate.execution_input_sha256==='string'&&
        output.execution_input_sha256===candidate.execution_input_sha256?
        {execution_input_sha256:output.execution_input_sha256,immutable_input_snapshot:'verified'}:{}),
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
  const byId = new Map(verification.checks.map(check => [check.check_id, check]));
  const row = check_id => comments.has(check_id) ? notRun(check_id, comments.get(check_id)) : byId.get(check_id);
  return {
    verification: {
      ...verification,
      ...(treeProblem ? {state: 'not_run', reason: treeProblem} : {}),
      checks: ownerChecks.map(row),
      acceptance: mandatory.map(row)
    },
    receipts
  };
}
