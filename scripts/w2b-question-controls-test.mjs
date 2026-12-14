import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';

test('W2b-05: second ordinary clarification is refused before storage or wake',t=>{
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const id='req_w2b_one_open_question';
  store.submit({schema_version:1,request_id:id,brief:'Synthetic fixture'},{mode:'none'},null,'synthetic-owner');
  const {claim_id:claim}=store.claim(id,'fixture-worker');
  store.askQuestion(id,claim,'first','Which first option?');
  const notices=()=>store.db.prepare('SELECT id,body FROM notifications WHERE request_id=? ORDER BY id').all(id);
  const before=notices();
  const progress=store.get(id).progress;
  assert.equal(store.askQuestion(id,claim,'first','Which first option?').duplicate,true);
  assert.throws(()=>store.askQuestion(id,claim,'second','Which second option?'),/QUESTION_OPEN/);
  assert.deepEqual(store.questions(id).map(row=>row.question_id),['first']);
  assert.deepEqual(notices(),before);
  assert.deepEqual(store.get(id).progress,progress);
  store.answerQuestion(id,'first','First fixture answer');
  assert.equal(store.askQuestion(id,claim,'second','Which second option?').duplicate,false);
  assert.deepEqual(store.questions(id).filter(row=>row.answered_at===null).map(row=>row.question_id),['second']);
});

const owner='synthetic-owner';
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
  store.consumeAnswer(root,rootClaim,'waiting');
  store.finish(root,rootClaim,'completed','Done','Synthetic result');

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
  assert.equal(store.get(id).status,'claimed','no implicit terminal or parked state');
  assert.equal(store.get(id).blocked_reason,'question_declined');
  assert.equal(store.consumeAnswer(id,claim,'waiting').disposition,'declined');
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

  const claim=questionFixture(store,finished);
  assert.throws(()=>store.finish(finished,claim,'completed','Done','Synthetic result'),{code:'QUESTION_OPEN'});
  assert.deepEqual(retirements(finished),[]);
  const finish=()=>store.finish(finished,claim,'blocked','reason: needs_decision, fixture missing','Synthetic blocker');
  assert.equal(finish().receipt_id,finish().receipt_id);

  for(const id of [cancelled,prior,finished]){
    const events=retirements(id);
    assert.equal(events.length,1);
    assert.equal(events[0].question_id,'waiting');
    assert.equal(events[0].epoch,1);
    const [question]=store.questions(id);
    assert.equal(question.answered_at,null,'an audit question survives retirement');
  }
});
