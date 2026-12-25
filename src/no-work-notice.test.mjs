import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {NO_WORK_YET} from './worker-signs.mjs';
import {unseenCounts} from './owner-unseen.mjs';
import {recentOwnerRequestIds} from './w2-owner-inbox.mjs';

function setup(t) {
  let now=Date.parse('2030-01-01T00:00:00Z');
  const store=new Store(':memory:',{now:()=>now});
  t.after(()=>store.db.close());
  const id='fixture-notice';
  store.submit({schema_version:1,request_id:id,execution_scope:'read-only',brief:'Synthetic notice fixture',inputs:[],expected_output:'Synthetic answer'},{mode:'none'},null,'dot');
  const claim=store.claim(id,'fixture','local-principal','dot');
  const progress=note=>{now+=1000;store.progress(id,claim.claim_id,note);};
  const work=()=>{now+=1000;assert.equal(store.recordSuccessfulClaimWork(id,claim.claim_id,'local-principal','dot'),true);};
  const notices=()=>store.db.prepare('SELECT rowid,id,body,state FROM notifications WHERE request_id=? ORDER BY rowid').all(id);
  return {store,id,claim,progress,work,notices,clock:()=>now};
}

test('late reader skips an obsolete advisory and reaches a distinct later note without changing the old event',t=>{
  const {store,id,progress,work,notices}=setup(t);
  progress(NO_WORK_YET);
  const advisory=notices().find(n=>JSON.parse(n.body??'null')?.note===NO_WORK_YET);
  assert.ok(advisory);
  work();
  assert.equal(store.claimWaiterDelivery(id,0),null,'the old no-work notice is no longer true');
  assert.deepEqual(notices().find(n=>n.id===advisory.id),advisory);
  progress('QUESTION: Which synthetic label?');
  const next=store.claimWaiterDelivery(id,0);
  assert.equal(JSON.parse(next.body).note,'QUESTION: Which synthetic label?');
  store.settleWaiterDelivery(next.id,false);
  assert.equal(store.claimWaiterDelivery(id,0),null,'returning with an old position does not replay the obsolete notice');
  assert.deepEqual(notices().find(n=>n.id===advisory.id),advisory);
});

test('waiting throughout still sees a true advisory once; a heartbeat is not proof of later work',t=>{
  const {store,id,progress,notices}=setup(t);
  progress(NO_WORK_YET);
  progress('The command is running (90 s).');
  const first=store.claimWaiterDelivery(id,0);
  assert.equal(JSON.parse(first.body).note,NO_WORK_YET);
  store.settleWaiterDelivery(first.id,false);
  assert.equal(store.claimWaiterDelivery(id,0),null);
  assert.equal(notices().find(n=>n.id===first.id).state,'delivered');
});

test('terminal result is not hidden by an old advisory',t=>{
  const {store,id,claim,progress}=setup(t);
  progress(NO_WORK_YET);
  store.finish(id,claim.claim_id,'completed','Synthetic answer','Synthetic result');
  const next=store.claimWaiterDelivery(id,0);
  assert.ok(!next?.body || JSON.parse(next.body).note!==NO_WORK_YET);
  assert.equal(store.get(id).status,'finished');
});

test('advisory is neither an unseen blocker nor an open inbox question; real questions stay listed',t=>{
  const {store,id,progress,clock}=setup(t);
  progress(NO_WORK_YET);
  assert.equal(unseenCounts(store.db,clock(),['blocked_notes']).counts.blocked_notes,0);
  assert.equal(store.ownerInbox(id).unanswered_blocker,null,'the advisory asks no question');
  const sinceMs=clock()+1000;
  assert.ok(!recentOwnerRequestIds(store.db,{sinceMs}).ids.includes(id),'old advisory is not an evergreen question');
  progress('QUESTION: Which synthetic label?');
  assert.equal(store.ownerInbox(id).unanswered_blocker.text,'QUESTION: Which synthetic label?');
  assert.ok(recentOwnerRequestIds(store.db,{sinceMs:clock()+1000}).ids.includes(id));
});
