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
