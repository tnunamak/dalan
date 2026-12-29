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

test('checks run side by side while the computer has room; the next one in turn is not passed by a smaller one',async()=>{
  const { hasRoom }=await import('../src/checker-lane.mjs'), GB=2**30;
  let free=40*GB; const starts=[], lane=await scheduler({room:(job,active)=>hasRoom(job,active,{free,cores:32})});
  const add=(id,owner,memory,start=(ticket,seat)=>starts.push([id,seat,ticket]))=>lane.offer({owner,memory,now:0,start,reject:assert.fail});
  const names=()=>starts.map(([id,seat])=>`${id}@${seat}`);
  add('a','x',6*GB);add('b','x',6*GB);add('big','y',24*GB);add('c','z',2*GB);
  assert.deepEqual(names(),['a@0','b@1'],'24 GB do not fit beside them, and c waits behind it');
  lane.settle(starts[0][2],{stop},1);assert.deepEqual(names().slice(2),['big@0','c@2']);
  lane.settle(starts[1][2],{stop},2);
  lane.settle(starts[2][2],{stop},3);lane.settle(starts[3][2],{stop},4);assert.equal(lane.running,0);
  free=GB;add('alone','x',16*GB);add('next','x',GB);assert.deepEqual(names().slice(4),['alone@0'],'the first one always starts, as before');
  assert.equal(lane.settle(starts[4][2],{stop:{verified:false}},5),true);free=40*GB;lane.advance(6);
  assert.deepEqual(names().slice(5),['next@1'],'a seat whose stop is not proved stays taken, with its whole memory');
  assert.equal(hasRoom({memory:GB},[{memory:GB}],{free,cores:4}),false);assert.equal(hasRoom({},[{memory:GB}],{free,cores:32}),false);
});

test('a check that got no seat is busy, not failed, and it waits longer than the longest check may run',async()=>{
  const { CHECKER_QUEUE_LIMITS, NO_SEAT }=await import('../src/checker-lane.mjs'), { HOST_BUDGET_CEILINGS }=await import('../src/host-budget.mjs');
  assert.ok(CHECKER_QUEUE_LIMITS.waitMs>HOST_BUDGET_CEILINGS.wall_ms);
  const { Workspace }=await import('../src/workspace.mjs');
  const run=code=>Workspace.prototype.runConfined.call({store:{db:{prepare:()=>({get:()=>({owner_hash:`o-${code}`})})}},runAdmittedCheck:async()=>{ throw Object.assign(new Error(code),{code}); }},
    'id','/unused',['unused'],{},{checkRunId:`check_${code}`,cancelled:()=>false});
  for(const code of NO_SEAT) { const busy=await run(code); assert.deepEqual([busy.check_busy,busy.notStarted,busy.stop.verified,busy.error],[true,true,true,code]); }
  await assert.rejects(run('something_else'),{code:'something_else'});
});

test('the setup of an environment waits in the same queue, and its place is free after a proved stop',async()=>{
  const { Workspace }=await import('../src/workspace.mjs'), order=[];
  let endSetup, begun; const started=new Promise(resolve=>{ begun=resolve; });
  const ws={
    store:{db:{prepare:()=>({get:()=>({owner_hash:'setup-owner'})})}},
    runAdmittedCheck:async()=>{ order.push('check'); return {stop}; },
    runSetupBudget:options=>{ order.push('setup'); assert.equal(options.singleAttempt,true); assert.equal(options.seat,0); assert.match(options.checkRunId,/^setup_/); assert.ok(options.receiptDir); begun();
      return new Promise(resolve=>{ endSetup=()=>resolve({stop,phases:[{name:'setup',exit:{code:0}}]}); }); },
    prepareOwnerSetup:async({run})=>{ await run({budgets:{memory_bytes:2**40}}); return {state:'prepared',treePath:'/unused'}; },
  };
  const { execFileSync }=await import('node:child_process'), fs=await import('node:fs'), os=await import('node:os'), path=await import('node:path');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-setup-lane-')), git=(...args)=>execFileSync('git',['-C',dir,...args],{encoding:'utf8'}).trim();
  try {
    git('init','-q');git('config','user.email','t@example.invalid');git('config','user.name','t');fs.writeFileSync(path.join(dir,'lock'),'1');git('add','.');git('commit','-qm','base');
    const spec={argv:['/bin/true'],setup:{argv:['/bin/true'],inputs:['lock']}};
    const setup=Workspace.prototype.prepareEnvironment.call(ws,dir,git('rev-parse','HEAD'),spec,spec,{owner:'setup-owner'});
    const check=Workspace.prototype.runConfined.call(ws,'id','/unused',['unused'],{host_budget:{memory_bytes:2**40}},{checkRunId:'check_after_setup',cancelled:()=>false});
    await started;
    assert.deepEqual(order,['setup'],'the check waits: both together need more memory than there is');
    endSetup();await setup;await check;
    assert.deepEqual(order,['setup','check']);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
