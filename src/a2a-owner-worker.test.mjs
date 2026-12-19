import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store.mjs';
import {parseWorkers,destinationDisclosure} from './workers.mjs';
import {createOwnerWithdrawal,ownerA2aCancellationView} from './a2a-owner-withdrawal.mjs';
import {createA2aOwnerWorker,loadA2aOwnerConfig} from './a2a-owner-worker.mjs';

test('production owner worker seam uses an ordinary approved Store claim, fake SDK endpoint, and authoritative receipt',async()=>{
  const root=mkdtempSync(join(tmpdir(),'a2a-route-'));
  const url='https://no-network-fixture.invalid/a2a', connection='fixture-connection', worker='approved-a2a', subject='owner';
  const config={endpoint:url,worker,subject,connection_id:connection,card:{name:'fixture',description:'inert transport',version:'1',capabilities:{},skills:[],
    supportedInterfaces:[{url,protocolBinding:'JSONRPC',protocolVersion:'1.0'}]}};
  let now=Date.now(), allowed=true, changed=false, state='TASK_STATE_SUBMITTED', sends=0, lost=false, lostAccepted=false, cancels=0, calls=[];
  const accepted=new Map();
  const workers=()=>parseWorkers({default_execution:'worker',workers:{[worker]:{destination:{operator:'fixture',provider:changed?'https://different.invalid/a2a':url},repos:[]}}},{builtin:true,builtinConnectionIds:()=>[connection]});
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
      if(lostAccepted){
        const message=body.params.message;
        accepted.set(message.messageId,{id:'remote-task-3',contextId:'remote-context-3',status:{state},history:[message]});
        throw Error('synthetic lost reply after peer acceptance');
      }
      if(lost)throw Error('synthetic lost reply');
      return new Response(JSON.stringify({jsonrpc:'2.0',id:body.id,result:{task:remote}}),{headers:{'content-type':'application/json'}});
    }
    if(body.method==='ListTasks'){
      const tasks=[...accepted.values()].map(t=>({...t,status:{state}}));
      return new Response(JSON.stringify({jsonrpc:'2.0',id:body.id,result:{tasks,nextPageToken:'',pageSize:tasks.length,totalSize:tasks.length}}),{headers:{'content-type':'application/json'}});
    }
    const recorded=[...accepted.values()].find(t=>t.id===body.params?.id);
    if(recorded){remote.id=recorded.id;remote.contextId=recorded.contextId;}
    if(body.method==='CancelTask'){
      assert.equal(store.get('fixture_worker_004').status,'claimed','bound request leaves before local withdrawal');
      cancels++;remote.status.state='TASK_STATE_CANCELED';
    }
    if(state==='TASK_STATE_INPUT_REQUIRED')remote.status.message={messageId:'remote-question',role:'ROLE_AGENT',parts:[{text:'Inert clarification'}]};
    if(state==='TASK_STATE_COMPLETED')remote.artifacts=[{artifactId:'inert',parts:[{text:'Exact returned text\r\n'}]}];
    return new Response(JSON.stringify({jsonrpc:'2.0',id:body.id,result:remote}),{headers:{'content-type':'application/json'}});
  };
  const make=()=>createA2aOwnerWorker({store,config,authenticatedFetch:fake,now:()=>now,connectionLive:(id,w)=>allowed&&id===connection&&w===worker});
  try{
    assert.equal(createA2aOwnerWorker({store}),null);
    assert.throws(()=>createA2aOwnerWorker({store,config:{...config,endpoint:'http://invalid/no'},authenticatedFetch:fake,connectionLive:()=>true}),/unqualified/);
    const run=make(), id='fixture_worker_001';
    job(id);
    const step=(action,extra={})=>run({requestId:id,ownerCapability:'fixture-owner-token',action,...extra});
    await assert.rejects(run({requestId:id,ownerCapability:'foreign',action:'offer'}),/invalid owner capability/);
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

    // Peer accepted the task but the reply was lost: a fresh seam (as after a
    // restart) recovers the original remote task without a second SendMessage,
    // and its final result lands on the original job with a report receipt.
    const third='fixture_worker_003';job(third);lost=false;lostAccepted=true;state='TASK_STATE_SUBMITTED';
    const step3=(run,action,extra={})=>run({requestId:third,ownerCapability:'fixture-owner-token',action,...extra});
    const uncertain3=await step3(run,'offer');
    assert.equal(uncertain3.state,'acceptance_unresolved');assert.equal(sends,4);assert.equal(accepted.size,1);
    lostAccepted=false;
    const recovered=await step3(make(),'recover',{operationId:uncertain3.operation_id});
    assert.deepEqual([recovered.state,recovered.task_id,recovered.context_id],['accepted','remote-task-3','remote-context-3']);
    assert.equal(sends,4);
    state='TASK_STATE_COMPLETED';
    const done3=await step3(make(),'inspect');
    assert.equal(done3.receipt_id,store.get(third).report.receipt_id);
    assert.equal(store.get(third).report.result,'Exact returned text\r\n');
    assert.equal(sends,4);

    const fourth='fixture_worker_004';job(fourth);state='TASK_STATE_SUBMITTED';
    await run({requestId:fourth,ownerCapability:'fixture-owner-token',action:'offer'});
    const withdraw=createOwnerWithdrawal({store,getWorker:()=>run});
    const before=calls.length;
    const results=await Promise.all([withdraw(fourth,'owner_cancelled',null,'fixture-owner-token'),withdraw(fourth,'owner_cancelled',null,'fixture-owner-token')]);
    assert.deepEqual(calls.slice(before),['CancelTask']);
    assert.equal(cancels,1);
    for(const result of results){
      assert.equal(result.status,'cancelled');
      assert.equal(result.cancel_request_acknowledged,true);
      assert.equal(result.a2a_cancel_state,'canceled');
      assert.equal(result.compute_stop.state,'not_stoppable');
      assert.equal(result.a2a_compute_stop.state,'already_terminal');
      assert.equal(result.a2a_compute_stopped,null);
      assert.equal(result.compute_stopped,false);
    }
    assert.equal(ownerA2aCancellationView(store.get(fourth),run,fourth).a2a_compute_stop.state,'already_terminal');
    assert.equal(ownerA2aCancellationView(store.get(third),run,third).a2a_cancel_state,undefined);
  }finally{store.db.close();rmSync(root,{recursive:true,force:true});}
});

