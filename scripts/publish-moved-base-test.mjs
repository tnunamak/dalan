#!/usr/bin/env node
// A change published from a base that moved is checked against the branch's current tip first. Offline: a local bare repository
// stands in for GitHub (a git wrapper maps the GitHub push URL to it) and a fake gh records every call.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { materialize } from '../src/patch-apply.mjs';
import { readPublication, verificationEvidence } from '../src/forge-verification.mjs';
import { validateStewardPolicy } from '../src/steward-policy.mjs';
import { baseAdvanceOf } from '../src/steward-cli.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'publish-moved-')));
const remote = 'https://github.com/example-owner/example-repo.git';
const git = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const executable = (file, body) => fs.writeFileSync(file, '#!' + process.execPath + '\n' + body, { mode: 0o700 });
const lines = n => Array.from({ length: n }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n';
try {
  process.env.HOME = path.join(root, 'home'); fs.mkdirSync(process.env.HOME);
  const bare = path.join(root, 'remote.git'), work = path.join(root, 'work'), other = path.join(root, 'other'), trace = path.join(root, 'trace.log');
  git(root, 'init', '--bare', '-b', 'main', bare);
  git(root, 'init', '-b', 'main', work);
  git(work, 'config', 'user.name', 'Fixture'); git(work, 'config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(work, 'a.txt'), lines(10)); fs.writeFileSync(path.join(work, 'b.txt'), 'b\n');
  git(work, 'add', '.'); git(work, 'commit', '-m', 'base'); git(work, 'remote', 'add', 'origin', bare); git(work, 'push', 'origin', 'main');
  const base = git(work, 'rev-parse', 'HEAD');
  // The worker changed line 5 of a.txt on that base.
  fs.writeFileSync(path.join(work, 'a.txt'), lines(10).replace('line 5\n', 'line five\n'));
  const patch = Buffer.from(git(work, 'diff') + '\n'); git(work, 'checkout', '--', 'a.txt');
  git(work, 'remote', 'set-url', 'origin', remote);
  git(root, 'clone', '-q', bare, other);
  const advance = (file, text, message) => { fs.writeFileSync(path.join(other, file), text); git(other, 'add', '.'); git(other, 'commit', '-m', message); git(other, 'push', 'origin', 'main'); return git(other, 'rev-parse', 'HEAD'); };

  process.env.DALAN_GIT = path.join(root, 'git-stub'); process.env.DALAN_GH = path.join(root, 'gh-stub');
  executable(process.env.DALAN_GIT, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const args=process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['git',...args])+'\\n');
    const r=spawnSync('git',args.map(a=>a===${JSON.stringify(remote)}?${JSON.stringify(bare)}:a),{stdio:'inherit'});process.exit(r.status??1);`);
  executable(process.env.DALAN_GH, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const a=process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['gh',...a])+'\\n');
    if(a[0]==='auth') process.exit(0);
    if(a[0]==='repo') console.log('main');
    else if(a[1]==='create') console.log('https://github.com/example-owner/example-repo/pull/'+(1+fs.readFileSync(${JSON.stringify(trace)},'utf8').split('\\n').filter(l=>l.startsWith('["gh","pr","create"')).length));
    else if(a[0]==='api') {
      const created=fs.readFileSync(${JSON.stringify(trace)},'utf8').trim().split('\\n').map(x=>JSON.parse(x)).filter(x=>x[0]==='gh'&&x[2]==='create').at(-1);
      const name=created[created.indexOf('--head')+1];
      const sha=spawnSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+name],{encoding:'utf8'}).stdout.trim();
      console.log(['example-owner/example-repo',sha,name,'example-owner/example-repo','main','open','true'].join(' '));
    } else process.exit(1);`);
  const grantFile = path.join(process.env.HOME, 'materialize.json');
  fs.writeFileSync(grantFile, JSON.stringify({ mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
  const authority = { relationship_id: 'rel_fixture', ended: false, publish_grant: ['org:example-owner'] };
  const bridgeVerified = { state: 'passed', checks: [{ check_id: 'unit', state: 'passed' }] };
  const makeRow = id => ({ request_id: id, status: 'finished', publication_authority: authority,
    assignment: { execution_scope: 'implementation', scope_paths: ['a.txt'], title: 'Change line five', inputs: [{ github_repo: 'example-owner/example-repo', base_sha: base }] },
    report: { outcome: 'completed', summary: 'Changed a.txt', created_at: '2026-12-14T10:00:00.000Z', receipt_id: 'receipt_' + id, delegated_result: { verification: bridgeVerified },
      workspace_evidence: { patch_artifact: { artifact_id: 'artifact-test', size: patch.length, sha256: createHash('sha256').update(patch).digest('hex') } } } });
  const calls = pattern => fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').split('\n').filter(l => l && pattern.test(l)).map(l => JSON.parse(l)) : [];
  const pushes = () => calls(/^\["git".*"push"/).length, drafts = () => calls(/^\["gh","pr","create"/);
  const publish = (row, extra = {}) => materialize({ id: row.request_id, got: row, dir: work, grantFile, download: async () => patch, recheck: async () => row, fetchBase: true, ...extra });
  const remoteBranches = () => git(bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/dalan');
  const nothingPushed = async (promiseOrResult, label) => {
    const before = pushes(), made = drafts().length;
    const result = await promiseOrResult;
    assert.equal(pushes(), before, label + ': no push'); assert.equal(drafts().length, made, label + ': no draft pull request');
    return result;
  };

  // 1. The base is still the tip: published as before, on the job's own base, with no moved-base line.
  const same = await publish(makeRow('moved_same_1'));
  assert.equal(same.published, true); assert.equal(same.base_moved, undefined);
  assert.equal(git(bare, 'rev-parse', same.branch + '^'), base, 'the commit sits on the job\'s base');
  const sameBody = drafts().at(-1)[drafts().at(-1).indexOf('--body') + 1];
  assert.doesNotMatch(sameBody, /commits? behind/);
  assert.match(sameBody, /Dalan verification \(bridge_verified/);
  assert.equal(readPublication(grantFile, 'moved_same_1').verification_current, undefined);

  // 2. The branch moved on a file the patch does not touch: published rebased on the current tip, both bases recorded, and the
  //    verification of the original candidate is not current for this head.
  const tip1 = advance('b.txt', 'b moved\n', 'move b');
  const moved = await publish(makeRow('moved_clean_1'));
  assert.equal(moved.published, true);
  assert.equal(git(bare, 'rev-parse', moved.branch + '^'), tip1, 'the commit\'s parent is the current tip');
  assert.equal(git(bare, 'show', moved.branch + ':b.txt'), 'b moved', 'the tip\'s own change is kept');
  assert.match(git(bare, 'show', moved.branch + ':a.txt'), /line five/, 'the worker\'s change is applied');
  assert.deepEqual(moved.base_moved, { original_base: base, observed_tip: tip1, commits_behind: 1, branch: 'main' });
  const record = readPublication(grantFile, 'moved_clean_1');
  assert.deepEqual(record.base_moved, moved.base_moved);
  assert.equal(record.verification_current, false);
  assert.equal(record.head_sha, moved.verified_head_sha);
  const body = drafts().at(-1)[drafts().at(-1).indexOf('--body') + 1];
  assert.match(body, new RegExp('Made on `' + base.slice(0, 12) + '`, 1 commit behind `main`; rebased cleanly; the checks on this pull request are the only checks of the current base'));
  assert.match(body, /Checks must run on this head/);
  assert.doesNotMatch(body, /Dalan verification \(bridge_verified/, 'the old verification is not claimed for the new head');
  const view = verificationEvidence(makeRow('moved_clean_1'), { forge: { reason: 'forge_ci_none' }, publication: record });
  assert.equal(view.label, 'not_run'); assert.ok(view.reasons.some(r => r.reason === 'checks_must_run_on_this_head'));
  assert.equal(verificationEvidence(makeRow('moved_clean_1'), { forge: { reason: 'forge_ci_none' } }).label, 'bridge_verified', 'without a moved base the bridge verdict stands');

  // 2b. A job an earlier version already published under the old name `dalan/ID` is never given a second branch or pull request.
  git(bare, 'update-ref', 'refs/heads/dalan/moved_legacy_1', tip1);
  await nothingPushed(assert.rejects(publish(makeRow('moved_legacy_1')), /from an earlier publication of this job/), 'legacy branch');

  // 3. The tip changed the patch's own context: a plain apply fails, a three-way merge of the same patch is clean.
  const tip2 = advance('a.txt', lines(10).replace('line 3\n', 'line three\n'), 'edit line three');
  const merged = await publish(makeRow('moved_threeway_1'));
  assert.equal(merged.published, true);
  const mergedText = git(bare, 'show', merged.branch + ':a.txt');
  assert.match(mergedText, /line three/); assert.match(mergedText, /line five/);
  assert.equal(git(bare, 'rev-parse', merged.branch + '^'), tip2);
  assert.equal(merged.base_moved.commits_behind, 2);

  // 4. The tip changed the very lines the patch changes: nothing is pushed, and the result says what to do.
  advance('a.txt', lines(10).replace('line 3\n', 'line three\n').replace('line 5\n', 'line 5 upstream\n'), 'edit line five');
  const branchesBefore = remoteBranches();
  const conflict = await nothingPushed(publish(makeRow('moved_conflict_1')), 'conflict');
  assert.equal(conflict.published, false); assert.equal(conflict.reason, 'base_moved_conflict'); assert.equal(conflict.decision.reason, 'base_moved_conflict');
  assert.equal(conflict.decision.push, false); assert.equal(conflict.pr_url, undefined);
  assert.equal(remoteBranches(), branchesBefore, 'no branch was created');
  assert.equal(readPublication(grantFile, 'moved_conflict_1'), null, 'nothing is recorded as published');
  const { publicationReasonHelp } = await import('../src/patch-apply.mjs');
  assert.match(publicationReasonHelp('base_moved_conflict', 'moved_conflict_1'), /no longer applies[\s\S]*Fix: .*dalan apply moved_conflict_1/);
  assert.equal(git(work, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length, 1, 'the private worktree is gone');

  // 5. The owner chose to refuse a moved base: refused before any push, with the choice named.
  await nothingPushed(assert.rejects(publish(makeRow('moved_refuse_1'), { baseAdvanceFor: repo => (repo === 'example-owner/example-repo' ? 'refuse' : undefined) }),
    error => error.local_code === 'base_moved_refused' && error.base_moved.commits_behind === 3 && /base_advance is "refuse"/.test(error.message)), 'refuse policy');
  await assert.rejects(publish(makeRow('moved_policy_bad_1'), { baseAdvanceFor: () => 'rebase_always' }), /base_advance must be/);
  // No choice made means the default (rebase when clean), not a refusal.
  assert.equal((await publish(makeRow('moved_default_1'), { baseAdvanceFor: () => undefined })).reason, 'base_moved_conflict');

  // 6. The base is no longer on the branch (it was rewritten): refused, never published on unrelated history.
  git(other, 'checkout', '-q', '--orphan', 'rewritten'); git(other, 'rm', '-rfq', '.');
  fs.writeFileSync(path.join(other, 'a.txt'), lines(10)); git(other, 'add', '.'); git(other, 'commit', '-m', 'rewritten root'); git(other, 'push', '--force', 'origin', 'rewritten:main');
  await nothingPushed(assert.rejects(publish(makeRow('moved_rewritten_1')), error => error.local_code === 'base_not_on_pr_base'), 'rewritten base');
  assert.equal(remoteBranches(), branchesBefore, 'a rewritten base creates no branch either');
  // The owner's choice lives in steward.json per repository and nowhere else; an unknown word is refused with its fix.
  const doc = value => ({ schema_version: 1, publish_since: '2026-12-14T00:00:00Z', repos: { 'example-owner/example-repo': { clone: '/home/x/repo', publish: true, ...value } } });
  assert.equal(baseAdvanceOf(validateStewardPolicy(doc({ base_advance: 'refuse' })))('Example-Owner/example-repo'), 'refuse');
  assert.equal(baseAdvanceOf(validateStewardPolicy(doc({})))('example-owner/example-repo'), undefined);
  assert.equal(baseAdvanceOf(null)('example-owner/example-repo'), undefined);
  assert.throws(() => validateStewardPolicy(doc({ base_advance: 'archive_only' })), error => error.field === 'repos.example-owner/example-repo.base_advance' && /Fix:/.test(error.message));
  console.log('publish moved base: ok');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
