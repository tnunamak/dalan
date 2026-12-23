// W2b-19 and W2b-58. v3 W2.3: "Ordinary model clarification only if opted in and budgeted with exact auto-effect authority."
// v3 SOUND P3-3/P3-4: two distinct clarifications per rooted chain; inbox and terminal outcomes are not spend-gated.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store,loadRedeliveryLimits} from '../src/store.mjs';
import {assertModelAnswer} from '../src/w2-clarify-authority.mjs';

const owner='synthetic-owner';
const sha=text=>createHash('sha256').update(text).digest('hex');
const payload=id=>({schema_version:1,request_id:id,brief:'Synthetic fixture',inputs:[],execution_scope:'read-only'});
function submit(store,id,{revises=null,follows=null}={}){
  const p=payload(id);
  return store.submit(p,{mode:'none'},null,owner,false,null,'normal',null,p,null,undefined,null,
    'host',null,null,null,null,null,null,null,null,revises,follows);
}
function resume(store,id,claimId,questionId){
  const epoch=store.db.prepare('SELECT epoch FROM claims WHERE request_id=?').get(id).epoch;
  store.releaseWorkerClaim(id,claimId,epoch);
  const next=store.claim(id,'fixture-worker','local-principal',8).claim_id;
  store.consumeAnswer(id,next,questionId);
  return next;
}
const fresh=t=>{ const store=new Store(':memory:'); t.after(()=>store.db.close()); return store; };
const asked=(store,id,qid,text='Which fixture option?')=>{
  submit(store,id);
  const claim=store.claim(id,'fixture-worker','local-principal',8).claim_id;
  store.askQuestion(id,claim,qid,text);
  return claim;
};
// What the requester tool sends for a model answer: the marker and the exact authority.
const model=(store,id,qid,text,over={})=>({answered_by:'model',authority:{request_id:id,question_id:qid,
  epoch:store.db.prepare('SELECT epoch FROM job_questions WHERE request_id=? AND question_id=?').get(id,qid).epoch,answer_digest:sha(text),...over}});
const modelAnswer=(store,id,qid,text,over)=>store.answerQuestion(id,qid,text,{key:undefined},null,'owner',model(store,id,qid,text,over));
const rows=store=>store.db.prepare('SELECT * FROM w2_clarify_answers').all();
const open=(store)=>store.setModelClarificationOptIn(true);

test('W2b-19: a model answer without the owner opt-in is refused and writes nothing',t=>{
  const store=fresh(t);
  asked(store,'req_c_a','q1');
  assert.throws(()=>modelAnswer(store,'req_c_a','q1','Option A'),{code:'model_answer_not_opted_in'});
  assert.deepEqual(rows(store),[]);
  assert.equal(store.questions('req_c_a')[0].answered_at,null,'the question stays parked');
  // the owner (human) still answers with the opt-in off
  assert.equal(store.answerQuestion('req_c_a','q1','Option A',{key:undefined},null,'owner').answered,true);
  assert.deepEqual(rows(store),[]);
});

test('W2b-19: with opt-in and budget a model answer is accepted once and a replay is idempotent',t=>{
  const store=fresh(t);
  asked(store,'req_c_b','q1');
  open(store);
  const first=modelAnswer(store,'req_c_b','q1','Option B');
  assert.equal(first.answered,true);
  assert.equal(rows(store).length,1);
  assert.deepEqual(modelAnswer(store,'req_c_b','q1','Option B').answered,true);
  assert.equal(rows(store).length,1,'a replay does not charge twice');
});

test('W2b-19: the authority must name this request, question, epoch and answer digest',t=>{
  const store=fresh(t);
  asked(store,'req_c_c','q1');
  open(store);
  for(const over of [{request_id:'req_other'},{question_id:'q9'},{epoch:99},{answer_digest:sha('different')}])
    assert.throws(()=>modelAnswer(store,'req_c_c','q1','Option C',over),{code:'model_answer_authority_mismatch'},JSON.stringify(over));
  assert.throws(()=>store.answerQuestion('req_c_c','q1','Option C',{key:undefined},null,'owner',{answered_by:'model'}),{code:'model_answer_authority_mismatch'});
  assert.deepEqual(rows(store),[]);
  assert.equal(store.questions('req_c_c')[0].answered_at,null);
});

