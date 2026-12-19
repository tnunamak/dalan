import assert from 'node:assert/strict';
import { test } from 'node:test';

const scheduler = async options => {
  const { CheckerLane } = await import('../src/checker-lane.mjs');
  return new CheckerLane(options);
};
const stop={verified:true,remaining_pids:[]};

test('the last served requester goes behind waiting peers while each requester keeps FIFO',async()=>{
  const lane=await scheduler(), starts=[];
  const add=(id,owner)=>lane.offer({owner,now:0,start:()=>starts.push(id),reject:err=>assert.fail(err)});
  add('a1','a');add('a2','a');add('a3','a');add('b1','b');add('c1','c');add('b2','b');
  for(let i=0;i<6;i++) {
    assert.equal(starts.length,i+1);
    lane.settle(lane.active,{stop},i+1);
  }
  assert.deepEqual(starts,['a1','b1','c1','a2','b2','a3']);
});

test('per-requester and global cap, queue cancellation and expiry never launch',async()=>{
  const lane=await scheduler({maxWaiting:3,perOwner:2,waitMs:10}), starts=[], denied=[];
  let canceled=false;
  const add=(id,owner,cancelled)=>lane.offer({owner,now:0,cancelled,start:()=>starts.push(id),reject:err=>denied.push([id,err.code])});
  add('active','a');add('a1','a',()=>canceled);add('a2','a');add('a3','a');add('b1','b');add('c1','c');
  assert.equal(lane.waiting,3);
  canceled=true;lane.advance(3);
  assert.equal(lane.waiting,2);
  add('c2','c');
  lane.advance(10);
  assert.equal(lane.waiting,0);
  lane.settle(lane.active,{stop},11);
  assert.deepEqual(starts,['active']);
  assert.deepEqual(denied,[['a3','checker_requester_limit'],['c1','checker_queue_full'],['a1','checker_queued_cancelled'],
    ['a2','checker_wait_expired'],['b1','checker_wait_expired'],['c2','checker_wait_expired']]);
});

test('stop uncertainty holds the exact seat; no cancellation, stale ticket, or missing proof can release it',async()=>{
  const lane=await scheduler(), starts=[];
  let proof=null, cancelled=false;
  lane.offer({owner:'a',now:0,start:()=>starts.push('a'),cancelled:()=>cancelled,verifyStop:()=>proof,reject:assert.fail});
  const active=lane.active;
  lane.offer({owner:'b',now:0,start:()=>starts.push('b'),reject:assert.fail});
  cancelled=true;
  assert.equal(lane.settle(active,{stop:{verified:true,remaining_pids:[42]}},1),true);
  lane.advance(2);
  proof={verified:true};
  lane.advance(3);
  assert.deepEqual(starts,['a']);
  proof=stop;
  lane.advance(4);
  assert.deepEqual(starts,['a','b']);
  assert.equal(lane.settle(active,{notStarted:true},5),false);
  assert(lane.active);
});

test('production Workspace wrapper coalesces across jobs before the native launch boundary',async()=>{
  const { Workspace }=await import('../src/workspace.mjs');
  let finishA,cancelB=false;
  const started=[];
  const owner=new Map([['id-a','same-requester'],['id-b','same-requester'],['id-c','other-requester']]);
  const ws={
    store:{db:{prepare(sql){
      assert.match(sql,/SELECT owner_hash FROM assignments WHERE request_id=\?/);
      return {get:id=>({owner_hash:owner.get(id)})};
    }}},
    async runAdmittedCheck(id,dir,command,spec,options) {
      assert.equal(options.singleAttempt,true);
      assert.equal(options.cancelled(),false);
      started.push(id);
      if(id==='id-a') return new Promise(resolve=>{finishA=resolve;});
      return {stop};
    },
  };
  const start=(id,cancelled=()=>false)=>Workspace.prototype.runConfined.call(ws,id,'/unused',['unused'],{},
    {checkRunId:'check_'+id,cancelled});
  const a=start('id-a'),b=start('id-b',()=>cancelB),c=start('id-c');
  const bCancelled=assert.rejects(b,{code:'checker_queued_cancelled'});
  await Promise.resolve();
  assert.deepEqual(started,['id-a']);
  cancelB=true;
  finishA({stop});
  await Promise.all([a,bCancelled,c]);
  assert.deepEqual(started,['id-a','id-c']);
});
