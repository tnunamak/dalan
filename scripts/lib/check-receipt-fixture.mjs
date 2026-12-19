// Gives a fixture result row the owner check receipts a real finished job carries (W3-12): the frozen plan, the sealed candidate, one
// passed receipt per check, all bound to this job, report, artifact, base and candidate tree. `row.report.delegated_result.verification`
// must already name its checks; the row's patch artifact and receipt_id must already be set. Returns a copy; the given row is untouched.
export function bindCheckReceipts(given, { planId = 'plan', version = 1, tree = '2'.repeat(40) } = {}) {
  const row = structuredClone(given);
  const report = row.report, result = report.delegated_result, id = row.request_id;
  if (result?.verification?.state !== 'passed') return row;
  const checks = (result.verification.checks ?? []).map(check => check.check_id);
  const plan = { id: planId, version, checks };
  const candidate = { state: 'materialized', epoch:1, request_id: id, report_id: report.receipt_id, base_sha: row.assignment.inputs[0].base_sha,
    patch_sha256: report.workspace_evidence.patch_artifact.sha256, git_tree: tree, tree_digest: '3'.repeat(64), execution_input_sha256:'4'.repeat(64), artifact_id: report.workspace_evidence.patch_artifact.artifact_id };
  result.requirements = { ...(result.requirements ?? {}), plan, acceptance: [] };
  result.verification = { ...result.verification, plan, checks: result.verification.checks.map(check => ({ ...check, check_run_id: 'run-' + check.check_id, issuer:{kind:'owner_host_check'} })) };
  result.candidate = candidate;
  result.receipts = { e5_check_runs: checks.map(check_id => ({ request_id: id, report_id: report.receipt_id, plan_id: planId, plan_version: version,
    candidate_tree_digest: candidate.tree_digest,candidate_epoch:candidate.epoch,start_tree_digest:candidate.tree_digest,end_tree_digest:candidate.tree_digest,
    execution_input_sha256:candidate.execution_input_sha256,immutable_input_snapshot:'verified', check_id, run_id: 'run-' + check_id, exit_code: 0, state: 'passed', reason: null })) };
  return row;
}
