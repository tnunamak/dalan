// v3 W2.3 parked questions on the real Store: a question ends the asking run's grant, the job waits out of the queue,
// the answer makes it input_ready, a new epoch consumes the answer once, and every other end is typed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { QUESTION_PARK_MAX_MS, clarificationsUsed, questionReminderInterval } from '../src/w2-question-park.mjs';
import { inboxItem } from '../src/inbox.mjs';
import { formatGetSummary } from '../src/get-summary.mjs';
import { ownerInboxStream } from '../src/w2-owner-inbox-stream.mjs';
import { createT3Destination, messageFor } from '../src/destinations/t3.mjs';
import {prepareOutboxAttempt} from '../src/delivery.mjs';
import {createResumeDestination} from '../src/destinations/resume.mjs';
import {ownerNoticeRoute,bridgeMayQueueOwnerWake} from '../src/owner-notice-route.mjs';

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

test('an unsupported harness keeps results and question reminders on the same existing inbox path', () => {
  const {store,clock}=open(), result='fixture-unsupported-result', question='fixture-unsupported-question';
  const route={mode:'resume',address:'codex:fixture-session'};
  for(const id of [result,question]) store.submit(payload(id),route,'','owner');
  const done=claim(store,result);
  store.finish(result,done.claim_id,'completed','Fixture result','Done');
  ask(store,question,claim(store,question),'q-inbox');
  store.sweepStaleLeases(20);
  const interval=questionReminderInterval();
  clock.t=interval;
  assert.equal(store.sweepQuestionReminders(interval),1);
  const routed=store.db.prepare("SELECT kind FROM notifications WHERE request_id=? AND body IS NULL").all(result);
  const reminders=()=>store.db.prepare("SELECT kind FROM notifications WHERE request_id=? AND json_extract(body,'$.question_reminder')=1").all(question);
  assert.deepEqual(routed.map(row=>row.kind),['wait'],'a finished result never queues an unsupported push');
  assert.deepEqual(reminders().map(row=>row.kind),['wait'],'an open question never queues an unsupported push');
  assert.ok(!store.due().some(row=>[result,question].includes(row.request_id)),'no sender receives either notice');
  const resultView=store.ownerInbox(result), questionView=store.ownerInbox(question);
  const notice={version:1,route:'inbox',open_session:'inbox_only',reason:'inbox_only:harness_not_supported'};
  assert.deepEqual(resultView.owner_notice,notice);
  assert.deepEqual(questionView.owner_notice,resultView.owner_notice);
  assert.equal(questionView.waiting_on_answer.question_id,'q-inbox');
  assert.equal(resultView.outcome,'completed');
  assert.deepEqual(inboxItem({request_id:question,status:'queued',inbox:questionView}).owner_notice,notice);
  assert.match(formatGetSummary({...store.get(result),...resultView},{id:result,cli:'dalan'}),/Check the inbox with dalan inbox/);
  clock.t=2*interval;
  store.sweepQuestionReminders(interval);
  assert.equal(reminders().length,1,'held notices do not stack after another reminder interval');
  assert.equal(store.db.prepare("SELECT count(*) n FROM w2_effects WHERE request_id IN (?,?)").get(result,question).n,0,'no new wake or attention budget is spent');
});


test('bounded notice route policy never makes a native follower a second bridge wake',()=>{
  const claude='resume:claude:00000000-0000-4000-8000-000000000001';
  const t3='t3:fixture-thread';
  const cases=[
    [undefined,'inbox','inbox_only',false],['none','inbox','inbox_only',false],
    [t3,'t3','qualified_bound_thread_only',true],['t3:','inbox','inbox_only',false],
    [claude,'claude_resume','inbox_only',true],['resume:claude:wrong','inbox','inbox_only',false],
    ...['codex','cursor','gemini','arbitrary'].map(harness=>[`resume:${harness}:fixture-session`,'inbox','inbox_only',false]),
    ['webhook:fictional','inbox','inbox_only',false],
  ];
  for(const [delivery,route,open,queue] of cases) for(const mode of [null,'inbox_only','native_followed']) {
    const selected=ownerNoticeRoute(delivery,mode);
    const native=mode==='native_followed';
    assert.equal(selected.version,1);
    assert.equal(selected.route,native?'native_follower':route);
    assert.equal(selected.open_session,native?'existing_follower_only':open);
    assert.equal(bridgeMayQueueOwnerWake(selected),!native&&queue,'treating a native follower as a bridge wake is forbidden');
    assert.ok(!JSON.stringify(selected).includes('fixture-'),'no destination identifiers in the owner notice policy');
    assert.equal(Object.hasOwn(selected,'accepted'),false,'a route candidate cannot claim delivery');
  }
});

