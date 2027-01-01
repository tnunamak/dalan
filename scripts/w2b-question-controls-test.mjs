import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {answerThroughJournal,journalPath} from '../src/answer-journal.mjs';
import { ownerQuestionCommands,answerReceiptProof} from '../src/answer-owner-receipt.mjs';
import {QUESTION_PARK_MAX_MS} from '../src/w2-question-park.mjs';

test('W2b-05: second ordinary clarification is refused before storage or wake',t=>{
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const id='req_w2b_one_open_question';
  store.submit({schema_version:1,request_id:id,brief:'Synthetic fixture',execution_scope:'read-only'},{mode:'none'},null,'synthetic-owner');
  const {claim_id:claim}=store.claim(id,'fixture-worker');
  store.askQuestion(id,claim,'first','Which first option?');
  const notices=()=>store.db.prepare('SELECT id,body FROM notifications WHERE request_id=? ORDER BY id').all(id);
  const before=notices();
  const progress=store.get(id).progress;
  assert.equal(store.askQuestion(id,claim,'first','Which first option?').duplicate,true);
  // The first question parked this run: it cannot ask again, and nothing is stored or woken.
  assert.throws(()=>store.askQuestion(id,claim,'second','Which second option?'),/question_parked/);
  assert.deepEqual(store.questions(id).map(row=>row.question_id),['first']);
  assert.deepEqual(notices(),before);
  assert.deepEqual(store.get(id).progress,progress);
  store.answerQuestion(id,'first','First fixture answer');
  const next=resume(store,id,claim,'first');
  assert.equal(store.askQuestion(id,next,'second','Which second option?').duplicate,false);
  assert.deepEqual(store.questions(id).filter(row=>row.answered_at===null).map(row=>row.question_id),['second']);
});

const owner='synthetic-owner';
// The asking run releases (its stop proof), a new run claims the answered job and consumes the answer once.
function resume(store,id,claimId,questionId){
  const epoch=store.db.prepare('SELECT epoch FROM claims WHERE request_id=?').get(id).epoch;
  store.releaseWorkerClaim(id,claimId,epoch);
  const next=store.claim(id,'fixture-worker','local-principal',8).claim_id;
  store.consumeAnswer(id,next,questionId);
  return next;
}
const payload=id=>({schema_version:1,request_id:id,brief:'Synthetic fixture',inputs:[],execution_scope:'read-only'});
function submit(store,id,{key=null,revises=null,follows=null}={}){
  const p=payload(id);
  return store.submit(p,{mode:'none'},null,owner,false,null,'normal',null,p,null,undefined,null,
    'host',null,null,key,null,null,null,null,null,revises,follows);
}
const questionFixture=(store,id)=>{
  submit(store,id);
  const claim=store.claim(id,'fixture-worker','local-principal',8).claim_id;
  store.askQuestion(id,claim,'waiting','Which fixture option?');
  return claim;
};
const eventCount=(store,id,kind)=>store.db.prepare(
  'SELECT count(*) AS n FROM continuing_events WHERE request_id=? AND kind=?').get(id,kind).n;
const notices=(store,id)=>store.db.prepare('SELECT id,body FROM notifications WHERE request_id=? ORDER BY id').all(id);

