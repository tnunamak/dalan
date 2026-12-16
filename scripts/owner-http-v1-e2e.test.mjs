import assert from 'node:assert/strict';
import {test} from 'node:test';
import {harness} from './fault-cancel-finish-e2e.mjs';

test('owner v1 routes reuse job authority and preserve withdrawal and legacy behavior', {timeout:35000}, async()=>{
  const h=await harness('owner-v1',{legacyHome:true,isolatedServiceHome:true});
  try{
    await h.start();
    const job='fixture_owner_v1', owner='synthetic scoped owner';
    const submitted={assignment:{schema_version:1,request_id:job,brief:'Inert owner fixture',inputs:[],
      expected_output:'A short observation',execution_scope:'read-only'},owner_token:owner,consumer:'owner-digest'};
    const good={'x-owner-capability':owner};
    const preview=await h.admin('/owner/v1/job/preview',submitted);
    assert.equal(preview.status,200);
    assert.equal(preview.body.stored,false);
    assert.equal((await h.admin('/owner/v1/job/submit',submitted)).status,200);
    const missing=await h.admin('/owner/v1/job?id=missing_job',null,good);
    const other=await h.admin('/owner/v1/job?id='+job,null,{'x-owner-capability':'wrong owner'});
    assert.equal(missing.status,404);assert.equal(other.status,404);assert.deepEqual(missing.body,other.body);
    assert.equal(other.body.type,'urn:dalan:owner-problem:owner-not-found');
    const legacy=await h.admin('/get?id='+job+'&peek=1',null,good);
    const versioned=await h.admin('/owner/v1/job?id='+job+'&peek=1',null,good);
    assert.equal(versioned.status,200);assert.equal(legacy.status,200);
    assert.equal(versioned.body.request_id,legacy.body.request_id);
    const withdrawal={id:job,command_key:'fixture-key-v1'};
    const first=await h.admin('/owner/v1/job/withdraw',withdrawal,good);
    const again=await h.admin('/owner/v1/job/withdraw',withdrawal,good);
    assert.equal(first.status,200);assert.equal(first.body.disposition,'withdrawn_while_queued');assert.deepEqual(again.body,first.body);
    h.beginPassedTeardown();
  }finally{await h.close();}
});
