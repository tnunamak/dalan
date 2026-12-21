import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';

const adapter=new DotBridgeAdapter();
before(async()=>{await adapter.init();await adapter.reset();});
after(()=>adapter.close());
const ok=reply=>{assert.equal(reply.error,undefined,JSON.stringify(reply));assert.ok(reply.value);return reply.value;};

test('the owner and holder retain their view; a non-holder gets status, and only the submitter gets a receipt',async()=>{
  const id=adapter.requestId('worker-status-projection'),token=adapter.ownerToken('worker-status-projection');
  const brief='Synthetic working context';
  const assignment={schema_version:1,request_id:id,brief,inputs:[],execution_scope:'read-only',expected_output:'fixture'};
  ok(await adapter.admin('POST','/submit',{assignment,delivery:'none',owner_token:token,consumer:'owner-digest'}));
  const rpc=async(subject,name,args={})=>ok(await adapter.mcp(subject,name,{request_id:id,...args}));
  const owner=async()=>ok(await adapter.admin('GET',`/get?id=${encodeURIComponent(id)}`,undefined,token));
  const claim=await rpc('W1','claim',{claimant:'fixture worker',acquisition_id:'projection-first',lease_ms:60000});
  const own=await rpc('W1','get');
  assert.equal(own.assignment?.brief,brief);
  assert.equal((await owner()).assignment?.brief,brief);
  const other=await rpc('W2','get');
  assert.equal(other.status,'claimed');
  for(const field of ['assignment','claim','owner_notes','questions','progress','artifacts','lifecycle_events'])
    assert.equal(other[field],undefined,field);
  assert.equal(other.report,null);
  const result=await rpc('W1','finish',{claim_id:claim.claim_id,outcome:'completed',summary:'Fixture receipt',result:'Synthetic report body'});
  const submitted=await rpc('W1','get');
  assert.deepEqual(submitted.report,{receipt_id:result.receipt_id,outcome:'completed',summary:'Fixture receipt'});
  assert.equal(submitted.owner_evidence,'not_visible_after_grant_ended');
  assert.equal(submitted.assignment,undefined);
  const unrelated=await rpc('W2','get');
  assert.equal(unrelated.status,'finished');
  assert.equal(unrelated.report,null);
  assert.equal(unrelated.assignment,undefined);
  assert.equal((await owner()).report?.result,'Synthetic report body');
});

test('request-only get follows the current authenticated claim, including after reclaim',async()=>{
  const name='reclaim-worker-status-projection',id=adapter.requestId(name),token=adapter.ownerToken(name);
  const brief='Synthetic multi-attempt work context';
  const assignment={schema_version:1,request_id:id,brief,inputs:[],execution_scope:'read-only',expected_output:'fixture'};
  ok(await adapter.admin('POST','/submit',{assignment,delivery:'none',owner_token:token,consumer:'owner-digest'}));
  const rpc=async(subject,name,args={})=>ok(await adapter.mcp(subject,name,{request_id:id,...args}));
  const claim=(subject,attempt)=>rpc(subject,'claim',{claimant:'fixture worker',acquisition_id:'projection-reclaim-'+attempt,lease_ms:60000});
  const expire=async()=>{
    await adapter.control({op:'advance',to:adapter.now+61000});
    await adapter.tick();
    assert.equal((await rpc('W1','get')).status,'queued');
  };
  const statusOnly=(view)=>{
    for(const field of ['claim','owner_notes','questions','progress','artifacts','lifecycle_events','recovery','guidance','checks_pending'])
      assert.equal(view[field],undefined,field);
    assert.equal(view.report,null);
  };
  const queued=await rpc('W1','get');
  assert.equal(queued.status,'queued');
  assert.deepEqual(Object.keys(queued.assignment??{}),['brief']);
  statusOnly(queued);

  const first=await claim('W1',1);
  const before=await rpc('W1','get');
  assert.equal(before.assignment?.brief,brief);
  assert.equal(before.checks_pending,false);
  assert.equal(typeof before.guidance,'string');
  await expire();

  const second=await claim('W1',2);
  assert.equal(second.epoch,2);
  assert.notEqual(second.claim_id,first.claim_id);
  const same=await rpc('W1','get');
  assert.equal(same.assignment?.brief,brief);
  assert.equal(same.claim?.epoch,2);
  assert.equal(same.checks_pending,false);
  assert.equal(typeof same.guidance,'string');
  await expire();

  const third=await claim('W2',3);
  const old=await rpc('W1','get');
  assert.equal(old.status,'claimed');
  assert.equal(old.assignment,undefined);
  statusOnly(old);
  const current=await rpc('W2','get');
  assert.equal(current.assignment?.brief,brief);
  assert.equal(current.claim?.epoch,third.epoch);
  assert.equal(typeof current.guidance,'string');

  ok(await adapter.admin('POST','/cancel',{id,reason:'fixture cancellation'},token));
  const canceled=await rpc('W2','get');
  assert.ok(canceled.status==='cancelled'||canceled.cancellation_requested);
  assert.equal(canceled.assignment,undefined);
  statusOnly(canceled);
});
