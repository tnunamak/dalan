import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';

test('sequential question IDs keep answer replay and consumption independent',t=>{
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const id='req_several_questions';
  store.submit({schema_version:1,request_id:id,brief:'Synthetic fixture',execution_scope:'read-only'},{mode:'none'},null,'synthetic-owner');
  const first=store.claim(id,'fixture-worker');
  store.askQuestion(id,first.claim_id,'first','Which first option?');
  assert.throws(()=>store.finish(id,first.claim_id,'completed','fixture','fixture'),/question_parked/);
  store.releaseWorkerClaim(id,first.claim_id,first.epoch);
  store.answerQuestion(id,'first','First fixture answer');
  const second=store.claim(id,'fixture-worker');
  assert.equal(store.consumeAnswer(id,second.claim_id,'first').answer,'First fixture answer');
  store.askQuestion(id,second.claim_id,'second','Which second option?');
  assert.equal(store.questions(id).filter(row=>row.answered_at===null).length,1);
  store.releaseWorkerClaim(id,second.claim_id,second.epoch);

  const receipt=store.answerQuestion(id,'second','Second fixture answer');
  assert.deepEqual(store.answerQuestion(id,'second','Second fixture answer'),receipt);
  assert.throws(()=>store.answerQuestion(id,'second','Contradictory answer'),/ALREADY_ANSWERED/);
  assert.throws(()=>store.answerQuestion(id,'unknown','Unknown answer'),/NO_QUESTION/);
  assert.deepEqual(store.questions(id).filter(row=>row.answered_at===null).map(row=>row.question_id),[]);
  const third=store.claim(id,'fixture-worker');
  assert.equal(store.consumeAnswer(id,third.claim_id,'second').answer,'Second fixture answer');
  assert.equal(store.get(id).lifecycle_events.filter(event=>event.reason==='question:answer:second').length,1);
  store.finish(id,third.claim_id,'completed','fixture','fixture');
  assert.equal(store.get(id).status,'finished');
});
