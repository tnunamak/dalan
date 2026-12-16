import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store.mjs';
import {parseWorkers,destinationDisclosure} from './workers.mjs';
import {createA2aOwnerWorker} from './a2a-owner-worker.mjs';

// Drives createA2aOwnerWorker 'recover' after an offer whose reply is lost
// after the peer accepted, against a fake ListTasks that honours pageToken.
// buildPages(message, operationId) returns the pages ListTasks serves, in
// order; page i is reached with pageToken String(i) ('' for the first page),
// and every page but the last returns the next page's token.
const runCase=async(buildPages)=>{
  const root=mkdtempSync(join(tmpdir(),'a2a-reconcile-'));
  const url='https://no-network-fixture.invalid/a2a', connection='fixture-connection', worker='approved-a2a', subject='owner';
  const config={endpoint:url,worker,subject,connection_id:connection,reconcile:'dedicated_endpoint',card:{name:'fixture',description:'inert transport',version:'1',capabilities:{},skills:[],
    supportedInterfaces:[{url,protocolBinding:'JSONRPC',protocolVersion:'1.0'}]}};
  let now=Date.now(), sends=0, sentMessage=null;
  const listTokens=[];
  const workers=()=>parseWorkers({default_execution:'worker',workers:{[worker]:{destination:{operator:'fixture',provider:url},repos:[]}}},{builtin:true,builtinConnectionIds:()=>[connection]});
  const store=new Store(join(root,'state.db'),{workers:workers(),destinationProfile:workers,now:()=>now,connectionIsLive:id=>id===connection});
  try{
    const a={schema_version:1,request_id:'fixture_reconcile_001',title:'Inert',brief:'One scoped fixture',inputs:[],execution_scope:'read-only',expected_output:'text'};
    const revision=destinationDisclosure(workers(),worker,'worker',a).revision;
    store.submit(a,{mode:'none'},'','fixture-owner-token',false,null,'normal',{},a,null,worker,'worker','worker',null,null,null,null,revision);
    store.claim(a.request_id,'fixture-run',subject,4,null,worker,'fixture-acq',60000,null,connection);
    const fake=async (dest,init)=>{
      const body=JSON.parse(init.body);
      assert.equal(String(dest),url);assert.equal(init.redirect,'error');
      if(body.method==='SendMessage'){
        sends++;
        sentMessage=body.params.message;
        throw Error('synthetic lost reply after peer acceptance');
      }
      assert.equal(body.method,'ListTasks');
      const pages=buildPages(sentMessage,sentMessage.messageId);
      const pageToken=body.params.pageToken??'';
      listTokens.push(pageToken);
      const index=pageToken===''?0:Number(pageToken);
      assert.ok(Number.isInteger(index)&&index>=0&&index<pages.length,`unexpected pageToken ${pageToken}`);
      const tasks=pages[index];
      const nextPageToken=index+1<pages.length?String(index+1):'';
      return new Response(JSON.stringify({jsonrpc:'2.0',id:body.id,result:{tasks,nextPageToken,pageSize:tasks.length,totalSize:pages.flat().length}}),{headers:{'content-type':'application/json'}});
    };
    const make=()=>createA2aOwnerWorker({store,config,authenticatedFetch:fake,now:()=>now,connectionLive:(id,w)=>id===connection&&w===worker});
    const step=(run,action,extra={})=>run({requestId:a.request_id,ownerCapability:'fixture-owner-token',action,...extra});
    const uncertain=await step(make(),'offer');
    assert.equal(uncertain.state,'acceptance_unresolved');assert.equal(sends,1);
    const sendsBeforeRecover=sends;
    const recovered=await step(make(),'recover',{operationId:uncertain.operation_id});
    assert.equal(sends,sendsBeforeRecover,'recover must not send SendMessage');
    return {uncertain,recovered,listTokens};
  }finally{store.db.close();rmSync(root,{recursive:true,force:true});}
};

