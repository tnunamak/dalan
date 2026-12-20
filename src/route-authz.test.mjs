import test from 'node:test';
import assert from 'node:assert/strict';
import * as control from './t3-control.mjs';
import {Workspace} from './workspace.mjs';

const runT3ReadGranted=(...args)=>control.runT3ReadGranted(...args);
const grant=(env='env-a')=>new Map([[env,new Set(['thread-a'])]]);
test('worker T3 read denies before issuing the command outside the granted environment',async()=>{
  let invoked=0;
  await assert.rejects(()=>runT3ReadGranted('t3_thread_read',{threadId:'thread-a'},()=>grant(),{
    environment:async()=> 'env-b', callT3:async()=>{invoked++;},
  }),/tool unavailable/);
  assert.equal(invoked,0);
});
test('worker T3 list filters only a verified authorized projection',async()=>{
  const options={environment:async()=> 'env-a',callT3:async argv=>{
    assert.ok(argv.includes('--expected-environment'));
    assert.ok(!argv.includes('--project'));
    return {runtime:{environmentId:'env-a'},threads:[{id:'thread-a',projectId:'p1'},{id:'thread-b',projectId:'p2'}],projects:[{id:'p1',workspaceRoot:'/one'},{id:'p2',workspaceRoot:'/two'}]};
  }};
  const read=args=>runT3ReadGranted('t3_thread_list',args,()=>grant(),options);
  assert.deepEqual((await read({})).threads.map(t=>t.id),['thread-a']);
  assert.deepEqual(await read({projectId:'p2'}),await read({projectId:'missing'}));
  assert.deepEqual((await read({cwd:'/one'})).threads.map(t=>t.id),['thread-a']);
});
test('worker T3 wait does not start a partial read after its grant has gone',async()=>{
  let allowed=true, calls=0;
  await assert.rejects(()=>runT3ReadGranted('t3_thread_wait',{threadId:'thread-a',timeoutMs:3000},()=>allowed?grant():new Map(),{
    environment:async()=> 'env-a',
    callT3:async argv=>{calls++;assert.ok(argv.includes('--expected-environment'));allowed=false;throw Object.assign(new Error('wait expired'),{t3ErrorCode:'THREAD_WAIT_TIMEOUT'});},
  }),/tool unavailable/);
  assert.equal(calls,1);
});
test('workspace cleanup gates before and after awaiting disk pressure',async()=>{
  let live=true, cleanup=0, free=0, revokeDuringProbe=false;
  const fixture={store:{db:{prepare:()=>({get:()=>null})}},freeBytes:async()=>{free++;if(revokeDuringProbe)live=false;return 0;},cleanupExpired:async()=>{cleanup++;}};
  const fence=()=>{if(!live)throw new Error('claim unavailable');};
  const check=()=>Workspace.prototype.makeRoom.call(fixture,'job',fence);
  live=false; await assert.rejects(check(),/claim unavailable/);assert.equal(free,0);
  live=true; revokeDuringProbe=true; await assert.rejects(check(),/claim unavailable/);assert.equal(cleanup,0);
  live=true; revokeDuringProbe=false; await check();assert.equal(cleanup,1);
});

test('worker T3 read returns only matching runtime and thread and rechecks authority',async()=>{
  let suppliedEnv='env-a', active=true, revoke=false;
  const read=()=>runT3ReadGranted('t3_thread_read',{threadId:'thread-a'},()=>active?grant():new Map(),{
    environment:async()=> 'env-a',callT3:async argv=>{
      assert.deepEqual(argv.slice(-2),['--expected-environment','env-a']);
      if(revoke)active=false;
      return {runtime:{environmentId:suppliedEnv},thread:{id:'thread-a'}};
    },
  });
  assert.equal((await read()).thread.id,'thread-a');
  suppliedEnv='env-b'; await assert.rejects(read(),/tool unavailable/);
  suppliedEnv='env-a'; revoke=true; await assert.rejects(read(),/tool unavailable/);
});

test('workspace admission verifies exact grant, connection and operation before cleanup',()=>{
  let checked=[];
  const store={
    assertClaim:(...args)=>{checked.push(args);return 'exact-grant';},
    assertMutationConnection:(...args)=>checked.push(args),
    get:()=>({status:'claimed',assignment:{execution_scope:'read-only'}}),
  };
  const gate=operation=>Workspace.prototype.assertCleanupAuthority.call({store},'job','claim','subject','worker','connection',operation);
  gate('read_file');
  assert.deepEqual(checked,[['job','claim','subject','worker',{revive:false}],['job','exact-grant','connection']]);
  assert.throws(()=>gate('apply_patch'),/does not allow/);
  store.assertMutationConnection=()=>{throw new Error('connection unavailable');};
  assert.throws(()=>gate('list_files'),/connection unavailable/);
});
