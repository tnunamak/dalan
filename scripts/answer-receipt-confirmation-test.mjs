import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';

const originalHome=process.env.HOME;
const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'answer-receipt-'));
process.env.HOME=scratch;
// The questions-v1 catalog carries both the question tools and release; the default fixture profile has no release.
const a=new DotBridgeAdapter({serverEnv:{DOT_BRIDGE_CATALOG_PROFILE:'questions-v1'}});
const owner='fixture-owner-capability';
const text='fixture committed answer';
const question='fixture-question';
const ok=(r,label)=>{ assert.ok(r?.value,label+': '+(r?.error??'missing reply')); return r.value; };
async function submit(id) {
  ok(await a.admin('POST','/submit',{assignment:{schema_version:1,request_id:id,brief:'Inert answer receipt fixture',
    inputs:[],execution_scope:'read-only',expected_output:'fixture result'},delivery:'none',owner_token:owner}),'submit');
}
async function claim(id,subject,acquisition) {
  const first=ok(await a.mcp(subject,'claim',{request_id:id,claimant:subject,acquisition_id:acquisition,lease_ms:60000}),'claim admission');
  assert.equal(typeof first.claim_id,'string','claim has a native grant ID');
  return first;
}
const snapshot=id=>[
  ...['job_questions','reports','lifecycle_events','notifications','question_answer_wakes'].map(table=>
    a.q('SELECT * FROM '+table+' WHERE request_id=? ORDER BY rowid',id)),
];
// W2b-72: an unmarked owner answer now counts as a model's. This fixture tests answer receipts, not who answers, so it answers on the
// person-proven path (answered_by human with the operator key); ownerOnly keeps the plain owner-capability answer for the refusal case.
const post=(route,body,headers)=>new Promise((resolve,reject)=>{const t=JSON.stringify(body);
  const req=http.request({socketPath:a.socket,method:'POST',path:route,headers:{'content-type':'application/json','content-length':Buffer.byteLength(t),...headers}},res=>{
    let o='';res.setEncoding('utf8');res.on('data',c=>o+=c);res.on('end',()=>{let j;try{j=JSON.parse(o);}catch{j={raw:o};}resolve(res.statusCode>=400?{error:j.error??o,errorCode:j.code}:{value:j});});});
  req.on('error',reject);req.end(t);});
const operatorKey=()=>fs.readFileSync(path.join(a.home,'.config/dot-bridge/operator.key'),'utf8').trim();
const reply=(id,cap=owner,body=text)=>post('/answer',{id,question_id:question,text:body,answered_by:'human'},{'x-owner-capability':cap,'x-operator-key':operatorKey()});
const ownerOnly=(id,cap=owner,body=text)=>a.admin('POST','/answer',{id,question_id:question,text:body},cap);
const expected=id=>({request_id:id,question_id:question,answered:true});

try {
  await a.init();
  await a.reset();
  const id='req_answer_confirm';
  await submit(id);
  const first=await claim(id,'W1','fixture-first');
  ok(await a.mcp('W1','ask_question',{request_id:id,claim_id:first.claim_id,question_id:question,text:'Please confirm the fixture'}),'ask');
  // The question parks the asking run; the run proves its stop with release before the answer arrives.
  ok(await a.mcp('W1','release',{request_id:id,claim_id:first.claim_id,epoch:first.epoch}),'release');

  // Fault at the client boundary: the real owner HTTP call commits, but the caller
  // does not retain or use the response. Restart before confirming that receipt.
  await reply(id);
  assert.equal(a.q1('SELECT answer FROM job_questions WHERE request_id=? AND question_id=?',id,question)?.answer,text);
  const committed=snapshot(id);
  await a.control({op:'restart'});
  assert.deepEqual(ok(await reply(id),'retry after restart'),expected(id));
  assert.deepEqual(snapshot(id),committed);
  assert.ok((await reply(id,owner,'different fixture answer')).error,'modified text cannot overwrite the answer');
  assert.ok((await reply(id,'different-fixture-owner')).error,'a different owner cannot confirm it');

  const next=await claim(id,'W2','fixture-second');
  assert.equal(next.epoch,first.epoch+1);
  const regranted=snapshot(id);
  assert.deepEqual(ok(await reply(id),'retry after regrant'),expected(id));
  assert.deepEqual(snapshot(id),regranted);
  assert.ok((await a.mcp('W1','consume_answer',{request_id:id,claim_id:first.claim_id,question_id:question})).error);
  // The owner retries never renew authority: only the successor's own consume reads the answer, once.
  assert.equal(ok(await a.mcp('W2','consume_answer',{request_id:id,claim_id:next.claim_id,question_id:question}),'successor consume').answer,text);
  for (const [who,grant] of [['W1',first]]) {
    const observed=await a.mcp(who,'get',{request_id:id,claim_id:grant.claim_id});
    assert.equal(JSON.stringify(observed).includes(text),false,'worker get never replays the old answer');
  }
  // get says whether the caller's own live claim holds the job: only the current holder's does, until it finishes.
  assert.equal(ok(await a.mcp('W2','get',{request_id:id}),'holder get').holds_your_slot,true);
  const earlier=ok(await a.mcp('W1','get',{request_id:id}),'earlier get');
  assert.equal(earlier.holds_your_slot,false);assert.match(earlier.guidance,earlier.uses_your_lane?/^Not yours: no live claim of yours holds it, so do not work on it\./:/^Not yours; slot free\. No live claim of yours holds it/);
  ok(await a.mcp('W2','finish',{request_id:id,claim_id:next.claim_id,outcome:'completed',
    summary:'Fixture finished',result:'No external effects'}),'finish');
  const done=ok(await a.mcp('W2','get',{request_id:id}),'finished get');
  assert.equal(done.holds_your_slot,false);assert.equal(done.uses_your_lane,false);assert.match(done.guidance,/^Not yours; slot free\. It is finished and it uses none of your lanes/);
  const finished=snapshot(id);
  assert.deepEqual(ok(await reply(id),'retry after finish'),expected(id));
  assert.deepEqual(snapshot(id),finished);
  assert.ok((await reply(id,owner,'different fixture answer')).error);

  const humanId='req_human-confirm';
  await submit(humanId);
  const humanClaim=await claim(humanId,'W1','fixture-human');
  ok(await a.mcp('W1','ask_question',{request_id:humanId,claim_id:humanClaim.claim_id,question_id:question,
    purpose:'human_decision',text:'Inert human-purpose fixture'}),'human-purpose ask');
  ok(await a.mcp('W1','release',{request_id:humanId,claim_id:humanClaim.claim_id,epoch:humanClaim.epoch}),'human release');
  assert.ok((await ownerOnly(humanId)).error,'owner capability alone is not human approval');
  assert.equal(a.q1('SELECT answered_at FROM job_questions WHERE request_id=? AND question_id=?',humanId,question)?.answered_at,null);
  console.log('answer-receipt-confirmation-test: ok');
} finally {
  try { if(a.jwksServer) await a.close(); }
  finally {
    if(originalHome===undefined)delete process.env.HOME;else process.env.HOME=originalHome;
    fs.rmSync(scratch,{recursive:true,force:true});
  }
}
