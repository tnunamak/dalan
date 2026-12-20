import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';

const adapter=new DotBridgeAdapter();
before(async()=>{await adapter.init();await adapter.reset();});
after(()=>adapter.close());

const ok=reply=>{
  assert.equal(reply.error,undefined,JSON.stringify(reply));
  assert.ok(reply.value);
  return reply.value;
};

for(const protocol of [false,true]) {
  const path=protocol?'protocol':'ordinary';
  test(`the worker reads the owner note before finishing a job on the ${path} path`,async()=>{
    const id=adapter.requestId(path),token=adapter.ownerToken(path);
    const intent={source:'fixture-source',policy:'fixture-policy'};
    const assignment={schema_version:1,request_id:id,brief:'Owner note finish fixture',inputs:[],
      execution_scope:'read-only',expected_output:'fixture result',
      ...(protocol?{protocol:{profile:'job-v0',...intent,scope:'fixture',destination:'owner',
        retain_until_ms:adapter.baseMs+100000}}:{})};
    ok(await adapter.admin('POST','/submit',{assignment,delivery:'none',owner_token:token,consumer:'owner-digest'}));
    const mcp=async(name,args)=>ok(await adapter.mcp('W1',name,{request_id:id,...args}));
    const claim=await mcp('claim',{claimant:'the worker',acquisition_id:'first',lease_ms:60000,
      ...(protocol?{command_key:'claim',expected_revision:1}:{})});
    const finishArgs={claim_id:claim.claim_id,outcome:'completed',summary:'Fixture complete',
      result:JSON.stringify(intent),...(protocol?{command_key:'finish',expected_revision:claim.revision,
        epoch:claim.epoch,artifact_ids:[]}:{})};
    const finish=()=>mcp('finish',finishArgs);
    const reports=()=>adapter.q('SELECT receipt_id FROM reports WHERE request_id=?',id);
    const {request_id,...note}=ok(await adapter.admin('POST','/note',{id,text:'Consider the updated fixture.'},token));
    assert.equal(request_id,id);
    if(protocol) {
      // Protocol jobs never defer: their finish is a keyed command, and notes reach the worker as protocol events.
      const receipt=await finish();
      assert.ok(receipt.receipt_id);
      assert.equal(receipt.terminal,true);
      assert.deepEqual(reports().map(row=>row.receipt_id),[receipt.receipt_id]);
      return;
    }
    const deferred=await finish();
    assert.equal(deferred.deferred,true);
    assert.equal(deferred.status,'claimed');
    assert.equal(deferred.terminal,false);
    // The deferred reply carries the bare note; only get supplies revision_seq and kind, the fields note_acks need.
    assert.deepEqual(deferred.owner_notes,[note]);
    const workerNotes=[{...note,revision_seq:1,kind:'note'}];
    assert.match(deferred.guidance,/read the assignment.*finish again|Call get with this exact claim_id.*finish again/i);
    assert.equal(deferred.receipt_id,undefined);
    assert.deepEqual(reports(),[]);
    assert.deepEqual(await finish(),deferred);

    const read=await mcp('get',{});
    assert.deepEqual(read.owner_notes,workerNotes);
    const receipt=await finish();
    assert.ok(receipt.receipt_id);
    assert.equal(receipt.terminal,true);
    assert.deepEqual(reports().map(row=>row.receipt_id),[receipt.receipt_id]);
    const retry=await finish();
    assert.equal(retry.receipt_id,receipt.receipt_id);
    assert.deepEqual(reports().map(row=>row.receipt_id),[receipt.receipt_id]);
  });
}
