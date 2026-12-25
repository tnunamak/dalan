#!/usr/bin/env node
// Owner-plan verification of a finished job's change runs the check the way the owner configured it: the owner's setup command
// prepares the environment from the base commit (#947), the check's output is kept for the owner, and the result names the
// dependencies it ran with (v3 Amendment 3 item 3). The sandbox cases run the real path, from the committed candidate through
// the host sandbox, on a host that can run host checks; elsewhere they are skipped, as the other verification tests are.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';

// Everything this file writes lives in one private directory: the bridge home, the owner's check files and the prepared store.
// The candidate root refuses a group- or world-writable ancestor, so this is under ~/.tmp rather than a shared TMPDIR.
fs.mkdirSync(path.join(os.homedir(), '.tmp'), { recursive: true, mode: 0o700 });
const scratch = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w5venv-'));
fs.chmodSync(scratch, 0o700);
process.on('exit', () => { spawnSync('chmod', ['-R', 'u+w', scratch]); fs.rmSync(scratch, { recursive: true, force: true }); });
const home = path.join(scratch, 'home'), workspaceRoot = path.join(scratch, 'ws');
for (const dir of [home, workspaceRoot, path.join(workspaceRoot, 'artifacts'), path.join(workspaceRoot, 'materialized-candidates')])
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
process.env.HOME = home;
process.env.DALAN_WORKSPACE_ROOT = workspaceRoot;
process.env.DALAN_CHECKS_FILE = path.join(home, 'checks.json');
process.env.DALAN_HOST_CHECKS = '1';

const { Store } = await import('../src/store.mjs');
const { Workspace } = await import('../src/workspace.mjs');
const { gitEnv } = await import('../src/git-env.mjs');
const { ownerChecks } = await import('../src/projects.mjs');
const { hostCheckAllowlistFile } = await import('../src/host-check-allowlist.mjs');
const { hostReadiness } = await import('../src/execution.mjs');
const { setupNetworkMissing } = await import('../src/prepared-env.mjs');
const { freezeRequirements, isCheckStillPermitted, readFrozenRequirements, recordFrozenRequirements } = await import('../src/delegated-frozen-requirements.mjs');
const { FINISH_MATERIALIZATION, materializeDelegatedCandidate } = await import('../src/delegated-materialized-candidate.mjs');
const { readPrivateMaterializedCandidate } = await import('../src/delegated-results-store.mjs');
const { formatGetSummary } = await import('../src/get-summary.mjs');
const { notRunFix } = await import('../src/forge-verification.mjs');

const ready = hostReadiness();
const sandbox = process.platform !== 'linux' ? 'Linux host checks required'
  : !ready.ready ? `host checks unavailable here (${ready.reason})`
  : spawnSync('/usr/bin/bwrap', ['--version']).status !== 0 ? 'bubblewrap does not run here' : false;
const setupSandbox = sandbox || (setupNetworkMissing().length ? `setup network tools missing: ${setupNetworkMissing().join(', ')}` : false);

const budget = { cpu_ms: 120000, wall_ms: 180000, memory_bytes: 1024 * 1024 * 1024, processes: 128, disk_write_bytes: 256 * 1024 * 1024, output_bytes: 65536 };
const subject = 'fixture-subject', worker = 'dot';
const privateFile = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, JSON.stringify(value)); fs.chmodSync(file, 0o600); };