test('W2b-06: follows and revises share their root budget without storing or waking a third question',t=>{
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const root='req_j3_chain_root',follow='req_j3_chain_follow',revision='req_j3_chain_revision';
  const rootClaim=questionFixture(store,root);
  store.answerQuestion(root,'waiting','Synthetic answer');
  const rootNext=resume(store,root,rootClaim,'waiting');
  store.finish(root,rootNext,'completed','Done','Synthetic result');

  submit(store,follow,{follows:{prior_id:root,prior_token:owner}});
  const followClaim=store.claim(follow,'fixture-worker','local-principal',8).claim_id;
  store.askQuestion(follow,followClaim,'next','What follows?');
  assert.equal(store.askQuestion(follow,followClaim,'next','What follows?').duplicate,true);

  submit(store,revision,{revises:{prior_id:root,prior_token:owner}});
  const revisionClaim=store.claim(revision,'fixture-worker','local-principal',8).claim_id;
  const notifyBefore=notices(store,revision),progress=store.get(revision).progress;
  assert.throws(()=>store.askQuestion(revision,revisionClaim,'third','A third fixture question?'),
    {code:'question_limit_reached'});
  assert.deepEqual(store.questions(revision),[]);
  assert.deepEqual(notices(store,revision),notifyBefore);
  assert.deepEqual(store.get(revision).progress,progress);
  assert.equal(store.get(revision).claim.claim_id,revisionClaim);
  assert.doesNotThrow(()=>questionFixture(store,'req_j3_unrelated_root'));
});

test('W2b-16: declining a question records an exact scoped blocker atomically',t=>{
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const id='req_j3_question_declined',claim=questionFixture(store,id);
  store.db.exec(`CREATE TRIGGER fixture_fail_block BEFORE INSERT ON continuing_events
    WHEN NEW.kind='blocked' BEGIN SELECT RAISE(ABORT,'synthetic block write failed'); END;`);
  assert.throws(()=>store.declineContinuingQuestion(id,owner,'waiting'),/synthetic block write failed/);
  assert.equal(store.questions(id)[0].disposition,undefined);
  assert.equal(eventCount(store,id,'question_declined'),0);
  assert.equal(store.get(id).blocked_reason,undefined);
  store.db.exec('DROP TRIGGER fixture_fail_block');

  const declined=store.declineContinuingQuestion(id,owner,'waiting');
  assert.equal(declined.disposition,'declined');
  assert.deepEqual(store.declineContinuingQuestion(id,owner,'waiting'),declined);
  assert.equal(eventCount(store,id,'blocked'),1);
  // v3 W2.3: an explicit decline of a parked question ends the job blocked question_declined.
  assert.equal(store.get(id).status,'finished');
  const report=store.db.prepare('SELECT outcome,summary FROM reports WHERE request_id=?').get(id);
  assert.equal(report.outcome,'blocked');
  assert.match(report.summary,/^question_declined/);
  assert.throws(()=>store.consumeAnswer(id,claim,'waiting'),/question_parked|terminal/);
});

test('W2b-10: cancel, withdrawing correction and allowed finish retire open questions exactly once',t=>{
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const cancelled='req_j3_question_cancel',prior='req_j3_question_before_revision';
  const finished='req_j3_question_finish';
  questionFixture(store,cancelled);
  const retirements=id=>store.continuingEvents(id,owner,{kind:'question_retired'}).events;
  store.db.exec(`CREATE TRIGGER fixture_fail_retirement BEFORE INSERT ON continuing_events
    WHEN NEW.kind='question_retired' BEGIN SELECT RAISE(ABORT,'synthetic retirement write failed'); END;`);
  assert.throws(()=>store.cancel(cancelled),/synthetic retirement write failed/);
  assert.equal(store.get(cancelled).status,'claimed');
  assert.deepEqual(retirements(cancelled),[]);
  store.db.exec('DROP TRIGGER fixture_fail_retirement');
  store.cancel(cancelled);
  store.cancel(cancelled);

  questionFixture(store,prior);
  submit(store,'req_j3_question_after_revision',{key:'fixture-withdrawing-revision',
    revises:{prior_id:prior,prior_token:owner,withdraw_prior:true}});
  assert.equal(store.get(prior).cancelled_reason,'revised');
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the revision job stays queued ahead of `finished`, so retire it first.
  store.cancel('req_j3_question_after_revision');

  // The run that asked cannot finish; a successor that finishes blocked without consuming retires the answered park.
  const claim=questionFixture(store,finished);
  assert.throws(()=>store.finish(finished,claim,'completed','Done','Synthetic result'),/question_parked/);
  assert.deepEqual(retirements(finished),[]);
  store.answerQuestion(finished,'waiting','Synthetic answer');
  store.releaseWorkerClaim(finished,claim,1);
  const next=store.claim(finished,'fixture-worker','local-principal',8).claim_id;
  assert.throws(()=>store.finish(finished,next,'completed','Done','Synthetic result'),{code:'QUESTION_OPEN'});
  const finish=()=>store.finish(finished,next,'blocked','reason: needs_decision, fixture missing','Synthetic blocker');
  assert.equal(finish().receipt_id,finish().receipt_id);
  assert.equal(store.db.prepare('SELECT state,end_reason FROM question_parks WHERE request_id=?').get(finished).state,'retired');
  assert.deepEqual(retirements(finished),[],'an answered question is not retired as open');

  for(const id of [cancelled,prior]){
    const events=retirements(id);
    assert.equal(events.length,1);
    assert.equal(events[0].question_id,'waiting');
    assert.equal(events[0].epoch,1);
    const [question]=store.questions(id);
    assert.equal(question.answered_at,null,'an audit question survives retirement');
  }
});
const digest=text=>createHash('sha256').update(text).digest('hex');
const receipts=(store,id)=>store.db.prepare(`SELECT request_id,question_id,key_digest,body_digest,disposition,at
  FROM ordinary_question_answer_receipts WHERE request_id=? ORDER BY rowid`).all(id).map(row=>({...row}));

