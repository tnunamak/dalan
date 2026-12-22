import assert from 'node:assert/strict';
import { after,before,test } from 'node:test';
import { DotBridgeAdapter } from './conformance/adapter-dot-bridge.mjs';

const adapter=new DotBridgeAdapter();
before(async()=>{await adapter.init();await adapter.reset();});
after(()=>adapter.close());
const ok=r=>{assert.equal(r.error,undefined,JSON.stringify(r));assert.ok(r.value);return r.value;};
const allowed=new Set(['request_id','status','target_worker','execution','review','created_at','valid_until','cancellation_requested','authority_revoked','report','holds_your_slot','uses_your_lane','guidance','worker_release']);
const statusOnly=view=>{
  assert.deepEqual(Object.keys(view).filter(k=>!allowed.has(k)),[]);
  assert.equal(view.report,null);
};
async function job(key) {
  const id=adapter.requestId(key),owner=adapter.ownerToken(key),brief='Synthetic ordinary assignment '+key;
  const assignment={schema_version:1,request_id:id,brief,inputs:[],execution_scope:'read-only',expected_output:'test'};
  ok(await adapter.admin('POST','/submit',{assignment,delivery:'none',owner_token:owner,consumer:'owner-digest'}));
  const rpc=async(who,name,args={})=>ok(await adapter.mcp(who,name,{request_id:id,...args}));
  const claim=async(attempt)=>rpc('W1','claim',{claimant:'fixture worker',acquisition_id:key+'-'+attempt,lease_ms:60000});
  return {id,owner,brief,rpc,claim};
}

test('untied worker gets only status; ties preserve queued, work, cancel, and result metadata',async()=>{
  const j=await job('stranger-held-and-finished');
  assert.equal((await j.rpc('W2','get')).assignment.brief,j.brief,'an eligible queued reader gets the existing answer');
  const held=await j.claim(1);
  const someoneElse=await j.rpc('W2','get');
  assert.equal(someoneElse.status,'claimed');
  statusOnly(someoneElse);
  assert.equal((await j.rpc('W1','get')).assignment.brief,j.brief);

  await adapter.control({op:'advance',to:adapter.now+61000});
  await adapter.tick();
  const second=await j.claim(2);
  assert.notEqual(second.claim_id,held.claim_id);
  assert.equal((await j.rpc('W1','get')).claim.epoch,2);
  statusOnly(await j.rpc('W2','get'));
  const answer=await j.rpc('W1','finish',{claim_id:second.claim_id,outcome:'completed',summary:'Synthetic receipt',result:'Synthetic result'});
  const own=await j.rpc('W1','get');
  assert.equal(own.report.receipt_id,answer.receipt_id);
  assert.ok(Array.isArray(own.artifacts));
  assert.ok(Array.isArray(own.checks));
  const finished=await j.rpc('W2','get');
  assert.equal(finished.status,'finished');
  statusOnly(finished);

  const cancelled=await job('stranger-cancelled');
  await cancelled.claim(1);
  ok(await adapter.admin('POST','/cancel',{id:cancelled.id,reason:'fixture withdrawal'},cancelled.owner));
  const view=await cancelled.rpc('W2','get');
  assert.ok(view.status==='cancelled'||view.cancellation_requested);
  statusOnly(view);
});


test('ordinary status reads reflect a legitimately changed holder',async()=>{
  const j=await job('holder-changed');
  await j.claim(1);
  await adapter.control({op:'advance',to:adapter.now+61000});
  await adapter.tick();
  await j.rpc('W2','claim',{claimant:'successor fixture worker',acquisition_id:'holder-changed-successor',lease_ms:60000});
  const previous=await j.rpc('W1','get');
  assert.equal(previous.status,'claimed');
  statusOnly(previous);
  assert.equal((await j.rpc('W2','get')).assignment.brief,j.brief);
});

test('a parked worker still reads its question; a worker that never held it does not',async()=>{
  const j=await job('stranger-parked');
  const held=await j.claim(1);
  await j.rpc('W1','ask_question',{claim_id:held.claim_id,question_id:'Q',text:'Synthetic choice?'});
  const parked=await j.rpc('W1','get');
  assert.equal(parked.questions[0]?.question_id,'Q');
  statusOnly(await j.rpc('W2','get'));
});
