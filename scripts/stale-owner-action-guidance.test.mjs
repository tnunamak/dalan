import assert from 'node:assert/strict';
import test from 'node:test';
import { ownerProblem, tryWriteOwnerProblem,bindOwnerProblemResponse } from '../src/owner-http-problems.mjs';
import { requesterErrorFields } from '../src/requester-advice.mjs';

const marker='fixture-private-revision-and-owner-detail';
test('owner problem preserves typed reasons without backend text or implied certainty',()=>{
  for(const [status,code] of [[400,'stale_question'],[409,'confirmation_stale'],[409,'delete_not_stored'],[409,'delete_not_terminal'],[410,'waiter_expired'],[409,'registration_conflict']]) {
    const result=ownerProblem(status,{code,error:marker,confirmation:{revision:marker},request_certainty:'declined'});
    assert.equal(result.status,status);
    assert.equal(result.type,'urn:dalan:owner-problem:'+code.replaceAll('_','-'));
    assert.equal(result.code,code);
    assert.doesNotMatch(JSON.stringify(result),new RegExp(marker));
    assert.equal(result.request_certainty,'declined');
    assert.equal(ownerProblem(status,{code,error:marker}).request_certainty,undefined);
  }
});
test('typed requester handling uses fixed advice and cannot infer no write from status alone',()=>{
  for(const [status,code] of [[400,'stale_question'],[409,'confirmation_stale']]) {
    const err={http_status:status,kind:'http',code,message:marker,request_certainty:'declined'};
    const result=requesterErrorFields(err,{mutationSent:true});
    assert.equal(result.code,code);
    assert.equal(result.request_certainty,'declined');
    assert.equal(result.requester_advice[0].code,code);
    assert.doesNotMatch(JSON.stringify(result),new RegExp(marker));
    assert.equal(requesterErrorFields({...err,request_certainty:undefined},{mutationSent:true}).request_certainty,'unconfirmed');
    assert.equal(requesterErrorFields({...err,request_certainty:'unconfirmed'},{mutationSent:true}).request_certainty,'unconfirmed');
  }
});
test('auth and not-found cases stay indistinguishable',()=>{
  const missing=ownerProblem(404,{error:'not found'});
  assert.deepEqual(ownerProblem(400,{code:'owner_access_unavailable',error:marker}),missing);
  assert.deepEqual(ownerProblem(409,{code:'registration_conflict',error:'invalid owner capability'}),missing);
  assert.deepEqual(ownerProblem(409,{code:'confirmation_stale',error:'assignment not found'}),missing);
});
test('versioned writer sends the bounded category only',()=>{
  let response;
  const res={writeHead(status,headers){ assert.equal(status,409); assert.equal(headers['content-type'],'application/problem+json'); },
    end(value){response=JSON.parse(value);}};
  bindOwnerProblemResponse(res);
  assert.equal(tryWriteOwnerProblem(res,409,{code:'confirmation_stale',error:marker,request_certainty:'unconfirmed'}),true);
  assert.equal(response.code,'confirmation_stale');
  assert.equal(response.request_certainty,'unconfirmed');
  assert.doesNotMatch(JSON.stringify(response),new RegExp(marker));
});

test('admin client decodes only route-and-status matched categories from a fake response',async t=>{
  const http=(await import('node:http')).default;
  const { EventEmitter }=await import('node:events');
  const { adminRequest }=await import('../src/admin-http-client.mjs');
  const request=http.request;
  t.after(()=>{http.request=request;});
  let status,body;
  http.request=(_options,callback)=>{
    const req=new EventEmitter();
    req.end=()=>queueMicrotask(()=>{
      const res=new EventEmitter(); res.statusCode=status; res.headers={};
      callback(res); res.emit('data',Buffer.from(JSON.stringify(body))); res.emit('end');
    });
    return req;
  };
  const consider=async (path,code,httpStatus,certainty)=>{
    status=httpStatus; body={code,error:marker,request_certainty:certainty};
    try { await adminRequest('/fixture.sock',path,{method:'POST'}); }
    catch(error) { return error; }
    assert.fail('expected fixture refusal');
  };
  for(const [path,code,httpStatus] of [['/answer','stale_question',400],['/confirmation','confirmation_stale',409],
    ['/owner/v1/job/submit-w2','confirmation_stale',409],['/delete','delete_not_stored',409],['/delete','delete_not_terminal',409],['/protocol/wait','waiter_expired',410]]) {
    const e=await consider(path,code,httpStatus,'declined');
    assert.equal(e.local_code,code);
    assert.equal(e.request_certainty,'declined');
    assert.notEqual(e.message,marker);
    assert.ok(e.fix.length);
  }
  assert.equal((await consider('/unrelated','stale_question',400,'declined')).local_code,undefined);
  assert.equal((await consider('/answer','stale_question',409,'declined')).local_code,undefined);
  const uncertain=await consider('/answer','stale_question',400,undefined);
  assert.equal(uncertain.local_code,'stale_question');
  assert.equal(uncertain.request_certainty,undefined);
});

