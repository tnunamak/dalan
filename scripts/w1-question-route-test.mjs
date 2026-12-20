import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { Store } from '../src/store.mjs';
import { isRequesterResultChecking } from '../src/requester-result-view.mjs';
import { handleQuestions, recoverAnswers } from '../integrations/t3/questions.mjs';
import { journalPath, readJournal, prepare } from '../src/answer-journal.mjs';
import { answerReceiptProof } from '../src/answer-owner-receipt.mjs';

const root=fs.mkdtempSync(path.join(os.homedir(),'.tmp','w1-'));
const file=path.join(root,'store.db'),receiptsDir=path.join(root,'answers');
const id='w1-question-job',token='fixture-owner',subject='fixture-worker';
const now=1800000000000;
let store;
const open=()=>new Store(file,{now:()=>now});
try {
  store=open();
  const assignment={schema_version:1,request_id:id,brief:'Choose a format',inputs:[],expected_output:'format',execution_scope:'read-only',
    protocol:{profile:'job-v0',source:'fixture',scope:'fixture',policy:'fixture',destination:'owner-inbox',retain_until_ms:now+86400000}};
  store.submit(assignment,{mode:'none'},null,token,false,null,'normal',null,assignment,null,'dot','worker');
  const context=key=>({key,revision:store.protocolRevision(id)});
  const claim=store.claim(id,'fixture',subject,10,null,'dot','acquire',1000,context('claim'));
  const askContext={...context('ask'),epoch:claim.epoch};
  const asked=()=>store.askQuestion(id,claim.claim_id,'Q','JSON or text?',subject,'dot',askContext);
  const askedReceipt=asked();assert.deepEqual(asked(),askedReceipt);
  const facts=store.protocolFacts(id).filter(x=>x.type==='questioned');
  assert.equal(facts.length,1,'one question event per keyed ask');
  assert.equal(facts[0].details.question_id,'Q');
  assert.equal(store.db.prepare("SELECT request_id FROM protocol_events WHERE event_type='questioned'").get().request_id,id);
  store.db.close();store=open();
  assert.equal(store.questions(id)[0].answer,null,'pending question survives restart');
  let elicitations=0,posts=0,receipt;
  const envelopes=[];
  const options=()=>({sessionId:'fixture-session',ctl:{pending:{rid:id}},notice:{},receiptsDir,say:async()=>{},
    elicit:async()=>{elicitations++;return {action:'accept',content:{answer:'JSON'}};},
    readRow:async()=>({status:store.get(id).status,claim,protocol_revision:store.protocolRevision(id)}),
    call:async(route,job,opts)=>{
      if(route.startsWith('/questions')) return {questions:store.questions(job)};
      assert.equal(route,'/answer');posts++;
      const saved=readJournal(journalPath(receiptsDir,id,'Q'),id,'Q');
      assert.equal(saved.state,'prepared','answer attempt is durable before network send');
      const body=opts.payload;envelopes.push(body);
      receipt=store.answerQuestion(job,body.question_id,body.text,{key:body.command_key,revision:body.expected_revision},token);
      throw Object.assign(new Error('reply lost'),{kind:'transport'});
    }});
  await assert.rejects(handleQuestions(options()),/reply lost/);
  assert.equal(posts,3);assert.equal(elicitations,1);
  const originalReceipt=receipt;
  store.consumeAnswer(id,claim.claim_id,'Q',subject,'dot',{...context('consume'),epoch:claim.epoch});
  const revision=store.protocolRevision(id);
  assert(revision>originalReceipt.revision,'worker advances revision before recovery');
  store.db.close();store=open();
  const resumed=options();resumed.call=async(route,job,opts)=>{
    if(route.startsWith('/questions'))return {questions:store.questions(job)};
    posts++;envelopes.push(opts.payload);
    receipt=store.answerQuestion(job,opts.payload.question_id,opts.payload.text,{key:opts.payload.command_key,revision:opts.payload.expected_revision},token);
    return {...receipt,answer_receipt:answerReceiptProof(opts.payload)};
  };
  await recoverAnswers(resumed);
  assert.equal(readJournal(journalPath(receiptsDir,id,'Q'),id,'Q').state,'committed','restart must reconcile the saved attempt even when the question is already answered');
  assert.equal(elicitations,1,'saved answer never elicits again');
  assert.equal(posts,4,'recovery replays the original envelope once');
  assert.deepEqual(receipt,originalReceipt);
  assert(envelopes.every(body=>JSON.stringify(body)===JSON.stringify(envelopes[0])));
  assert.equal(store.protocolRevision(id),revision,'receipt replay does not mutate work');
  assert.equal(store.protocolFacts(id).filter(x=>x.type==='answered').length,1);
  assert.throws(()=>store.answerQuestion(id,'Q','other',context('other-answer'),token),/ALREADY_ANSWERED/);
  // A saved answer whose first send never happened is also recovered without elicitation.
  store.askQuestion(id,claim.claim_id,'B','Second format?',subject,'dot',{...context('ask-B'),epoch:claim.epoch});
  await prepare(id,'B','JSON',{receiptsDir,readRevision:async()=>store.protocolRevision(id)});
  store.db.close();store=open();
  await recoverAnswers(resumed);
  assert.equal(store.questions(id).find(q=>q.question_id==='B').answer,'JSON');
  assert.equal(elicitations,1,'prepared but unsent answer resumes without a second decision');
  store.askQuestion(id,claim.claim_id,'H','Grant permission?',subject,'dot',{...context('ask-H'),epoch:claim.epoch},null,'tool_permission');
  await handleQuestions(resumed);
  assert.equal(elicitations,1,'human-only request never elicits to the agent');
  assert.equal(store.questions(id).find(q=>q.question_id==='H').answer,null);
  store.askQuestion(id,claim.claim_id,'D','Decline fixture?',subject,'dot',{...context('ask-D'),epoch:claim.epoch});
  resumed.elicit=async()=>({action:'decline'});
  await handleQuestions(resumed);
  assert.equal(store.questions(id).find(q=>q.question_id==='D').answer,null,'decline leaves the native question open');
  // Drive the adapter's own loop unchanged, with an isolated Store/transport.
  // A handler may return normally with a saved answer whose receipt was lost.
  store.askQuestion(id,claim.claim_id,'M','Mid-turn fixture?',subject,'dot',{...context('ask-M'),epoch:claim.epoch});
  const source=fs.readFileSync(new URL('../bin/dot-acp-agent.mjs',import.meta.url),'utf8');
  const first=source.indexOf('async function waitLoop('), last=source.indexOf('\n}\n',first);
  assert.ok(first>=0&&last>first,'find the adapter wait loop');
  const midPath=journalPath(receiptsDir,id,'M'), sent=[];
  const answerCall=loseReply=>async(route,job,opts)=>{
    if(route.startsWith('/questions'))return {questions:store.questions(job)};
    assert.equal(route,'/answer');
    const body=opts.payload;sent.push(body);
    const result=store.answerQuestion(job,body.question_id,body.text,{key:body.command_key,revision:body.expected_revision},token);
    if(loseReply)throw Object.assign(new Error('mid-turn reply lost'),{kind:'transport'});
    return {...result,answer_receipt:answerReceiptProof(body)};
  };
  let waits=0;
  const ctl={pending:{rid:id},abort:new AbortController()};
  const waitLoop=runInNewContext(`(${source.slice(first,last+2)})`,{
    path,P:{stateDir:root},HEARTBEAT_MS:1,sleep:async()=>{},relayProgress:async()=>{},
    safeRequesterAdvice:()=>[],isRequesterResultChecking,readRowOrThrow:async()=>({}),resultText:async()=> 'done',takeIn:async()=>null,trackBuild:()=>{},publishPending:()=>{},
    recoverAnswers:async()=>recoverAnswers({...resumed,ctl,call:answerCall(false)}),
    handleQuestions:async()=>{
      await prepare(id,'M','JSON',{receiptsDir,readRevision:async()=>store.protocolRevision(id)});
      try { await recoverAnswers({...resumed,ctl,call:answerCall(true)}); }
      catch(error) { assert.match(error.message,/mid-turn reply lost/); }
      assert.equal(readJournal(midPath,id,'M').state,'prepared','the mid-turn reply was not recorded');
    },
    call:async route=>{
      assert.match(route,/^\/wait\?/);
      if(++waits===1)return {status:'question'};
      assert.equal(readJournal(midPath,id,'M').state,'committed','reconcile before the next wait');
      return {status:'finished'};
    },
    acp:{RequestError:class extends Error{}},Refusal:class extends Error{},
    transient:()=>false,refuse:message=>new Error(message),
  });
  assert.equal((await waitLoop({},ctl,async()=>{},{})).text,'done');
  assert.equal(waits,2);
  assert.ok(sent.length>=2,'lost reply needs an exact envelope replay');
  assert.ok(sent.every(body=>JSON.stringify(body)===JSON.stringify(sent[0])));
  assert.equal(store.protocolFacts(id).filter(x=>x.type==='answered'&&x.details.question_id==='M').length,1);
  console.log('PASS keyed question event, pending restart, saved-before-send, lost receipt, adapter restart and answer-once');
} finally {store?.db.close();fs.rmSync(root,{recursive:true,force:true});}