// One finished job whose sealed patch is committed as a real candidate on its base commit, with an owner plan of one check.
async function verifyWith(t, check) {
  const repo = `fixture/verify-${randomUUID().slice(0, 8)}`;
  privateFile(process.env.DALAN_CHECKS_FILE, { [repo]: { verification_plan: { id: 'owner-plan', version: 1, checks: ['unit'] },
    checks: { unit: { host_budget: budget, ...check } } } });
  privateFile(hostCheckAllowlistFile(), { version: 1, checks: [{ repo, check_id: 'unit' }] });
  const dir = fs.mkdtempSync(path.join(scratch, 'job-'));
  const mirror = path.join(dir, 'mirror'), workerWorkspace = path.join(dir, 'working');
  for (const d of [mirror, workerWorkspace]) fs.mkdirSync(d, { mode: 0o700 });
  const git = (...args) => execFileSync('git', args, { cwd: mirror, env: gitEnv(), encoding: 'utf8' }).trimEnd();
  git('init', '--quiet', '--template=', '--object-format=sha1');
  fs.writeFileSync(path.join(mirror, 'deps.lock'), 'dep==1\n');
  fs.writeFileSync(path.join(mirror, 'example.txt'), 'before\n');
  git('add', '--', 'deps.lock', 'example.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '--quiet', '-m', 'base');
  const base_sha = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(mirror, 'example.txt'), 'after\n');
  git('add', '--', 'example.txt');
  const patch = Buffer.from(git('diff', '--cached', '--binary') + '\n'), patch_sha256 = createHash('sha256').update(patch).digest('hex');

  const store = new Store(path.join(dir, 'bridge.sqlite'), { readOwnerVerificationConfig: ownerChecks });
  t.after(() => store.db.close());
  const id = `verify-${randomUUID().slice(0, 8)}`, report_id = `report_${randomUUID()}`;
  const payload = { schema_version: 1, request_id: id, brief: 'Verify a committed candidate', execution_scope: 'implementation',
    expected_output: 'fixture', inputs: [{ github_repo: repo, base_sha }] };
  store.submit(payload, { mode: 'none' }, null, subject, false, null, 'normal', null, payload, null, worker, 'host');
  if (!readFrozenRequirements(store.db, id))
    store.transaction(() => recordFrozenRequirements(store.db, id, freezeRequirements(store.get(id).assignment, ownerChecks())));
  const claim = store.claim(id, 'fixture', subject, 10, null, worker, 'fixture-' + id, 60000);
  const materialized = materializeDelegatedCandidate({ root: path.join(workspaceRoot, 'materialized-candidates'), mirror, workerWorkspace,
    request_id: id, report_id, base_sha, patch, patch_sha256 });
  assert.equal(materialized.reason, null);
  const prepared = { request_id: id, claim_id: claim.claim_id, epoch: claim.epoch, report_id, base_sha, patch_sha256, ...materialized };
  const sealed = { artifact_id: 'art_candidate_' + id.replaceAll('-', '_'), kind: 'patch', size: patch.length, sha256: patch_sha256 };
  store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,origin_claim_id,origin_epoch)
    VALUES(?,?,?,'patch',?,?,?,1,?,?,?)`).run(sealed.artifact_id, id, claim.claim_id, path.join(dir, 'patch'), sealed.size, sealed.sha256, store.stamp(), claim.claim_id, claim.epoch);
  // As in the delegated receipts fixture: this claim was already turned back once, so its blocked finish is accepted.
  store.db.prepare('INSERT INTO owner_notes(id,request_id,at,text) VALUES(?,?,?,?)').run(`note_bridge_patch_${claim.claim_id}`, id, store.stamp(), 'fixture turn-back');
  store.finish(id, claim.claim_id, 'blocked', 'reason: tests_not_runnable, fixture', 'candidate fixture', subject, null, worker, null,
    () => ({ base_sha, diff_sha256: patch_sha256, diff_bytes: patch.length, diff_omissions_total: 0, patch_artifact: sealed, [FINISH_MATERIALIZATION]: prepared }));
  const candidate = readPrivateMaterializedCandidate(store.db, id);
  assert.equal(candidate?.state, 'materialized');
  assert.ok(isCheckStillPermitted(readFrozenRequirements(store.db, id), ownerChecks(), 'unit'), 'the owner plan authorizes this exact check');

  const workspace = Object.create(Workspace.prototype);
  workspace.store = store;
  await workspace.verifyCommittedMaterialization(id, report_id, candidate);
  const job = store.get(id), result = job.report.delegated_result;
  return { job, id, verification: result.verification, run: result.receipts.e5_check_runs?.[0], store };
}
const artifactBytes = (store, artifactId) => fs.readFileSync(store.db.prepare('SELECT path FROM artifacts WHERE id=?').get(artifactId).path, 'utf8');

test('VerificationUsesOwnerSetup: the setup command prepares what the check needs, from the base commit', { skip: setupSandbox, timeout: 300000 }, async t => {
  const { verification, run, job, id } = await verifyWith(t, {
    setup: { argv: ['/usr/bin/sh', '-c', 'cp /workspace/deps.lock /cache/installed'], inputs: ['deps.lock'] },
    argv: ['/usr/bin/sh', '-c', 'cat /cache/installed && test "$(cat /workspace/example.txt)" = after'] });
  assert.equal(verification.state, 'passed', JSON.stringify({ verification, run }));
  assert.equal(run.state, 'passed');
  assert.equal(run.dependencies, 'owner_setup');
  assert.equal(run.phase, 'check');
  assert.equal(verification.checks[0].dependencies, 'owner_setup');
  assert.match(run.output_tail, /^dep==1$/m, 'the check read what setup installed');
  const text = formatGetSummary(job, { id, cli: 'dalan' });
  assert.match(text, /dependencies: installed by the owner's setup command at the base commit; not pinned, not offline\./);
  for (const line of text.split('\n').filter(line => /offline|pinned/.test(line)))
    assert.match(line, /not pinned, not offline/, 'no line claims the dependencies were pinned or offline');
});

test('SetupFailureIsNotATestFailure: a setup that exits non-zero leaves the check not run, with a typed reason', { skip: setupSandbox, timeout: 300000 }, async t => {
  const { verification, run, job, id, store } = await verifyWith(t, {
    setup: { argv: ['/usr/bin/sh', '-c', 'echo SETUP_BROKE_MARKER >&2; exit 3'], inputs: ['deps.lock'] },
    argv: ['/usr/bin/sh', '-c', 'echo CHECK_SHOULD_NOT_RUN; exit 1'] });
  assert.equal(verification.state, 'not_run', JSON.stringify({ verification, run }));
  assert.equal(verification.reason, 'dependency_preparation_failed');
  assert.equal(verification.checks[0].state, 'not_run');
  assert.equal(verification.checks[0].reason, 'dependency_preparation_failed');
  assert.notEqual(run.state, 'failed');
  assert.equal(run.reason, 'dependency_preparation_failed');
  assert.equal(run.exit_code, null);
  assert.equal(run.phase, 'setup');
  assert.equal(run.dependencies, 'owner_setup');
  const output = artifactBytes(store, run.output_artifact_id);
  assert.match(output, /SETUP_BROKE_MARKER/);
  assert.doesNotMatch(output, /CHECK_SHOULD_NOT_RUN/, 'the check never ran');
  assert.match(formatGetSummary(job, { id, cli: 'dalan' }), /SETUP_BROKE_MARKER/);
  assert.match(notRunFix('dependency_preparation_failed', { id, repo: 'o/r' })[0], /not a test failure/);
});

test('FailedVerificationKeepsOutput: a failing check keeps its output for the owner, and dalan get shows it', { skip: sandbox, timeout: 300000 }, async t => {
  const { verification, run, job, id, store } = await verifyWith(t, {
    argv: ['/usr/bin/sh', '-c', 'echo FAILED_CHECK_MARKER_7; exit 1'] });
  assert.equal(verification.state, 'failed', JSON.stringify({ verification, run }));
  assert.equal(run.exit_code, 1);
  assert.equal(run.phase, 'check');
  assert.match(run.output_sha256, /^[a-f0-9]{64}$/);
  assert.match(run.output_artifact_id, /^art_/);
  const output = artifactBytes(store, run.output_artifact_id);
  assert.match(output, /FAILED_CHECK_MARKER_7/);
  assert.equal(createHash('sha256').update(output).digest('hex'), run.output_sha256);
  const text = formatGetSummary(job, { id, cli: 'dalan' });
  assert.match(text, /^ {6}FAILED_CHECK_MARKER_7$/m);
  assert.match(text, new RegExp(`full output: dalan artifact ${run.output_artifact_id} --output FILE`));
  // PR #984's evidence labels are unchanged by this.
  assert.equal(verification.checks[0].evidence, 'attested_exit');
});

test('NoSetupSaysNone: a check without a setup command says its dependencies are none', { skip: sandbox, timeout: 300000 }, async t => {
  const { verification, run, job, id } = await verifyWith(t, { argv: ['/usr/bin/sh', '-c', 'echo ok'] });
  assert.equal(verification.state, 'passed', JSON.stringify({ verification, run }));
  assert.equal(run.dependencies, 'none');
  assert.equal(verification.checks[0].dependencies, 'none');
  assert.match(formatGetSummary(job, { id, cli: 'dalan' }), /dependencies: none \(the owner check has no setup command\)\./);
});

// Before this change the frozen plan dropped the setup command, so every check with one was refused as a changed definition.
test('the frozen owner plan includes the setup command, so a setup check is not a changed definition', () => {
  const repo = 'fixture/frozen', base_sha = 'a'.repeat(40);
  const config = setup => ({ [repo]: { verification_plan: { id: 'p', version: 1, checks: ['unit'] },
    checks: { unit: { argv: ['/usr/bin/true'], host_budget: budget, ...(setup ? { setup } : {}) } } } });
  const assignment = { execution_scope: 'implementation', inputs: [{ github_repo: repo, base_sha }] };
  const withSetup = config({ argv: ['/usr/bin/true'], inputs: ['deps.lock'] });
  const frozen = freezeRequirements(assignment, withSetup);
  assert.equal(isCheckStillPermitted(frozen, withSetup, 'unit'), true);
  assert.equal(isCheckStillPermitted(frozen, config({ argv: ['/usr/bin/false'], inputs: ['deps.lock'] }), 'unit'), false, 'a changed setup is a changed definition');
  assert.equal(isCheckStillPermitted(frozen, config(null), 'unit'), false);
  // A check without setup keeps the digest it had before.
  const plain = freezeRequirements(assignment, config(null));
  assert.equal(isCheckStillPermitted(plain, config(null), 'unit'), true);
});

// A companion refusal names itself and its fix; before this the owner leg called it a setup failure (v3 Amendment 3 items 2 and 5).
for (const [reason, companionPath, words] of [
  ['companion_declaration_missing', 'deps/companion.json', /not in the job's base commit/],
  ['companion_digest_mismatch', 'deps.lock', /approve the new digest/]]) {
  test(`CompanionRefusalKeepsItsReason: ${reason} settles the owner leg with that reason, before any setup runs`, { skip: sandbox, timeout: 300000 }, async t => {
    const { verification, run, id } = await verifyWith(t, {
      companion: { repo: 'fixture/companion', path: companionPath, digest: 'a'.repeat(64) },
      setup: { argv: ['/usr/bin/sh', '-c', 'echo SETUP_SHOULD_NOT_RUN; exit 3'], inputs: ['deps.lock'] },
      argv: ['/usr/bin/sh', '-c', 'echo CHECK_SHOULD_NOT_RUN'] });
    assert.equal(verification.state, 'not_run', JSON.stringify({ verification, run }));
    assert.equal(verification.reason, reason);
    assert.equal(verification.checks[0].reason, reason);
    assert.equal(run.reason, reason);
    assert.equal(run.exit_code, null);
    const fix = notRunFix(reason, { id, repo: 'o/r' }).join('\n');
    assert.match(fix, words);
    assert.doesNotMatch(fix, /setup command or a tool failed|Dalan did not check it/);
  });
}

// A check that exits 0 but runs no tests did not check the change, and it is not a test failure (v3 W5.4, line 672).
test('NoTestsRanIsNotRun: a check that exits 0 with a zero test count is not run with no_tests_ran, never failed or passed', { skip: sandbox, timeout: 300000 }, async t => {
  const { verification, run, job, id } = await verifyWith(t, {
    argv: ['/usr/bin/sh', '-c', 'printf "ℹ tests 0\\nℹ suites 0\\nℹ pass 0\\nℹ fail 0\\nℹ cancelled 0\\nℹ skipped 0\\nℹ todo 0\\n"'] });
  assert.equal(verification.state, 'not_run', JSON.stringify({ verification, run }));
  assert.equal(verification.reason, 'no_tests_ran');
  assert.equal(verification.checks[0].state, 'not_run');
  assert.equal(verification.checks[0].reason, 'no_tests_ran');
  assert.equal(run.state, 'not_run');
  assert.equal(run.exit_code, 0, 'the observed exit is kept');
  const text = formatGetSummary(job, { id, cli: 'dalan' });
  assert.doesNotMatch(text, /exited with an error|required_check_failed/);
  assert.match(notRunFix('no_tests_ran', { id, repo: 'o/r' })[0], /ran no tests/);
});


// The sandbox has no git, so a check cannot work out what changed. The bridge tells it, as a read-only list outside the checkout.
test('CheckSeesChangedFiles: the owner check reads the paths of the change, and cannot write to the list', { skip: sandbox, timeout: 300000 }, async t => {
  const { verification, run } = await verifyWith(t, { argv: ['/usr/bin/sh', '-c',
    'test "$(cat "$DALAN_CHANGED_FILES")" = \'["example.txt"]\' && ! (echo x >> "$DALAN_CHANGED_FILES") 2>/dev/null && echo listed'] });
  assert.equal(verification.state, 'passed', JSON.stringify({ verification, run }));
});

test('NoTestsSelectedIsNotRun: the exit code the owner declared for "no tests selected" is not a failed owner check', { skip: sandbox, timeout: 300000 }, async t => {
  const argv = ['/usr/bin/sh', '-c', 'exit 3'];
  const declared = await verifyWith(t, { argv, no_tests_exit_code: 3 });
  assert.equal(declared.verification.state, 'not_run', JSON.stringify(declared.verification));
  assert.equal(declared.verification.reason, 'no_tests_selected');
  assert.match(notRunFix('no_tests_selected', { id: declared.id, repo: 'o/r' })[0], /found no tests for this change/);
  const undeclared = await verifyWith(t, { argv });
  assert.equal(undeclared.verification.state, 'failed', 'without the declaration, any non-zero exit is a failure');
});
