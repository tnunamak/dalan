import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';
import {adminRequestContext,ownerAccessError,publicOwnerDenial,requesterErrorFields,requesterTransportFields} from './requester-advice.mjs';
import {safeRequesterAdvice} from './requester-advice.mjs';
import {asFreshAcpIntent,ownerToken} from './owner-capability.mjs';
import {cliError} from './mcp-stdio.mjs';
import {requesterEvidenceOffer} from './requester-evidence-offer.mjs';
import {assertPatchToApply,patchEvidenceHttpFields} from './patch-evidence-binding.mjs';
import {forgeObservationHttpErrorFields} from './forge-verification.mjs';
import {SUCCESSOR_CAPACITY_FULL,safeSuccessorCapacityRefusal} from './w4-successor-capacity.mjs';
import {INVALID_SUBMIT_CONTROLS} from './submit-controls.mjs';
import {ownerAccessConcealed,ownerActionProblem} from './owner-http-problems.mjs';

test('real CLI HTTP wrapper sees one committed effect and an aborted reply, retaining the exact original action and request ID without retrying',async()=>{
  const source=readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
  const start=source.indexOf('function request('),end=source.indexOf('function download(');
  const human=source.slice(source.indexOf('function humanError('),source.indexOf('main().catch('));
  const effects=new Set(); let sends=0;
  const fake={request(_opts,receive){
    const req=new EventEmitter();
    req.setTimeout=()=>{};
    req.end=bytes=>{
      sends++;
      const sub=JSON.parse(bytes);
      effects.add(sub.assignment.request_id);
      const response=new EventEmitter();
      receive(response);
      response.emit('aborted');
    };
    return req;
  }};
  const {request,humanError}=runInNewContext(source.slice(start,end)+human+';({request,humanError})',{
    http:fake,Buffer,socket:'/inert',supportMode:false,adminSocketPathError:()=>null,adminRequestContext,requesterTransportFields,patchEvidenceHttpFields,forgeObservationHttpErrorFields,ownerAccessConcealed,ownerActionProblem,SUCCESSOR_CAPACITY_FULL,safeSuccessorCapacityRefusal,INVALID_SUBMIT_CONTROLS,
  });
  await assert.rejects(request('/submit','POST',{assignment:{request_id:'original_fixture_01'}}),error=>{
    assert.equal(error.request_certainty,'unconfirmed');assert.equal(error.action,'submit');
    assert.equal(error.request_id,'original_fixture_01');assert.equal(error.local_code,'owner_result_unconfirmed');
    assert.match(error.fix[0],/Look with dalan_result and the same request_id/);
    assert.match(humanError(error),/unconfirmed.*submit.*original_fixture_01/);
    assert.doesNotMatch(humanError(error),/nothing was queued/);
    return true;
  });
  assert.equal(sends,1);assert.deepEqual([...effects],['original_fixture_01']);
});

// Inject response bytes into the actual requester wrapper, then exercise the original-submit
// error branch and the human formatter without loading or running the CLI.
function formatW2HttpSubmit(httpStatus, certainty) {
  const source=readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
  const start=source.indexOf('function request('),end=source.indexOf('function download(');
  const humanStart=source.indexOf('function humanError('),humanEnd=source.indexOf('main().catch(');
  const w2Start=source.indexOf("if(dryRun&&error.kind==='http'&&error.http_status===404)");
  const w2End=source.indexOf('// Refused (400):',w2Start);
  assert.ok(start>=0&&end>start&&humanStart>=0&&humanEnd>humanStart&&w2Start>=0&&w2End>w2Start);
  const id='original_http_fixture_01';
  const seen=[];
  const http={request(options,receive){
    const req=new EventEmitter();
    req.setTimeout=()=>{};
    req.end=body=>{
      seen.push([options.socketPath,options.path,options.method,JSON.parse(body).assignment.request_id]);
      const response=new EventEmitter();
      response.statusCode=httpStatus;
      receive(response);
      response.emit('data',JSON.stringify({
        error:'invalid assignment: fictional bridge reply',
        request_certainty:certainty,
        request_id:'unrelated_reply_fixture_02',
      }));
      response.emit('end');
    };
    return req;
  }};
  const {request,humanError,applyW2Error}=runInNewContext(
    source.slice(start,end)+source.slice(humanStart,humanEnd)+
      `function applyW2Error(error,id) { const activeW2=true,dryRun=false,cli='dalan'; ${source.slice(w2Start,w2End)} }\n({request,humanError,applyW2Error})`,
    {http,Buffer,socket:'/inert',supportMode:false,adminSocketPathError:()=>null,adminRequestContext,requesterTransportFields,patchEvidenceHttpFields,forgeObservationHttpErrorFields,ownerAccessConcealed,ownerActionProblem,SUCCESSOR_CAPACITY_FULL,safeSuccessorCapacityRefusal,INVALID_SUBMIT_CONTROLS,safeRequesterAdvice,
      JOB_EXAMPLE_URL:'https://fixture.invalid/job.json'},
  );
  return {id,seen,send:()=>request('/submit','POST',{assignment:{request_id:id}}),humanError,applyW2Error};
}

