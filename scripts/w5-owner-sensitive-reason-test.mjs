#!/usr/bin/env node
// Owner verification runs with no masks in v1, so it cannot run while the checkout tracks a sensitive path: a hard-sensitive
// file (a private-key fixture) or a path in the owner's sensitive-paths policy. That case settles typed not run with
// owner_verification_sensitive_paths_present, and its fix never offers a repository-wide read (v3 Amendment 3 items 4 and 5).
// Before this the owner was told to grant a repository-wide read, which cannot lift the refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-owner-sensitive-'));
process.env.HOME = home;
process.env.DALAN_HOME = home;
process.env.DOT_BRIDGE_WORKSPACE_ROOT = path.join(home, 'work');
const REASON = 'owner_verification_sensitive_paths_present';
const KEY = 'test/fixtures/x-key.pem', LISTED = 'config/team-notes.yml';
const policyFile = path.join(home, '.config/dot-bridge/submission-policy.json');
fs.mkdirSync(path.dirname(policyFile), { recursive: true });
fs.writeFileSync(policyFile, JSON.stringify({ version: 1, sensitive_paths: [LISTED], exceptions: [], sandbox_source_exemptions: [] }), { mode: 0o600 });

const workspace = await import('../src/workspace.mjs');
const { hostCheckRefusal } = await import('../src/host-execution-policy.mjs');
const { isSensitiveRepoPath } = await import('../src/submission-policy.mjs');
const { typedReasons } = await import('../src/delegated-verification-followup.mjs');
const { notRunFix, verificationEvidence } = await import('../src/forge-verification.mjs');

const run = (args, cwd) => { const x = spawnSync('git', args, { cwd, encoding: 'utf8' }); if (x.status !== 0) throw new Error(x.stderr || x.stdout); };
function repoTracking(name, files) {
  const dir = path.join(home, name);
  fs.mkdirSync(dir);
  run(['init', '-q'], dir); run(['config', 'user.email', 't@example.com'], dir); run(['config', 'user.name', 'T'], dir);
  for (const [file, text] of Object.entries({ 'README.md': 'fixture\n', ...files })) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  run(['add', '-A'], dir); run(['commit', '-qm', 'base'], dir);
  return dir;
}
const maskReason = dir => {
  assert.equal(typeof workspace.ownerVerificationMaskReason, 'function', 'workspace exports the owner verification mask decision');
  const scratch = fs.mkdtempSync(path.join(home, 'scratch-'));
  return workspace.ownerVerificationMaskReason(workspace.sensitiveMasks(dir, 'example-owner/fixture', scratch));
};
const scopeReason = assignment => {
  assert.equal(typeof workspace.ownerVerificationScopeReason, 'function', 'workspace exports the owner verification scope decision');
  const refusal = hostCheckRefusal(assignment);
  assert.match(refusal, /^scope_paths_read_isolation_unavailable/);
  return workspace.ownerVerificationScopeReason(refusal, assignment);
};

test('the fixtures are one hard-sensitive file and one path only the owner policy lists', () => {
  assert.equal(isSensitiveRepoPath(KEY, []), true);
  assert.equal(isSensitiveRepoPath(LISTED, []), false);
  assert.equal(isSensitiveRepoPath(LISTED, [LISTED]), true);
});

test('a tracked hard-sensitive file or owner-listed path refuses owner verification with its own reason', () => {
  assert.equal(maskReason(repoTracking('hard', { [KEY]: 'inert fixture\n' })), REASON);
  assert.equal(maskReason(repoTracking('listed', { [LISTED]: 'inert fixture\n' })), REASON);
  assert.equal(maskReason(repoTracking('clean', { 'src/a.mjs': 'export {}\n' })), null);
});

test('a scope that only excludes sensitive paths gets the new reason; a narrowed scope keeps the read-grant reason', () => {
  const whole = { execution_scope: 'implementation', scope_paths: ['.'] };
  assert.equal(scopeReason({ ...whole, scope_excluded: [{ path: KEY }] }), REASON);
  assert.equal(scopeReason({ ...whole, scope_excluded: [{ path: LISTED }] }), REASON);
  assert.equal(scopeReason({ ...whole, scope_paths: ['src'], scope_excluded: [{ path: KEY }] }), 'scope_paths_read_isolation_unavailable');
  assert.equal(scopeReason({ ...whole, scope_paths: ['src'] }), 'scope_paths_read_isolation_unavailable');
  assert.equal(workspace.ownerVerificationScopeReason('resource_limits_unavailable: fixture', whole), 'host_execution_unavailable');
});

// A refusal that already names what the owner must fix keeps that reason; only unnamed host limits are host_execution_unavailable (v3 W5.4, lines 686-687).
test('owner-leg refusals with a typed reason keep it', () => {
  const whole = { execution_scope: 'implementation', scope_paths: ['.'] };
  const reason = refusal => workspace.ownerVerificationScopeReason(refusal, whole);
  assert.equal(reason('host_check_not_allowlisted: owner allowlist does not permit this repository/check pair'), 'check_not_allowlisted');
  assert.equal(reason('host_check_definition_changed: owner definition changed after resolution'), 'verification_definition_changed');
  assert.equal(reason('first_party_build_authority_changed'), 'verification_definition_changed');
  assert.equal(reason('sensitive_policy_unavailable: The owner\'s sensitive-path policy is unavailable'), 'sensitive_policy_unavailable');
  assert.equal(reason('credential_isolation_unavailable: fixture'), 'credential_isolation_unavailable');
  assert.equal(reason('constructor: fixture'), 'host_execution_unavailable');
  for (const typed of ['check_not_allowlisted', 'verification_definition_changed', 'sensitive_policy_unavailable', 'credential_isolation_unavailable'])
    assert.ok(typedReasons.has(typed), typed);
  assert.match(notRunFix('sensitive_policy_unavailable', { id: 'req_x', repo: 'o/r' })[0], /sensitive-paths policy/);
});