function newQuestion(t,id,{leaseMs=100}={}){
  let now=Date.parse('2026-01-01T00:00:00.000Z');
  const store=new Store(':memory:',{now:()=>now,limits:{leaseMs},resumeIdleMs:0});
  t.after(()=>store.db.close());
  store.submit({schema_version:1,request_id:id,brief:'Synthetic fixture',execution_scope:'read-only'},{mode:'none'},null,'synthetic-owner');
  const grant=store.claim(id,'fixture-worker');
  store.askQuestion(id,grant.claim_id,'Q','Which synthetic option?');
  const read=()=>['assignments','claims','job_questions','notifications','question_answer_wakes','lifecycle_events','progress']
    .map(table=>store.db.prepare(`SELECT * FROM ${table} WHERE request_id=? ORDER BY rowid`).all(id));
  return {store,grant,read,advance:ms=>{now+=ms;}};
}

test('W2b-14: terminal or lease-lost answers store digests without changing job or wake state',t=>{
  for(const end of ['terminal','expired']){
    const id='req_w2b_stale_'+end, {store,grant,read,advance}=newQuestion(t,id);
    if(end==='terminal')store.cancel(id);
    else advance(QUESTION_PARK_MAX_MS+1); // the park's own deadline; a lease lapse alone no longer ends the question
    const original=read(), text='Synthetic answer after '+end, key='fixture:'+end;
    const stale={request_id:id,question_id:'Q',disposition:'stale'};
    assert.deepEqual(store.answerQuestion(id,'Q',text,{key}),stale);
    assert.deepEqual(store.answerQuestion(id,'Q',text,{key}),stale,'an exact retry does not apply an answer');
    assert.deepEqual(read(),original);
    const stored=receipts(store,id);
    assert.equal(stored.length,1);
    assert.deepEqual(stored[0],{request_id:id,question_id:'Q',key_digest:digest(JSON.stringify(['ordinary-answer-key',key])),
      body_digest:digest(text),disposition:'stale',at:store.stamp()});
    assert.equal(JSON.stringify(stored).includes(text),false);
    assert.equal(store.questions(id)[0].answer_receipt,undefined,'worker view has no owner receipt');
    assert.deepEqual(store.ownerQuestions(id)[0].answer_receipt,{disposition:'stale',at:store.stamp()});
  }
});

