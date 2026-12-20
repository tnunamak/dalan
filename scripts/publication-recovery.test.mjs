import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {recordPublication,readJobVerificationWithRecovery,verificationLines} from '../src/forge-verification.mjs';

const REPO='example-owner/example-repo', ID='req_forge_verify_01';
const OLD='a'.repeat(40), NEW='b'.repeat(40), PATCH='c'.repeat(64), OTHER_PATCH='d'.repeat(64);
const NOW=Date.parse('2026-12-14T12:00:00.000Z');
const job=()=>({request_id:ID,status:'finished',assignment:{inputs:[{github_repo:REPO,base_sha:'e'.repeat(40)}]},
  report:{outcome:'completed',workspace_evidence:{patch_artifact:{sha256:PATCH}},
    delegated_result:{verification:{state:'not_run',reason:'owner_plan_not_recorded',plan:null,checks:[]}}}});
const publication=()=>({request_id:ID,repo:REPO,patch_sha256:PATCH,branch:'dalan/'+ID,
  pr_url:`https://github.com/${REPO}/pull/7`,head_sha:NEW});

test('read-only fallback recovers an exact draft after the local audit append failed', async t => {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'publication-recovery-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const grant=path.join(tmp,'materialize.json'), log=path.join(tmp,'materialize-audit.jsonl');
  fs.mkdirSync(log);
  const recorded=publication();
  assert.throws(()=>recordPublication(grant,recorded),{code:'EISDIR'});
  const {encodePublicationRef}=await import('../src/publication-ref.mjs');
  const [owner,name]=REPO.split('/');
  const fields=[owner,'github.com',owner,name,owner,name,'refs/heads/main','e'.repeat(40),ID,1,NEW];
  const encoded=encodePublicationRef(fields);
  const op={op_id:ID+'~1',generation:1,request_id:ID,repo:REPO,branch_ref:encoded.ref,commit_oid:NEW,
    intent_sha256:encoded.sha256,intent_fields:fields,created_ms:NOW-60_000,
    stage:'observed_draft',terminal:'published',pr_url:recorded.pr_url,binding:{schema:'dalan.publication_binding.v1',
      repo_name_at_reserve:REPO, effect:{declared:'draft',selected:'draft'}, sealed_patch_sha256:PATCH,
      base:{repo_id:101,owner_id:202,ref:'refs/heads/main',oid:fields[7]},head:{repo_id:101,owner_id:202}}};
  const pr={html_url:recorded.pr_url,number:7,state:'open',draft:true,merged:false,head:{sha:NEW,ref:encoded.ref.slice(11),repo:{id:101,owner:{id:202},full_name:REPO}},
    base:{ref:'main',repo:{id:101,owner:{id:202},full_name:REPO}}};
  let forgeCalls=0;
  const opt={grantFile:grant,now:NOW,readOperation:async ()=>op,readPull:()=>{forgeCalls++;return pr;},
    read:()=>({checkRuns:{total_count:1,check_runs:[{head_sha:NEW,name:'unit',status:'completed',conclusion:'success'}]},
      status:{sha:NEW,total_count:0,statuses:[]}}),readHead:()=>NEW};
  const recover=readJobVerificationWithRecovery;
  const found=await recover(job(),opt);
  assert.equal(found.label,'forge_ci');
  assert.equal(found.published_head.published,NEW);
  for(const [current,state] of [
    [{state:'closed',draft:true,merged:false},'historical_closed'],
    [{state:'open',draft:false,merged:false},'historical_promoted'],
    [{state:'closed',draft:false,merged:true},'historical_merged'],
    [{state:undefined,draft:true,merged:undefined},'unknown'],
  ]) {
    const prior=await recover(job(),{...opt,readPull:()=>({...pr,...current})});
    assert.equal(prior.label,'forge_ci','exact historical commit evidence remains readable');
    assert.equal(prior.evidence.find(entry=>entry.label==='forge_ci').head_sha,NEW);
    assert.equal(prior.published_head.state,'current','branch head observation does not establish draft status');
    const lines=verificationLines(prior).join('\n');
    assert.doesNotMatch(lines,/a draft link/);
    assert.deepEqual(prior.publication_pr,{state,url:recorded.pr_url,observed_at:new Date(NOW).toISOString()});
    assert.match(lines,state==='unknown'?/PR state unknown/:/historical/);
  }
  assert.deepEqual(found.publication_pr,{state:'open_draft',url:recorded.pr_url,observed_at:new Date(NOW).toISOString()});
  for(const bad of [{...op,binding:{...op.binding,sealed_patch_sha256:OTHER_PATCH}},
    {...op,binding:{...op.binding,effect:{declared:'draft',selected:'branch'}}},{...op,commit_oid:OLD},
    {...op,binding:{...op.binding,sealed_patch_sha256:undefined}}]) {
    const result=await recover(job(),{...opt,readOperation:async ()=>bad});
    assert.equal(result.label,'not_run');
  }
  assert.equal(forgeCalls,1);
  const changed=await recover(job(),{...opt,readPull:()=>({...pr,head:{...pr.head,sha:OLD}})});
  assert.equal(changed.label,'not_run');
  const later={...op,generation:2,op_id:ID+'~2',stage:'observed_branch',pr_url:null};
  const conflict=await recover(job(),{...opt,readOperation:async ()=>later});
  assert.equal(conflict.label,'not_run');
  assert.equal(fs.statSync(log).isDirectory(),true);
});

test('latest operation read keeps sealed patch immutable and does not settle its clock', async () => {
  const {DatabaseSync}=await import('node:sqlite');
  const {createPublicationOperations,migratePublicationOperations,migratePublicationBinding}=await import('../src/publication-operations.mjs');
  const {bindingMismatch}=await import('../src/publication-binding.mjs');
  const db=new DatabaseSync(':memory:');
  try {
    migratePublicationOperations(db);
    migratePublicationBinding(db);
    let clock=NOW;
    const ledger=createPublicationOperations({db,clock:()=>clock,transaction:run=>run()});
    const [owner,name]=REPO.split('/');
    const fields=[owner,'github.com',owner,name,owner,name,'refs/heads/main','e'.repeat(40),ID,1,NEW];
    const accepted=ledger.reserve({stage:'branch',request_id:ID,repo:REPO,fields,binding:{sealed_patch_sha256:PATCH}});
    assert.equal(accepted.ok,true);
    clock+=3_600_000;
    const latest=ledger.latestForRequest(ID);
    assert.equal(latest.binding.sealed_patch_sha256,PATCH);
    assert.equal(latest.stage,'reserved_branch');
    assert.equal(latest.terminal,null);
    assert.deepEqual(latest.observations,[]);
    assert.equal(ledger.latestForRequest('unknown_request'),null);
    assert.deepEqual(bindingMismatch(latest.binding,{sealed_patch_sha256:OTHER_PATCH}),['sealed_patch_sha256']);
    assert.deepEqual(bindingMismatch(latest.binding,{}),['sealed_patch_sha256']);
    assert.deepEqual(bindingMismatch({},latest.binding),[],'legacy operations are not upgraded by a new client');
  } finally { db.close(); }
});
