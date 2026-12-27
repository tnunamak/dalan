// ACC-06a: a worker that meets a decision parks one question instead of ending the job blocked.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {Store} from './store.mjs';
import {DECISION_QUESTION_TURN_BACK,SEALED_PATCH_TURN_BACK} from './implementation-patch-guidance.mjs';

const patch=Buffer.from('diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-before\n+after\n');
const sha=createHash('sha256').update(patch).digest('hex');
const sealed={diff_bytes:patch.length,diff_sha256:sha,patch_artifact:{kind:'patch',size:patch.length,sha256:sha}};
const empty={diff_bytes:0,diff_sha256:null,patch_artifact:{kind:'patch',size:0,sha256:null}};
const DECISION='reason: needs_decision, which archive rule applies is the owner\'s choice';
let n=0;

function fixture(t,scope='implementation') {
  const s=new Store(':memory:'), id=`decision-${scope}-${++n}`;
  t.after(()=>s.db.close());
  s.submit({schema_version:1,request_id:id,brief:'Fixture build',execution_scope:scope},{mode:'none'},null,'fixture-owner');
  const claim=s.claim(id,'fixture worker');
  return {s,id,c:claim.claim_id,epoch:claim.epoch};
}
function capture(evidence,calls) {
  return onRollback=>{ calls.captured++; onRollback?.(()=>calls.rolledBack++); return {...evidence}; };
}
const finish=(f,outcome,summary,evidence=empty,calls={captured:0,rolledBack:0},c=f.c)=>
  f.s.finish(f.id,c,outcome,summary,'Detail.','local-principal',null,'dot',null,capture(evidence,calls));
const ask=(f,c,q)=>f.s.askQuestion(f.id,c,q,`Which option for ${q}?`,'local-principal','dot',null,null,'clarification');
const reportOf=f=>f.s.db.prepare('SELECT outcome FROM reports WHERE request_id=?').get(f.id);
// One clarification: ask, answer, reclaim and consume. Returns the new claim.
function useClarification(f,q,c) {
  ask(f,c,q);
  f.s.answerQuestion(f.id,q,'Option B',{key:`k-${q}`});
  const next=f.s.claim(f.id,'fixture worker','local-principal',6);
  f.s.consumeAnswer(f.id,next.claim_id,q);
  return next.claim_id;
}

for(const scope of ['implementation','read-only']) {
  test(`(a) ${scope}: needs_decision with budget left is turned back, then the question parks the job`,t=>{
    const f=fixture(t,scope), calls={captured:0,rolledBack:0};
    const first=finish(f,'blocked',DECISION,empty,calls);
    assert.equal(first.deferred,true);
    assert.equal(first.terminal,false);
    assert.equal(first.reason,'decision_needs_question');
    assert.equal(first.guidance,DECISION_QUESTION_TURN_BACK);
    assert.equal(f.s.get(f.id).status,'claimed');
    assert.equal(reportOf(f),undefined);
    assert.ok(f.s.get(f.id).owner_notes.some(note=>note.text===DECISION_QUESTION_TURN_BACK),'the note is visible on get');
    // (b) the worker asks; the job parks and the claim ends.
    const asked=ask(f,f.c,'q1');
    assert.equal(asked.parked.state,'parked');
    const park=f.s.db.prepare('SELECT state FROM question_parks WHERE request_id=?').get(f.id);
    assert.equal(park.state,'parked');
    assert.notEqual(f.s.get(f.id).status,'finished');
    assert.equal(reportOf(f),undefined);
  });
}

test('(c) once the chain has used two clarifications, needs_decision is stored blocked',t=>{
  const f=fixture(t);
  let c=useClarification(f,'q1',f.c);
  c=useClarification(f,'q2',c);
  const stored=finish(f,'blocked',DECISION,empty,undefined,c);
  assert.ok(stored.receipt_id);
  assert.equal(reportOf(f).outcome,'blocked');
});

test('(c2) when the clarification chain cannot be resolved, the finish is stored blocked',t=>{
  const f=fixture(t);
  f.s.clarificationChain=()=>{ throw Object.assign(new Error('question_chain_unavailable'),{code:'question_chain_unavailable'}); };
  const stored=finish(f,'blocked',DECISION);
  assert.ok(stored.receipt_id);
  assert.equal(reportOf(f).outcome,'blocked');
});

test('(d) with a sealed patch the decision turn-back comes first and the capture is rolled back',t=>{
  const f=fixture(t), calls={captured:0,rolledBack:0};
  const first=finish(f,'blocked',DECISION,sealed,calls);
  assert.equal(first.reason,'decision_needs_question');
  assert.notEqual(first.guidance,SEALED_PATCH_TURN_BACK);
  assert.equal(calls.rolledBack,1);
  assert.equal(reportOf(f),undefined);
});

test('(e) other blocked reasons without a patch get continuation advice once; scope denial is stored at once',t=>{
  for(const reason of ['tests_not_runnable','scope_denied']) {
    const f=fixture(t);
    const first=finish(f,'blocked',`reason: ${reason}, detail`,empty);
    if(reason==='tests_not_runnable')assert.equal(first.reason,'unfinished_implementation');
    const stored=reason==='tests_not_runnable'?finish(f,'blocked',`reason: ${reason}, detail`,empty):first;
    assert.ok(stored.receipt_id,reason);
    assert.equal(reportOf(f).outcome,'blocked',reason);
  }
});

test('(f) a protocol job finishes through its own path, never the decision turn-back',t=>{
  const f=fixture(t);
  f.s.db.prepare('INSERT INTO protocol_jobs VALUES(?,?)').run(f.id,'{}');
  let reply;
  try { reply=finish(f,'blocked',DECISION); } catch(error) { reply={error:error.message}; }
  assert.notEqual(reply.reason,'decision_needs_question');
  assert.equal(f.s.db.prepare('SELECT 1 FROM owner_notes WHERE id=?').get(`note_bridge_decision_${f.c}`),undefined);
});

test('(g) an in-claim question worker, which cannot park, is stored as before',t=>{
  const f=fixture(t);
  f.s.inClaimQuestionWorkers.add('dot');
  const stored=finish(f,'blocked',DECISION);
  assert.ok(stored.receipt_id);
  assert.equal(reportOf(f).outcome,'blocked');
});

test('(h) a re-finish after the turn-back is stored (once per claim)',t=>{
  const f=fixture(t);
  assert.equal(finish(f,'blocked',DECISION).reason,'decision_needs_question');
  const stored=finish(f,'blocked',DECISION);
  assert.ok(stored.receipt_id,'the turn-back happens once per claim');
  assert.equal(reportOf(f).outcome,'blocked');
});

test('(i) a job with an unanswered question is not turned back for a second one',t=>{
  const f=fixture(t);
  f.s.db.prepare("INSERT INTO job_questions(request_id,question_id,claim_id,epoch,worker,subject,text,asked_at,purpose) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(f.id,'old-q','old-claim',f.epoch,'dot','local-principal','Which?',new Date().toISOString(),'clarification');
  assert.equal(f.s.decisionCanBeAsked(f.id,'dot'),false);
});