test('W2b-15: exact owner retries replay once; altered same-key answers durably conflict',t=>{
  const id='req_w2b_keyed', {store,read}=newQuestion(t,id);
  const key='fixture:answer', text='Fixture first answer', altered='Fixture conflicting body';
  const accepted={request_id:id,question_id:'Q',answered:true};
  assert.deepEqual(store.answerQuestion(id,'Q',text,{key}),accepted);
  const original=read();
  assert.deepEqual(store.answerQuestion(id,'Q',text,{key}),accepted);
  const conflict={request_id:id,question_id:'Q',disposition:'conflict'};
  assert.deepEqual(store.answerQuestion(id,'Q',altered,{key}),conflict);
  assert.deepEqual(store.answerQuestion(id,'Q',altered,{key}),conflict);
  assert.deepEqual(store.answerQuestion(id,'Q',text,{key}),accepted,'conflict does not replace the original receipt');
  assert.throws(()=>store.answerQuestion(id,'Q',text,{key:'other:answer'}),/ALREADY_ANSWERED/);
  assert.deepEqual(read(),original);
  assert.deepEqual(receipts(store,id).map(({body_digest,disposition})=>[body_digest,disposition]),
    [[digest(text),'answered'],[digest(altered),'conflict']]);
  assert.deepEqual(store.ownerQuestions(id)[0].answer_receipt,{disposition:'conflict',at:store.stamp()});
});

test('an exact stale CLI receipt remains stale and leaves no plaintext in the saved journal',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'w2b-journal-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const job='req_w2b_stale_client',questionId='Q',text='Synthetic answer that was not applied';
  const stale={request_id:job,question_id:questionId,disposition:'stale'};
  let posts=0;
  const options={receiptsDir:root,job,questionId,text,returnStale:true,readRevision:async()=>null,post:async envelope=>{posts++;return {...stale,answer_receipt:answerReceiptProof(envelope)};}};
  assert.deepEqual(await answerThroughJournal(options),stale);
  assert.deepEqual(await answerThroughJournal(options),stale);
  assert.equal(posts,1);
  const filename=journalPath(root,job,questionId);
  const entry=JSON.parse(fs.readFileSync(filename,'utf8'));
  assert.equal(entry.state,'stale');
  assert.equal(Object.hasOwn(entry,'text'),false);
  assert.equal(entry.text_sha256,digest(text));
});

function answerFixture(store,id) {
  store.submit({schema_version:1,request_id:id,brief:'Synthetic answer fixture',execution_scope:'read-only'},{mode:'none'},null,'synthetic-owner');
  const {claim_id}=store.claim(id,'fixture-worker','local-principal',100);
  store.askQuestion(id,claim_id,'Q','Which fixture choice?');
  return claim_id;
}

test('W2b-11: answer, timestamp and receipt digest are set once and v83 answers are backfilled',t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'w2b-j1-'));
  const file=join(root,'fixture.db');
  const store=new Store(file);
  const id='req_w2b_answer_frozen', value='Original synthetic answer';
  const wanted=createHash('sha256').update(value).digest('hex');
  try {
    answerFixture(store,id);
    const receipt=store.answerQuestion(id,'Q',value);
    assert.equal(receipt.answer_digest,wanted);
    assert.deepEqual(store.answerQuestion(id,'Q',value),receipt);
    const row=()=>store.db.prepare('SELECT answer,answered_at,answer_digest FROM job_questions WHERE request_id=?').get(id);
    const before=row();
    for(const col of ['answer','answered_at','answer_digest']) {
      assert.throws(()=>store.db.prepare(`UPDATE job_questions SET ${col}=? WHERE request_id=?`).run('tampered',id), /question answers are set once/);
      assert.throws(()=>store.db.prepare(`UPDATE job_questions SET ${col}=NULL WHERE request_id=?`).run(id), /question answers are set once/);
    }
    assert.deepEqual(row(),before);
    store.db.exec('DROP TRIGGER job_question_answer_set_once; ALTER TABLE job_questions DROP COLUMN answer_digest; PRAGMA user_version=83;');
  } finally { store.db.close(); }
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const reopened=new Store(file);
  t.after(()=>reopened.db.close());
  const restored=reopened.db.prepare('SELECT answer,answered_at,answer_digest FROM job_questions WHERE request_id=?').get(id);
  assert.equal(restored.answer,value);
  assert.equal(restored.answer_digest,wanted);
  assert.equal(reopened.answerQuestion(id,'Q',value).answer_digest,wanted);
  assert.throws(()=>reopened.db.prepare('UPDATE job_questions SET answer=NULL WHERE request_id=?').run(id), /question answers are set once/);
});

