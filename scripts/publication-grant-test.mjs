#!/usr/bin/env node
import {fixtureMaterialize} from './lib/w4-publication-fixture.mjs';
// D10: publication needs the work's own current grant, not only the owner's install file. Offline: a local bare remote
// stands in for GitHub and a fake gh records every call, so "no effect" means zero push and zero PR calls.
import assert from 'node:assert/strict';
import { buildResultText, materializeBuildResult as defaultMaterializeBuildResult } from '../src/acp-bridge.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { materialize } from '../src/patch-apply.mjs';
import { installFixturePublisher, ghTargetStub } from './lib/publisher-fixture.mjs';
import { testLedger } from './lib/test-ledger.mjs';
import { bindCheckReceipts } from './lib/check-receipt-fixture.mjs';
const materializeBuildResult=(row,text,patch,proseCheck,options)=>defaultMaterializeBuildResult(row,text,patch,proseCheck,options,
  {materializeResult:args=>fixtureMaterialize(args,patch)});
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'publication-grant-')));
const saved = { ...process.env };
const remote = 'https://github.com/example-owner/example-repo.git';
const git = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const executable = (file, body) => fs.writeFileSync(file, '#!' + process.execPath + '\n' + body, { mode: 0o700 });
try {
  process.env.HOME = path.join(root, 'home'); fs.mkdirSync(process.env.HOME);
  process.env.TMPDIR = path.join(root, 'scratch'); fs.mkdirSync(process.env.TMPDIR);
  const bare = path.join(root, 'remote.git'), work = path.join(root, 'work'), trace = path.join(root, 'trace.log');
  git(root, 'init', '--bare', bare); git(root, 'init', '-b', 'main', work);
  git(work, 'config', 'user.name', 'Fixture'); git(work, 'config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(work, 'a.txt'), 'before\n'); fs.writeFileSync(path.join(work, 'b.txt'), 'before\n');
  git(work, 'add', '.'); git(work, 'commit', '-m', 'base'); git(work, 'remote', 'add', 'origin', bare); git(work, 'push', 'origin', 'main');
  const base = git(work, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(work, 'a.txt'), 'after\n');
  const patch = Buffer.from(git(work, 'diff') + '\n');
  git(work,'add','a.txt');const candidateTree=git(work,'write-tree');
  git(work,'reset','HEAD','--','a.txt');git(work,'checkout','--','a.txt');
  git(work, 'remote', 'set-url', 'origin', remote);
  process.env.DALAN_GIT = path.join(root, 'git-stub'); process.env.DALAN_GH = path.join(root, 'gh-stub');
  executable(process.env.DALAN_GIT, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const args=process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['git',...args])+'\\n');
    if(fs.existsSync(${JSON.stringify(path.join(root,'private-failure'))}) && args.includes('--show-toplevel')) {
      console.error('synthetic local detail at /private/fixture/path');process.exit(43);
    }
    if(fs.existsSync(${JSON.stringify(path.join(root,'remove-denied'))}) && args.includes('worktree') && args.includes('remove')) {
      console.error('synthetic local cleanup detail');process.exit(44);
    }
    if(fs.existsSync(${JSON.stringify(path.join(root,'serial-latency'))}))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,500);
    if(fs.existsSync(${JSON.stringify(path.join(root,'stall-verification'))}) && args.includes('ls-remote') && args.at(-1).startsWith('refs/heads/dalan/') &&
      spawnSync('git',['--git-dir',${JSON.stringify(bare)},'show-ref','--verify',args.at(-1)]).status===0) {
      setTimeout(()=>process.exit(88),30000);
    } else {
      const r=spawnSync('git',args.map(a=>a===${JSON.stringify(remote)}?${JSON.stringify(bare)}:a),{stdio:'inherit',env:{...process.env,...(args.includes(${JSON.stringify(remote)})?{GIT_ALLOW_PROTOCOL:'file'}:{})}});
      if(r.status===0 && args.includes('push') && fs.existsSync(${JSON.stringify(path.join(root,'lost-push-reply'))})) process.exit(45);
      process.exit(r.status??1);
    }`);
  executable(process.env.DALAN_GH, `const fs=require('node:fs');const a=process.argv.slice(2);${ghTargetStub()}fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['gh',...a])+'\\n');
    if(a[0]==='auth') { console.log('Logged in to github.com account fixture'); process.exit(0); }
    if(a[0]==='repo') console.log('main');
    else if(a[0]==='pr'&&a[1]==='list') {
      // Honest lookup: the pull requests this fake already created for the asked head, none otherwise.
      const head=a[a.indexOf('--head')+1];
      for(const x of fs.readFileSync(${JSON.stringify(trace)},'utf8').trim().split('\\n').map(l=>JSON.parse(l)))
        if(x[0]==='gh'&&x[1]==='pr'&&x[2]==='create'&&x[x.indexOf('--head')+1]===head) console.log('https://github.com/example-owner/example-repo/pull/1');
    } else if(a[1]==='create') {
      if(fs.existsSync(${JSON.stringify(path.join(root,'move-head'))})) {
        const branch=a[a.indexOf('--head')+1];
        const r=require('node:child_process').spawnSync('git',['--git-dir',${JSON.stringify(bare)},'update-ref','refs/heads/'+branch,${JSON.stringify(base)}]);
        if(r.status!==0)process.exit(1);
      }
      console.log('https://github.com/example-owner/example-repo/pull/1');
    } else if(a[0]==='api') {
      const lines=fs.readFileSync(${JSON.stringify(trace)},'utf8').trim().split('\\n').map(x=>JSON.parse(x));
      const branch=lines.filter(x=>x[0]==='gh'&&x[2]==='create').at(-1);const name=branch[branch.indexOf('--head')+1];
      const sha=require('node:child_process').spawnSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+name],{encoding:'utf8'}).stdout.trim();
      const foreign=fs.existsSync(${JSON.stringify(path.join(root,'foreign-pr'))});
      let mutation='';try{mutation=fs.readFileSync(${JSON.stringify(path.join(root,'pr-mutation'))},'utf8');}catch{}
      console.log([(foreign?'foreign-owner/example-repo':'example-owner/example-repo'),sha,
        mutation==='head-ref'?'other-branch':name,
        mutation==='base-repo'?'foreign-owner/example-repo':'example-owner/example-repo',
        mutation==='base-ref'?'other-base':'main',mutation==='closed'?'closed':'open',mutation==='ready'?'false':'true'].join(' '));
    } else process.exit(1);`);
  const installFile = path.join(process.env.HOME, 'install-grant.json');
  installFixturePublisher(installFile);
  fs.writeFileSync(installFile, JSON.stringify({ policy_revision: 'fixture-1', audience: 'public', mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
  const grantedAuthority = { relationship_id: 'rel_fixture', ended: false, publish_grant: ['org:example-owner'] };
  const exactChecks=value=>bindCheckReceipts(value,{tree:candidateTree});
  const makeRow = (id, over = {}) => exactChecks({ request_id: id, status: 'finished', publication_authority: grantedAuthority,
    assignment: { execution_scope: 'implementation', scope_paths: ['a.txt'], title: 'Change a', inputs: [{ github_repo: 'example-owner/example-repo', base_sha: base }] },
    report: { delegated_result: { requirements:{publication:'draft',pr_base:'main'}, verification: { state: 'passed', checks: [{ check_id: 'unit', state: 'passed' }] } }, outcome: 'completed', summary: 'Changed a.txt', receipt_id: 'receipt_' + id, workspace_evidence: { patch_artifact: { artifact_id: 'artifact-test', size: patch.length, sha256: createHash('sha256').update(patch).digest('hex') } } }, ...over });
  const calls = pattern => fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').split('\n').filter(l => l && pattern.test(l)).length : 0;
  const pushes = () => calls(/^\["git".*"push"/), drafts = () => calls(/^\["gh","pr","create"/);
  const publish = (row, recheck = async () => row, extra = {}) => fixtureMaterialize({ id: row.request_id, got: row, dir: work, grantFile: installFile, download: async () => patch, recheck, ledger: testLedger(), ...extra }, patch);
  const nothing = async (row, reason, label) => {
    const before = [pushes(), drafts()], result = await publish(row);
    assert.equal(result.published, false, label); assert.equal(result.reason, reason, label);
    assert.deepEqual([pushes(), drafts()], before, label + ': no push and no draft PR');
    assert.ok(result.files.includes('a.txt'), label + ': the patch and its file list are kept');
    return result;
  };

  const ownerGrant=path.join(process.env.HOME,'.config/dot-bridge/materialize.json');
  fs.mkdirSync(path.dirname(ownerGrant),{recursive:true});fs.copyFileSync(installFile,ownerGrant);
  installFixturePublisher(ownerGrant);

  const beforeIdentity = [pushes(), drafts()];
  let identityDownloads = 0;
  const identityDownload = async () => { identityDownloads++; return patch; };
  const requested = makeRow('pubgrant_identity');
  const other = { ...requested, request_id: 'pubgrant_other_fixture' };
  await assert.rejects(publish(other, undefined, {id:requested.request_id, download:identityDownload}), /requested work/);
  assert.equal(identityDownloads, 0, 'wrong receipt must stop before a download');
  await assert.rejects(publish(requested, async () => other, {download:identityDownload}), /result changed before publication; nothing pushed/);
  assert.equal(identityDownloads, 1, 'matching entry receipt may download its sealed patch');
  assert.deepEqual([pushes(), drafts()], beforeIdentity, 'identity checks cause no fake publication effects');

  // Current work grant + install file + in-scope patch: branch and draft PR, no prompt.
  const ok = await publish(makeRow('pubgrant_ok_1'));
  assert.equal(ok.published, true); assert.match(ok.branch, /^dalan\/v1\/[a-f0-9]{40}$/); assert.match(ok.pr_url, /\/pull\/1$/);
  assert.equal(pushes(), 1); assert.equal(drafts(), 1);
  const pushed = git(root, 'ls-remote', bare, 'refs/heads/' + ok.branch).split(/\s+/)[0];
  assert.equal(ok.verified_head_sha, pushed, 'published receipt identifies the verified remote commit');
  const originalWorkerReport = 'Changed a.txt. I did not publish anything. Apply this patch yourself.';
  const publishedText = buildResultText(makeRow('pubgrant_ok_1'), originalWorkerReport, patch, null, ok);
  assert.match(publishedText, /^Published by Dalan:/);
  assert.ok(publishedText.indexOf('Published head SHA:') < publishedText.indexOf(originalWorkerReport));
  assert.match(publishedText, /Worker report \(before publication readback\):/);
  assert.ok(publishedText.includes(originalWorkerReport), 'original worker evidence is preserved');
  assert.ok(publishedText.includes('Branch: ' + ok.branch));
  assert.ok(publishedText.includes('Draft PR: ' + ok.pr_url));
  assert.ok(publishedText.includes('Published head SHA: ' + pushed));
  assert.doesNotMatch(publishedText, /git apply|push only|dalan apply/);
  assert.match(publishedText, /dalan decide pubgrant_ok_1/);
  assert.match(buildResultText(makeRow('pubgrant_unpublished'), 'Changed a.txt', patch, null,
    {published:false,reason:'no_work_grant'}), /git apply[\s\S]*dalan apply/);


  // The real owner-side effect path must respect the server's lineage restriction even with a standing grant.
  const attachmentReason='attachment_standing_publication_forbidden';
  for (const id of ['pubgrant_attachment_original','pubgrant_attachment_followup']) {
    const row=makeRow(id,{publication_authority:{...grantedAuthority,publish_restriction:attachmentReason}});
    await nothing(row,attachmentReason,'local context '+id);
    const text=buildResultText(row,'Changed a.txt',patch);
    assert.match(text,/owner attachment verification path/);
    assert.doesNotMatch(text,/git apply|dalan apply|dalan accept/);
  }
  const beforeAttachmentRefresh=[pushes(),drafts()];
  const refresh=makeRow('pubgrant_attachment_refresh');
  await assert.rejects(publish(refresh,async()=>({...refresh,publication_authority:{
    ...grantedAuthority,publish_restriction:attachmentReason}})), /authority changed before publication.*nothing pushed/);
  assert.deepEqual([pushes(),drafts()],beforeAttachmentRefresh);

  // The install file alone is not authority.
  await nothing(makeRow('pubgrant_none_1', { publication_authority: null }), 'no_work_grant', 'no relationship');
  await nothing(makeRow('pubgrant_none_2', { publication_authority: { ...grantedAuthority, publish_grant: null } }), 'no_work_grant', 'relationship without a publish grant');
  await nothing(makeRow('pubgrant_wrong_1', { publication_authority: { ...grantedAuthority, publish_grant: ['org:someone-else', 'repo:example-owner/other-repo'] } }), 'no_work_grant', 'grant for other repos');
  await nothing(makeRow('pubgrant_ended_1', { publication_authority: { ...grantedAuthority, ended: true } }), 'relationship_ended', 'ended relationship');
  const standingGrant = fs.readFileSync(installFile);
  const installRevoked = makeRow('pubgrant_install_revoked');
  const beforeRevoke = [pushes(), drafts()];
  await assert.rejects(publish(installRevoked, async () => {
    fs.unlinkSync(installFile);
    return installRevoked;
  }), /authority changed before publication \(no_standing_grant\); nothing pushed/);
  assert.deepEqual([pushes(), drafts()], beforeRevoke);
  assert.deepEqual(installRevoked.publication_authority, grantedAuthority);
  fs.writeFileSync(installFile, standingGrant, {mode:0o600});
  // Sharing is independent of publication, so a publication grant needs no input sharing grant.
  await nothing(makeRow('pubgrant_share_only', {
    publication_authority: { ...grantedAuthority, publish_grant: null },
    share_grant: ['example-owner/example-repo'],
  }), 'no_work_grant', 'sharing consent gives no publication authority');


  // Both workers use the same ACP result materializer. Keep the local patch
  // when a valid build falls outside this synthetic relationship's grant.
  const assertKeptWithoutPublication = (text, row) => {
    const sealed = row.report.workspace_evidence.patch_artifact;
    assert.ok(text.includes(`patch: ${sealed.size} bytes, sha256 ${sealed.sha256}, artifact ${sealed.artifact_id}`));
    assert.ok(text.includes(`Fetch: dalan get ${row.request_id} --json >/dev/null && dalan artifact ${sealed.artifact_id} --output <file>`));
    assert.ok(!text.includes(patch.toString('utf8')), 'the sealed patch is not copied into the transcript');
    assert.match(text, /Not published: no_work_grant/);
    assert.doesNotMatch(text, /Published by Dalan|^Branch:|^Draft PR:|^Published head SHA:/m);
  };
  for (const worker of ['dot', 'muse']) {
    const id = `pubgrant_${worker}_outside_1`;
    const row = makeRow(id, {
      worker,
      target_worker: worker,
      publication_authority: { ...grantedAuthority, publish_grant: ['repo:example-owner/another-repo'] },
    });
    const refsBefore = git(root, 'ls-remote', bare, 'refs/heads/*');
    const operationsBefore = [pushes(), drafts()];
    const text = await materializeBuildResult(row, 'Changed a.txt', patch, null, { ledger: testLedger(),
      cwd: work, getCurrent: async () => row,
    });
    assertKeptWithoutPublication(text, row);
    assert.throws(() => assertKeptWithoutPublication(`${text}\nPublished by Dalan.`, row),
      { name: 'AssertionError' }, `${worker}: the assertion detects a false publication claim`);
    assert.deepEqual([pushes(), drafts()], operationsBefore, `${worker}: no push or draft requested`);
    assert.equal(git(root, 'ls-remote', bare, 'refs/heads/*'), refsBefore, `${worker}: remote refs unchanged`);
  }
  // A per_pr owner who approves still needs the work grant.
  fs.writeFileSync(installFile, JSON.stringify({ policy_revision: 'fixture-1', audience: 'public', mode: 'per_pr', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
  const refused = await publish(makeRow('pubgrant_perpr_1', { publication_authority: null }), undefined, { approve: true });
  assert.equal(refused.published, false); assert.equal(refused.reason, 'no_work_grant'); assert.equal(pushes(), 1);
  fs.writeFileSync(installFile, JSON.stringify({ policy_revision: 'fixture-1', audience: 'public', mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });

  // A patch outside the work's scope is kept as a patch and never pushed.
  const outsideRow = makeRow('pubgrant_scope_1'); outsideRow.assignment.scope_paths = ['b.txt'];
  const outside = await nothing(outsideRow, 'patch_outside_scope', 'out-of-scope patch');
  assert.deepEqual(outside.decision.outside_scope, ['a.txt']);

  // Withdrawn after the check but before the push: nothing is pushed.
  const early = makeRow('pubgrant_early_1'), before = [pushes(), drafts()];
  await assert.rejects(publish(early, async () => ({ ...early, publication_authority: { ...grantedAuthority, publish_grant: null } })), /authority changed before publication \(no_work_grant\); nothing pushed/);
  assert.deepEqual([pushes(), drafts()], before);

  // Withdrawn between push and PR: the branch exists, no PR opens, and the report says exactly that.
  const late = makeRow('pubgrant_late_1'); let reads = 0;
  await assert.rejects(publish(late, async () => ++reads < 2 ? late : { ...late, publication_authority: { ...grantedAuthority, ended: true } }),
    /branch dalan\/v1\/[a-f0-9]{40} exists; draft pull request not confirmed\. .*relationship_ended.*the branch was pushed, so it exists, but no draft pull request was opened/);
  assert.equal(pushes(), before[0] + 1); assert.equal(drafts(), before[1], 'no draft PR after the grant ended');
  const lostAuthority = makeRow('pubgrant_late_reply_1');
  const beforeLostAuthority = [pushes(), drafts()];
  reads = 0;
  const lostAuthorityReply = await materializeBuildResult(lostAuthority, 'Changed a.txt', patch, null, { ledger: testLedger(),
    cwd: work,
    getCurrent: async () => ++reads < 2 ? lostAuthority : {
      ...lostAuthority, publication_authority: {...grantedAuthority, ended:true},
    },
  });
  assert.deepEqual([pushes(), drafts()], [beforeLostAuthority[0]+1, beforeLostAuthority[1]]);
  const lateBranch = /remote head not independently verified: (dalan\/v1\/[a-f0-9]{40})/.exec(lostAuthorityReply)?.[1];
  assert.ok(lateBranch, 'the reply names the branch that was pushed');
  assert.match(git(root, 'ls-remote', bare, 'refs/heads/' + lateBranch), /^[a-f0-9]{40}/);
  assert.match(lostAuthorityReply, /Publication unverified: publication authority changed/);
  assert.match(lostAuthorityReply, /Push command succeeded; remote head not independently verified: dalan\/v1\//);
  assert.match(lostAuthorityReply, /Check the existing branch and any draft before retrying/);
  assert.match(lostAuthorityReply, /patch: .*artifact artifact-test/);
  assert.doesNotMatch(lostAuthorityReply, /dalan apply|push only|Published head SHA:/);
  fs.writeFileSync(path.join(root,'lost-push-reply'),'fixture');
  const lostPush = makeRow('pubgrant_lost_push_1'), beforeLostPush = [pushes(), drafts()];
  const lostPushReply = await materializeBuildResult(lostPush, 'Changed a.txt', patch, null, { ledger: testLedger(),
    cwd:work, getCurrent:async()=>lostPush,
  });
  fs.unlinkSync(path.join(root,'lost-push-reply'));
  assert.deepEqual([pushes(), drafts()], [beforeLostPush[0]+1, beforeLostPush[1]]);
  const lostBranch = /Branch push unconfirmed: (dalan\/v1\/[a-f0-9]{40})/.exec(lostPushReply)?.[1];
  assert.ok(lostBranch, 'the reply names the branch whose push was not confirmed');
  assert.match(git(root, 'ls-remote', bare, 'refs/heads/' + lostBranch), /^[a-f0-9]{40}/);
  assert.match(lostPushReply, /Check the existing branch and any draft before retrying/);
  assert.doesNotMatch(lostPushReply, /dalan apply|push only|Published head SHA:/);

  fs.writeFileSync(path.join(root,'move-head'),'fixture');
  const movedLedger = testLedger();
  await assert.rejects(publish(makeRow('pubgrant_moved_1'), undefined, { ledger: movedLedger }), /draft identity or state changed; publication not verified/);
  fs.unlinkSync(path.join(root,'move-head'));
  // W3-43: the draft at this ref has another head, so the live path records the contradiction and the lineage ends.
  const moved = (await movedLedger.peek({ op_id: 'pubgrant_moved_1~1' })).op;
  assert.equal(moved?.terminal, 'observed_conflict', 'a draft with another head ends the publication as observed_conflict');
  fs.writeFileSync(path.join(root,'foreign-pr'),'fixture');
  await assert.rejects(publish(makeRow('pubgrant_fork_1')), /draft identity or state changed; publication not verified/);
  fs.unlinkSync(path.join(root,'foreign-pr'));
  for(const mutation of ['head-ref','base-repo','base-ref','closed','ready']) {
    fs.writeFileSync(path.join(root,'pr-mutation'),mutation);
    const row=makeRow('pubgrant_'+mutation.replace('-','_')+'_1');
    const mutationLedger=testLedger();
    const reply=await materializeBuildResult(row,'Changed a.txt',patch,null,{ledger:mutationLedger,cwd:work,getCurrent:async()=>row});
    assert.match(reply,/Publication unverified:.*draft identity or state changed/);
    // W3-43: only another head or base contradicts the intent; a closed or ready draft is a state change, not a conflict.
    const mutated=(await mutationLedger.peek({op_id:row.request_id+'~1'})).op;
    assert.equal(mutated?.terminal==='observed_conflict',['base-repo','base-ref'].includes(mutation),'conflict recorded for '+mutation);
    assert.match(reply,/Check the existing branch and any draft before retrying/);
    assert.doesNotMatch(reply,/dalan apply|push only/);
    assert.doesNotMatch(reply,/Published head SHA:/);
  }
  fs.unlinkSync(path.join(root,'pr-mutation'));

  fs.writeFileSync(path.join(root,'private-failure'),'fixture');
  const failed=makeRow('pubgrant_private_failure_1');
  const failedReply=await materializeBuildResult(failed,'Changed a.txt',patch,null,{ledger:testLedger(),cwd:work,getCurrent:async()=>failed});
  assert.match(failedReply,/Not published:.*could not verify publication/i);
  assert.doesNotMatch(failedReply,/synthetic local detail|\/private\/fixture\/path/);
  assert.match(failedReply,/git apply[\s\S]*dalan apply/);
  fs.unlinkSync(path.join(root,'private-failure'));

  fs.writeFileSync(path.join(root,'serial-latency'),'fixture');
  const slow=makeRow('pubgrant_serial_deadline_1'),beforeSlow=[pushes(),drafts()];
  const serialStarted=Date.now();
  const slowReply=await materializeBuildResult(slow,'Changed a.txt',patch,null,
    {ledger:testLedger(),cwd:work,getCurrent:async()=>slow,timeoutMs:1900});
  assert.match(slowReply,/Not published:.*deadline/i);
  assert.match(slowReply,/git apply[\s\S]*dalan apply/);
  assert.deepEqual([pushes(),drafts()],beforeSlow,'the cumulative budget must expire before any publication');
  assert(Date.now()-serialStarted<3800,'slow sequential lookup cannot renew the watchdog');
  fs.unlinkSync(path.join(root,'serial-latency'));

  fs.writeFileSync(path.join(root,'stall-verification'),'fixture');
  const stalled=makeRow('pubgrant_stalled_1');
  const started=Date.now();
  const timedText=await materializeBuildResult(stalled,'Changed a.txt',patch,null,{ledger:testLedger(),cwd:work,getCurrent:async()=>stalled,timeoutMs:6500});
  assert.match(timedText,/Publication unverified:.*deadline reached/);
  // The deadline may land on the final readback or on an earlier ledger round trip; both stages claim only what was verified.
  const atReadback=/^Final branch readback did not confirm the prepared commit: dalan\/v1\/[a-f0-9]{40}\.$/m.test(timedText);
  if(atReadback) assert.match(timedText,/^Readback found the expected open draft at the time checked\.$/m);
  else {
    assert.match(timedText,/^Push command succeeded; remote head not independently verified: dalan\/v1\/[a-f0-9]{40}\.$/m);
    assert.match(timedText,/^No draft creation was attempted in this run; an earlier draft is not ruled out\.$/m);
  }
  assert.match(timedText,/Check the existing branch and any draft before retrying/);
  assert.doesNotMatch(timedText,/dalan apply|push only/);
  assert.doesNotMatch(timedText,/Published head SHA:/);
  assert(Date.now()-started<8500,'stalled verification returns a usable patch reply within the bound');
  fs.unlinkSync(path.join(root,'stall-verification'));

  const stalledAuthority=makeRow('pubgrant_stalled_authority_1');
  const beforeAuthority=[pushes(),drafts()];
  let authorityReads=0, authorityAborted=false;
  const authorityReply=await materializeBuildResult(stalledAuthority,'Changed a.txt',patch,null,
    {ledger:testLedger(),cwd:work,timeoutMs:6500,getCurrent:({signal})=>{
      if(++authorityReads===1) return stalledAuthority;
      return new Promise(resolve=>signal.addEventListener('abort',()=>{
        authorityAborted=true;
        resolve(stalledAuthority);
      },{once:true}));
    }});
  assert.equal(authorityReads,2);
  assert.equal(authorityAborted,true);
  assert.deepEqual([pushes(),drafts()],[beforeAuthority[0]+1,beforeAuthority[1]]);
  assert.match(authorityReply,/Publication unverified:.*deadline reached/);
  assert.match(authorityReply,/Push command succeeded; remote head not independently verified: dalan\/v1\/[a-f0-9]{40}/);
  assert.doesNotMatch(authorityReply,/draft pull request may already exist|dalan apply|push only/);
  assert.doesNotMatch(authorityReply,/Published head SHA:/);

  fs.writeFileSync(path.join(root,'remove-denied'),'fixture');
  for(const verified of [false,true]) {
    const retained=makeRow('pubgrant_cleanup_'+Number(verified));
    let reads=0;
    const reply=await materializeBuildResult(retained,'Changed a.txt',patch,null,{ledger:testLedger(),cwd:work,getCurrent:async()=>{
      if(++reads===1||verified) return retained;
      return {...retained,publication_authority:{...grantedAuthority,ended:true}};
    }});
    assert.match(reply,/Temporary checkout cleanup is pending/);
    assert.doesNotMatch(reply,/synthetic local cleanup detail|dalan-materialize-/);
    if(verified) {
      assert.match(reply,/Published by Dalan:/);
      assert.doesNotMatch(reply,/dalan apply/);
    } else {
      assert.match(reply,/Publication unverified: publication authority changed/);
      assert.match(reply,/Check the existing branch and any draft before retrying/);
      assert.doesNotMatch(reply,/dalan apply|push only/);
    }
    const [pending,...extra]=fs.readdirSync(process.env.TMPDIR);
    assert.match(pending,/^dalan-materialize-/);
    assert.deepEqual(extra,[]);
    const temp=path.join(process.env.TMPDIR,pending), receipt=path.join(temp,'cleanup.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(receipt,'utf8')),{checkout:work,worktree:path.join(temp,'checkout')});
    assert.equal(fs.statSync(receipt).mode&0o777,0o600);
    const worktrees=()=>git(work,'worktree','list','--porcelain').split('\n').filter(line=>line.startsWith('worktree '));
    // W3-21: the leftover registration lives in the private preparation repository, never in the owner's checkout.
    assert.deepEqual(worktrees(),['worktree '+work]);
    const privateWorktrees=git(path.join(temp,'prep.git'),'worktree','list','--porcelain').split('\n').filter(line=>line.startsWith('worktree '));
    assert.ok(privateWorktrees.includes('worktree '+path.join(temp,'checkout')));
    fs.rmSync(temp,{recursive:true});
    assert.deepEqual(worktrees(),['worktree '+work]);
  }
  fs.unlinkSync(path.join(root,'remove-denied'));

  console.log('PASS publication grant: current work grant required, fail closed, scope, revoke before push and between push and PR');
} finally {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved); fs.rmSync(root, { recursive: true, force: true });
}
