#!/usr/bin/env node
// Every refusal before a publication write names its cause, writes nothing, and keeps the patch (v3:469, v3:491).
// Offline: a local bare repository stands in for GitHub (a git wrapper maps the GitHub push URL to it) and a fake gh records every call.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { materialize, publicationReasonHelp, REFUSED_BEFORE_WRITE } from '../src/patch-apply.mjs';
import { evaluateFrozenAdmission, publicFrozenRequirements } from '../src/delegated-frozen-requirements.mjs';
import { reasonsFromError } from '../src/work-order.mjs';
import { buildAssignment } from '../src/acp-bridge.mjs';

// W3-09: the requester states the publication intent at admission, and the bridge freezes it with the owner check plan (v3:551).
{
  const repo = 'example-owner/example-repo';
  const owner = { [repo]: { verification_plan: { id: 'plan', version: 1, checks: ['unit'] }, checks: { unit: { argv: ['node', '--test', 'scripts/example-test.mjs'] } } } };
  const job = extra => ({ execution_scope: 'implementation', inputs: [{ github_repo: repo, base_sha: 'a'.repeat(40) }], ...extra });
  const admit = (assignment, config = owner, execution = 'host') => evaluateFrozenAdmission(assignment, { execution, readConfig: () => config });
  for (const publication of ['patch_only', 'branch', 'draft']) {
    assert.equal(admit(job({ publication })).publication, publication, publication + ' is frozen');
    assert.equal(publicFrozenRequirements(admit(job({ publication }))).publication, publication, publication + ' is shown with the plan');
  }
  const silent = admit(job({}));
  assert.equal(Object.hasOwn(silent, 'publication'), false, 'nothing declared stays absent, never a default');
  assert.equal(Object.hasOwn(publicFrozenRequirements(silent), 'publication'), false);
  assert.throws(() => admit(job({ publication: 'pull_request' })), error => error.code === 'invalid_publication');
  assert.equal(reasonsFromError(Object.assign(new Error('x'), { code: 'invalid_publication' }))[0].field, 'publication');
  // Without a plan nothing commits a branch or a draft: the work is still admitted, and publication later refuses check_receipt_absent.
  for (const [config, execution] of [[{}, 'host'], [owner, 'worker']]) {
    for (const publication of ['patch_only', 'branch', 'draft']) assert.equal(admit(job({ publication }), config, execution), null, publication + ' without a plan is admitted, not committed');
  }
  // The editor adapter declares a branch for every build it sends, and nothing for a read-only job.
  assert.equal(buildAssignment({ requestId: 'acp_build_1', brief: '[dot-build] x', inputs: [], build: true }).publication, 'branch');
  assert.equal(Object.hasOwn(buildAssignment({ requestId: 'acp_read_1', brief: 'x', inputs: [] }), 'publication'), false);
}

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'publish-refusals-')));
const remote = 'https://github.com/example-owner/example-repo.git';
const git = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const executable = (file, body) => fs.writeFileSync(file, '#!' + process.execPath + '\n' + body, { mode: 0o700 });
try {
  process.env.HOME = path.join(root, 'home'); fs.mkdirSync(process.env.HOME);
  const bare = path.join(root, 'remote.git'), work = path.join(root, 'work'), trace = path.join(root, 'trace.log');
  git(root, 'init', '--bare', '-b', 'main', bare);
  git(root, 'init', '-b', 'main', work);
  git(work, 'config', 'user.name', 'Fixture'); git(work, 'config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\ntwo\n');
  git(work, 'add', '.'); git(work, 'commit', '-m', 'base'); git(work, 'remote', 'add', 'origin', bare); git(work, 'push', 'origin', 'main');
  const base = git(work, 'rev-parse', 'HEAD');
  const diffOf = change => { change(); git(work, 'add', '-A'); const d = git(work, 'diff', '--cached', '--binary') + '\n'; git(work, 'reset', '-q', '--hard', base); return Buffer.from(d); };
  const regular = diffOf(() => fs.writeFileSync(path.join(work, 'a.txt'), 'one\nTWO\n'));
  const symlink = diffOf(() => fs.symlinkSync('a.txt', path.join(work, 'link.txt')));
  const gitlink = Buffer.from(`diff --git a/sub b/sub\nnew file mode 160000\nindex 0000000..${base}\n--- /dev/null\n+++ b/sub\n@@ -0,0 +1 @@\n+Subproject commit ${base}\n`);
  // The change and its exact reversal: applied in order, the tree equals the base.
  const reverse = Buffer.from(regular.toString().replace('-two\n+TWO', '-TWO\n+two').replace(/index ([0-9a-f]+)\.\.([0-9a-f]+)/, 'index $2..$1'));
  const noop = Buffer.concat([regular, reverse]);
  git(work, 'remote', 'set-url', 'origin', remote);

  process.env.DALAN_GIT = path.join(root, 'git-stub'); process.env.DALAN_GH = path.join(root, 'gh-stub');
  executable(process.env.DALAN_GIT, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const args=process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['git',...args])+'\\n');
    const r=spawnSync('git',args.map(a=>a===${JSON.stringify(remote)}?${JSON.stringify(bare)}:a),{stdio:'inherit'});process.exit(r.status??1);`);
  executable(process.env.DALAN_GH, `const fs=require('node:fs');const a=process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['gh',...a])+'\\n');
    if(a[0]==='auth') process.exit(0);
    if(a[0]==='repo') console.log('main'); else process.exit(1);`);
  const grantFile = path.join(process.env.HOME, 'materialize.json');
  fs.writeFileSync(grantFile, JSON.stringify({ mode: 'standing', grant: ['org:example-owner'] }), { mode: 0o600 });
  const authority = { relationship_id: 'rel_fixture', ended: false, publish_grant: ['org:example-owner'] };
  const passed = { state: 'passed', checks: [{ check_id: 'unit', state: 'passed' }] };
  const makeRow = (id, patch, { outcome = 'completed', verification = passed, base_sha = base, scope = ['a.txt', 'link.txt', 'sub'], publication = 'branch' } = {}) => ({ request_id: id, status: 'finished', publication_authority: authority,
    assignment: { execution_scope: 'implementation', scope_paths: scope, title: 'Change a', inputs: [{ github_repo: 'example-owner/example-repo', base_sha }] },
    report: { outcome, summary: 'Changed a.txt', created_at: '2026-12-14T10:00:00.000Z', receipt_id: 'receipt_' + id, delegated_result: { ...(publication === null ? {} : { requirements: { publication } }), verification },
      workspace_evidence: { patch_artifact: { artifact_id: 'artifact-' + id, size: patch.length, sha256: createHash('sha256').update(patch).digest('hex') } } } });
  const writes = () => fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').split('\n').filter(l => /^\["git".*"push"|^\["gh","pr","create"/.test(l)).length : 0;
  const publish = (row, patch, extra = {}) => materialize({ id: row.request_id, got: row, dir: work, grantFile, download: async () => patch, recheck: async () => row, ...extra });
  const refusedShape = (value, refusal, label) => {
    assert.equal(value.outcome, REFUSED_BEFORE_WRITE, label + ': outcome'); assert.equal(value.refusal, refusal, label + ': cause');
    assert.equal(value.patch_available, true, label + ': the patch is kept');
  };
  // A refusal returned as a decision.
  const returned = async (row, patch, refusal, extra) => {
    const before = writes(); const result = await publish(row, patch, extra);
    assert.equal(result.published, false); assert.equal(result.reason, refusal); refusedShape(result, refusal, row.request_id);
    assert.equal(writes(), before, row.request_id + ': nothing written');
  };
  // A refusal thrown before a write.
  const thrown = async (row, patch, refusal, pattern, extra) => {
    const before = writes();
    await assert.rejects(publish(row, patch, extra), error => { refusedShape(error, refusal, row.request_id); assert.match(error.message, pattern); return true; });
    assert.equal(writes(), before, row.request_id + ': nothing written');
  };

  // W3-13: a result the worker did not complete is never published, on the standing path or with the owner's --approve.
  await returned(makeRow('refuse_blocked_1', regular, { outcome: 'blocked' }), regular, 'report_not_completed');
  await returned(makeRow('refuse_blocked_2', regular, { outcome: 'blocked' }), regular, 'report_not_completed', { standingOnly: true });
  fs.writeFileSync(grantFile, JSON.stringify({ mode: 'per_pr', grant: ['org:example-owner'] }), { mode: 0o600 });
  await returned(makeRow('refuse_blocked_3', regular, { outcome: 'blocked' }), regular, 'report_not_completed', { approve: true });
  // The preview of a per_pr job names the missing owner check before the owner approves, not after.
  await returned(makeRow('refuse_check_preview_1', regular, { verification: null }), regular, 'check_receipt_absent');
  fs.writeFileSync(grantFile, JSON.stringify({ mode: 'standing', grant: ['org:example-owner'] }), { mode: 0o600 });
  // A failed owner check is the reason given even when a draft was required and none is allowed: the real blocker comes first.
  await returned(makeRow('refuse_check_order_1', regular, { verification: { state: 'failed' } }), regular, 'check_failed', { requireDraft: true });
  // W3-12/-41: no passed owner check, a failed one, and a change outside the job's scope all return the same refusal shape.
  await returned(makeRow('refuse_check_1', regular, { verification: { state: 'failed' } }), regular, 'check_failed');
  await returned(makeRow('refuse_check_2', regular, { verification: null }), regular, 'check_receipt_absent');
  await returned(makeRow('refuse_scope_1', regular, { scope: ['b.txt'] }), regular, 'patch_outside_scope');
  // W3-25: a patch that leaves the base tree unchanged is no_change: no push and no pull request.
  {
    const before = writes();
    await assert.rejects(publish(makeRow('refuse_noop_1', noop), noop), error => error.outcome === 'no_change' && error.refusal === 'no_change' && error.patch_available === true && /changes nothing/.test(error.message));
    assert.equal(writes(), before);
  }
  // W3-26: a symlink or a submodule commit (gitlink) stays a patch, with the missing capability named.
  await thrown(makeRow('refuse_symlink_1', symlink), symlink, 'unsupported_entry:symlink', /cannot publish a symlink entry/);
  await thrown(makeRow('refuse_gitlink_1', gitlink), gitlink, 'unsupported_entry:gitlink', /cannot publish a gitlink entry/);
  // W3-05: a SHA-256 repository and a forge other than GitHub are named shortfalls.
  await thrown(makeRow('refuse_sha256_1', regular, { base_sha: 'a'.repeat(64) }), regular, 'unsupported_object_format', /SHA-256/);
  git(work, 'remote', 'set-url', 'origin', 'https://gitlab.com/example-owner/example-repo.git');
  await thrown(makeRow('refuse_host_1', regular), regular, 'unsupported_host', /GitHub only/);
  // W3-03: a push URL to another owner's copy of the repository is a fork; Dalan never publishes there.
  git(work, 'remote', 'set-url', 'origin', 'https://github.com/someone-else/example-repo.git');
  await thrown(makeRow('refuse_fork_1', regular), regular, 'unsupported_fork', /a fork of example-owner\/example-repo/);
  git(work, 'remote', 'set-url', 'origin', remote);
  // W3-07: a request that needs a draft, on a grant without drafts, is refused before any write.
  await thrown(makeRow('refuse_draft_1', regular, { publication: 'draft' }), regular, 'draft_not_allowed', /needs a draft pull request/, { requireDraft: true });
  // --branch-only on a grant that allows drafts publishes the branch and opens no draft; it cannot be combined with --require-draft.
  fs.writeFileSync(grantFile, JSON.stringify({ mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
  {
    const drafts = () => fs.readFileSync(trace, 'utf8').split('\n').filter(l => l.startsWith('["gh","pr","create"')).length, before = drafts();
    const branchOnly = await publish(makeRow('refuse_branchonly_1', regular, { publication: 'draft' }), regular, { branchOnly: true, routeQualified: () => true });
    assert.equal(branchOnly.published, true); assert.ok(!branchOnly.pr_url); assert.equal(drafts(), before, '--branch-only opens no draft');
  }
  fs.writeFileSync(grantFile, JSON.stringify({ mode: 'standing', grant: ['org:example-owner'] }), { mode: 0o600 });
  {
    const cli = spawnSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'dalan.mjs'), 'materialize', 'refuse_cli_flags_1', '--require-draft', '--branch-only'], { encoding: 'utf8', env: { ...process.env, DALAN_URL: 'http://127.0.0.1:9' } });
    assert.notEqual(cli.status, 0); assert.match(cli.stderr + cli.stdout, /\[--require-draft \| --branch-only\]/, 'the two flags are one choice');
  }
  // W3-09: publish only what the requester declared at admission.
  await returned(makeRow('refuse_intent_1', regular, { publication: null }), regular, 'publication_intent_not_declared');
  assert.match(publicationReasonHelp('publication_intent_not_declared', 'refuse_intent_1'), /dalan submit --publication branch \(or draft\), or with "publication": "branch" \(or "draft"\) in the assignment or the dalan_submit tool/);
  await returned(makeRow('refuse_intent_2', regular, { publication: null }), regular, 'publication_intent_not_declared', { standingOnly: true });
  await returned(makeRow('refuse_intent_3', regular, { publication: 'patch_only' }), regular, 'publication_not_requested');
  await returned(makeRow('refuse_intent_4', regular, { publication: 'branch' }), regular, 'draft_not_requested', { requireDraft: true });
  // A declared draft is a required draft: on a grant without drafts it is refused, not turned into a branch.
  await thrown(makeRow('refuse_intent_5', regular, { publication: 'draft' }), regular, 'draft_not_allowed', /needs a draft pull request/);
  // A declared branch never opens a pull request, even on a grant that allows drafts.
  fs.writeFileSync(grantFile, JSON.stringify({ mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
  {
    const drafts = () => fs.readFileSync(trace, 'utf8').split('\n').filter(l => l.startsWith('["gh","pr","create"')).length, before = drafts();
    const branch = await publish(makeRow('refuse_intent_6', regular, { publication: 'branch' }), regular, { routeQualified: () => true });
    assert.equal(branch.published, true); assert.ok(!branch.pr_url); assert.equal(drafts(), before, 'a declared branch opens no pull request');
  }
  fs.writeFileSync(grantFile, JSON.stringify({ mode: 'standing', grant: ['org:example-owner'] }), { mode: 0o600 });
  // The same work with nothing wrong publishes: the refusals above are the cause, not the fixture.
  const ok = await publish(makeRow('refuse_none_1', regular, { publication: 'branch' }), regular);
  assert.equal(ok.published, true); assert.equal(ok.outcome, undefined);
  console.log('publish refusals: ok');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