test('W2b-17: an expired parked question refuses every late answer with the same safe question error',t=>{
  let now=1000000;
  const store=new Store(':memory:',{now:()=>now,limits:{leaseMs:100},resumeIdleMs:0});
  t.after(()=>store.db.close());
  const id='req_w2b_private_stale_fixture';
  answerFixture(store,id);
  now+=QUESTION_PARK_MAX_MS+200; // an expired parked question; a lease lapse alone leaves it answerable
  const attempt=()=>store.answerQuestion(id,'Q','Synthetic late answer');
  const assertStale=()=>assert.throws(attempt,err=>{
    assert.equal(err.code,'stale_question');
    assert.equal(err.message,'This question is no longer open for answers.');
    return true;
  });
  assertStale();
  const prior=store.db.prepare('SELECT * FROM job_questions WHERE request_id=?').get(id);
  assertStale();
  assert.deepEqual(store.db.prepare('SELECT * FROM job_questions WHERE request_id=?').get(id),prior);
});

// W2b-20: a human-only question refuses any answer that does not state operator authority, whichever Store path the caller takes.
const rowsOf=(store,id)=>JSON.stringify(['job_questions','ordinary_question_answer_receipts','notifications','question_answer_wakes','question_parks','continuing_events','lifecycle_events']
  .map(table=>store.db.prepare(`SELECT * FROM ${table} WHERE request_id=? ORDER BY rowid`).all(id)));
for(const purpose of ['human_decision','authentication','tool_permission']) {
  test(`W2b-20: a ${purpose} question needs operator authority on every ordinary answer path`,t=>{
    const store=new Store(':memory:');
    t.after(()=>store.db.close());
    const id=`req_w2b_human_${purpose}`;
    submit(store,id);
    const claim=store.claim(id,'fixture-worker','local-principal',8).claim_id;
    store.askQuestion(id,claim,'Q','Which fixture credential?','local-principal','dot',null,null,purpose);
    const before=rowsOf(store,id);
    const refused=run=>{assert.throws(run,err=>err.code==='FORBIDDEN'&&/^FORBIDDEN: .*reserved for a human/.test(err.message));assert.equal(rowsOf(store,id),before);};
    // Stated nothing, stated owner: both are owner authority. Direct, keyed and in-transaction callers all refuse before any write.
    refused(()=>store.answerQuestion(id,'Q','Synthetic answer'));
    refused(()=>store.answerQuestion(id,'Q','Synthetic answer',null,null,'owner'));
    refused(()=>store.answerQuestion(id,'Q','Synthetic answer',{key:'k1'}));
    refused(()=>store.answerQuestion(id,'Q','Synthetic answer',{key:'k1'},null,'owner'));
    refused(()=>store.transaction(()=>store.answerQuestionInTransaction(id,'Q','Synthetic answer')));
    refused(()=>store.transaction(()=>store.answerQuestionInTransaction(id,'Q','Synthetic answer',false,'owner')));
    assert.throws(()=>store.answerQuestion(id,'Q','Synthetic answer',null,null,'root'),/invalid answer authority/);
    assert.equal(rowsOf(store,id),before);
    const receipt=store.answerQuestion(id,'Q','Synthetic answer',{key:'k2'},null,'operator');
    assert.equal(receipt.answered,true);
    assert.equal(store.db.prepare('SELECT answer FROM job_questions WHERE request_id=?').get(id).answer,'Synthetic answer');
  });
}
test('W2b-20: model clarification opt-in does not block an unmarked operator answer to a human question',t=>{
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const id='req_w2b_opted_in_human';
  submit(store,id);
  const claim=store.claim(id,'fixture-worker','local-principal',8).claim_id;
  store.askQuestion(id,claim,'Q','Which fixture option?','local-principal','dot',null,null,'human_decision');
  store.setModelClarificationOptIn(true);
  assert.equal(store.modelAnswerOptIn(),true);
  const before=rowsOf(store,id);
  assert.throws(()=>store.answerQuestion(id,'Q','Synthetic model answer',{key:'same-key'},null,'operator',
    {answered_by:'model'}),err=>err.code==='FORBIDDEN'&&/reserved for a human/.test(err.message));
  assert.equal(rowsOf(store,id),before,'an explicitly model-marked attempt must not consume the key or write an answer');
  assert.equal(store.answerQuestion(id,'Q','Synthetic operator answer',{key:'same-key'},null,'operator').answered,true);
  assert.equal(store.db.prepare('SELECT answer FROM job_questions WHERE request_id=?').get(id).answer,'Synthetic operator answer');
  assert.equal(store.modelAnswerOptIn(),true,'ordinary model clarification was never disabled');
});

