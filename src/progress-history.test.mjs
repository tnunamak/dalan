import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';

function fixture(t){
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  for(const request_id of ['fixture_progress','fixture_foreign'])
    store.submit({schema_version:1,request_id,brief:'Progress fixture.',inputs:[],
      expected_output:'Result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  const insert=store.db.prepare('INSERT INTO progress(request_id,note,created_at,worker) VALUES(?,?,?,?)');
  return {store,add:(note,id='fixture_progress')=>insert.run(id,note,'2026-12-19T00:00:00.000Z','dot')};
}
test('bounded recent progress and owner keyset continuation preserve order and count',t=>{
  const {store,add}=fixture(t), id='fixture_progress';
  for(let i=0;i<75;i++) {add(String(i));if(i%4===0)add('outside','fixture_foreign');}
  const recent=store.get(id);
  assert.deepEqual(recent.progress.map(p=>p.note),Array.from({length:32},(_,i)=>String(43+i)));
  assert.equal(recent.progress_history.total_count,75);
  assert.equal(recent.progress_history.returned_count,32);
  add('new arrival');
  const second=store.ownerProgressHistory(id,'owner',recent.progress_history.next_before);
  assert.deepEqual(second.progress.map(p=>p.note),Array.from({length:32},(_,i)=>String(11+i)));
  const last=store.ownerProgressHistory(id,'owner',second.progress_history.next_before);
  assert.deepEqual(last.progress.map(p=>p.note),Array.from({length:11},(_,i)=>String(i)));
  assert.equal(last.progress_history.next_before,null);
  assert.throws(()=>store.ownerProgressHistory(id,'wrong','malformed'),e=>e.owner_access_unavailable===true);
  assert.throws(()=>store.ownerProgressHistory(id,'owner','malformed'),{code:'invalid_progress_cursor'});
  const projection=store.requesterResultStatus.bind(store);
  store.requesterResultStatus=(job,status)=>job===id?'checking':projection(job,status);
  assert.deepEqual(store.ownerProgressHistory(id,'owner',recent.progress_history.next_before),{request_id:id,status:'checking'});
  store.requesterResultStatus=projection;
  assert.throws(()=>store.ownerProgressHistory('fixture_foreign','owner',recent.progress_history.next_before),{code:'invalid_progress_cursor'});
});
test('legacy oversized progress is bounded and marked; internal metadata excludes history',t=>{
  const {store,add}=fixture(t), id='fixture_progress';
  add('🙂'.repeat(17000));
  const got=store.get(id);
  assert.equal(Buffer.byteLength(got.progress[0].note),16384);
  assert.equal(got.progress[0].note_truncated,true);
  assert.equal(got.progress_history.truncated_count,1);
  assert.equal(store.db.prepare('SELECT length(note) n FROM progress WHERE request_id=?').get(id).n,17000);
  assert.deepEqual(store.assignmentMetadata(id),{request_id:id,status:got.status,cancelled_at:got.cancelled_at,
    cancelled_reason:got.cancelled_reason,execution:got.execution,review:got.review,target_worker:got.target_worker,assignment:got.assignment});
});

test('legacy small rows keep acknowledgment shape and an empty page means no progress',t=>{
  const {store,add}=fixture(t), id='fixture_progress';
  const empty=store.ownerProgressHistory(id,'owner');
  assert.deepEqual(empty.progress,[]);
  assert.equal(empty.progress_history.total_count,0);
  const at='2026-12-19T00:00:00.000Z';
  const progress=add('still here');
  store.db.prepare('INSERT INTO messages(message_id,text,text_sha256,preview,created_at,target_worker) VALUES(?,?,?,?,?,?)')
    .run('fixture-message','example','unused','example',at,'dot');
  store.db.prepare('INSERT INTO work_messages(message_id,request_id,progress_id) VALUES(?,?,?)')
    .run('fixture-message',id,progress.lastInsertRowid);
  assert.deepEqual(store.get(id).progress,[{note:'still here',created_at:at,kind:'ack_message',
    message_id:'fixture-message',acknowledged_by_worker:'dot'}]);
  add('BLOCKED: an older unresolved blocker');
  for(let i=0;i<35;i++)add('later ordinary progress');
  assert(!store.get(id).progress.some(p=>p.note.startsWith('BLOCKED:')));
  assert.equal(store.ownerInbox(id).unanswered_blocker.text,'BLOCKED: an older unresolved blocker');
});

test('the owner can distinguish a checkpoint receipt from identical worker words, also on older pages',t=>{
  const {store,add}=fixture(t), id='fixture_progress', note='A continuation checkpoint was accepted.';
  const claim=store.claim(id,'fixture','fixture-subject').claim_id;
  const write=text=>store.progress(id,claim,text,'fixture-subject',false,'dot');
  write(note);
  write('CHECKPOINT v1: '+JSON.stringify({key:'step',summary:'Private fixture work',artifact_ids:[]}));
  const progress=store.get(id).progress;
  assert.deepEqual(progress[0],{note,created_at:progress[0].created_at});
  assert.deepEqual(progress[1],{note,created_at:progress[1].created_at,source:'dalan'});
  for(let i=0;i<32;i++)add('another '+i);
  assert.deepEqual(store.ownerProgressHistory(id,'owner',store.get(id).progress_history.next_before).progress,progress);
});
