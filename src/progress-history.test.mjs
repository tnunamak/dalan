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
  store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
  const at='2026-12-19T00:00:00.000Z',report='fixture-progress-receipt';
  store.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,'inert-claim','completed','','',?,?)").run(id,report,at);
  store.db.prepare("INSERT INTO delegated_results(report_id,request_id,fields) VALUES(?,?,'{}')").run(report,id);
  store.db.prepare("INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,created_at,updated_at) VALUES(?,?,'verification','open','fixture-obligation',?,?)").run(report,id,at,at);
  assert.deepEqual(store.ownerProgressHistory(id,'owner',recent.progress_history.next_before),{request_id:id,status:'checking'});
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
  store.db.prepare('INSERT INTO messages(message_id,text,text_sha256,preview,created_at) VALUES(?,?,?,?,?)')
    .run('fixture-message','example','unused','example',at);
  store.db.prepare('INSERT INTO work_messages(message_id,request_id,progress_id) VALUES(?,?,?)')
    .run('fixture-message',id,progress.lastInsertRowid);
  assert.deepEqual(store.get(id).progress,[{note:'still here',created_at:at,kind:'ack_message',
    message_id:'fixture-message',acknowledged_by_worker:'dot'}]);
  add('BLOCKED: an older unresolved blocker');
  for(let i=0;i<35;i++)add('later ordinary progress');
  assert(!store.get(id).progress.some(p=>p.note.startsWith('BLOCKED:')));
  assert.equal(store.ownerInbox(id).unanswered_blocker.text,'BLOCKED: an older unresolved blocker');
});

test('owner history observes recorded result status without invoking settlement',t=>{
  const {store,add}=fixture(t),id='fixture_progress';
  add('visible in owner history');
  const visible=store.ownerProgressHistory(id,'owner');
  assert.equal(visible.progress[0].note,'visible in owner history');
  store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
  let called=0;
  store.settleDelegatedLanding=()=>{called++;throw new Error('history must not settle');};
  assert.equal(store.ownerProgressHistory(id,'owner').progress[0].note,'visible in owner history');
  assert.equal(called,0);
  assert.deepEqual(store.get('fixture_foreign').progress_history.row_ids,undefined);
});

test('current owner asks stay visible outside the recent history window and do not revive answered questions',async t=>{
  const {store,add}=fixture(t),id='fixture_progress';
  const {formatGetSummary}=await import('./get-summary.mjs');
  add('BLOCKED: old fixture blocker');
  for(let i=0;i<41;i++)add('ordinary '+i);
  assert.equal(store.get(id).progress.some(p=>p.note.startsWith('BLOCKED:')),false);
  const resolve=store.currentOwnerAsks.bind(store);
  const ownerRow=()=>({...store.get(id),current_asks:resolve(id)});
  assert.match(formatGetSummary(ownerRow(),{id,cli:'dalan'}),/old fixture blocker/);
  for(let i=0;i<9;i++)add('BLOCKED: fixture '+i);
  assert.equal(resolve(id).length,3);
  assert.ok(resolve(id).every(row=>Buffer.byteLength(row.text)<=1024));
  store.db.prepare("INSERT INTO owner_notes(id,request_id,at,text) VALUES('fixture-owner-note',?,?,?)")
    .run(id,'2026-12-20T00:00:00.000Z','fixture reply');
  assert.deepEqual(resolve(id),[]);
});

test('ACP owner progress survives a sliding preview and restart without using an array index',async t=>{
  const helper=await import('./acp-progress-cursor.mjs');
  const {store,add}=fixture(t),id='fixture_progress',seen=[];
  let pending={rid:id,progress_count:99};
  for(let i=0;i<32;i++)add('note '+i);
  const consume=row=>{for(const item of helper.planAcpProgress(pending,row)) {
    seen.push(item.note);helper.acknowledgeAcpProgress(pending,item);
  }};
  const snapshot=()=>({request_id:id,...store.ownerProgressHistory(id,'owner')});
  consume(snapshot());
  pending=JSON.parse(JSON.stringify(pending));
  add('after restart');
  assert.equal(helper.mayOmitAcpProgress(pending,snapshot()),false);
  consume(snapshot());consume(snapshot());
  assert.equal(seen.length,33);
  assert.equal(seen.at(-1),'after restart');
  assert.equal(Object.hasOwn(pending,'progress_count'),false);
  assert.match(pending.progress_row_id,/^[0-9]+$/);
  const wrong={...snapshot(),request_id:'fixture_foreign'};
  consume(wrong);
  assert.equal(seen.length,33);
  const legacy={request_id:id,progress:[{note:'after restart',created_at:'2026-12-19T00:00:00.000Z'},{note:'legacy new'}]};
  const high=pending.progress_row_id;
  consume(legacy);consume(legacy);
  assert.equal(pending.progress_row_id,high,'compatibility reads cannot erase an exact high-water');
  assert.equal(seen.at(-1),'legacy new');
  assert.equal(seen.length,34);
  for(let i=0;i<40;i++)add('post-gap '+i);
  assert.equal(helper.mayOmitAcpProgress(pending,snapshot()),true);
  consume(snapshot());
  assert.equal(seen.length,66);
  assert.equal(seen.at(-1),'post-gap 39');
  assert.equal(helper.mayOmitAcpProgress(pending,snapshot()),false);
});