test('requester MCP work answer projects stale refusal instead of a receipt',async()=>{
  const { createRequesterWorkRoute }=await import('../src/mcp-stdio.mjs');
  const calls=[];
  const answerReceiptsDir=(await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(),'stale-answer-'));
  const router=createRequesterWorkRoute({answerReceiptsDir,credential:()=> 'fixture',call:async route=>{
    calls.push(route.split('?')[0]);
    // The bridge's model-answer readback names the exact question and scope before anything is sent.
    if(route.startsWith('/questions')) return {request_id:'fixture-work',subagent_id:'sg_'+'A'.repeat(26),question_id:'fixture-question',epoch:1,
      model_answer_replay:1,state:'open',purpose:'clarification',questions:[{question_id:'fixture-question',epoch:1}]};
    assert.equal(route,'/answer');
    throw Object.assign(new Error(marker),{kind:'http',http_status:400,code:'stale_question',request_certainty:'declined'});
  }});
  const rpc=await router('dalan_work_answer',{request_id:'fixture-work',subagent_id:'sg_'+'A'.repeat(26),question_id:'fixture-question',text:'fixture answer'});
  assert.equal(rpc.isError,true);
  assert.equal(rpc.structuredContent.code,'stale_question');
  assert.equal(rpc.structuredContent.request_certainty,'declined');
  assert.equal(rpc.structuredContent.requester_advice[0].code,'stale_question');
  assert.doesNotMatch(JSON.stringify(rpc),new RegExp(marker));
  assert.deepEqual(calls,['/questions','/answer']);
});

test('legacy protocol wait keeps the fixed typed token in error text without backend prose',async()=>{
  const { readFileSync }=await import('node:fs');
  const { ownerActionProblem }=await import('../src/owner-http-problems.mjs');
  const server=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const start=server.indexOf('    const ownerAction=req.method');
  const end=server.indexOf("    if(!rejected&&typeof e.code",start);
  const project=new Function('req','res','ownerActionPath','e','mutationMayHaveCommitted','ownerActionProblem','adviceFor','json',server.slice(start,end));
  const reply=project({method:'POST'},null,'/protocol/wait',{code:'revision_conflict',message:marker},false,ownerActionProblem,()=>null,(_,status,value)=>({status,value}));
  assert.equal(reply.status,409);
  assert.equal(reply.value.code,'revision_conflict');
  assert.equal(reply.value.error,'revision_conflict: The requested revision is no longer current.');
  assert.equal(reply.value.request_certainty,'declined');
  assert.doesNotMatch(JSON.stringify(reply),new RegExp(marker));
});

test('owner CLI scopes typed stale guidance to exact POST route/status and avoids false certainty in prose',async()=>{
  const { readFileSync }=await import('node:fs');
  const { ownerActionProblem,ownerAccessConcealed }=await import('../src/owner-http-problems.mjs');
  const { patchEvidenceHttpFields }=await import('../src/patch-evidence-binding.mjs');
  const { forgeObservationHttpErrorFields }=await import('../src/forge-verification.mjs');
  const { INVALID_SUBMIT_CONTROLS }=await import('../src/submit-controls.mjs');
  const cli=readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
  const start=cli.indexOf('        const successorRefusal='),end=cli.indexOf('        else resolve(value);',start);
  const adapt=new Function('value','route','method','res','reject','resolve','SUCCESSOR_CAPACITY_FULL','safeSuccessorCapacityRefusal','safeRequesterAdvice','ownerActionProblem','ownerAccessConcealed','patchEvidenceHttpFields','forgeObservationHttpErrorFields','INVALID_SUBMIT_CONTROLS',cli.slice(start,end)+'else resolve(value);');
  const first=cli.indexOf('function humanError(e) {'),last=cli.indexOf('main().catch',first);
  const human=new Function(cli.slice(first,last)+'return humanError;')();
  const response=(route,status,code,{method='POST',certainty='declined',error=marker}={})=>{
    let result;
    const done=value=>{result=value;};
    adapt({code,error,fix:[marker],request_certainty:certainty},route,method,{statusCode:status},done,done,'fixture_capacity',()=>null,()=>[],ownerActionProblem,ownerAccessConcealed,patchEvidenceHttpFields,forgeObservationHttpErrorFields,INVALID_SUBMIT_CONTROLS);
    return result;
  };
  for(const [route,status,code,next] of [
    ['/answer',400,'stale_question',/active question/],
    ['/continuing/decline',400,'stale_question',/active question/],
    ['/confirmation',409,'confirmation_stale',/current preview/],
  ]) {
    const result=response(route,status,code);
    assert.equal(result.local_code,code);
    assert.equal(result.code,code);
    assert.equal(result.request_certainty,'declined');
    assert.match(human(result),next);
    assert.doesNotMatch(human(result),new RegExp(marker+'|nothing was queued or changed'));
  }
  const uncertain=response('/answer',400,'stale_question',{certainty:'unconfirmed'});
  assert.equal(uncertain.request_certainty,'unconfirmed');
  assert.match(human(uncertain),/Read the original request/);
  assert.doesNotMatch(human(uncertain),/nothing was queued or changed|answer the active question/);
  for(const result of [
    response('/unrelated',400,'stale_question'),response('/answer',409,'stale_question'),
    response('/answer',400,'stale_question',{method:'GET'}),response('/answer',400,'arbitrary_fixture'),
    response('/answer',400,'stale_question',{error:'assignment not found'}),
    response('/answer',400,'stale_question',{error:'invalid owner capability'}),
  ]) {
    assert.equal(result.local_code,undefined);
    assert.equal(result.fix,undefined);
  }
});
