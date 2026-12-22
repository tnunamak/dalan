#!/usr/bin/env node
import {fixtureMaterialize} from './lib/w4-publication-fixture.mjs';
// Publishing from any client: every refusal names its fix, and the MCP tool previews by default and never approves.
// Offline: a local bare remote stands in for GitHub, a fake gh answers every call, a fake ssh resolves host aliases.
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { materialize, materializeDecision, publicationReasonHelp } from '../src/patch-apply.mjs';
import { callTool, TOOLS } from '../src/mcp-stdio.mjs';
import { testLedger } from './lib/test-ledger.mjs';
import { installFixturePublisher, ghTargetStub } from './lib/publisher-fixture.mjs';
import { bindCheckReceipts } from './lib/check-receipt-fixture.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'publish-any-client-')));
const saved = { ...process.env };
const repoName = 'example-owner/example-repo';
const remote = 'https://github.com/' + repoName + '.git';
const git = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const executable = (file, body) => fs.writeFileSync(file, '#!' + process.execPath + '\n' + body, { mode: 0o700 });
const reject = async (promise, code, ...texts) => {
  const error = await promise.then(() => assert.fail('expected a refusal'), e => e);
  assert.equal(error.local_code, code, error.message);
  for (const text of texts) assert.ok(`${error.message}\n${(error.fix ?? []).join('\n')}`.includes(text), `${code}: missing "${text}" in ${error.message} / ${error.fix}`);
  return error;
};

