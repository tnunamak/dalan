import { DatabaseSync } from "node:sqlite";
import { scheduleCommittedVerification } from "../src/delegated-verification-followup.mjs";
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHECK_EVIDENCE_CLASSES, checkEvidenceClass, deriveResultFields, describeHostCheckObservations, HOST_CHECK_EVIDENCE_SCOPE, projectLegacyResult, withCheckEvidence } from '../src/delegated-result-fields.mjs';
import { formatGetSummary } from '../src/get-summary.mjs';
import { parseTestSummary, verifyMaterializedCandidate } from '../src/delegated-candidate-verifier.mjs';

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
      { check_id: 'unit', state: 'passed', reason: null, check_run_id: 'run-unit', receipt_ids: ['run-unit', 'output-unit'], evidence: 'attested_exit' },
      { check_id: 'integration', state: 'passed', reason: null, check_run_id: 'run-integration', receipt_ids: ['run-integration'], evidence: 'attested_exit' }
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
    check_id: 'integration', state: 'not_run', reason: 'bridge_check_missing', check_run_id: null, receipt_ids: [], evidence: 'none'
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
  const mac = describeHostCheckObservations([], null, {platform:'darwin'}).checks_summary;
  assert.match(mac, /Not tested by Dalan on this Mac/);
  assert.doesNotMatch(mac, /checks enable/);
  assert.match(describeHostCheckObservations([], null, {platform:'linux'}).checks_summary, /checks enable/);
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

const materialized = Object.freeze({
  request_id: 'request', report_id: 'report', base_sha: 'a'.repeat(40),
  patch_sha256: 'b'.repeat(64), tree_digest: 'c'.repeat(64), execution_input_sha256:'d'.repeat(64), materialized_path: '/owner/sealed/fixture'
});
const frozen = Object.freeze({
  plan: Object.freeze({ id: 'frozen', version: 2, checks: Object.freeze(['unit', 'integration']) }),
  acceptance: Object.freeze(['acceptance'])
});

const verifyFixture = async ({ exits = {}, permissions = {}, digests = [], ...overrides } = {}) => {
  const started = [];
  const result = await verifyMaterializedCandidate({
    frozen, candidate: materialized,
    stillPermitted: async checkId => permissions[checkId] ?? true,
    readTreeDigest: async seal => {
      assert.equal(seal.materialized_path, materialized.materialized_path);
      return digests.length ? digests.shift() : materialized.tree_digest;
    },
    runCheck: async args => {
      started.push(args);
      assert.equal(args.materialized_path, materialized.materialized_path);
      const outcome=Object.hasOwn(exits,args.check_id)?exits[args.check_id]:{state:'exited',exit_code:0};
      return {execution_input_sha256:materialized.execution_input_sha256,...outcome};
    },
    ...overrides
  });
  return { ...result, started };
};

test('an exit cannot verify an unknown or different execution input',async()=>{
  for(const [input,reason] of [[null,'host_immutable_snapshot_unavailable'],['e'.repeat(64),'host_execution_input_mismatch']]) {
    const {verification,receipts}=await verifyFixture({exits:{unit:{state:'exited',exit_code:0,execution_input_sha256:input}}});
    assert.equal(verification.state,'not_run');
    assert.equal(receipts[0].state,'not_run');
    assert.equal(receipts[0].reason,reason);
    assert.equal(receipts[0].immutable_input_snapshot,undefined);
  }
  const unsealed=await verifyFixture({candidate:{...materialized,execution_input_sha256:null}});
  assert.equal(unsealed.verification.state,'not_run');
  assert.deepEqual(unsealed.started,[]);
});
test('materialized verification does not count a green shard as the whole owner plan', async () => {
  const {verification, receipts} = await verifyFixture({ exits: { integration: {state: 'timeout'} } });
  assert.equal(verification.state, 'not_run');
  assert.equal(verification.checks[0].state, 'passed');
  assert.equal(verification.checks[1].state, 'not_run');
  assert.equal(receipts[1].exit_code, null);
});

test('mandatory acceptance is reported separately and a measured nonzero exit fails verification', async () => {
  const {verification} = await verifyFixture({ exits: { acceptance: {state: 'exited', exit_code: 3} } });
  assert.deepEqual(verification.checks.map(check => check.state), ['passed', 'passed']);
  assert.equal(verification.acceptance[0].check_id, 'acceptance');
  assert.equal(verification.acceptance[0].state, 'failed');
  assert.equal(verification.state, 'failed');
});