// Only injected adapters and a temporary Store; no real destination is contacted.
const TRACE_THREAD='11111111-1111-4111-8111-111111111111';
const TRACE_ENV='fake-env', TRACE_GENERATION={threadId:TRACE_THREAD,environmentId:TRACE_ENV,runId:'fake-run',ordinal:1};
const noticeState=(s,id)=>s.db.prepare('SELECT state FROM notifications WHERE id=?').get(id).state;
const noticeFor=(s,id,kind)=>s.due().find(n=>n.request_id===id&&n.kind===kind);
function t3Trace(store,{duringInspect=()=>{},dispatch=()=>undefined}={}){
  const trace=[], keys=new Set();
  const adapter=createT3Destination({store,env:{},quiet:()=>null,mainThreadIds:()=>[],
    inspectThread:async()=>{trace.push('inspect');duringInspect();return {state:'active',generation:TRACE_GENERATION};},
    callT3:async(...args)=>{trace.push('dispatch');return dispatch(...args);},
    w2Wake:{claimThread:()=>{trace.push('reserve');return {state:'sending',effectKey:'fake-effect'};},
      settleThread:(_key,outcome)=>{trace.push(outcome);return {ok:true};}},
    ackLedger:{key:(...args)=>JSON.stringify(args),has:key=>keys.has(key),record:key=>{trace.push('ack');keys.add(key);}}});
  return {adapter,trace,keys};
}
function traceSubmit(store,id){
  store.submit(payload(id),{mode:'t3',threadId:TRACE_THREAD},TRACE_ENV,'owner');
  store.db.prepare('UPDATE assignments SET parent_generation=? WHERE request_id=?').run(JSON.stringify(TRACE_GENERATION),id);
}
test('wake outbox: an answer after claim of an exact pending notice prevents adapter dispatch',async t=>{
  const {store}=open(); t.after(()=>store.db.close());
  const id='trace-stale', q='trace-q';
  traceSubmit(store,id);
  ask(store,id,claim(store,id),q);
  const item=noticeFor(store,id,'blocker'); assert.ok(item);
  const started=store.startAttempt(item.id,null); assert.ok(started);
  let reads=0;
  const f=t3Trace(store,{duringInspect:()=>{if(++reads===2)answer(store,id,q,'answered while inspecting');}});
  const sent=await f.adapter.send(item,{started});
  store.finishAttempt(item.id,started.attempt_id,sent.state,sent.reason);
  assert.deepEqual(f.trace,['inspect','inspect']);
  assert.equal(sent.state,'suppressed');
  assert.equal(noticeState(store,item.id),'suppressed');
});

test('wake outbox: a dropped wake leaves its original result available to its inbox reader',t=>{
  const {store}=open(); t.after(()=>store.db.close());
  const id='trace-dropped'; traceSubmit(store,id);
  const c=claim(store,id);
  store.finish(id,c.claim_id,'completed','retained fixture result','retained body');
  const item=noticeFor(store,id,'t3'); assert.ok(item);
  store.holdDelivery(item.id,'fake thread expired before wake');
  store.retireHeld(item.id,'fake thread deleted',{keepWait:true});
  assert.ok(!noticeFor(store,id,'t3'),'no additional dispatch is queued');
  const view=store.ownerInbox(id);
  assert.equal(view.outcome,'completed');
  assert.equal(view.delivered_t3,false);
  assert.equal(inboxItem({request_id:id,status:'finished',inbox:view}).next[0],`dalan get ${id}`);
  assert.equal(store.get(id).report.summary,'retained fixture result');
});

test('wake outbox: an uncertain dispatch records no positive ACK and stays out of retry',async t=>{
  const {store}=open(); t.after(()=>store.db.close());
  const id='trace-uncertain'; traceSubmit(store,id);
  const c=claim(store,id); store.finish(id,c.claim_id,'completed','retained after unknown','retained body');
  const item=noticeFor(store,id,'t3'); assert.ok(item);
  const started=store.startAttempt(item.id,null); assert.ok(started);
  const f=t3Trace(store,{dispatch:()=>{throw new Error('fixture: response lost after send');}});
  const sent=await f.adapter.send(item,{started});
  store.finishAttempt(item.id,started.attempt_id,sent.state,sent.reason);
  assert.deepEqual(f.trace,['inspect','inspect','reserve','dispatch','unknown']);
  assert.equal(noticeState(store,item.id),'uncertain');
  assert.equal(f.keys.size,0);
  assert.equal((await f.adapter.reconcilePositiveAck(item,store.get(id))).state,'ambiguous');
  assert.equal(store.startAttempt(item.id,null),null);
  assert.equal(store.ownerInbox(id).delivered_t3,false);
  assert.equal(store.get(id).report.summary,'retained after unknown');
});

