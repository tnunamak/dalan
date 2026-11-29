import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';

test('two exact question IDs accept reverse-order answers and replay only the same answer',t=>{
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const id='req_several_questions';
  store.submit({schema_version:1,request_id:id,brief:'Synthetic fixture'},{mode:'none'},null,'synthetic-owner');
  const {claim_id:claim}=store.claim(id,'fixture-worker');
  store.askQuestion(id,claim,'first','Which first option?');
  store.askQuestion(id,claim,'second','Which second option?');
  assert.equal(store.questions(id).filter(row=>row.answered_at===null).length,2);

  const receipt=store.answerQuestion(id,'second','Second fixture answer');
  assert.deepEqual(store.answerQuestion(id,'second','Second fixture answer'),receipt);
  assert.throws(()=>store.answerQuestion(id,'second','Contradictory answer'),/ALREADY_ANSWERED/);
  assert.throws(()=>store.answerQuestion(id,'unknown','Unknown answer'),/NO_QUESTION/);
  assert.equal(store.get(id).status,'claimed');
  assert.deepEqual(store.questions(id).filter(row=>row.answered_at===null).map(row=>row.question_id),['first']);
  assert.throws(()=>store.finish(id,claim,'completed','fixture','fixture'),/QUESTION_OPEN/);

  store.answerQuestion(id,'first','First fixture answer');
  assert.equal(store.consumeAnswer(id,claim,'second').answer,'Second fixture answer');
  assert.equal(store.consumeAnswer(id,claim,'first').answer,'First fixture answer');
  assert.equal(store.get(id).lifecycle_events.filter(event=>event.reason==='question:answer:second').length,1);
  store.finish(id,claim,'completed','fixture','fixture');
  assert.equal(store.get(id).status,'finished');
});
