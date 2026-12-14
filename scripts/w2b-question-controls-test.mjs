import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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

function answerFixture(store,id) {
  store.submit({schema_version:1,request_id:id,brief:'Synthetic answer fixture'},{mode:'none'},null,'synthetic-owner');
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

test('W2b-17: both lost and replaced grants refuse with the same safe question error',t=>{
  let now=1000000;
  const store=new Store(':memory:',{now:()=>now,limits:{leaseMs:100},resumeIdleMs:0});
  t.after(()=>store.db.close());
  const id='req_w2b_private_stale_fixture';
  answerFixture(store,id);
  now+=200;
  const attempt=()=>store.answerQuestion(id,'Q','Synthetic late answer');
  const assertStale=()=>assert.throws(attempt,err=>{
    assert.equal(err.code,'stale_question');
    assert.equal(err.message,'This question is no longer open for answers.');
    return true;
  });
  assertStale();
  const prior=store.db.prepare('SELECT * FROM job_questions WHERE request_id=?').get(id);
  assert(store.claim(id,'replacement-worker','replacement-principal',100).claim_id);
  assertStale();
  assert.deepEqual(store.db.prepare('SELECT * FROM job_questions WHERE request_id=?').get(id),prior);
});
