#!/usr/bin/env node
import {fixtureMaterialize,fixturePublicationLedger} from './lib/w4-publication-fixture.mjs';
// W3-06, W3-22, W3-10, W3-29, W3-38: the owner grant carries a policy revision that is recorded and held while Dalan publishes; every valid
// grant is refused by the pre-0.9.83 reader; the ledger keeps one immutable binding record per publication; a pull request is adopted
// only by the principal stored with it. Offline: a local bare repository stands in for GitHub, a fake gh records every call, and the
// ledger is the bridge's own Store.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { materialize, readMaterializeGrant } from '../src/patch-apply.mjs';
import { Store } from '../src/store.mjs';
import { installFixturePublisher, ghTargetStub } from './lib/publisher-fixture.mjs';
import { bindCheckReceipts } from './lib/check-receipt-fixture.mjs';

import { plainBranchName } from '../src/publication-binding.mjs';

test('publication base names reject forbidden interior path components', () => {
  for (const bad of ['topic.lock/review', 'topic./review', '.topic/review', 'topic//review']) assert.equal(plainBranchName(bad), false, bad);
  assert.equal(plainBranchName('topic/review'), true);
});

const REPO = 'example-owner/example-repo', REMOTE = 'https://github.com/' + REPO + '.git';
const executable = (file, body) => fs.writeFileSync(file, '#!' + process.execPath + '\n' + body, { mode: 0o700 });
const lines = n => Array.from({ length: n }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n';
const gitIn = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const tmp = name => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
const GRANT = { mode: 'standing', draft: true, grant: ['org:example-owner'], policy_revision: 'rev-1', audience: 'public' };

function fixture(root) {
  process.env.HOME = path.join(root, 'home'); fs.mkdirSync(process.env.HOME, { recursive: true });
  const bare = path.join(root, 'remote.git'), work = path.join(root, 'work'), trace = path.join(root, 'trace.log');
  const targetFile = path.join(root, 'target.json'), prsFile = path.join(root, 'prs.json'), createFile = path.join(root, 'create-mode'), defaultFile = path.join(root, 'default-branch');
  process.env.DALAN_FIXTURE_TARGET = targetFile;
  gitIn(root, 'init', '--bare', '-b', 'main', bare); gitIn(root, 'init', '-b', 'main', work);
  gitIn(work, 'config', 'user.name', 'Fixture'); gitIn(work, 'config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(work, 'a.txt'), lines(10)); gitIn(work, 'add', '.'); gitIn(work, 'commit', '-m', 'base');
  gitIn(work, 'remote', 'add', 'origin', bare); gitIn(work, 'push', 'origin', 'main');
  const base = gitIn(work, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(work, 'a.txt'), lines(10).replace('line 5\n', 'line five\n'));
  const patch = Buffer.from(gitIn(work, 'diff') + '\n');
  gitIn(work,'add','a.txt');const candidateTree=gitIn(work,'write-tree');
  gitIn(work,'reset','HEAD','--','a.txt');gitIn(work,'checkout','--','a.txt');
  gitIn(work, 'remote', 'set-url', 'origin', REMOTE);
  process.env.DALAN_GIT = path.join(root, 'git-stub'); process.env.DALAN_GH = path.join(root, 'gh-stub');
  executable(process.env.DALAN_GIT, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const args=process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['git',...args])+'\\n');
    const r=spawnSync('git',args.map(a=>a===${JSON.stringify(REMOTE)}?${JSON.stringify(bare)}:a),{stdio:'inherit',env:{...process.env,...(args.includes(${JSON.stringify(REMOTE)})?{GIT_ALLOW_PROTOCOL:'file'}:{})}});process.exit(r.status??1);`);
  executable(process.env.DALAN_GH, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const a=process.argv.slice(2);process.env.DALAN_FIXTURE_TARGET=${JSON.stringify(targetFile)};
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['gh',...a])+'\\n');
    const prs=()=>{try{return JSON.parse(fs.readFileSync(${JSON.stringify(prsFile)},'utf8'))}catch{return[]}};
    const jq=a.includes('--jq')?a[a.indexOf('--jq')+1]:'';
    let m=/^repos\\/[^/]+\\/[^/]+\\/pulls\\/(\\d+)$/.exec(a[1]??'');
    if(a[0]==='api'&&m){ const p=prs().find(x=>String(x.n)===m[1]); if(!p) process.exit(1);
      if(jq==='.user.login'){console.log(p.author);process.exit(0);}
      const sha=spawnSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+p.head],{encoding:'utf8'}).stdout.trim();
      console.log(['${REPO}',sha,p.head,'${REPO}',p.base??'main',p.state,'true'].join(' ')); process.exit(0); }
    ${ghTargetStub()}
    if(a[0]==='auth') {
      const target=JSON.parse(fs.readFileSync(${JSON.stringify(targetFile)},'utf8'));
      if(target.blankLogin) process.exit(0);
      console.log('Logged in to github.com account '+target.user);
      if(target.secondLogin) console.log('Logged in to github.com account fixture-secondary');
      process.exit(0);
    }
    if(a[0]==='repo') { console.log(fs.existsSync(${JSON.stringify(defaultFile)})?fs.readFileSync(${JSON.stringify(defaultFile)},'utf8').trim():'main'); process.exit(0); }
    if(a[0]==='pr'&&a[1]==='list'){ const head=a[a.indexOf('--head')+1];
      for(const p of prs()) if(p.head===head) console.log('https://github.com/${REPO}/pull/'+p.n); process.exit(0); }
    if(a[0]==='pr'&&a[1]==='create'){ const mode=fs.existsSync(${JSON.stringify(createFile)})?fs.readFileSync(${JSON.stringify(createFile)},'utf8'):'ok';
      const all=prs(); const n=100+all.length; const who=JSON.parse(fs.readFileSync(${JSON.stringify(targetFile)},'utf8')).user??'fixture';
      if(mode!=='fail') fs.writeFileSync(${JSON.stringify(prsFile)},JSON.stringify([...all,{n,head:a[a.indexOf('--head')+1],author:who,state:'open'}]));
      if(mode==='ok') console.log('https://github.com/${REPO}/pull/'+n); else console.error('HTTP 502'); process.exit(mode==='ok'?0:1); }
    process.exit(1);`);
  const grantFile = path.join(process.env.HOME, 'materialize.json');
  fs.writeFileSync(grantFile, JSON.stringify(GRANT), { mode: 0o600 });
  installFixturePublisher(grantFile);
  const setTarget = value => fs.writeFileSync(targetFile, JSON.stringify(value));
  setTarget({ user: 'fixture' });
  const authority = { relationship_id: 'rel_fixture', ended: false, publish_grant: ['org:example-owner'] };
  const makeRow = (id, over = {}) => bindCheckReceipts({ request_id: id, status: 'finished', publication_authority: authority,
    assignment: { execution_scope: 'implementation', scope_paths: ['a.txt'], title: 'Change line five', inputs: [{ github_repo: REPO, base_sha: base }] },
    report: { outcome: 'completed', summary: 'done', created_at: '2026-12-14T10:00:00.000Z', receipt_id: 'receipt_' + id,
      delegated_result: { requirements: { publication: 'draft', base_advance: 'allow_same_ref', pr_base: 'main', ...over }, verification: { state: 'passed', checks: [{ check_id: 'unit', state: 'passed' }] } },
      workspace_evidence: { patch_artifact: { artifact_id: 'artifact-test', size: patch.length, sha256: createHash('sha256').update(patch).digest('hex') } } } },{tree:candidateTree});
  const calls = pattern => fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').split('\n').filter(l => l && pattern.test(l)).map(l => JSON.parse(l)) : [];
  const pushes = () => calls(/^\["git".*"push"/).length, creates = () => calls(/^\["gh","pr","create"/).length;
  const remoteBranches = () => gitIn(bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/dalan');
  const publish = (row, { steps = [], ...extra } = {}) => { let n = 0; return fixtureMaterialize({ id: row.request_id, got: row, dir: work, grantFile, download: async () => patch,
    wait: async () => {}, recheck: async () => { steps[n++]?.(); return row; }, routeQualified: () => true, ...extra }, patch); };
  const writes = async (label, fn) => {
    const pushed = pushes(), made = creates(), branches = remoteBranches();
    const error = await fn().then(() => assert.fail(label + ': should have been refused'), e => e);
    assert.equal(pushes(), pushed, label + ': no push'); assert.equal(creates(), made, label + ': no pull request'); assert.equal(remoteBranches(), branches, label + ': no new branch');
    return error;
  };
  return { root, bare, work, base, defaultFile, makeRow, calls, pushes, creates, publish, writes, grantFile, setTarget, remoteBranches, prsFile, createFile, trace };
}
// The bridge's own Store, reached as the owner routes reach it: one JSON round trip per call.
const ledgerOver = store => { const call = fn => async payload => JSON.parse(JSON.stringify(fn(payload)));
  return Object.fromEntries(Object.entries(store.publication).filter(([, fn]) => typeof fn === 'function').map(([name, fn]) => [name, call(fn)])); };
const withFixture = (name, fn) => test(name, async () => {
  // The fake git and gh are Node executables launched from disposable worktrees.
  const options = process.env.NODE_OPTIONS;
  if (options?.includes('--import=./src/test-support/fixture-consumer-preload.mjs')) {
    process.env.NODE_OPTIONS = options.replace('--import=./src/test-support/fixture-consumer-preload.mjs',
      '--import=' + new URL('../src/test-support/fixture-consumer-preload.mjs', import.meta.url).href);
  }
  const root = tmp('w3-binding-'), store = fixturePublicationLedger(new Store(path.join(root, 'bridge.db')),REPO);
  try { await fn({ ...fixture(root), store, ledger: ledgerOver(store), root }); }
  finally {
    if (options === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = options;
    store.db.close(); fs.rmSync(root, { recursive: true, force: true });
  }
});

// The shape check of the pre-0.9.83 reader, copied from src/patch-apply.mjs at c8fab580^ (readMaterializeGrant): exactly two keys.
const oldReaderAccepts = parsed => !(!parsed || typeof parsed !== 'object' || Object.keys(parsed).length !== 2 ||
  !['standing', 'per_pr'].includes(parsed.mode) || !Array.isArray(parsed.grant) ||
  !parsed.grant.every(entry => typeof entry === 'string' && /^(?:org:[A-Za-z0-9][A-Za-z0-9_.-]*|repo:[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*)$/.test(entry)));

test('W3-22 every grant the current reader accepts is refused by the pre-0.9.83 reader', () => {
  const root = tmp('w3-grant-'), file = path.join(root, 'materialize.json');
  try {
    // Every grant shape the suite and the docs use, plus the combinations of the optional field.
    const fromDocs = ['docs/features/publish-pr.md', 'docs/usage.md'].flatMap(doc => [...fs.readFileSync(new URL('../' + doc, import.meta.url), 'utf8').matchAll(/\{"mode":"[^`]*?\}(?=[`.\s])/g)].map(m => m[0]))
      .map(text => { try { return JSON.parse(text); } catch { return null; } }).filter(Boolean);
    assert.ok(fromDocs.length >= 3, 'the docs show grant examples');
    const fixtures = [...fromDocs, GRANT, { ...GRANT, mode: 'per_pr' }, { ...GRANT, draft: false }, { mode: 'standing', grant: ['repo:a/b'], policy_revision: 'x', audience: 'public' }];
    for (const grant of fixtures) {
      fs.writeFileSync(file, JSON.stringify(grant), { mode: 0o600 });
      const current = readMaterializeGrant(file);
      assert.ok(current, 'the current reader accepts ' + JSON.stringify(grant));
      assert.equal(oldReaderAccepts(grant), false, 'the old reader must refuse ' + JSON.stringify(grant));
    }
    // The old reader's own sample is still what it accepts, and the current reader refuses it, naming the field.
    const twoKeys = { mode: 'standing', grant: ['org:example-owner'] };
    assert.equal(oldReaderAccepts(twoKeys), true, 'the copy of the old check is faithful');
    fs.writeFileSync(file, JSON.stringify(twoKeys), { mode: 0o600 });
    assert.throws(() => readMaterializeGrant(file), error => error.local_code === 'materialize_grant_invalid' && /policy_revision/.test(error.message));
    for (const bad of ['', ' bad id', 'x'.repeat(65), 7, null]) {
      fs.writeFileSync(file, JSON.stringify({ ...twoKeys, policy_revision: bad }), { mode: 0o600 });
      assert.throws(() => readMaterializeGrant(file), error => error.local_code === 'materialize_grant_invalid', JSON.stringify(bad));
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

withFixture('W3-22 a grant without a policy revision refuses publication and writes nothing', async f => {
  fs.writeFileSync(f.grantFile, JSON.stringify({ mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
  const error = await f.writes('no revision', () => f.publish(f.makeRow('binding_norev_1'), { ledger: f.ledger }));
  assert.equal(error.local_code, 'materialize_grant_invalid'); assert.match(error.message, /policy_revision/);
});

withFixture('W3-06 the policy revision is recorded in the intent at reserve, and a change refuses before the draft', async f => {
  const result = await f.publish(f.makeRow('binding_rev_1'), { ledger: f.ledger });
  assert.ok(result.pr_url);
  const [op] = f.store.publication.forRequest('binding_rev_1');
  assert.equal(op.binding.policy_revision.id, 'rev-1'); assert.match(op.binding.policy_revision.digest, /^[a-f0-9]{64}$/);
  // The owner reviews and changes the policy while Dalan publishes: after the branch is sent, before the draft opens.
  const row = f.makeRow('binding_rev_2'), made = f.creates();
  const error = await f.publish(row, { ledger: f.ledger, steps: [() => {}, () => fs.writeFileSync(f.grantFile, JSON.stringify({ ...GRANT, policy_revision: 'rev-2' }), { mode: 0o600 })] })
    .then(() => assert.fail('a changed revision must stop the draft'), e => e);
  assert.match(error.message, /policy revision changed before publication/); assert.equal(f.creates(), made, 'no draft after the change');
  // The same revision id with a different grant behind it is a different revision (the digest).
  fs.writeFileSync(f.grantFile, JSON.stringify(GRANT), { mode: 0o600 });
  const edited = await f.writes('edited before push', () => f.publish(f.makeRow('binding_rev_3'), { ledger: f.ledger,
    steps: [() => fs.writeFileSync(f.grantFile, JSON.stringify({ ...GRANT, grant: ['org:example-owner', 'repo:other/repo'] }), { mode: 0o600 })] }));
  assert.match(edited.message, /policy revision changed before publication/);
});

withFixture('W3-10 W3-29 the intent stores one immutable binding record, outside the ref hash', async f => {
  const result = await f.publish(f.makeRow('binding_rec_1', { base_advance: 'archive_only' }), { ledger: f.ledger });
  const [op] = f.store.publication.forRequest('binding_rec_1');
  const b = op.binding;
  assert.equal(b.forge, 'github.com');
  assert.deepEqual(b.base, { repo_id: 1001, owner_id: 2002, ref: 'refs/heads/main', oid: f.base });
  assert.deepEqual(b.head, { repo_id: 1001, owner_id: 2002 });
  assert.equal(b.base_advance, 'archive_only');
  assert.equal(b.policy_revision.id, 'rev-1');
  assert.ok(['qualified', 'qualified_fenced', 'not_run'].includes(b.qualification.state)); assert.ok('receipt_id' in b.qualification);
  assert.match(b.outgoing.head_digest, /^[a-f0-9]{64}$/); assert.equal(b.scan.rules_version, 'dalan-publication-text-scan-v1'); assert.ok(Number.isSafeInteger(b.scan.epoch));
  assert.equal(op.intent_fields.length, 11, 'the ref identity is unchanged');
  assert.throws(() => f.store.db.prepare('UPDATE publication_operations SET binding=? WHERE op_id=?').run('{}', op.op_id), /publication_intent_immutable/);
  assert.equal(result.published, true);
});

withFixture('W3-10 an ID mismatch between reserve and send refuses, and a rename does not', async f => {
  // A repository deleted and created again between the two reads of the target has other IDs: refused before the push.
  const error = await f.writes('new repository id', () => f.publish(f.makeRow('binding_id_1'), { ledger: f.ledger, steps: [() => f.setTarget({ user: 'fixture', repo_id: 4004 })] }));
  assert.equal(error.local_code, 'repository_identity_changed');
  // The same IDs under any name are the same repository: published.
  f.setTarget({ user: 'fixture', repo_id: 1001, owner_id: 2002 });
  assert.equal((await f.publish(f.makeRow('binding_id_2'), { ledger: f.ledger })).published, true);
  // The ledger refuses to reserve the draft of a publication whose stored IDs differ from the ones now read.
  const [op] = f.store.publication.forRequest('binding_id_2');
  const changed = { ...op.binding, base: { ...op.binding.base, repo_id: 9 } };
  const reply = f.store.publication.reserve({ stage: 'draft', request_id: 'binding_id_2', repo: REPO, fields: op.intent_fields, binding: changed });
  assert.equal(reply.ok, false);
});

withFixture('W3-10 the ledger refuses a changed binding on every identity field', async f => {
  const binding = { forge: 'github.com', base: { repo_id: 1, owner_id: 2, ref: 'refs/heads/main', oid: 'a'.repeat(40) }, head: { repo_id: 1, owner_id: 2 },
    policy_revision: { id: 'r', digest: 'd' }, base_advance: 'refuse', publisher: { principal: 'p', credential_id: 'sha256:0123456789abcdef' } };
  const fields = ['example-owner', 'github.com', 'example-owner', 'example-repo', 'example-owner', 'example-repo', 'refs/heads/main', 'a'.repeat(40), 'ledger_bind_1', 1, 'b'.repeat(40)];
  const input = extra => ({ request_id: 'ledger_bind_1', repo: REPO, fields, ...extra });
  assert.equal(f.store.publication.reserve({ stage: 'branch', ...input({ binding }) }).ok, true);
  const claimless = f.store.publication.show('ledger_bind_1~1');
  f.store.publication.observe({ op_id: claimless.op_id, kind: 'branch_head', head: 'b'.repeat(40) });
  const changes = { forge: { forge: 'gitlab.com' }, base: { base: { ...binding.base, repo_id: 3 } }, head: { head: { repo_id: 3, owner_id: 2 } },
    policy_revision: { policy_revision: { id: 'r2', digest: 'd' } }, base_advance: { base_advance: 'allow_same_ref' }, publisher: { publisher: { principal: 'other', credential_id: 'x' } } };
  for (const [name, change] of Object.entries(changes)) {
    const reply = f.store.publication.reserve({ stage: 'draft', ...input({ binding: { ...binding, ...change } }) });
    assert.equal(reply.ok, false, name); assert.equal(reply.code, 'binding_changed', name); assert.deepEqual(reply.changed, [name]);
  }
  // Credential rotation under the same principal is not a change of publisher.
  assert.equal(f.store.publication.reserve({ stage: 'draft', ...input({ binding: { ...binding, publisher: { principal: 'P', credential_id: 'sha256:fedcba9876543210' } } }) }).ok, true);
});

withFixture('W3-38 the publisher principal is stored in the intent, and only that principal adopts a pull request', async f => {
  // The first run publishes as `old`; the reply to its pull request create is lost, so the draft is unconfirmed and the branch stays.
  f.setTarget({ user: 'old' });
  installFixturePublisher(f.grantFile, [REPO], { principal: 'old', credential_id: 'sha256:aaaaaaaaaaaaaaaa' });
  fs.writeFileSync(f.createFile, 'fail');
  const row = f.makeRow('binding_who_1');
  await f.publish(row, { ledger: f.ledger }).then(() => assert.fail('the lost create is unconfirmed'), () => {});
  const [op] = f.store.publication.forRequest('binding_who_1');
  assert.deepEqual(op.binding.publisher, { principal: 'old', credential_id: 'sha256:aaaaaaaaaaaaaaaa' });
  // `old` did open the pull request (the create landed, only its reply was lost).
  fs.writeFileSync(f.prsFile, JSON.stringify([{ n: 7, head: op.branch_ref.slice('refs/heads/'.length), author: 'old', state: 'open' }]));
  // A credential rotated to another principal adopts nothing from `old`, and writes nothing.
  f.setTarget({ user: 'new' });
  installFixturePublisher(f.grantFile, [REPO], { principal: 'new', credential_id: 'sha256:bbbbbbbbbbbbbbbb' });
  const refused = await f.writes('rotated principal', () => f.publish(row, { ledger: f.ledger }));
  // The commit carries the publisher's identity (F2), so another principal also prepares another commit: the ledger refuses that intent
  // before the attribution check is reached. Either way nothing is written.
  assert.ok(['attribution', 'ledger_refused'].includes(refused.publicationCode), refused.message);
  if (refused.publicationCode === 'attribution') assert.match(refused.message, /reserved under old/);
  // The stored principal again: the pull request it opened is adopted, with no second create.
  f.setTarget({ user: 'old' });
  installFixturePublisher(f.grantFile, [REPO], { principal: 'old', credential_id: 'sha256:cccccccccccccccc' });
  const made = f.creates();
  const adopted = await f.publish(row, { ledger: f.ledger });
  assert.equal(adopted.pr_url, 'https://github.com/' + REPO + '/pull/7'); assert.equal(f.creates(), made);
});

withFixture('W3-11 a base the requester named stays the publication base when the repository default branch changes before a rerun', async f => {
  gitIn(f.bare, 'update-ref', 'refs/heads/release', f.base);
  const row = f.makeRow('binding_base_1', { pr_base: 'release' });
  // The first run pushes the branch; the reply to its pull request create is lost, so the draft stays unconfirmed.
  fs.writeFileSync(f.createFile, 'fail');
  await f.publish(row, { ledger: f.ledger }).then(() => assert.fail('the lost create is unconfirmed'), () => {});
  const [first] = f.store.publication.forRequest('binding_base_1');
  assert.equal(first.binding.base.ref, 'refs/heads/release'); assert.equal(first.intent_fields[6], 'refs/heads/release');
  const pushed = f.pushes();
  // `old` did open the pull request into the named base (the create landed, only its reply was lost); then the default branch is flipped.
  fs.writeFileSync(f.prsFile, JSON.stringify([{ n: 7, head: first.branch_ref.slice('refs/heads/'.length), author: 'fixture', base: 'release', state: 'open' }]));
  fs.writeFileSync(f.defaultFile, 'trunk'); fs.rmSync(f.createFile);
  const made = f.creates();
  const again = await f.publish(row, { ledger: f.ledger });
  assert.equal(again.pr_url, 'https://github.com/' + REPO + '/pull/7'); assert.equal(again.target_base, 'release');
  assert.equal(f.store.publication.forRequest('binding_base_1').length, 1, 'one publication, not a second one for the new default');
  const [second] = f.store.publication.forRequest('binding_base_1');
  assert.equal(second.branch_ref, first.branch_ref); assert.deepEqual(second.binding.base, first.binding.base);
  assert.equal(f.pushes(), pushed, 'no second push'); assert.equal(f.creates(), made, 'no second pull request');
  assert.equal(f.remoteBranches(), first.branch_ref);
});

test('CLI relationships refuses malformed and duplicate grants before the bridge call', async () => {
  const source = fs.readFileSync(new URL('../bin/dot-worker.mjs', import.meta.url), 'utf8');
  const start = source.indexOf("    case 'relationships': {");
  const end = source.indexOf("\n    case '", start + 1);
  assert.ok(start >= 0 && end > start);
  const AsyncFunction = (async () => {}).constructor;
  const invoke = new AsyncFunction('args', 'operator', 'request', 'cli', 'json',
    'let result, plainOutput; switch (' + JSON.stringify('relationships') + ') { ' + source.slice(start, end) + ' } return result;');
  const calls = [];
  const run = (action, ...flags) => invoke([action, 'rel-fixture', ...flags], () => 'fixture',
    async (...call) => { calls.push(call); return {}; }, 'dalan', false);
  for (const grant of ['repo:owner/.', 'repo:owner/..', 'repo:owner/app.GIT', 'org:foo-', 'org:foo--bar', 'repo:foo--bar/app']) {
    await assert.rejects(run('publish', '--grant', grant), /is not a grant/);
  }
  await assert.rejects(run('worker-push', '--grant', 'repo:Owner/App', '--grant', 'repo:owner/app'), /more than once/);
  assert.deepEqual(calls, []);
  await run('publish', '--grant', 'org:foo-bar', '--grant', 'repo:Owner/.config');
  assert.deepEqual(calls[0][2].grant, ['org:foo-bar', 'repo:Owner/.config']);
  await run('worker-push', '--revoke');
  assert.equal(calls[1][2].grant, null);
});

test('publication show refuses an empty reply before the renderer can crash',async()=>{
  const src=fs.readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
  const start=src.indexOf("if(sub==='show') {",src.indexOf("case 'publication':"));
  const end=src.indexOf("} else if(sub==='nonapplication')",start);
  assert.ok(start>=0&&end>start);
  const shape=src.match(/^const publicationOpShape=[\s\S]*?;$/m)?.[0];
  assert.ok(shape);
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
  const show=AsyncFunction('request','sub','args','opId','headers','usage',shape+'\nlet result;\n'+src.slice(start,end)+'}\nreturn result;');
  for(const reply of [{},{op:null}]){
    await assert.rejects(()=>show(async()=>reply,'show',['show','fixture'],'fixture',{},'usage'),/bridge returned no usable publication operation/);
  }
});

test('publication JSON marks owner-supplied observations without changing provider observations',()=>{
  const src=fs.readFileSync(new URL('../src/publication-operations.mjs',import.meta.url),'utf8');
  const start=src.indexOf('observations: db.prepare(');
  assert.ok(start>=0,'find the actual observation projection');
  const map=src.slice(start).split('\n')[1].trim().replace(/,$/,'');
  const project=Function('rows','return rows'+map);
  const data={evidence:'owner fixture note'};
  const [owner,provider]=project([
    {revision:1,kind:'provider_nonapplication',data:JSON.stringify(data)},
    {revision:2,kind:'branch_head',data:'{}'},
  ]);
  assert.deepEqual(owner,{revision:1,kind:'provider_nonapplication',owner_stated:true,data});
  assert.deepEqual(provider,{revision:2,kind:'branch_head',data:{}});
});

test('R-204: a malformed observation or reference does not pass publication reply validation',()=>{
  const src=fs.readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
  const shape=src.match(/^const publicationOpShape=[\s\S]*?;$/m)?.[0];
  assert.ok(shape,'find the actual CLI shape guard');
  const valid=Function(shape+'\nreturn publicationOpShape')();
  const op={op_id:'fixture',branch_ref:'refs/heads/dalan/v1/fixture',commit_oid:'a'.repeat(40),observations:[{revision:1,kind:'branch_head'}]};
  assert.equal(valid({...op,observations:[null]}),false);
  assert.equal(valid({...op,observations:[[]]}),false);
  assert.equal(valid({...op,branch_ref:null}),false);
  assert.equal(valid({...op,commit_oid:0}),false);
  assert.equal(valid(op),true);
});

withFixture('draft stops when a second publisher login is observed after branch dispatch', async f => {
  const row = f.makeRow('fixture_late_login_r091');
  const error = await f.publish(row, { ledger:f.ledger, steps:[
    () => {}, () => f.setTarget({ user:'fixture', secondLogin:true }),
  ] }).then(() => assert.fail('second login should refuse the draft'), e => e);
  assert.equal(error.local_code, 'draft_route_unfenced');
  assert.equal(f.pushes(), 1);
  assert.equal(f.creates(), 0);
  const [op] = f.store.publication.forRequest(row.request_id);
  assert.match(op.branch_ref, /^refs\/heads\/dalan\/v1\//);
  assert.equal(op.stage, 'observed_branch');
});

withFixture('a reserved ref previously published by the fixture is not attributed by an unrelated empty Store', async f => {
  const row = f.makeRow('fixture_missing_intent_r091');
  const result = await f.publish(row, {ledger:f.ledger});
  assert.ok(result.published);
  const [published] = f.store.publication.forRequest(row.request_id);
  assert.match(published.branch_ref, /^refs\/heads\/dalan\/v1\//);
  assert.equal(published.stage, 'observed_draft');
  const empty = new Store(path.join(f.root,'another-disposable-store.db'));
  try {
    const refus = await f.writes('ref without a matching intent', () => f.publish(row, {ledger:ledgerOver(empty)}));
    assert.equal(refus.local_code, 'draft_route_unfenced');
    assert.deepEqual(empty.publication.forRequest(row.request_id),[]);
  } finally { empty.db.close(); }
});

withFixture('draft stops when successful auth status has no account after branch dispatch', async f => {
  const row = f.makeRow('fixture_blank_login_r091');
  await assert.rejects(f.publish(row, {ledger:f.ledger, steps:[
    () => {}, () => f.setTarget({ user:'fixture', blankLogin:true }),
  ]}), error => error.local_code === 'draft_route_unfenced');
  assert.equal(f.pushes(), 1);
  assert.equal(f.creates(), 0);
  assert.equal(f.store.publication.forRequest(row.request_id)[0].stage, 'observed_branch');
});

// Emulate the old Store writer on the fixture database only: it recorded the
// exact successful observation and terminal, but not a durable send receipt.
function seedLegacyDraft(store, op, { reservationOnly = false } = {}) {
  store.db.exec('DROP TRIGGER publication_observations_append_only_delete; DROP TRIGGER publication_observations_append_only_update');
  store.db.prepare("DELETE FROM publication_observations WHERE op_id=? AND kind='draft_dispatch_sent'").run(op.op_id);
  const row = op.observations.find(o => o.kind === 'draft' && o.data.exact);
  assert.ok(row);
  const data = { ...row.data };
  delete data.dispatch_proved;
  store.db.prepare('UPDATE publication_observations SET data=? WHERE op_id=? AND revision=?').run(JSON.stringify(data), op.op_id, row.revision);
  if (reservationOnly) {
    // The old writer could also attribute an expired, never-settled reservation.
    store.db.prepare("INSERT INTO publication_observations(op_id,revision,at_ms,kind,stage,data) VALUES(?,?,0,'dispatch_uncertain','draft',?)")
      .run(op.op_id, row.revision - 1, JSON.stringify({ reason: 'claim_not_settled' }));
  }
}

withFixture('upgrade can read back an exact legacy terminal draft without spending a claim or changing history', async f => {
  const row = f.makeRow('fixture_legacy_draft');
  assert.ok((await f.publish(row, { ledger: f.ledger })).published);
  const [op] = f.store.publication.forRequest(row.request_id);
  seedLegacyDraft(f.store, op);
  const [before] = f.store.publication.forRequest(row.request_id);
  const effects = [f.pushes(), f.creates()];
  const repeated = await f.publish(row, { ledger: f.ledger });
  assert.equal(repeated.pr_url, op.pr_url);
  assert.deepEqual([f.pushes(), f.creates()], effects);
  assert.deepEqual(f.store.publication.forRequest(row.request_id), [before]);
});

withFixture('upgrade does not treat a legacy expired draft reservation as terminal proof', async f => {
  const row = f.makeRow('fixture_expired_draft');
  assert.ok((await f.publish(row, { ledger: f.ledger })).published);
  const [op] = f.store.publication.forRequest(row.request_id);
  seedLegacyDraft(f.store, op, { reservationOnly: true });
  const error = await f.writes('expired reservation', () => f.publish(row, { ledger: f.ledger }));
  assert.equal(error.local_code, 'draft_route_unfenced');
  assert.match(error.message, /no matching Store draft dispatch/);
});