test('a changed materialization invalidates a green exit and prevents later invocations', async () => {
  const changed = 'd'.repeat(64);
  const {verification, receipts, started} = await verifyFixture({ digests: [materialized.tree_digest, changed] });
  assert.equal(verification.state, 'not_run');
  assert.equal(verification.reason, 'candidate_changed');
  assert.equal(verification.checks[0].reason, 'candidate_changed');
  assert.equal(verification.checks[1].reason, 'candidate_changed');
  assert.deepEqual(started.map(run => run.check_id), ['unit']);
  assert.deepEqual(receipts.map(row => [row.exit_code, row.start_tree_digest, row.end_tree_digest]),
    [[0, materialized.tree_digest, changed]]);
});

test('a withdrawn owner check is never invoked and is not replaced by a weaker plan', async () => {
  const {verification, started} = await verifyFixture({ permissions: { integration: false } });
  assert.equal(verification.state, 'not_run');
  assert.deepEqual(verification.checks[1], {
    check_id: 'integration', state: 'not_run', reason: 'permission_withdrawn',
    check_run_id: null, receipt_ids: []
  });
  assert.deepEqual(started.map(run => run.check_id), ['unit', 'acceptance']);
});

test('all required check receipts bind the exact materialization and a check listed twice runs once', async () => {
  const {verification, receipts, started} = await verifyFixture({
    frozen: {...frozen, acceptance: ['integration', 'acceptance']}
  });
  assert.equal(verification.state, 'passed');
  assert.equal(receipts.length, 3);
  assert.deepEqual(receipts.map(row => row.check_id), ['unit', 'integration', 'acceptance']);
  assert.equal(new Set(receipts.map(row => row.run_id)).size, 3);
  assert.equal(verification.acceptance[0].check_run_id, verification.checks[1].check_run_id);
  for (const [index, row] of receipts.entries()) {
    assert.equal(row.request_id, materialized.request_id);
    assert.equal(row.report_id, materialized.report_id);
    assert.equal(row.run_id, started[index].run_id);
    assert.deepEqual([row.plan_id, row.plan_version, row.exit_code], ['frozen', 2, 0]);
    assert.equal(row.start_tree_digest, materialized.tree_digest);
    assert.equal(row.end_tree_digest, materialized.tree_digest);
  }
});

test('a damaged requirements record or missing tree identity never starts verification', async () => {
  const missing = await verifyFixture({ frozen: { plan: frozen.plan } });
  assert.equal(missing.verification.reason, 'owner_requirements_invalid');
  assert.deepEqual(missing.started, []);
  const unmeasured = await verifyFixture({ digests: [null] });
  assert.equal(unmeasured.verification.reason, 'candidate_digest_unavailable');
  assert.deepEqual(unmeasured.started, []);
});

test('a passed or failed check is an attested exit, never observed test cases, and an unrun check has no evidence', () => {
  assert.deepEqual([...CHECK_EVIDENCE_CLASSES], ['attested_exit', 'observed_cases', 'none']);
  const { verification } = derive([final('unit'), final('integration', 'failed')]);
  assert.deepEqual(verification.checks.map(check => check.evidence), ['attested_exit', 'attested_exit']);
  const unrun = derive([final('unit')]).verification.checks[1];
  assert.equal(unrun.evidence, 'none');
  // Only a case record issued by the bridge itself raises the class; a runner's own claim does not.
  assert.equal(checkEvidenceClass({ state: 'passed', case_observation: { issuer: 'bridge_finish', count: 12 } }), 'observed_cases');
  for (const claim of [{ issuer: 'worker_attested', count: 12 }, { issuer: 'bridge_finish', count: 0 }, { count: 12 }, 'tests ran'])
    assert.equal(checkEvidenceClass({ state: 'passed', case_observation: claim }), 'attested_exit');
  assert.equal(checkEvidenceClass({ state: 'not_run', case_observation: { issuer: 'bridge_finish', count: 12 } }), 'none');
});

