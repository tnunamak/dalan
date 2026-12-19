// A finished job says who checked its change: bridge_verified, forge_ci on the exact published head SHA, or not_run with a fix.
// The forge is a gh stub; the bridge is a stand-in on the admin socket, as in dalan-get-human-test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { FORGE_START_GRACE_MS, NOT_RUN_REASONS_WITH_FIXES, forgeVerdict, notRunFix, readForgeChecks, readJobVerification,
  readPublication, recordPublication, verificationEvidence, verificationLines } from '../src/forge-verification.mjs';
import { scanPublicationAuditProof } from '../src/publication-audit-scan.mjs';
import { VERIFICATION_NOT_RUN_REASONS } from '../src/delegated-result-fields.mjs';
import { typedReasons } from '../src/delegated-verification-followup.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-verification-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const REPO = 'example-owner/example-repo', ID = 'req_forge_verify_01';
const OLD = 'a'.repeat(40), NEW = 'b'.repeat(40), PATCH = 'c'.repeat(64), OTHER_PATCH = 'd'.repeat(64);
const NOW = Date.parse('2026-12-14T12:00:00.000Z');
const grantDir = name => { const dir = path.join(tmp, name); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, 'materialize.json'); };
const job = (extra = {}) => ({ request_id: ID, status: 'finished', assignment: { inputs: [{ github_repo: REPO, base_sha: 'e'.repeat(40) }] },
  worker_runs: [{ command: 'npm test', exit_code: 0 }],
  report: { outcome: 'completed', workspace_evidence: { patch_artifact: { artifact_id: 'art', size: 10, sha256: PATCH } },
    delegated_result: { verification: { state: 'not_run', reason: 'owner_plan_not_recorded', plan: null, checks: [] } } }, ...extra });
const publication = (head = NEW, at = '2026-12-14T10:00:00.000Z') => ({ at, request_id: ID, repo: REPO, patch_sha256: PATCH, branch: 'dalan/' + ID,
  pr_url: `https://github.com/${REPO}/pull/7`, head_sha: head });
const run = (head, name, conclusion, status = 'completed') => ({ head_sha: head, name, status, conclusion, html_url: `https://github.com/${REPO}/runs/1` });
const forgeReply = (head, runs = [], statuses = []) => ({ checkRuns: { total_count: runs.length, check_runs: runs }, status: { sha: head, statuses } });

test('labels never mix: forge text stays forge_ci, worker exits never count as checked, bridge and forge stay separate', () => {
  // A check named like a stronger label is forge data inside a forge_ci entry.
  const forge = forgeVerdict(forgeReply(NEW, [run(NEW, 'bridge_verified', 'success')]), { publication: publication(), now: NOW });
  const view = verificationEvidence(job(), { forge });
  assert.equal(view.label, 'forge_ci');
  assert.equal(view.state, 'passed');
  assert.deepEqual(view.evidence.map(e => e.label), ['forge_ci', 'worker_attested']);
  assert.equal(view.evidence[0].checks[0].name, 'bridge_verified');
  assert.equal(view.evidence[1].state, 'reported');

  // A worker that ran tests with exit 0 and nothing independent: not_run, with the worker's claim kept apart.
  const unchecked = verificationEvidence(job(), { forge: { reason: 'not_published' } });
  assert.equal(unchecked.label, 'not_run');
  assert.deepEqual(unchecked.reasons.map(r => r.reason), ['owner_plan_not_recorded', 'not_published']);
  assert.deepEqual(unchecked.evidence.map(e => e.label), ['worker_attested']);

  // The bridge passed, the forge failed: the answer is the bridge's, and the forge failure is still shown as forge_ci.
  const bridgePassed = job({ report: { ...job().report, delegated_result: { verification: { state: 'passed', reason: null, plan: { id: 'p', version: 1 },
    checks: [{ check_id: 'unit', state: 'passed' }] } } } });
  const failedForge = forgeVerdict(forgeReply(NEW, [run(NEW, 'ci', 'failure')]), { publication: publication(), now: NOW });
  const both = verificationEvidence(bridgePassed, { forge: failedForge });
  assert.equal(both.label, 'bridge_verified');
  assert.equal(both.state, 'passed');
  assert.deepEqual(both.evidence.map(e => [e.label, e.state]), [['bridge_verified', 'passed'], ['forge_ci', 'failed'], ['worker_attested', 'reported']]);

  const bridgePending = job({ report: { ...job().report, delegated_result: {
    verification: { state: 'not_run', reason: 'verification_pending', checks: [] }
  } } });
  assert.equal(verificationEvidence(bridgePending).label, 'verification_pending', 'a pending state alone does not establish an exact owner plan');
  const pendingWithFailure = verificationEvidence(bridgePending, { forge: failedForge });
  assert.equal(pendingWithFailure.label, 'verification_pending');
  assert.equal(pendingWithFailure.state, 'pending');
  assert.deepEqual(pendingWithFailure.evidence, [], 'the unsettled requester view exposes no terminal verification evidence');
  // A forge reply can never produce bridge_verified, whatever it contains.
  for (const conclusion of ['success', 'failure', 'neutral', null]) {
    const seen = verificationEvidence(job(), { forge: forgeVerdict(forgeReply(NEW, [run(NEW, 'x', conclusion, conclusion ? 'completed' : 'queued')]), { publication: publication(), now: NOW }) });
    assert.ok(!seen.evidence.some(e => e.label === 'bridge_verified'));
  }
});

