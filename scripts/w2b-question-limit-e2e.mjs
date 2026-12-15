#!/usr/bin/env node
// V2-85 (advertise half), v3 W2.3: a worker is told the question limit and what remains on the claim/get reply, on the ask reply and on the
// requester's list, counted exactly as the refusal counts (distinct clarifications per rooted chain).
import assert from 'node:assert/strict';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';

const adapter=new DotBridgeAdapter({serverEnv:{DOT_BRIDGE_CATALOG_PROFILE:'batch-claim-v1'}});
const payload=(id,extra={})=>({schema_version:1,request_id:id,brief:'question limit fixture',inputs:[],expected_output:'one answer',execution_scope:'read-only',...extra});
async function submit(name,extra={}) {
  const id=adapter.requestId(name),cap=adapter.ownerToken(name);
  const result=await adapter.admin('POST','/submit',{consumer:'owner-digest',assignment:payload(id),delivery:'none',owner_token:cap,...extra});assert(result.value,JSON.stringify(result));
  return {id,cap};
}
const claim=async(id,acq)=>{const r=await adapter.mcp('W1','claim',{next:1,claimant:'W1',acquisition_id:acq});const g=r.value?.claims?.[0];assert(g?.request_id===id,JSON.stringify(r));return g;};
const resume=async(id,grant,acq)=>{
  const released=await adapter.mcp('W1','release',{request_id:id,claim_id:grant.claim_id,epoch:grant.epoch});assert(released.value,JSON.stringify(released));
  return claim(id,acq);
};
const ask=(id,grant,q)=>adapter.mcp('W1','ask_question',{request_id:id,claim_id:grant.claim_id,question_id:q,text:`Which ${q}?`});
const consume=(id,grant,q)=>adapter.mcp('W1','consume_answer',{request_id:id,claim_id:grant.claim_id,question_id:q});
const limit=(used)=>({limit:2,used,remaining:2-used});
try {
  await adapter.init();await adapter.reset();
  const {id,cap}=await submit('limit_one');
  const g1=await claim(id,'a1');
  const readReply=await adapter.mcp('W1','get',{request_id:id,claim_id:g1.claim_id});const read=readReply.value;assert(read,JSON.stringify(readReply));
  assert.deepEqual(read.question_limit,limit(0),'get for an active grant advertises the limit');
  const first=await ask(id,g1,'q1');
  assert.deepEqual(first.value.question_limit,limit(1),'the ask reply carries it');
  const listed=(await adapter.admin('GET',`/questions?id=${id}`,undefined,cap)).value;
  assert.deepEqual(listed.question_limit,limit(1),'the requester list carries it');
  await adapter.admin('POST','/answer',{id,question_id:'q1',text:'a1'},cap);
  const g2=await resume(id,g1,'a2');
  assert((await consume(id,g2,'q1')).value);
  const nextRead=(await adapter.mcp('W1','get',{request_id:id,claim_id:g2.claim_id})).value;
  assert.deepEqual(nextRead.question_limit,limit(1));
  const second=await ask(id,g2,'q2');
  assert.deepEqual(second.value.question_limit,limit(2));
  await adapter.admin('POST','/answer',{id,question_id:'q2',text:'a2'},cap);
  const g3=await resume(id,g2,'a3');
  assert((await consume(id,g3,'q2')).value);
  assert.deepEqual((await adapter.mcp('W1','get',{request_id:id,claim_id:g3.claim_id})).value.question_limit,limit(2));
  const third=await ask(id,g3,'q3');
  assert.match(third.error??'',/question_limit_reached/,JSON.stringify(third));
  assert.match(third.error,/limit 2.*used 2.*remaining 0/,'the refusal carries the figures');
  console.log('w2b-question-limit-e2e: ok');
} finally {await adapter.close();}