test('lost reply after peer acceptance recovers the same outbound job with independent evidence',async()=>{
  const {bindStoreA2aWorker,createApprovedA2aClient}=await import('./a2a-worker-adapter.mjs');
  const {TaskState}=await import('@a2a-js/sdk');
  const root=mkdtempSync(join(tmpdir(),'a2a-accepted-reply-'));
  const filename=join(root,'store.db'),worker='fixture-a2a',subject='fixture-holder',owner='fixture-owner';
  const workers=parseWorkers({workers:{[worker]:{}},default_execution:'worker'},{builtin:true});
  const open=()=>new Store(filename,{workers,now:()=>1000});
  let store=open(),offerCount=0,answerCount=0,cancelCount=0;
  const accepted=new Map();
  const endpoint='https://peer.invalid/a2a';
  const card={name:'fixture',description:'inert',version:'1',skills:[],capabilities:{},
    supportedInterfaces:[{url:endpoint,protocolBinding:'JSONRPC',protocolVersion:'1.0'}]};
  const taskId='remote-original',contextId='context-original';
  let remote={id:taskId,contextId,status:{state:'TASK_STATE_SUBMITTED'}};
  try{
    const payload={schema_version:1,request_id:'request-a2a-journey',brief:'one inert observation',
      inputs:[],expected_output:'text',execution_scope:'read-only'};
    store.submit(payload,{mode:'none'},null,owner,false,null,'normal',null,payload,null,worker,'worker');
    const claim=store.claim(payload.request_id,'synthetic-holder',subject,4,null,worker);
    const ctx={worker,subject,request_id:payload.request_id,claim_id:claim.claim_id,epoch:claim.epoch,
      deadline_ms:50000,destination_id:'inert-pinned-route'};
    const client=await createApprovedA2aClient(card,{endpoint,authenticatedFetch:async (url,init)=>{
      assert.equal(String(url),endpoint);
      const rpc=JSON.parse(init.body);
      let reply=remote;
      if(rpc.method==='SendMessage'){
        const message=rpc.params.message;
        if(!message.taskId){
          offerCount++;
          accepted.set(message.messageId,structuredClone(remote));
          throw Error('fixture lost reply after peer acceptance');
        }
        answerCount++;
        assert.equal(message.taskId,taskId);assert.equal(message.contextId,contextId);
        reply={task:remote};
      }else if(rpc.method==='CancelTask'){
        cancelCount++;
        assert.equal(rpc.params.id,taskId);
        reply={...remote,status:{state:'TASK_STATE_CANCELED'}};
      }else assert.equal(rpc.method,'GetTask');
      return Response.json({jsonrpc:'2.0',id:rpc.id,result:reply});
    }});
    const adapter=reconcileQualified=>bindStoreA2aWorker({store,client,now:()=>1000,
      route:{worker,id:ctx.destination_id,qualified:true,reconcileQualified},authorizeDestination:x=>x.destination_id===ctx.destination_id,
      reconcileOperation:async ({operation_id})=>{
        const task=accepted.get(operation_id);
        return task?{operation_id,task:{...task,status:{state:TaskState.TASK_STATE_SUBMITTED}}}:null;
      }});
    const original=await adapter(false).offer(ctx,'original-offer',payload.brief);
    assert.equal(original.state,'acceptance_unresolved');assert.equal(accepted.size,1);
    store.db.close();store=open();
    assert.equal((await adapter(false).recover(ctx,original.operation_id)).state,'acceptance_unresolved');
    const mounted=adapter(true);
    const stable=await mounted.recover(ctx,original.operation_id);
    assert.deepEqual([stable.operation_id,stable.task_id,stable.context_id],[original.operation_id,taskId,contextId]);
    assert.equal((await mounted.offer(ctx,'original-offer',payload.brief)).replayed,true);
    assert.equal(offerCount,1);
    remote={...remote,status:{state:'TASK_STATE_INPUT_REQUIRED',message:{messageId:'inert-question',role:'ROLE_AGENT',parts:[{text:'Clarify fixture?'}]}}};
    const q=await mounted.inspect(ctx);
    store.owner(payload.request_id,owner);store.answerQuestion(payload.request_id,q.question_id,'Yes, inert');
    await mounted.answer(ctx,'original-answer',q.question_id,'Yes, inert');
    assert.equal(answerCount,1);
    assert.ok(store.questions(payload.request_id)[0].consumed_at);
    const exact='A2A original report ☕\r\n';
    remote={...remote,status:{state:'TASK_STATE_COMPLETED'},artifacts:[{artifactId:'original',parts:[{text:exact}]}]};
    const end=await mounted.inspect(ctx);
    store.owner(payload.request_id,owner);
    const report=store.get(payload.request_id).report;
    assert.equal(report.receipt_id,end.receipt_id);
    assert.equal(report.result,exact);assert.equal(report.request_id,payload.request_id);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM assignments').get().n,1);
    assert.equal(offerCount,1);assert.equal(cancelCount,0);assert.throws(()=>store.owner(payload.request_id,'different-owner'));
  }finally{store.db.close();rmSync(root,{recursive:true,force:true});}
});