test('unconfirmed HTTP submit names the original request and admission check, never a new submission',async()=>{
  const fixture=formatW2HttpSubmit(400,'unconfirmed');
  await assert.rejects(fixture.send(),error=>{
    assert.equal(error.kind,'http');
    assert.equal(error.http_status,400);
    assert.equal(error.request_certainty,'unconfirmed');
    fixture.applyW2Error(error,fixture.id);
    const recovery=`check original admission without resubmitting: dalan get ${fixture.id} --w2-admission`;
    assert.deepEqual(Array.from(error.fix),[
      recovery,'correct the job, then run the same dalan submit command again','a valid example: https://fixture.invalid/job.json',
    ],'the existing error.fix wire shape is unchanged');
    const text=fixture.humanError(error);
    assert.match(text,new RegExp(`admission unknown.*${fixture.id}`,'i'));
    assert.ok(text.includes(recovery),text);
    assert.doesNotMatch(text,/nothing was queued|run the same dalan submit|new submission|unrelated_reply_fixture_02/i);
    return true;
  });
  assert.deepEqual(fixture.seen,[['/inert','/submit','POST',fixture.id]],'never retry or fetch on this path');
});

test('a definite HTTP refusal keeps the existing human refusal and correction hint',async()=>{
  const fixture=formatW2HttpSubmit(400,'declined');
  await assert.rejects(fixture.send(),error=>{
    fixture.applyW2Error(error,fixture.id);
    const text=fixture.humanError(error);
    assert.match(text,/invalid assignment: fictional bridge reply/);
    assert.match(text,/nothing was queued or changed/);
    assert.match(text,/correct the job, then run the same dalan submit command again/);
    assert.doesNotMatch(text,/admission unknown|--w2-admission|unrelated_reply_fixture_02/i);
    return true;
  });
  assert.deepEqual(fixture.seen,[['/inert','/submit','POST',fixture.id]]);
});

test('no-body MCP read, validation preview and mutation produce typed but different certainty',()=>{
  const died={code:1,stderr:'inert stdout diagnostics',stdout:''};
  assert.equal(cliError(died,'get','fixture_job_01').value.request_certainty,'not_sent');
  const error=cliError(died,'submit','fixture_job_01').value;
  assert.equal(error.request_certainty,'unconfirmed');
  assert.equal(error.request_id,'fixture_job_01');
  assert.equal(error.action,'submit');
  assert.equal(error.requester_advice[0].code,'owner_result_unconfirmed');
  assert.equal(requesterTransportFields(adminRequestContext('/submit-preview','POST',{})).request_certainty,'not_sent');
  assert.equal(requesterTransportFields(adminRequestContext('/submit','POST',{}),{mayHaveReachedBridge:false}).request_certainty,'not_sent');
});