test('a stored result written before the label existed is labelled from its own state, and the whole verification takes the weakest class', () => {
  const stored = { state: 'passed', reason: null, checks: [{ check_id: 'unit', state: 'passed' }, { check_id: 'lint', state: 'passed' }], acceptance: [{ check_id: 'unit', state: 'passed' }] };
  const labelled = withCheckEvidence(stored);
  assert.equal(labelled.evidence, 'attested_exit');
  assert.deepEqual(labelled.checks.map(check => check.evidence), ['attested_exit', 'attested_exit']);
  assert.equal(labelled.acceptance[0].evidence, 'attested_exit');
  assert.equal(withCheckEvidence({ state: 'not_run', checks: [{ check_id: 'unit', state: 'not_run' }], acceptance: [] }).evidence, 'none');
  assert.equal(withCheckEvidence({ state: 'passed', checks: [{ check_id: 'a', state: 'passed', case_observation: { issuer: 'bridge_finish', count: 3 } }], acceptance: [] }).evidence, 'observed_cases');
  assert.equal(withCheckEvidence({ state: 'passed', checks: [{ check_id: 'a', state: 'passed', case_observation: { issuer: 'bridge_finish', count: 3 } }, { check_id: 'b', state: 'passed' }], acceptance: [] }).evidence, 'attested_exit');
  // M-476: acceptance checks count toward the aggregate evidence class.
  assert.equal(withCheckEvidence({ state: 'passed', checks: [{ check_id: 'a', state: 'passed', case_observation: { issuer: 'bridge_finish', count: 3 } }], acceptance: [{ check_id: 'acc', state: 'passed' }] }).evidence, 'attested_exit');
  assert.equal(withCheckEvidence({ state: 'passed', checks: [], acceptance: [{ check_id: 'acc', state: 'passed' }] }).evidence, 'attested_exit');
  assert.equal(withCheckEvidence(undefined), undefined);
});

test('the host check observation of a typed result carries the evidence class beside its exit', () => {
  const rows = [{ check_id: 'unit', status: 'completed', phase: 'check', exit_code: 0, timed_out: false, duration_ms: 5, claim_relation: 'report_claim', diff_relation: 'delivered' },
    { check_id: 'slow', status: 'completed', phase: 'check', exit_code: null, timed_out: true, duration_ms: 5, claim_relation: 'report_claim', diff_relation: 'delivered' },
    // M-476: an install-phase exit is not an attested check exit.
    { check_id: 'deps', status: 'completed', phase: 'install', exit_code: 0, timed_out: false, duration_ms: 5, claim_relation: 'report_claim', diff_relation: 'delivered' }];
  assert.deepEqual(describeHostCheckObservations(rows, { verification: { state: 'not_run' } }).checks.map(check => check.evidence), ['attested_exit', 'none', 'none']);
});

test('dalan get says an exit is an attested exit and never says tests passed', () => {
  const verification = withCheckEvidence({ state: 'passed', reason: null, checks: [{ check_id: 'unit', state: 'passed' }, { check_id: 'lint', state: 'failed' }], acceptance: [] });
  const text = formatGetSummary({ status: 'finished', report: { outcome: 'completed', summary: 's', result: 'r', delegated_result: { verification } } }, { id: 'req_x', cli: 'dalan' });
  assert.match(text, /Verification: passed\. Evidence: attested exit only \(the owner host saw each check command exit; no test cases were observed\)\./);
  assert.match(text, /unit: exited 0; evidence attested_exit/);
  assert.match(text, /lint: exited with an error; evidence attested_exit/);
  assert.doesNotMatch(text, /tests? (passed|ran)|passed tests/i);
  const none = formatGetSummary({ status: 'finished', report: { outcome: 'completed', delegated_result: { verification: withCheckEvidence({ state: 'not_run', reason: 'owner_plan_not_recorded', checks: [{ check_id: 'unit', state: 'not_run', reason: 'bridge_check_missing' }], acceptance: [] }) } } }, { id: 'req_x', cli: 'dalan' });
  assert.match(none, /Evidence: none \(no check ran\)/);
  assert.match(none, /unit: not run \(bridge_check_missing\); evidence none/);
  const mixed = formatGetSummary({ status: 'finished', report: { outcome: 'completed', delegated_result: { verification: withCheckEvidence({ state: 'passed', checks: [{ check_id: 'unit', state: 'passed' }, { check_id: 'lint', state: 'not_run', reason: 'bridge_check_missing' }], acceptance: [] }) } } }, { id: 'req_x', cli: 'dalan' });
  assert.match(mixed, /Evidence: attested exit only, for the 1 of 2 checks that ran/);
  assert.doesNotMatch(mixed, /saw each check command exit/);
});

