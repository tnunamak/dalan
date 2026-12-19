import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {ownerOperation,ownerOperations,ownerProblem,bindOwnerProblemResponse,tryWriteOwnerProblem} from './owner-http-problems.mjs';

const api=JSON.parse(readFileSync(new URL('../docs/api/owner-v1.openapi.json',import.meta.url)));
test('OpenAPI 3.1 operations match the versioned private socket aliases and problem media type',()=>{
  assert.match(api.openapi,/^3\.1\./);
  assert.deepEqual(Object.keys(api.paths).sort(),Object.keys(ownerOperations).sort());
  for(const [path,route] of Object.entries(ownerOperations)){
    const op=api.paths[path][route.method.toLowerCase()];
    assert(op.operationId);
    assert.equal(ownerOperation(path,route.method).legacy,route.legacy);
    assert.deepEqual(ownerOperation(path,'DELETE'),{status:405,allow:route.method});
    assert.equal(ownerOperation(route.legacy,route.method),null);
  }
  assert.equal(ownerOperation('/mcp','POST'),null);
  assert.equal(ownerOperation('/owner/v2/status','GET'),null);
  assert.deepEqual(ownerOperation('/owner/v1/unknown','GET'),{status:404});
  assert(api.components.responses.OwnerProblem.content['application/problem+json']);
});
test('versions only, fixed safe error; owner mismatch indistinguishable from nonexistent job',()=>{
  const calls=[];
  const res={writeHead:(...args)=>calls.push(args),end:data=>calls.push(data)};
  assert.equal(tryWriteOwnerProblem(res,400,{error:'unchanged legacy RPC'}),false);
  bindOwnerProblemResponse(res);
  assert.equal(tryWriteOwnerProblem(res,200,{verdict:'reject'}),false);
  assert.equal(tryWriteOwnerProblem(res,400,{error:'invalid owner capability'}),true);
  assert.equal(calls[0][0],404);
  assert.equal(calls[0][1]['content-type'],'application/problem+json');
  assert.deepEqual(JSON.parse(calls[1]),ownerProblem(404,{error:'not found'}));
  const payload=ownerProblem(503,{error:'private fixture text',url:'https://example.invalid/?q=not-for-logs'});
  assert.doesNotMatch(JSON.stringify(payload),/private fixture text|not-for-logs/);
  assert.equal(payload.status,503);
});

test('versioned RFC 9457 uses the same hidden-resource shape for canonical typed requester denial',()=>{
  const typed={code:'owner_access_unavailable',error:'The original work is unavailable to this requester.'};
  assert.deepEqual(ownerProblem(400,typed),ownerProblem(404,{error:'not found'}));
});

const deferType='urn:dalan:owner-problem:admission-deferred';
const definitiveDefer={verdict:'defer',request_certainty:'declined',retry_after_seconds:300};

test('the versioned submit routes document the specific 409 admission problem',()=>{
  for(const path of ['/owner/v1/job/submit','/owner/v1/job/submit-w2'])
    assert.equal(api.paths[path].post.responses['409'].$ref,'#/components/responses/OwnerAdmissionDeferred');
  for(const path of ['/owner/v1/job/preview','/owner/v1/job/preview-w2'])
    assert.equal(api.paths[path].post.responses['409'],undefined);
  const {schema}=api.components.responses.OwnerAdmissionDeferred.content['application/problem+json'];
  assert.equal(schema.$ref,'#/components/schemas/AdmissionDeferred');
  const definition=api.components.schemas.AdmissionDeferred;
  assert.equal(definition.properties.type.const,deferType);
  assert.equal(definition.properties.status.const,409);
  assert.deepEqual(definition.properties.retry_after_seconds,{type:'integer',minimum:60,maximum:3600});
  assert.equal(definition.additionalProperties,false);
});

test('a definite versioned defer returns fixed 409 text and only a bounded retry hint',()=>{
  const calls=[];
  const res={writeHead:(...args)=>calls.push(args),end:data=>calls.push(data)};
  const raw={...definitiveDefer,error:'synthetic worker error',reasons:[{message:'synthetic reason'}],
    requester_advice:[{next:'synthetic next action'}],request_id:'synthetic original ID',owner_note:'synthetic owner field'};
  assert.equal(tryWriteOwnerProblem(res,409,raw),false,'legacy 409 passthrough is unchanged');
  assert.deepEqual(calls,[]);
  bindOwnerProblemResponse(res);
  assert.equal(tryWriteOwnerProblem(res,409,raw),true);
  const [status,headers]=calls[0],text=calls[1];
  assert.equal(status,409);
  assert.deepEqual(headers,{'content-type':'application/problem+json','cache-control':'no-store','content-length':Buffer.byteLength(text)});
  assert.deepEqual(JSON.parse(text),{type:deferType,status:409,title:'Admission deferred',
    detail:'This attempt did not queue work. Follow any retry interval and check readiness before trying again.',retry_after_seconds:300});
  assert.doesNotMatch(text,/synthetic|requester_advice|request_id|owner_note/);
  for(const retry of [60,3600])assert.equal(ownerProblem(409,{...definitiveDefer,retry_after_seconds:retry}).retry_after_seconds,retry);
});