test('typed ownership denials have one wire shape; only a genuine local ACP intent proof qualifies for the internal absence check',()=>{
  const reasons=['assignment not found','invalid owner capability','legacy request requires operator adoption'];
  for(const reason of reasons)assert.deepEqual(requesterErrorFields(ownerAccessError(reason)),publicOwnerDenial());
  const dir=mkdtempSync(join(tmpdir(),'dalan-proof-')),file=join(dir,'proof');
  try {
    const secret='synthetic-test-fixture-secret-not-live';
    const requestId='acp-'+ 'c'.repeat(24);
    writeFileSync(file,secret,{mode:0o600});
    const token=ownerToken(secret,requestId);
    assert.equal(asFreshAcpIntent({file,requestId,token}),true);
    assert.equal(asFreshAcpIntent({file,requestId:requestId+'_r2',token}),false);
    const explicit='dec_roundtrip_1';
    assert.equal(asFreshAcpIntent({file,requestId:explicit,token:ownerToken(secret,explicit)}),true);
    assert.equal(asFreshAcpIntent({file,requestId:explicit,token}),false);
    const unrelated='ordinary_job_ref';
    assert.equal(asFreshAcpIntent({file,requestId:unrelated,token:ownerToken(secret,unrelated)}),false);
    assert.equal(asFreshAcpIntent({file,requestId,token:'b'.repeat(64)}),false);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('evidence CLI preserves only the original identity for read-only recovery of uncertain work',async()=>{
  const id='fixture_recovery_original';
  const handle='sg_'+createHash('sha256').update(id).digest('base64url');
  const args=['--file','inert.json','--context-file','fixture.md','--worker','dot','--execution','none','--json'];
  const read=()=>({request_id:id,execution_scope:'read-only'});
  const scenarios=[
    {work:()=>{throw new Error('synthetic private diagnostic');}},
    {work:()=>({structuredContent:{request_id:'different_fixture_200',subagent_id:handle}})},
    {work:()=>({isError:true,structuredContent:{code:'owner_result_unconfirmed',request_id:'different_fixture_200',
      recovery:{tool:'not_an_owner_read'},owner_token:'synthetic-private-marker'}})},
    {work:()=>({isError:true,structuredContent:{code:'no_eligible_worker',request_certainty:'declined'}}),declined:true},
  ];
  for(const {work,declined} of scenarios){
    const calls=[];
    const reply=await requesterEvidenceOffer(args,{read,work:(name,params)=>{
      calls.push([name,params.assignment.request_id]);return work();
    }});
    assert.equal(reply.exitCode,1);
    assert.deepEqual(calls,[['dalan_work_offer',id]],'do not silently retry or recover the mutation');
    assert.doesNotMatch(JSON.stringify(reply),/different_fixture|synthetic.private|not_an_owner_read|owner_token/);
    if(declined) {
      assert.equal(reply.value.request_certainty,'declined');
      assert.equal(reply.value.recovery,undefined);
    } else {
      const original={request_id:id,subagent_id:handle};
      assert.equal(reply.value.request_certainty,'unconfirmed');
      assert.equal(reply.value.request_id,id);
      assert.equal(reply.value.subagent_id,handle);
      assert.deepEqual(reply.value.recovery,{tool:'dalan_work_recover',arguments:{...original,inspect_only:true}});
    }
  }
});

test('owner-only cancellation adds attribution to the requested work after cancellation',()=>{
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const route=source.slice(source.indexOf("if(url.pathname==='/cancel')"),source.indexOf("if(url.pathname==='/cancel-if-queued'"));
  const authority=route.indexOf('cancelOwner(req,requestId)');
  const cancel=route.indexOf('withdrawOwnerAssignment(requestId'); // the cancel runs through the keyed withdrawal path
  const attribution=route.indexOf('...store.continuingAttribution(requestId)');
  assert.ok(authority>=0&&cancel>authority&&attribution>cancel);
});

test('apply says that a finished job has no change, and still calls a wrong patch wrong',()=>{
  const digest='a'.repeat(64),none={diff_bytes:0,diff_sha256:createHash('sha256').update('').digest('hex')};
  assert.throws(()=>assertPatchToApply({workspace_evidence:none},'job_1'),error=>
    error.code==='no_patch_to_apply'&&/^job_1 has no change to apply: .*dalan get job_1$/.test(error.message));
  assert.throws(()=>assertPatchToApply({workspace_evidence:{...none,patch_artifact:{kind:'patch',size:0,sha256:null}}},'job_1'),{code:'no_patch_to_apply'});
  // A change that exists but is not the sealed one, and a patch named at finish, keep the refusal that names the mismatch.
  const other={artifact_id:'art_1',size:4,sha256:'b'.repeat(64)};
  for(const evidence of [{diff_bytes:4,diff_sha256:digest},{diff_bytes:4,diff_sha256:digest,patch_artifact:other},{...none,patch_artifact:other},{...none,named_finish_patch_digests:[digest]}])
    assert.throws(()=>assertPatchToApply({workspace_evidence:evidence},'job_1'),{code:'patch_artifact_mismatch'});
  assert.doesNotThrow(()=>assertPatchToApply({workspace_evidence:{diff_bytes:4,diff_sha256:other.sha256,patch_artifact:other}},'job_1'));
});