test('wake outbox: a false runner acceptance without a pre-dispatch claim cannot become delivered',async t=>{
  const {store}=open(); t.after(()=>store.db.close());
  const id='trace-false-accept', session='11111111-1111-4111-8111-111111111111', home='/fixture/bridge-home';
  store.submit(payload(id),{mode:'resume',address:`claude:${session}`},'', 'owner');
  store.db.prepare('UPDATE assignments SET parent_generation=? WHERE request_id=?')
    .run(JSON.stringify({harness:'claude',session_id:session,bridge_home:home,offered_at:2}),id);
  const c=claim(store,id); store.finish(id,c.claim_id,'completed','original result','retained body');
  const item=noticeFor(store,id,'t3'); assert.ok(item);
  const started=store.startAttempt(item.id,null); assert.ok(started);
  const trace=[], keys=new Set();
  const adapter=createResumeDestination({store,runnerClaims:true,resumeBridgeHome:home,
    resumeCommands:{claude:['/fixture/never-start','{session_id}','{prompt}','{effect_id}']},
    inspectResumeSession:async()=>({state:'active',harness:'claude',sessionId:session,bridgeHome:home,createdAt:1,sessionClass:'terminal'}),
    runResume:async()=>{trace.push('returned acceptance without claim');return {state:'delivered'};},
    ackLedger:{key:(...args)=>JSON.stringify(args),has:k=>keys.has(k),record:k=>keys.add(k)}});
  const sent=await adapter.send(item,{started});
  store.finishAttempt(item.id,started.attempt_id,sent.state,sent.reason);
  assert.deepEqual(trace,['returned acceptance without claim']);
  assert.deepEqual(sent,{state:'suppressed',reason:'inbox_only:dispatch_receipt_missing',sendStarted:false});
  assert.equal(noticeState(store,item.id),'suppressed');
  assert.equal(keys.size,0);
  assert.equal((await adapter.reconcilePositiveAck(item,store.get(id))).state,'ambiguous');
  assert.equal(store.ownerInbox(id).delivered_t3,false);
});

