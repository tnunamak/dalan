import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PullQueue } from '../src/pull-queue.mjs';

const id='request-fixture', token='fixture-capability', now=Date.parse('2026-12-19T12:00:00Z');
function fixture({state='queued', child=null, deadline=now+1000, relationships={alpha:null,beta:'fixture-relationship'}}={}) {
  const row={
    request_id:id, work_order_id:'fixture-order', state, child_request_id:child,
    routing:JSON.stringify({allowed_workers:['alpha','beta','excluded'],deadline_at:new Date(deadline).toISOString()}),
    options:JSON.stringify({execution:'worker', delivery:{mode:'none'}, ...(relationships===undefined?{}:{relationships})}),
    approvals:JSON.stringify({alpha:'fixture-approval-alpha',beta:'fixture-approval-beta'}),
    payload:JSON.stringify({request_id:id,brief:'fixture'}), owner_hash:createHash('sha256').update(token).digest('hex'),
  };
  const queue=Object.assign(Object.create(PullQueue.prototype),{
    row:request=>request===id?row:null,store:{nowMs:()=>now},
    db:{prepare(sql){
      assert.match(sql,/FROM relationships/);
      return {get:(bound,worker)=>worker==='beta'&&bound==='fixture-relationship'?undefined:{}};
    }},
  });
  return {queue,row};
}
const ownerReason=(queue,capability,admit)=>queue.ownerQueueBlocker?.(id,capability,admit);
const deny=(cause,message='fixture-private-config-text')=>(_worker,_payload,_execution,_approval,diagnose)=>{
  diagnose?.(cause);throw new Error(message);
};

test('only the verified owner observes aggregated blockers for originally admitted routes', ()=>{
  const {queue}=fixture(), consulted=[];
  const admit=(worker,_payload,execution,approval,diagnose)=>{
    consulted.push(worker);assert.equal(execution,'worker');assert.equal(approval,'fixture-approval-alpha');
    diagnose?.('repository_not_ready');throw new Error('fixture-private-config-text');
  };
  assert.equal(ownerReason(queue,'wrong-capability',admit),null);
  assert.deepEqual(consulted,[]);
  const reason=ownerReason(queue,token,admit);
  assert.equal(reason?.code,'policy_routes_blocked');
  assert.deepEqual(reason.causes,['relationship_unavailable','repository_not_ready']);
  assert.deepEqual(consulted,['alpha']);
  assert.doesNotMatch(JSON.stringify(reason),/alpha|beta|excluded|fixture|approval/);
  assert.throws(()=>queue.get(id,'alpha',admit),/^Error: assignment not found$/);
});

test('a surviving eligible route suppresses the blocker and a later read can recover', ()=>{
  const {queue}=fixture();
  assert.equal(ownerReason(queue,token,deny('destination_unavailable'))?.code,'policy_routes_blocked');
  const allow=()=>{};
  assert.equal(ownerReason(queue,token,allow),null);
  const offer=queue.get(id,'alpha',allow);
  assert.equal(offer.status,'queued');
  assert.equal(offer.queue_blocker,undefined);
});

test('duplicates collapse and arbitrary diagnostic values become unknown', ()=>{
  const {queue,row}=fixture({relationships:{alpha:null,beta:null}});
  let output=ownerReason(queue,token,deny('destination_unavailable'));
  assert.deepEqual(output?.causes,['destination_unavailable']);
  output=ownerReason(queue,token,deny('fixture-private-config-text'));
  assert.deepEqual(output?.causes,['unknown']);
  row.options='{malformed';
  assert.equal(ownerReason(queue,token,deny('destination_unavailable')),null);
});

test('expired, cancelled and acquired orders are not diagnosed as routing blockers', ()=>{
  for(const options of [{deadline:now}, {state:'cancelled'}, {state:'acquired',child:id}, {child:id}, {relationships:{}}]) {
    const {queue}=fixture(options);
    let called=false;
    assert.equal(ownerReason(queue,token,()=>{called=true;throw new Error('fixture');}),null);
    assert.equal(called,false);
  }
});
