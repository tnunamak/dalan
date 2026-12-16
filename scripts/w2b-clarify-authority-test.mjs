// W2b-19 and W2b-58. v3 W2.3: "Ordinary model clarification only if opted in and budgeted with exact auto-effect authority."
// v3 SOUND P3-3/P3-4: two distinct clarifications per rooted chain; inbox and terminal outcomes are not spend-gated.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {Store} from '../src/store.mjs';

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
// W2b-72: a person-proven answer, as the server passes `dalan answer --human` (the operator key and a terminal confirmation).
const human=(store,id,qid,text)=>store.answerQuestion(id,qid,text,{key:undefined},null,'operator',{answered_by:'human'});

test('W2b-19: a model answer without the owner opt-in is refused and writes nothing',t=>{
  const store=fresh(t);
  asked(store,'req_c_a','q1');
  assert.throws(()=>modelAnswer(store,'req_c_a','q1','Option A'),{code:'model_answer_not_opted_in'});
  assert.deepEqual(rows(store),[]);
  assert.equal(store.questions('req_c_a')[0].answered_at,null,'the question stays parked');
  // a person-proven answer (W2b-72: dalan answer --human) is still taken with the opt-in off
  assert.equal(human(store,'req_c_a','q1','Option A').answered,true);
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

test('W2b-19: an exhausted model budget is refused and the owner can still answer',t=>{
  const store=fresh(t);
  open(store);
  const c1=asked(store,'req_c_d1','q1');
  modelAnswer(store,'req_c_d1','q1','one');
  const c2=chainTo(store,'req_c_d2','req_c_d1',c1,'q1');
  store.askQuestion('req_c_d2',c2,'q1','Which fixture option?');
  modelAnswer(store,'req_c_d2','q1','two');
  assert.equal(rows(store).length,2,'two effects reserved on one rooted chain');
  const c3=chainTo(store,'req_c_d3','req_c_d2',c2,'q1');
  store.askQuestion('req_c_d3',c3,'q2','A second clarification?');
  assert.throws(()=>modelAnswer(store,'req_c_d3','q2','three'),{code:'model_answer_budget_exhausted'});
  assert.equal(rows(store).length,2);
  assert.equal(store.questions('req_c_d3')[0].answered_at,null,'still parked');
  assert.equal(human(store,'req_c_d3','q2','Owner answer').answered,true);
});

test('W2b-58: the cap counts distinct clarifications per rooted chain; terminal delivery is not gated',t=>{
  const store=fresh(t);
  const c1=asked(store,'req_c_e1','q1');
  human(store,'req_c_e1','q1','a1');
  const c2=chainTo(store,'req_c_e2','req_c_e1',c1,'q1');
  // the same clarification asked again on the next job counts once
  assert.equal(store.askQuestion('req_c_e2',c2,'q1','Which fixture option?').duplicate??false,false);
  assert.equal(store.questionLimit('req_c_e2').used,1);
  human(store,'req_c_e2','q1','a1');
  const c3=chainTo(store,'req_c_e3','req_c_e2',c2,'q1');
  assert.equal(store.askQuestion('req_c_e3',c3,'q2','Another?').recorded,true);
  assert.equal(store.questionLimit('req_c_e3').used,2);
  human(store,'req_c_e3','q2','a2');
  const n3=resume(store,'req_c_e3',c3,'q2');
  store.finish('req_c_e3',n3,'completed','Done','Final result');
  submit(store,'req_c_e4',{follows:{prior_id:'req_c_e3',prior_token:owner}});
  const c4=store.claim('req_c_e4','fixture-worker','local-principal',8).claim_id;
  assert.throws(()=>store.askQuestion('req_c_e4',c4,'q3','A third distinct one?'),{code:'question_limit_reached'});
  // a question already used in the chain is still allowed at the limit
  assert.equal(store.askQuestion('req_c_e4',c4,'q2','Another?').recorded,true);
  // the result still reaches the terminal path
  human(store,'req_c_e4','q2','a2');
  const n4=resume(store,'req_c_e4',c4,'q2');
  store.finish('req_c_e4',n4,'completed','Done','Result 4');
  assert.equal(store.db.prepare("SELECT status FROM assignments WHERE request_id='req_c_e4'").get().status,'finished');
});

test('V2-85: the advertised limit is the refusal count, shared across a rooted chain',t=>{
  const store=fresh(t);
  const c1=asked(store,'req_c_f1','q1');
  assert.deepEqual(store.questionLimit('req_c_f1'),{limit:2,used:1,remaining:1});
  human(store,'req_c_f1','q1','a');
  const c2=chainTo(store,'req_c_f2','req_c_f1',c1,'q1');
  assert.deepEqual(store.questionLimit('req_c_f2'),{limit:2,used:1,remaining:1},'a follow-up shares the root count');
  store.askQuestion('req_c_f2',c2,'q2','Second?');
  assert.deepEqual(store.questionLimit('req_c_f1'),{limit:2,used:2,remaining:0});
  human(store,'req_c_f2','q2','b');
  const c3=chainTo(store,'req_c_f3','req_c_f2',c2,'q2');
  assert.throws(()=>store.askQuestion('req_c_f3',c3,'q3','Third?'),e=>e.code==='question_limit_reached'&&e.question_limit.remaining===0&&e.question_limit.limit===2&&e.question_limit.used===2);
  assert.equal(store.advertisedQuestionLimit('req_c_f3').remaining,0);
});

// W2b-72 (R-06c). v3 W2.3 (v3:476): an ordinary model clarification only if opted in and budgeted; P3-3 (v3:547): two
// clarifications per rooted chain. An answer counts as a model's unless a person at a terminal proved it (`dalan answer --human`).
const epochOf=(store,id,qid)=>store.db.prepare('SELECT epoch FROM job_questions WHERE request_id=? AND question_id=?').get(id,qid).epoch;
// The person seam of src/human-confirmation.mjs, as scripts/human-approval-test.mjs replaces it.
const seam=({tty,typed})=>({shown:[],prompts:[],interactive:()=>tty,show(text){this.shown.push(text);},
  async typed(prompt,expected){this.prompts.push(prompt);return typed===undefined?expected:typed;}});
// What `dalan answer` sends, built by the CLI's own helper; the server passes `body` to the Store as the answer's origin and
// states operator authority only when the operator key header is present.
async function cliAnswer(store,id,qid,text,{asHuman=false,person}={}){
  const {answerMarking}=await import('../src/answer-origin.mjs');
  const marking=await answerMarking({human:asHuman,id,questionId:qid,epoch:epochOf(store,id,qid),text,questionText:'Which fixture option?',
    operatorKey:()=>'fixture-operator-key',seam:person});
  return {marking,result:store.answerQuestion(id,qid,text,{key:undefined},null,marking.headers['x-operator-key']?'operator':'owner',marking.body)};
}

test('W2b-72: an unmarked answer through the owner boundary is a model answer: refused without the opt-in, and without exact authority',t=>{
  const store=fresh(t);
  asked(store,'req_c_g','q1');
  // what `dalan answer` from a shell sent before W2b-72: no marker, the owner capability only
  assert.throws(()=>store.answerQuestion('req_c_g','q1','Option G',{key:undefined},null,'owner'),{code:'model_answer_not_opted_in'});
  // the operator key alone does not prove a person either
  assert.throws(()=>store.answerQuestion('req_c_g','q1','Option G',{key:undefined},null,'operator'),{code:'model_answer_not_opted_in'});
  open(store);
  assert.throws(()=>store.answerQuestion('req_c_g','q1','Option G',{key:undefined},null,'owner'),{code:'model_answer_authority_mismatch'});
  assert.deepEqual(rows(store),[]);
  assert.equal(store.questions('req_c_g')[0].answered_at,null,'the question stays parked for the owner');
});

test('W2b-72: with the opt-in on, `dalan answer` is a model answer and a third clarification in one chain is refused model_answer_budget_exhausted',async t=>{
  const store=fresh(t);
  open(store);
  const c1=asked(store,'req_c_h1','q1');
  const first=await cliAnswer(store,'req_c_h1','q1','one');
  assert.deepEqual(first.marking.body,{answered_by:'model',authority:{request_id:'req_c_h1',question_id:'q1',epoch:epochOf(store,'req_c_h1','q1'),answer_digest:sha('one')}});
  assert.deepEqual(first.marking.headers,{},'no operator key is sent');
  assert.equal(first.result.answered,true);
  const c2=chainTo(store,'req_c_h2','req_c_h1',c1,'q1');
  store.askQuestion('req_c_h2',c2,'q1','Which fixture option?');
  assert.equal((await cliAnswer(store,'req_c_h2','q1','two')).result.answered,true);
  assert.equal(rows(store).length,2,'two effects charged to one rooted chain');
  const c3=chainTo(store,'req_c_h3','req_c_h2',c2,'q1');
  store.askQuestion('req_c_h3',c3,'q2','A second clarification?');
  await assert.rejects(()=>cliAnswer(store,'req_c_h3','q2','three'),{code:'model_answer_budget_exhausted'});
  assert.equal(rows(store).length,2);
  assert.equal(store.questions('req_c_h3')[0].answered_at,null,'still parked for the owner');
});

test('W2b-72: `dalan answer --human` with a terminal confirmation is accepted without the opt-in and is not charged',async t=>{
  const store=fresh(t);
  asked(store,'req_c_i','q1');
  const person=seam({tty:true});
  const {marking,result}=await cliAnswer(store,'req_c_i','q1','Option I',{asHuman:true,person});
  assert.deepEqual(marking.body,{answered_by:'human'});
  assert.deepEqual(marking.headers,{'x-operator-key':'fixture-operator-key'});
  assert.equal(person.prompts.length,1);
  assert.ok(person.prompts[0].includes(sha('Option I').slice(0,6)),'the person types back the answer digest');
  assert.ok(person.shown.join('\n').includes('Option I'),'the answer is shown before the prompt');
  assert.equal(result.answered,true);
  assert.deepEqual(rows(store),[]);
  // a human marker without the operator key is refused before anything is written
  asked(store,'req_c_j','q1');
  assert.throws(()=>store.answerQuestion('req_c_j','q1','Option J',{key:undefined},null,'owner',{answered_by:'human'}),{code:'human_answer_needs_operator'});
  assert.equal(store.questions('req_c_j')[0].answered_at,null);
});

test('W2b-72: `dalan answer --human` from a pipe is refused and nothing is answered',async t=>{
  const store=fresh(t);
  asked(store,'req_c_k','q1');
  const pipe=seam({tty:false});
  await assert.rejects(()=>cliAnswer(store,'req_c_k','q1','Option K',{asHuman:true,person:pipe}),{code:'human_confirmation_required'});
  assert.equal(pipe.prompts.length,0,'no prompt without a terminal');
  await assert.rejects(()=>cliAnswer(store,'req_c_k','q1','Option K',{asHuman:true,person:seam({tty:true,typed:'zzzzzz'})}),{code:'human_confirmation_mismatch'});
  assert.equal(store.questions('req_c_k')[0].answered_at,null);
  assert.deepEqual(rows(store),[]);
});

// W2b-72 review fixes. What the /answer handler passes to the Store for a posted body (src/server.mjs), so a route's envelope is
// judged exactly as the bridge judges it.
const serverAnswer=(store,body,headers={})=>store.answerQuestion(body.id,body.question_id,body.text,{key:body.command_key,revision:body.expected_revision},null,
  headers['x-operator-key']?'operator':'owner',
  body.answered_by==='model'?{answered_by:'model',authority:body.authority}:body.answered_by==='human'?{answered_by:'human'}:undefined);
// The T3 question route of integrations/t3/questions.mjs with an isolated Store as its bridge and a parent that answers `answer`.
async function t3Route(t,store,id,answer='Option T'){
  const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
  const receiptsDir=fs.mkdtempSync(path.join(os.tmpdir(),'w2b72-t3-'));
  t.after(()=>fs.rmSync(receiptsDir,{recursive:true,force:true}));
  const sent=[];
  const claimRow=()=>store.db.prepare('SELECT claim_id,epoch FROM claims WHERE request_id=?').get(id);
  const options={sessionId:'fixture-session',ctl:{pending:{rid:id}},notice:{},receiptsDir,say:async()=>{},
    elicit:async()=>({action:'accept',content:{answer}}),
    readRow:async()=>({status:store.get(id).status,claim:claimRow(),protocol_revision:null}),
    call:async(route,job,opts)=>{
      if(route.startsWith('/questions')) return {questions:store.questions(job)};
      assert.equal(route,'/answer');
      sent.push(opts.payload);
      return serverAnswer(store,opts.payload);
    }};
  return {options,sent,receiptsDir};
}
const exactAuthority=(store,id,qid,text)=>({request_id:id,question_id:qid,epoch:epochOf(store,id,qid),answer_digest:sha(text)});

test('W2b-72 P1-1: the T3 clarification route answers as a model, with exact authority from the live question, and is charged',async t=>{
  const {handleQuestions}=await import('../integrations/t3/questions.mjs');
  const store=fresh(t);
  asked(store,'req_t3_a','q1');
  open(store);
  const {options,sent}=await t3Route(t,store,'req_t3_a');
  await handleQuestions(options);
  assert.equal(sent.length,1);
  assert.equal(sent[0].answered_by,'model');
  assert.deepEqual(sent[0].authority,exactAuthority(store,'req_t3_a','q1','Option T'));
  assert.equal(store.questions('req_t3_a')[0].answer,'Option T');
  assert.equal(rows(store).length,1,'charged to the chain budget');
});

test('W2b-72 P1-1: with the opt-in off the T3 answer is refused, the question stays open and the saved answer is kept',async t=>{
  const {handleQuestions}=await import('../integrations/t3/questions.mjs');
  const {journalPath,readJournal}=await import('../src/answer-journal.mjs');
  const store=fresh(t);
  asked(store,'req_t3_b','q1');
  const {options,sent,receiptsDir}=await t3Route(t,store,'req_t3_b');
  await assert.rejects(()=>handleQuestions(options),{code:'model_answer_not_opted_in'});
  assert.equal(sent[0].answered_by,'model');
  assert.equal(store.questions('req_t3_b')[0].answered_at,null);
  assert.equal(readJournal(journalPath(receiptsDir,'req_t3_b','q1'),'req_t3_b','q1').state,'prepared','not dropped');
});

test('W2b-72 P1-1: an answer the T3 route saved unmarked before this change replays as a model answer with authority from the live question',async t=>{
  const {recoverAnswers}=await import('../integrations/t3/questions.mjs');
  const {prepare,journalPath,readJournal}=await import('../src/answer-journal.mjs');
  const store=fresh(t);
  asked(store,'req_t3_c','q1');
  open(store);
  const {options,sent,receiptsDir}=await t3Route(t,store,'req_t3_c');
  // the journal holds no marking: this is the entry the route saved before W2b-72
  await prepare('req_t3_c','q1','Saved answer',{receiptsDir,readRevision:async()=>null});
  assert.equal(readJournal(journalPath(receiptsDir,'req_t3_c','q1'),'req_t3_c','q1').answered_by,undefined);
  await recoverAnswers(options);
  assert.equal(sent.length,1);
  assert.equal(sent[0].answered_by,'model');
  assert.deepEqual(sent[0].authority,exactAuthority(store,'req_t3_c','q1','Saved answer'));
  assert.equal(store.questions('req_t3_c')[0].answer,'Saved answer');
  assert.equal(readJournal(journalPath(receiptsDir,'req_t3_c','q1'),'req_t3_c','q1').state,'committed');
});

test('W2b-72 P1-1: when the live question cannot be read, a model route sends nothing and says so; a protocol envelope is unchanged',async()=>{
  const {modelAnswerPost}=await import('../src/answer-origin.mjs');
  const posted=[];
  let reads=0;
  const post=modelAnswerPost({id:'req_x',questionId:'q1',readQuestion:async()=>{reads++;return undefined;},post:async body=>{posted.push(body);return {};}});
  await assert.rejects(()=>post({id:'req_x',question_id:'q1',text:'T',command_key:'k'}),e=>e.code==='answer_question_unavailable'&&/stays open/.test(e.message));
  assert.deepEqual(posted,[]);
  const protocol={id:'req_x',question_id:'q1',text:'T',command_key:'k',expected_revision:3};
  await post(protocol);
  assert.equal(JSON.stringify(posted[0]),JSON.stringify(protocol));
  assert.equal(reads,1,'a protocol envelope does not read the question');
});

test('W2b-72 P1-2: a human answer stores the origin it proved; a model answer stores model; audits can count them',async t=>{
  const {HUMAN_ANSWER_PROOF}=await import('../src/w2-clarify-authority.mjs');
  assert.equal(HUMAN_ANSWER_PROOF,'operator_key_and_terminal_confirmation');
  const store=fresh(t);
  asked(store,'req_p_a','q1');
  assert.equal(human(store,'req_p_a','q1','Owner answer').answered,true);
  assert.deepEqual(store.answerOrigin('req_p_a','q1'),{answered_by:'human',proof:HUMAN_ANSWER_PROOF});
  asked(store,'req_p_b','q1');
  open(store);
  modelAnswer(store,'req_p_b','q1','Model answer');
  assert.deepEqual(store.answerOrigin('req_p_b','q1'),{answered_by:'model'});
  asked(store,'req_p_c','q1');
  assert.equal(store.answerOrigin('req_p_c','q1'),null);
  assert.equal(store.db.prepare('SELECT count(*) n FROM w2_human_answers WHERE proof=?').get(HUMAN_ANSWER_PROOF).n,1);
  const {readFileSync}=await import('node:fs');
  const limit='proves the operator key and a terminal; not proof against a local process that holds the operator key';
  for(const file of ['src/cli-help.mjs','src/store.mjs']) assert.ok(readFileSync(new URL('../'+file,import.meta.url),'utf8').includes(limit),file);
});

test('W2b-72 P1-2: no MCP tool, native Tasks route, T3 route or ACP route can send answered_by human',async()=>{
  const {readFileSync}=await import('node:fs');
  const src=file=>readFileSync(new URL('../'+file,import.meta.url),'utf8');
  const humanMark=/answered_by\s*:\s*['"]human['"]|HUMAN_ANSWER_ORIGIN|--human/;
  // dalan_answer and dalan_work_answer (src/mcp-stdio.mjs), the native Tasks route (src/mcp-tasks.mjs), T3 and ACP
  for(const file of ['src/mcp-stdio.mjs','src/mcp-tasks.mjs','integrations/t3/questions.mjs','bin/dot-acp-agent.mjs','src/answer-journal.mjs'])
    assert.doesNotMatch(src(file),humanMark,file);
  const mcp=src('src/mcp-stdio.mjs');
  assert.match(mcp,/runCli\(\['answer', args\.id, args\.question_id, args\.text\]/,'dalan_answer runs `dalan answer` without --human');
  assert.match(mcp,/'\/answer',token,'POST',\{id:work,question_id:args\.question_id,text:args\.text,answered_by:'model',/,'dalan_work_answer sends a model answer');
  assert.doesNotMatch(src('bin/dot-worker.mjs'),/DALAN_ANSWERED_BY/,'the environment cannot turn the CLI human');
  // the native Tasks route answers through dalan_answer, so through `dalan answer` without --human
  assert.match(src('src/mcp-tasks.mjs'),/await answer\(\{ id: requestId, question_id: question\.question_id, text \}\)/);
  assert.match(mcp,/answer: args => callTool\('dalan_answer', args\)/);
  // both parent-agent routes send through the model marking
  for(const file of ['integrations/t3/questions.mjs','bin/dot-acp-agent.mjs']) assert.match(src(file),/post:modelAnswerPost\(/,file);
});

test('W2b-72 P2-1: an identical replay returns its recorded reply before the gates; a new answer still meets them',t=>{
  const store=fresh(t);
  asked(store,'req_r_a','q1');
  open(store);
  const keyed=text=>store.answerQuestion('req_r_a','q1',text,{key:'k1'},null,'owner',model(store,'req_r_a','q1',text));
  assert.equal(keyed('Option R').answered,true);
  store.setModelClarificationOptIn(false);
  // first the recorded receipt, then the gates: the exact keyed replay is returned although the opt-in is now off
  assert.equal(keyed('Option R').answered,true);
  // the held answer: an unkeyed replay and one with no command envelope
  assert.equal(modelAnswer(store,'req_r_a','q1','Option R').answered,true);
  assert.equal(store.answerQuestion('req_r_a','q1','Option R',null,null,'owner',model(store,'req_r_a','q1','Option R')).answered,true);
  assert.equal(rows(store).length,1,'no second charge');
  // a new answer meets the gates first
  assert.throws(()=>modelAnswer(store,'req_r_a','q1','Other words'),{code:'model_answer_not_opted_in'});
});

test('W2b-72 P2-1: a recorded conflict replays as a conflict after the opt-in is turned off',t=>{
  const store=fresh(t);
  asked(store,'req_r_b','q1');
  open(store);
  const keyed=text=>store.answerQuestion('req_r_b','q1',text,{key:'k1'},null,'owner',model(store,'req_r_b','q1',text));
  assert.equal(keyed('First').answered,true);
  assert.equal(keyed('Second').disposition,'conflict');
  store.setModelClarificationOptIn(false);
  assert.equal(keyed('Second').disposition,'conflict');
  assert.equal(store.questions('req_r_b')[0].answer,'First');
});

test('W2b-72 P2-1: the same words from another origin are not an identical replay and meet the gates',t=>{
  const store=fresh(t);
  asked(store,'req_r_c','q1');
  assert.equal(human(store,'req_r_c','q1','Same words').answered,true);
  assert.throws(()=>modelAnswer(store,'req_r_c','q1','Same words'),{code:'model_answer_not_opted_in'});
  assert.equal(human(store,'req_r_c','q1','Same words').answered,true,'the person replaying their own answer is identical');
  assert.deepEqual(rows(store),[]);
});

test('W2b-72 P2-2: `dalan answer` on a protocol job computes no marking and no prompt, so its envelope is the parent\'s byte for byte',async()=>{
  const {cliAnswerMarking,answerMarking}=await import('../src/answer-origin.mjs');
  const person=seam({tty:true});
  const operatorKey=()=>{ throw new Error('the operator key is not read for a protocol job'); };
  const envelope={id:'req_x',question_id:'q1',text:'Protocol answer',command_key:'k',expected_revision:4};
  for(const asHuman of [false,true]) {
    const marking=await cliAnswerMarking({protocol:true,human:asHuman,id:'req_x',questionId:'q1',epoch:1,text:'Protocol answer',operatorKey,seam:person});
    assert.deepEqual(marking,{body:{},headers:{}});
    assert.equal(JSON.stringify({...envelope,...marking.body}),JSON.stringify(envelope));
  }
  assert.equal(person.prompts.length,0,'no terminal prompt');
  assert.deepEqual(person.shown,[]);
  assert.deepEqual(await cliAnswerMarking({protocol:false,id:'req_x',questionId:'q1',epoch:1,text:'T'}),await answerMarking({id:'req_x',questionId:'q1',epoch:1,text:'T'}));
  const {readFileSync}=await import('node:fs');
  const cli=readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
  assert.match(cli,/cliAnswerMarking\(\{protocol,/,'the CLI decides protocol versus ordinary before it marks');
  assert.doesNotMatch(cli,/answerMarking\(\{human/);
});
