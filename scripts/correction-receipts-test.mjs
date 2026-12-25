import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';

const adapter=new DotBridgeAdapter();
before(async()=>{await adapter.init();await adapter.reset();});
after(()=>adapter.close());

const ok=reply=>{assert.equal(reply.error,undefined,JSON.stringify(reply));assert.ok(reply.value);return reply.value;};
const submit=async job=>{
  const id=adapter.requestId(job),token=adapter.ownerToken(job);
  ok(await adapter.admin('POST','/submit',{assignment:{schema_version:1,request_id:id,brief:`Receipt fixture ${job}`,inputs:[],execution_scope:'read-only',expected_output:'fixture result'},delivery:'none',owner_token:token,consumer:'owner-digest'}));
  return {id,token,mcp:async(name,args)=>ok(await adapter.mcp('W1',name,{request_id:id,...args})),
    owner:async()=>ok(await adapter.admin('GET',`/get?id=${id}`,undefined,token)),
    deliveries:()=>adapter.q('SELECT note_id,epoch,claim_id FROM note_deliveries WHERE request_id=?',id)};
};

test('a note is queued until a worker response carries it, then delivered exactly once with time and epoch',async()=>{
  const j=await submit('rcpt-once');
  const note=ok(await adapter.admin('POST','/note',{id:j.id,text:'Use the new fixture.'},j.token));
  let seen=(await j.owner()).owner_notes;
  assert.deepEqual(seen.map(n=>[n.id,n.receipt.state]),[[note.id,'queued']]);
  assert.equal(seen[0].receipt.since,note.at);
  const claim=await j.mcp('claim',{claimant:'the worker',acquisition_id:'a1',lease_ms:60000});
  const first=(await j.owner()).owner_notes[0].receipt;
  assert.equal(first.state,'delivered');assert.equal(first.epoch,claim.epoch);assert.equal(first.claim_id,claim.claim_id);
  assert.ok(Number.isFinite(Date.parse(first.at)));
  // Later worker reads and a second note do not rewrite the first receipt.
  const worker=await j.mcp('get',{});
  const [shown]=worker.owner_notes;
  assert.deepEqual({id:shown.id,at:shown.at,text:shown.text},{id:note.id,at:note.at,text:note.text});
  assert.equal(shown.receipt,undefined,'the worker sees the note without the sender receipt');
  assert.equal(shown.kind,'note');
  assert.ok(Number.isSafeInteger(shown.revision_seq));
  await j.mcp('get',{});
  assert.deepEqual((await j.owner()).owner_notes[0].receipt,first);
  assert.equal(j.deliveries().length,1);
  const later=ok(await adapter.admin('POST','/note',{id:j.id,text:'One more thing.'},j.token));
  assert.equal((await j.owner()).owner_notes.find(n=>n.id===later.id).receipt.state,'queued');
  await j.mcp('get',{});
  const after=(await j.owner()).owner_notes;
  assert.deepEqual(after.map(n=>n.receipt.state),['delivered','delivered']);
  assert.deepEqual(after[0].receipt,first);
  assert.equal(j.deliveries().length,2);
});

test('a note sent after the job finished is refused with a fix, and an undelivered note shows superseded',async()=>{
  const j=await submit('rcpt-late');
  const claim=await j.mcp('claim',{claimant:'the worker',acquisition_id:'a1',lease_ms:60000});
  await j.mcp('finish',{claim_id:claim.claim_id,outcome:'completed',summary:'Done',result:'ok'});
  const refused=await adapter.admin('POST','/note',{id:j.id,text:'Too late.'},j.token);
  assert.match(refused.error,/job_ended: this job is finished/);
  assert.match(refused.error,/Nothing was sent/);
  assert.match(refused.error,/dalan_correct/);
  assert.deepEqual((await j.owner()).owner_notes,[]);
  // A note that was queued when the job was withdrawn is superseded, not delivered.
  const k=await submit('rcpt-super');
  const note=ok(await adapter.admin('POST','/note',{id:k.id,text:'Never read.'},k.token));
  const cancel=ok(await adapter.admin('POST','/cancel',{id:k.id},k.token));
  assert.equal(cancel.status,'cancelled');
  const receipt=(await k.owner()).owner_notes.find(n=>n.id===note.id).receipt;
  assert.equal(receipt.state,'superseded');
  assert.match(receipt.reason,/ended before a worker read/);
});

test('the cancel reply says what stopped and what did not',async()=>{
  const queued=await submit('rcpt-cancel-q');
  const q=ok(await adapter.admin('POST','/cancel',{id:queued.id},queued.token));
  assert.equal(q.compute_stopped,false);
  assert.match(q.stop_report,/still queued and no worker had started it, so nothing was running/);
  const held=await submit('rcpt-cancel-c');
  await held.mcp('claim',{claimant:'the worker',acquisition_id:'a1',lease_ms:60000});
  const c=ok(await adapter.admin('POST','/cancel',{id:held.id},held.token));
  assert.equal(c.compute_stopped,false);
  assert.match(c.stop_report,/no host sandbox ran/);
  assert.match(c.stop_report,/Not stopped: the worker's own compute\. A hosted agent may keep thinking until its next call; that call is refused/);
  const again=ok(await adapter.admin('POST','/cancel',{id:held.id},held.token));
  assert.match(again.stop_report,/Already cancelled/);
  // A second cancel says the same about the worker as the first one did.
  assert.match(c.scope.not_controlled,/worker may still run/);
  assert.equal(again.scope.not_controlled,c.scope.not_controlled);
  const queuedAgain=ok(await adapter.admin('POST','/cancel',{id:queued.id},queued.token));
  assert.match(q.scope.not_controlled,/nothing was running/);
  assert.equal(queuedAgain.scope.not_controlled,q.scope.not_controlled);
});
