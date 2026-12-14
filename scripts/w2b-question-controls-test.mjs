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