const task=(id,history)=>({id,contextId:`${id}-context`,status:{state:'TASK_STATE_SUBMITTED'},history});
const other=(id)=>task(id,[{messageId:`${id}-message`,role:'ROLE_USER',parts:[{text:'unrelated'}]}]);
const assertAdopted=(recovered,id)=>{
  assert.deepEqual([recovered.state,recovered.task_id,recovered.context_id],['accepted',id,`${id}-context`]);
};
const assertUnresolved=(recovered)=>{
  assert.equal(recovered.state,'acceptance_unresolved');
  assert.equal(recovered.task_id??null,null,'no task may be adopted');
};

test('recover adopts a match found on page 2 of 2',async()=>{
  const {recovered,listTokens}=await runCase(message=>[
    [other('remote-task-1')],
    [task('remote-task-2',[message])],
  ]);
  assertAdopted(recovered,'remote-task-2');
  assert.deepEqual(listTokens,['','1']);
});

test('recover stays unresolved when the 10-page cap is reached with a non-empty nextPageToken',async()=>{
  const {recovered,listTokens}=await runCase(message=>[
    [task('remote-task-1',[message])],
    ...Array.from({length:9},(_,i)=>[other(`remote-task-${i+2}`)]),
    [other('remote-task-11')],
  ]);
  assertUnresolved(recovered);
  assert.equal(listTokens.length,10,'scan stops at the page cap');
});

test('recover adopts the same task seen on pages 1 and 2 only once',async()=>{
  const {recovered}=await runCase(message=>[
    [task('remote-task-1',[message])],
    [task('remote-task-1',[message])],
  ]);
  assertAdopted(recovered,'remote-task-1');
});

test('recover stays unresolved with two different matching tasks',async()=>{
  const {recovered}=await runCase(message=>[
    [task('remote-task-1',[message]),task('remote-task-2',[message])],
  ]);
  assertUnresolved(recovered);
});

test('recover adopts a match through metadata dev.dalan/operation when messageId was rewritten',async()=>{
  const {recovered}=await runCase((message,operationId)=>[
    [task('remote-task-1',[{...message,messageId:'rewritten-by-peer',metadata:{'dev.dalan/operation':operationId}}])],
  ]);
  assertAdopted(recovered,'remote-task-1');
});

test('recover stays unresolved when the only matching message has role ROLE_AGENT',async()=>{
  const {recovered}=await runCase(message=>[
    [task('remote-task-1',[{...message,role:'ROLE_AGENT'}])],
  ]);
  assertUnresolved(recovered);
});

test('recover stays unresolved when a non-matching task returns 100 history messages beside the true match',async()=>{
  const {recovered}=await runCase(message=>[
    [task('remote-task-1',Array.from({length:100},(_,i)=>({messageId:`other-${i}`,role:'ROLE_USER',parts:[{text:'unrelated'}]})))],
    [task('remote-task-2',[message])],
  ]);
  assertUnresolved(recovered);
});

