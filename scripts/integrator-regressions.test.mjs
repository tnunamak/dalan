import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MAX_INTEGRATION_PATCH_BYTES, Store } from '../src/store.mjs';
import { verifySealedResult } from '../src/integrator.mjs';

const baseResult = {
  request_id: 'req_integrator_fixture',
  github_repo: 'example/repo',
  assignment: { execution_scope: 'implementation' },
};

function fixture(t) {
  const parent = path.join(os.homedir(), '.tmp', 'dalan-integrator');
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join(parent, 'review-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync('git', [
    '-C', repoDir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args,
  ], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  const metadata = path.join(repoDir, '.dot-bridge.json');
  const original = '{"checks":{"unit":{"argv":["/usr/bin/true"]}}}\n';
  fs.writeFileSync(metadata, original);
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  fs.writeFileSync(metadata, original.replace('true', 'false'));
  const patch = Buffer.from(git('diff', '--binary'));
  fs.writeFileSync(metadata, original);
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  return { store, git, verify: () => verifySealedResult({
    store, repoDir, scratchRoot: root, targetBaseRef: base,
    sealedResult: {
      ...baseResult,
      assignment: { ...baseResult.assignment, inputs: [{ github_repo: baseResult.github_repo, base_sha: base }] },
      patch, patch_sha256: createHash('sha256').update(patch).digest('hex'), patch_base_sha: base,
    },
  }) };
}

test('an unrecorded verification returns failure and preserves check evidence', async t => {
  const { store, verify } = fixture(t);
  t.mock.method(store, 'recordIntegrationVerification', () => { throw new Error('fixture storage failure'); });
  const result = await verify();
  assert.equal(result.status, 'failed');
  assert.equal(result.verification_recorded, false);
  assert.equal(result.verification.checks[0].status, 'owner_approval_required');
  assert.match(store.integrationVerifications(result.candidate.candidate_id)[0].error, /verification interrupted/);
});

test('a record failure returns a stable code without storage diagnostics', async t => {
  const { store, verify } = fixture(t);
  t.mock.method(store, 'recordIntegrationVerification', () => { throw new Error('fixture private storage detail'); });
  const result = await verify();
  assert.equal(result.verification.recording_error, 'verification_recording_failed');
  assert.doesNotMatch(JSON.stringify(result), /fixture private storage detail/);
});

test('verification removes the metadata worktree and keeps the returned candidate checkout', async t => {
  const { git, verify } = fixture(t);
  const result = await verify();
  assert.equal(result.status, 'owner_approval_required');
  assert.ok(fs.existsSync(result.scratch_dir));
  const registered = git('worktree', 'list', '--porcelain');
  assert.ok(registered.includes(result.scratch_dir));
  assert.doesNotMatch(registered, /assignment-checks-/);
});

test('sealed patch type and size are checked before copying bytes', async t => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  const verify = patch => verifySealedResult({ store, sealedResult: { ...baseResult, patch } });
  const oversized = Buffer.alloc(MAX_INTEGRATION_PATCH_BYTES + 1);
  const from = Buffer.from;
  t.mock.method(Buffer, 'from', (value, ...args) => {
    if (value === oversized) assert.fail('copied oversized patch');
    return from(value, ...args);
  });
  const outcomes = await Promise.allSettled([verify(oversized), verify(false)]);
  assert.match(outcomes[0].reason?.message, /sealed patch too large/);
  assert.match(outcomes[1].reason?.message, /sealed patch must contain bytes/);
});
