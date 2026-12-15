import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';

// A worker that echoes the claim reply's epoch into finish must not lose its result: the refusal
// says how to fix the call, records nothing, and leaves the same claim open for the retry.
// Stable catalog: protocol-v0 legitimately carries epoch on these tools; the live refusal was on stable.
const adapter=new DotBridgeAdapter({serverEnv:{DOT_BRIDGE_CATALOG_PROFILE:'stable'}});
before(async()=>{await adapter.init();await adapter.reset();});
after(()=>adapter.close());

const ok=reply=>{
  assert.equal(reply.error,undefined,JSON.stringify(reply));
  assert.ok(reply.value,JSON.stringify(reply));
  return reply.value;
};
async function claimedJob(job) {
  const id=adapter.requestId(job);
  const assignment={schema_version:1,request_id:id,brief:'Finish unknown epoch fixture',inputs:[],
    execution_scope:'read-only',expected_output:'fixture result'};
  ok(await adapter.admin('POST','/submit',{assignment,delivery:'none',owner_token:adapter.ownerToken(job),consumer:'owner-digest'}));
  const claim=ok(await adapter.mcp('W1','claim',{request_id:id,claimant:'the worker',acquisition_id:`acq-${job}`,lease_ms:60000}));
  assert.ok(Number.isInteger(claim.epoch),`claim reply carries epoch: ${JSON.stringify(claim)}`);
  return {id,claim};
}
function rows(sql,id) {
  const db=new DatabaseSync(adapter.dbFile,{readOnly:true});
  try { return db.prepare(sql).all(id); } finally { db.close(); }
}
// The refusal is an MCP error result (isError), so a client reading only isError never takes it for an accepted finish.
// Its text is the structured refusal, with the retry fields.
const refusedCall=reply=>{
  assert.equal(reply.value,undefined,`finish with an unknown field must be an error result: ${JSON.stringify(reply)}`);
  assert.equal(typeof reply.error,'string',JSON.stringify(reply));
  return JSON.parse(reply.error);
};
const finishArgs=(id,claim)=>({request_id:id,claim_id:claim.claim_id,outcome:'completed',result:'fixture result',summary:'fixture'});

test('finish with epoch is refused retryably, records nothing, and keeps the same claim open',async()=>{
  const {id,claim}=await claimedJob('finish-epoch-refused');
  const refused=refusedCall(await adapter.mcp('W1','finish',{...finishArgs(id,claim),epoch:claim.epoch}));
  assert.equal(refused.status,'refused',JSON.stringify(refused));
  assert.equal(refused.error_code,'finish_unknown_field',JSON.stringify(refused));
  assert.equal(refused.retry_same_claim,true,JSON.stringify(refused));
  assert.match(refused.action,/without epoch/);
  assert.deepEqual(rows('SELECT claim_id FROM claims WHERE request_id=?',id).map(r=>r.claim_id),[claim.claim_id]);
  assert.deepEqual(rows('SELECT request_id FROM reports WHERE request_id=?',id),[]);
});

test('finish retried without epoch on the same claim is accepted and records exactly one report',async()=>{
  const {id,claim}=await claimedJob('finish-epoch-retry');
  const refused=refusedCall(await adapter.mcp('W1','finish',{...finishArgs(id,claim),epoch:claim.epoch}));
  assert.equal(refused.status,'refused',JSON.stringify(refused));
  assert.equal(refused.retry_same_claim,true,JSON.stringify(refused));
  const accepted=ok(await adapter.mcp('W1','finish',finishArgs(id,claim)));
  assert.ok(accepted.receipt_id||accepted.report_id||accepted.ok!==false,JSON.stringify(accepted));
  assert.equal(rows('SELECT request_id FROM reports WHERE request_id=?',id).length,1);
});

test('progress with an extra epoch is refused with the fix and the claim_id explanation',async()=>{
  const {id,claim}=await claimedJob('progress-epoch-refused');
  const reply=await adapter.mcp('W1','progress',{request_id:id,claim_id:claim.claim_id,epoch:claim.epoch,note:'fixture note'});
  assert.ok(reply.error,`progress with epoch refused: ${JSON.stringify(reply)}`);
  assert.ok(reply.error.startsWith('unknown field epoch'),reply.error);
  assert.match(reply.error,/call progress again without it/);
  assert.match(reply.error,/claim_id already names the epoch/);
});

test('finish echoes an odd or secret-looking field name as "that field"',async()=>{
  const {id,claim}=await claimedJob('finish-odd-field');
  for(const field of ['x'.repeat(100),'ghp_'+'a'.repeat(36)]) {
    const refused=refusedCall(await adapter.mcp('W1','finish',{...finishArgs(id,claim),[field]:1}));
    assert.equal(refused.error_code,'finish_unknown_field');
    assert.match(refused.action,/finish takes no that field/);
    assert.ok(!JSON.stringify(refused).includes(field),'the field name is not echoed');
  }
  assert.deepEqual(rows('SELECT request_id FROM reports WHERE request_id=?',id),[]);
});

test('release with claim_id and epoch still works unchanged',async()=>{
  const {id,claim}=await claimedJob('release-with-epoch');
  const released=ok(await adapter.mcp('W1','release',{request_id:id,claim_id:claim.claim_id,epoch:claim.epoch,note:'fixture release'}));
  assert.equal(released.released,true,JSON.stringify(released));
});