test('W2b-20: a clarification question stays answerable with no stated authority',t=>{
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const id='req_w2b_clarification_authority';
  questionFixture(store,id);
  assert.equal(store.answerQuestion(id,'waiting','Synthetic answer',{key:'k1'}).answered,true);
});
test('W2b-20: a stale human-only answer without operator authority is refused, not recorded as a stale receipt',t=>{
  let now=1000000;
  const store=new Store(':memory:',{now:()=>now,limits:{leaseMs:100},resumeIdleMs:0});
  t.after(()=>store.db.close());
  const id='req_w2b_human_stale';
  submit(store,id);
  const claim=store.claim(id,'fixture-worker','local-principal',8).claim_id;
  store.askQuestion(id,claim,'Q','Which fixture credential?','local-principal','dot',null,null,'authentication');
  now+=QUESTION_PARK_MAX_MS+200;
  const before=rowsOf(store,id);
  assert.throws(()=>store.answerQuestion(id,'Q','Synthetic late answer',{key:'k1'}),err=>err.code==='FORBIDDEN');
  assert.equal(rowsOf(store,id),before);
  assert.equal(store.answerQuestion(id,'Q','Synthetic late answer',{key:'k1'},null,'operator').disposition,'stale');
});

test('question commands are additive, quoted, and only for pending clarifications',()=>{
  const questions=[
    {question_id:'choice'},
    {question_id:"it's a choice",purpose:'clarification'},
    {question_id:'human',purpose:'human_decision'},
    {question_id:'auth',purpose:'authentication'},
    {question_id:'permission',purpose:'tool_permission'},
    {question_id:'answered',answered_at:'2026-01-01T00:00:00Z'},
    {question_id:'declined',disposition:'declined'},
    {question_id:'expired',park:{state:'parked',respondent:'parent_agent',expires_at:'2026-01-01T00:00:00Z'}},
    {question_id:'ready',park:{state:'input_ready',respondent:'parent_agent'}},
    {question_id:'-option'},
    {question_id:'legacy-stale',answerable:false},
  ];
  const listing={request_id:'fixture:job',bridge_time:'2026-01-02T00:00:00Z',questions};
  const result=ownerQuestionCommands(listing,listing.request_id);
  assert.equal(result.questions[0].answer_command,'dalan answer fixture:job choice "YOUR ANSWER"');
  assert.equal(result.questions[1].answer_command,"dalan answer fixture:job 'it'\"'\"'s a choice' \"YOUR ANSWER\"");
  for(const q of result.questions.slice(2))assert.equal(q.answer_command,undefined);
  assert.deepEqual(result.questions.map(({answer_command,...q})=>q),questions);
  assert.equal(questions[0].answer_command,undefined);
  assert.equal(ownerQuestionCommands({available:false,questions},listing.request_id).questions,questions);
});