test('the forge state follows only the checks on the bound head SHA', () => {
  const pub = publication();
  assert.equal(forgeVerdict(forgeReply(NEW, [run(NEW, 'a', 'success'), run(NEW, 'b', 'failure')]), { publication: pub, now: NOW }).entry.state, 'failed');
  assert.equal(forgeVerdict(forgeReply(NEW, [run(NEW, 'a', 'success'), run(NEW, 'b', null, 'in_progress')]), { publication: pub, now: NOW }).entry.state, 'pending');
  assert.equal(forgeVerdict(forgeReply(NEW, [], [{ context: 'ci/legacy', state: 'success' }]), { publication: pub, now: NOW }).entry.state, 'passed');
  assert.equal(forgeVerdict(forgeReply(NEW, [], [{ context: 'ci/legacy', state: 'error' }]), { publication: pub, now: NOW }).entry.state, 'failed');
  // Skipped and neutral alone are not a pass.
  assert.equal(forgeVerdict(forgeReply(NEW, [run(NEW, 'a', 'skipped'), run(NEW, 'b', 'neutral')]), { publication: pub, now: NOW }).reason, 'forge_ci_none');
  // Runs and statuses of another commit are ignored, never reused.
  const foreign = forgeReply(OLD, [run(OLD, 'a', 'success')], [{ context: 'x', state: 'success' }]);
  assert.equal(forgeVerdict({ checkRuns: foreign.checkRuns, status: foreign.status }, { publication: pub, now: NOW }).reason, 'forge_ci_none');
  // Nothing yet on a fresh draft is pending, not "no CI".
  const fresh = forgeVerdict(forgeReply(NEW), { publication: publication(NEW, new Date(NOW - 60_000).toISOString()), now: NOW });
  assert.equal(fresh.entry.state, 'pending');
  assert.equal(forgeVerdict(forgeReply(NEW), { publication: publication(NEW, new Date(NOW - FORGE_START_GRACE_MS).toISOString()), now: NOW }).reason, 'forge_ci_none');
  // A page Dalan did not read can hide a failure: no pass.
  const partial = forgeVerdict({ checkRuns: { total_count: 101, check_runs: [run(NEW, 'a', 'success')] }, status: { sha: NEW, statuses: [] } }, { publication: pub, now: NOW });
  assert.equal(partial.reason, 'forge_ci_unreadable');
  // A stale (superseded) run is skipped, not a failure; alone it is not a pass.
  assert.equal(forgeVerdict(forgeReply(NEW, [run(NEW, 'a', 'stale'), run(NEW, 'b', 'success')]), { publication: pub, now: NOW }).entry.state, 'passed');
  assert.equal(forgeVerdict(forgeReply(NEW, [run(NEW, 'a', 'stale')]), { publication: pub, now: NOW }).reason, 'forge_ci_none');
  // An unread page of statuses can also hide a failure: no pass.
  const partialStatuses = forgeVerdict({ checkRuns: { total_count: 0, check_runs: [] }, status: { sha: NEW, total_count: 101, statuses: [{ context: 'ci/legacy', state: 'success' }] } }, { publication: pub, now: NOW });
  assert.equal(partialStatuses.reason, 'forge_ci_unreadable');
});