test('the startup loader and the offline check share one parser: private file, token and known worker are required',()=>{
  const root=mkdtempSync(join(tmpdir(),'a2a-config-')),file=join(root,'route.json');
  const workers=parseWorkers({workers:{'approved-a2a':{}}},{builtin:true});
  try{
    writeFileSync(file,JSON.stringify({worker:'approved-a2a'}));chmodSync(file,0o600);
    assert.equal(loadA2aOwnerConfig({file,token:'fixture-token',workers}).worker,'approved-a2a');
    assert.throws(()=>loadA2aOwnerConfig({file:'relative.json',token:'t',workers}),/absolute/);
    assert.throws(()=>loadA2aOwnerConfig({file,token:'',workers}),/missing/);
    assert.throws(()=>loadA2aOwnerConfig({file,token:'t',workers:parseWorkers({workers:{other:{}}},{builtin:true})}),/missing/);
    chmodSync(file,0o644);
    assert.throws(()=>loadA2aOwnerConfig({file,token:'t',workers}),/mode-0600/);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('local withdrawal keeps the exact owner fence across an adapter await',async()=>{
  let permitted=true,local=0;
  const store={owner(){if(!permitted)throw Error('fixture owner changed');},
    db:{prepare:()=>({get:()=>({status:'claimed'})})},isProtocolJob:()=>false,assertNoUncertainDelivery(){},
    cancel(){local++;throw Error('should not withdraw after owner change');}};
  const worker={async cancelBeforeWithdrawal(){permitted=false;}};
  await assert.rejects(createOwnerWithdrawal({store,getWorker:()=>worker})('fixture-job',null,null,'fixture-owner'),/owner changed/);
  assert.equal(local,0);
});

test('owner stop projection keeps verified bridge-host evidence beside a terminal unverified A2A stop',()=>{
  const host={state:'stopped_verified',adapter:'bridge_host',evidence:'host_sandbox_verified',reason_code:'host_sandbox_verified'};
  const sandbox={reason:'verified',host_sandboxes:1,unverified:[]};
  const local={status:'cancelled',compute_stopped:true,compute_stop:host,sandbox_stop:sandbox,
    stop_report:'Withdrawn: the job no longer has authority. Bridge side: 1 host sandbox check stopped and verified.'};
  const remote={state:'canceled',cancel_request_acknowledged:true,compute_stopped:null,
    compute_stop:{state:'already_terminal',adapter:'a2a',attempted_at:null,evidence:'a2a_task_terminal:canceled',reason_code:'adapter_task_terminal'}};
  const worker={readCancellation(id){assert.equal(id,'fixture-job');return remote;}};
  const got=ownerA2aCancellationView(local,worker,'fixture-job');
  assert.equal(got.compute_stopped,true);
  assert.deepEqual(got.compute_stop,host);
  assert.deepEqual(got.sandbox_stop,sandbox);
  assert.equal(got.a2a_cancel_state,'canceled');
  assert.equal(got.cancel_request_acknowledged,true);
  assert.equal(got.a2a_compute_stopped,null);
  assert.deepEqual(got.a2a_compute_stop,remote.compute_stop);
  assert.ok(got.stop_report.startsWith(local.stop_report));
  assert.match(got.stop_report,/A2A task.*canceled.*remote worker compute stop is not verified/i);
  assert.deepEqual(ownerA2aCancellationView({...local,stop_report:undefined},worker,'fixture-job').compute_stop,host);
});

test('owner stop projection never upgrades remote claims to stop proof or invents host evidence',()=>{
  const local={status:'cancelled',compute_stopped:false,sandbox_stop:{reason:'no_host_sandbox_ran'}};
  const alleged={state:'completed',compute_stopped:true,compute_stop:{adapter:'a2a',state:'stopped_verified',evidence:'untrusted'}};
  const got=ownerA2aCancellationView(local,{readCancellation:()=>alleged},'fixture-job');
  assert.equal(got.compute_stopped,false);
  assert.equal(Object.hasOwn(got,'compute_stop'),false);
  assert.equal(got.a2a_compute_stopped,null);
  assert.equal(got.a2a_compute_stop.state,'already_terminal');
  assert.equal(got.a2a_compute_stop.evidence,'a2a_task_terminal:completed');
  const absent=ownerA2aCancellationView(local,{readCancellation:()=>null},'fixture-job');
  assert.equal(absent,local);
});

test('owner stop projection retains pending and unresolved A2A observations without host attribution',()=>{
  const local={status:'cancelled',compute_stopped:false,compute_stop:{adapter:'bridge_host',state:'stop_unknown'}};
  for(const [state,expected,reason] of [['working','stop_requested',null],['cancel_unresolved','stop_unknown','adapter_cancel_timeout']]){
    const remote={state,compute_stopped:null,compute_stop:{adapter:'a2a',state:expected,attempted_at:null,evidence:null,reason_code:reason}};
    const out=ownerA2aCancellationView(local,{readCancellation:()=>remote},'fixture-job');
    assert.deepEqual(out.compute_stop,local.compute_stop);
    assert.deepEqual(out.a2a_compute_stop,remote.compute_stop);
    assert.equal(out.a2a_compute_stopped,null);
    assert.equal(Object.hasOwn(out,'cancel_request_acknowledged'),false);
  }
});
