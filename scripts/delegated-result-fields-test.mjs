import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveResultFields, describeHostCheckObservations, HOST_CHECK_EVIDENCE_SCOPE, projectLegacyResult } from '../src/delegated-result-fields.mjs';

const candidateDigest = 'a'.repeat(64);
const plan = Object.freeze({ id: 'owner-plan', version: 7, checks: Object.freeze(['unit', 'integration']) });
const input = Object.freeze({ legacyOutcome: 'completed', legacyReason: null, hasCandidate: true, candidateDigest, plan });
const final = (checkId, state = 'passed', extra = {}) => ({
  issuer: 'bridge_finish', checkId, state, candidateDigest,
  planId: plan.id, planVersion: plan.version, runId: `run-${checkId}`, ...extra
});
const derive = bridgeChecks => deriveResultFields({ ...input, bridgeChecks });

test('the exact complete bridge plan passes and reports a receipt for each check in plan order', () => {
  const result = derive([final('integration'), final('unit', 'passed', { receiptIds: ['output-unit', 'run-unit'] })]);
  assert.deepEqual(result.verification, {
    state: 'passed', reason: null, plan: { id: 'owner-plan', version: 7 },
    checks: [
      { check_id: 'unit', state: 'passed', reason: null, check_run_id: 'run-unit', receipt_ids: ['run-unit', 'output-unit'] },
      { check_id: 'integration', state: 'passed', reason: null, check_run_id: 'run-integration', receipt_ids: ['run-integration'] }
    ],
    acceptance: []
  });
  assert.deepEqual(result.landing, { state: 'not_requested' });
  assert.equal(result.result_outcome, 'completed');
});

test('one green check or an unplanned green shard cannot satisfy a missing required check', () => {
  const { verification } = derive([final('unit'), final('unplanned')]);
  assert.equal(verification.state, 'not_run');
  assert.equal(verification.reason, 'required_checks_not_run');
  assert.deepEqual(verification.checks[1], {
    check_id: 'integration', state: 'not_run', reason: 'bridge_check_missing', check_run_id: null, receipt_ids: []
  });
});

test('worker claims, worker-started checks, and mismatched bridge receipts never prove verification', () => {
  for (const row of [
    final('integration', 'passed', { issuer: 'worker_attested' }),
    final('integration', 'passed', { issuer: 'bridge_worker_check' }),
    final('integration', 'passed', { candidateDigest: 'b'.repeat(64) }),
    final('integration', 'passed', { planId: 'different-owner-plan' }),
    final('integration', 'passed', { planVersion: '7' }),
    final('integration', 'passed', { planVersion: 8 }),
    final('integration', 'passed', { runId: '' })
  ]) {
    assert.equal(derive([final('unit'), row]).verification.state, 'not_run');
  }
  assert.equal(deriveResultFields({ ...input, workerRuns: [final('unit'), final('integration')] }).verification.state, 'not_run');
});

test('a real planned failure remains failed beside an unrun check or a competing success', () => {
  const { verification } = derive([
    final('unit', 'failed'), final('unit', 'passed', { runId: 'another-unit-attempt' })
  ]);
  assert.equal(verification.state, 'failed');
  assert.equal(verification.reason, 'required_check_failed');
  assert.equal(verification.checks[0].reason, 'bridge_check_failed');
  assert.equal(verification.checks[1].state, 'not_run');
});

test('withdrawn permission does not pass on a competing check result, or on an aliased run id', () => {
  const rows = [final('unit'), final('integration'),
    final('integration', 'not_run', { runId: 'withdrawal-receipt', reason: 'permission_withdrawn' })];
  const { verification } = derive(rows);
  assert.equal(verification.state, 'not_run');
  assert.equal(verification.checks[1].reason, 'permission_withdrawn');
  assert.equal(derive([final('unit'), final('integration', 'passed', { runId: 'run-unit' })]).verification.state, 'not_run');
});

