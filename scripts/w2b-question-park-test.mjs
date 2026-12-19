// v3 W2.3 parked questions on the real Store: a question ends the asking run's grant, the job waits out of the queue,
// the answer makes it input_ready, a new epoch consumes the answer once, and every other end is typed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { QUESTION_PARK_MAX_MS, clarificationsUsed } from '../src/w2-question-park.mjs';

const HOUR = 3_600_000;
const home = mkdtempSync(join(tmpdir(), 'dalan-w2b-park-'));
test.after(() => rmSync(home, { recursive: true, force: true }));
let n = 0;
function open() {
  const clock = { t: 0 };
  const store = new Store(join(home, `p${++n}.db`), { elapsedNow: () => clock.t, capacity: 6, settlement: { intervalMs: 0 } });
  return { store, clock };
}
const payload = id => ({ schema_version: 1, request_id: id, brief: `park test ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only' });
const submit = (s, id) => s.submit(payload(id), { mode: 'none' }, '', 'owner');
const claim = (s, id, claimant = 'run-a') => s.claim(id, claimant, 'local-principal', 6);
const refusal = fn => { try { fn(); } catch (error) { return error; } assert.fail('expected a refusal'); };
const code = error => { try { return JSON.parse(error.message).error; } catch { return error.code ?? error.message; } };
const park = (s, id) => s.db.prepare('SELECT * FROM question_parks WHERE request_id=?').get(id);
const report = (s, id) => s.db.prepare('SELECT outcome,summary FROM reports WHERE request_id=?').get(id);
const pendingIds = s => s.listPending('dot').filter(x => x.kind === 'assignment').map(x => x.request_id);
const answer = (s, id, q, text, key = `k-${q}-${text}`) => s.answerQuestion(id, q, text, { key });
const ask = (s, id, c, q, purpose) => s.askQuestion(id, c.claim_id, q, `Which option for ${q}?`, 'local-principal', 'dot', null, null, purpose);

test('journey: a question parks, the answer comes back to a new run, which consumes it once and finishes', () => {
  const { store } = open();
  submit(store, 'j1');
  const first = claim(store, 'j1');
  const asked = ask(store, 'j1', first, 'q1');
  assert.equal(asked.parked.state, 'parked');
  assert.equal(asked.parked.next, 'release');
  assert.equal(code(refusal(() => store.progress('j1', first.claim_id, 'still working'))), 'question_parked', 'the asking run can no longer act');
  assert.equal(code(refusal(() => store.consumeAnswer('j1', first.claim_id, 'q1'))), 'question_parked');
  store.releaseWorkerClaim('j1', first.claim_id, first.epoch, 'parked on q1');
  assert.ok(!pendingIds(store).includes('j1'), 'a parked job is not listed');
  assert.equal(code(refusal(() => claim(store, 'j1', 'run-b'))), 'job_parked');
  assert.deepEqual(answer(store, 'j1', 'q1', 'Use option B'), { request_id: 'j1', question_id: 'q1', answered: true });
  assert.equal(park(store, 'j1').state, 'input_ready');
  assert.ok(pendingIds(store).includes('j1'), 'the answered job is offered again');
  const next = claim(store, 'j1', 'run-b');
  assert.equal(next.epoch, first.epoch + 1);
  assert.equal(next.parked_answer.answer, 'Use option B');
  assert.equal(code(refusal(() => store.finish('j1', next.claim_id, 'completed', 'done', 'ok'))), 'QUESTION_OPEN', 'the successor consumes before finishing');
  const used = store.consumeAnswer('j1', next.claim_id, 'q1');
  assert.equal(used.answer, 'Use option B');
  assert.equal(used.duplicate, false);
  assert.equal(store.consumeAnswer('j1', next.claim_id, 'q1').duplicate, true, 'exactly once');
  store.finish('j1', next.claim_id, 'completed', 'done', 'ok');
  assert.equal(report(store, 'j1').outcome, 'completed');
  assert.equal(park(store, 'j1').state, 'consumed');
  assert.equal(park(store, 'j1').successor_epoch, next.epoch);
});

test('park frees a fenced lane at once but cannot free unverifiable capacity', () => {
  const lane = (store, id) => store.db.prepare("SELECT count(*) n FROM claims WHERE request_id=? AND state='active'").get(id).n;
  // A run whose every effect passes through fenced bridge calls: the fence is its stop proof (W1), so the sweep frees the lane.
  {
    const { store } = open();
    submit(store, 'fenced');
    const first = claim(store, 'fenced');
    ask(store, 'fenced', first, 'q1');
    assert.deepEqual([...store.sweepStaleLeases(20)], ['fenced']);
    assert.equal(lane(store, 'fenced'), 0, 'the asking run no longer holds a lane');
    assert.equal(store.get('fenced').waiting_for_question?.question_id, 'q1');
    assert.ok(!pendingIds(store).includes('fenced'), 'the sweep must not reoffer a parked job');
    assert.equal(store.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id='fenced' AND type='queued' AND reason='requeued'").get().n, 0,
      'ending the run must not tell the owner that work requeued');
    assert.equal(code(refusal(() => claim(store, 'fenced', 'run-b'))), 'job_parked', 'the freed job still waits for its answer');
    answer(store, 'fenced', 'q1', 'Answer');
    const next = claim(store, 'fenced', 'run-b');
    assert.equal(next.epoch, first.epoch + 1);
    assert.equal(next.parked_answer.answer, 'Answer');
  }
  // A run holding a write tool that acts outside the claim: nothing proves it stopped, so its lane stays charged.
  {
    const { store } = open();
    store.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES('fixture_publish','fixture tool','{}','write',?,?,1,?)")
      .run(JSON.stringify({ kind: 'command' }), '0'.repeat(64), store.stamp());
    store.db.prepare("INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES('fixture_publish','dot',?,NULL,NULL)").run(store.stamp());
    submit(store, 'cap');
    const first = claim(store, 'cap');
    ask(store, 'cap', first, 'q1');
    assert.equal(lane(store, 'cap'), 1, 'the lane stays charged while the run has not proved it stopped');
    assert.equal(store.db.prepare("SELECT reason FROM stop_unproved_holds WHERE request_id='cap' AND resolved_at IS NULL").get().reason, 'question_parked');
    answer(store, 'cap', 'q1', 'Answer');
    assert.equal(code(refusal(() => claim(store, 'cap', 'run-b'))), 'stop_unproved', 'no successor until the asking run stops');
    store.sweepStaleLeases(20);
    assert.equal(lane(store, 'cap'), 1, 'the sweep does not free the held lane');
    store.releaseWorkerClaim('cap', first.claim_id, first.epoch);
    assert.equal(lane(store, 'cap'), 0, 'the release is stop proof and frees the lane');
    assert.equal(claim(store, 'cap', 'run-b').epoch, first.epoch + 1);
  }
});

test('a park is not a lease expiry: a job allowed one expiry still waits for its answer', () => {
  const { store } = open();
  store.limits.maxClaimExpiriesPerJob = 1;
  submit(store, 'x1');
  const first = claim(store, 'x1');
  ask(store, 'x1', first, 'q1');
  store.sweepStaleLeases(20);
  assert.equal(report(store, 'x1'), undefined, 'the sweep does not fail the parked job as lease_expired_repeatedly');
  assert.equal(park(store, 'x1').state, 'parked');
  answer(store, 'x1', 'q1', 'Answer');
  assert.equal(claim(store, 'x1', 'run-b').parked_answer.answer, 'Answer');
});

test('a run reads its answer before it asks again', () => {
  const { store } = open();
  submit(store, 'r1');
  const first = claim(store, 'r1');
  ask(store, 'r1', first, 'q1');
  store.releaseWorkerClaim('r1', first.claim_id, first.epoch);
  answer(store, 'r1', 'q1', 'A1');
  const next = claim(store, 'r1', 'run-b');
  assert.equal(code(refusal(() => ask(store, 'r1', next, 'q2'))), 'answer_not_consumed', 'an unread answer cannot be buried by a new question');
  store.consumeAnswer('r1', next.claim_id, 'q1');
  assert.equal(ask(store, 'r1', next, 'q2').parked.state, 'parked');
});

test('a run after the one that consumed the answer still gets the answer, without a second consume', () => {
  const { store } = open();
  submit(store, 'c1');
  const first = claim(store, 'c1');
  ask(store, 'c1', first, 'q1');
  store.releaseWorkerClaim('c1', first.claim_id, first.epoch);
  answer(store, 'c1', 'q1', 'A1');
  const second = claim(store, 'c1', 'run-b');
  store.consumeAnswer('c1', second.claim_id, 'q1');
  store.releaseWorkerClaim('c1', second.claim_id, second.epoch, 'stopped before finishing');
  const third = claim(store, 'c1', 'run-c');
  assert.equal(third.parked_answer?.answer, 'A1');
  assert.equal(third.parked_answer.consumed_in_epoch, second.epoch);
  store.finish('c1', third.claim_id, 'completed', 'done', 'ok');
  assert.equal(report(store, 'c1').outcome, 'completed');
});

test('a parked job is not woken, offered as resume, or left open by a queued-only cancel', () => {
  const { store } = open();
  submit(store, 'w1');
  const first = claim(store, 'w1');
  ask(store, 'w1', first, 'q1');
  store.releaseWorkerClaim('w1', first.claim_id, first.epoch);
  store.subscribe('sub-park', 'https://subscriber.invalid/park', 'fixture-signature', '2099-01-01T00:00:00.000Z', 'local-principal', 'dot', null);
  assert.equal(store.db.prepare("SELECT count(*) n FROM notifications WHERE request_id='w1' AND subscription_id='sub-park'").get().n, 0, 'subscribe replay does not wake a parked job');
  assert.equal(store.cancelIfQueued('w1').cancelled, true);
  assert.equal(park(store, 'w1').state, 'retired', 'the queued-only cancel retires the park');
  assert.equal(store.db.prepare("SELECT count(*) n FROM continuing_events WHERE request_id='w1' AND kind='question_retired'").get().n, 1,
    'the queued-only cancel retires the question as an owner cancel does');
  // The asking run's claim, still active with its lease ended, is never offered or taken back as a resume.
  const idleClock = { t: 0 };
  const idle = new Store(join(home, `p${++n}.db`), { elapsedNow: () => idleClock.t, capacity: 6, settlement: { intervalMs: 0 }, resumeIdleMs: 1 });
  submit(idle, 'i1');
  const asking = claim(idle, 'i1');
  ask(idle, 'i1', asking, 'q1');
  idleClock.t += 10; // past resumeIdleMs
  assert.ok(!idle.idleClaims('dot').some(c => c.request_id === 'i1'), 'a parked claim is not an idle claim to resume');
  assert.equal(code(refusal(() => idle.resume('i1'))), 'question_parked', 'resume refuses the run that asked');
  // A keyed (conditional) withdrawal applies only to work no run has accepted (v3:387). The parked job was accepted, so
  // the withdrawal declines and the question keeps waiting; an owner cancel is how to end it.
  submit(store, 'k1');
  const k = claim(store, 'k1');
  ask(store, 'k1', k, 'q1');
  store.releaseWorkerClaim('k1', k.claim_id, k.epoch);
  const withdrawn = store.cancelIfQueued('k1', { key: 'withdraw-k1', owner: 'owner' });
  assert.equal(withdrawn.disposition, 'already_accepted');
  assert.equal(park(store, 'k1').state, 'parked');
});

test('answer and work deadline have two honest terminal orders', () => {
  // Order 1: the deadline passes first; the late answer is stale and keeps no body.
  {
    const { store, clock } = open();
    submit(store, 'late');
    const c = claim(store, 'late');
    ask(store, 'late', c, 'q1');
    store.releaseWorkerClaim('late', c.claim_id, c.epoch);
    clock.t += QUESTION_PARK_MAX_MS + HOUR;
    store.settlement.drain();
    assert.equal(park(store, 'late').state, 'expired');
    assert.match(report(store, 'late').summary, /^question_unanswered/);
    assert.equal(report(store, 'late').outcome, 'blocked');
    assert.equal(answer(store, 'late', 'q1', 'Too late').disposition, 'stale');
    assert.equal(store.db.prepare("SELECT answer FROM job_questions WHERE request_id='late'").get().answer, null, 'a stale answer is not stored');
  }
  // Order 2: the answer is accepted, then the job deadline passes with no successor: input_ready_deadline keeps it.
  {
    const { store, clock } = open();
    submit(store, 'nosucc');
    const c = claim(store, 'nosucc');
    ask(store, 'nosucc', c, 'q1');
    answer(store, 'nosucc', 'q1', 'Accepted');
    clock.t += store.settlement.config.horizonMs + HOUR;
    store.settlement.drain();
    assert.equal(park(store, 'nosucc').state, 'no_successor');
    assert.match(report(store, 'nosucc').summary, /^input_ready_deadline/);
    assert.equal(store.db.prepare("SELECT answer FROM job_questions WHERE request_id='nosucc'").get().answer, 'Accepted', 'the accepted answer is kept');
    assert.equal(store.questions('nosucc')[0].park.state, 'no_successor', 'the answerer sees why its answer was not used');
  }
});

test('decline ends the parked job blocked question_declined; late and conflicting answers are recorded', () => {
  const { store } = open();
  submit(store, 'dec');
  const c = claim(store, 'dec');
  ask(store, 'dec', c, 'q1');
  store.releaseWorkerClaim('dec', c.claim_id, c.epoch);
  store.declineContinuingQuestion('dec', 'owner', 'q1');
  assert.equal(park(store, 'dec').state, 'declined');
  assert.equal(report(store, 'dec').outcome, 'blocked');
  assert.match(report(store, 'dec').summary, /^question_declined/);
  assert.match(refusal(() => answer(store, 'dec', 'q1', 'After decline')).message, /ALREADY_ANSWERED/, 'a declined question takes no answer');

  submit(store, 'conf');
  const d = claim(store, 'conf');
  ask(store, 'conf', d, 'q1');
  assert.equal(answer(store, 'conf', 'q1', 'First', 'same-key').answered, true);
  assert.equal(answer(store, 'conf', 'q1', 'Second', 'same-key').disposition, 'conflict', 'same key, different body');
  assert.equal(answer(store, 'conf', 'q1', 'First', 'same-key').answered, true, 'exact replay');
  const receipts = store.db.prepare("SELECT disposition FROM ordinary_question_answer_receipts WHERE request_id IN ('dec','conf') ORDER BY rowid").all().map(r => r.disposition);
  assert.deepEqual(receipts, ['answered', 'conflict']);
});

test('human-purpose questions park for the human owner; cancel retires the park', () => {
  const { store } = open();
  submit(store, 'human');
  const c = claim(store, 'human');
  ask(store, 'human', c, 'h1', 'human_decision');
  assert.equal(park(store, 'human').respondent, 'human_owner');
  store.cancel('human', 'owner gave up', null, 'owner');
  assert.equal(park(store, 'human').state, 'retired');
  assert.equal(store.db.prepare("SELECT state,outcome FROM settlement_envelopes WHERE kind='clarification' AND request_id='human'").get().outcome, 'cancelled');
});

test('the cap of two clarifications counts the whole chain', () => {
  const { store } = open();
  submit(store, 'cnt');
  const c = claim(store, 'cnt');
  ask(store, 'cnt', c, 'q1');
  assert.equal(clarificationsUsed(store.db, 'cnt'), 1);
});

test('M-249: a question-park terminal report passes its own reason to onSystemTerminal', () => {
  const { store, clock } = open();
  const seen = [];
  store.onSystemTerminal = (id, receipt, reason) => seen.push({ id, receipt, reason });
  submit(store, 'reason1');
  const c = claim(store, 'reason1');
  ask(store, 'reason1', c, 'q1');
  store.releaseWorkerClaim('reason1', c.claim_id, c.epoch);
  clock.t += QUESTION_PARK_MAX_MS + HOUR;
  store.settlement.drain();
  assert.equal(report(store, 'reason1').outcome, 'blocked');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].id, 'reason1');
  assert.match(seen[0].receipt, /^report_/);
  assert.equal(seen[0].reason, 'question_unanswered');
});

const correct = (s, id, prior_id, withdraw = false) => {
  const p = payload(id);
  return s.submit(p, { mode: 'none' }, '', 'owner', false, null, 'normal', null, p, null,
    'dot', null, 'host', null, null, 'correct-' + id, null, null, null, null, null,
    { prior_id, prior_token: 'owner', ...(withdraw ? { withdraw_prior: true } : {}) });
};

test('a non-withdrawing correction leaves the exact unanswered question held and creates no successor', () => {
  const { store } = open();
  const id = 'awaiting-question', edit = 'correction-successor';
  submit(store, id);
  const first = claim(store, id);
  ask(store, id, first, 'q1');
  assert.match(refusal(() => correct(store, edit, id)).message, /revises_prior_question_open/);
  assert.equal(store.hasAssignment(edit), false);
  assert.equal(park(store, id).state, 'parked');
  assert.equal(park(store, id).claim_id, first.claim_id);
  assert.equal(park(store, id).epoch, first.epoch);
  assert.equal(store.get(id).revised_by, null);
  assert.equal(answer(store, id, 'q1', 'original answer').answered, true);
  assert.match(refusal(() => correct(store, edit, id)).message, /revises_prior_question_open/);
  store.releaseWorkerClaim(id, first.claim_id, first.epoch, 'fixture acknowledged');
  const later = claim(store, id, 'later-original');
  assert.equal(later.epoch, first.epoch + 1);
  assert.equal(store.consumeAnswer(id, later.claim_id, 'q1').answer, 'original answer');
  assert.equal(correct(store, edit, id).request_id, edit);
  assert.equal(store.get(id).status, 'claimed', 'the ordinary correction does not withdraw the original');
});

test('withdrawing correction retires the original question but stop-unproved still charges its lane', () => {
  const { store } = open();
  const id = 'awaiting-withdrawal', edit = 'withdrawn-successor';
  submit(store, id);
  const first = claim(store, id);
  ask(store, id, first, 'q1');
  const remaining = store.freeLanes('local-principal', 'dot', 6, 6);
  const receipt = correct(store, edit, id, true);
  assert.equal(receipt.request_id, edit);
  assert.equal(correct(store, edit, id, true).duplicate, true);
  assert.equal(store.get(id).status, 'cancelled');
  assert.equal(store.get(id).revised_by.request_id, edit);
  assert.equal(store.get(edit).revises.request_id, id);
  const stoppedQuestion = park(store, id);
  assert.equal(stoppedQuestion.state, 'retired');
  assert.equal(stoppedQuestion.claim_id, first.claim_id);
  assert.equal(stoppedQuestion.epoch, first.epoch);
  assert.deepEqual(answer(store, id, 'q1', 'late'), { request_id: id, question_id: 'q1', disposition: 'stale' });
  const oldFinish = refusal(() => store.finish(id, first.claim_id, 'completed', 'late fixture', 'late'));
  assert.equal(code(oldFinish), 'question_parked');
  assert.match(oldFinish.message, /will not return to the queue/);
  assert.equal(report(store, id), undefined);
  assert.equal(report(store, edit), undefined);
  assert.equal(store.freeLanes('local-principal', 'dot', 6, 6), remaining);
  assert.equal(store.stopUnprovedHold(id, first.claim_id).epoch, first.epoch);
  assert.equal(store.get(id).compute_stopped, false);
});

test('reopened successor refuses changed answer bytes without spending or exposing a grant', () => {
  const file=join(home,'restart-answer.db'), id='restart-exact-answer';
  let store=new Store(file);
  try {
    submit(store,id);
    const first=claim(store,id);
    const memo='Checkpoint originally saved';
    store.progress(id,first.claim_id,'CHECKPOINT v1: '+JSON.stringify({key:'fixture-point',summary:memo,artifact_ids:[]}));
    const checkpoint=store.db.prepare('SELECT seq,intent FROM work_checkpoints WHERE request_id=?').get(id);
    ask(store,id,first,'q1'); store.releaseWorkerClaim(id,first.claim_id,first.epoch);
    answer(store,id,'q1','exact fixture answer');
    const expected=park(store,id).answer_digest;
    store.settlement.drain();store.db.close(); store=new Store(file);
    store.db.prepare('UPDATE question_parks SET answer_digest=? WHERE request_id=? AND question_id=?').run('changed fixture bytes',id,'q1');
    assert.equal(code(refusal(()=>claim(store,id,'run-b'))),'parked_answer_unverified');
    assert.equal(store.db.prepare('SELECT MAX(epoch) epoch FROM claims WHERE request_id=?').get(id).epoch,first.epoch);
    store.db.prepare('UPDATE question_parks SET answer_digest=? WHERE request_id=? AND question_id=?').run(expected,id,'q1');
    store.db.prepare('UPDATE work_checkpoints SET summary=? WHERE seq=?').run('changed checkpoint',checkpoint.seq);
    assert.equal(code(refusal(()=>claim(store,id,'run-b'))),'parked_answer_unverified');
    store.db.prepare('UPDATE work_checkpoints SET summary=? WHERE seq=?').run(memo,checkpoint.seq);
    const next=claim(store,id,'run-b');
    assert.equal(next.parked_answer.checkpoint_seq,checkpoint.seq);
    assert.equal(next.parked_answer.answer,'exact fixture answer');
    assert.equal(next.parked_answer.answer_digest,expected);
  } finally { store.db.close(); }
});

test('an unresolved legacy question is held across lease expiry and requeue', () => {
  const { store, clock } = open();
  const id = 'legacy-continuing-question';
  try {
    submit(store, id);
    const grant = claim(store, id);
    // Historic data: the continuing question existed before a park record
    // was mandatory. Do not create a successor or any outbound action.
    const askedAt = store.stamp();
    store.db.prepare(`INSERT INTO job_questions
      (request_id,question_id,claim_id,epoch,worker,subject,text,asked_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(id,'legacy-q',grant.claim_id,grant.epoch,
        'dot','local-principal','Fixture question',askedAt);
    assert.equal(park(store,id), undefined);
    assert.equal(store.correctionWaitingForQuestion(id,'claimed'),true);
    clock.t += 24 * HOUR;
    const expired=store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
    assert.equal(store.leaseExpired(expired),true);
    assert.equal(store.correctionWaitingForQuestion(id,'claimed'),true);
    assert.ok([...store.sweepStaleLeases(20)].includes(id));
    assert.equal(store.get(id).status,'queued');
    assert.equal(store.correctionWaitingForQuestion(id,'queued'),true);
    assert.equal(store.correctionWaitingForQuestion(id,'cancelled'),false);
    store.db.prepare('INSERT INTO continuing_question_declines VALUES(?,?,?,?)').run(id,'legacy-q',grant.epoch+1,store.stamp());
    assert.equal(store.correctionWaitingForQuestion(id,'queued'),true,'another epoch cannot retire this question');
    store.db.prepare('UPDATE continuing_question_declines SET epoch=? WHERE request_id=? AND question_id=?').run(grant.epoch,id,'legacy-q');
    assert.equal(store.correctionWaitingForQuestion(id,'queued'),false,'exact decline proves disposition');
  } finally { store.db.close(); }
});