// R-11b: shared-peer gate and recover-after-reclaim, through the production seam.
const runSeam=async({dedicated,lost})=>{
  const root=mkdtempSync(join(tmpdir(),'a2a-r11b-'));
  const url='https://no-network-fixture.invalid/a2a', connection='fixture-connection', worker='approved-a2a', subject='owner';
  const config={endpoint:url,worker,subject,connection_id:connection,...(dedicated?{reconcile:'dedicated_endpoint'}:{}),card:{name:'fixture',description:'inert',version:'1',capabilities:{},skills:[],
    supportedInterfaces:[{url,protocolBinding:'JSONRPC',protocolVersion:'1.0'}]}};
  let now=Date.now(), sends=0, lists=0, sentMessage=null;
  const workers=()=>parseWorkers({default_execution:'worker',workers:{[worker]:{destination:{operator:'fixture',provider:url},repos:[]}}},{builtin:true,builtinConnectionIds:()=>[connection]});
  const store=new Store(join(root,'state.db'),{workers:workers(),destinationProfile:workers,now:()=>now,connectionIsLive:id=>id===connection});
  try{
    const a={schema_version:1,request_id:'fixture_r11b_001',title:'Inert',brief:'One scoped fixture',inputs:[],execution_scope:'read-only',expected_output:'text'};
    const revision=destinationDisclosure(workers(),worker,'worker',a).revision;
    store.submit(a,{mode:'none'},'','fixture-owner-token',false,null,'normal',{},a,null,worker,'worker','worker',null,null,null,null,revision);
    const claim=acq=>store.claim(a.request_id,'fixture-run',subject,4,null,worker,acq,60000,null,connection);
    const first=claim('fixture-acq-1');
    const remote={id:'remote-task-r11b',contextId:'remote-context-r11b',status:{state:'TASK_STATE_COMPLETED'},artifacts:[{artifactId:'inert',parts:[{text:'Reclaimed result'}]}]};
    const fake=async (dest,init)=>{
      const body=JSON.parse(init.body);
      if(body.method==='SendMessage'){sends++;sentMessage=body.params.message;
        if(lost)throw Error('synthetic lost reply after peer acceptance');
        return new Response(JSON.stringify({jsonrpc:'2.0',id:body.id,result:{task:{...remote,status:{state:'TASK_STATE_SUBMITTED'},artifacts:undefined}}}),{headers:{'content-type':'application/json'}});}
      if(body.method==='ListTasks'){lists++;
        const tasks=[{...remote,status:{state:'TASK_STATE_SUBMITTED'},artifacts:undefined,history:[sentMessage]}];
        return new Response(JSON.stringify({jsonrpc:'2.0',id:body.id,result:{tasks,nextPageToken:'',pageSize:1,totalSize:1}}),{headers:{'content-type':'application/json'}});}
      assert.equal(body.method,'GetTask');
      return new Response(JSON.stringify({jsonrpc:'2.0',id:body.id,result:remote}),{headers:{'content-type':'application/json'}});
    };
    const make=()=>createA2aOwnerWorker({store,config,authenticatedFetch:fake,now:()=>now,connectionLive:(id,w)=>id===connection&&w===worker});
    const step=(action,extra={})=>make()({requestId:a.request_id,ownerCapability:'fixture-owner-token',action,...extra});
    const offered=await step('offer');
    const reclaim=()=>{store.releaseWorkerClaim(a.request_id,first.claim_id,first.epoch,'reclaim fixture',{subject,worker,connectionId:connection});const c=claim('fixture-acq-2');assert.notEqual(c.claim_id,first.claim_id);assert.notEqual(c.epoch,first.epoch);};
    return {offered,step,reclaim,store,id:a.request_id,counts:()=>({sends,lists})};
  }catch(e){store.db.close();rmSync(root,{recursive:true,force:true});throw e;}
};
test('shared endpoint: lost reply stays unresolved and ListTasks is never called',async()=>{
  const h=await runSeam({dedicated:false,lost:true});
  try{
    assert.equal(h.offered.state,'acceptance_unresolved');
    const r=await h.step('recover',{operationId:h.offered.operation_id});
    assert.equal(r.state,'acceptance_unresolved');
    assert.deepEqual(h.counts(),{sends:1,lists:0});
  }finally{h.store.db.close();}
});
test('reclaim: bound task inspect on new claim returns original result, no new send',async()=>{
  const h=await runSeam({dedicated:false,lost:false});
  try{
    assert.equal(h.offered.task_id,'remote-task-r11b');
    h.reclaim();
    const done=await h.step('inspect');
    assert.equal(done.state,'completed');
    assert.equal(h.store.get(h.id).report.result,'Reclaimed result');
    assert.equal(done.receipt_id,h.store.get(h.id).report.receipt_id);
    assert.deepEqual(h.counts(),{sends:1,lists:0});
  }finally{h.store.db.close();}
});
test('reclaim: uncertain lost reply recover on new claim with dedicated endpoint adopts, no new send',async()=>{
  const h=await runSeam({dedicated:true,lost:true});
  try{
    assert.equal(h.offered.state,'acceptance_unresolved');
    h.reclaim();
    const r=await h.step('recover',{operationId:h.offered.operation_id});
    assert.deepEqual([r.state,r.task_id,r.context_id],['accepted','remote-task-r11b','remote-context-r11b']);
    assert.equal(h.counts().sends,1);
    const done=await h.step('inspect');
    assert.equal(done.state,'completed');
    assert.equal(h.store.get(h.id).report.result,'Reclaimed result');
  }finally{h.store.db.close();}
});
