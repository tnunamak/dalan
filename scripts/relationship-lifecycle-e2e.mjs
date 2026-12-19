#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { DotBridgeAdapter } from './conformance/adapter-dot-bridge.mjs';
import { withConsumer } from './lib/test-consumer.mjs';
import { publicOwnerDenial } from '../src/requester-advice.mjs';
import { problemDocument } from '../src/http-problems.mjs';
import { openWitnessedDb } from '../src/test-support/witnessed-db.mjs';

const a=new DotBridgeAdapter();
const payload=id=>({schema_version:1,request_id:id,brief:'relationship lifetime',inputs:[],expected_output:'answer',execution_scope:'read-only'});
const cli=(...args)=>{const p=spawnSync(process.execPath,['bin/dot-worker.mjs',...args,'--json'],{env:{...process.env,HOME:a.home},encoding:'utf8'});assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout);};
// The full reply body of a submit, so a test can read request_certainty.
function submitReply(id,cap){
  return new Promise((resolve,reject)=>{
    const req=http.request({socketPath:a.socket,method:'POST',path:'/submit',headers:{'content-type':'application/json'}},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))}));
    });
    req.on('error',reject);req.end(JSON.stringify(withConsumer('/submit',{consumer:'owner-digest',assignment:payload(id),delivery:'none',owner_token:cap})));
  });
}
async function submit(id,cap,relationship_id){return a.admin('POST','/submit',{consumer:'owner-digest',assignment:payload(id),delivery:'none',owner_token:cap,...(relationship_id?{relationship_id}:{})});}
try {
  await a.init();await a.reset();
  const db=new DatabaseSync(a.dbFile);
  db.prepare("INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES(?,?,?,?,?,?,?)").run('rel_fixture','["requester"]','dot','outbound_only','unknown','none',new Date().toISOString());
  db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,created_at) VALUES('fixture','fixture','{}','read','{}','hash',?)").run(new Date().toISOString());
  db.prepare("INSERT INTO tool_grants(tool,worker,granted_at) VALUES('fixture','dot',?)").run(new Date().toISOString());
  db.close();
  const running=a.requestId('rel_running'), cap=a.ownerToken('rel_running');
  assert((await submit(running,cap)).value);
  const claim=(await a.mcp('W1','claim',{request_id:running,claimant:'W1',acquisition_id:'first',lease_ms:60000})).value;assert(claim);
  // A question would park the job and end its lease (W2.3); a progress note keeps it claimed.
  assert((await a.mcp('W1','progress',{request_id:running,claim_id:claim.claim_id,note:'Continue?'})).value);
  const expiredRequest=a.requestId('rel_expired'), expiredOwner=a.ownerToken('rel_expired');
  assert((await submit(expiredRequest,expiredOwner)).value);
  const expiredClaim=(await a.mcp('W1','claim',{request_id:expiredRequest,claimant:'W1',acquisition_id:'expired-after-restart',lease_ms:60000})).value;assert(expiredClaim);
  assert((await a.mcp('W1','progress',{request_id:expiredRequest,claim_id:expiredClaim.claim_id,note:'Use this authority?'})).value);
  const completed=a.requestId('rel_completed'), cap2=a.ownerToken('rel_completed');assert((await submit(completed,cap2)).value);
  const claim2=(await a.mcp('W1','claim',{request_id:completed,claimant:'W1',acquisition_id:'second',lease_ms:60000})).value;assert(claim2);
  assert((await a.mcp('W1','finish',{request_id:completed,claim_id:claim2.claim_id,outcome:'completed',summary:'done',result:'preserved'})).value);
  const queued=a.requestId('rel_queued'), queuedOwner=a.ownerToken('rel_queued');
  assert.equal((await submit(queued,queuedOwner)).value.status,'queued');
  const receipts=()=>JSON.stringify(['assignments','job_questions','reports'].map(t=>a.q(`SELECT * FROM ${t} WHERE request_id IN (?,?,?,?) ORDER BY rowid`,running,completed,expiredRequest,queued)));
  const retainedGrants=()=>cli('grants').grants.filter(g=>
    g.enforcer==='claim_lease'&&g.request_id===running||
    g.enforcer==='owner_capability'&&g.request_id===running&&g.relationship_id==='rel_fixture'||
    g.enforcer==='tool_registry'&&g.tool==='fixture'
  ).map(({enforcer, request_id, relationship_id, tool, expires_at})=>({enforcer,request_id,relationship_id,tool,expires_at}))
    .sort((left,right)=>left.enforcer.localeCompare(right.enforcer));
  const grantsBefore=retainedGrants();
  assert.deepEqual(grantsBefore.map(g=>g.enforcer),['claim_lease','owner_capability','tool_registry']);

  // An expired lease refuses the worker's finish and keeps no report (a question would park the job instead, W2.3). Checked before the end, after a
  // restart so the lease sweep's post-start grace keeps the claim in place while the deadline is moved into the past.
  await a.control({op:'restart'});
  const expireDb=openWitnessedDb(a.dbFile);
  expireDb.prepare("UPDATE claims SET lease_deadline_at='2000-01-01T00:00:00.000Z',lease_boot_id=NULL,lease_deadline_monotonic_ms=NULL WHERE request_id=?").run(expiredRequest);
  expireDb.close();
  assert.match((await a.mcp('W1','finish',{request_id:expiredRequest,claim_id:expiredClaim.claim_id,outcome:'completed',summary:'expired authority',result:'must be refused'})).error,/lease_expired/);
  assert.equal(a.q('SELECT count(*) n FROM reports WHERE request_id=?',expiredRequest)[0].n,0,'expired authority must not insert a report');

  const beforeEndRetry=await submitReply(running,cap);
  assert.equal(beforeEndRetry.status,200);
  assert.equal(beforeEndRetry.body.duplicate,true,'the same retry succeeds while the owner is current');
  const ended=cli('relationships','end','rel_fixture');
  assert.deepEqual(ended.held,[],'nothing is held');assert.equal(ended.cancelled,1,'the queued job is cancelled');assert.equal(ended.fenced,2,'both claimed jobs are fenced');
  const afterEnd=receipts();
  assert.match((await submit(a.requestId('rel_after'),a.ownerToken('rel_after'))).error,/relationship_ended/);
  assert.match((await submit(a.requestId('rel_explicit'),a.ownerToken('rel_explicit'),'rel_fixture')).error,/relationship_ended/);
  // The bridge refused before queueing anything, so the requester is told so (declined), not "maybe sent" (unconfirmed).
  const definite=await submitReply(a.requestId('rel_certainty'),a.ownerToken('rel_certainty'));
  assert.equal(definite.status,400);assert.match(definite.body.error,/relationship_ended/);
  assert.equal(definite.body.request_certainty,'declined','a refusal with no stored job is definite');
  const preview=await a.admin('POST','/submit-preview',{assignment:payload(a.requestId('rel_preview')),delivery:'none',owner_token:a.ownerToken('rel_preview')});
  assert.notEqual(preview.value?.verdict,'admissible');assert.match(JSON.stringify(preview),/relationship_ended/);
  const endedRetry=await submitReply(running,cap);
  assert.equal(endedRetry.status,400);
  assert.deepEqual(endedRetry.body,problemDocument(400,publicOwnerDenial()),'the old owner capability cannot replay the receipt after revocation');
  assert.equal(receipts(),afterEnd);
  await a.control({op:'restart'});
  assert.match((await submit(a.requestId('rel_restart'),a.ownerToken('rel_restart'))).error,/relationship_ended/);
  assert.equal(receipts(),afterEnd);
  assert(cli('relationships','list').relationships.some(r=>r.relationship_id==='rel_fixture'&&r.ended_at));
  assert.deepEqual(retainedGrants().map(g=>g.enforcer),['owner_capability','tool_registry'],'ending fences the job claim lease; retained ownership evidence is not bearer access, and the independent tool grant is unchanged');
  const peek=await a.admin('GET',`/get?id=${running}&peek=1`,undefined,cap);
  assert.equal(peek.value,undefined,'the ended requester sees no job or stop evidence');
  assert.equal(peek.error,publicOwnerDenial().error);
  assert.deepEqual({...a.q('SELECT status,cancelled_reason FROM assignments WHERE request_id=?',running)[0]},
    {status:'cancelled',cancelled_reason:'requester_authority_revoked'},'trusted storage still records revocation');
  const grants=cli('grants');assert(grants.relationships.some(r=>r.relationship_id==='rel_fixture'&&r.ended_at));
  assert(!grants.grants.some(g=>g.enforcer==='claim_lease'&&g.request_id===running),'a fenced job holds no claim lease');
  assert(grants.grants.some(g=>g.enforcer==='tool_registry'&&g.tool==='fixture'&&g.expires_at===null));
  for(const [id,claimId,why] of [[running,claim.claim_id,'running'],[expiredRequest,expiredClaim.claim_id,'second claimed']]) {
    assert.match((await a.mcp('W1','finish',{request_id:id,claim_id:claimId,outcome:'completed',summary:'late',result:'must be refused'})).error,/assignment_cancelled/,`${why} job finish is refused after the end`);
    assert.equal(a.q('SELECT cancelled_reason FROM assignments WHERE request_id=?',id)[0].cancelled_reason,'requester_authority_revoked',`${why} job is fenced as revoked`);
    assert.equal(a.q('SELECT count(*) n FROM reports WHERE request_id=?',id)[0].n,0,`${why} job keeps no report`);
  }
  assert.equal(a.q('SELECT status,cancelled_reason FROM assignments WHERE request_id=?',queued)[0].cancelled_reason,'requester_authority_revoked','the queued job is cancelled');
  assert.equal(a.q('SELECT status FROM assignments WHERE request_id=?',completed)[0].status,'finished');
  assert.equal(a.q('SELECT result FROM reports WHERE request_id=?',completed)[0].result,'preserved','a finished result is kept');
  fs.writeFileSync(path.join(a.home,'.config/dot-bridge/workers.json'),JSON.stringify({workers:{dot:{connections:[{issuer:'fixture',subject:'W1',client_id:'fixture'}],repos:[]},other:{connections:[{issuer:'fixture',subject:'W2',client_id:'fixture'}],repos:[]}}}),{mode:0o600});
  cli('worker','allow','dot','example/repo');
  assert.equal(a.q('SELECT count(*) AS n FROM relationships WHERE counterpart_ref=?','dot')[0].n,1);
  assert(a.q('SELECT ended_at FROM relationships WHERE relationship_id=?','rel_fixture')[0].ended_at);
  cli('worker','allow','other','example/repo');
  const other=a.q('SELECT * FROM relationships WHERE counterpart_ref=?','other')[0];
  assert.equal(other.pattern,'outbound_only');assert.equal(other.ended_at,null);
  cli('relationships','end',other.relationship_id);
  await a.control({op:'restart'});
  assert(a.q('SELECT ended_at FROM relationships WHERE relationship_id=?',other.relationship_id)[0].ended_at);
  console.log('PASS relationship end fences new admissions, cancels queued work, fences claimed work, and keeps finished results and independent grants');
} finally {await a.close();}
