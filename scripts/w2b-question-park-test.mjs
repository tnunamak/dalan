// v3 W2.3 parked questions on the real Store: a question ends the asking run's grant, the job waits out of the queue,
// the answer makes it input_ready, a new epoch consumes the answer once, and every other end is typed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { QUESTION_PARK_MAX_MS, clarificationsUsed, questionReminderInterval } from '../src/w2-question-park.mjs';
import { poolRoom } from '../src/w1-pool.mjs';
import { inboxItem } from '../src/inbox.mjs';
import { formatGetSummary } from '../src/get-summary.mjs';
import { ownerInboxStream } from '../src/w2-owner-inbox-stream.mjs';
import { continuingEvent } from '../src/continuing-events.mjs';
import { messageFor } from '../src/destinations/t3.mjs';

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

test('a fenced-drop cap preserves a parked owner question and resumes counting after the answer', () => {
  const { store, clock } = open();
  store.limits.maxFencedClaimDropsPerJob = 1;
  const cappedRows = id => store.db.prepare("SELECT count(*) n FROM stop_unproved_holds WHERE request_id=? AND resolution='epoch_fenced_no_outside_effect'").get(id).n;
  submit(store, 'cap-park');
  const first = claim(store, 'cap-park');
  ask(store, 'cap-park', first, 'q1');
  store.sweepStaleLeases(20);
  assert.equal(cappedRows('cap-park'), 1, 'the parked epoch reached the cap');
  assert.equal(report(store, 'cap-park'), undefined, 'abandon must preserve the question');
  store.sweepStaleLeases(20);
  assert.equal(report(store, 'cap-park'), undefined, 'the queued sweep must preserve the question');
  assert.equal(park(store, 'cap-park').state, 'parked');
  assert.equal(code(refusal(() => claim(store, 'cap-park', 'run-b'))), 'job_parked');
  assert.ok(!pendingIds(store).includes('cap-park'));

  answer(store, 'cap-park', 'q1', 'Answer');
  store.sweepStaleLeases(20);
  assert.ok(pendingIds(store).includes('cap-park'), 'the successor must still be offered at the cap');
  const second = claim(store, 'cap-park', 'run-b');
  assert.equal(second.epoch, first.epoch + 1);
  assert.equal(store.consumeAnswer('cap-park', second.claim_id, 'q1').answer, 'Answer');
  clock.t += 6 * HOUR;
  store.sweepStaleLeases(20);
  assert.equal(cappedRows('cap-park'), 2, 'a later ordinary drop is counted');
  assert.match(report(store, 'cap-park')?.summary ?? '', /^fenced_claim_drop_limit:/);

  submit(store, 'cap-ordinary');
  claim(store, 'cap-ordinary');
  clock.t += 6 * HOUR;
  store.sweepStaleLeases(20);
  assert.equal(cappedRows('cap-ordinary'), 1);
  assert.match(report(store, 'cap-ordinary')?.summary ?? '', /^fenced_claim_drop_limit:/);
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

test('a requeued job still says which question is waiting and how the requester can answer', () => {
  const {store}=open(), job='project-waiting';
  submit(store,job);
  const first=claim(store,job);
  ask(store,job,first,'q-status');
  store.sweepStaleLeases(20);
  const row=store.get(job);
  assert.equal(row.status,'queued');
  const inbox=store.ownerInbox(job);
  const waiting=inbox.waiting_on_answer;
  assert.deepEqual(waiting,{question_id:'q-status',since:park(store,job).parked_at,
    message:`waiting on your answer since ${park(store,job).parked_at} (question q-status)`});
  const item=inboxItem({request_id:job,status:'queued',inbox});
  assert.equal(item.status,'waiting_on_answer');
  assert.match(item.next[1],/answer project-waiting q-status/);
  assert.match(formatGetSummary({...row,waiting_on_answer:waiting},{id:job,cli:'dalan'}),/waiting on your answer since .*q-status/);
  answer(store,job,'q-status','Continue');
  assert.equal(store.waitingOnOwnerAnswer(job),null);
});

test('one requester inbox event and one original T3 outbox route per due interval, stop on answer', () => {
  const {store,clock}=open(), job='t3-question-wait', q='q-notice';
  store.submit(payload(job),{mode:'t3',threadId:'11111111-1111-4111-8111-111111111111'},'', 'owner');
  ask(store,job,claim(store,job),q);
  store.sweepStaleLeases(20);
  const interval=questionReminderInterval();
  assert.equal(interval,600_000);
  assert.equal(questionReminderInterval('3'),180_000);
  const notice=()=>store.db.prepare('SELECT * FROM notifications WHERE request_id=? AND json_extract(body,\'$.question_reminder\')=1 ORDER BY rowid').all(job);
  const stream=()=>ownerInboxStream(store).read();
  const events=()=>store.db.prepare("SELECT seq FROM continuing_events WHERE request_id=? AND reason=? ORDER BY seq").all(job,`question:reminder:${q}`);
  clock.t=interval-1;
  assert.equal(store.sweepQuestionReminders(interval),0);
  clock.t++;
  assert.equal(store.sweepQuestionReminders(interval),1);
  assert.equal(events().length,1);
  assert.equal(notice().length,1);
  const [first]=notice();
  assert.equal(first.kind,'blocker');
  const text=messageFor(first,{});
  assert.match(text,/dalan answer t3-question-wait q-notice/);
  assert.doesNotMatch(text,/Which option/,'the delayed wake does not repeat worker text');
  assert.ok(stream().events.some(e=>e.sequence===events()[0].seq&&e.kind==='question_open'));
  store.db.prepare("UPDATE notifications SET state='delivered' WHERE id=?").run(first.id);
  clock.t=2*interval-1;
  assert.equal(store.sweepQuestionReminders(interval),0);
  clock.t++;
  assert.equal(store.sweepQuestionReminders(interval),1);
  assert.equal(notice().length,2);
  clock.t=3*interval;
  assert.equal(store.sweepQuestionReminders(interval),0,'the second delay doubles');
  answer(store,job,q,'Continue');
  assert.equal(store.startAttempt(notice()[1].id,null),null,'a previously due wake cannot begin after the answer');
  assert.ok(!stream().events.some(e=>events().some(row=>row.seq===e.sequence)));
  clock.t=10*interval;
  assert.equal(store.sweepQuestionReminders(interval),0);
});

test('an inbox-only question gets a reminder without changing route; a held reminder does not pile up', () => {
  const {store,clock}=open(), job='poll-question';
  submit(store,job);
  ask(store,job,claim(store,job),'q-poll');
  store.sweepStaleLeases(20);
  const interval=questionReminderInterval();
  clock.t=interval;
  assert.equal(store.sweepQuestionReminders(interval),1);
  const notices=()=>store.db.prepare("SELECT kind FROM notifications WHERE request_id=? AND json_extract(body,'$.question_reminder')=1").all(job);
  assert.deepEqual(notices().map(row=>row.kind),['wait'],'no outbound wake for inbox-only delivery');
  clock.t=2*interval;
  assert.equal(store.sweepQuestionReminders(interval),1);
  assert.equal(notices().length,1);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM continuing_events WHERE request_id=? AND reason=?").get(job,'question:reminder:q-poll').n,1,'a held wake does not stack inbox events');
  assert.equal(store.ownerInbox(job).waiting_on_answer.question_id,'q-poll');
  store.cancel(job);
  clock.t=10*interval;
  assert.equal(store.sweepQuestionReminders(interval),0);
});

test('each parked question on a recovered job is reported and reminded independently', () => {
  const {store,clock}=open(), job='many-waiting';
  store.submit(payload(job),{mode:'t3',threadId:'22222222-2222-4222-8222-222222222222'},'', 'owner');
  ask(store,job,claim(store,job),'q-a');
  store.sweepStaleLeases(20);
  // Seed a second recovered park directly; ordinary claims must not bypass an open park.
  store.db.prepare(`INSERT INTO job_questions(request_id,question_id,claim_id,epoch,worker,subject,text,asked_at,purpose)
    SELECT request_id,'q-b',claim_id,epoch+1,worker,subject,'Second fixture question',asked_at,purpose FROM job_questions WHERE request_id=? AND question_id='q-a'`).run(job);
  store.db.prepare(`INSERT INTO question_parks(request_id,question_id,epoch,claim_id,purpose,respondent,parked_at,expires_ms,state)
    SELECT request_id,'q-b',epoch+1,claim_id,purpose,respondent,parked_at,expires_ms,state FROM question_parks WHERE request_id=? AND question_id='q-a'`).run(job);
  const interval=questionReminderInterval();
  clock.t=interval;
  assert.equal(store.sweepQuestionReminders(interval),2);
  const notices=store.db.prepare("SELECT * FROM notifications WHERE request_id=? AND json_extract(body,'$.question_reminder')=1 ORDER BY rowid").all(job);
  assert.equal(notices.length,2);
  assert.ok(store.startAttempt(notices[0].id,null),'first question gets its own dispatchable notice');
  assert.ok(store.startAttempt(notices[1].id,null),'second question gets its own dispatchable notice');
  const events=store.db.prepare("SELECT seq FROM continuing_events WHERE request_id=? AND reason LIKE 'question:reminder:%' ORDER BY seq").all(job);
  const visible=()=>ownerInboxStream(store).read().events.map(e=>e.sequence);
  assert.ok(events.every(row=>visible().includes(row.seq)),'both question-specific reminders are visible');
  const inbox=store.ownerInbox(job);
  assert.equal(inbox.waiting_on_answer.question_id,'q-a','singular field keeps the oldest for compatibility');
  assert.deepEqual(inbox.waiting_on_answers.map(q=>q.question_id),['q-a','q-b']);
  const item=inboxItem({request_id:job,status:'queued',inbox});
  assert.match(item.next.join('\n'),/answer many-waiting q-b/);
  assert.match(formatGetSummary({...store.get(job),...inbox},{id:job,cli:'dalan'}),/waiting on your answer since .*q-b/);
  answer(store,job,'q-a','Continue');
  assert.ok(!visible().includes(events[0].seq),'answer retires only the matching reminder');
  assert.ok(visible().includes(events[1].seq));
  assert.equal(store.ownerInbox(job).waiting_on_answer.question_id,'q-b');
});

test('the human-only headline is for the operator, not the owner agent', () => {
  const {store,clock}=open(),job='operator-wait';
  submit(store,job);
  ask(store,job,claim(store,job),'q-human','human_decision');
  store.sweepStaleLeases(20);
  const inbox=store.ownerInbox(job);
  assert.equal(inbox.waiting_on_answer.human_only,true);
  assert.match(inbox.waiting_on_answer.message,/human operator.*q-human/);
  assert.doesNotMatch(formatGetSummary({...store.get(job),...inbox},{id:job,cli:'dalan'}),/waiting on your answer|dalan answer operator-wait/);
  assert.match(inboxItem({request_id:job,status:'queued',inbox}).text,/human operator.*q-human/);
  assert.equal(code(refusal(()=>answer(store,job,'q-human','Cannot authorize'))),'FORBIDDEN');
  const interval=questionReminderInterval();
  clock.t=2*interval;
  assert.equal(store.sweepQuestionReminders(interval),0);
});
test('review: answered original event should not be projected as another recovered question', () => {
  const {store}=open(),job='review_mismatch';
  submit(store,job); ask(store,job,claim(store,job),'q-a'); store.sweepStaleLeases(20);
  store.db.prepare(`INSERT INTO job_questions(request_id,question_id,claim_id,epoch,worker,subject,text,asked_at,purpose)
      SELECT request_id,'q-b',claim_id,epoch+1,worker,subject,'Other question',asked_at,purpose FROM job_questions WHERE request_id=? AND question_id='q-a'`).run(job);
  store.db.prepare(`INSERT INTO question_parks(request_id,question_id,epoch,claim_id,purpose,respondent,parked_at,expires_ms,state)
      SELECT request_id,'q-b',epoch+1,claim_id,purpose,respondent,parked_at,expires_ms,state FROM question_parks WHERE request_id=? AND question_id='q-a'`).run(job);
  const laterGrant=store.db.prepare("SELECT claim_id,epoch FROM job_questions WHERE request_id=? AND question_id='q-b'").get(job);
  continuingEvent(store.db,job,'question_open',store.stamp(),laterGrant,'question:ask:q-b');
  const later=store.db.prepare("SELECT seq FROM continuing_events WHERE request_id=? AND reason='question:ask:q-b'").get(job);
  const earlier=store.db.prepare("SELECT seq FROM continuing_events WHERE request_id=? AND reason='question:ask:q-a'").get(job);
  assert.ok(earlier?.seq);
  assert.ok(ownerInboxStream(store).read().events.some(e=>e.sequence===earlier.seq));
  assert.ok(ownerInboxStream(store).read().events.some(e=>e.sequence===later.seq));
  answer(store,job,'q-a','Continue');
  assert.equal(store.ownerInbox(job).waiting_on_answer.question_id,'q-b');
  assert.equal(ownerInboxStream(store).read().events.some(e=>e.sequence===earlier.seq),false,'the answered q-a ask must not remain visible solely because q-b is open');
  assert.ok(ownerInboxStream(store).read().events.some(e=>e.sequence===later.seq),'q-b original ask remains visible');
  store.db.close();
});

test('a still-open human-only original ask remains in the owner inbox', () => {
  const {store}=open(),job='human-original-projection';
  submit(store,job);ask(store,job,claim(store,job),'q-human','human_decision');
  store.sweepStaleLeases(20);
  const {seq}=store.db.prepare("SELECT seq FROM continuing_events WHERE request_id=? AND reason='question:ask:q-human'").get(job);
  assert.ok(ownerInboxStream(store).read().events.some(row=>row.sequence===seq));
  assert.equal(store.ownerQuestionFields(job).waiting_on_answer.human_only,true);
  store.db.close();
});

test('worker-break deadline reads exact ordinary plural fields without delivering another notice', () => {
  // Exercise the server's actual pure projection without importing the listener.
  const source=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const body=source.match(/^function activeBreakWait\([\s\S]*?^}/m)?.[0];
  assert.ok(body);
  const {store}=open(),job='question-break-projection';
  submit(store,job);ask(store,job,claim(store,job),'q-break');
  store.sweepStaleLeases(20);
  const project=new Function('store','breakWaitReply',body+'\nreturn activeBreakWait;')(
    {holdingBreak:()=>({id:9}),ownerQuestionFields:id=>store.ownerQuestionFields(id),continuingAttribution:()=>({})},
    (id,ids,notice)=>({status:'worker_break',break_id:id,request_ids:ids,notice}));
  const row=store.get(job);
  const ordinary=store.ownerQuestionFields(job);
  const getNoticeCount=()=>store.db.prepare('SELECT count(*) AS n FROM notifications WHERE request_id=?').get(job).n;
  const count=getNoticeCount();
  const reply=project(row,{includeQuestions:true});
  assert.equal(reply.status,'worker_break');
  assert.deepEqual(reply.waiting_on_answer,ordinary.waiting_on_answer);
  assert.deepEqual(reply.waiting_on_answers,ordinary.waiting_on_answers);
  assert.equal(Object.hasOwn(project(row),'waiting_on_answers'),false,'non-deadline break projection is unchanged');
  assert.equal(project({...row,status:'finished'},{includeQuestions:true}),null);
  assert.equal(getNoticeCount(),count);
  store.db.close();
});

test('unreadable exact ask produces one typed gap without hiding healthy asks', () => {
  const {store}=open(), bad='bad-question-lookup', good='healthy-question-lookup';
  try {
    submit(store,bad); ask(store,bad,claim(store,bad),'q-bad');
    submit(store,good); ask(store,good,claim(store,good),'q-good');
    store.sweepStaleLeases(20);
    const seq=id=>store.db.prepare("SELECT seq FROM continuing_events WHERE request_id=? AND reason GLOB 'question:ask:*'").get(id).seq;
    const snapshot=()=>store.db.prepare("SELECT count(*) AS n FROM notifications").get().n;
    const count=snapshot(), real=store.waitingOnOwnerAnswer.bind(store), calls=[];
    store.waitingOnOwnerAnswer=(id,q)=>{
      calls.push([id,q]);
      if(id===bad) throw new Error('fixture: exact lookup unreadable');
      return real(id,q);
    };
    const page=ownerInboxStream(store).read();
    assert.deepEqual(calls,[[bad,'q-bad'],[good,'q-good']]);
    assert.deepEqual(page.events.map(e=>e.sequence),[seq(good)]);
    assert.deepEqual(page.gaps.map(g=>[g.sequence,g.reason]),[[seq(bad),'state_unreadable']]);
    assert.equal(snapshot(),count,'projection must not emit another notification');
  } finally { store.db.close(); }
});

test('unreadable exact reminder produces one typed gap without hiding healthy reminders or asks', () => {
  const {store,clock}=open(), bad='bad-reminder-lookup', good='healthy-reminder-lookup';
  try {
    submit(store,bad); ask(store,bad,claim(store,bad),'q-bad');
    submit(store,good); ask(store,good,claim(store,good),'q-good');
    store.sweepStaleLeases(20);
    const interval=questionReminderInterval();
    clock.t=interval;
    assert.equal(store.sweepQuestionReminders(interval),2);
    const seq=(id,reason)=>store.db.prepare('SELECT seq FROM continuing_events WHERE request_id=? AND reason=?').get(id,reason).seq;
    const expected=[seq(bad,'question:ask:q-bad'),seq(good,'question:ask:q-good'),seq(good,'question:reminder:q-good')].sort((a,b)=>a-b);
    const unreadable=seq(bad,'question:reminder:q-bad');
    const notifications=()=>store.db.prepare('SELECT id,state,attempts FROM notifications ORDER BY id').all();
    const before=notifications();
    const reminder=store.questionReminderCurrent.bind(store), lookup=store.waitingOnOwnerAnswer.bind(store);
    let inReminder=false,hits=0;
    store.questionReminderCurrent=(id,q)=>{
      inReminder=true;
      try { return reminder(id,q); } finally { inReminder=false; }
    };
    store.waitingOnOwnerAnswer=(id,q)=>{
      if(inReminder&&id===bad&&q==='q-bad') {
        hits++;
        throw Object.assign(new Error('fixture lookup I/O failure'),{code:'EIO'});
      }
      return lookup(id,q);
    };
    const page=ownerInboxStream(store).read();
    assert.equal(hits,1);
    assert.deepEqual(page.events.map(e=>e.sequence),expected);
    assert.deepEqual(page.gaps.map(g=>[g.sequence,g.reason]),[[unreadable,'state_unreadable']]);
    assert.deepEqual(notifications(),before,'reading the projection must not enqueue or attempt delivery');
  } finally { store.db.close(); }
});

// The asking run was told to release. If the question then ends the job (declined, or its time ran out) before that
// release arrives, the release is still that run's word that it stopped: it frees the place, and only for that run.
test('release after a declined or expired question frees the asking run place, only for that run', () => {
  for (const [id, end] of [['dec-rel', s => s.declineContinuingQuestion('dec-rel', 'owner', 'q1')],
                           ['exp-rel', (s, clock) => { clock.t += QUESTION_PARK_MAX_MS + HOUR; s.settlement.drain(); }]]) {
    const { store, clock } = open();
    submit(store, id);
    const first = claim(store, id);
    ask(store, id, first, 'q1');
    const room = poolRoom(store, 'dot');
    end(store, clock);
    assert.equal(store.get(id).status, 'finished', id);
    assert.equal(poolRoom(store, 'dot'), room, `${id}: ending the job alone does not free the place`);
    const before = report(store, id);
    // An old epoch, another claim and a foreign worker are refused and change nothing.
    assert.match(refusal(() => store.releaseWorkerClaim(id, first.claim_id, first.epoch + 1)).message, /epoch is not current/, id);
    refusal(() => store.releaseWorkerClaim(id, 'claim_foreign', first.epoch));
    refusal(() => store.releaseWorkerClaim(id, first.claim_id, first.epoch, 'not mine', { subject: 'local-principal', worker: 'heron' }));
    assert.equal(poolRoom(store, 'dot'), room, `${id}: a refused release frees nothing`);
    assert.equal(store.stopUnprovedHold(id, first.claim_id).reason, 'question_parked', id);
    // The holder's release frees exactly its place; the finished job and its report stay as they are.
    assert.match(refusal(() => store.releaseWorkerClaim(id, first.claim_id, first.epoch, 'parked, now stopping')).message,
      /^This job has ended\. Nothing more to do; its place is free\.$/, id);
    assert.equal(poolRoom(store, 'dot'), room + 1, `${id}: the release frees the place`);
    assert.equal(store.stopUnprovedHold(id, first.claim_id), null, id);
    assert.deepEqual(report(store, id), before, `${id}: report unchanged`);
    assert.equal(store.get(id).status, 'finished', id);
    // A second release of the same run gives the same calm answer and changes nothing.
    assert.match(refusal(() => store.releaseWorkerClaim(id, first.claim_id, first.epoch)).message,
      /^This job has ended\. Nothing more to do; its place is free\.$/, id);
    assert.equal(poolRoom(store, 'dot'), room + 1, id);
    assert.deepEqual(report(store, id), before, id);
  }
  // The owner-abandon exception beside the cancelled branch stays: that release is not stop proof.
  const { store } = open();
  submit(store, 'dec-abandoned');
  const first = claim(store, 'dec-abandoned');
  ask(store, 'dec-abandoned', first, 'q1');
  store.declineContinuingQuestion('dec-abandoned', 'owner', 'q1');
  store.db.prepare("UPDATE stop_unproved_holds SET reason='owner_abandoned: fixture' WHERE request_id='dec-abandoned'").run();
  const room = poolRoom(store, 'dot');
  assert.match(refusal(() => store.releaseWorkerClaim('dec-abandoned', first.claim_id, first.epoch)).message,
    /its place is taken until the stop of its run is proved/);
  assert.equal(poolRoom(store, 'dot'), room, 'an owner-abandoned run keeps its place');
  assert.ok(store.stopUnprovedHold('dec-abandoned', first.claim_id));
});

// A later run took the answered job and still holds it at the job deadline: the deadline must not close it as
// input_ready_deadline ("no new run took the job"). It follows the ordinary claimed-job deadline instead.
test('job deadline with a successor holding the answered job follows the ordinary claimed deadline', () => {
  const { store, clock } = open();
  submit(store, 'succ-deadline');
  const first = claim(store, 'succ-deadline');
  ask(store, 'succ-deadline', first, 'q1');
  store.releaseWorkerClaim('succ-deadline', first.claim_id, first.epoch);
  answer(store, 'succ-deadline', 'q1', 'Use option B');
  clock.t = store.settlement.config.horizonMs - 30 * 60_000;
  const next = claim(store, 'succ-deadline', 'run-b');
  assert.equal(next.parked_answer.answer, 'Use option B');
  // Before the deadline the successor must still read the answer before finishing as completed.
  assert.equal(code(refusal(() => store.finish('succ-deadline', next.claim_id, 'completed', 'done', 'ok'))), 'QUESTION_OPEN');
  clock.t += 31 * 60_000;
  store.settlement.drain();
  const job = store.db.prepare('SELECT status,cancelled_reason FROM assignments WHERE request_id=?').get('succ-deadline');
  assert.deepEqual({ ...job }, { status: 'cancelled', cancelled_reason: 'settlement_deadline' },
    'the ordinary claimed deadline, not a blocked no-successor report');
  assert.equal(report(store, 'succ-deadline'), undefined, 'no input_ready_deadline report');
  assert.notEqual(park(store, 'succ-deadline').state, 'no_successor');
  // The holding run's finish is taken the ordinary way: refused as assignment_cancelled, output kept as late evidence.
  assert.match(refusal(() => store.finish('succ-deadline', next.claim_id, 'completed', 'done', 'the successor result')).message,
    /assignment_cancelled.*kept as audit evidence only/);
  const late = store.db.prepare('SELECT claim_id,epoch,summary,result FROM late_evidence WHERE request_id=?').all('succ-deadline');
  assert.deepEqual(late.map(row => ({ ...row })),
    [{ claim_id: next.claim_id, epoch: next.epoch, summary: 'done', result: 'the successor result' }]);
});

// A successor took the answered job and gave it back without reading the answer: at the deadline the report must
// not say no new run took it.
test('job deadline after a successor gave the answered job back unread says no run read the answer', () => {
  const { store, clock } = open();
  submit(store, 'succ-returned');
  const first = claim(store, 'succ-returned');
  ask(store, 'succ-returned', first, 'q1');
  store.releaseWorkerClaim('succ-returned', first.claim_id, first.epoch);
  answer(store, 'succ-returned', 'q1', 'Accepted');
  const next = claim(store, 'succ-returned', 'run-b');
  store.releaseWorkerClaim('succ-returned', next.claim_id, next.epoch, 'gave it back unread');
  clock.t += store.settlement.config.horizonMs + HOUR;
  store.settlement.drain();
  assert.equal(park(store, 'succ-returned').state, 'no_successor');
  assert.match(report(store, 'succ-returned').summary, /^input_ready_deadline: the question was answered, but no new run read the answer before its deadline$/);
  assert.equal(store.db.prepare("SELECT answer FROM job_questions WHERE request_id='succ-returned'").get().answer, 'Accepted');
});
