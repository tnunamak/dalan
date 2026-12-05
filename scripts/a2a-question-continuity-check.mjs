import assert from 'node:assert/strict';
import {TaskState} from '@a2a-js/sdk';
import {bindStoreA2aWorker} from '../src/a2a-worker-adapter.mjs';
import {Store} from '../src/store.mjs';
import {parseWorkers} from '../src/workers.mjs';

const worker='fixture-peer',subject='fixture-holder',owner='fixture-owner';
const profile=parseWorkers({default_execution:'worker',workers:{[worker]:{}}},{builtin:true});
const store=new Store(':memory:',{workers:profile,now:()=>1000});
const t=(state,extra={})=>({id:'task-original',contextId:'context-original',status:{state},...extra});
const part=value=>({content:{$case:'text',value}});
let remote=t(TaskState.TASK_STATE_SUBMITTED), offers=0, answers=0;
try{
  const assignment={schema_version:1,request_id:'fixture_a2a_question',brief:'Ask one inert question.',inputs:[],
    expected_output:'One exact synthetic result.',execution_scope:'read-only'};
  const id=assignment.request_id;
  store.submit(assignment,{mode:'none'},null,owner,false,null,'normal',null,assignment,null,worker,'worker');
  const grant=store.claim(id,'fixture-native',subject,4,null,worker);
  const ctx={request_id:id,claim_id:grant.claim_id,epoch:grant.epoch,worker,subject,destination_id:'fixture-route',deadline_ms:30000};
  const adapter=bindStoreA2aWorker({store,route:{id:ctx.destination_id,worker,qualified:true},now:()=>1000,
    authorizeDestination:x=>x.destination_id===ctx.destination_id,client:{
      async sendMessage({message}){
        if(!message.taskId) offers++;
        else {
          answers++;
          assert.deepEqual([message.taskId,message.contextId],['task-original','context-original']);
          assert.equal(message.parts[0].content.value,'Only the authorized answer.');
        }
        return {task:remote};
      },
      async getTask({id}){assert.equal(id,'task-original');return remote;}
    }});
  const accepted=await adapter.offer(ctx,'offer-original',assignment.brief);
  remote=t(TaskState.TASK_STATE_INPUT_REQUIRED,{status:{state:TaskState.TASK_STATE_INPUT_REQUIRED,
    message:{messageId:'peer-question',parts:[part('Question for the owner?')]}}});
  const partial=await adapter.inspect(ctx);
  assert.equal(partial.state,'input_required');
  assert.equal(store.get(id).report,null);
  const question=store.questions(id)[0];
  assert.equal(question.question_id,partial.question_id);assert.equal(question.epoch,grant.epoch);
  assert.equal(question.claim_id,grant.claim_id);
  assert.throws(()=>store.owner(id,'another-owner'));
  await assert.rejects(adapter.answer(ctx,'answer-once',partial.question_id,'Only the authorized answer.'),/mismatch/);
  assert.equal(answers,0);
  store.owner(id,owner);
  store.answerQuestion(id,partial.question_id,'Only the authorized answer.');
  const answered=await adapter.answer(ctx,'answer-once',partial.question_id,'Only the authorized answer.');
  assert.equal(answered.task_id,accepted.task_id);assert.equal(answered.context_id,accepted.context_id);
  assert.equal((await adapter.answer(ctx,'answer-once',partial.question_id,'Only the authorized answer.')).replayed,true);
  assert.equal(answers,1);assert.ok(store.questions(id)[0].consumed_at);
  remote=t(TaskState.TASK_STATE_COMPLETED,{contextId:'different-context',artifacts:[{parts:[part('Not the original.')]}]});
  await assert.rejects(adapter.inspect(ctx),{code:'a2a_task_binding_conflict'});
  assert.equal(store.get(id).report,null);
  const exact='The original peer answered.\r\n';
  remote=t(TaskState.TASK_STATE_COMPLETED,{artifacts:[{parts:[part(exact)]}]});
  const result=await adapter.inspect(ctx);
  const sealed=store.get(id).report;
  assert.equal(result.receipt_id,sealed.receipt_id);assert.equal(sealed.result,exact);
  assert.equal(sealed.request_id,id);assert.equal(offers,1);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM assignments').get().n,1);
  console.log('PASS original question binding, one authorized answer, and original terminal receipt');
}finally{store.db.close();}