const NODE_SUMMARY = (tests, pass, fail, skipped = 0) =>
  Buffer.from(`\u001b[32m✔ a (1ms)\u001b[0m\nℹ tests ${tests}\nℹ suites 0\nℹ pass ${pass}\nℹ fail ${fail}\nℹ cancelled 0\nℹ skipped ${skipped}\nℹ todo 0\n`);
const toolchain = { node: 'v22.1.0', environment_lock_sha256: 'e'.repeat(64) };
const exitWith = output => ({ state: 'exited', exit_code: 0, toolchain, ...(output === undefined ? {} : { output }) });

test('the test summary is read from runner output and is null with a reason when absent', () => {
  assert.deepEqual(parseTestSummary(NODE_SUMMARY(2, 2, 0)), { test_count: { tests: 2, pass: 2, fail: 0, skipped: 0 }, test_count_reason: null });
  assert.deepEqual(parseTestSummary('# tests 4\n# pass 3\n# fail 1\n# skipped 0\n').test_count, { tests: 4, pass: 3, fail: 1, skipped: 0 });
  for (const output of [undefined, '', 'all good\n', 'ℹ tests 2\nℹ pass 2\n'])
    assert.deepEqual(parseTestSummary(output), { test_count: null, test_count_reason: 'no_test_summary' });
});

test('a verified check entry carries issuer, selector, test count, toolchain, candidate and times', async () => {
  const { verification, receipts } = await verifyFixture({ exits: { unit: exitWith(NODE_SUMMARY(2, 2, 0)), integration: exitWith('done\n') } });
  const [unit, integration] = verification.checks;
  assert.equal(verification.state, 'passed');
  assert.deepEqual(unit.issuer, { kind: 'owner_host_check', plan: { id: 'frozen', version: 2 } });
  assert.deepEqual(unit.selector, { check_id: 'unit', plan: { id: 'frozen', version: 2 } });
  assert.deepEqual(unit.runner_reported_test_count, { tests: 2, pass: 2, fail: 0, skipped: 0 });
  assert.deepEqual(unit.toolchain, toolchain);
  assert.deepEqual(unit.candidate, { tree_digest: materialized.tree_digest, patch_sha256: materialized.patch_sha256, base_sha: materialized.base_sha });
  assert.deepEqual(unit.result, { state: 'passed', reason: null, exit_code: 0 });
  assert.match(unit.started_at, /^\d{4}-\d\d-\d\dT/);
  assert.match(unit.finished_at, /^\d{4}-\d\d-\d\dT/);
  assert.equal(unit.output_sha256, receipts[0].output_sha256);
  assert.equal(unit.check_run_id, receipts[0].run_id);
  assert.equal(integration.runner_reported_test_count, null);
  assert.equal(integration.runner_reported_test_count_reason, 'no_test_summary');
  assert.equal(integration.state, 'passed');
});

// It did not check the change, and it is not a test failure (v3 W5.4, line 672).
test('a required check that ran zero tests is not run with no_tests_ran, never passed or failed', async () => {
  const { verification, receipts } = await verifyFixture({ exits: { unit: exitWith(NODE_SUMMARY(0, 0, 0)) } });
  assert.equal(verification.state, 'not_run');
  assert.equal(verification.checks[0].state, 'not_run');
  assert.equal(verification.checks[0].reason, 'no_tests_ran');
  assert.deepEqual(verification.checks[0].runner_reported_test_count, { tests: 0, pass: 0, fail: 0, skipped: 0 });
  assert.equal(receipts[0].state, 'not_run');
  assert.equal(receipts[0].exit_code, 0, 'the observed exit is kept');
  assert.equal(receipts[0].reason, 'no_tests_ran');
});

