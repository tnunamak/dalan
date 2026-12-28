import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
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

// Exercise the actual server waiter functions with fake responses and a deterministic
// clock, not a server import (which would start listeners) or an HTTP request.
function secondaryWaitFixture({ready=false,owner=true,ownerAtDeadline=owner,blocked=true,relationshipEnded=false}={}) {
  const server=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const start=server.indexOf('function waitDeadlineReply(');
  const text=server.slice(start>=0?start:server.indexOf('function attachTerminalWaiter('),server.indexOf('// A held follow-up'));
  const req=Object.assign(new EventEmitter(),{headers:{'x-owner-capability':token}});
  const res=new EventEmitter();
  const queue={code:'policy_routes_blocked',message:'No approved route is available.',causes:['repository_not_ready']};
  const calls=[], results=[], timers=[], terminalWaiters=new Map();
  let time=0;
  const row={request_id:id,status:'queued',work_order_id:'fixture-order',target_worker:null};
  const ownerPolicyQueueBlocker=(request,capability)=>{
    calls.push('blocker'); assert.equal(request,id); assert.equal(capability,token);
    return blocked?queue:null;
  };
  const attach=runInNewContext(text+'; attachTerminalWaiter', {
    terminalWaiters,waiters:new Map([[id,{}]]),performance:{now:()=>time},setTimeout(callback,delay){timers.push({callback,delay});return {};},clearTimeout(){},
    requesterReadyLook:()=>({}),store:{requesterRelationshipEnded:()=>relationshipEnded, get:()=>row, continuingAttribution:()=>({}), ownerQuestionFields:()=>({})},
    sealing:()=>false, publicOwnerDenial:()=>({status:'denied'}),
    ownerWaitResponses:{check(){calls.push('owner');return time===0?owner:ownerAtDeadline;}},
    resultReady:()=>ready, terminalWaitReply(){calls.push('terminal');results.push({status:'finished'});},
    ownerPolicyQueueBlocker, queuedRepositoryBlocker:(_,capability)=>ownerPolicyQueueBlocker(id,capability),
    activeBreakWait(){calls.push('break');return null;}, verificationFields:()=>({}),
    json:(_res,_status,body)=>results.push(body),
  });
  attach(req,res,id,100,false);
  return {calls,results,timers,terminalWaiters,finish(){time=100;timers.shift().callback();}};
}

test('secondary exact-owner wait projects the policy blocker at its existing deadline',()=>{
  const item=secondaryWaitFixture();
  assert.deepEqual(item.results,[]);
  assert.equal(item.timers[0].delay,100);
  item.finish();
  assert.equal(item.results[0].status,'blocker');
  assert.equal(item.results[0].queue_blocker.code,'policy_routes_blocked');
  assert.deepEqual(item.calls,['owner','owner','blocker']);
  assert.equal(item.terminalWaiters.size,0);
});

test('secondary wait does not diagnose after authorization fails or a terminal result wins',()=>{
  const terminal=secondaryWaitFixture({ready:true});
  assert.deepEqual(terminal.calls,['owner','terminal']);
  const withdrawn=secondaryWaitFixture({ownerAtDeadline:false});
  withdrawn.finish();
  assert.deepEqual(withdrawn.calls,['owner','owner']);
  assert.deepEqual(withdrawn.results,[]);
  assert.equal(withdrawn.terminalWaiters.size,0);
  const ended=secondaryWaitFixture({relationshipEnded:true});
  assert.deepEqual(ended.calls,[]);
  assert.equal(ended.results[0].status,'denied');
  const open=secondaryWaitFixture({blocked:false}); open.finish();
  assert.equal(open.results[0].status,'timeout');
  assert.equal(open.results[0].queue_blocker,undefined);
});