test('the head-SHA binding holds: a new push reads only the new SHA, and another patch is not this result', () => {
  const grant = grantDir('binding');
  recordPublication(grant, publication(OLD), new Date(NOW - 3_600_000));
  recordPublication(grant, publication(OLD), new Date(NOW - 3_000_000)); // replay of the same draft adds nothing
  assert.equal(fs.readFileSync(path.join(path.dirname(grant), 'materialize-audit.jsonl'), 'utf8').trim().split('\n').length, 1);
  recordPublication(grant, publication(NEW), new Date(NOW - 1_800_000));
  const asked = [];
  const read = ({ repo, headSha }) => {
    asked.push([repo, headSha]);
    // The old head failed; the new head passed. Old results must not leak into the answer.
    return headSha === OLD ? forgeReply(OLD, [run(OLD, 'ci', 'failure')]) : forgeReply(NEW, [run(NEW, 'ci', 'success'), run(OLD, 'ci', 'failure')]);
  };
  const view = readJobVerification(job(), { grantFile: grant, read, now: NOW });
  assert.deepEqual(asked, [[REPO, NEW]]);
  assert.equal(view.label, 'forge_ci');
  assert.equal(view.state, 'passed');
  assert.equal(view.evidence[0].head_sha, NEW);
  assert.deepEqual(view.evidence[0].checks.map(c => c.state), ['passed']);

  // The record names another sealed patch, or another repository: no binding, so nothing is read.
  const other = job({ report: { ...job().report, workspace_evidence: { patch_artifact: { artifact_id: 'art', size: 10, sha256: OTHER_PATCH } } } });
  const unbound = readJobVerification(other, { grantFile: grant, read: () => assert.fail('no forge read without a binding'), now: NOW });
  assert.deepEqual(unbound.reasons.map(r => r.reason), ['owner_plan_not_recorded', 'not_published']);
  assert.equal(readPublication(grant, ID, { repo: 'someone/else' }), null);
  // A malformed or foreign line is skipped.
  fs.appendFileSync(path.join(path.dirname(grant), 'materialize-audit.jsonl'), 'not json\n' +
    JSON.stringify({ ...publication('f'.repeat(40)), pr_url: 'https://github.com/evil/repo/pull/1' }) + '\n');
  assert.equal(readPublication(grant, ID, { repo: REPO, patchSha256: PATCH }).head_sha, NEW);

  // An unreadable forge is a reason with a fix, never a pass.
  const broken = readJobVerification(job(), { grantFile: grant, read: () => { throw new Error('forge_ci_unreadable: gh api failed: HTTP 401'); }, now: NOW });
  assert.equal(broken.label, 'not_run');
  assert.deepEqual(broken.reasons.map(r => r.reason), ['owner_plan_not_recorded', 'forge_ci_unreadable']);
  assert.equal(broken.reasons[1].head_sha, NEW);
  assert.match(broken.reasons[1].fix[0], /gh auth status/);
});