function chainTo(store,id,prior,prevClaim,prevQ){
  const n=resume(store,prior,prevClaim,prevQ);
  store.finish(prior,n,'completed','Done','Result');
  submit(store,id,{follows:{prior_id:prior,prior_token:owner}});
  return store.claim(id,'fixture-worker','local-principal',8).claim_id;
}

test('W2b-19: an exhausted model budget is refused, and the cap stops a third clarification',t=>{
  const store=fresh(t);
  open(store);
  const c1=asked(store,'req_c_d1','q1');
  modelAnswer(store,'req_c_d1','q1','one');
  const c2=chainTo(store,'req_c_d2','req_c_d1',c1,'q1');
  // fw-W2-2: a reused id on a later job is a new clarification, so the second one gets its own id here
  store.askQuestion('req_c_d2',c2,'q2','A second clarification?');
  modelAnswer(store,'req_c_d2','q2','two');
  assert.equal(rows(store).length,2,'two effects reserved on one rooted chain');
  const c3=chainTo(store,'req_c_d3','req_c_d2',c2,'q2');
  // the question cap (two per rooted chain) now stops a third clarification before any model answer is needed
  assert.throws(()=>store.askQuestion('req_c_d3',c3,'q3','A third clarification?'),{code:'question_limit_reached'});
  // the model budget is the second guard on the same cap: a model answer with no budget left is refused and writes nothing
  const root=store.clarificationChain('req_c_d3').root;
  const exact={request_id:'req_c_d3',question_id:'q3',epoch:1,answer_digest:sha('three')};
  assert.throws(()=>assertModelAnswer(store.db,{requestId:'req_c_d3',question:{question_id:'q3',epoch:1},rootId:root,digest:sha('three'),authority:exact}),
    {code:'model_answer_budget_exhausted'});
  assert.equal(rows(store).length,2);
});

test('the owner can change how many clarifications one chain of jobs may use',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'question-limit-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const read=value=>{const file=path.join(dir,'limits.json');fs.writeFileSync(file,JSON.stringify(value),{mode:0o600});return loadRedeliveryLimits(file);};
  assert.equal(Object.hasOwn(read({}),'questionLimit'),false,'nothing changes for an owner who sets nothing');
  for(const bad of [0,-1,1.5,'3',1001,true,{}]) assert.throws(()=>read({question_limit:bad}),/invalid question_limit/,JSON.stringify(bad));
  const store=fresh(t);
  store.limits={...store.limits,questionLimit:read({question_limit:3}).questionLimit};
  open(store);
  let claim=asked(store,'req_lim_1','q1');
  modelAnswer(store,'req_lim_1','q1','one');
  for(const n of [2,3]) {
    claim=chainTo(store,`req_lim_${n}`,`req_lim_${n-1}`,claim,`q${n-1}`);
    store.askQuestion(`req_lim_${n}`,claim,`q${n}`,'One more?');
    modelAnswer(store,`req_lim_${n}`,`q${n}`,`answer ${n}`);
  }
  assert.deepEqual(store.questionLimit('req_lim_3'),{limit:3,used:3,remaining:0});
  claim=chainTo(store,'req_lim_4','req_lim_3',claim,'q3');
  assert.throws(()=>store.askQuestion('req_lim_4',claim,'q4','A fourth?'),error=>error.code==='question_limit_reached'&&/used its 3 clarifications \(limit 3, used 3, remaining 0\)/.test(error.message)&&error.question_limit.limit===3);
});

