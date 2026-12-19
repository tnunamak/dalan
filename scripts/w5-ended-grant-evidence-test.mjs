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
  assert.equal(read.report?.receipt_id,receipt.receipt_id);
  assert.equal(read.report?.summary,'Fixture complete');
  assert.equal(read.owner_evidence,'not_visible_after_grant_ended');
  for(const key of ['decision','consumption','action','use_states','outcome_stages','result_delivery','delivery'])
    assert.equal(read[key],undefined,key);
  assert.equal(read.report.delegated_result,undefined);
  assert.equal(read.report.check_evidence_scope,undefined);
});

test('OWNER_EVIDENCE_FIELDS is v3 Amendment 3\'s exact 9-field list',()=>{
  const source=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const match=source.match(/const OWNER_EVIDENCE_FIELDS=\[([^\]]*)\];/);
  assert.ok(match,'OWNER_EVIDENCE_FIELDS constant present');
  const fields=[...match[1].matchAll(/'([^']+)'/g)].map(m=>m[1]);
  assert.deepEqual(fields,['decision','consumption','action','use_states','outcome_stages','result_delivery','delivery','report.delegated_result','check_evidence_scope']);
});