test('only the definitive typed defer qualifies, and bad hints are never projected',()=>{
  for(const raw of [
    {},{verdict:'defer'},{...definitiveDefer,verdict:'unknown'},{...definitiveDefer,request_certainty:'unconfirmed'},
    {...definitiveDefer,request_certainty:'not_sent'},{error:'deferred: free-form fixture text',retry_after_seconds:300},
  ]) {
    const refusal=ownerProblem(409,raw);
    assert.equal(refusal.status,400);
    assert.equal(refusal.retry_after_seconds,undefined);
  }
  assert.equal(ownerProblem(400,definitiveDefer).status,400);
  assert.equal(ownerProblem(503,definitiveDefer).type,'urn:dalan:owner-problem:owner-store-unavailable');
  assert.equal(ownerProblem(503,definitiveDefer).retry_after_seconds,undefined);
  for(const retry of [undefined,null,'300',0,59,3601,60.5,NaN,Infinity]) {
    const problem=ownerProblem(409,{...definitiveDefer,retry_after_seconds:retry});
    assert.equal(problem.type,deferType);
    assert.equal(Object.hasOwn(problem,'retry_after_seconds'),false);
  }
});

test('hidden resource failures still dominate an apparent defer shape',()=>{
  assert.deepEqual(ownerProblem(409,{...definitiveDefer,code:'owner_access_unavailable'}),
    ownerProblem(404,{error:'not found'}));
});

const notAttempted='urn:dalan:owner-problem:owner-work-not-attempted';
const unavailable='urn:dalan:owner-problem:owner-store-unavailable';
const timeout={code:'t3_metadata_timeout',error:'synthetic private timeout',request_id:'synthetic original receipt',
  detail:'synthetic internal path',retry_after_seconds:300,owner_token:'synthetic owner'};

test('503 before submission has a distinct fixed problem and no mutation receipt',()=>{
  const messages=[];
  const res={writeHead:(...args)=>messages.push(args),end:data=>messages.push(data)};
  const raw={...timeout,request_certainty:'declined'};
  assert.equal(tryWriteOwnerProblem(res,503,raw),false);
  assert.deepEqual(messages,[]);
  bindOwnerProblemResponse(res);
  assert.equal(tryWriteOwnerProblem(res,503,raw),true);
  const [[status,headers],text]=messages;
  assert.equal(status,503);
  assert.deepEqual(headers,{'content-type':'application/problem+json','cache-control':'no-store','content-length':Buffer.byteLength(text)});
  assert.deepEqual(JSON.parse(text),{type:notAttempted,status:503,title:'Owner work not attempted',
    detail:'This attempt did not submit or change work. If an earlier attempt might have run, reconcile its original request before retrying.',
    request_certainty:'declined'});
  assert.doesNotMatch(text,/synthetic|request_id|retry_after_seconds|owner_token/);
});

test('503 after a possible mutation remains unconfirmed; unrecognized states get only the conservative default',()=>{
  const messages=[];
  const res={writeHead:(...args)=>messages.push(args),end:data=>messages.push(data)};
  bindOwnerProblemResponse(res);
  assert.equal(tryWriteOwnerProblem(res,503,{...timeout,request_certainty:'unconfirmed'}),true);
  assert.equal(messages[0][0],503);
  assert.deepEqual(JSON.parse(messages[1]),{type:unavailable,status:503,title:'Owner store unavailable',
    detail:'The operation did not return a receipt. Reconcile the original request before retrying.',request_certainty:'unconfirmed'});
  for(const raw of [{},timeout,{...timeout,request_certainty:'unknown'},
    {...timeout,request_certainty:'DECLINED'},{...timeout,request_certainty:'not_sent'},
    {...timeout,code:'unknown_timeout',request_certainty:'declined'},
    {...timeout,code:'owner_access_unavailable',request_certainty:'declined'},
    {error:'synthetic says declined',request_certainty:'declined'}]){
    const problem=ownerProblem(503,raw);
    assert.equal(problem.type,raw.code==='owner_access_unavailable'?'urn:dalan:owner-problem:owner-not-found':unavailable);
    assert.equal(Object.hasOwn(problem,'request_certainty'),false);
    assert.doesNotMatch(JSON.stringify(problem),/synthetic/);
  }
  assert.equal(ownerProblem(400,{...timeout,request_certainty:'declined'}).request_certainty,undefined);
  assert.equal(ownerProblem(500,{...timeout,request_certainty:'declined'}).type,unavailable);
  assert.equal(ownerProblem(503,{code:'bridge_quiescing',request_certainty:'declined'}).type,'urn:dalan:owner-problem:bridge-quiescing');
});

test('OpenAPI declares the fixed no-attempt type and a closed non-identifying certainty extension',()=>{
  const def=api.components.schemas.Problem;
  assert(def.properties.type.enum.includes(notAttempted));
  assert.deepEqual(def.properties.request_certainty.enum,['declined','unconfirmed']);
  assert.equal(def.additionalProperties,false);
});
