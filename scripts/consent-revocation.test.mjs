import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../src/store.mjs';
import {createTaskRoute} from '../src/mcp-tasks.mjs';
import {buildInbox} from '../src/inbox.mjs';
import {ownerToken} from '../src/owner-capability.mjs';
import {defaultPath,ownerReceiptFile} from '../src/paths.mjs';

test('consent stays in the exact owner inbox and outside managed model input even with opt-in',async t=>{
  const home=mkdtempSync(join(tmpdir(),'consent-owner-fixture-')), previous=process.env.DALAN_HOME;
  process.env.DALAN_HOME=home;
  const now=Date.now(), store=new Store(':memory:',{now:()=>now});
  t.after(()=>{store.db.close();if(previous===undefined)delete process.env.DALAN_HOME;else process.env.DALAN_HOME=previous;
    rmSync(home,{recursive:true,force:true});});
  const token='inert fixture owner', id='req_consent_fixture', q='consent-q', answer='Inert response';
  const a={request_id:id,schema_version:1,brief:'Consent fixture',inputs:[],execution_scope:'read-only',expected_output:'inert report'};
  store.submit(a,{mode:'none'},null,token);
  const claim=store.claim(id,'fixture','local-principal',20);
  store.setModelClarificationOptIn(true);
  store.askQuestion(id,claim.claim_id,q,'Inert human decision','local-principal','dot',null,null,'human_decision');
  const dir=defaultPath(home,'.local/share/dot-bridge/receipts');
  mkdirSync(dir,{recursive:true,mode:0o700});
  writeFileSync(ownerReceiptFile(dir,id),JSON.stringify({request_id:id,token}),{mode:0o600});
  const taskId=`${id}.${ownerToken(token,`mcp-task:${id}`).slice(0,32)}`;
  const ownerInbox=cap=>{ store.owner(id,cap);return buildInbox([{request_id:id,status:'claimed',inbox:store.ownerInbox(id)}],'fixture'); };
  assert.equal(ownerInbox(token).items[0].group,'question');
  assert.match(ownerInbox(token).items[0].text,/Inert human decision/);
  assert.throws(()=>ownerInbox('unrelated fixture'));
  let authorized=true, revokeAtQuestionRead=false;
  const route=createTaskRoute({
    readJob:async()=>authorized?{value:store.get(id)}:{isError:true,value:{code:'owner_access_unavailable'}},
    readQuestions:async()=>{
      const questions=store.questions(id);
      await Promise.resolve();
      if(revokeAtQuestionRead) authorized=false;
      return {value:{questions,bridge_time:now}};
    },
    answer:()=>assert.fail('human consent cannot call the model answer capability'),
    decline:()=>assert.fail('human consent cannot call the model decline capability'),
  });
  const got=await route.request('tasks/get',{taskId},{elicitation:{form:{}}});
  assert.equal(got.inputRequests,undefined);
  assert.doesNotMatch(got.statusMessage,/Inert human decision/);
  await route.request('tasks/update',{taskId,inputResponses:{[q]:{action:'accept',content:{answer}}}},{elicitation:{form:{}}});
  assert.equal(store.questions(id)[0].answer,null);
  const model={answered_by:'model',authority:{request_id:id,question_id:q,epoch:claim.epoch,
    answer_digest:createHash('sha256').update(answer).digest('hex')}};
  for(const authority of ['owner','operator']) assert.throws(()=>store.answerQuestion(id,q,answer,{key:undefined},token,authority,model),/reserved for a human/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM w2_clarify_answers').get().n,0);
  revokeAtQuestionRead=true;
  await assert.rejects(()=>route.request('tasks/get',{taskId},{elicitation:{form:{}}}),/Unknown Dalan task/);
  assert.equal(store.questions(id)[0].answer,null);
  assert.equal(store.answerQuestion(id,q,answer,{key:undefined},token,'operator').answered,true,'unmarked authorized operator still answers');
});
