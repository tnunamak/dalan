import assert from 'node:assert/strict';
import test from 'node:test';
import {createT3Destination} from '../src/destinations/t3.mjs';
import {classifyThread,threadGeneration} from '../src/t3.mjs';

const item={id:'evt_fixture_result',request_id:'req_parent_fixture',kind:'t3'};
const thread={id:'thread_fixture',status:'active',latestRun:{runId:'run-fixture',ordinal:1,status:'completed'}};
const generation=threadGeneration(thread,'env_fixture');
const row=()=>({request_id:item.request_id,status:'finished',thread_id:thread.id,environment_id:'env_fixture',
  target_worker:'dot',delivery_mode:`t3:${thread.id}`,parent_generation:JSON.stringify(generation),revision:0,
  report:{summary:'Original private inbox summary',result:'Original retained bytes',outcome:'completed'}});

function fixture(inspectThread) {
  const current=row(), sent=[], retired=[], held=[], passes=[];
  const store={get:()=>current,paused:()=>false,deliveryAttemptIsCurrent:()=>true,holdDelivery:(id,reason)=>held.push([id,reason]),
    heldDeliveries:()=>[{...item,kind:'wait',held_kind:'t3'}],retireHeld:(...args)=>retired.push(args),releaseHeld:id=>{passes.push(id);return true;}};
  const dest=createT3Destination({store,quiet:()=>null,env:{},inspectThread:()=>inspectThread(current),
    callT3:async()=>{sent.push(item.id);},w2Wake:{claimThread:()=>({state:'sending',effectKey:'fixture-effect'}),settleThread:()=>({ok:true})}});
  return {current,sent,retired,held,passes,dest};
}

test('an explicit stopped parent during final inspection transitions to inbox-only rather than a releasable hold',async()=>{
  let reads=0;
  const f=fixture(async()=>{
    await Promise.resolve();
    const observed=++reads===1?thread:{...thread,status:'stopped',latestRun:{...thread.latestRun,status:'interrupted'}};
    return {...classifyThread(observed),generation:threadGeneration(observed,'env_fixture')};
  });
  const result=await f.dest.send(item,{started:{attempt_id:'fixture-attempt',attempts:0}});
  assert.equal(result.state,'suppressed');
  assert.equal(result.reason,'inbox_only:parent_stopped');
  assert.deepEqual(f.sent,[]);
  assert.deepEqual(f.held,[]);
  assert.equal(f.current.report.result,'Original retained bytes');
});

test('a late parent rebind never sends the original result to the replacement generation',async()=>{
  let reads=0;
  const f=fixture(async current=>{
    await Promise.resolve();
    if(++reads===2) current.parent_generation=JSON.stringify({...generation,ordinal:2,runId:'replacement-run'});
    return {state:'active',generation:JSON.parse(current.parent_generation)};
  });
  const result=await f.dest.send(item,{started:{attempt_id:'fixture-attempt',attempts:0}});
  assert.equal(result.state,'suppressed');
  assert.equal(result.reason,'inbox_only:parent_binding_changed');
  assert.deepEqual(f.sent,[]);
  assert.equal(f.current.report.result,'Original retained bytes');
});

test('the held-return scan retires an explicitly stopped binding and never releases the old wake',async()=>{
  const f=fixture(async()=>({state:'stopped',generation}));
  assert.deepEqual(await f.dest.releaseHeld(),[]);
  assert.deepEqual(f.retired,[[item.id,'inbox_only:parent_stopped',{keepWait:true}]]);
  assert.deepEqual(f.passes,[]);
  assert.equal(f.current.report.result,'Original retained bytes');
});

test('a disconnected or revoked foreground observer cannot publish or settle its cached response',async()=>{
  const {createOwnerWaitResponses}=await import('../src/owner-wait-response.mjs');
  const denied=[];
  let generation='old';
  const waits=createOwnerWaitResponses({authorize:(id,credential)=>id===item.request_id&&credential===generation,
    denied:res=>denied.push(res)});
  const old={destroyed:false,writableEnded:false}, disconnected={destroyed:false,writableEnded:false};
  waits.bind(old,item.request_id,'old');
  waits.bind(disconnected,item.request_id,'old');
  assert.ok(waits.check(old,item.request_id));
  await Promise.resolve();
  disconnected.destroyed=true;
  generation='new';
  assert.equal(waits.check(disconnected,item.request_id),false);
  assert.equal(waits.check(old,item.request_id),false);
  assert.equal(waits.current(old,item.request_id),false,'a stale finish cannot consume the delivery');
  assert.deepEqual(denied,[old],'no response to a dead connection');
  const later={destroyed:false,writableEnded:false};
  waits.bind(later,item.request_id,'new');
  assert.ok(waits.check(later,item.request_id));
});