test('absent, malformed and empty plans and unrecorded candidate identities cannot pass', () => {
  const bridgeChecks = [final('unit'), final('integration')];
  for (const [overrides, reason] of [
    [{ plan: null }, 'owner_plan_not_recorded'],
    [{ plan: { id: plan.id, version: plan.version, checks: ['unit', 'unit'] } }, 'owner_plan_invalid'],
    [{ plan: { id: plan.id, version: plan.version, checks: [''] } }, 'owner_plan_invalid'],
    [{ plan: { id: plan.id, version: plan.version, checks: [] } }, 'owner_plan_empty'],
    [{ candidateDigest: undefined }, 'candidate_identity_not_recorded'],
    [{ hasCandidate: false }, 'candidate_not_recorded']
  ]) {
    const { verification } = deriveResultFields({ ...input, bridgeChecks, ...overrides });
    assert.equal(verification.state, 'not_run');
    assert.equal(verification.reason, reason);
  }
});

test('legacy outcome and reason project exactly regardless of the new outcome or verification', () => {
  // result-binding.mjs validates completed/blocked/failed; Store also records refused_by_provider.
  // The blocked reason vocabulary currently lives in finish-result.mjs.
  const outcomes = ['completed', 'blocked', 'failed', 'refused_by_provider'];
  const reasons = [null, 'pin_unavailable', 'patch_does_not_apply', 'scope_denied',
    'brief_unclear', 'tests_not_runnable', 'needs_decision', 'other'];
  for (const legacyOutcome of outcomes) {
    for (const legacyReason of reasons) {
      const facts = deriveResultFields({ ...input, legacyOutcome, legacyReason });
      assert.deepEqual(projectLegacyResult(facts), { outcome: legacyOutcome, reason: legacyReason });
    }
  }
  assert.deepEqual(projectLegacyResult(deriveResultFields({ legacyOutcome: 'completed' })), { outcome: 'completed' });
});

test('new outcome and unapplied result facts are additive and do not imply landing or acceptance', () => {
  for (const [overrides, expected] of [
    [{ legacyOutcome: 'blocked' }, 'partial'],
    [{ legacyOutcome: 'blocked', hasCandidate: false }, 'blocked'],
    [{ hasCandidate: false }, 'no_candidate'],
    [{ hasCandidate: false, noChange: true }, 'no_change'],
    [{ legacyOutcome: 'refused_by_provider' }, 'refused']
  ]) {
    assert.equal(deriveResultFields({ ...input, ...overrides }).result_outcome, expected);
  }
  const facts = deriveResultFields({
    ...input,
    notApplied: [{ result_id: 'one', reason: 'scope_denied' }, { result_id: 'one', reason: 'other' },
      { result_id: 'two', reason: 'not a structured code' }, { result_id: 'three', reason: 'not_observed' }]
  });
  assert.deepEqual(facts.not_applied, [{ result_id: 'one', reason: 'scope_denied' }, { result_id: 'three', reason: 'not_observed' }]);
  assert.deepEqual(facts.landing, { state: 'not_requested' });
  assert.deepEqual(facts.verification.acceptance, []);
});

test('only a legacy wait summary describes a checkout exit as a tested completion',()=>{
  const checks=[{check_id:'unit',status:'completed',phase:'check',exit_code:0,timed_out:false,duration_ms:500,
    claim_relation:'report_claim',diff_relation:'delivered'}];
  const old=describeHostCheckObservations(checks,null);
  assert.match(old.checks_summary,/unit passed in 0.5 s \(delivered diff\)/);
  assert.deepEqual(old.checks,checks);
  const modern=describeHostCheckObservations(checks,{verification:{state:'not_run'}});
  assert.doesNotMatch(modern.checks_summary,/\bpassed\b|\bdelivered diff\b/);
  assert.match(modern.checks_summary,/not candidate verification.*observed exit 0/);
  assert.equal(modern.checks[0].evidence_scope,HOST_CHECK_EVIDENCE_SCOPE);
  assert.equal(modern.checks[0].exit_code,0);
});