test('the reason settles the owner leg typed not run, and its fix covers both causes without a repository-wide read', () => {
  assert.ok(typedReasons.has(REASON));
  for (const workerChecked of [false, true]) {
    const text = notRunFix(REASON, { id: 'req_x', repo: 'example-owner/fixture', workerChecked }).join('\n');
    assert.match(text, /files marked sensitive/);
    assert.match(text, /remove them from the tree/);
    assert.match(text, /remove them from your sensitive-paths policy if they aren't secret/);
    assert.doesNotMatch(text, /repository-wide read/);
  }
  assert.match(notRunFix('scope_paths_read_isolation_unavailable').join('\n'), /repository-wide read/, 'a real narrowed scope keeps its advice');
});

// A successful exact-diff check is different from a check that merely stopped running.
test('the fix names the worker check only when one completed on the delivered change', () => {
  const patch = 'a'.repeat(64);
  const job = (checks, liveChecks) => ({ request_id: 'req_x', status: 'finished', assignment: { inputs: [{ github_repo: 'example-owner/fixture' }] },
    checks: liveChecks, report: { workspace_evidence: { patch_artifact: { sha256: patch }, checks },
      delegated_result: { verification: { state: 'not_run', reason: REASON } } } });
  const fix = (checks, liveChecks) => verificationEvidence(job(checks, liveChecks)).reasons.find(entry => entry.reason === REASON).fix.join('\n');
  const clause = /or review the recorded workspace check \(not independent verification\)/;
  const passed = { check_id: 'verify', status: 'completed', phase: 'check', exit_code: 0, diff_sha256: patch };
  assert.doesNotMatch(fix(undefined), clause, 'patch-only result: no worker check');
  assert.doesNotMatch(fix([]), clause);
  assert.match(fix(undefined), /remove them from the tree, or remove them from your sensitive-paths policy if they aren't secret\./);
  assert.doesNotMatch(fix([{ ...passed, exit_code: 1 }]), clause, 'a completed failing check');
  assert.doesNotMatch(fix([{ ...passed, phase: 'install' }]), clause, 'installation is not a check');
  assert.doesNotMatch(fix([{ ...passed, phase: undefined }]), clause, 'a missing phase is not a pass');
  assert.doesNotMatch(fix([{ ...passed, timed_out: true }]), clause, 'a timed-out check');
  assert.doesNotMatch(fix([{ ...passed, cancelled: true }]), clause, 'a cancelled check');
  assert.doesNotMatch(fix([{ ...passed, skipped_segments: 1 }]), clause, 'a partial check');
  assert.doesNotMatch(fix([{ ...passed, diff_sha256: 'b'.repeat(64) }]), clause, 'a check on an earlier change');
  assert.doesNotMatch(fix([{ ...passed, status: 'failed' }]), clause, 'a failed check');
  assert.match(fix([passed]), clause);
  assert.match(fix([passed]), /remove them from the tree, remove them from your sensitive-paths policy if they aren't secret, or review the recorded workspace check \(not independent verification\)\./);

  const { phase, ...row } = passed;
  assert.match(fix(undefined, [{ ...row, evidence: JSON.stringify({ phase }) }]), clause, 'a later check with JSON evidence');
  assert.match(fix(undefined, [{ ...row, evidence: { phase } }]), clause, 'a later check with object evidence');
  assert.doesNotMatch(fix(undefined, [{ ...row, evidence: { phase, cancelled: true } }]), clause, 'cancelled in the receipt');
  assert.doesNotMatch(fix(undefined, [{ ...row, evidence: '{' }]), clause, 'malformed evidence');
  assert.doesNotMatch(fix([passed, { ...passed, exit_code: 1 }]), clause, 'a later failure of the same check');
  assert.doesNotMatch(fix([passed], [{ ...row, exit_code: 1, evidence: { phase } }]), clause, 'a later run failed after the report');
  assert.match(fix([{ ...passed, exit_code: 1 }, passed]), clause, 'a later pass of the same check');
  assert.match(fix([passed, { ...passed, check_id: 'lint', exit_code: 1 }]), clause, 'another check failing does not undo this pass');
  assert.doesNotMatch(fix([{ ...passed, evidence: { cancelled: true } }]), clause, 'cancelled in a snapshot receipt');
});

test('unknown reasons do not expand check-clause placeholders', () => {
  const unknown = 'future_{worker_check}{worker_check_or}';
  assert.equal(notRunFix(unknown, { workerChecked: true })[0], 'Dalan did not check it (' + unknown + ').');
});

test('the owner verification launch uses both decisions', () => {
  const source = fs.readFileSync(new URL('../src/workspace.mjs', import.meta.url), 'utf8');
  assert.match(source, /if\(refusal\) return notRun\(ownerVerificationScopeReason\(refusal,assignment\)\);/);
  assert.match(source, /const maskReason=ownerVerificationMaskReason\(mask\);\s*if\(maskReason\) return notRun\(maskReason\);/);
});

process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