try {
  process.env.HOME = path.join(root, 'home'); fs.mkdirSync(process.env.HOME);
  process.env.TMPDIR = path.join(root, 'scratch'); fs.mkdirSync(process.env.TMPDIR);
  for (const key of Object.keys(process.env)) if (/^GIT_(AUTHOR|COMMITTER|CONFIG)/.test(key)) delete process.env[key];
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  const bare = path.join(root, 'remote.git'), work = path.join(root, 'work');
  git(root, 'init', '--bare', bare); git(root, 'init', '-b', 'main', work);
  git(work, 'config', 'user.name', 'Fixture'); git(work, 'config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(work, 'a.txt'), 'before\n'); git(work, 'add', '.'); git(work, 'commit', '-m', 'base');
  git(work, 'remote', 'add', 'origin', bare); git(work, 'push', 'origin', 'main');
  const base = git(work, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(work, 'a.txt'), 'after\n');
  const patch = Buffer.from(git(work, 'diff') + '\n');
  git(work,'add','a.txt');const candidateTree=git(work,'write-tree');
  git(work,'reset','HEAD','--','a.txt');git(work,'checkout','--','a.txt');
  git(work, 'remote', 'set-url', 'origin', remote);

  // git rewrites the GitHub URL to the bare remote; a marker file makes the push fail with git's own words.
  process.env.DALAN_GIT = path.join(root, 'git-stub'); process.env.DALAN_GH = path.join(root, 'gh-stub'); process.env.DALAN_SSH = path.join(root, 'ssh-stub');
  const aliasHost = path.join(root, 'alias-host');
  executable(process.env.DALAN_GIT, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const args=process.argv.slice(2);
    const urls=[${JSON.stringify(remote)},'git@work-gh:example-owner/example-repo.git'];
    if(args.includes('push')&&fs.existsSync(${JSON.stringify(path.join(root, 'push-denied'))})) {
      console.error('remote: Permission to example-owner/example-repo.git denied to bot.\\nfatal: unable to access with token '+${JSON.stringify('ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8')});process.exit(1);
    }
    const r=spawnSync('git',args.map(a=>urls.includes(a)?${JSON.stringify(bare)}:a),{stdio:'inherit',env:{...process.env,...(args.some(a=>urls.includes(a))?{GIT_ALLOW_PROTOCOL:'file'}:{})}});process.exit(r.status??1);`);
  executable(process.env.DALAN_SSH, `const fs=require('node:fs');
    const alias=process.argv.at(-1);
    console.log('hostname '+(alias!=='work-gh'?alias:fs.existsSync(${JSON.stringify(aliasHost)})?fs.readFileSync(${JSON.stringify(aliasHost)},'utf8'):'github.com'));`);
  executable(process.env.DALAN_GH, `const fs=require('node:fs'),{execFileSync}=require('node:child_process');const a=process.argv.slice(2);${ghTargetStub()}
    if(a[0]==='auth') { if(fs.existsSync(${JSON.stringify(path.join(root, 'signed-out'))})) { console.error('You are not logged into any GitHub hosts. To log in, run: gh auth login'); process.exit(1); } console.log('Logged in to github.com account fixture'); process.exit(0); }
    if(a[0]==='repo') console.log('main');
    else if(a[1]==='create') { fs.writeFileSync(${JSON.stringify(path.join(root, 'pull'))},a[a.indexOf('--head')+1]); console.log('https://github.com/example-owner/example-repo/pull/1'); }
    else if(a[1]==='list') { const made=${JSON.stringify(path.join(root, 'pull'))}; if(fs.existsSync(made)&&fs.readFileSync(made,'utf8')===a[a.indexOf('--head')+1]) console.log('https://github.com/example-owner/example-repo/pull/1'); }
    else if(a[0]==='api') {
      const head=fs.readFileSync(${JSON.stringify(path.join(root, 'pull'))},'utf8');
      const sha=execFileSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+head],{encoding:'utf8'}).trim();
      console.log(['example-owner/example-repo',sha,head,'example-owner/example-repo','main','open','true'].join(' '));
    } else process.exit(1);`);

  const grantFile = path.join(process.env.HOME, 'materialize.json');
  installFixturePublisher(grantFile, [repoName]);
  fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', audience: 'public', mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
  const authority = { relationship_id: 'rel_fixture', ended: false, publish_grant: ['org:example-owner'] };
  const exactChecks=value=>bindCheckReceipts(value,{tree:candidateTree});
  const row = id => exactChecks({ request_id: id, status: 'finished', publication_authority: authority,
    assignment: { execution_scope: 'implementation', scope_paths: ['a.txt'], title: 'Change a', inputs: [{ github_repo: repoName, base_sha: base }] },
    report: { delegated_result: { requirements:{publication:'draft',pr_base:'main'}, verification: { state: 'passed', checks: [{ check_id: 'unit', state: 'passed' }] } }, outcome: 'completed', summary: 'Changed a.txt', created_at: '2026-12-14T00:00:00.000Z', receipt_id: 'receipt_fixture', workspace_evidence: { patch_artifact: { artifact_id: 'artifact-test', size: patch.length, sha256: createHash('sha256').update(patch).digest('hex') } } } });
  const publish = (id, dir = work, ledger = testLedger()) => { const got = row(id); return fixtureMaterialize({ id, got, dir, grantFile, download: async () => patch, recheck: async () => got, ledger }, patch); };

  // gh is not installed, then not signed in.
  const realGh = process.env.DALAN_GH;
  process.env.DALAN_GH = path.join(root, 'no-such-gh');
  await reject(publish('anyclient_ghmissing'), 'gh_missing', 'https://cli.github.com', 'gh auth login');
  process.env.DALAN_GH = realGh;
  fs.writeFileSync(path.join(root, 'signed-out'), '');
  await reject(publish('anyclient_signedout'), 'gh_not_signed_in', 'not logged into any GitHub hosts', 'gh auth login --insecure-storage --with-token');
  fs.unlinkSync(path.join(root, 'signed-out'));

  // No matching push URL: name the repo and the remotes, and give the exact command.
  git(work, 'remote', 'set-url', 'origin', 'https://github.com/someone-else/other.git');
  await reject(publish('anyclient_mismatch'), 'no_push_remote', 'materialize requires one matching GitHub push URL', repoName,
    'origin (1 literal URL)', 'git -C ' + work + ' remote set-url --push origin git@github.com:' + repoName + '.git');
  git(work, 'remote', 'remove', 'origin');
  await reject(publish('anyclient_noremote'), 'no_push_remote', 'remotes found: none', 'git -C ' + work + ' remote add origin git@github.com:' + repoName + '.git');
  // Another forge is refused for what it is.
  git(work, 'remote', 'add', 'origin', 'git@gitlab.example.org:example-owner/example-repo.git');
  await reject(publish('anyclient_gitlab'), 'forge_unsupported', 'Dalan publishes to GitHub only', 'dalan apply anyclient_gitlab --dir ' + work, 'push it yourself');
  // Checkout aliases are not publication identity, even when local SSH would resolve them.
  git(work, 'remote', 'set-url', 'origin', 'git@work-gh:example-owner/example-repo.git');
  fs.writeFileSync(aliasHost, 'example.org');
  await reject(publish('anyclient_alias_other'), 'no_push_remote', 'remote set-url --push origin');
  process.env.DALAN_SSH = path.join(root, 'no-such-ssh');
  await reject(publish('anyclient_alias_nossh'), 'no_push_remote', 'remote set-url --push origin');
  process.env.DALAN_SSH = path.join(root, 'ssh-stub');
  fs.unlinkSync(aliasHost);
  await reject(publish('anyclient_alias_unproven'), 'no_push_remote', 'remote set-url --push origin');
  git(work,'remote','set-url','origin',remote);

  // The checkout's own git identity is never used (W3 F2); the refusal for an unusable publisher identity is tested in apply-test.mjs.
  assert.equal(git(root, '--git-dir=' + bare, 'for-each-ref', 'refs/heads/dalan'), '', 'no refusal pushed a branch');

  // A failed git or gh command says what it said, redacted and bounded.
  fs.writeFileSync(path.join(root, 'push-denied'), '');
  const denied = await publish('anyclient_pushdenied').then(() => assert.fail('expected a failed push'), e => e);
  assert.match(denied.message, /create scoped remote branch failed \(exit 1\): remote: Permission to example-owner\/example-repo\.git denied to bot\./);
  assert.doesNotMatch(denied.message, /ghp_a1B2/);
  assert.ok(denied.message.length < 900);
  fs.unlinkSync(path.join(root, 'push-denied'));

  // The literal repository hint allows the exact fake publication path.
  const sharedLedger = testLedger();
  const done = await publish('anyclient_alias_ok', work, sharedLedger);
  assert.equal(done.published, true); assert.match(done.pr_url, /\/pull\/1$/);
  // One audit line with the sealed patch digest and the draft; a second call returns the same draft and adds no line.
  const auditFile = path.join(path.dirname(grantFile), 'materialize-audit.jsonl');
  const lines = () => fs.readFileSync(auditFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines().map(({ request_id, repo, patch_sha256, pr_url }) => ({ request_id, repo, patch_sha256, pr_url })),
    [{ request_id: 'anyclient_alias_ok', repo: repoName, patch_sha256: createHash('sha256').update(patch).digest('hex'), pr_url: done.pr_url }]);
  assert.equal(fs.statSync(auditFile).mode & 0o777, 0o600);
  // A replay is recognised by the Store that holds the draft (r091-wide-draft-login-mutants); a Store that never held it adopts nothing.
  const unheld = await publish('anyclient_alias_ok').then(() => assert.fail('a pull request with no matching Store draft is not adopted'), e => e);
  assert.equal(unheld.local_code, 'draft_route_unfenced');
  const again = await publish('anyclient_alias_ok', work, sharedLedger);
  assert.equal(again.pr_url, done.pr_url, 'a second publish returns the first draft');
  assert.equal(lines().length, 1, 'a replay adds no audit line');

  // Every refusal reason the decision can return carries a meaning and a fix.
  const owner = { policy_revision: 'fixture-1', audience: 'public', mode: 'per_pr', grant: ['repo:' + repoName] };
  const reasons = new Set([
    materializeDecision(owner, repoName, 'anyclient_reason', authority).reason,
    materializeDecision(null, repoName, 'anyclient_reason', authority).reason,
    materializeDecision(owner, repoName, 'anyclient_reason', null).reason,
    materializeDecision(owner, repoName, 'anyclient_reason', { ...authority, ended: true }).reason,
    materializeDecision(owner, repoName, 'anyclient_reason', { ...authority, publish_restriction: 'attachment_standing_publication_forbidden' }).reason,
    materializeDecision(owner, repoName, 'anyclient_reason', { ...authority, publish_restriction: 'attachment_lineage_unverified' }).reason,
    'patch_outside_scope', 'report_not_completed',
  ]);
  assert.deepEqual([...reasons].sort(), ['attachment_lineage_unverified', 'attachment_standing_publication_forbidden', 'no_standing_grant', 'no_work_grant',
    'patch_outside_scope', 'per_pr_approval_required', 'relationship_ended', 'report_not_completed']);
  for (const reason of reasons) assert.match(publicationReasonHelp(reason, 'anyclient_reason', '/clone'), /\. Fix: \S/, reason);
  assert.match(publicationReasonHelp('per_pr_approval_required', 'anyclient_reason', '/clone'), /dalan materialize anyclient_reason --dir \/clone --approve/);
  assert.equal(publicationReasonHelp('standing_grant', 'anyclient_reason'), '');

  // MCP: dalan_publish previews by default and never sends --approve.
  assert.ok(TOOLS.some(tool => tool.name === 'dalan_publish'));
  const original = childProcess.spawn, seen = [];
  let decision, branchOnly = false;
  childProcess.spawn = (_file, argv) => {
    const child = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { end() { queueMicrotask(() => {
      const [, command, id, ...flags] = argv; seen.push([command, id, ...flags]);
      const body = { request_id: id, repo: repoName, base_sha: base, files: ['a.txt'], decision, ...(branchOnly ? { publication: 'branch' } : {}), ...(decision.push && !flags.includes('--dry-run') ? (branchOnly ? { branch: decision.branch, verified_head_sha: 'a'.repeat(40), draft_refused: true, stale: false, owner_narrowing: 'fixture-narrowing' } : { pr_url: 'https://github.com/' + repoName + '/pull/7', branch: decision.branch }) : {}) };
      child.stdout.emit('data', JSON.stringify(body) + '\n'); child.emit('close', 0, null);
    }); } });
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    return child;
  };
  syncBuiltinESMExports();
  try {
    const id = 'anyclient_mcp_1', dir = '/home/me/code/example repo';
    decision = { push: true, draft_pr: true, needs_approval: false, branch: 'dalan/' + id, reason: 'standing_grant' };
    let reply = await callTool('dalan_publish', { request_id: id, dir });
    assert.deepEqual(seen.at(-1).slice(0, 4), ['materialize', id, '--dir', dir]);
    assert.ok(seen.at(-1).includes('--dry-run'), 'omitting dry_run previews');
    assert.equal(reply.isError, undefined); assert.equal(reply.structuredContent.dry_run, true); assert.equal(reply.structuredContent.pr_url, undefined);
    assert.match(reply.structuredContent.next, /open the draft pull request/);
    reply = await callTool('dalan_publish', { request_id: id, dir, dry_run: false });
    assert.ok(!seen.at(-1).includes('--dry-run')); assert.equal(reply.structuredContent.pr_url, 'https://github.com/' + repoName + '/pull/7');
    // Branch-only publication: no PR, but the verified head is success (M-034), and the
    // dry run must not promise a draft for a branch job (M-301).
    branchOnly = true;
    decision = { push: true, draft_pr: false, needs_approval: false, branch: 'dalan/' + id, reason: 'standing_grant' };
    reply = await callTool('dalan_publish', { request_id: id, dir });
    assert.equal(reply.isError, undefined); assert.match(reply.structuredContent.next, /publish the branch/);
    assert.doesNotMatch(reply.structuredContent.next, /draft pull request/);
    reply = await callTool('dalan_publish', { request_id: id, dir, dry_run: false });
    assert.equal(reply.isError, undefined, 'branch-only publication is not reported as Not published');
    assert.equal(reply.structuredContent.pr_url, undefined);
    assert.equal(reply.structuredContent.branch, 'dalan/' + id);
    assert.equal(reply.structuredContent.verified_head_sha, 'a'.repeat(40));
    assert.equal(reply.structuredContent.draft_refused, true);
    assert.equal(reply.structuredContent.stale, false);
    assert.equal(reply.structuredContent.owner_narrowing, 'fixture-narrowing');
    branchOnly = false;
    decision = { push: false, draft_pr: false, needs_approval: true, branch: 'dalan/' + id, reason: 'per_pr_approval_required' };
    reply = await callTool('dalan_publish', { request_id: id, dir, dry_run: false });
    assert.equal(reply.isError, true); assert.equal(reply.structuredContent.code, 'owner_approval_required');
    assert.deepEqual(reply.structuredContent.fix, ['dalan materialize ' + id + ' --dir \'' + dir + '\' --approve']);
    decision = { push: false, draft_pr: false, needs_approval: false, branch: 'dalan/' + id, reason: 'no_standing_grant' };
    reply = await callTool('dalan_publish', { request_id: id, dir, dry_run: false });
    assert.equal(reply.structuredContent.code, 'not_published'); assert.match(reply.structuredContent.error, /owner policy is absent/);
    assert.equal(seen.some(call => call.includes('--approve')), false, 'dalan_publish never passes --approve');
    await assert.rejects(async () => { const bad = await callTool('dalan_publish', { request_id: id, dir: 'relative/dir' }); assert.equal(bad.isError, true); throw new Error('refused'); }, /refused/);
    assert.equal(seen.length, 6, 'a relative dir never reaches the CLI');
  } finally {
    childProcess.spawn = original; syncBuiltinESMExports();
  }
  console.log('PASS publish from any client: prerequisites, remotes, identity, redacted failures, reason help, MCP preview and approval');
} finally {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true });
}
