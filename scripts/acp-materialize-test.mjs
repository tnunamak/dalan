#!/usr/bin/env node
// Offline owner publication: all git traffic is rewritten to a local bare remote.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as bridge from '../src/acp-bridge.mjs';
import { freezePublication, publicFrozenRequirements } from '../src/delegated-frozen-requirements.mjs';
import { installFixturePublisher, ghTargetStub } from './lib/publisher-fixture.mjs';
import { testLedger } from './lib/test-ledger.mjs';
import { bindCheckReceipts } from './lib/check-receipt-fixture.mjs';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'acp-materialize-'));
const saved={...process.env};
const work=path.join(root,'work'), bare=path.join(root,'remote.git');
const remote='https://github.com/example-owner/example-repo.git';
function git(dir,...args) {
  const r=spawnSync('git',['-C',dir,...args],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr); return r.stdout.trim();
}
const executable=(file,body)=>fs.writeFileSync(file,'#!'+process.execPath+'\n'+body,{mode:0o700});
try {
  process.env.HOME=path.join(root,'home'); fs.mkdirSync(process.env.HOME);
  // Force the ambient legacy dates away from the report time, and change them before replay.
  process.env.GIT_AUTHOR_DATE=process.env.GIT_COMMITTER_DATE='1700000000 +0000';
  const reportTime='2025-10-11T07:08:09.987Z';
  git(root,'init','--bare',bare); git(root,'init','-b','main',work);
  git(work,'config','user.name','Fixture'); git(work,'config','user.email','fixture@example.invalid');
  fs.writeFileSync(path.join(work,'a.txt'),'before\n'); git(work,'add','.'); git(work,'commit','-m','base');
  git(work,'remote','add','origin',bare); git(work,'push','origin','main');
  const oldBase=git(work,'rev-parse','HEAD');
  // A second clone lacks the next commit, which is the build's pinned base.
  const behind=path.join(root,'behind'); git(root,'clone',bare,behind);
  git(behind,'config','user.name','Fixture'); git(behind,'config','user.email','fixture@example.invalid');
  git(behind,'checkout','main');
  fs.writeFileSync(path.join(work,'b.txt'),'base addition\n'); git(work,'add','.'); git(work,'commit','-m','next base'); git(work,'push','origin','main');
  const base=git(work,'rev-parse','HEAD');
  fs.writeFileSync(path.join(work,'a.txt'),'after\n');
  const patch=Buffer.from(git(work,'diff')+'\n');
  git(work,'add','a.txt');const candidateTree=git(work,'write-tree');
  git(work,'reset','HEAD','--','a.txt');git(work,'checkout','--','a.txt');
  git(work,'remote','set-url','origin',remote); git(behind,'remote','set-url','origin',remote);
  const trace=path.join(root,'git.log'), forgeTrace=path.join(root,'fake-forge.log'), fail=path.join(root,'fail-gh'),pull=path.join(root,'draft-pull');
  process.env.DALAN_GIT=path.join(root,'git-stub'); process.env.DALAN_GH=path.join(root,'gh-stub');
  executable(process.env.DALAN_GIT,`const fs=require('node:fs'),{spawnSync}=require('node:child_process');
    const args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(args)+'\\n');
    if(args.some(a=>['push','fetch','ls-remote'].includes(a))&&!args.includes(${JSON.stringify(remote)})) process.exit(91);
    const r=spawnSync('git',args.map(a=>a===${JSON.stringify(remote)}?${JSON.stringify(bare)}:a),{stdio:'inherit',env:{...process.env,...(args.includes(${JSON.stringify(remote)})?{GIT_ALLOW_PROTOCOL:'file'}:{})}});process.exit(r.status??1);`);
  executable(process.env.DALAN_GH,`const fs=require('node:fs'),{execFileSync}=require('node:child_process');const a=process.argv.slice(2);${ghTargetStub()}
    fs.appendFileSync(${JSON.stringify(forgeTrace)},JSON.stringify(a)+'\\n');
    if(a[0]==='auth') { console.log('Logged in to github.com account fixture'); process.exit(0); }
    if(a[0]==='repo') console.log('main');
    else if(fs.existsSync(${JSON.stringify(fail)})) process.exit(17);
    else if(a[1]==='create') {
      const marker=${JSON.stringify(path.join(root,'created-'))}+a[a.indexOf('--head')+1].replaceAll('/','_');
      if(fs.existsSync(marker)) process.exit(1);
      fs.writeFileSync(${JSON.stringify(pull)},JSON.stringify({head:a[a.indexOf('--head')+1],base:a[a.indexOf('--base')+1],body:a[a.indexOf('--body')+1]}));
      fs.writeFileSync(marker,'created');console.log('https://github.com/example-owner/example-repo/pull/1');
    } else if(a[1]==='list') console.log('https://github.com/example-owner/example-repo/pull/1');
    else if(a[0]==='api' && a[1]==='repos/example-owner/example-repo/pulls/1') {
      const pull=JSON.parse(fs.readFileSync(${JSON.stringify(pull)},'utf8'));
      const sha=execFileSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+pull.head],{encoding:'utf8'}).trim();
      console.log(['example-owner/example-repo',sha,pull.head,'example-owner/example-repo',pull.base,'open','true'].join(' '));
    }
    else process.exit(1);`);
  const grant=path.join(process.env.HOME,'.config/dot-bridge/materialize.json'); fs.mkdirSync(path.dirname(grant),{recursive:true});
  installFixturePublisher(grant);
  const setGrant=(mode='standing')=>fs.writeFileSync(grant,JSON.stringify({policy_revision:'fixture-1',mode,draft:true,grant:['org:example-owner']}),{mode:0o600});
  const rawRow={request_id:'materialize_acp_1',status:'finished',publication_authority:{relationship_id:'rel_fixture',ended:false,publish_grant:['org:example-owner']},assignment:{brief:'Build task: change a.txt',inputs:[{github_repo:'example-owner/example-repo',base_sha:base}]},
    worker_runs:[{command:'node --check a.mjs',exit_code:0}],report:{delegated_result:{requirements:{publication:'draft',pr_base:'main'},verification:{state:'passed',checks:[{check_id:'unit',state:'passed'}]}},outcome:'completed',receipt_id:'receipt_fixture',created_at:reportTime,summary:'Changed a.txt',workspace_evidence:{patch_artifact:{artifact_id:'artifact-test',size:patch.length,sha256:createHash('sha256').update(patch).digest('hex')}}}};
  const exactChecks=value=>bindCheckReceipts(value,{tree:candidateTree});
  const row=exactChecks(rawRow);
  const answer=async(r=row,cwd=work)=>bridge.materializeBuildResult
    ? bridge.materializeBuildResult(r,'Changed a.txt',patch,null,{ledger:testLedger(),cwd,getCurrent:async()=>r})
    : bridge.buildResultText(r,'Changed a.txt',patch);
  setGrant();
  const published=await answer();
  assert.ok(/Branch: dalan\/v1\/[0-9a-f]{40}/.test(published),'standing grant must add Branch line to the build answer');
  const publishedBranch=published.match(/Branch: (dalan\/v1\/[0-9a-f]{40})/)[1];
  assert.ok(published.includes('Draft PR: https://github.com/example-owner/example-repo/pull/1'));
  const tip=git(root,'--git-dir='+bare,'rev-parse','refs/heads/'+publishedBranch);
  assert.ok(published.includes('Published head SHA: '+tip));
  const receiptSecond=String(Math.floor(Date.parse(reportTime)/1000));
  assert.equal(git(root,'--git-dir='+bare,'show','-s','--format=%at %ct',tip),receiptSecond+' '+receiptSecond);
  const introduction='The requester can review the changes a worker made and decide whether to merge them.';
  const body=JSON.parse(fs.readFileSync(pull,'utf8')).body;
  assert.equal(body.split('\n\n')[0],introduction);
  assert.ok(!body.includes('Dalan has not verified this change'),'a job whose owner checks passed carries no unverified sentence');
  assert.ok(body.includes(row.report.workspace_evidence.patch_artifact.sha256));
  assert.ok(body.includes('Result receipt: `receipt_fixture`'));
  assert.ok(body.includes('dalan get materialize_acp_1'),'the body points at the result instead of repeating the worker');
  assert.ok(!body.includes('Worker-reported'),'no worker prose in the body');
  assert.match(body,/Dalan verification \(bridge_verified, owner host checks: unit\): passed\./);
  // The publication binding that later forge reads use: this job's sealed patch became this exact head SHA.
  const audit=fs.readFileSync(path.join(path.dirname(grant),'materialize-audit.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(audit.map(({at,...rest})=>rest),[{request_id:'materialize_acp_1',repo:'example-owner/example-repo',
    patch_sha256:row.report.workspace_evidence.patch_artifact.sha256,branch:publishedBranch,generation:1,pr_url:'https://github.com/example-owner/example-repo/pull/1',head_sha:tip,visibility:'public'}]);
  assert.equal(git(root,'--git-dir='+bare,'show','-s','--format=%b',tip),introduction);
  const pushCount=()=>fs.readFileSync(trace,'utf8').split('\n').filter(l=>l.includes('"push"')).length;
  const createCount=()=>fs.readFileSync(forgeTrace,'utf8').split('\n').filter(line=>line.startsWith('["pr","create",')).length;
  const count=pushCount(), priorCreates=createCount();
  process.env.GIT_AUTHOR_DATE=process.env.GIT_COMMITTER_DATE='1800000000 +0000';
  assert.ok((await answer()).includes('Draft PR: https://github.com/example-owner/example-repo/pull/1'));
  assert.equal(pushCount(),count,'second call pushes nothing');
  assert.equal(createCount(),priorCreates,'exact existing branch only reads back the original draft');
  assert.equal(git(root,'--git-dir='+bare,'rev-parse','refs/heads/'+publishedBranch),tip);
  const assertSealedFetch = (answer, id) => {
    const sealed = row.report.workspace_evidence.patch_artifact;
    assert.ok(answer.includes(`patch: ${sealed.size} bytes, sha256 ${sealed.sha256}, artifact ${sealed.artifact_id}`));
    assert.ok(answer.includes(`Fetch: dalan get ${id} --json >/dev/null && dalan artifact ${sealed.artifact_id} --output <file>`));
    assert.ok(!answer.includes('```diff\n') && !answer.includes(patch), 'the patch stays in the sealed artifact');
  };
  fs.unlinkSync(grant);
  const noGrant=await answer(); assert.ok(noGrant.includes('Not published: no_standing_grant')); assertSealedFetch(noGrant, row.request_id);
  assert.equal(noGrant,bridge.buildResultText(row,'Changed a.txt',patch).replace('\npatch:', '\nNot published: no_standing_grant\npatch:'),'fallback preserves the original answer');
  setGrant('per_pr'); assert.ok((await answer()).includes('Not published: per_pr_approval_required')); assert.equal(pushCount(),count);
  setGrant(); fs.writeFileSync(fail,'fail');
  const failed=await answer(exactChecks({...rawRow,request_id:'materialize_acp_fail'}));
  assert.match(failed,/Publication unverified: draft pull request not confirmed/);
  assert.match(failed,/Push command succeeded; remote head not independently verified: dalan\/v1\/[0-9a-f]{40}/);
  assert.match(failed,/A draft pull request may already exist/);
  assert.doesNotMatch(failed,/push only|dalan apply|Published head SHA/);
  assertSealedFetch(failed, 'materialize_acp_fail');
  fs.unlinkSync(fail);
  assert.notEqual(spawnSync('git',['-C',behind,'cat-file','-e',base]).status,0);
  const fetched=await answer(exactChecks({...rawRow,request_id:'materialize_acp_fetch'}),behind);
  assert.ok(/Branch: dalan\/v1\/[0-9a-f]{40}/.test(fetched),fetched);
  // M-019: the missing base is fetched into Dalan's private repository, so the owner's clone is left exactly as it was.
  assert.notEqual(spawnSync('git',['-C',behind,'cat-file','-e',base]).status,0); assert.equal(git(behind,'rev-parse','HEAD'),oldBase);
  assert.ok(fs.readFileSync(trace,'utf8').split('\n').some(l=>l.includes('"fetch","--no-tags","--no-write-fetch-head",'+JSON.stringify(remote)+','+JSON.stringify(base))));
  const badCheckout=await answer(row,root);
  assert.match(badCheckout,/Not published: could not verify publication/);
  assert.doesNotMatch(badCheckout,/verify checkout failed/);
  const noDirectory=await bridge.materializeBuildResult(row,'Changed a.txt',patch,null,{ledger:testLedger(),getCurrent:async()=>row});
  assert.match(noDirectory,/Not published: could not verify publication/);
  assert.doesNotMatch(noDirectory,/materialize requires a checkout directory/);
  // Ambiguous push remotes and stale publication authority must fail without losing evidence.
  git(work,'remote','add','duplicate',remote);
  const ambiguous=await answer();
  assert.match(ambiguous,/Not published: could not verify publication/);
  assert.doesNotMatch(ambiguous,/matching GitHub push URL/);
  git(work,'remote','remove','duplicate');
  const stale=await bridge.materializeBuildResult(row,'Changed a.txt',patch,null,{ledger:testLedger(),cwd:work,getCurrent:async()=>({...row,revised_by:'new'})});
  assert.match(stale,/Publication unverified: sealed publication inputs changed/);
  assert.ok(stale.includes('Readback found the prepared commit: '+publishedBranch));
  assert.doesNotMatch(stale,/push only|dalan apply|Published head SHA/);
  assertSealedFetch(stale, row.request_id);
  assert.match(stale,/No draft creation was attempted in this run; an earlier draft is not ruled out\./);
  assert.match(stale,/A missing readback is not permission to retry\./);
  // Project the real typed result envelope without invoking Git or a forge.
  const projected = remote_effect => bridge.buildResultText(row,'Changed a.txt',patch,null,
    {published:false,reason:'draft readback unavailable',remote_effect});
  const branch={branch:publishedBranch,branch_state:'observed',
    branch_readback:{initial:'exact_prepared_head',final:null}};
  const uncertain=projected({...branch,draft_attempted:true,draft_readback:'unconfirmed'});
  assert.match(uncertain,/A draft pull request may already exist\./);
  assert.match(uncertain,/A missing readback is not permission to retry\./);
  assert.doesNotMatch(uncertain,/No draft creation was attempted|Published head SHA|Or apply it for you/);
  const older=projected({...branch,draft_readback:'unconfirmed'});
  assert.match(older,/Draft creation history for this run is unverified\./);
  assert.doesNotMatch(older,/No draft creation was attempted|Published head SHA|Or apply it for you/);
  // A new-path install keeps the policy in the same resolved root as the CLI.
  fs.unlinkSync(grant);
  const currentGrant=path.join(process.env.HOME,'.config/dalan/materialize.json');
  fs.mkdirSync(path.dirname(currentGrant),{recursive:true});
  installFixturePublisher(currentGrant);
  fs.writeFileSync(currentGrant,JSON.stringify({policy_revision:'fixture-1',mode:'standing',draft:true,grant:['org:example-owner']}),{mode:0o600});
  const migrated=await answer(exactChecks({...rawRow,request_id:'materialize_acp_newroot'}));
  assert.match(migrated,/Branch: dalan\/v1\/[0-9a-f]{40}/);
  assert.match(migrated,/Published head SHA: [a-f0-9]{40}/);

  const priorPushes=pushCount();
  assert.match(await answer(exactChecks({...rawRow,request_id:'materialize_acp_newroot'})),/Draft PR:/);
  assert.equal(pushCount(),priorPushes,'migrated-root replay returns the original draft without repushing');
  for (const outcome of ['failed','blocked','refused_by_provider']) {
    const retained=await answer({...row,request_id:'materialize_'+outcome,
      report:{...row.report,outcome}});
    assert.match(retained,/Not published: report_not_completed/);
    assert.doesNotMatch(retained,/Published head SHA|Or apply it for you/);
    assert.ok(retained.includes('artifact-test'));
  }
  assert.equal(pushCount(),priorPushes,'typed unsuccessful results never publish automatically');
  assert.equal(git(root,'--git-dir='+bare,'rev-parse','refs/heads/main'),base);
  const draftBodies=fs.readFileSync(forgeTrace,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line)).filter(args=>args[0]==='pr'&&args[1]==='create').map(args=>args[args.indexOf('--body')+1]);
  assert.ok(draftBodies.length>1,'expected several draft pull requests in this test');
  for (const draftBody of draftBodies) assert.match(draftBody,/Dalan verification \(bridge_verified/,'every draft pull request names the owner check it was gated on');
  // M-509: a build started from an editor session on branch feature/x carries that branch as its explicit target. The bridge freezes it
  // at admission (base_ref -> pr_base), and publication sends the pull request to it, never to main and never via a default branch.
  git(work,'push',bare,'HEAD:refs/heads/feature/x'); git(work,'update-ref','refs/remotes/origin/feature/x','HEAD'); git(work,'checkout','-q','-b','feature/x'); // origin holds the session branch too (R-090)
  const producer=path.join(root,'producer.json'); fs.writeFileSync(producer,JSON.stringify({repo_selection:{exclude:[]},deny_path_terms:[]}));
  const prepared=await bridge.prepareAssignmentWithContext({cwd:work,requestId:'materialize_acp_session',brief:'[dot-build]\nChange a.txt',validUntil:'2099-01-01T00:00:00Z'},{},
    {DALAN_ACP_BUILD_OWNERS:'example-owner',DALAN_ACP_REPO_CONFIG:producer});
  git(work,'checkout','-q','main');
  assert.equal(prepared.assignment.inputs[0].base_ref,'feature/x','the session\'s branch is sent as the target');
  const frozen=publicFrozenRequirements(null,freezePublication(prepared.assignment));
  assert.equal(frozen.pr_base,'feature/x'); assert.equal(frozen.publication,'branch');
  // draft here only so the fake forge records the pull request base it was asked for.
  const sessionRow=exactChecks({...rawRow,request_id:'materialize_acp_session',assignment:{...rawRow.assignment,inputs:prepared.assignment.inputs},
    report:{...rawRow.report,delegated_result:{...rawRow.report.delegated_result,requirements:{...frozen,publication:'draft'}}}});
  assert.match(await answer(sessionRow),/Draft PR:/);
  assert.equal(JSON.parse(fs.readFileSync(pull,'utf8')).base,'feature/x','the pull request targets the session\'s branch');
  console.log('PASS ACP materialize: grant, fallback, gh failure, fetch, idempotence, remote ambiguity, stale result');
} finally {
  for(const key of Object.keys(process.env)) if(!(key in saved)) delete process.env[key];
  Object.assign(process.env,saved); fs.rmSync(root,{recursive:true,force:true});
}
