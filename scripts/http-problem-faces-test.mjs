import assert from 'node:assert/strict';
import http from 'node:http';
import {test} from 'node:test';
import {harness} from './fault-cancel-finish-e2e.mjs';
import {adminSocketPath} from '../src/admin-socket.mjs';
import {defaultPath} from '../src/paths.mjs';
import {problemDocument,writeProblem,isProblemCandidate,PROBLEM_CONTENT_TYPE} from '../src/http-problems.mjs';
import {refuseDuringUpdate} from '../src/service-update-gate.mjs';
import {writeOwnerCloudEventsPage} from '../src/owner-feed-cloud-events.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const fake=()=>{const r={headers:null,body:null,status:null,setHeader(){},writeHead(s,h){r.status=s;r.headers=h;return r;},end(b){r.body=b;}};return r;};
function adminRaw(h,route,payload){
  return new Promise((done,reject)=>{
    const body=payload?JSON.stringify(withConsumer(route,payload)):'';
    const req=http.request({socketPath:adminSocketPath(defaultPath(h.home,'.local/share/dot-bridge')),path:route,method:payload?'POST':'GET',
      headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}},res=>{
      let text='';res.on('data',b=>text+=b);res.on('end',()=>done({status:res.statusCode,type:res.headers['content-type'],body:text?JSON.parse(text):null}));});
    req.on('error',reject);req.end(body);
  });
}
function assertProblem(r,status){
  assert.equal(r.status,status);
  assert.match(r.type,/^application\/problem\+json/);
  for(const k of ['type','title','status','detail'])assert.ok(Object.hasOwn(r.body,k),k);
  assert.equal(r.body.status,status);
  assert.match(r.body.type,/^urn:dalan:problem:/);
}

test('problemDocument keeps every legacy member and never rewrites protocol envelopes',()=>{
  const d=problemDocument(503,{code:'bridge_quiescing',error:'paused',retryable:true,status:'x',request_certainty:'declined'});
  assert.equal(d.status,503);assert.equal(d.legacy_status,'x');assert.equal(d.code,'bridge_quiescing');assert.equal(d.error,'paused');
  assert.equal(d.type,'urn:dalan:problem:bridge-quiescing');assert.equal(d.detail,'paused');assert.equal(d.request_certainty,'declined');
  assert.equal(problemDocument(404,{error:'not found'}).type,'urn:dalan:problem:http-404');
  assert.equal(isProblemCandidate(400,{jsonrpc:'2.0',id:1,error:{code:-32600}}),false);
  assert.equal(isProblemCandidate(200,{error:'x'}),false);
  assert.equal(isProblemCandidate(400,[1]),false);
});

test('watchdog, update-gate and owner-feed faces write problem+json with the legacy error member',()=>{
  const a=fake();refuseDuringUpdate(a);
  assert.equal(a.headers['content-type'],PROBLEM_CONTENT_TYPE);assert.equal(a.headers['retry-after'],'15');
  assert.deepEqual([JSON.parse(a.body).error,JSON.parse(a.body).retryable,JSON.parse(a.body).status],['service_updating',true,503]);
  const b=fake();writeOwnerCloudEventsPage({store:{},res:b,requestId:'x',owner:'o',options:{}});
  assert.equal(b.headers['content-type'],PROBLEM_CONTENT_TYPE);assert.equal(JSON.parse(b.body).error,'owner event feed unavailable');
  const c=fake();writeProblem(c,400,{error:'bad'});assert.equal(JSON.parse(c.body).type,'urn:dalan:problem:http-400');
});

test('admin and public faces answer errors as problem+json; JSON-RPC and owner faces keep their shapes',{timeout:60000},async()=>{
  const h=await harness('problem-faces',{legacyHome:true,isolatedServiceHome:true});
  try{
    await h.start();
    // Admin face: unknown route and rejected input keep the legacy error field.
    const nf=await adminRaw(h,'/no-such-route');assertProblem(nf,404);assert.equal(nf.body.error,'not found');
    const bad=await adminRaw(h,'/submit',{assignment:{}});
    assert.ok(bad.status>=400);assertProblem(bad,bad.status);assert.equal(typeof bad.body.error,'string');
    // Owner face keeps its fixed owner problem type, not the generic one.
    const owner=await adminRaw(h,'/owner/v1/job?id=missing');assert.match(owner.body.type,/^urn:dalan:owner-problem:/);
    assert.match(owner.type,/^application\/problem\+json/);
    // Public MCP-HTTP face: a JSON-RPC protocol error stays a JSON-RPC envelope.
    const res=await fetch(`http://127.0.0.1:${h.port}/${h.secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:5})});
    assert.match(res.headers.get('content-type'),/^application\/json/);
    const rpc=await res.json();assert.equal(rpc.jsonrpc,'2.0');assert.ok(rpc.error);assert.equal(rpc.type,undefined);
    h.beginPassedTeardown();
  }finally{await h.close();}
});
