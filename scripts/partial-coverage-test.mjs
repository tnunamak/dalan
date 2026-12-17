import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveResultFields, withCheckEvidence } from '../src/delegated-result-fields.mjs';
import { formatGetSummary } from '../src/get-summary.mjs';

const candidateDigest = '3'.repeat(64);
const checks = ['unit', 'integration'];
const record = (checkId, state = 'passed') => ({
  issuer: 'bridge_finish', checkId, runId: 'run-' + checkId, candidateDigest,
  planId: 'fixture-plan', planVersion: 1, state
});
const observe = (extra, bridgeChecks) => deriveResultFields({
  legacyOutcome: 'completed', hasCandidate: true, candidateDigest,
  plan: { id: 'fixture-plan', version: 1, checks, ...extra }, bridgeChecks
}).verification;
const summary = verification => formatGetSummary({
  status: 'finished', report: { delegated_result: { verification } }
}, { id: 'fixture-job', cli: 'dalan' });

test('an old or explicitly non-partial plan retains the same result and display', () => {
  const original = observe({}, [record('unit')]);
  assert.equal(original.state, 'not_run');
  assert.equal(original.reason, 'required_checks_not_run');
  assert.equal(Object.hasOwn(original, 'coverage'), false);
  assert.deepEqual(observe({ allow_partial: false }, [record('unit')]), original);
  assert.deepEqual(withCheckEvidence(original).checks, original.checks);
  assert.doesNotMatch(summary(original), /Checks (covered|omitted):/);
});
test('an opted-in subset lists the omitted requirement without passing', () => {
  const result = observe({ allow_partial: true }, [record('unit')]);
  assert.equal(result.state, 'partial');
  assert.equal(result.reason, 'required_checks_omitted');
  assert.deepEqual(result.coverage, { covered: ['unit'], omitted: ['integration'] });
  assert.match(summary(result), /Checks covered: unit\./);
  assert.match(summary(result), /Checks omitted: integration\./);
});
test('all covered checks pass only if no witnessed check fails', () => {
  const all = observe({ allow_partial: true }, checks.map(id => record(id)));
  assert.equal(all.state, 'passed');
  assert.deepEqual(all.coverage, { covered: checks, omitted: [] });
  const failed = observe({ allow_partial: true }, [record('unit', 'failed')]);
  assert.equal(failed.state, 'failed');
  assert.deepEqual(failed.coverage, { covered: ['unit'], omitted: ['integration'] });
  assert.equal(observe({ allow_partial: true }, []).state, 'not_run');
});

test('a below-minimum check is not covered and its reason is kept', () => {
  const below = observe({ allow_partial: true, min_evidence: { unit: 'observed_cases' } }, [record('unit')]);
  assert.deepEqual(below.coverage, { covered: [], omitted: ['integration'] });
  assert.equal(below.state, 'not_run');
  assert.equal(below.reason, 'evidence_below_minimum');
  const mixed = observe({ allow_partial: true, checks: ['unit', 'integration', 'lint'], min_evidence: { unit: 'observed_cases' } },
    [record('unit'), record('integration')]);
  assert.deepEqual(mixed.coverage, { covered: ['integration'], omitted: ['lint'] });
  assert.equal(mixed.state, 'partial');
  assert.equal(mixed.reason, 'evidence_below_minimum');
});