test('every not_run reason has a specific fix that names the job and repository', () => {
  const known = [...VERIFICATION_NOT_RUN_REASONS, ...typedReasons,
    // src/delegated-result-fields.mjs plan and candidate reasons; src/workspace.mjs and src/server.mjs settle reasons.
    'owner_plan_invalid', 'owner_plan_empty', 'candidate_not_recorded', 'candidate_identity_not_recorded', 'required_checks_not_run', 'bridge_check_missing',
    'verification_interrupted', 'verification_interrupted_unconfirmed', 'verification_materialization_interrupted', 'verification_materialization_not_scheduled',
    'verification_materialization_unavailable', 'verification_not_settled', 'verification_session_lost', 'verification_lease_expired_repeatedly',
    // Reasons this module adds.
    'bridge_verification_not_recorded', 'not_published', 'forge_ci_none', 'forge_ci_unreadable', 'no_change_to_check'];
  for (const reason of new Set(known)) {
    assert.ok(NOT_RUN_REASONS_WITH_FIXES.includes(reason), reason + ' has no specific fix');
    const fix = notRunFix(reason, { id: 'job_9', repo: 'o/r' });
    assert.ok(fix.length && fix.every(line => typeof line === 'string' && line.length > 20), reason);
    assert.ok(!fix.some(line => /\{id\}|\{repo\}/.test(line)), reason + ' left a placeholder');
    if (!['no_change_to_check', 'forge_ci_unreadable', 'host_stop_unverified'].includes(reason)) assert.ok(fix.some(line => line.includes('dalan materialize job_9') || line.includes('dalan checks enable o/r')), reason);
  }
  // owner_plan_not_recorded, the commonest reason, names both ways to get a check.
  assert.deepEqual(notRunFix('owner_plan_not_recorded', { id: 'job_9', repo: 'o/r' }).map(l => l.match(/dalan (materialize|checks enable) [^\s,]+/)[0]),
    ['dalan materialize job_9', 'dalan checks enable o/r']);
  assert.match(notRunFix("host_stop_unverified", { id: "job_9", repo: "o/r" }).join(" "), /Do not retry.*dalan get job_9/);
  // An unknown future reason still gets a fix.
  assert.match(notRunFix('something_new', { id: 'job_9' }).join(' '), /dalan materialize job_9/);
  // A job with no change says so instead of asking for checks.
  const noChange = verificationEvidence(job({ report: { outcome: 'completed' } }));
  assert.deepEqual(noChange.reasons.map(r => r.reason), ['no_change_to_check']);
  assert.match(verificationLines(verificationEvidence(job(), { forge: { reason: 'not_published' } })).join('\n'),
    /^Checked: not_run \(owner_plan_not_recorded, not_published\)\n  Fix: Have the repository's CI check it: dalan materialize req_forge_verify_01/);
});

const executable = (file, body) => fs.writeFileSync(file, '#!' + process.execPath + '\n' + body, { mode: 0o700 });
test('readForgeChecks asks gh for the exact SHA and turns a gh failure into forge_ci_unreadable', () => {
  const trace = path.join(tmp, 'gh.log'), gh = path.join(tmp, 'gh-stub');
  executable(gh, `const fs=require('node:fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(a)+'\\n');
    if(process.env.GH_FAIL){process.stderr.write('HTTP 404: Not Found');process.exit(1);}
    const route=a[a.length-1];console.log(JSON.stringify(route.includes('/check-runs')?{total_count:1,check_runs:[{head_sha:'${NEW}',name:'ci',status:'completed',conclusion:'success'}]}:{sha:'${NEW}',statuses:[]}));`);
  const got = readForgeChecks({ repo: REPO, headSha: NEW, gh });
  assert.equal(got.checkRuns.check_runs[0].name, 'ci');
  const routes = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line).at(-1));
  assert.deepEqual(routes, [`repos/${REPO}/commits/${NEW}/check-runs?filter=all&per_page=100`, `repos/${REPO}/commits/${NEW}/status?per_page=100`]);
  process.env.GH_FAIL = '1';
  try { assert.throws(() => readForgeChecks({ repo: REPO, headSha: NEW, gh }), error => error.code === 'forge_ci_unreadable' && /HTTP 404/.test(error.message)); }
  finally { delete process.env.GH_FAIL; }
});

