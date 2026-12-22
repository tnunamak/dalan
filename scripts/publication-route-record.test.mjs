import {fixtureMaterialize} from './lib/w4-publication-fixture.mjs';
// The GitHub publication route needs a qualification record, and publication refuses an unqualified route (W3-02, v3:445, v3:476).
// Offline: a local bare repository stands in for GitHub (a git wrapper maps the GitHub push URL to it) and a fake gh records every call.
import test, {before, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {materialize} from '../src/patch-apply.mjs';
import {publicationRouteDecision, publicationRouteQualified, stateProblems, PUBLICATION_ROUTE_FILE} from '../qualification/publication-routes.mjs';
import { installFixturePublisher, ghTargetStub } from './lib/publisher-fixture.mjs';
import { testLedger } from './lib/test-ledger.mjs';
import { bindCheckReceipts } from './lib/check-receipt-fixture.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'publication-route-gate-')));
const remote = 'https://github.com/example-owner/example-repo.git';
const sh = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {encoding: 'utf8'}); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const executable = (file, body) => fs.writeFileSync(file, '#!' + process.execPath + '\n' + body, {mode: 0o700});
const bare = path.join(root, 'remote.git'), work = path.join(root, 'work'), trace = path.join(root, 'trace.log');
const grantFile = path.join(root, 'materialize.json');
const amendment = {receipt_id: 'a1', kind: 'amendment', issuer: 'Lead (via the Dalan audit thread)', date: '2026-12-14', evidence_ref: 'v3:476 amendment: takeover disabled: one owner service, one gh login'};
const live = {receipt_id: 'l1', kind: 'live', issuer: 'owner', date: '2026-12-14', evidence_ref: 'materialize-audit.jsonl line 1', work_id: 'bridge_request_1',
  publication: {branch_ref: 'refs/heads/dalan/v1/bridge_request_1', head_sha: 'a'.repeat(40)}};
const route = (receipts, state) => ({route_id: 'github-create-once', forge: 'github.com', object_format: 'sha1', effects: ['branch_create_once', 'draft_pr'], namespace: 'refs/heads/dalan/v1/', state, receipts});
const recordFile = (name, record) => { const file = path.join(root, name + '.json'); fs.writeFileSync(file, JSON.stringify(record)); return file; };
let base, patch, candidateTree, n = 0;

