import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {TaskState} from '@a2a-js/sdk';
import {bindStoreA2aWorker,createA2aWorkerAdapter,createApprovedA2aClient} from './a2a-worker-adapter.mjs';
const {TASK_STATE_SUBMITTED:Q,TASK_STATE_INPUT_REQUIRED:I,TASK_STATE_COMPLETED:F,TASK_STATE_CANCELED:C}=TaskState;
const task=(state,extra={})=>({id:'remote-job',contextId:'remote-context',status:{state},...extra});
const part=value=>({content:{$case:'text',value}});
const ctx={request_id:'job-fixture',claim_id:'claim-fixture',epoch:1,destination_id:'approved',deadline_ms:2000};
test('SDK worker lifecycle preserves authorization, original task identity and sealed finish receipt',async()=>{
  const db=new DatabaseSync(':memory:');
  let live=true,remote=task(Q),sends=0,finishes=0,questions=[];
  const adapter=createA2aWorkerAdapter({db,route:{id:'approved',qualified:true},now:()=>1000,authorize:x=>live&&x.epoch===ctx.epoch,
    client:{async sendMessage(req){sends++;assert(req.message.messageId.startsWith('dln_'));if(sends===2)assert.equal(req.message.taskId,remote.id);return {task:remote};},
      async getTask(){return remote;},async cancelTask(){return task(C);}},
    async question(c,id,text){assert.equal(c.claim_id,ctx.claim_id);questions.push([id,text]);},
    async finish(c,text){assert.equal(c.claim_id,ctx.claim_id);assert.equal(text,'exact result\r\n');finishes++;return {receipt_id:'report_fixture',result_authority:true};},
  });
  try{
    const accepted=await adapter.offer(ctx,'key-one','approved inert text');
    assert.equal(accepted.task_id,remote.id);
    assert.equal((await adapter.offer(ctx,'key-one','approved inert text')).replayed,true);
    await assert.rejects(adapter.offer(ctx,'key-one','changed input'),{code:'a2a_operation_conflict'});
    await assert.rejects(adapter.offer(ctx,'new-key','approved inert text'),{code:'a2a_operation_conflict'});
    remote=task(I,{status:{state:I,message:{messageId:'q-remote',parts:[part('one inert question')]}}});
    const waiting=await adapter.inspect(ctx);
    assert.equal(waiting.state,'input_required');
    assert.deepEqual(questions,[[waiting.question_id,'one inert question']]);
    await assert.rejects(adapter.answer(ctx,'answer-q','wrong','response'),{code:'a2a_question_binding_mismatch'});
    await adapter.answer(ctx,'answer-q',waiting.question_id,'response');
    assert.equal(sends,2);
    remote=task(F,{artifacts:[{parts:[part('exact result\r\n')]}]});
    assert.equal((await adapter.inspect(ctx)).receipt_id,'report_fixture');
    assert.equal((await adapter.inspect(ctx)).replayed,true);
    assert.equal(finishes,1);
    live=false;
    await assert.rejects(adapter.inspect(ctx),{code:'a2a_claim_or_destination_unavailable'});
  }finally{db.close();}
});
test('retry only reads acknowledged nonterminal cancellation',async()=>{
  const W=TaskState.TASK_STATE_WORKING;
  for(const next of [W,C]){
    const db=new DatabaseSync(':memory:');
    let reads=0,writes=0;
    const c={...ctx,request_id:next===W?'still-working':'now-canceled'};
    const flow=createA2aWorkerAdapter({db,route:{id:'approved',qualified:true},now:()=>1000,authorize:()=>true,
      client:{async sendMessage(){return {task:task(Q)};},async getTask(){reads++;return task(next);},
        async cancelTask(){return task(++writes===1?W:C);}},question(){},finish(){}});
    try{
      await flow.offer(c,'offer','fixture work');
      assert.equal((await flow.cancel(c)).compute_stop.state,'stop_requested');
      const read=await flow.cancel(c);
      // Still running after an acknowledged cancel: the one allowed resend; this fixture's second send reports canceled.
      assert.equal(read.compute_stop.state,'already_terminal');
      assert.equal(read.compute_stopped,null,'legacy stop evidence is unchanged');
      assert.equal((await flow.cancel(c)).state,'canceled');
      assert.equal(reads,1);
      assert.equal(writes,next===W?2:1,"a still-running acknowledged cancel is sent at most once more");
    }finally{db.close();}
  }
});
test('a lost cancellation reply stays unknown until the same task is observed terminal',async()=>{
  const db=new DatabaseSync(':memory:');
  const W=TaskState.TASK_STATE_WORKING;
  let remote=task(W), writes=0;
  const flow=createA2aWorkerAdapter({db,route:{id:'approved',qualified:true},now:()=>1000,authorize:()=>true,
    client:{async sendMessage(){return {task:task(Q)};},async getTask(){return remote;},
      async cancelTask(){writes++;throw Error('synthetic lost reply');}},question(){},finish(){}});
  try {
    await flow.offer(ctx,'offer','fixture work');
    assert.equal((await flow.cancel(ctx)).compute_stop.state,'stop_unknown');
    assert.equal((await flow.cancel(ctx)).compute_stop.state,'stop_unknown');
    remote=task(F);
    const observed=await flow.inspect(ctx);
    assert.equal(observed.compute_stop.state,'already_terminal');
    assert.equal(observed.cancel_request_acknowledged,undefined);
    assert.equal(writes,1);
  } finally { db.close(); }
});
test('lost remote reply across restart reconciles only exact operation without another remote send',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'outbound-a2a-fixture-')),file=join(dir,'state.db');
  let db=new DatabaseSync(file),sends=0;
  const make=(reconcileQualified,reconcileOperation)=>createA2aWorkerAdapter({db,route:{id:'approved',qualified:true,reconcileQualified},now:()=>1000,
    authorize:()=>true,client:{async sendMessage(){sends++;throw Error('lost reply');}},finish(){},question(){},reconcileOperation});
  try{
    const first=await make(false).offer(ctx,'stable','inert work');
    assert.equal(first.state,'acceptance_unresolved');
    db.close();db=new DatabaseSync(file);
    assert.equal((await make(false).offer(ctx,'stable','inert work')).state,'acceptance_unresolved');
    await assert.rejects(make(false).offer({...ctx,claim_id:'new-claim',epoch:2},'new-key','inert work'),{code:'a2a_operation_conflict'});
    assert.equal((await make(true,async()=>({operation_id:'wrong',task:task(Q)})).recover(ctx,first.operation_id)).state,'acceptance_unresolved');
    const accepted=await make(true,async input=>({operation_id:input.operation_id,task:task(Q)})).recover(ctx,first.operation_id);
    assert.equal(accepted.task_id,'remote-job');
    assert.equal(sends,1);
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
test('SDK wrapper uses pinned JSON-RPC over explicit authenticated fetch, refuses incompatible cards',async()=>{
  const endpoint='https://fixture.invalid/a2a', calls=[];
  const card={name:'fixture',description:'inert',version:'1',capabilities:{},skills:[],
    supportedInterfaces:[{url:endpoint,protocolBinding:'JSONRPC',protocolVersion:'1.0'}]};
  assert.throws(()=>createApprovedA2aClient(card,{endpoint:'https://elsewhere.invalid/a2a',authenticatedFetch:()=>{}}),{code:'unsupported_a2a_negotiation'});
  const client=await createApprovedA2aClient(card,{endpoint,authenticatedFetch:async (url,init)=>{
    const body=JSON.parse(init.body);calls.push([String(url),body,init.redirect]);
    return new Response(JSON.stringify({jsonrpc:'2.0',id:body.id,result:{id:'remote-job',contextId:'remote-context',status:{state:'TASK_STATE_WORKING'}}}),{headers:{'content-type':'application/json'}});
  }});
  const response=await client.getTask({tenant:'',id:'remote-job',historyLength:0});
  assert.equal(calls.length,1);assert.equal(calls[0][0],endpoint);assert.equal(calls[0][2],'error');assert.equal(response.id,'remote-job');
});

test('Store binding enforces the original grant and owner answer, then keeps the authoritative finish',async()=>{
  const {Store}=await import('./store.mjs');
  const tmp=mkdtempSync(join(tmpdir(),'a2a-store-binding-')),store=new Store(join(tmp,'store.db'),{now:()=>1000});
  try{
    const payload={schema_version:1,request_id:'job-fixture',brief:'One inert authorized assignment',inputs:[],execution_scope:'read-only',expected_output:'text'};
    store.submit(payload,{mode:'none'},null,'fixture owner');
    const claim=store.claim(payload.request_id,'fixture-worker','scope-subject',4);
    const x={...ctx,claim_id:claim.claim_id,subject:'scope-subject',worker:'dot'};
    let status=task(Q);
    const adapter=bindStoreA2aWorker({store,route:{id:'approved',worker:'dot',qualified:true},now:()=>1000,
      authorizeDestination:a=>a.destination_id==='approved',
      client:{async sendMessage(){return {task:status};},async getTask(){return status;}}});
    await assert.rejects(adapter.offer({...x,subject:'foreign'},'bad','inert'),{code:'a2a_claim_or_destination_unavailable'});
    assert.equal((await adapter.offer(x,'offer','One inert authorized assignment')).task_id,'remote-job');
    status=task(I,{status:{state:I,message:{messageId:'question-fixture',parts:[part('What is approved?')]}}});
    const q=await adapter.inspect(x);
    await assert.rejects(adapter.answer(x,'answer-command',q.question_id,'unapproved'),{code:'a2a_question_binding_mismatch'});
    store.owner(payload.request_id,'fixture owner');
    store.answerQuestion(payload.request_id,q.question_id,'fixture answer');
    await adapter.answer(x,'answer-command',q.question_id,'fixture answer');
    assert.ok(store.questions(payload.request_id)[0].consumed_at);
    status=task(F,{artifacts:[{parts:[part('result from remote fixture\r\n')]}]});
    const final=await adapter.inspect(x);
    assert.equal(store.get(payload.request_id).report.receipt_id,final.receipt_id);
    assert.equal(store.get(payload.request_id).report.result,'result from remote fixture\r\n');
  } finally {store.db.close();rmSync(tmp,{recursive:true,force:true});}
});

test('A2A qualification requires every exact lifecycle receipt including independent stop observation',async()=>{
  const {evaluateA2aAdapterEvidence}=await import('./a2a-adapter-evidence.mjs');
  const pin={adapter_id:'a2a-owner-step-v1',revision:'a'.repeat(64),resource_fingerprint:'b'.repeat(64),protocol:'1.0',binding:'JSONRPC',sdk:'a2a-sdk-1.3.0'};
  const work={request_id:'work-original',remote_task_id:'task-1',remote_context_id:'context-1',lease_id:'lease-1',epoch:1};
  const stop={...work,request_id:'work-stop',remote_task_id:'task-2',remote_context_id:'context-2',lease_id:'lease-2'};
  const stages=[
    ['offer','adapter_admission','offered',{operation_id:'operation-1'}],
    ['accept','remote_task','accepted',{operation_id:'operation-1'}],
    ['question','owner_question','identified',{question_id:'q-1'}],
    ['result','owner_report','sealed',{report_sha256:'c'.repeat(64)}],
    ['stop_requested','adapter_receipt','requested',{compute_stopped:null}],
    ['stop_observed','independent_stop_observer','stopped',{compute_stopped:true,request_receipt_id:'receipt-4'}],
    ['recover','owner_recovery','original',{report_sha256:'c'.repeat(64),original_receipt_id:'receipt-3'}],
  ];
  const receipts=stages.map(([stage,issuer,state,extra],sequence)=>({...pin,...(stage.startsWith('stop_')?stop:work),
    stage,issuer,state,sequence,id:'receipt-'+sequence,...extra}));
  const whole={...pin,work,stop_case:stop,receipts};
  assert.deepEqual(evaluateA2aAdapterEvidence(whole,pin),{qualified:true,problems:[]});
  for(const row of receipts){
    assert(evaluateA2aAdapterEvidence({...whole,receipts:receipts.filter(r=>r!==row)},pin).problems.includes(row.stage+'_missing'));
    assert(evaluateA2aAdapterEvidence({...whole,receipts:receipts.map(r=>r===row?{...r,epoch:2}:r)},pin).problems.includes(row.stage+'_receipt_binding_mismatch'));
  }
  assert(evaluateA2aAdapterEvidence({...whole,receipts:receipts.map(r=>r.stage==='stop_observed'?{...r,issuer:'remote_ack'}:r)},pin)
    .problems.includes('stop_observed_receipt_binding_mismatch'));
  assert(evaluateA2aAdapterEvidence({...whole,receipts:receipts.map(r=>r.stage==='recover'?{...r,original_receipt_id:'substitute'}:r)},pin)
    .problems.includes('recovery_did_not_return_original_result'));
  for(const key of ['remote_task_id','remote_context_id','lease_id']){
    const reused={...stop,[key]:work[key]};
    const rebound=receipts.map(r=>r.stage.startsWith('stop_')?{...r,...reused}:r);
    assert(evaluateA2aAdapterEvidence({...whole,stop_case:reused,receipts:rebound},pin)
      .problems.includes('invalid_or_nonindependent_case_binding'),key);
  }
  assert.equal(evaluateA2aAdapterEvidence({...whole,protocol:'0.3.0'},pin).qualified,false);
});

test('automatic withdrawal replay never inspects; terminal cancellation is not compute stop',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  let remote=task(Q),reads=0,writes=0,finishes=0;
  const W=TaskState.TASK_STATE_WORKING;
  const adapter=createA2aWorkerAdapter({db,route:{id:'approved',qualified:true},now:()=>1000,authorize:()=>true,
    client:{async sendMessage(){return {task:task(Q)};},async getTask(){reads++;return remote;},async cancelTask(){writes++;return task(W);}},
    question(){},finish(){finishes++;}});
  await adapter.offer(ctx,'offer','inert');
  assert.equal((await adapter.cancel(ctx,{inspectReplay:false})).state,'working');
  assert.equal((await adapter.cancel(ctx,{inspectReplay:false})).state,'working');
  assert.equal(writes,1);assert.equal(reads,0);
  remote=task(I);
  assert.equal((await adapter.inspect(ctx)).state,'working','a stale non-terminal task state does not move it backward');
  remote=task(F,{artifacts:[{parts:[part('would otherwise be a result')]}]});
  const result=await adapter.inspect(ctx);
  assert.equal(result.compute_stop.state,'already_terminal');
  assert.equal(result.compute_stopped,null);
  assert.equal(finishes,0,'cancel intent explicitly forfeits the result');
});

