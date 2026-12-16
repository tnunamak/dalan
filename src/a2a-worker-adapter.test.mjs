import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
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
    assert.deepEqual(await adapter.cancel(ctx),{state:'canceled',cancel_request_acknowledged:true,compute_stopped:null});
    remote=task(F,{artifacts:[{parts:[part('exact result\r\n')]}]});
    assert.equal((await adapter.inspect(ctx)).receipt_id,'report_fixture');
    assert.equal((await adapter.inspect(ctx)).replayed,true);
    assert.equal(finishes,1);
    live=false;
    await assert.rejects(adapter.inspect(ctx),{code:'a2a_claim_or_destination_unavailable'});
  }finally{db.close();}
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
    // After a reclaim the new offer finds the original uncertain operation
    // instead of conflicting or sending again.
    assert.deepEqual(await make(false).offer({...ctx,claim_id:'new-claim',epoch:2},'new-key','inert work'),{state:'acceptance_unresolved',operation_id:first.operation_id});
    assert.equal(sends,1);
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

// R-11b follow-up: a reclaim keeps one remote effect per remote task.
const bindingOf=c=>createHash('sha256').update(JSON.stringify(['approved',c.request_id,c.claim_id,c.epoch])).digest('hex');
const reclaimed=n=>({...ctx,claim_id:`claim-reclaim-${n}`,epoch:ctx.epoch+n});
const asking=messageId=>task(I,{status:{state:I,message:{messageId,parts:[part('one inert question')]}}});
const reclaimHarness=({sendMessage,reconcileOperation,finish,cancelTask}={})=>{
  const h={db:new DatabaseSync(':memory:'),remote:task(Q),sends:0,cancels:0,finishes:0,consumed:[],questions:[]};
  h.make=()=>createA2aWorkerAdapter({db:h.db,route:{id:'approved',qualified:true,reconcileQualified:!!reconcileOperation},now:()=>1000,
    authorize:()=>true,reconcileOperation,
    client:{async sendMessage(req){h.sends++;return sendMessage?sendMessage(req,h.sends):{task:h.remote};},
      async getTask(){return h.remote;},async cancelTask(){h.cancels++;return cancelTask?cancelTask(h.cancels):task(C);}},
    question(c,id){h.questions.push(id);},
    async finish(){h.finishes++;if(finish)await finish();return {receipt_id:'report_reclaim_'+h.finishes,result_authority:true};},
    consumeAnswer(c,id){h.consumed.push(id);}});
  h.adapter=h.make();
  return h;
};
test('reclaim: CancelTask reaches the remote task once across claims',async()=>{
  const h=reclaimHarness();
  try{
    await h.adapter.offer(ctx,'offer','inert work');
    assert.equal((await h.adapter.cancel(ctx)).state,'canceled');
    const again=await h.adapter.cancel(reclaimed(1));
    assert.deepEqual(again,{state:'canceled',cancel_request_acknowledged:true,compute_stopped:null});
    assert.equal(h.cancels,1,'a reclaimed claim must not send a second CancelTask');
  }finally{h.db.close();}
});
test('reclaim: one finish per remote task across claims, also for a binding adopted earlier',async()=>{
  const h=reclaimHarness();
  try{
    await h.adapter.offer(ctx,'offer','inert work');
    const adoptedEarly=reclaimed(1);
    assert.equal((await h.adapter.inspect(adoptedEarly)).state,'accepted');
    h.remote=task(F,{artifacts:[{parts:[part('exact result')]}]});
    const done=await h.adapter.inspect(reclaimed(2));
    assert.deepEqual([done.state,done.receipt_id,done.replayed],['completed','report_reclaim_1',false]);
    for(const c of [reclaimed(3),adoptedEarly]){
      const replay=await h.adapter.inspect(c);
      assert.deepEqual([replay.state,replay.receipt_id,replay.replayed],['completed','report_reclaim_1',true]);
    }
    assert.equal(h.finishes,1);
  }finally{h.db.close();}
});
test('reclaim: an owner answer whose send was lost is consumed exactly once when another claim recovers it',async()=>{
  const h=reclaimHarness({
    sendMessage:(req,n)=>{if(n===1)return {task:h.remote};throw Error('lost reply');},
    reconcileOperation:async input=>({operation_id:input.operation_id,task:task(Q)})});
  try{
    await h.adapter.offer(ctx,'offer','inert work');
    h.remote=asking('q-remote');
    const q=await h.adapter.inspect(ctx);
    const lost=await h.adapter.answer(ctx,'answer',q.question_id,'response');
    assert.equal(lost.state,'acceptance_unresolved');
    assert.deepEqual(h.consumed,[]);
    const other=reclaimed(1);
    const recovered=await h.adapter.recover(other,lost.operation_id);
    assert.deepEqual([recovered.state,recovered.task_id],['accepted','remote-job']);
    assert.deepEqual(h.consumed,[q.question_id],'the recovering claim consumes the answer it delivered');
    await h.adapter.recover(other,lost.operation_id);
    await h.adapter.recover(ctx,lost.operation_id);
    assert.deepEqual(h.consumed,[q.question_id]);
    assert.equal(h.sends,2,'recovery never sends again');
  }finally{h.db.close();}
});
test('reclaim: answer() matches the question asked under the current binding',async()=>{
  const h=reclaimHarness();
  try{
    await h.adapter.offer(ctx,'offer','inert work');
    h.remote=asking('q-remote-1');
    const first=await h.adapter.inspect(ctx);
    // A reclaimed claim whose binding sorts after the original one, so the
    // earlier binding's question is the row an unordered lookup meets first.
    let other;for(let n=1;;n++){other=reclaimed(n);if(bindingOf(other)>bindingOf(ctx))break;}
    h.remote=asking('q-remote-2');
    const second=await h.adapter.inspect(other);
    assert.notEqual(second.question_id,first.question_id);
    const sent=await h.adapter.answer(other,'answer',second.question_id,'response');
    assert.equal(sent.state,'accepted');
  }finally{h.db.close();}
});
test('reclaim: a binding that names another remote task is refused before any remote call',async()=>{
  const h=reclaimHarness();
  try{
    await h.adapter.offer(ctx,'offer','inert work');
    const other=reclaimed(1);
    h.db.prepare('INSERT INTO outbound_a2a_bindings(binding,task_id,context_id) VALUES(?,?,?)').run(bindingOf(other),'other-task','other-context');
    await assert.rejects(h.adapter.cancel(other),{code:'a2a_task_binding_conflict'});
    assert.equal(h.cancels,0);
  }finally{h.db.close();}
});
test('reclaim: concurrent recoveries keep the first bound remote task',async()=>{
  const pending=[];
  const h=reclaimHarness({sendMessage:()=>{throw Error('lost reply');},
    reconcileOperation:input=>new Promise(resolve=>pending.push(found=>resolve({operation_id:input.operation_id,task:found})))});
  try{
    const lost=await h.adapter.offer(ctx,'offer','inert work');
    assert.equal(lost.state,'acceptance_unresolved');
    const first=h.adapter.recover(ctx,lost.operation_id);
    const second=h.adapter.recover(reclaimed(1),lost.operation_id);
    assert.equal(pending.length,2);
    pending[0](task(Q));
    assert.equal((await first).task_id,'remote-job');
    pending[1]({id:'other-task',contextId:'other-context',status:{state:Q}});
    await assert.rejects(second,{code:'a2a_operation_conflict'});
    const row=h.db.prepare('SELECT status,task_id,context_id FROM outbound_a2a_operations WHERE op_id=?').get(lost.operation_id);
    assert.deepEqual({...row},{status:'bound',task_id:'remote-job',context_id:'remote-context'});
  }finally{h.db.close();}
});

