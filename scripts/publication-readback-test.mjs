#!/usr/bin/env node
import {fixtureMaterialize} from './lib/w4-publication-fixture.mjs';
// W3-04, W3-29, W3-33, W3-38, W3-39: Dalan reads the publication target (protection of the dalan/ branch namespace, repository
// visibility, the publisher login) before it writes and again before each later write, adopts a pull request after a lost create only when
// the publisher login opened it, and never shows a draft link as verified. Offline: a local bare repository stands in for GitHub and a fake gh
// records every call, with the environment it was given.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { materialize, publicationReasonHelp, REFUSED_BEFORE_WRITE } from '../src/patch-apply.mjs';
import { headObservation, readJobVerification, readPublication, readPublishedHead, recordPublication, verificationLines } from '../src/forge-verification.mjs';
import { buildResultText } from '../src/acp-bridge.mjs';
import { installFixturePublisher, ghTargetStub } from './lib/publisher-fixture.mjs';
import { testLedger } from './lib/test-ledger.mjs';
import { bindCheckReceipts } from './lib/check-receipt-fixture.mjs';

const only = process.env.READBACK_ONLY ? new Set(process.env.READBACK_ONLY.split(',')) : null;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'publish-readback-')));
const remote = 'https://github.com/example-owner/example-repo.git';
const REPO = 'example-owner/example-repo';
const git = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const executable = (file, body) => fs.writeFileSync(file, '#!' + process.execPath + '\n' + body, { mode: 0o700 });
const lines = n => Array.from({ length: n }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n';
let ran = 0;
try {
  process.env.HOME = path.join(root, 'home'); fs.mkdirSync(process.env.HOME);
  const bare = path.join(root, 'remote.git'), work = path.join(root, 'work'), trace = path.join(root, 'trace.log');
  const targetFile = path.join(root, 'target.json'), prsFile = path.join(root, 'prs.json'), createFile = path.join(root, 'create-mode');
  const hiddenFile = path.join(root, 'hidden-lists'); // how many coming `pr list` calls a slow GitHub answers without the new pull request
  process.env.DALAN_FIXTURE_TARGET = targetFile;
  git(root, 'init', '--bare', '-b', 'main', bare);
  git(root, 'init', '-b', 'main', work);
  git(work, 'config', 'user.name', 'Fixture'); git(work, 'config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(work, 'a.txt'), lines(10));
  git(work, 'add', '.'); git(work, 'commit', '-m', 'base'); git(work, 'remote', 'add', 'origin', bare); git(work, 'push', 'origin', 'main');
  const base = git(work, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(work, 'a.txt'), lines(10).replace('line 5\n', 'line five\n'));
  const patch = Buffer.from(git(work, 'diff') + '\n');
  git(work,'add','a.txt');const candidateTree=git(work,'write-tree');
  git(work,'reset','HEAD','--','a.txt');git(work,'checkout','--','a.txt');
  git(work, 'remote', 'set-url', 'origin', remote);

  process.env.DALAN_GIT = path.join(root, 'git-stub'); process.env.DALAN_GH = path.join(root, 'gh-stub');
  executable(process.env.DALAN_GIT, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const args=process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['git',...args])+'\\n');
    const r=spawnSync('git',args.map(a=>a===${JSON.stringify(remote)}?${JSON.stringify(bare)}:a),{stdio:'inherit',env:{...process.env,...(args.includes(${JSON.stringify(remote)})?{GIT_ALLOW_PROTOCOL:'file'}:{})}});process.exit(r.status??1);`);
  // The fake gh. Every call is traced with the config folder it ran under. Pull requests live in prs.json.
  executable(process.env.DALAN_GH, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const a=process.argv.slice(2);process.env.DALAN_FIXTURE_TARGET=${JSON.stringify(targetFile)};
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['gh',...a,{config:process.env.GH_CONFIG_DIR??null,token:process.env.GH_TOKEN??null}])+'\\n');
    const prs=()=>{try{return JSON.parse(fs.readFileSync(${JSON.stringify(prsFile)},'utf8'))}catch{return[]}};
    const jq=a.includes('--jq')?a[a.indexOf('--jq')+1]:'';
    let m=/^repos\\/[^/]+\\/[^/]+\\/pulls\\/(\\d+)$/.exec(a[1]??'');
    if(a[0]==='api'&&m){ const p=prs().find(x=>String(x.n)===m[1]); if(!p) process.exit(1);
      if(jq==='.user.login'){console.log(p.author);process.exit(0);}
      const sha=p.sha??spawnSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+p.head],{encoding:'utf8'}).stdout.trim();
      console.log(['example-owner/example-repo',sha,p.head,'example-owner/example-repo','main',p.state,'true'].join(' ')); process.exit(0); }
    ${ghTargetStub()}
    if(a[0]==='auth') { console.log('Logged in to github.com account fixture'); process.exit(0); }
    if(a[0]==='repo') { console.log('main'); process.exit(0); }
    if(a[0]==='pr'&&a[1]==='list'){ const state=a[a.indexOf('--state')+1]; const head=a[a.indexOf('--head')+1];
      let hidden=0; try{hidden=Number(fs.readFileSync(${JSON.stringify(hiddenFile)},'utf8'))}catch{}
      if(hidden>0){ fs.writeFileSync(${JSON.stringify(hiddenFile)},String(hidden-1)); process.exit(0); }
      for(const p of prs()) if(p.head===head&&(state==='all'||state===p.state)) console.log('https://github.com/${REPO}/pull/'+p.n); process.exit(0); }
    if(a[0]==='pr'&&a[1]==='create'){ const mode=fs.existsSync(${JSON.stringify(createFile)})?fs.readFileSync(${JSON.stringify(createFile)},'utf8'):'ok';
      const all=prs(); const n=100+all.length;
      if(mode!=='fail') fs.writeFileSync(${JSON.stringify(prsFile)},JSON.stringify([...all,{n,head:a[a.indexOf('--head')+1],author:mode==='foreign'?'intruder':'fixture',state:'open'}]));
      const slow=/^slow:(\\d+)$/.exec(mode); if(slow) fs.writeFileSync(${JSON.stringify(hiddenFile)},slow[1]);
      if(mode==='ok') console.log('https://github.com/${REPO}/pull/'+n); else console.error('HTTP 502'); process.exit(mode==='ok'?0:1); }
    process.exit(1);`);
  const grantFile = path.join(process.env.HOME, 'materialize.json');
  installFixturePublisher(grantFile);
  const publisherDir = path.join(process.env.HOME, 'publisher-gh');
  fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', audience: 'public', mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
  const authority = { relationship_id: 'rel_fixture', ended: false, publish_grant: ['org:example-owner'] };
  const bridgeVerified = { state: 'passed', checks: [{ check_id: 'unit', state: 'passed' }] };
  const makeRow = (id, publication = 'draft') => bindCheckReceipts({ request_id: id, status: 'finished', publication_authority: authority,
    assignment: { execution_scope: 'implementation', scope_paths: ['a.txt'], title: 'Change line five', inputs: [{ github_repo: REPO, base_sha: base }] },
    report: { outcome: 'completed', summary: 'done', created_at: '2026-12-14T10:00:00.000Z', receipt_id: 'receipt_' + id, delegated_result: { requirements: { publication, pr_base: 'main' }, verification: bridgeVerified },
      workspace_evidence: { patch_artifact: { artifact_id: 'artifact-test', size: patch.length, sha256: createHash('sha256').update(patch).digest('hex') } } } },{tree:candidateTree});
  const calls = pattern => fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').split('\n').filter(l => l && pattern.test(l)).map(l => JSON.parse(l)) : [];
  const pushes = () => calls(/^\["git".*"push"/).length, creates = () => calls(/^\["gh","pr","create"/).length;
  const setTarget = value => fs.writeFileSync(targetFile, JSON.stringify(value));
  const setPrs = value => fs.writeFileSync(prsFile, JSON.stringify(value));
  const pauses = []; // the pauses between readings, recorded instead of slept
  const remoteBranches = () => git(bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/dalan');
  const reset = (target = { visibility: 'public' }, mode = 'ok') => { setTarget(target); setPrs([]); fs.writeFileSync(createFile, mode); };
  // `recheck` hands the same row back, and lets a test change the world between two reads: steps[n] runs on the nth recheck.
  const publish = (row, { steps = [], ...extra } = {}) => { let n = 0; return fixtureMaterialize({ id: row.request_id, got: row, dir: work, grantFile, download: async () => patch,
    recheck: async () => { steps[n++]?.(); return row; }, ledger: testLedger(), wait: async ms => { pauses.push(ms); }, ...extra }, patch); };
  const writes = async (label, fn) => {
    const pushed = pushes(), made = creates(), branches = remoteBranches();
    const error = await fn().then(() => assert.fail(label + ': should have been refused'), e => e);
    assert.equal(pushes(), pushed, label + ': no push'); assert.equal(creates(), made, label + ': no pull request');
    assert.equal(remoteBranches(), branches, label + ': no new branch');
    return error;
  };
  const named = async (name, fn) => { if (only && !only.has(name)) return; await fn(); ran++; console.log('ok ' + name); };
  let seq = 0; const nextId = prefix => 'readback_' + prefix + '_' + (++seq);

  // W3-04: a protected or unreadable publication namespace means no write.
  await named('W3-04', async () => {
    reset({ visibility: 'public', rules: 2 });
    const protectedError = await writes('protected namespace', () => publish(makeRow(nextId('ns'))));
    assert.equal(protectedError.refusal, 'protected_namespace'); assert.equal(protectedError.outcome, REFUSED_BEFORE_WRITE); assert.equal(protectedError.patch_available, true);
    // The read is for the very branch that would be pushed, and nothing was pushed to GitHub's namespace before it.
    const probe = calls(/rules\/branches/).at(-1)[2];
    assert.match(probe, /^repos\/example-owner\/example-repo\/rules\/branches\/dalan\/v1\/[a-f0-9]{40}$/);
    reset({ visibility: 'public', fail: true });
    const unavailable = await writes('unreadable namespace', () => publish(makeRow(nextId('ns'))));
    assert.equal(unavailable.refusal, 'namespace_unavailable'); assert.equal(unavailable.outcome, REFUSED_BEFORE_WRITE); assert.equal(unavailable.patch_available, true);
    for (const code of ['protected_namespace', 'namespace_unavailable', 'visibility_changed', 'publisher_identity_mismatch']) {
      assert.match(publicationReasonHelp(code, 'job_1'), /Fix: .+/, code + ' has a fix');
    }
    reset({ visibility: 'public', rules: 0 });
    const ok = await publish(makeRow(nextId('ns'), 'branch'));
    assert.equal(ok.published, true, 'an unprotected namespace publishes'); assert.equal(pushes(), 1);
  });

  // W3-29: the visibility read before the push is read again before each later write, and a change refuses.
  await named('W3-29', async () => {
    reset({visibility:'private'});
    const onlyObservation=await writes('private snapshot is not audience enforcement',()=>publish(makeRow(nextId('vis'),'branch')));
    assert.equal(onlyObservation.refusal,'publication_audience_unenforced');
    reset({ visibility: 'public' });
    const beforePush = await writes('visibility changed before the push', () => publish(makeRow(nextId('vis')), { steps: [() => setTarget({ visibility: 'private' })] }));
    assert.equal(beforePush.refusal, 'visibility_changed'); assert.equal(beforePush.outcome, REFUSED_BEFORE_WRITE);
    reset({ visibility: 'public' });
    const pushed = pushes(), made = creates();
    const beforeDraft = await publish(makeRow(nextId('vis')), { steps: [undefined, () => setTarget({ visibility: 'private' })] }).then(() => assert.fail('draft must be withheld'), e => e);
    assert.equal(pushes(), pushed + 1, 'the branch was pushed before the change'); assert.equal(creates(), made, 'no draft after the change');
    assert.match(beforeDraft.message, /visibility_changed/); assert.equal(beforeDraft.publicationCode, 'authority');
    // The publication record carries the visibility that was read.
    reset({ visibility: 'public' });
    const id = nextId('vis');
    const record = await publish(makeRow(id));
    assert.equal(record.visibility, 'public'); assert.equal(readPublication(grantFile, id).visibility, 'public');
    const audit = fs.readFileSync(path.join(path.dirname(grantFile), 'materialize-audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(row => row.request_id === id);
    assert.equal(audit.visibility, 'public');
  });

  // W3-33: the target read is part of the push and the draft rechecks, and every read is made as the publisher login.
  await named('W3-33', async () => {
    reset({ visibility: 'public', user: 'someone-else' });
    const wrongLogin = await writes('wrong login', () => publish(makeRow(nextId('auth'))));
    assert.equal(wrongLogin.refusal, 'publisher_identity_mismatch'); assert.equal(wrongLogin.outcome, REFUSED_BEFORE_WRITE);
    reset({ visibility: 'public' });
    const appeared = await writes('protection appears at the push recheck', () => publish(makeRow(nextId('auth')), { steps: [() => setTarget({ visibility: 'public', rules: 1 })] }));
    assert.equal(appeared.refusal, 'protected_namespace');
    reset({ visibility: 'public' });
    const pushed = pushes(), made = creates();
    const late = await publish(makeRow(nextId('auth')), { steps: [undefined, () => setTarget({ visibility: 'public', rules: 1 })] }).then(() => assert.fail('draft must be withheld'), e => e);
    assert.equal(pushes(), pushed + 1); assert.equal(creates(), made, 'no draft once the namespace is protected'); assert.match(late.message, /protected_namespace/);
    // Every gh call, reads included, ran under the publisher folder with no token from the environment.
    const ghCalls = calls(/^\["gh"/).filter(call => !(call[1] === 'auth'));
    assert.ok(ghCalls.length > 10);
    for (const call of ghCalls) {
      const env = call.at(-1);
      assert.equal(env.config, publisherDir, 'gh ' + call.slice(1, 3).join(' ') + ' used the publisher folder'); assert.equal(env.token, null);
    }
    assert.ok(calls(/"user"/).length >= 3, 'the publisher login is read again at each recheck');
  });

  // The create reply is lost and GitHub does not list the new pull request at once: read again, never create again.
  await named('slow-github', async () => {
    reset({ visibility: 'public' }, 'slow:2');
    let made = creates(), lists = calls(/"pr","list"/).length;
    pauses.length = 0;
    const found = await publish(makeRow(nextId('slow')));
    assert.match(found.pr_url, /\/pull\/100$/, 'the repeated reading finds the pull request');
    assert.equal(creates(), made + 1, 'exactly one create');
    assert.equal(calls(/"pr","list"/).length - lists, 4, 'one reading before the create, then three after it');
    assert.deepEqual(pauses, [1000, 2000]);
    // Slower than every reading: say what to do, and doing it reads the same pull request without a second create.
    reset({ visibility: 'public' }, 'slow:5');
    made = creates(); lists = calls(/"pr","list"/).length; pauses.length = 0;
    const row = makeRow(nextId('slow')), ledger = testLedger();
    const unconfirmed = await publish(row, { ledger }).then(() => assert.fail('a pull request that was never read is not reported as made'), e => e);
    assert.equal(unconfirmed.publicationCode, 'draft_unconfirmed');
    assert.match(unconfirmed.message, /Run the same command again/);
    assert.equal(creates(), made + 1, 'one create'); assert.equal(calls(/"pr","list"/).length - lists, 6);
    assert.deepEqual(pauses, [1000, 2000, 4000, 8000]);
    const again = await publish(row, { ledger });
    assert.match(again.pr_url, /\/pull\/100$/); assert.equal(creates(), made + 1, 'the same command does not create again');
  });

  // W3-38: after a failed or lost create, read every state, adopt only a pull request the publisher login opened, and never create twice.
  await named('W3-38', async () => {
    // A create that fails while another account already has a pull request for this head: not adopted, no second create.
    reset({ visibility: 'public' }, 'fail');
    let id = nextId('pr');
    // A branch-only proof cannot attribute a draft (r091-wide-draft-login-mutants): the later draft widens the stored effect and is refused before it adopts or opens anything.
    const branchLedger = testLedger();
    const first = await publish(makeRow(id, 'branch'), { ledger: branchLedger });
    setPrs([{ n: 7, head: first.branch, author: 'intruder', state: 'open' }]);
    const made = creates();
    const unattributed = await publish(makeRow(id), { ledger: branchLedger }).then(() => assert.fail('a foreign pull request must not be adopted'), e => e);
    assert.equal(unattributed.local_code, 'publication_effect_widening'); assert.equal(creates(), made, 'no create after a branch-only intent');
    // The draft intent exists once a draft was dispatched and its create failed; the same Store then reads the foreign pull request and names it, not adopts it.
    reset({ visibility: 'public' }, 'fail');
    id = nextId('pr');
    const draftLedger = testLedger();
    const draftFailed = await publish(makeRow(id), { ledger: draftLedger }).then(() => assert.fail('a failed create is not a published draft'), e => e);
    setPrs([{ n: 7, head: draftFailed.remote_effect.branch, author: 'intruder', state: 'open' }]);
    const madeAfterFail = creates();
    const foreign = await publish(makeRow(id), { ledger: draftLedger }).then(() => assert.fail('a foreign pull request must not be adopted'), e => e);
    assert.equal(foreign.publicationCode, 'attribution'); assert.equal(creates(), madeAfterFail, 'no create when the branch already existed');
    // A create that fails on a fresh branch while someone else's pull request now exists for that head: not adopted, and the create is not repeated.
    reset({ visibility: 'public' }, 'foreign');
    const raced = creates(); pauses.length = 0;
    const lostToOther = await publish(makeRow(nextId('pr'))).then(() => assert.fail('a pull request by another account must not be adopted'), e => e);
    assert.equal(lostToOther.publicationCode, 'attribution'); assert.equal(creates(), raced + 1, 'one create, never a second');
    assert.match(lostToOther.message, /did not open it/);
    assert.deepEqual(pauses, [1000, 2000, 4000, 8000], 'the list can hold the other one before ours: it is read again');
    // A create reply that is lost after the pull request was made: the publisher's own pull request is adopted, and only one create was sent.
    reset({ visibility: 'public' }, 'lose');
    id = nextId('pr');
    const createdBefore = creates();
    const adopted = await publish(makeRow(id));
    assert.match(adopted.pr_url, /\/pull\/100$/); assert.equal(creates(), createdBefore + 1, 'one create only');
    const listed = calls(/"pr","list"/).at(-1);
    assert.equal(listed[listed.indexOf('--state') + 1], 'all', 'every state is searched');
    // A draft whose create failed leaves the draft intent in the Store (r091-wide-draft-login-mutants); only a retry against that same Store may adopt.
    const failedDraft = async () => { reset({ visibility: 'public' }, 'fail'); const id = nextId('pr'), ledger = testLedger();
      const error = await publish(makeRow(id), { ledger }).then(() => assert.fail('a failed create is not a published draft'), e => e);
      return { id, ledger, branch: error.remote_effect.branch }; };
    // Create failed and the only pull request is another account's: reported, never adopted, and still one create.
    const twoPrs = await failedDraft();
    fs.rmSync(path.join(root, 'ignore'), { force: true });
    setPrs([{ n: 8, head: twoPrs.branch, author: 'intruder', state: 'open' }, { n: 9, head: twoPrs.branch, author: 'Fixture', state: 'open' }]);
    const both = await publish(makeRow(twoPrs.id), { ledger: twoPrs.ledger });
    assert.match(both.pr_url, /\/pull\/9$/, 'the publisher\'s own pull request is the one adopted, whatever the case of its login');
    // The publisher's own pull request for this branch is closed: reported (state changed), never adopted as a draft, no second create.
    const prior = await failedDraft();
    setPrs([{ n: 11, head: prior.branch, author: 'fixture', state: 'closed' }]);
    const before = creates();
    const closed = await publish(makeRow(prior.id), { ledger: prior.ledger }).then(() => assert.fail('a closed pull request is not an open draft'), e => e);
    assert.equal(closed.publicationCode, 'identity'); assert.match(closed.message, /state changed/); assert.equal(creates(), before);
    assert.equal(calls(/"pr","list"/).at(-1)[calls(/"pr","list"/).at(-1).indexOf('--state') + 1], 'all', 'a closed pull request is found only because every state is searched');
    // An attributable pull request at another head is still not adopted.
    setPrs([{ n: 12, head: prior.branch, author: 'fixture', state: 'open', sha: 'e'.repeat(40) }]);
    const moved = await publish(makeRow(prior.id), { ledger: prior.ledger }).then(() => assert.fail('a pull request at another head is not this draft'), e => e);
    assert.equal(moved.publicationCode, 'identity'); assert.equal(creates(), before);
  });

  // W3-39: a published draft link is today's reading, never verified or mergeable.
  await named('W3-39', async () => {
    const publication = { request_id: 'job_1', repo: REPO, branch: 'dalan/v1/' + 'a'.repeat(40), head_sha: 'b'.repeat(40), pr_url: 'https://github.com/' + REPO + '/pull/3' };
    assert.equal(headObservation(publication, () => 'b'.repeat(40)).state, 'current');
    const stale = headObservation(publication, () => 'c'.repeat(40));
    assert.equal(stale.state, 'stale'); assert.equal(stale.current, 'c'.repeat(40));
    assert.equal(headObservation(publication, () => { throw new Error('forge_ci_unreadable: HTTP 502'); }).state, 'unknown');
    assert.equal(headObservation(publication, () => { throw new Error('forge_ci_unreadable: gh api failed: HTTP 404 Not Found'); }).state, 'stale', 'a deleted branch is stale');
    assert.equal(headObservation({ ...publication, branch: undefined }, () => assert.fail('no branch, no read')).state, 'unknown');
    // The real read goes through gh api for the branch ref.
    const refGh = path.join(root, 'ref-gh');
    executable(refGh, `const a=process.argv.slice(2);require('node:fs').appendFileSync(${JSON.stringify(trace)},JSON.stringify(['refgh',...a])+'\\n');console.log(JSON.stringify({object:{sha:${JSON.stringify('d'.repeat(40))}}}));`);
    assert.equal(readPublishedHead({ repo: REPO, branch: publication.branch, gh: refGh }), 'd'.repeat(40));
    assert.ok(calls(/^\["refgh","api"/).some(call => call.includes(`repos/${REPO}/git/ref/heads/${publication.branch}`)));
    // dalan get: the view says stale or unknown, in the lines the requester reads.
    const grant = path.join(root, 'grant-39.json'); fs.writeFileSync(grant, '{}', { mode: 0o600 });
    const patchSha = createHash('sha256').update('p').digest('hex');
    recordPublication(grant, { request_id: 'job_1', repo: REPO, patch_sha256: patchSha, branch: publication.branch, pr_url: publication.pr_url, head_sha: publication.head_sha, generation: 1 });
    const job = { request_id: 'job_1', status: 'finished', assignment: { inputs: [{ github_repo: REPO }] }, report: { delegated_result: { verification: bridgeVerified }, workspace_evidence: { patch_artifact: { sha256: patchSha } } } };
    const forge = () => ({ checkRuns: { check_runs: [{ head_sha: publication.head_sha, name: 'ci', status: 'completed', conclusion: 'success' }], total_count: 1 }, status: { sha: publication.head_sha, total_count: 0, statuses: [] } });
    const view = readHead => readJobVerification(job, { grantFile: grant, read: forge, readHead, now: Date.now() });
    const staleText = verificationLines(view(() => 'c'.repeat(40))).join('\n');
    assert.match(staleText, /Published head: stale; the branch is now at c{12}, not the published b{12}/);
    const unknownText = verificationLines(view(() => { throw new Error('forge_ci_unreadable: HTTP 502'); })).join('\n');
    assert.match(unknownText, /Published head: unknown/);
    assert.equal(view(() => 'c'.repeat(40)).published_head.state, 'stale');
    assert.match(verificationLines(view(() => publication.head_sha)).join('\n'), /Published head: still b{12} \(branch observation, not a merge check\)/);
    for (const text of [staleText, unknownText]) assert.doesNotMatch(text.split('Published head:')[1], /verified|mergeable/i);
    // The editor result text: a published draft is read back, not "verified" or "mergeable".
    const reply = buildResultText({ request_id: 'job_1', report: { workspace_evidence: { base_sha: base, patch_artifact: { artifact_id: 'a1', size: 1, sha256: patchSha } } }, assignment: { inputs: [{ github_repo: REPO }] } },
      'worker report', Buffer.from('x'), null, { published: true, branch: publication.branch, pr_url: publication.pr_url, verified_head_sha: publication.head_sha });
    assert.match(reply, /^Published by Dalan:/); assert.match(reply, /Published head SHA: b{40} \(read back at publication; the branch may have moved since/);
    assert.doesNotMatch(reply, /verified|mergeable/i);
  });
  console.log('publication-readback-test: ' + ran + ' passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
