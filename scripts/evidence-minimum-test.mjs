import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveResultFields } from '../src/delegated-result-fields.mjs';
import { freezeRequirements } from '../src/delegated-frozen-requirements.mjs';
import { formatGetSummary } from '../src/get-summary.mjs';

const candidateDigest = 'd'.repeat(64);
const checks = ['fixture-check'];
const plan = { id: 'fixture-plan', version: 1, checks };
const receipt = {
  issuer: 'bridge_finish', checkId: checks[0], runId: 'fixture-run',
  candidateDigest, planId: plan.id, planVersion: 1, state: 'passed'
};
const verify = (min_evidence, row = receipt) => deriveResultFields({
  legacyOutcome: 'completed', hasCandidate: true, candidateDigest,
  plan: min_evidence ? { ...plan, min_evidence } : plan, bridgeChecks: [row]
}).verification;
const minimum = name => ({ [checks[0]]: name });

test('an attested exit still passes old plans and an explicit exit minimum', () => {
  for (const min of [undefined, minimum('attested_exit')]) {
    const verification = verify(min);
    assert.equal(verification.state, 'passed');
    assert.equal(verification.checks[0].evidence, 'attested_exit');
    assert.equal(Object.hasOwn(verification.checks[0], 'evidence_required'), false);
  }
});
test('an exit is not enough when independent cases are required', () => {
  const verification = verify(minimum('observed_cases'));
  assert.equal(verification.state, 'not_run');
  assert.equal(verification.reason, 'evidence_below_minimum');
  assert.equal(verification.checks[0].evidence_required, 'observed_cases');
  assert.equal(verification.checks[0].evidence, 'attested_exit');
  assert.match(formatGetSummary({ status: 'finished', report: { delegated_result: { verification } } },
    { id: 'fixture', cli: 'dalan' }), /independently observed test cases required/);
  const words = formatGetSummary({ status: 'finished', report: { delegated_result: { verification } } },
    { id: 'fixture', cli: 'dalan' });
  assert.match(words, /cannot observe them yet; the check itself did not fail, and the owner can lower the minimum/);
  assert.equal(verify(minimum('observed_cases'), { ...receipt, state: 'failed' }).state, 'failed');
});
test('independent bridge evidence satisfies the higher minimum', () => {
  const verified = verify(minimum('observed_cases'), { ...receipt,
    caseObservation: { issuer: 'bridge_finish', count: 2 } });
  assert.equal(verified.state, 'passed');
  assert.equal(verified.checks[0].evidence, 'observed_cases');
});
test('invalid owner policy is refused by name before attempting a check', () => {
  const repo = 'example/fixture';
  const assignment = { execution_scope: 'implementation',
    inputs: [{ github_repo: repo, base_sha: 'a'.repeat(40) }] };
  for (const invalid of [null, 'observed_cases', minimum('stdout_only'), { other: 'observed_cases' }]) {
    assert.throws(() => freezeRequirements(assignment, { [repo]: {
      verification_plan: { ...plan, min_evidence: invalid }, checks: {} }
    }), /min_evidence/);
  }
});
