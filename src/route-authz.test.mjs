import test from 'node:test';
import assert from 'node:assert/strict';
import * as control from './t3-control.mjs';
import {Workspace} from './workspace.mjs';
import {projectT3ListRows,qualifiedT3Read} from './t3-cli.mjs';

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

test('finish-only custody does not admit shared cleanup even when the finish may return a receipt',async()=>{
  let reportOnly=true, becomeReportOnly=true, free=0, cleanups=0;
  const fixture={store:{db:{prepare:()=>({get:()=>null})}},freeBytes:async()=>{free++;reportOnly=becomeReportOnly;return 0;},cleanupExpired:async()=>{cleanups++;},makeRoom:Workspace.prototype.makeRoom};
  const admit=Workspace.prototype.makeRoomForFinish;
  await admit.call(fixture,'job',()=>!reportOnly);
  assert.equal(free,0);
  reportOnly=false;
  await admit.call(fixture,'job',()=>!reportOnly);
  assert.equal(free,1);
  assert.equal(cleanups,0);
  reportOnly=false; becomeReportOnly=false;
  await admit.call(fixture,'job',()=>!reportOnly);
  assert.equal(cleanups,1);
});

test('runtime discovery consumes the same wait budget as the following command',async()=>{
  let now=100,calls=0;
  await assert.rejects(runT3ReadGranted('t3_thread_wait',{threadId:'thread-a',timeoutMs:3000},()=>grant(),{
    monotonicMs:()=>now,environment:async()=>{now+=3000;return 'env-a';},
    callT3:async()=>{calls++;return {runtime:{environmentId:'env-a'},thread:{id:'thread-a'}};},
  }),/deadline/);
  assert.equal(calls,0);
});

test('authorized list passes its scope for pre-cap projection and reports incompleteness without global counts',async()=>{
  const out=await runT3ReadGranted('t3_thread_list',{projectId:'p1'},()=>grant(),{
    environment:async()=> 'env-a',
    callT3:async(argv,input)=>{
      assert.ok(argv.includes('--scoped-list'));
      assert.deepEqual(JSON.parse(input),{threads:['thread-a'],projectId:'p1'});
      return {runtime:{environmentId:'env-a'},truncated:true,total:900,
        threads:[{id:'thread-a',projectId:'p1'}],projects:[{id:'p1'},{id:'p2'}]};
    },
  });
  assert.equal(out.total,1);
  assert.equal(out.truncated,true);
  assert.deepEqual(out.projects.map(p=>p.id),['p1']);
});

test('trusted read checks the locally pinned service before calling the request seam',async()=>{
  const read=qualifiedT3Read;
  const target={environmentId:'env-a', origin:'http://fixture.example',baseDir:'/fixture',serverVersion:'v1'};
  let observed=0,requested=0;
  await assert.rejects(read(target,'env-a','/fixture',{
    readRuntime:async()=>{observed++;return {...target,origin:'http://replacement.example'};},
    request:async()=>{requested++;return null;},
  }),{code:'T3_AUDIENCE_CHANGED'});
  assert.equal(observed,1);
  assert.equal(requested,0);
});


test('CLI list projects older visible rows before bounded output, without duplicate identity counts',()=>{
  const old={id:'visible',projectId:'p1',updatedAt:'2000'};
  const other=Array.from({length:2001},(_,i)=>({id:'synthetic-'+i,projectId:'p2',updatedAt:'2001'}));
  const shell={threads:[...other,old],archivedThreads:[{...old,archivedAt:'2000'}]};
  assert.deepEqual(projectT3ListRows(shell,{status:'all',projectIds:new Set(['p1']),allowedThreads:new Set(['visible'])}),[old]);
});

test('a qualified request uses one pinned origin and verifies its descriptor after read',async()=>{
  const target={environmentId:'env-a',origin:'http://fixture.example',baseDir:'/fixture',serverVersion:'v1'};
  const observed=[];
  const receipt=await qualifiedT3Read(target,'env-a','/fixture',{
    readRuntime:async()=>{observed.push('descriptor');return target;},
    request:async origin=>{observed.push(origin);return {inert:true};},
  });
  assert.deepEqual(receipt,{inert:true});
  assert.deepEqual(observed,['descriptor',target.origin,'descriptor']);
});