test('dalan get shows the test count, toolchain and candidate of each check', async () => {
  const { verification } = await verifyFixture({ exits: { unit: exitWith(NODE_SUMMARY(2, 2, 0)), integration: exitWith(NODE_SUMMARY(0, 0, 0)) } });
  const text = formatGetSummary({ status: 'finished', report: { outcome: 'completed', delegated_result: { verification: withCheckEvidence(verification) } } }, { id: 'req_x', cli: 'dalan' });
  assert.match(text, /plan frozen v2; 2 tests, 2 passed, 0 failed, 0 skipped as reported by the test runner \(not observed\); node v22\.1\.0; environment lock e{64}; candidate c{64}/);
  assert.match(text, /integration: exited 0 but ran no tests/);
  assert.doesNotMatch(text, /not run \(no_tests_ran\)/);
  const bare = await verifyFixture();
  assert.match(formatGetSummary({ status: 'finished', report: { outcome: 'completed', delegated_result: { verification: withCheckEvidence(bare.verification) } } }, { id: 'req_x', cli: 'dalan' }), /runner-reported test count unavailable \(no test summary printed\)/);
});

test('an owner plan admission could not read or validate is named in the result, never reported as absent', async () => {
  const { evaluateFrozenAdmission } = await import('../src/delegated-frozen-requirements.mjs');
  const job = { schema_version: 1, request_id: 'r', brief: 'b', execution_scope: 'implementation', expected_output: 'x',
    inputs: [{ github_repo: 'o/r', base_sha: 'b'.repeat(40) }] };
  const unreadable = evaluateFrozenAdmission(job, { execution: 'host', readConfig: () => { throw new Error('EACCES'); } });
  assert.deepEqual(unreadable, { repo: 'o/r', plan_unavailable: 'owner_verification_config_unavailable' });
  // A plan that names a check checks.json no longer has (a disabled check) is invalid, not missing.
  const invalid = evaluateFrozenAdmission(job, { execution: 'host', readConfig: () => ({ 'o/r': { verification_plan: { id: 'mine', version: 1, checks: ['gone'] } } }) });
  assert.deepEqual(invalid, { repo: 'o/r', plan_unavailable: 'owner_plan_invalid' });
  for (const marker of [unreadable, invalid]) {
    const { verification } = deriveResultFields({ ...input, plan: marker, bridgeChecks: [] });
    assert.deepEqual(verification, { state: 'not_run', reason: marker.plan_unavailable, plan: null, checks: [], acceptance: [] });
  }
  assert.equal(deriveResultFields({ ...input, plan: null, bridgeChecks: [] }).verification.reason, 'owner_plan_not_recorded');
});

// r091 W5: a check whose stop is not verified fences every later check: no next effect is launched on an
// assumed stop, and the uncertainty is the reason each unlaunched check carries.
test('an unverified stop fences later checks; a verified timeout does not', async () => {
  const stopped = await verifyFixture({ exits: { unit: { state: 'not_run', reason: 'host_stop_unverified' } } });
  assert.deepEqual(stopped.started.map(args => args.check_id), ['unit'], 'no later check launches');
  assert.equal(stopped.verification.state, 'not_run');
  assert.equal(stopped.receipts[0].reason, 'host_stop_unverified');
  assert.deepEqual(stopped.verification.checks.map(check => [check.check_id, check.state, check.reason]),
    [['unit', 'not_run', 'host_stop_unverified'], ['integration', 'not_run', 'host_stop_unverified']]);
  assert.equal(stopped.verification.acceptance[0].reason, 'host_stop_unverified');
  // A timeout whose stop was verified is one safe typed reason, and later checks may still run.
  const timedOut = await verifyFixture({ exits: { unit: { state: 'not_run', reason: 'verification_timed_out' } } });
  assert.deepEqual(timedOut.started.map(args => args.check_id), ['unit', 'integration', 'acceptance']);
  assert.equal(timedOut.verification.checks[0].reason, 'verification_timed_out');
  assert.equal(timedOut.receipts[0].reason, 'verification_timed_out');
  assert.equal(timedOut.verification.checks[1].state, 'passed');
});