// R-11b second follow-up: question, answer, consume, finish and cancel stay one effect per remote task.
test('reclaim: an answer already sent for a remote message is replayed, and the reclaim shows the original question',async()=>{
  const h=reclaimHarness();
  try{
    await h.adapter.offer(ctx,'offer','inert work');
    h.remote=asking('q-lag');
    const first=await h.adapter.inspect(ctx);
    assert.equal((await h.adapter.answer(ctx,'answer',first.question_id,'response')).state,'accepted');
    // The remote has not caught up: it still asks the same message when the job is reclaimed.
    const other=reclaimed(1);
    const shown=await h.adapter.inspect(other);
    assert.equal(shown.question_id,first.question_id,'the reclaim shows the original question');
    const again=await h.adapter.answer(other,'answer-again',shown.question_id,'response');
    assert.deepEqual([again.state,again.replayed],['accepted',true]);
    assert.equal(h.sends,2,'one offer and exactly one answer SendMessage reach the remote');
    assert.deepEqual(h.consumed,[first.question_id]);
  }finally{h.db.close();}
});
test('reclaim: a question asked under a middle claim is answerable after a second reclaim',async()=>{
  const h=reclaimHarness();
  try{
    await h.adapter.offer(ctx,'offer','inert work');
    h.remote=asking('q-middle');
    const asked=await h.adapter.inspect(reclaimed(1));
    const sent=await h.adapter.answer(reclaimed(2),'answer',asked.question_id,'response');
    assert.equal(sent.state,'accepted');
    assert.deepEqual(h.consumed,[asked.question_id]);
  }finally{h.db.close();}
});
test('reclaim: a consume cut off between its mark and the Store call is completed once by a later replay',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'a2a-consume-crash-')),file=join(dir,'state.db');
  let db=new DatabaseSync(file),remote=task(Q);
  const consumed=[];
  const make=consumeAnswer=>createA2aWorkerAdapter({db,route:{id:'approved',qualified:true},now:()=>1000,authorize:()=>true,
    client:{async sendMessage(){return {task:remote};},async getTask(){return remote;}},question(){},finish(){},consumeAnswer});
  try{
    let entered;const reached=new Promise(resolve=>{entered=resolve;});
    // The first bridge process dies inside the Store call: it never returns.
    const dying=make(()=>{entered();return new Promise(()=>{});});
    await dying.offer(ctx,'offer','inert work');
    remote=asking('q-crash');
    const q=await dying.inspect(ctx);
    dying.answer(ctx,'answer',q.question_id,'response');
    await reached;
    db.close();db=new DatabaseSync(file);
    const restarted=make((c,id)=>{consumed.push(id);});
    const replay=await restarted.answer(ctx,'answer',q.question_id,'response');
    assert.deepEqual([replay.state,replay.replayed],['accepted',true]);
    assert.deepEqual(consumed,[q.question_id],'the restarted bridge consumes the answer');
    await restarted.answer(ctx,'answer',q.question_id,'response');
    assert.deepEqual(consumed,[q.question_id],'and never twice');
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
test('reclaim: two concurrent inspects of a completed task call finish once',async()=>{
  let release;const gate=new Promise(resolve=>{release=resolve;});
  const h=reclaimHarness({finish:()=>gate});
  try{
    await h.adapter.offer(ctx,'offer','inert work');
    h.remote=task(F,{artifacts:[{parts:[part('exact result')]}]});
    const one=h.adapter.inspect(ctx),two=h.adapter.inspect(reclaimed(1));
    await new Promise(resolve=>setImmediate(resolve));
    release();
    const [a,b]=await Promise.all([one,two]);
    assert.equal(h.finishes,1);
    assert.equal(a.receipt_id,b.receipt_id);
  }finally{h.db.close();}
});
test('reclaim: a CancelTask that never reached the remote is sent again unless the remote already stopped',async()=>{
  for(const stopped of [false,true]){
    const h=reclaimHarness({cancelTask:n=>{if(n===1)throw Error('connection reset');return task(C);}});
    try{
      await h.adapter.offer(ctx,'offer','inert work');
      h.remote=task(TaskState.TASK_STATE_WORKING);
      assert.equal((await h.adapter.cancel(ctx)).state,'cancel_unresolved');
      if(stopped)h.remote=task(C);
      assert.equal((await h.adapter.cancel(reclaimed(1))).state,'canceled');
      assert.equal(h.cancels,stopped?1:2,stopped?'the remote already stopped: no second CancelTask':'the retry reaches the remote');
      assert.equal((await h.adapter.cancel(reclaimed(2))).state,'canceled');
      assert.equal(h.cancels,stopped?1:2,'a settled cancellation is not sent again');
    }finally{h.db.close();}
  }
});
test('reclaim: a cancel reply that is still working stays retryable',async()=>{
  const working=task(TaskState.TASK_STATE_WORKING);
  const h=reclaimHarness({cancelTask:n=>n===1?working:task(C)});
  try{
    await h.adapter.offer(ctx,'offer','inert work');
    h.remote=working;
    const first=await h.adapter.cancel(ctx);
    assert.equal(first.state,'working');
    assert.equal(first.cancel_request_acknowledged,true);
    assert.equal(first.compute_stopped,null);
    assert.equal((await h.adapter.cancel(reclaimed(1))).state,'canceled');
    assert.equal(h.cancels,2);
    assert.equal((await h.adapter.cancel(reclaimed(2))).state,'canceled');
    assert.equal(h.cancels,2,'a terminal reply stays settled');
  }finally{h.db.close();}
});
test('Store finish repeated for the same claim returns the original receipt, which settles a finish whose cache write was lost',async()=>{
  const {Store}=await import('./store.mjs');
  const tmp=mkdtempSync(join(tmpdir(),'a2a-store-refinish-')),store=new Store(join(tmp,'store.db'),{now:()=>1000});
  try{
    const payload={schema_version:1,request_id:'job-fixture',brief:'One inert authorized assignment',inputs:[],execution_scope:'read-only',expected_output:'text'};
    store.submit(payload,{mode:'none'},null,'fixture owner');
    const claim=store.claim(payload.request_id,'fixture-worker','scope-subject',4);
    const x={...ctx,claim_id:claim.claim_id,subject:'scope-subject',worker:'dot'};
    let status=task(Q);
    const adapter=bindStoreA2aWorker({store,route:{id:'approved',worker:'dot',qualified:true},now:()=>1000,
      authorizeDestination:a=>a.destination_id==='approved',
      client:{async sendMessage(){return {task:status};},async getTask(){return status;}}});
    await adapter.offer(x,'offer','One inert authorized assignment');
    status=task(F,{artifacts:[{parts:[part('result from remote fixture')]}]});
    const first=await adapter.inspect(x);
    // The bridge died after the Store's finish and before the adapter cached its receipt.
    store.db.prepare('UPDATE outbound_a2a_bindings SET finish_receipt=NULL').run();
    const again=await adapter.inspect(x);
    assert.equal(again.receipt_id,first.receipt_id);
    assert.equal(store.get(payload.request_id).report.receipt_id,first.receipt_id);
  } finally {store.db.close();rmSync(tmp,{recursive:true,force:true});}
});

// R-11b third follow-up: a remote message is answered once, whatever was asked after it.
test('reclaim: a remote message answered before a later question is not answered again when the remote lags',async()=>{
  const h=reclaimHarness();
  try{
    await h.adapter.offer(ctx,'offer','inert work');
    h.remote=asking('m1');
    const q1=await h.adapter.inspect(ctx);
    assert.equal((await h.adapter.answer(ctx,'answer',q1.question_id,'response')).state,'accepted');
    h.remote=asking('m2');
    const q2=await h.adapter.inspect(ctx);
    assert.notEqual(q2.question_id,q1.question_id);
    // The job is reclaimed and the lagging remote reports the first message again.
    const other=reclaimed(1);
    h.remote=asking('m1');
    const shown=await h.adapter.inspect(other);
    assert.equal(shown.question_id,q1.question_id,'the reclaim shows the question already answered');
    assert.deepEqual(h.questions,[q1.question_id,q2.question_id],'no new question is asked for m1');
    const again=await h.adapter.answer(other,'answer-again',shown.question_id,'response');
    assert.deepEqual([again.state,again.replayed],['accepted',true]);
    assert.equal(h.sends,2,'one offer and exactly one answer to m1 reach the remote');
  }finally{h.db.close();}
});
test('reclaim: the answer to a remote message is remembered across a restart and a later question',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'a2a-answer-restart-')),file=join(dir,'state.db');
  let db=new DatabaseSync(file),remote=task(Q),sends=0;
  const questions=[];
  const make=()=>createA2aWorkerAdapter({db,route:{id:'approved',qualified:true},now:()=>1000,authorize:()=>true,
    client:{async sendMessage(){sends++;return {task:remote};},async getTask(){return remote;}},
    question(c,id){questions.push(id);},finish(){},consumeAnswer(){}});
  try{
    const first=make();
    await first.offer(ctx,'offer','inert work');
    remote=asking('m1');
    const q1=await first.inspect(ctx);
    assert.equal((await first.answer(ctx,'answer',q1.question_id,'response')).state,'accepted');
    remote=asking('m2');
    await first.inspect(ctx);
    db.close();db=new DatabaseSync(file);
    const restarted=make(),other=reclaimed(1);
    remote=asking('m1');
    const shown=await restarted.inspect(other);
    assert.equal(shown.question_id,q1.question_id,'the restarted bridge shows the question already answered');
    assert.equal(questions.length,2,'no new question is asked for m1');
    const again=await restarted.answer(other,'answer-again',shown.question_id,'response');
    assert.deepEqual([again.state,again.replayed],['accepted',true]);
    assert.equal(sends,2,'one offer and exactly one answer to m1 reach the remote');
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
test('Store binding: recovering an answer to an earlier grant\'s question leaves the consumed ledger unmarked',async()=>{
  const {Store}=await import('./store.mjs');
  const tmp=mkdtempSync(join(tmpdir(),'a2a-store-skip-')),store=new Store(join(tmp,'store.db'),{now:()=>1000});
  try{
    const payload={schema_version:1,request_id:'job-fixture',brief:'One inert authorized assignment',inputs:[],execution_scope:'read-only',expected_output:'text'};
    store.submit(payload,{mode:'none'},null,'fixture owner');
    const subject='scope-subject',worker='dot';
    const first=store.claim(payload.request_id,'fixture-worker',subject,4);
    const x1={...ctx,claim_id:first.claim_id,epoch:first.epoch,subject,worker};
    let status=task(Q),sends=0;
    const adapter=bindStoreA2aWorker({store,route:{id:'approved',worker,qualified:true,reconcileQualified:true},now:()=>1000,
      authorizeDestination:a=>a.destination_id==='approved',
      reconcileOperation:async input=>({operation_id:input.operation_id,task:task(Q)}),
      client:{async sendMessage(){sends++;if(sends===1)return {task:status};throw Error('lost reply');},async getTask(){return status;}}});
    await adapter.offer(x1,'offer','One inert authorized assignment');
    status=task(I,{status:{state:I,message:{messageId:'question-fixture',parts:[part('What is approved?')]}}});
    const q=await adapter.inspect(x1);
    store.owner(payload.request_id,'fixture owner');
    store.answerQuestion(payload.request_id,q.question_id,'fixture answer');
    const lost=await adapter.answer(x1,'answer-command',q.question_id,'fixture answer');
    assert.equal(lost.state,'acceptance_unresolved');
    store.releaseWorkerClaim(payload.request_id,first.claim_id,first.epoch,'reclaim fixture',{subject,worker});
    const second=store.claim(payload.request_id,'fixture-worker',subject,4);
    assert.notEqual(second.claim_id,first.claim_id);
    const x2={...ctx,claim_id:second.claim_id,epoch:second.epoch,subject,worker};
    assert.equal((await adapter.recover(x2,lost.operation_id)).state,'accepted');
    assert.ok(!store.questions(payload.request_id).find(item=>item.question_id===q.question_id).consumed_at,'the Store did not consume the earlier grant\'s question');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM outbound_a2a_consumed').get().n,0,'so the consumed ledger stays unmarked');
    assert.equal(sends,2,'recovery sends nothing more');
  } finally {store.db.close();rmSync(tmp,{recursive:true,force:true});}
});

// R-11b fourth follow-up: an answer recorded before answers carried their message is never sent twice.
const legacyScope=(c,questionId)=>createHash('sha256').update(JSON.stringify(['approved',c.request_id,'answer',questionId])).digest('hex');
// Rewrite this request's answer the way an older bridge stored it: no message, question scope.
const toLegacyAnswer=(db,c,questionId)=>assert.equal(db.prepare("UPDATE outbound_a2a_operations SET message_id=NULL,scope_key=? WHERE kind='answer' AND question_id=?")
  .run(legacyScope(c,questionId),questionId).changes,1);
const answerRows=db=>db.prepare("SELECT question_id,message_id FROM outbound_a2a_operations WHERE kind='answer'").all().map(r=>({...r}));
test('legacy answer: the message it answered is learned at start-up, so a lagging remote gets no second answer',async()=>{
  const h=reclaimHarness();
  try{
    await h.adapter.offer(ctx,'offer','inert work');
    h.remote=asking('m1');
    const q1=await h.adapter.inspect(ctx);
    assert.equal((await h.adapter.answer(ctx,'answer',q1.question_id,'response')).state,'accepted');
    toLegacyAnswer(h.db,ctx,q1.question_id);
    // The bridge restarts while the legacy answer's inputs link still exists.
    h.adapter=h.make();
    h.remote=asking('m2');
    const q2=await h.adapter.inspect(ctx);
    assert.notEqual(q2.question_id,q1.question_id);
    const other=reclaimed(1);
    h.remote=asking('m1');
    const shown=await h.adapter.inspect(other);
    assert.equal(shown.question_id,q1.question_id,'the reclaim shows the question already answered');
    assert.deepEqual(h.questions,[q1.question_id,q2.question_id],'no new question is asked for m1');
    const again=await h.adapter.answer(other,'answer-again',shown.question_id,'response');
    assert.deepEqual([again.state,again.replayed],['accepted',true]);
    assert.equal(h.sends,2,'one offer and exactly one answer to m1 reach the remote');
    assert.deepEqual(answerRows(h.db),[{question_id:q1.question_id,message_id:'m1'}]);
  }finally{h.db.close();}
});
test('legacy answer: when the message it answered was already lost, no new question is asked and nothing is sent',async()=>{
  const h=reclaimHarness();
  try{
    await h.adapter.offer(ctx,'offer','inert work');
    h.remote=asking('m1');
    const q1=await h.adapter.inspect(ctx);
    assert.equal((await h.adapter.answer(ctx,'answer',q1.question_id,'response')).state,'accepted');
    h.remote=asking('m2');
    const q2=await h.adapter.inspect(ctx);
    // A later question replaced the inputs link before the bridge restarted.
    toLegacyAnswer(h.db,ctx,q1.question_id);
    h.adapter=h.make();
    h.remote=asking('m1');
    const shown=await h.adapter.inspect(reclaimed(1));
    assert.equal(shown.state,'acceptance_unresolved','the job waits instead of risking a second answer');
    assert.equal(shown.question_id,undefined);
    assert.deepEqual(h.questions,[q1.question_id,q2.question_id],'no new question is asked');
    assert.equal(h.sends,2,'no second answer reaches the remote');
  }finally{h.db.close();}
});
test('legacy answer: starting adapters again, or two at once on one database, does not throw and keeps one row per answer',()=>{
  const db=new DatabaseSync(':memory:');
  const make=on=>createA2aWorkerAdapter({db:on,route:{id:'approved',qualified:true},now:()=>1000,authorize:()=>true,
    client:{},question(){},finish(){}});
  try{
    // A database written before answers carried their message.
    db.exec(`CREATE TABLE outbound_a2a_operations(op_id TEXT PRIMARY KEY,binding TEXT NOT NULL,kind TEXT NOT NULL,scope_key TEXT NOT NULL UNIQUE,
        intent_hash TEXT NOT NULL,status TEXT NOT NULL,task_id TEXT,context_id TEXT,question_id TEXT);
      CREATE TABLE outbound_a2a_bindings(binding TEXT PRIMARY KEY,task_id TEXT NOT NULL,context_id TEXT NOT NULL,finish_receipt TEXT);
      CREATE TABLE outbound_a2a_inputs(binding TEXT PRIMARY KEY,question_id TEXT NOT NULL,message_id TEXT NOT NULL);`);
    const b=bindingOf(ctx);
    db.prepare('INSERT INTO outbound_a2a_bindings(binding,task_id,context_id) VALUES(?,?,?)').run(b,'remote-job','remote-context');
    db.prepare('INSERT INTO outbound_a2a_inputs VALUES(?,?,?)').run(b,'q-legacy','m1');
    db.prepare("INSERT INTO outbound_a2a_operations VALUES('dln_legacy',?,'answer',?,'intent','bound','remote-job','remote-context','q-legacy')").run(b,legacyScope(ctx,'q-legacy'));
    // A second adapter starts and finishes while the first one is between
    // finding the column missing and adding it.
    const racing=new Proxy(db,{get(target,key){
      if(key==='exec')return sql=>{if(/^\s*ALTER TABLE/.test(sql))make(db);return target.exec(sql);};
      const value=target[key];return typeof value==='function'?value.bind(target):value;}});
    make(racing);
    make(db);
    assert.deepEqual(answerRows(db),[{question_id:'q-legacy',message_id:'m1'}]);
  }finally{db.close();}
});
