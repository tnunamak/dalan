import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {finishResultWorkerReply} from '../src/finish-result.mjs';
const placeholder='undefined\n\nOnly supplied pinned evidence reviewed; no commands, tests, edits, or releases.';
function fixture(t){
 const s=new Store(':memory:'), id='finish-output-fixture';
 t.after(()=>s.db.close());
 s.submit({schema_version:1,request_id:id,brief:'Fixture job'},{mode:'none'},null,'fixture-owner');
 return {s,id,c:s.claim(id,'fixture worker').claim_id};
}
test('missing or malformed report keeps its live grant and accepts a concrete retry',t=>{
 const {s,id,c}=fixture(t);
 for(const result of [placeholder,undefined,null,42,'','  \n  ']) {
  assert.throws(()=>s.finish(id,c,'completed','undefined',result),error=>{
   const frame=finishResultWorkerReply(error);
   assert.equal(frame.isError,false);
   const body=JSON.parse(frame.content[0].text);
   assert.deepEqual(frame.structuredContent,body);
   assert.equal(body.error_code,result===null||result===42?'invalid_finish_result':'finish_result_required');
   assert.equal(body.ok,false);
   assert.equal(body.terminal,false);
   assert.equal(body.receipt_id,undefined);
   assert.match(body.action,/call finish again with the same claim_id/);
   return true;
  });
  assert.equal(s.get(id).status,'claimed');
  assert.equal(s.get(id).report,null);
 }
 const actual='Exact owner prose\n\nIncludes the word undefined as data.';
 const receipt=s.finish(id,c,'completed','Exact owner prose',actual);
 assert.equal(s.get(id).report.result,actual);
 assert.deepEqual(s.finish(id,c,'completed','Exact owner prose',actual),{...receipt,duplicate:true});
});
test('intentional text, explicit blocked legacy output and exact historical receipt replay remain valid',t=>{
 const a=fixture(t);
 const receipt=a.s.finish(a.id,a.c,'completed','Observed JavaScript return value','undefined');
 assert.equal(a.s.get(a.id).report.result,'undefined');
 const b=fixture(t);
 const historical='No submitted patch applied at the exact pin. No changes produced.';
 const result='The supplied hunks were rejected.';
 assert.throws(()=>b.s.finish(b.id,b.c,'blocked',historical,result),error=>{
  const body=finishResultWorkerReply(error).structuredContent;
  assert.equal(body.error_code,'blocked_reason_required');
  assert.equal(body.retry_same_claim,true);
  assert.match(body.action,/reason: patch_does_not_apply, hunks rejected at the pin/);
  for(const code of ['pin_unavailable','patch_does_not_apply','scope_denied','brief_unclear','tests_not_runnable','needs_decision','other'])
   assert.ok(body.action.includes(code),code);
  return true;
 });
 assert.equal(b.s.get(b.id).status,'claimed');
 assert.equal(b.s.get(b.id).report,null);
 const summary='reason: patch_does_not_apply, hunks rejected at the pin';
 const blocked=b.s.finish(b.id,b.c,'blocked',summary,result);
 assert.equal(b.s.get(b.id).report.blocked_reason,'patch_does_not_apply');
 b.s.db.prepare('UPDATE reports SET summary=? WHERE request_id=?').run(historical,b.id);
 assert.equal(b.s.get(b.id).report.blocked_reason,null);
 assert.equal(b.s.finish(b.id,b.c,'blocked',historical,result).receipt_id,blocked.receipt_id);
 // Represent a legacy persisted report; no new finish can write this placeholder shape.
 a.s.db.prepare('UPDATE reports SET summary=?,result=? WHERE request_id=?').run('undefined',placeholder,a.id);
 assert.equal(a.s.finish(a.id,a.c,'completed','undefined',placeholder).receipt_id,receipt.receipt_id);
});

test('an explicit execution-risk refusal stays terminal and records the original report',t=>{
 const {s,id,c}=fixture(t);
 const text='execution-risk check on the cloned ... checkout content bars editing, building, testing or applying patches to that content in this worker';
 const receipt=s.finish(id,c,'blocked','BLOCKED: '+text,text);
 const saved=s.get(id);
 assert.equal(receipt.terminal,true);
 assert.equal(saved.status,'finished');
 assert.equal(saved.report.outcome,'refused_by_provider');
 assert.equal(saved.report.summary,'BLOCKED: '+text);
 assert.equal(saved.report.result,text);
 assert.equal(saved.lifecycle_events.filter(event=>event.type==='claimed').length,1);
 assert.equal(saved.lifecycle_events.filter(event=>event.type==='queued').length,1);
});
test('an execution-risk mention without explicit refusal keeps its ordinary blocker',t=>{
 const {s,id,c}=fixture(t);
 const reason='reason: other, documentation mentions an execution-risk check';
 s.finish(id,c,'blocked',reason,'The execution-risk check on the cloned sample checkout content recommends reviewing planned edits.');
 const saved=s.get(id);
 assert.equal(saved.status,'finished');
 assert.equal(saved.report.outcome,'blocked');
 assert.equal(saved.report.blocked_reason,'other');
});