// r091 W5: red then green on the same candidate is two distinct attempts, labelled flaky; the witnessed
// failure still decides the leg (v3 is stricter than a latest-wins display).
test('red then green keeps both attempts and the flaky label', () => {
  const { verification } = derive([
    final('unit', 'failed'), final('unit', 'passed', { runId: 'another-unit-attempt' }), final('integration')
  ]);
  assert.equal(verification.state, 'failed');
  assert.equal(verification.checks[0].flaky, true);
  assert.deepEqual(verification.checks[0].attempts, [
    { run_id: 'run-unit', state: 'failed', reason: 'bridge_check_failed' },
    { run_id: 'another-unit-attempt', state: 'passed', reason: null }
  ]);
  assert.equal(verification.checks[1].attempts, undefined, 'a single attempt stays a single row');
});

test('drift cannot erase uncertain stop for the exact invoked check', async () => {
  for (const [reason, digests, expected] of [
    ['candidate_changed', [materialized.tree_digest, '2'.repeat(40)], 'candidate_changed'],
    ['check_not_allowlisted', [], 'check_not_allowlisted'],
    ['verification_definition_changed', [], 'verification_definition_changed'],
  ]) {
    const { verification, receipts, started } = await verifyFixture({
      digests, exits: { unit: { state: 'not_run', reason, host_stop: 'unverified' } },
    });
    assert.equal(started.length, 1, reason);
    assert.equal(receipts[0].reason, expected);
    assert.equal(receipts[0].host_stop, 'unverified');
    assert.equal(receipts[0].run_id, started[0].run_id);
    assert.equal(verification.host_stop, 'unverified');
    assert.equal(verification.checks[1].reason, 'host_stop_unverified');
  }
  const settled = await verifyFixture({
    exits: { unit: { state: 'not_run', reason: 'verification_definition_changed', host_stop: 'verified' } },
  });
  assert.equal(settled.started.length, 3);
  assert.equal(settled.verification.host_stop, undefined);
});

test('exact original obligation holds uncertain stop after stored candidate replacement', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE reports(receipt_id,request_id,late);
      CREATE TABLE delegated_results(report_id,request_id,fields);
      CREATE TABLE delegated_result_obligations(report_id,request_id,operation_id,kind,state,receipt,updated_at);
      CREATE TABLE delegated_verification_attempts(report_id,request_id,operation_id UNIQUE,attempt_id UNIQUE,binding,reserved_at);
      CREATE TABLE delegated_verification_attempt_runs(attempt_id,check_id,run_id UNIQUE,reserved_at,PRIMARY KEY(attempt_id,check_id));`);
    const candidate={...materialized,state:'materialized'};
    const {request_id:requestId,report_id:reportId}=candidate;
    db.prepare('INSERT INTO reports VALUES (?,?,0)').run(reportId,requestId);
    const fields=tree_digest=>JSON.stringify({candidate:{...candidate,tree_digest}});
    db.prepare('INSERT INTO delegated_results VALUES (?,?,?)').run(reportId,requestId,fields(candidate.tree_digest));
    db.prepare("INSERT INTO delegated_result_obligations VALUES (?,?,?,'verification','open',NULL,NULL)")
      .run(reportId,requestId,reportId+':verification');
    const store={db,transaction:fn=>fn()};
    const changed='f'.repeat(40);
    const invokes=[];
    const run=()=>scheduleCommittedVerification(store,{
      requestId,reportId,readRequirements:()=>frozen,stillPermitted:()=>true,
      readTreeDigest:()=>invokes.length?changed:candidate.tree_digest,
      runCheck:async ({run_id})=>{
        invokes.push(run_id);
        db.prepare('UPDATE delegated_results SET fields=? WHERE report_id=?').run(fields(changed),reportId);
        return {state:'not_run',reason:'candidate_changed',host_stop:'unverified',output_tail:'not returned'};
      }
    });
    await run();
    const row=db.prepare('SELECT state,receipt FROM delegated_result_obligations').get();
    assert.equal(row.state,'indeterminate');
    assert.deepEqual(JSON.parse(row.receipt).receipts,[{
      request_id:requestId,report_id:reportId,check_id:'unit',run_id:invokes[0],
      candidate_tree_digest:candidate.tree_digest,state:'not_run',reason:'candidate_changed',host_stop:'unverified'
    }]);
    assert.equal(await run(),null);
    assert.equal(invokes.length,1);
    assert.equal(db.prepare('SELECT fields FROM delegated_results').get().fields,fields(changed));
  } finally { db.close(); }
});
