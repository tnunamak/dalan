#!/usr/bin/env node
import {fixtureMaterialize} from './lib/w4-publication-fixture.mjs';
// A change published from a base that moved is the original verified commit, never a rebase (v3:479). Offline: a local bare repository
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
import { installFixturePublisher, ghTargetStub } from './lib/publisher-fixture.mjs';
import { testLedger } from './lib/test-ledger.mjs';
import { bindCheckReceipts } from './lib/check-receipt-fixture.mjs';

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
  const patch = Buffer.from(git(work, 'diff') + '\n');
  git(work,'add','a.txt');const candidateTree=git(work,'write-tree');
  git(work,'reset','HEAD','--','a.txt');git(work,'checkout','--','a.txt');
  git(work, 'remote', 'set-url', 'origin', remote);
  git(root, 'clone', '-q', bare, other);
  const advance = (file, text, message) => { fs.writeFileSync(path.join(other, file), text); git(other, 'add', '.'); git(other, 'commit', '-m', message); git(other, 'push', 'origin', 'main'); return git(other, 'rev-parse', 'HEAD'); };

  process.env.DALAN_GIT = path.join(root, 'git-stub'); process.env.DALAN_GH = path.join(root, 'gh-stub');
  executable(process.env.DALAN_GIT, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const args=process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['git',...args])+'\\n');
    if(args.includes('merge-base')&&fs.existsSync(${JSON.stringify(path.join(root, 'compare-fails'))})) process.exit(128);
    const r=spawnSync('git',args.map(a=>a===${JSON.stringify(remote)}?${JSON.stringify(bare)}:a),{stdio:'inherit',env:{...process.env,...(args.includes(${JSON.stringify(remote)})?{GIT_ALLOW_PROTOCOL:'file'}:{})}});process.exit(r.status??1);`);
  executable(process.env.DALAN_GH, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const a=process.argv.slice(2);${ghTargetStub()}
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['gh',...a])+'\\n');
    if(a[0]==='auth') { console.log('Logged in to github.com account fixture'); process.exit(0); };
    if(a[0]==='repo') console.log('main');
    else if(a[0]==='pr'&&a[1]==='list') {
      // Honest lookup: every pull request created earlier for the asked head, none otherwise.
      const head=a[a.indexOf('--head')+1], made=fs.readFileSync(${JSON.stringify(trace)},'utf8').trim().split('\\n').map(x=>JSON.parse(x)).filter(x=>x[0]==='gh'&&x[1]==='pr'&&x[2]==='create'&&x[x.indexOf('--head')+1]===head);
      for(const _ of made) console.log('https://github.com/example-owner/example-repo/pull/1');
    }
    else if(a[1]==='create') console.log('https://github.com/example-owner/example-repo/pull/'+(1+fs.readFileSync(${JSON.stringify(trace)},'utf8').split('\\n').filter(l=>l.startsWith('["gh","pr","create"')).length));
    else if(a[0]==='api') {
      const created=fs.readFileSync(${JSON.stringify(trace)},'utf8').trim().split('\\n').map(x=>JSON.parse(x)).filter(x=>x[0]==='gh'&&x[2]==='create').at(-1);
      const name=created[created.indexOf('--head')+1], into=created[created.indexOf('--base')+1];
      const sha=spawnSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+name],{encoding:'utf8'}).stdout.trim();
      console.log(['example-owner/example-repo',sha,name,'example-owner/example-repo',into,'open','true'].join(' '));
    } else process.exit(1);`);
  const grantFile = path.join(process.env.HOME, 'materialize.json');
  installFixturePublisher(grantFile);
  fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', audience: 'public', mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
  const authority = { relationship_id: 'rel_fixture', ended: false, publish_grant: ['org:example-owner'] };
  const bridgeVerified = { state: 'passed', checks: [{ check_id: 'unit', state: 'passed' }] };
  // requirements are what admission froze with the job (W3-09, W3-11, W3-37): the declared intent, the branch the work was made on, base_advance.
  // pr_base null is a job that named no branch at submit.
  const makeRow = (id, publication = 'draft', base_advance = 'allow_same_ref', pr_base = 'main') => bindCheckReceipts({ request_id: id, status: 'finished', publication_authority: authority,
    assignment: { execution_scope: 'implementation', scope_paths: ['a.txt'], title: 'Change line five', inputs: [{ github_repo: 'example-owner/example-repo', base_sha: base }] },
    report: { outcome: 'completed', summary: 'Changed a.txt', created_at: '2026-12-14T10:00:00.000Z', receipt_id: 'receipt_' + id, delegated_result: { requirements: { publication, ...(base_advance === null ? {} : { base_advance }), ...(pr_base === null ? {} : { pr_base }) }, verification: bridgeVerified },
      workspace_evidence: { patch_artifact: { artifact_id: 'artifact-test', size: patch.length, sha256: createHash('sha256').update(patch).digest('hex') } } } },{tree:candidateTree});
  const calls = pattern => fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').split('\n').filter(l => l && pattern.test(l)).map(l => JSON.parse(l)) : [];
  const pushes = () => calls(/^\["git".*"push"/).length, drafts = () => calls(/^\["gh","pr","create"/);
  const publish = (row, extra = {}) => fixtureMaterialize({ id: row.request_id, got: row, dir: work, grantFile, download: async () => patch, recheck: async () => row, ledger: testLedger(), ...extra }, patch);
  const remoteBranches = () => git(bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/dalan');
  const nothingPushed = async (promiseOrResult, label) => {
    const before = pushes(), made = drafts().length;
    const result = await promiseOrResult;
    assert.equal(pushes(), before, label + ': no push'); assert.equal(drafts().length, made, label + ': no draft pull request');
    return result;
  };

  const qualified = { routeQualified: () => true };
  // 1. The base is still the tip: published as before, on the job's own base, with no moved-base receipt.
  const same = await publish(makeRow('moved_same_1'), qualified);
  assert.equal(same.published, true); assert.equal(same.base_moved, undefined);
  assert.equal(git(bare, 'rev-parse', same.branch + '^'), base, 'the commit sits on the job\'s base');
  const sameBody = drafts().at(-1)[drafts().at(-1).indexOf('--body') + 1];
  assert.doesNotMatch(sameBody, /Base advanced since verification/);
  assert.match(sameBody, /Dalan verification \(bridge_verified/);
  assert.equal(readPublication(grantFile, 'moved_same_1').base_moved, undefined);

  // 2. allow_same_ref (v3:479): the branch moved, and Dalan publishes the original verified commit, never a rebase, with a receipt
  //    naming both commits. The bridge verdict still belongs to this head, because it is the same commit.
  const tip1 = advance('b.txt', 'b moved\n', 'move b');
  const moved = await publish(makeRow('moved_clean_1'), qualified);
  assert.equal(moved.published, true);
  assert.equal(git(bare, 'rev-parse', moved.branch + '^'), base, 'the parent is still the job\'s base: no rebase');
  assert.equal(git(bare, 'show', moved.branch + ':b.txt'), 'b', 'the tip\'s change is not in the published commit');
  assert.match(git(bare, 'show', moved.branch + ':a.txt'), /line five/, 'the worker\'s change is the commit');
  assert.equal(git(bare, 'rev-parse', moved.branch + '^{tree}'), git(bare, 'rev-parse', same.branch + '^{tree}'), 'the same verified tree as on the unmoved base');
  assert.deepEqual(moved.base_moved, { original_base: base, observed_tip: tip1, commits_behind: 1, branch: 'main' });
  const record = readPublication(grantFile, 'moved_clean_1');
  assert.deepEqual(record.base_moved, moved.base_moved);
  assert.equal(record.verification_current, undefined); assert.equal(record.stale, undefined);
  assert.equal(record.head_sha, moved.verified_head_sha);
  const body = drafts().at(-1)[drafts().at(-1).indexOf('--body') + 1];
  assert.match(body, new RegExp('Base advanced since verification: this is the original verified commit, made on `' + base.slice(0, 12) + '`; `main` was at `' + tip1.slice(0, 12) + '`, 1 commit later'));
  assert.match(body, /It was not rebased/);
  assert.match(body, /Dalan verification \(bridge_verified/, 'the verdict is about this exact head');
  assert.equal(verificationEvidence(makeRow('moved_clean_1'), { forge: { reason: 'forge_ci_none' }, publication: record }).label, 'bridge_verified');

  // 2b. A job an earlier version already published under the old name `dalan/ID` is never given a second branch or pull request.
  git(bare, 'update-ref', 'refs/heads/dalan/moved_legacy_1', tip1);
  await nothingPushed(assert.rejects(publish(makeRow('moved_legacy_1'), qualified), /from an earlier publication of this job/), 'legacy branch');

  // 3. The tip changed the very lines the patch changes: still the original commit, never merged with the tip.
  const tip2 = advance('a.txt', lines(10).replace('line 5\n', 'line 5 upstream\n'), 'edit line five');
  const clash = await publish(makeRow('moved_clash_1'), qualified);
  assert.equal(clash.published, true);
  assert.equal(git(bare, 'rev-parse', clash.branch + '^'), base);
  assert.doesNotMatch(git(bare, 'show', clash.branch + ':a.txt'), /upstream/);
  assert.equal(clash.base_moved.observed_tip, tip2); assert.equal(clash.base_moved.commits_behind, 2);
  assert.equal(git(work, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length, 1, 'the private worktree is gone');

  // 3b. Continuity that cannot be established is not continuity (v3:479 "unverified continuity always refuses"): when git cannot say
  //     whether the job's base is part of the moved branch, nothing is pushed under any base_advance that allows a push.
  fs.writeFileSync(path.join(root, 'compare-fails'), '');
  await nothingPushed(assert.rejects(publish(makeRow('moved_unverified_1'), qualified), /could not compare the job's base commit/), 'continuity not verifiable');
  fs.unlinkSync(path.join(root, 'compare-fails'));

  // 4. archive_only: the branch only, never a draft, recorded stale; a request that needs a draft is refused before any write.
  const archive = qualified;
  const draftsBefore = drafts().length;
  const archived = await publish(makeRow('moved_archive_1', 'branch', 'archive_only'), archive);
  assert.equal(archived.published, true); assert.equal(archived.stale, true); assert.ok(!archived.pr_url, 'no pull request');
  assert.equal(drafts().length, draftsBefore, 'archive_only opens no draft');
  const logged = fs.readFileSync(path.join(path.dirname(grantFile), 'materialize-audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(r => r.request_id === 'moved_archive_1');
  assert.equal(logged.at(-1).stale, true, 'the record marks the archived branch stale');
  await nothingPushed(assert.rejects(publish(makeRow('moved_archive_draft_1', 'draft', 'archive_only'), { ...archive, requireDraft: true }),
    error => error.local_code === 'base_moved_archive_only'), 'archive_only with a required draft');

  // 5. The owner chose to refuse a moved base: refused before any push, with the choice named.
  await nothingPushed(assert.rejects(publish(makeRow('moved_refuse_1', 'draft', 'refuse'), qualified),
    error => error.local_code === 'base_moved_refused' && error.base_moved.commits_behind === 2 && /base_advance is "refuse"/.test(error.message)), 'refuse policy');
  await assert.rejects(publish(makeRow('moved_policy_bad_1', 'draft', 'rebase_always'), qualified), /base_advance must be/);
  // W3-37: base_advance is the value frozen with the job, and nothing else. An option an entry point might still pass, or an edit of
  // steward.json after admission, has no effect on a job admitted with allow_same_ref; a job with none (admitted before it was
  // frozen) takes the conservative `refuse`.
  const byFrozen = await publish(makeRow('moved_default_1'), { ...qualified, baseAdvanceFor: () => 'refuse' });
  assert.equal(byFrozen.published, true); assert.equal(git(bare, 'rev-parse', byFrozen.branch + '^'), base);
  await nothingPushed(assert.rejects(publish(makeRow('moved_legacy_unbound_1', 'draft', null), { ...qualified, baseAdvanceFor: () => 'allow_same_ref' }),
    error => error.local_code === 'base_moved_refused'), 'a job with no frozen base_advance');
  // W3-11: the pull request goes into the branch the requester named at submit (frozen as pr_base); --base overrides it on the CLI
  // only, the steward's pr_base is the default for a job that names none, and the pinned base must still be part of the branch.
  git(other, 'push', 'origin', 'HEAD:refs/heads/release');
  const intoRelease = await publish(makeRow('moved_named_1', 'draft', 'allow_same_ref', 'release'), { ...qualified, defaultPrBase: 'main' });
  assert.equal(intoRelease.target_base, 'release'); assert.equal(drafts().at(-1)[drafts().at(-1).indexOf('--base') + 1], 'release');
  const overridden = await publish(makeRow('moved_named_2', 'draft', 'allow_same_ref', 'release'), { ...qualified, prBase: 'main' });
  assert.equal(overridden.target_base, 'main');
  const stewardDefault = await publish(makeRow('moved_named_3', 'draft', 'allow_same_ref', null), { ...qualified, defaultPrBase: 'release' });
  assert.equal(stewardDefault.reason, 'publication_binding_unavailable');
  const frozenProject=makeRow('moved_frozen_project','draft','allow_same_ref',null);
  frozenProject.report.delegated_result.requirements.owner_pr_base='release';
  assert.equal((await publish(frozenProject,{...qualified,defaultPrBase:'main'})).target_base,'release');
  // M-048 (v3:577): no branch named anywhere is no binding. The repository default branch is never read; nothing is pushed.
  const noneNamed = await nothingPushed(publish(makeRow('moved_named_4', 'draft', 'allow_same_ref', null), qualified), 'no branch named');
  assert.equal(noneNamed.published, false); assert.equal(noneNamed.reason, 'publication_binding_unavailable');
  git(other, 'push', 'origin', base + ':refs/heads/older'); git(other, 'checkout', '-q', '--orphan', 'unrelated'); git(other, 'rm', '-rfq', '.');
  fs.writeFileSync(path.join(other, 'a.txt'), 'x\n'); git(other, 'add', '.'); git(other, 'commit', '-m', 'unrelated root'); git(other, 'push', 'origin', 'unrelated:refs/heads/unrelated'); git(other, 'checkout', '-q', 'main');
  await nothingPushed(assert.rejects(publish(makeRow('moved_named_5', 'draft', 'allow_same_ref', 'unrelated'), qualified), error => error.local_code === 'base_not_on_pr_base'), 'a named branch that does not hold the base');
  const branchesBefore = remoteBranches();

  // 6. The base is no longer on the branch (it was rewritten): refused, never published on unrelated history.
  git(other, 'checkout', '-q', '--orphan', 'rewritten'); git(other, 'rm', '-rfq', '.');
  fs.writeFileSync(path.join(other, 'a.txt'), lines(10)); git(other, 'add', '.'); git(other, 'commit', '-m', 'rewritten root'); git(other, 'push', '--force', 'origin', 'rewritten:main');
  await nothingPushed(assert.rejects(publish(makeRow('moved_rewritten_1')), error => error.local_code === 'base_not_on_pr_base'), 'rewritten base');
  assert.equal(remoteBranches(), branchesBefore, 'a rewritten base creates no branch');
  // The owner's choice lives in steward.json per repository and nowhere else; an unknown word is refused with its fix.
  const doc = value => ({ schema_version: 1, publish_since: '2026-12-14T00:00:00Z', repos: { 'example-owner/example-repo': { clone: '/home/x/repo', publish: true, ...value } } });
  assert.equal(baseAdvanceOf(validateStewardPolicy(doc({ base_advance: 'refuse' })))('Example-Owner/example-repo'), 'refuse');
  assert.equal(baseAdvanceOf(validateStewardPolicy(doc({})))('example-owner/example-repo'), undefined);
  assert.equal(baseAdvanceOf(null)('example-owner/example-repo'), undefined);
  assert.equal(baseAdvanceOf(validateStewardPolicy(doc({ base_advance: 'archive_only' })))('example-owner/example-repo'), 'archive_only');
  assert.throws(() => validateStewardPolicy(doc({ base_advance: 'rebase' })), error => error.field === 'repos.example-owner/example-repo.base_advance' && /Fix:/.test(error.message));
  console.log('publish moved base: ok');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
