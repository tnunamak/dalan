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
  const router=createRequesterWorkRoute({credential:()=> 'fixture',call:async route=>{
    calls.push(route.split('?')[0]);
    if(route.startsWith('/questions')) return {questions:[{question_id:'fixture-question',epoch:1}]};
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