test('an acknowledged cancel allows at most one resend across adapter restarts',async()=>{
  const db=new DatabaseSync(':memory:'), W=TaskState.TASK_STATE_WORKING;
  let writes=0, remote=W;
  const adapter=()=>createA2aWorkerAdapter({db,route:{id:'approved',qualified:true},now:()=>1000,authorize:()=>true,
    client:{async sendMessage(){return {task:task(Q)};},async getTask(){return task(remote);},
      async cancelTask(){writes++;return task(W);}},finish(){},question(){}});
  try{
    await adapter().offer(ctx,'offer','fixture work');
    assert.equal((await adapter().cancel(ctx)).state,'working');
    assert.equal((await adapter().cancel(ctx)).state,'working');
    assert.equal((await adapter().cancel(ctx)).state,'working');
    assert.equal(writes,2);
    remote=C;
    assert.equal((await adapter().cancel(ctx)).state,'canceled','readback still reconciles the final provider state');
    assert.equal(writes,2);
  } finally {db.close();}
});

test('a pending passive cancel observation leaves the prior acknowledgment durable',async()=>{
  const db=new DatabaseSync(':memory:'), W=TaskState.TASK_STATE_WORKING;
  let stopReading;
  const adapter=createA2aWorkerAdapter({db,route:{id:'approved',qualified:true},now:()=>1000,authorize:()=>true,
    client:{async sendMessage(){return {task:task(Q)};},getTask(){return new Promise((_,reject)=>{stopReading=reject;});},
      async cancelTask(){return task(W);}},finish(){},question(){}});
  try{
    await adapter.offer(ctx,'offer','fixture work');
    await adapter.cancel(ctx);
    const follow=adapter.cancel(ctx);
    const waiting=db.prepare('SELECT state FROM outbound_a2a_cancellations').get().state;
    stopReading(new Error('fixture unavailable'));
    assert.equal((await follow).cancel_request_acknowledged,true);
    assert.equal(waiting,'working');
  } finally {db.close();}
});

test('legacy cancel rows keep their acknowledgement and old table shape without a fresh resend',async()=>{
  const db=new DatabaseSync(':memory:'), W=TaskState.TASK_STATE_WORKING;
  let writes=0;
  const adapter=()=>createA2aWorkerAdapter({db,route:{id:'approved',qualified:true},now:()=>1000,authorize:()=>true,
    client:{async sendMessage(){return {task:task(Q)};},async getTask(){return task(W);},
      async cancelTask(){writes++;return task(W);}},finish(){},question(){}});
  try{
    await adapter().offer(ctx,'offer','fixture work');
    await adapter().cancel(ctx);
    db.exec('DROP TRIGGER IF EXISTS outbound_a2a_cancel_resend_used; DROP TABLE IF EXISTS outbound_a2a_cancel_retries'); // Same persisted rows as the older layout.
    assert.equal((await adapter().cancel(ctx)).state,'working');
    assert.equal(writes,1);
    assert.deepEqual(db.prepare('PRAGMA table_info(outbound_a2a_cancellations)').all().map(x=>x.name),['binding','state']);
  } finally {db.close();}
});