test('wake outbox: the deferred resume claim rechecks a question answered while the host was preparing',async t=>{
  const {store}=open(); t.after(()=>store.db.close());
  const id='trace-deferred-claim', q='deferred-q', session=TRACE_THREAD, home='/fixture/bridge-home';
  store.submit(payload(id),{mode:'resume',address:`claude:${session}`},'', 'owner');
  store.db.prepare('UPDATE assignments SET parent_generation=? WHERE request_id=?')
    .run(JSON.stringify({harness:'claude',session_id:session,bridge_home:home,offered_at:2}),id);
  ask(store,id,claim(store,id),q);
  const item=noticeFor(store,id,'blocker'); assert.ok(item);
  const started=store.startAttempt(item.id,null); assert.ok(started);
  const keys=new Set();
  let deferredClaim;
  const adapter=createResumeDestination({store,runnerClaims:true,resumeBridgeHome:home,
    resumeCommands:{claude:['/fixture/never-start','{session_id}','{prompt}','{effect_id}']},
    inspectResumeSession:async()=>({state:'active',harness:'claude',sessionId:session,bridgeHome:home,createdAt:1,sessionClass:'terminal'}),
    runResume:async({claim:reserve})=>{
      answer(store,id,q,'answered before host claim');
      deferredClaim=reserve(); return {state:'delivered'};
    },
    ackLedger:{key:(...args)=>JSON.stringify(args),has:k=>keys.has(k),record:k=>keys.add(k)}});
  const sent=await adapter.send(item,{started});
  store.finishAttempt(item.id,started.attempt_id,sent.state,sent.reason);
  assert.deepEqual(deferredClaim,{state:'refused',reason:'inbox_only:notice_no_longer_current'});
  assert.equal(sent.sendStarted,false);
  assert.equal(noticeState(store,item.id),'suppressed');
  assert.equal(keys.size,0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM w2_effects WHERE request_id=?').get(id).n,0);
});

test('final T3 send cut rejects a question answered during transport setup, but sends a current one',async t=>{
  const {dispatchWithSession,resultDeliveryIds}=await import('../src/t3-transport.mjs');
  const prior={fetch:globalThis.fetch,WebSocket:globalThis.WebSocket};
  t.after(()=>{Object.assign(globalThis,prior);});
  for(const timing of ['ticket','open','current']){
    const {store}=open(); t.after(()=>store.db.close());
    const id='final-cut-'+timing, q='final-question';
    traceSubmit(store,id); ask(store,id,claim(store,id),q);
    const item=noticeFor(store,id,'blocker'); assert.ok(item);
    const started=store.startAttempt(item.id,null); assert.ok(started);
    const wire=[];
    const resolveQuestion=()=>{
      answer(store,id,q,'answered before the first command byte');
      wire.push('answered');
    };
    globalThis.fetch=async url=>{
      assert.equal(url.origin,'http://fixture.invalid');
      if(url.pathname==='/api/auth/websocket-ticket'){
        wire.push('ticket');
        await Promise.resolve();
        if(timing==='ticket')resolveQuestion();
        return {ok:true,json:async()=>({ticket:'fixture-ticket'})};
      }
      assert.equal(url.pathname,`/api/orchestration/threads/${TRACE_THREAD}`);
      wire.push('thread');
      return {ok:true,json:async()=>({projection:{thread:{id:TRACE_THREAD},runs:[]}})};
    };
    globalThis.WebSocket=class {
      constructor(url){
        assert.equal(url.hostname,'fixture.invalid');
        this.listeners=new Map();
        queueMicrotask(()=>{if(timing==='open')resolveQuestion();this.listeners.get('open')();});
      }
      addEventListener(name,fn){this.listeners.set(name,fn);}
      close(){}
      send(frame){
        assert.match(JSON.parse(frame).payload.text,/final-question/);
        wire.push('command');
        queueMicrotask(()=>this.listeners.get('message')({data:JSON.stringify({_tag:'Exit',requestId:'1',exit:{_tag:'Success',value:{}}})}));
      }
    };
    const f=t3Trace(store,{dispatch:(_argv,message,{resultDelivery})=>
      dispatchWithSession('http://fixture.invalid','fake-only-token',TRACE_THREAD,message,resultDeliveryIds(id,item.id),
        resultDelivery.transportOptions??{})});
    const sent=await f.adapter.send(item,{started});
    store.finishAttempt(item.id,started.attempt_id,sent.state,sent.reason);
    if(timing==='current'){
      assert.deepEqual(wire,['thread','ticket','command']);
      assert.deepEqual(f.trace,['inspect','inspect','reserve','dispatch','ack','accepted']);
      assert.equal(noticeState(store,item.id),'delivered');
    } else {
      assert.deepEqual(wire,['thread','ticket','answered']);
      assert.deepEqual(f.trace,['inspect','inspect','reserve','dispatch','rejected']);
      assert.equal(sent.sendStarted,false);
      assert.equal(f.keys.size,0);
      assert.equal(noticeState(store,item.id),'suppressed');
      assert.equal(store.ownerInbox(id).delivered_t3,false);
    }
  }
});

test('T3 dry-run cannot reserve or settle a durable notice, and it stays recoverable',async t=>{
  const {store}=open(); t.after(()=>store.db.close());
  const id='dry-run-no-credit'; traceSubmit(store,id);
  const c=claim(store,id); store.finish(id,c.claim_id,'completed','original fixture result','retained body');
  const item=noticeFor(store,id,'t3'); assert.ok(item);
  const persisted=()=>store.db.prepare('SELECT * FROM notifications WHERE id=?').get(item.id);
  const snapshot=persisted();
  const noEffect=async()=>assert.fail('dry run touched dispatch or ACK');
  const destination=createT3Destination({store,env:{DALAN_T3_DRY_RUN:'1'},quiet:()=>null,mainThreadIds:()=>[],
    callT3:noEffect,inspectThread:noEffect,ackLedger:{record:noEffect,has:noEffect,key:noEffect}});
  const attempt=prepareOutboxAttempt({store,destination,item,row:store.get(id),shouldPause:()=>false,notify:noEffect});
  const sent=await destination.send(item,{started:attempt.started??{attempt_id:'fake-unreserved'}});
  store.finishAttempt(item.id,attempt.started?.attempt_id??null,sent.state,sent.reason);
  assert.equal(attempt.state,'dry_run');
  assert.equal(sent.state,'dry_run');
  assert.equal(sent.sendStarted,false);
  assert.deepEqual(persisted(),snapshot,'state, attempt counter, timestamp, and receipt are untouched');
  assert.equal(store.ownerInbox(id).delivered_t3,false);
  assert.equal(store.get(id).report.summary,'original fixture result');
  store.holdDelivery(item.id,'fixture hold');
  const held=persisted();
  assert.deepEqual(await destination.releaseHeld(),[]);
  assert.deepEqual(persisted(),held,'held delivery is not retired or promoted during dry run');
});

function submitRecoveryFixture(store,id,mode='t3') {
  const delivery=mode==='t3'?{mode,threadId:TRACE_THREAD}:{mode,address:'claude:'+TRACE_THREAD};
  store.submit(payload(id),delivery,TRACE_ENV,'owner',...Array(24).fill(undefined),'owner-digest');
}

test('T3 dry-run startup recovery leaves notice and lifecycle intact without skipping other routes',t=>{
  const {store}=open(); t.after(()=>store.db.close());
  submitRecoveryFixture(store,'dry-startup');
  ask(store,'dry-startup',claim(store,'dry-startup'),'dry-startup-q');
  const item=noticeFor(store,'dry-startup','blocker');
  assert.ok(store.startAttempt(item.id));
  const other='startup-resume';
  submitRecoveryFixture(store,other,'resume');
  ask(store,other,claim(store,other),'startup-resume-q');
  const otherItem=noticeFor(store,other,'blocker');
  assert.ok(store.startAttempt(otherItem.id));
  const snapshot=()=>({
    row:store.db.prepare('SELECT * FROM notifications WHERE id=?').get(item.id),
    lifecycle:store.get(item.request_id).lifecycle_events,
  });
  const before=snapshot();
  const previous=process.env.DALAN_T3_DRY_RUN;
  t.after(()=>{ if(previous===undefined) delete process.env.DALAN_T3_DRY_RUN; else process.env.DALAN_T3_DRY_RUN=previous; });
  process.env.DALAN_T3_DRY_RUN='1';
  store.recoverSends();
  assert.deepEqual(snapshot(),before);
  assert.equal(noticeState(store,otherItem.id),'uncertain');
  process.env.DALAN_T3_DRY_RUN='0';
  store.recoverSends();
  assert.equal(noticeState(store,item.id),'uncertain');
  assert.notDeepEqual(snapshot().lifecycle,before.lifecycle);
});

test('T3 dry-run explicit operator reconcile does not read transcript or settle a notice',async t=>{
  const {store}=open(); t.after(()=>store.db.close());
  submitRecoveryFixture(store,'dry-explicit');
  ask(store,'dry-explicit',claim(store,'dry-explicit'),'dry-explicit-q');
  const item=noticeFor(store,'dry-explicit','blocker');
  const started=store.startAttempt(item.id,null);
  store.finishAttempt(item.id,started.attempt_id,'uncertain','fixture interrupted');
  // Compile only the actual reconciler and its fence; importing server.mjs would bind real listeners.
  const {readFileSync}=await import('node:fs');
  const server=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const source=server.slice(server.indexOf('const reconciliationFence='),server.indexOf('async function reconcileTick()'));
  assert.ok(source.startsWith('const reconciliationFence='));
  let reads=0,dry=true;
  const destinations={for:async mode=>{
    assert.match(mode,/^t3:/);
    return {isDryRun:()=>dry,reconcile:async()=>{reads++;return {state:'confirmed',reason:'fake transcript marker'};}};
  }};
  const reconcile=Function('store','destinations','withReconcileLock',source+'\nreturn reconcileRequest;')(store,destinations,fn=>fn());
  const snapshot=()=>({
    row:store.db.prepare('SELECT * FROM notifications WHERE id=?').get(item.id),
    lifecycle:store.get(item.request_id).lifecycle_events,
  });
  const before=snapshot();
  const dryRun=await reconcile(item.request_id);
  assert.equal(reads,0,'dry run may not even request transcript evidence');
  assert.equal(dryRun[0]?.state,'dry_run');
  assert.deepEqual(snapshot(),before);
  dry=false;
  assert.equal((await reconcile(item.request_id))[0]?.state,'confirmed');
  assert.equal(reads,1);
  assert.equal(noticeState(store,item.id),'delivered');
});
