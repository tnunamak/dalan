import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {ownerOperation,ownerOperations,ownerProblem,bindOwnerProblemResponse,tryWriteOwnerProblem} from './owner-http-problems.mjs';
import {DatabaseSync} from 'node:sqlite';
import {recentOwnedJobs} from './recent-requester-jobs.mjs';

test('owner recent jobs project an open verification as checking before filtering',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE assignments(request_id,status,target_worker,created_at,payload);
      CREATE TABLE claims(request_id,worker);
      CREATE TABLE policy_work_orders(request_id,state,routing,worker,created_at,child_request_id,payload);
      CREATE TABLE frozen_publication(request_id,fields);
      CREATE TABLE delegated_result_obligations(request_id,kind,state);
      INSERT INTO assignments(request_id,status,target_worker,created_at,payload) VALUES('fixture-job','finished','dot','2026-01-01','{}');
      INSERT INTO frozen_publication VALUES('fixture-job','{"base_ref":"dev"}');
      INSERT INTO delegated_result_obligations VALUES('fixture-job','verification','open');`);
    const item={id:'fixture-job',capability:'a'.repeat(64)};
    const store={db,nowMs:()=>Date.parse('2026-01-02'),
      owner:(id,proof)=>assert.deepEqual({id,capability:proof},item)};
    const {jobs}=recentOwnedJobs(store,{items:[item],filter:'checking'});
    assert.equal(jobs.length,1);
    assert.equal(jobs[0].status,'checking');
    assert.equal(jobs[0].target_branch,'dev');
    assert.deepEqual(recentOwnedJobs(store,{items:[item],filter:'finished'}).jobs,[]);
    db.prepare('DELETE FROM delegated_result_obligations').run();
    assert.equal(recentOwnedJobs(store,{items:[item],filter:'finished'}).jobs[0].status,'finished');
  } finally { db.close(); }
});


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