test('dalan get --json and the terminal view show the forge result for the published head', async () => {
  const binDir = fs.mkdtempSync(path.join(tmp, 'bin-'));
  fs.symlinkSync(path.resolve('bin/dalan.mjs'), path.join(binDir, 'dalan'));
  const home = path.join(tmp, 'cli-home'), dalanHome = path.join(tmp, 'cli-dalan'), gh = path.join(tmp, 'gh-cli');
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(dalanHome, { recursive: true });
  executable(gh, `const a=process.argv.slice(2),route=a[a.length-1];
    if(route.includes('/git/ref/heads/')){console.log(JSON.stringify({object:{sha:'${NEW}'}}));process.exit(0);}
    console.log(JSON.stringify(route.includes('${NEW}/check-runs')?{total_count:2,check_runs:[{head_sha:'${NEW}',name:'test',status:'completed',conclusion:'failure',html_url:'https://github.com/${REPO}/runs/2'},{head_sha:'${NEW}',name:'lint',status:'completed',conclusion:'success'}]}:{sha:'${NEW}',statuses:[]}));`);
  const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, HOME: home, DALAN_HOME: dalanHome, NO_COLOR: '1', DALAN_GH: gh };
  delete env.npm_command;
  const root = spawnSync(process.execPath, ['bin/dalan.mjs', 'paths', '--data-root'], { env, encoding: 'utf8' }).stdout.trim();
  fs.mkdirSync(path.join(root, 'receipts'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(root, 'receipts', createHash('sha256').update(ID).digest('hex') + '.json'), JSON.stringify({ request_id: ID, token: 't'.repeat(64), body: '', delivery: 'none' }) + '\n', { mode: 0o600 });
  // The record goes where materialize writes it: next to the owner's materialize.json in the CLI's home (DALAN_HOME).
  const grantFile = spawnSync(process.execPath, ['--input-type=module', '-e', `import {defaultPath} from ${JSON.stringify(path.resolve('src/paths.mjs'))};console.log(defaultPath(process.env.HOME,'.config/dot-bridge/materialize.json'))`], { env: { ...env, HOME: dalanHome }, encoding: 'utf8' }).stdout.trim();
  fs.mkdirSync(path.dirname(grantFile), { recursive: true });
  recordPublication(grantFile, publication(NEW), new Date(Date.now() - 3_600_000));
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ...job(), claim: {}, target_worker: 'local' })); });
  await new Promise(resolve => server.listen(path.join(root, 'admin.sock'), resolve));
  try {
    const out = await new Promise(resolve => {
      const child = spawn(process.execPath, ['bin/dalan.mjs', 'get', ID, '--json'], { env });
      let stdout = ''; child.stdout.on('data', b => { stdout += b; }); child.stdin.end();
      child.on('close', code => resolve({ code, stdout }));
    });
    assert.equal(out.code, 0, out.stdout);
    const view = JSON.parse(out.stdout).verification_evidence;
    assert.equal(view.label, 'forge_ci', JSON.stringify(view));
    assert.equal(view.state, 'failed');
    assert.equal(view.evidence[0].head_sha, NEW);
    assert.equal(view.evidence[0].pr_url, `https://github.com/${REPO}/pull/7`);
    assert.deepEqual(verificationLines(view), [`Checked: forge_ci failed by ${REPO} CI on ${NEW.slice(0, 12)} (https://github.com/${REPO}/pull/7): 1 passed, 1 failed`,
      `  failed: test https://github.com/${REPO}/runs/2`,
      `  owner_plan_not_recorded: Have the repository's CI check it: dalan materialize ${ID} --dir CHECKOUT (or dalan_publish), then dalan get ${ID}.`,
      `Published head: still ${NEW.slice(0, 12)} (branch observation, not a merge check)`,
      '  Worker evidence: worker_attested (not a verification verdict).']);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

// Each settled reason says what happened and what to do; none says "Dalan did not check it" (v3 Amendment 3 items 2 and 5, W5.4).
test('settled owner-leg reasons have their own fix, and none promises a later result', () => {
  const fix = reason => notRunFix(reason, { id: 'job_9', repo: 'o/r' }).join('\n');
  for (const reason of ['verification_permission_changed', 'verification_permission_unavailable', 'companion_declaration_missing', 'companion_digest_mismatch',
    'owner_requirements_invalid', 'verifier_unavailable', 'candidate_digest_unavailable', 'no_tests_ran', 'evidence_below_minimum',
    'owner_plan_invalid', 'owner_verification_config_unavailable', 'setup_cancelled', 'host_busy', 'sensitive_policy_unavailable']) {
    assert.ok(NOT_RUN_REASONS_WITH_FIXES.includes(reason), reason + ' has no specific fix');
    assert.doesNotMatch(fix(reason), /Dalan did not check it/, reason);
  }
  for (const reason of ['companion_declaration_missing', 'companion_digest_mismatch', 'owner_plan_invalid', 'owner_verification_config_unavailable', 'setup_cancelled', 'no_tests_ran', 'sensitive_policy_unavailable'])
    assert.ok(typedReasons.has(reason), reason + ' is not a typed owner-leg reason');
  // R-137: one key, one text that is accurate at submit and at run time. R-138: every unbuilt-candidate reason has its own fix.
  assert.match(fix('owner_verification_config_unavailable'), /when this job was submitted.*by the owner host/);
  assert.equal((fs.readFileSync(new URL('../src/forge-verification.mjs', import.meta.url), 'utf8').match(/^\s*owner_verification_config_unavailable:/gm) ?? []).length, 1, 'a duplicate key silently overrides the first');
  for (const reason of ['candidate_materialization_failed', 'sealed_patch_unavailable', 'patch_does_not_apply', 'candidate_checkout_unavailable']) {
    assert.ok(NOT_RUN_REASONS_WITH_FIXES.includes(reason), reason + ' has no specific fix');
    assert.doesNotMatch(fix(reason), /Dalan did not check it/, reason);
    assert.match(fix(reason), /not a test failure/, reason);
  }
  assert.match(fix('evidence_below_minimum'), /check ran/);
  assert.match(fix('evidence_below_minimum'), /lower the minimum to attested exit/);
  assert.match(fix('companion_declaration_missing'), /not in the job's base commit/);
  assert.match(fix('companion_digest_mismatch'), /approve the new digest/);
  // The owner leg is settled; nothing runs it again (v3 Amendment 3 item 5).
  assert.doesNotMatch(fix('host_busy'), /later/);
  assert.match(fix('host_busy'), /did not run for this result/);
  assert.match(fix('host_busy'), /Resubmit/);
});

// R-094: a duplicated FIXES key lets the later one win silently; each reason has exactly one entry, and the one for an unreadable
// checks.json fits both the submit-time and the host-time case.
test('every not-run fix key is defined once; the checks.json one covers submit time and host time', () => {
  const source = fs.readFileSync(new URL('../src/forge-verification.mjs', import.meta.url), 'utf8');
  const block = source.slice(source.indexOf('const FIXES = {'), source.indexOf('\n};', source.indexOf('const FIXES = {')));
  const keys = [...block.matchAll(/^  ([a-z_0-9]+): \[/gm)].map(match => match[1]);
  assert.ok(keys.length > 20);
  assert.deepEqual(keys.filter((key, index) => keys.indexOf(key) !== index), [], 'a reason has two FIXES entries');
  const text = notRunFix('owner_verification_config_unavailable', { repo: REPO, id: ID }).join('\n');
  assert.match(text, /when this job was submitted/);
  assert.match(text, /no check plan was frozen/);
  assert.match(text, /owner host/);
});

// r091 W5: a verification timeout or cancel is its own safe reason with a fix, not host unavailability.
test('verification timeout and cancel are typed reasons with fixes', () => {
  for (const reason of ['verification_timed_out', 'verification_cancelled']) {
    assert.ok(typedReasons.has(reason), reason + ' is not a typed owner-leg reason');
    assert.ok(NOT_RUN_REASONS_WITH_FIXES.includes(reason), reason + ' has no specific fix');
    assert.match(notRunFix(reason, { id: ID, repo: REPO }).join('\n'), /not a test failure/);
  }
  assert.match(notRunFix('verification_timed_out', { id: ID, repo: REPO }).join('\n'), /timed out/);
});

// r091 W5: red then green on the exact published head is one flaky check with both attempts; a green run
// on another head never rebinds it.
test('forge red then green on the exact head is flaky with both attempts', () => {
  const attempt = (head, conclusion, id) => ({...run(head, 'ci', conclusion), id,
    app:{id:80}, check_suite:{id:90}, external_id:'job-ci'});
  const forge = forgeVerdict(forgeReply(NEW, [attempt(NEW, 'failure', 1), attempt(NEW, 'success', 2), attempt(OLD, 'success', 3)]),
    { publication: publication(), now: NOW });
  assert.equal(forge.entry.state, 'failed');
  assert.equal(forge.entry.checks.length, 1);
  assert.equal(forge.entry.checks[0].flaky, true);
  assert.deepEqual(forge.entry.checks[0].attempts.map(attempt => attempt.state), ['failed', 'passed']);
  const bridgeFlaky = job({ report: { ...job().report, delegated_result: { verification: { state: 'failed', reason: 'required_check_failed',
    plan: { id: 'p', version: 1 }, checks: [{ check_id: 'unit', state: 'failed', reason: 'bridge_check_failed', flaky: true,
      attempts: [{ run_id: 'r1', state: 'failed', reason: 'bridge_check_failed' }, { run_id: 'r2', state: 'passed', reason: null }] }] } } } });
  const view = verificationEvidence(bridgeFlaky, { forge: { reason: 'not_published' } });
  assert.equal(view.evidence[0].checks[0].flaky, true);
  assert.deepEqual(view.evidence[0].checks[0].attempts.map(attempt => attempt.state), ['failed', 'passed']);
  assert.match(verificationLines(view).join('\n'), /flaky/);
});

test('same display name keeps distinct forge check identities apart', () => {
  const make = (id, app, suite, external_id, conclusion) => ({
    ...run(NEW, 'CI', conclusion), id, app: { id: app }, check_suite: { id: suite }, external_id
  });
  const reply = forgeReply(NEW, [
    make(11, 1, 10, 'job-1', 'failure'), make(12, 2, 20, 'job-1', 'success'),
    make(13, 1, 30, 'job-1', 'success'), make(14, 1, 10, 'job-2', 'success'),
    make(15, 1, 10, 'job-1', 'success'),
    make(16, 1, 10, null, 'failure'), make(17, 1, 10, null, 'success'),
  ], [
    {context:'deploy',state:'failure',creator:{id:7}}, {context:'deploy',state:'success',creator:{id:8}},
  ]);
  const result = forgeVerdict(reply, { publication: publication(), now: NOW });
  assert.equal(result.entry.state, 'failed');
  assert.equal(result.entry.checks.length, 8);
  assert.deepEqual(result.entry.checks.filter(c => c.flaky).map(c => c.attempts.map(a => a.state)), [['failed', 'passed']]);
});

test('audit scan checks opening work and every clock sample without certifying absence',()=>{
  const run=(times,options={})=>{
    let snapshots=0, reads=0, i=0;
    const result=scanPublicationAuditProof({
      snapshot:()=>{snapshots++;return {identity:'ordinary-fixture',end:0};},
      read:()=>{reads++;assert.fail('empty fixture should not read bytes');},
    },()=>false,{now:()=>{
      const value=times[i++];
      if(value instanceof Error)throw value;
      return value;
    },...options});
    assert.equal(reads,0);
    return [result,snapshots];
  };
  const cases=[
    [[0,51,51],{},'slice_time_budget',1],
    [[0,20],{scanMs:20},'scan_time_budget',1],
    [[NaN],{},'clock_unavailable',0],
    [[0,0,NaN,0],{},'clock_unavailable',1],
    [[0,10,9,11],{},'clock_unavailable',1],
    [[0,0,50],{scanMs:50},'scan_time_budget',1],
    [[0,0,0,new Error('mock clock')],{},'clock_unavailable',2],
  ];
  for(const [times,options,reason,count] of cases){
    const [result,snapshots]=run(times,options);
    assert.equal(result.state,'incomplete');
    assert.equal(result.reason,reason);
    assert.equal(snapshots,count);
    assert.equal(result.coverage,undefined);
  }
  assert.deepEqual(run([0,1,2,3]),[{state:'absent',coverage:{identity:'ordinary-fixture',end:0}},2]);
});

test('bounded audit scan preserves latest physical proof and only certifies absence after completeness',()=>{
  const lines=[
    '{"request_id":"ignored","memo":{"x":[1,"escaped\\n🍐"]}}',
    'not-a-complete-json-value',
    '{"request_id":"demo","head_sha":"first","at":"later"}',
    '{"request_id":"other","request_id":"demo","head_sha":"final","at":"earlier","memo":["é","\\u00e9"]}',
  ];
  const input=Buffer.from(lines.join('\n')+'\n'), source={
    snapshot:()=>({identity:'fixture-generation',end:input.length}),
    read:(offset,max)=>input.subarray(offset,offset+max),
  };
  const result=scanPublicationAuditProof(source,row=>row?.request_id==='demo',{chunkBytes:3,now:()=>0});
  assert.deepEqual(result,{state:'found',coverage:{identity:'fixture-generation',end:input.length},
    offset:Buffer.byteLength(lines.slice(0,3).join('\n')+'\n'),
    proof:{at:'earlier',request_id:'demo',head_sha:'final'}});
  assert.deepEqual(scanPublicationAuditProof(source,()=>false,{chunkBytes:5,now:()=>0}),
    {state:'absent',coverage:{identity:'fixture-generation',end:input.length}});
});

test('an incomplete scan cannot yield older evidence or a negative audit verdict',()=>{
  const line='{"request_id":"demo","head_sha":"earlier"}\n';
  const make=(suffix='',extra={})=>{
    const input=Buffer.from(line+suffix);
    return {snapshot:()=>({identity:'fixture-generation',end:input.length}),
      read:(offset,max)=>input.subarray(offset,offset+max),...extra};
  };
  let generation=0,time=0;
  const cases=[
    ['unfinished_record',make('{"request_id":"demo"'),{}],
    ['record_byte_budget',make('{"memo":"'+ 'x'.repeat(180)+'"}\n'),{recordBytes:100}],
    ['scan_byte_budget',make(),{scanBytes:10}],
    ['source_read_failed',make('',{read:()=>{throw new Error('fixture read failure');}}),{}],
    ['source_changed',make('',{snapshot:()=>({identity:'fixture-'+ ++generation,end:line.length})}),{}],
    ['slice_time_budget',make('',{read:()=>{time+=15;return Buffer.from(line);}}),{sliceMs:10,now:()=>time}],
    ['scan_time_budget',make('',{read:()=>{time+=15;return Buffer.from(line);}}),{scanMs:10,now:()=>time}],
  ];
  for(const [reason,source,options] of cases){
    const result=scanPublicationAuditProof(source,row=>row?.request_id==='demo',{now:()=>0,...options});
    assert.equal(result.state,'incomplete',reason);
    assert.equal(result.reason,reason);
    assert.equal(Object.hasOwn(result,'proof'),false);
    assert.equal(Object.hasOwn(result,'coverage'),false);
    assert.match(result.recovery,/keep the original audit unchanged/i);
  }
});
