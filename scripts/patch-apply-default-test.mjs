#!/usr/bin/env node
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyPatch } from '../src/patch-apply.mjs';

// BEGIN isolated pre-open permission check
{
  const source = fs.readFileSync(new URL('../src/patch-apply.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('    let pr_url;'), end = source.indexOf('    // The existing scoped branch', start);
  assert.ok(start >= 0 && end > start);
  const AsyncFunction = (async () => {}).constructor;
  const body = new AsyncFunction('recheck', 'ghCmd', 'branch', 'repo', 'ghRepo', 'targetBase', 'title', 'summary',
    source.slice(start, end) + 'return pr_url;');
  let opens = 0;
  await assert.rejects(body(async () => { throw new Error('approval withdrawn in fixture'); },
    () => { opens++; return 'https://github.com/example/repo/pull/1'; },
    'review-branch', 'example/repo', 'example/repo', 'main', 'Fixture', 'Fixture'),
  /branch review-branch exists; draft pull request not confirmed. approval withdrawn/);
  assert.equal(opens, 0);
}
// END isolated pre-open permission check

const scratch = path.join(os.homedir(), '.tmp', 'dalan-integrator');
fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
const fixture = fs.mkdtempSync(path.join(scratch, 'patch-apply-default-'));
const repo = path.join(fixture, 'repo');
const globalConfig = path.join(fixture, 'global.gitconfig');
fs.mkdirSync(repo);
const git = (...args) => {
  const result = spawnSync('git', ['-C', repo, '-c', 'user.name=patch apply test', '-c', 'user.email=patch-apply@example.invalid', ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

git('init', '--quiet', '-b', 'main');
fs.writeFileSync(path.join(repo, 'note.txt'), 'before\n');
git('add', 'note.txt');
git('commit', '-m', 'base', '--quiet');
const baseSha = git('rev-parse', 'HEAD');
fs.writeFileSync(path.join(repo, 'note.txt'), 'after \n');
const diff = spawnSync('git', ['-C', repo, 'diff', '--binary'], { encoding: 'utf8' });
assert.equal(diff.status, 0, diff.stderr);
const patch = Buffer.from(diff.stdout + '\n');
fs.writeFileSync(path.join(fixture, 'patch.diff'), patch);
fs.writeFileSync(path.join(repo, 'note.txt'), 'before\n');
const configured = spawnSync('git', ['config', '--file', globalConfig, 'apply.whitespace', 'error'], { encoding: 'utf8' });
assert.equal(configured.status, 0, configured.stderr);
const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
process.env.GIT_CONFIG_GLOBAL = globalConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
try {
  const visibleConfig = spawnSync('git', ['-C', repo, 'config', '--get', 'apply.whitespace'], { encoding: 'utf8' });
  assert.equal(visibleConfig.status, 0, visibleConfig.stderr);
  assert.equal(visibleConfig.stdout.trim(), 'error');
  const directApply = spawnSync('git', ['-C', repo, 'apply', '-'], { input: patch, encoding: 'utf8' });
  assert.notEqual(directApply.status, 0, 'Git itself must reject this patch with the configured policy');
  assert.match(directApply.stderr, /whitespace/i);
  assert.throws(() => applyPatch({ dir: repo, patch, sha256: digest(patch), baseSha }), /whitespace/i,
    'existing callers must inherit Git apply.whitespace=error from their configured global file');
  assert.equal(fs.readFileSync(path.join(repo, 'note.txt'), 'utf8'), 'before\n', 'a rejected patch leaves the checkout unchanged');
  console.log('patch-apply-default-test: existing callers retain inherited Git whitespace policy');
} finally {
  if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
  if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
}

// BEGIN inert materialize/rollback checks (no Git, download or worktree)
test('materialize rejects invalid or oversized sealed lengths before fixture I/O', async () => {
  const source = fs.readFileSync(new URL('../src/patch-apply.mjs', import.meta.url), 'utf8');
  const from = source.indexOf('export async function materialize('), end = source.indexOf('  const temp=fs.realpathSync', from);
  assert.ok(from >= 0 && end > from);
  const preflight = new Function('readMaterializeGrant', 'materializeDecision', 'publicationBudget',
    'MAX_MATERIALIZE_PATCH_BYTES', source.slice(from, end).replace('export ', '') + 'return budget; } return materialize;')(
    () => null, () => ({push: false}), () => 'before fixture I/O', 64 * 1024 * 1024,
  );
  const row = size => ({request_id: 'fixture', status: 'finished',
    report: {workspace_evidence: {patch_artifact: {artifact_id: 'fixture', size, sha256: 'a'.repeat(64)}}},
    assignment: {inputs: [{github_repo: 'fixture/repo', base_sha: 'b'.repeat(40)}]},
  });
  for (const size of [-1, 0, 1.5, '12', Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(preflight({id: 'fixture', got: row(size)}), /sealed patch/);
  await assert.rejects(preflight({id: 'fixture', got: row(64 * 1024 * 1024 + 1)}), /byte limit/);
  assert.equal(await preflight({id: 'fixture', got: row(64 * 1024 * 1024)}), 'before fixture I/O');
});
test('snapshot and rollback preserve filesystem uncertainty', () => {
  const source = fs.readFileSync(new URL('../src/patch-apply.mjs', import.meta.url), 'utf8');
  const from = source.indexOf('function statIfPresent(');
  const start = from >= 0 ? from : source.indexOf('// What the patch can touch');
  const end = source.indexOf('// The patch must apply onto the job', start);
  assert.ok(start >= 0 && end > start);
  const helpers = fake => new Function('fs', 'path', source.slice(start, end) + '\nreturn {snapshot,restore};')(fake, path);
  const denied = Object.assign(new Error('fixture read denied'), {code: 'EACCES'});
  assert.throws(() => helpers({lstatSync: () => { throw denied; }}).snapshot('/fixture', ['item.txt']), {code: 'EACCES'});
  const operations = [];
  const fake = {
    lstatSync: () => ({isDirectory: () => true}),
    rmSync: () => operations.push('recursive remove'),
    rmdirSync: () => {
      operations.push('remove empty directory only');
      throw Object.assign(new Error('synthetic directory was not empty'), {code: 'ENOTEMPTY'});
    },
  };
  assert.deepEqual(helpers(fake).restore({entries: [{target: '/fixture/item.txt', absent: true}], newDirs: []}), ['item.txt']);
  assert.deepEqual(operations, ['remove empty directory only']);
});
// END inert materialize/rollback checks

// Run the exact production materialize coordinator without giving it a checkout, provider,
// credential reader, or a transport. The two modeled writer calls occur only after its rechecks.
function materializeFenceProbe(changes = [], initial = {}) {
  const source = fs.readFileSync(new URL('../src/patch-apply.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('export async function materialize(');
  const end = source.indexOf('// Only a matching GitHub push URL', start);
  assert.ok(start >= 0 && end > start);
  const bytes = Buffer.from('synthetic sealed fixture patch');
  const base = 'a'.repeat(40);
  const row = {
    request_id: 'materialize_fixture', status: 'finished', publication_authority: { eligible: true },
    assignment: {
      execution_scope: 'implementation', scope_paths: ['item.txt'],
      inputs: [{ github_repo: 'fixture/repo', base_sha: base }],
    },
    report: {
      receipt_id: 'report_fixture', outcome: 'completed', late: false, result_authority: true,
      workspace_evidence: {
        base_sha: base, diff_sha256: 'b'.repeat(64),
        patch_artifact: { artifact_id: 'artifact_fixture', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
      },
    },
  };
  const events = [];
  const selected = { ...row, ...initial };
  const materialize = new Function(
    'readMaterializeGrant', 'materializeDecision', 'publicationBudget', 'MAX_MATERIALIZE_PATCH_BYTES',
    'fs', 'os', 'path', 'createHash', 'listPatchFiles', 'writableScope', 'materializePatch', 'publicationError',
    source.slice(start, end).replace('export ', '') + '\nreturn materialize;',
  )(
    () => ({}),
    (_grant, _repo, _id, authority) => ({ push: authority?.eligible === true, branch: 'dalan/materialize_fixture' }),
    () => ({ read: fn => fn() }), 64 * 1024 * 1024,
    {
      mkdtempSync: () => { events.push('scratch'); return '/fixture'; },
      realpathSync: path => path, rmSync: () => {},
    },
    { tmpdir: () => '/fixture-root' }, path, createHash,
    () => ['item.txt'], assignment => file => assignment.scope_paths.includes(file),
    async ({ recheck }) => {
      await recheck('push');
      events.push('existing-writer:branch');
      await recheck('pr');
      events.push('existing-writer:draft');
      return { pr_url: 'fixture-result-no-provider' };
    },
    (publicationCode, message) => Object.assign(new Error(message), { publicationCode }),
  );
  let checks = 0;
  const run = () => materialize({
    id: selected.request_id, got: selected, grantFile: 'fixture-only',
    download: () => { events.push('download'); return bytes; },
    recheck: () => {
      const current = structuredClone(selected);
      changes[checks++]?.(current);
      return current;
    },
  });
  return { run, events, row };
}

test('materialize checks the exact sealed input at the existing branch cut, not just equal patch bytes', async () => {
  for (const drift of [
    row => { row.assignment.inputs[0].github_repo = 'fixture/different'; },
    row => { row.assignment.inputs[0].base_sha = 'c'.repeat(40); },
    row => { row.report.workspace_evidence.base_sha = 'c'.repeat(40); },
    row => { row.report.workspace_evidence.patch_artifact.artifact_id = 'same_bytes_other_artifact'; },
    row => { row.report.workspace_evidence.patch_artifact.size++; },
    row => { row.report.workspace_evidence.diff_sha256 = 'd'.repeat(64); },
    row => { row.report.receipt_id = 'another_result'; },
    row => { row.report.result_authority = false; },
    row => { row.cancellation_requested = true; },
    row => { row.authority_revoked = true; },
    row => { row.assignment.scope_paths = ['different.txt']; },
  ]) {
    const fixture = materializeFenceProbe([drift]);
    await assert.rejects(fixture.run(), { publicationCode: 'selection' });
    assert.deepEqual(fixture.events, ['scratch', 'download']);
  }
  const exact = materializeFenceProbe();
  assert.equal((await exact.run()).published, true);
  assert.deepEqual(exact.events, ['scratch', 'download', 'existing-writer:branch', 'existing-writer:draft']);
});

test('materialize checks scope again before a draft and keeps an already reached branch separate', async () => {
  const fixture = materializeFenceProbe([() => {}, row => { row.assignment.scope_paths = ['different.txt']; }]);
  await assert.rejects(fixture.run(), error => error.publicationCode === 'selection'
    && /branch was pushed.*no draft pull request was opened/u.test(error.message));
  assert.deepEqual(fixture.events, ['scratch', 'download', 'existing-writer:branch']);

  const revoked = materializeFenceProbe([() => {}, row => { row.publication_authority.eligible = false; }]);
  await assert.rejects(revoked.run(), { publicationCode: 'authority' });
  assert.deepEqual(revoked.events, ['scratch', 'download', 'existing-writer:branch']);
});

test('materialize refuses inconsistent original base pins before reading patch bytes', async () => {
  const row = materializeFenceProbe().row;
  row.report.workspace_evidence.base_sha = 'f'.repeat(40);
  const probe = materializeFenceProbe([], row);
  await assert.rejects(probe.run(), /one consistent pinned base/u);
  assert.deepEqual(probe.events, []);
});