test('a live structured question outlasts the progress page but a resolved ask is not reintroduced as a legacy note',t=>{
  const {store,add}=fixture(t),id='fixture_progress',question='fixture-question';
  const grant=store.claim(id,'fixture','local-principal',8);
  const text='Fixture clarification';
  store.db.prepare(`INSERT INTO job_questions(request_id,question_id,claim_id,epoch,worker,subject,text,asked_at)
    VALUES(?,?,?,?,'dot','local-principal',?,'2026-12-18T01:00:00.000Z')`).run(id,question,grant.claim_id,grant.epoch,text);
  add('QUESTION: '+text);
  for(let i=0;i<40;i++)add('new note '+i);
  assert.deepEqual(store.currentOwnerAsks(id),[{kind:'question',question_id:question,text}]);
  store.db.prepare("UPDATE job_questions SET answered_at='2026-12-19T02:00:00.000Z' WHERE request_id=? AND question_id=?").run(id,question);
  assert.deepEqual(store.currentOwnerAsks(id),[]);
});

test('expired exact-owner history refuses without fencing; maintenance still writes the tombstone',async t=>{
  const {store,add}=fixture(t), id='fixture_native_history';
  const {expireDueProtocolRetention}=await import('./protocol-retention.mjs');
  let now=Date.parse('2026-12-19T00:00:00.000Z');
  store.nowMs=()=>now;
  const retain_until_ms=now+1000;
  store.submit({schema_version:1,request_id:id,brief:'Inert native progress.',inputs:[],
    expected_output:'Result',execution_scope:'read-only',
    protocol:{profile:'job-v0',source:'fixture',scope:'read-only',policy:'fixture',destination:'owner',retain_until_ms}},
  {mode:'none'},null,'native-owner');
  add('bounded fixture note',id);
  assert.equal(store.ownerProgressHistory(id,'native-owner').progress.length,1);
  now=retain_until_ms;
  const tombstones=()=>store.db.prepare('SELECT count(*) n FROM job_retention_tombstones WHERE job=?').get(id).n;
  assert.throws(()=>store.ownerProgressHistory(id,'wrong','bad'),e=>e.owner_access_unavailable===true);
  assert.equal(tombstones(),0);
  for(let i=0;i<2;i++)assert.throws(()=>store.ownerProgressHistory(id,'native-owner','bad'),{code:'TOMBSTONE'});
  assert.equal(tombstones(),0);
  assert.deepEqual(expireDueProtocolRetention(store).expired,[id]);
  assert.equal(tombstones(),1);
  assert.throws(()=>store.ownerProgressHistory(id,'native-owner'),{code:'TOMBSTONE'});
});

test('ACP marks legacy gaps and per-note clipping without absorbing exact progress identity',async ()=>{
  const {acknowledgeAcpProgress,formatAcpProgress,mayOmitAcpProgress,planAcpProgress}=await import('./acp-progress-cursor.mjs');
  const id='fixture_progress', pending={rid:id,progress_row_id:'10'};
  const note={note:'partial',note_truncated:true};
  const legacy={request_id:id,progress:[note],progress_history:{has_more:true}};
  assert.equal(mayOmitAcpProgress(pending,legacy),true);
  assert.equal(mayOmitAcpProgress(pending,{...legacy,request_id:'foreign'}),false);
  assert.equal(mayOmitAcpProgress(pending,{...legacy,progress_history:{has_more:false}}),false);
  assert.equal(mayOmitAcpProgress(pending,{...legacy,progress_history:{has_more:true,row_ids:['10']}}),false);
  const [item]=planAcpProgress(pending,legacy);
  assert.equal(formatAcpProgress(item),'partial\n[Progress note clipped.]\n\n');
  assert.equal(item.digest,planAcpProgress({rid:id},{...legacy,progress:[{note:'partial'}]})[0].digest);
  acknowledgeAcpProgress(pending,item);
  assert.equal(pending.progress_row_id,'10');
  assert.deepEqual(planAcpProgress(pending,legacy),[]);
  const exact={...legacy,progress:[{note:'identical'},{note:'identical'}],progress_history:{row_ids:['11','12'],has_more:false}};
  assert.deepEqual(planAcpProgress(pending,exact).map(x=>x.id),['11','12']);
  assert.match(formatAcpProgress(planAcpProgress({rid:id},{request_id:id,progress:[{note:'🙂'.repeat(20000)}]})[0]),/\[Progress note clipped\.\]/);
});
