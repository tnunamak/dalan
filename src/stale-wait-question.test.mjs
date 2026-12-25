import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';

function setup(t) {
  const now=Date.parse('2030-01-01T00:00:00Z');
  const store=new Store(':memory:',{now:()=>now});
  t.after(()=>store.db.close());
  const id='fixture-wait-notices';
  store.submit({schema_version:1,request_id:id,execution_scope:'read-only',brief:'Synthetic notices',inputs:[],expected_output:'Synthetic answer'},{mode:'none'},null,'dot');
  store.claim(id,'fixture','local-principal','dot');
  const epoch=store.db.prepare('SELECT epoch FROM claims WHERE request_id=?').get(id).epoch;
  const add=(label,atEpoch=epoch)=>store.db.prepare("INSERT INTO notifications(id,kind,request_id,body,created_at) VALUES(?,'wait',?,?,?)")
    .run(label,id,JSON.stringify({note:'QUESTION: '+label,epoch:atEpoch,owner_note_seq:0}),new Date(now).toISOString());
  const state=label=>store.db.prepare('SELECT state FROM notifications WHERE id=?').get(label).state;
  return {store,id,epoch,add,state};
}

for(const count of [1,2,65]) test(`a waiter reaches a fresh question behind ${count} stale notification(s) in the same call`,t=>{
  const {store,id,epoch,add,state}=setup(t);
  for(let i=0;i<count;i++)add('old-'+i,epoch-1);
  add('fresh');
  const next=store.claimWaiterDelivery(id,0);
  assert.equal(next?.id,'fresh','fresh question is returned in the same wait read');
  for(let i=0;i<count;i++)assert.equal(state('old-'+i),'suppressed');
  store.settleWaiterDelivery(next.id,false);
  assert.equal(store.claimWaiterDelivery(id,0),null);
});

test('a waiter with only a stale notification returns null and preserves its normal suppression',t=>{
  const {store,id,epoch,add,state}=setup(t);
  add('old-only',epoch-1);
  assert.equal(store.claimWaiterDelivery(id,0),null);
  assert.equal(state('old-only'),'suppressed');
});