before(() => {
  process.env.HOME = path.join(root, 'home'); fs.mkdirSync(process.env.HOME);
  sh(root, 'init', '--bare', '-b', 'main', bare); sh(root, 'init', '-b', 'main', work);
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\ntwo\nthree\n');
  sh(work, 'config', 'user.name', 'Fixture'); sh(work, 'config', 'user.email', 'fixture@example.invalid');
  sh(work, 'add', '.'); sh(work, 'commit', '-m', 'base'); sh(work, 'remote', 'add', 'origin', bare); sh(work, 'push', 'origin', 'main');
  base = sh(work, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\n2\nthree\n');
  patch = Buffer.from(sh(work, 'diff') + '\n');
  sh(work,'add','a.txt');candidateTree=sh(work,'write-tree');
  sh(work,'reset','HEAD','--','a.txt');sh(work,'checkout','--','a.txt');
  sh(work, 'remote', 'set-url', 'origin', remote);
  process.env.DALAN_GIT = path.join(root, 'git-stub'); process.env.DALAN_GH = path.join(root, 'gh-stub');
  executable(process.env.DALAN_GIT, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const args=process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['git',...args])+'\\n');
    const r=spawnSync('git',args.map(a=>a===${JSON.stringify(remote)}?${JSON.stringify(bare)}:a),{stdio:'inherit',env:{...process.env,...(args.includes(${JSON.stringify(remote)})?{GIT_ALLOW_PROTOCOL:'file'}:{})}});process.exit(r.status??1);`);
  executable(process.env.DALAN_GH, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const a=process.argv.slice(2);${ghTargetStub()}
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['gh',...a])+'\\n');
    if(a[0]==='auth') { console.log('Logged in to github.com account fixture'); process.exit(0); }
    if(a[0]==='repo') console.log('main');
    else if(a[0]==='pr'&&a[1]==='list') {
      const head=a[a.indexOf('--head')+1], into=a.includes('--base')?a[a.indexOf('--base')+1]:null;
      const created=fs.readFileSync(${JSON.stringify(trace)},'utf8').trim().split('\\n').map(x=>JSON.parse(x))
        .filter(x=>x[0]==='gh'&&x[1]==='pr'&&x[2]==='create'&&x[x.indexOf('--head')+1]===head&&(!into||x[x.indexOf('--base')+1]===into));
      if(created.length) console.log('https://github.com/example-owner/example-repo/pull/1');
    }
    else if(a[1]==='create') console.log('https://github.com/example-owner/example-repo/pull/1');
    else if(a[0]==='api') {
      const created=fs.readFileSync(${JSON.stringify(trace)},'utf8').trim().split('\\n').map(x=>JSON.parse(x)).filter(x=>x[0]==='gh'&&x[2]==='create').at(-1);
      const name=created[created.indexOf('--head')+1];
      const sha=spawnSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+name],{encoding:'utf8'}).stdout.trim();
      console.log(['example-owner/example-repo',sha,name,'example-owner/example-repo','main','open','true'].join(' '));
    } else process.exit(1);`);
  fs.writeFileSync(grantFile, JSON.stringify({policy_revision: 'fixture-1', audience: 'public', mode: 'standing', draft: true, grant: ['org:example-owner']}), {mode: 0o600});
  installFixturePublisher(grantFile);
});
after(() => fs.rmSync(root, {recursive: true, force: true}));

