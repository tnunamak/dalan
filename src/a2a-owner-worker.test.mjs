import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store.mjs';
import {parseWorkers,destinationDisclosure} from './workers.mjs';
import {createA2aOwnerWorker} from './a2a-owner-worker.mjs';
import {workerAdapterDispatcher} from './worker-adapter-registry.mjs';

test('production owner worker seam uses an ordinary approved Store claim, fake SDK endpoint, and authoritative receipt',async()=>{
  const root=mkdtempSync(join(tmpdir(),'a2a-route-'));
  const url='https://no-network-fixture.invalid/a2a', connection='fixture-connection', worker='approved-a2a', subject='owner';
  const config={endpoint:url,worker,subject,connection_id:connection,card:{name:'fixture',description:'inert transport',version:'1',capabilities:{},skills:[],
    supportedInterfaces:[{url,protocolBinding:'JSONRPC',protocolVersion:'1.0'}]}};
  let now=Date.now(), allowed=true, changed=false, declared='a2a-owner-step-v1', state='TASK_STATE_SUBMITTED', sends=0, lost=false, cancels=0, calls=[];
  const workers=()=>parseWorkers({default_execution:'worker',workers:{[worker]:{adapter:'a2a-owner-step-v1',destination:{operator:'fixture',provider:changed?'https://different.invalid/a2a':url},repos:[]}}},{builtin:true,builtinConnectionIds:()=>[connection]});
  const store=new Store(join(root,'state.db'),{workers:workers(),destinationProfile:workers,now:()=>now,connectionIsLive:id=>id===connection&&allowed});
  const job=(id,lease=60000)=>{
    const a={schema_version:1,request_id:id,title:'Inert',brief:'One scoped fixture',inputs:[],execution_scope:'read-only',expected_output:'text'};
    const revision=destinationDisclosure(workers(),worker,'worker',a).revision;
    store.submit(a,{mode:'none'},'','fixture-owner-token',false,null,'normal',{},a,null,worker,'worker','worker',null,null,null,null,revision);
    return store.claim(a.request_id,'fixture-run',subject,4,null,worker,'fixture-acq',lease,null,connection);
  };
  const fake=async (dest,init)=>{
    const body=JSON.parse(init.body);
    calls.push(body.method);
    assert.equal(String(dest),url);assert.equal(init.redirect,'error');
    const remote={id:'remote-task',contextId:'remote-context',status:{state}};
    if(body.method==='SendMessage'){
      sends++;
      if(lost)throw Error('synthetic lost reply');
      return new Response(JSON.stringify({jsonrpc:'2.0',id:body.id,result:{task:remote}}),{headers:{'content-type':'application/json'}});
    }
    if(body.method==='CancelTask'){cancels++;remote.status.state='TASK_STATE_CANCELED';}
    if(state==='TASK_STATE_INPUT_REQUIRED')remote.status.message={messageId:'remote-question',role:'ROLE_AGENT',parts:[{text:'Inert clarification'}]};
    if(state==='TASK_STATE_COMPLETED')remote.artifacts=[{artifactId:'inert',parts:[{text:'Exact returned text\r\n'}]}];
    return new Response(JSON.stringify({jsonrpc:'2.0',id:body.id,result:remote}),{headers:{'content-type':'application/json'}});
  };
  const make=()=>{
    const step=createA2aOwnerWorker({store,config,authenticatedFetch:fake,now:()=>now,connectionLive:(id,w)=>allowed&&id===connection&&w===worker});
    return workerAdapterDispatcher({store,configuredAdapter:()=>declared,
      entries:[{worker,adapter:'a2a-owner-step-v1',step}]}).step;
  };
  try{
    assert.equal(createA2aOwnerWorker({store}),null);
    assert.throws(()=>createA2aOwnerWorker({store,config:{...config,endpoint:'http://invalid/no'},authenticatedFetch:fake,connectionLive:()=>true}),/unqualified/);
    const run=make(), id='fixture_worker_001';
    job(id);
    const step=(action,extra={})=>run({requestId:id,ownerCapability:'fixture-owner-token',action,...extra});
    await assert.rejects(run({requestId:id,ownerCapability:'foreign',action:'offer'}),/invalid owner capability/);
    declared=undefined;
    await assert.rejects(step('offer'),error=>error.code==='worker_adapter_unavailable');
    assert.equal(calls.length,0);
    declared='a2a-owner-step-v1';
    changed=true;await assert.rejects(step('offer'),/destination/);changed=false;
    allowed=false;await assert.rejects(step('offer'),/destination/);allowed=true;
    assert.equal(calls.length,0);
    assert.equal((await step('offer')).task_id,'remote-task');
    assert.equal((await step('offer')).replayed,true);
    state='TASK_STATE_INPUT_REQUIRED';
    const ask=await step('inspect');
    await assert.rejects(step('answer',{questionId:ask.question_id}),/mismatch/);
    store.answerQuestion(id,ask.question_id,'Fixture choice');
    assert.equal((await step('answer',{questionId:ask.question_id})).context_id,'remote-context');
    assert.equal((await step('cancel')).compute_stopped,null);
    await step('cancel'); assert.equal(cancels,1);
    state='TASK_STATE_COMPLETED';
    const done=await step('inspect');
    assert.equal(done.receipt_id,store.get(id).report.receipt_id);
    assert.equal(store.get(id).report.result,'Exact returned text\r\n');

    const second='fixture_worker_002';job(second);lost=true;
    const next=(run,action,extra={})=>run({requestId:second,ownerCapability:'fixture-owner-token',action,...extra});
    const uncertain=await next(run,'offer');assert.equal(uncertain.state,'acceptance_unresolved');
    assert.equal((await next(make(),'recover',{operationId:uncertain.operation_id})).state,'acceptance_unresolved');
    assert.equal((await next(make(),'offer')).state,'acceptance_unresolved');
    assert.equal(sends,3);
    now+=100000;
    await assert.rejects(next(make(),'offer'),/destination/);
    assert.equal(sends,3);
  }finally{store.db.close();rmSync(root,{recursive:true,force:true});}
});
