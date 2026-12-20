import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {after,before,test} from 'node:test';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';

// v3 W5.3 item 2: a worker whose mutation grant ended does not acquire owner evidence visibility.
const adapter=new DotBridgeAdapter();
before(async()=>{await adapter.init();await adapter.reset();});
after(()=>adapter.close());

const ok=reply=>{
  assert.equal(reply.error,undefined,JSON.stringify(reply));
  assert.ok(reply.value);
  return reply.value;
};

test('a worker reading a job after its grant ended sees its own receipt but no owner evidence',async()=>{
  const id=adapter.requestId('ended-grant'),token=adapter.ownerToken('ordinary');
  const assignment={schema_version:1,request_id:id,brief:'Ended grant evidence fixture',inputs:[],
    execution_scope:'read-only',expected_output:'fixture result'};
  ok(await adapter.admin('POST','/submit',{assignment,delivery:'none',owner_token:token,consumer:'owner-digest'}));
  const mcp=async(name,args)=>ok(await adapter.mcp('W1',name,{request_id:id,...args}));
  const claim=await mcp('claim',{claimant:'the worker',acquisition_id:'first',lease_ms:60000});
  const receipt=await mcp('finish',{claim_id:claim.claim_id,outcome:'completed',summary:'Fixture complete',result:'done'});
  assert.ok(receipt.receipt_id);
  const owner=ok(await adapter.admin('GET',`/get?id=${encodeURIComponent(id)}`,undefined,token));
  assert.ok(owner.report?.delegated_result||owner.decision||owner.result_delivery,'owner read carries owner evidence');
  const read=await mcp('get',{});
  // A read after the grant ended is status only (r092-response-projections): the receipt and result come back through the exact
  // receipt recovery or owner route, so nothing owner-side and no report body rides on this read.
  assert.equal(read.status,'finished');
  assert.equal(read.report,null);
  assert.match(read.result_withheld,/does not authorize previous work or its receipt/);
  for(const key of ['decision','consumption','action','use_states','outcome_stages','result_delivery','delivery','owner_evidence'])
    assert.equal(read[key],undefined,key);
});

test('the worker status projection names none of v3 Amendment 3\'s nine owner-evidence fields',()=>{
  // The old withheld-field list is gone: a read without the live grant is built from a short allowlist instead.
  const source=readFileSync(new URL('../src/worker-status-read.mjs',import.meta.url),'utf8');
  const match=source.match(/const statusFields=\[([^\]]*)\];/);
  assert.ok(match,'statusFields allowlist present');
  const fields=[...match[1].matchAll(/'([^']+)'/g)].map(m=>m[1]);
  for(const banned of ['decision','consumption','action','use_states','outcome_stages','result_delivery','delivery','report','delegated_result','check_evidence_scope'])
    assert.ok(!fields.includes(banned),banned);
  assert.ok(fields.includes('request_id')&&fields.includes('status'));
});