const exactChecks=value=>bindCheckReceipts(value,{tree:candidateTree});
const calls = pattern => fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').split('\n').filter(l => l && pattern.test(l)) : [];
const pushes = () => calls(/^\["git".*"push"/).length, ghCalls = () => calls(/^\["gh"/).length, drafts = () => calls(/^\["gh","pr","create"/).length;
const publish = (file, { publication = 'draft', missingWitness = false, sealedTree = candidateTree, ...extra } = {}) => {
  const id = 'route_gate_' + (++n);
  const row = exactChecks({request_id: id, status: 'finished', publication_authority: {relationship_id: 'rel_fixture', ended: false, publish_grant: ['org:example-owner']},
    assignment: {execution_scope: 'implementation', scope_paths: ['a.txt'], title: 'Change line two', inputs: [{github_repo: 'example-owner/example-repo', base_sha: base}]},
    report: {outcome: 'completed', summary: 'done', created_at: '2026-12-14T10:00:00.000Z', receipt_id: 'receipt_' + id, delegated_result: {requirements: {publication, pr_base: 'main'}, verification: {state: 'passed', checks: [{check_id: 'unit', state: 'passed'}]}},
      workspace_evidence: {patch_artifact: {artifact_id: 'artifact-test', size: patch.length, sha256: createHash('sha256').update(patch).digest('hex')}}}});
  row.report.delegated_result.candidate.git_tree=sealedTree;
  if(missingWitness) row.publication_source=null;
  return fixtureMaterialize({id, got: row, dir: work, grantFile, download: async () => patch, recheck: async () => row, routeRecordFile: file, ledger: testLedger(), ...extra}, patch);
};

test('a record with no receipts refuses publication with route_unqualified and makes no git push or gh call', async () => {
  const record = route([], 'not_run');
  assert.deepEqual(publicationRouteDecision(record), {qualified: false, fenced: false, reasons: ['not_run']});
  const pushesBefore = pushes(), ghBefore = ghCalls();
  const result = await publish(recordFile('none', record));
  assert.equal(result.published, false); assert.equal(result.reason, 'route_unqualified'); assert.equal(result.decision.push, false);
  assert.equal(pushes(), pushesBefore, 'no push'); assert.equal(ghCalls(), ghBefore, 'no gh call');
  assert.equal(sh(bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/dalan'), '', 'nothing on the remote');
});

test('W3-02 an unqualified route refuses a branch-only publication too, with zero writes', async () => {
  const pushesBefore = pushes(), ghBefore = ghCalls();
  const result = await publish(recordFile('none-branch', route([], 'not_run')), {publication: 'branch'});
  assert.equal(result.published, false); assert.equal(result.reason, 'route_unqualified'); assert.equal(result.refusal, 'route_unqualified');
  assert.equal(result.patch_available, true);
  assert.equal(pushes(), pushesBefore, 'no push'); assert.equal(ghCalls(), ghBefore, 'no gh call');
});

test('a qualified route cannot supply a missing W4 source witness', async () => {
  const pushesBefore = pushes(), ghBefore = ghCalls();
  const result = await publish(recordFile('qualified-no-w4', route([amendment], 'qualified_fenced')), {missingWitness:true});
  assert.equal(result.published, false);
  assert.equal(result.refusal, 'w4_class_missing');
  assert.equal(pushes(), pushesBefore);
  assert.equal(ghCalls(), ghBefore);
});

test('a qualified route still refuses a sealed tree different from the prepared patch', async () => {
  const pushesBefore = pushes(), draftsBefore = drafts();
  await assert.rejects(publish(recordFile('qualified-tree-mismatch', route([amendment], 'qualified_fenced')),
    {sealedTree:'9'.repeat(40)}), {refusal:'verified_candidate_tree_mismatch',outcome:'refused_before_write',patch_available:true});
  assert.equal(pushes(), pushesBefore);
  assert.equal(drafts(), draftsBefore);
});

test('an amendment receipt qualifies and fences the route, and a draft opens', async () => {
  const record = route([amendment], 'qualified_fenced');
  assert.deepEqual(publicationRouteDecision(record), {qualified: true, fenced: true, reasons: []});
  assert.deepEqual(stateProblems(record), []);
  const file = recordFile('amendment', record);
  assert.equal(publicationRouteQualified('example-owner/example-repo', {recordFile: file}).fenced, true);
  assert.deepEqual(publicationRouteQualified('gitlab.com/example-owner/example-repo', {recordFile: file}), {qualified: false, fenced: false, reasons: ['route_unsupported']});
  const before = drafts();
  const result = await publish(file);
  assert.equal(result.published, true); assert.match(result.pr_url, /\/pull\/\d+$/); assert.equal(drafts(), before + 1);
});

test('a live receipt alone qualifies the branch route but not drafts', async () => {
  const record = route([live], 'qualified');
  assert.deepEqual(publicationRouteDecision(record), {qualified: true, fenced: false, reasons: []});
  assert.deepEqual(stateProblems(record), []);
  const before = drafts();
  const result = await publish(recordFile('live', record), {publication: 'branch'});
  assert.equal(result.published, true, 'the branch is published'); assert.ok(!result.pr_url); assert.equal(result.decision.draft_refused, 'draft_route_unfenced');
  assert.equal(drafts(), before, 'no draft');
});

test('M-246 an amendment receipt fences drafts only with the takeover-disabled statement', () => {
  const bare = { ...amendment, evidence_ref: 'v3:476' };
  assert.deepEqual(publicationRouteDecision(route([bare], 'qualified')), { qualified: true, fenced: false, reasons: [] }, 'v3:476 alone does not fence');
  const structured = { ...amendment, evidence_ref: 'v3:476', takeover: 'disabled', services: 1, logins: 1 };
  assert.deepEqual(publicationRouteDecision(route([structured], 'qualified_fenced')), { qualified: true, fenced: true, reasons: [] }, 'structured takeover fields fence');
  const twoLogins = { ...structured, logins: 2 };
  assert.equal(publicationRouteDecision(route([twoLogins], 'qualified')).fenced, false, 'two logins do not fence');
});

test('stateProblems flags a state that disagrees with the receipts', () => {
  assert.equal(stateProblems(route([], 'qualified_fenced')).length, 1, 'no receipts, claims fenced');
  assert.equal(stateProblems(route([live], 'qualified_fenced')).length, 1, 'a live receipt does not fence');
  assert.equal(stateProblems(route([amendment], 'qualified')).length, 1, 'an amendment earns more than qualified');
  assert.deepEqual(stateProblems(route([amendment], 'qualified_fenced')), []);
});

test('the shipped record passes stateProblems and decides qualified_fenced', () => {
  const record = JSON.parse(fs.readFileSync(PUBLICATION_ROUTE_FILE, 'utf8'));
  assert.deepEqual(stateProblems(record), []);
  assert.equal(record.state, 'qualified_fenced');
  assert.deepEqual(publicationRouteDecision(record), {qualified: true, fenced: true, reasons: []});
  assert.equal(publicationRouteQualified('example-owner/example-repo').fenced, true);
});

// W3-03 / W3.3 "Authorization at every effect": the route record is read again at the dispatch cut, not only at the start.
const flipDuring = async (name, flipOnCall, change) => {
  const amendment2 = {...amendment, receipt_id: 'a2'};
  const file = recordFile(name, route([amendment], 'qualified_fenced'));
  let calls = 0;
  const flip = {
    unqualified: () => fs.writeFileSync(file, JSON.stringify(route([], 'not_run'))),
    receipt: () => fs.writeFileSync(file, JSON.stringify(route([amendment2], 'qualified_fenced'))),
  }[change];
  const id = 'route_flip_' + (++n);
  const row = exactChecks({request_id: id, status: 'finished', publication_authority: {relationship_id: 'rel_fixture', ended: false, publish_grant: ['org:example-owner']},
    assignment: {execution_scope: 'implementation', scope_paths: ['a.txt'], title: 'Change line two', inputs: [{github_repo: 'example-owner/example-repo', base_sha: base}]},
    report: {outcome: 'completed', summary: 'done', created_at: '2026-12-14T10:00:00.000Z', receipt_id: 'receipt_' + id, delegated_result: {requirements: {publication: 'draft', pr_base: 'main'}, verification: {state: 'passed', checks: [{check_id: 'unit', state: 'passed'}]}},
      workspace_evidence: {patch_artifact: {artifact_id: 'artifact-test', size: patch.length, sha256: createHash('sha256').update(patch).digest('hex')}}}});
  const p0 = pushes(), d0 = drafts();
  const error = await fixtureMaterialize({id, got: row, dir: work, grantFile, download: async () => patch, routeRecordFile: file, ledger: testLedger(),
    recheck: async () => { calls++; if (calls === flipOnCall) flip(); return row; }}, patch).then(() => null, e => e);
  return {error, pushes: pushes() - p0, drafts: drafts() - d0};
};

test('W3-03 a route that stops being qualified between the start and the push refuses with zero pushes and zero drafts', async () => {
  const r = await flipDuring('flip-push', 1, 'unqualified');
  assert.ok(r.error, 'refused'); assert.equal(r.error.refusal, 'route_unqualified'); assert.match(r.error.message, /route_unqualified/);
  assert.equal(r.pushes, 0, 'no push'); assert.equal(r.drafts, 0, 'no draft');
});

test('W3-03 a route receipt that changes between the start and the push refuses with zero pushes', async () => {
  const r = await flipDuring('flip-receipt', 1, 'receipt');
  assert.ok(r.error, 'refused'); assert.match(r.error.message, /route_unqualified/);
  assert.equal(r.pushes, 0); assert.equal(r.drafts, 0);
});

test('W3-03 a route that stops being qualified between the branch push and the draft opens no draft', async () => {
  const r = await flipDuring('flip-draft', 2, 'unqualified');
  assert.ok(r.error, 'refused'); assert.match(r.error.message, /route_unqualified/);
  assert.equal(r.pushes, 1, 'the branch was pushed before the flip'); assert.equal(r.drafts, 0, 'no draft');
});
