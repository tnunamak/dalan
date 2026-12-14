import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';
import {adminRequestContext,ownerAccessError,publicOwnerDenial,requesterErrorFields,requesterTransportFields} from './requester-advice.mjs';
import {asFreshAcpIntent,ownerToken} from './owner-capability.mjs';
import {cliError} from './mcp-stdio.mjs';
import {requesterEvidenceOffer} from './requester-evidence-offer.mjs';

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
    http:fake,Buffer,socket:'/inert',adminSocketPathError:()=>null,adminRequestContext,requesterTransportFields,supportMode:false,
  });
  await assert.rejects(request('/submit','POST',{assignment:{request_id:'original_fixture_01'}}),error=>{
    assert.equal(error.request_certainty,'unconfirmed');assert.equal(error.action,'submit');
    assert.equal(error.request_id,'original_fixture_01');assert.equal(error.local_code,'owner_result_unconfirmed');
    assert.match(error.fix[0],/Recover the original request/);
    assert.match(humanError(error),/unconfirmed.*submit.*original_fixture_01/);
    assert.doesNotMatch(humanError(error),/nothing was queued/);
    return true;
  });
  assert.equal(sends,1);assert.deepEqual([...effects],['original_fixture_01']);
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
      assert.deepEqual(reply.value.recovery,{tool:'dalan_work_recover',arguments:original});
    }
  }
});

test('owner-only cancellation adds attribution to the requested work after cancellation',()=>{
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const route=source.slice(source.indexOf("if(url.pathname==='/cancel')"),source.indexOf("if(url.pathname==='/cancel-if-queued'"));
  const authority=route.indexOf('cancelOwner(req,requestId)');
  const cancel=route.indexOf('store.cancel(requestId');
  const attribution=route.indexOf('...store.continuingAttribution(requestId)');
  assert.ok(authority>=0&&cancel>authority&&attribution>cancel);
});