test('W2b-58: the cap counts distinct clarifications per rooted chain; terminal delivery is not gated',t=>{
  const store=fresh(t);
  const c1=asked(store,'req_c_e1','q1');
  store.answerQuestion('req_c_e1','q1','a1',{key:undefined},null,'owner');
  const c2=chainTo(store,'req_c_e2','req_c_e1',c1,'q1');
  // fw-W2-2: the same id asked again on the next job is a new clarification (counted by job and question), not a replay
  assert.equal(store.askQuestion('req_c_e2',c2,'q1','Which fixture option?').duplicate??false,false);
  assert.equal(store.questionLimit('req_c_e2').used,2);
  store.answerQuestion('req_c_e2','q1','a1',{key:undefined},null,'owner');
  const c3=chainTo(store,'req_c_e3','req_c_e2',c2,'q1');
  assert.throws(()=>store.askQuestion('req_c_e3',c3,'q2','Another?'),{code:'question_limit_reached'});
  assert.equal(store.questionLimit('req_c_e3').used,2);
  // terminal delivery is not gated by the cap
  store.finish('req_c_e3',c3,'completed','Done','Final result');
  assert.equal(store.db.prepare("SELECT status FROM assignments WHERE request_id='req_c_e3'").get().status,'finished');
});

test('V2-85: the advertised limit is the refusal count, shared across a rooted chain',t=>{
  const store=fresh(t);
  const c1=asked(store,'req_c_f1','q1');
  assert.deepEqual(store.questionLimit('req_c_f1'),{limit:2,used:1,remaining:1});
  store.answerQuestion('req_c_f1','q1','a',{key:undefined},null,'owner');
  const c2=chainTo(store,'req_c_f2','req_c_f1',c1,'q1');
  assert.deepEqual(store.questionLimit('req_c_f2'),{limit:2,used:1,remaining:1},'a follow-up shares the root count');
  store.askQuestion('req_c_f2',c2,'q2','Second?');
  assert.deepEqual(store.questionLimit('req_c_f1'),{limit:2,used:2,remaining:0});
  store.answerQuestion('req_c_f2','q2','b',{key:undefined},null,'owner');
  const c3=chainTo(store,'req_c_f3','req_c_f2',c2,'q2');
  assert.throws(()=>store.askQuestion('req_c_f3',c3,'q3','Third?'),e=>e.code==='question_limit_reached'&&e.question_limit.remaining===0&&e.question_limit.limit===2&&e.question_limit.used===2);
  assert.equal(store.advertisedQuestionLimit('req_c_f3').remaining,0);
});

test('model-answer readback falls back to owner scope when no subagent binding exists',t=>{
  const store=fresh(t);
  asked(store,'req_c_unbound','q1');
  const handle='sg_'+'u'.repeat(26);
  const view=store.continuingModelAnswerReadback('req_c_unbound',owner,handle,'q1');
  assert.equal(view.model_answer_replay,1);
  assert.equal(view.subagent_id,handle);
  assert.equal(view.state,'parked');
  assert.throws(()=>store.continuingModelAnswerReadback('req_c_unbound','wrong-owner',handle,'q1'),
    /invalid owner capability|scope unavailable/);
  // A binding to a different handle is still out of scope.
  store.db.prepare('INSERT INTO continuing_subagents(subagent_id,owner_hash,target_worker) VALUES(?,?,?)')
    .run('sg_'+'v'.repeat(26),'fixture-hash','dot');
  store.db.prepare('INSERT INTO continuing_subagent_jobs(request_id,subagent_id) VALUES(?,?)')
    .run('req_c_unbound','sg_'+'v'.repeat(26));
  assert.throws(()=>store.continuingModelAnswerReadback('req_c_unbound',owner,handle,'q1'),
    /continuing question scope unavailable/);
  assert.equal(store.continuingModelAnswerReadback('req_c_unbound',owner,'sg_'+'v'.repeat(26),'q1').subagent_id,'sg_'+'v'.repeat(26));
});
