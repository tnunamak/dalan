// store.mjs:466 (`live`, used by listPending :7411) and claim refuse the past deadline; sweepExpired :9800 skips an answered job.
// A person sees: they answer the question, the job says queued, and no worker ever gets it.
// Order: submit with valid_until; claim; ask_question; release; valid_until passes; owner answers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { bridge, sleep, short, ask } from './test-support/running-bridge.mjs';
for (const late of [false, true])
test(`an answered question puts the job back in list_pending (answered ${late ? 'after' : 'before'} valid_until)`, async t => {
  const b = await bridge(t, { worker: { unmediated_effects: true } });
  await b.submit('req_h1_job', { valid_until: new Date(Date.now() + 15000).toISOString() });
  const due = Date.now() + 15000;
  const c = await b.rpc('claim', { request_id: 'req_h1_job', claimant: 'run-a', acquisition_id: 'a1' }); assert.ok(c.claim_id, short(c));
  await ask(b, 'req_h1_job', c.claim_id);
  console.log('# release ->', short(await b.rpc('release', { request_id: 'req_h1_job', claim_id: c.claim_id, epoch: c.epoch })));
  if (late) await sleep(due - Date.now() + 1500);
  const ans = await b.cli(['answer', 'req_h1_job', 'q1', 'this one']);
  console.log('# answer ->', short(ans));
  assert.equal(ans.status, 0, short(ans));
  let pending, listed;
  for (const end = Date.now() + 30000; ; await sleep(100)) {
    pending = await b.rpc('list_pending'); listed = JSON.stringify(pending.assignments ?? pending).includes('req_h1_job');
    if (listed || Date.now() > end) break;
  }
  const got = await b.ok(['get', 'req_h1_job']);
  console.log('# status', got.status, 'listed', listed, 'queued', pending.queued, 'valid_until', got.valid_until);
  if (!listed) console.log('# claim by id ->', short(await b.rpc('claim', { request_id: 'req_h1_job', claimant: 'run-c', acquisition_id: 'c1' })));
  assert.ok(listed, 'answered job is queued but list_pending does not offer it');
  assert.ok((got.lifecycle_events??[]).some(e=>String(e.reason??'').startsWith('deadline_ended_by_answer')), 'history does not say the answer ended the deadline: '+short(got.lifecycle_events));
});

test('a job nobody claimed before its deadline still expires', async t => {
  const b = await bridge(t, { worker: { unmediated_effects: true } });
  await b.submit('req_h1_never', { valid_until: new Date(Date.now() + 2500).toISOString() });
  await sleep(4000);
  const pending = await b.rpc('list_pending');
  assert.ok(!JSON.stringify(pending.assignments ?? pending).includes('req_h1_never'), 'never-claimed expired job is still offered');
  const c = await b.rpc('claim', { request_id: 'req_h1_never', claimant: 'run-a', acquisition_id: 'a1' });
  assert.ok(c.error, 'never-claimed expired job was claimable: ' + short(c));
});
test('a job whose question is never answered is not offered after its deadline', async t => {
  const b = await bridge(t, { worker: { unmediated_effects: true } });
  await b.submit('req_h1_unanswered', { valid_until: new Date(Date.now() + 8000).toISOString() });
  const due = Date.now() + 8000;
  const c = await b.rpc('claim', { request_id: 'req_h1_unanswered', claimant: 'run-a', acquisition_id: 'a1' }); assert.ok(c.claim_id, short(c));
  await ask(b, 'req_h1_unanswered', c.claim_id);
  await b.rpc('release', { request_id: 'req_h1_unanswered', claim_id: c.claim_id, epoch: c.epoch });
  await sleep(due - Date.now() + 1500);
  const pending = await b.rpc('list_pending');
  assert.ok(!JSON.stringify(pending.assignments ?? pending).includes('req_h1_unanswered'), 'unanswered job past its deadline is offered');
  const again = await b.rpc('claim', { request_id: 'req_h1_unanswered', claimant: 'run-c', acquisition_id: 'c1' });
  assert.ok(again.error, 'unanswered job past its deadline was claimable: ' + short(again));
});
test('an answer does not lift the deadline while another question waits', async t => {
  const b = await bridge(t, { worker: { unmediated_effects: true } });
  const due = Date.now() + 25000;
  await b.submit('req_h1_second', { valid_until: new Date(due).toISOString() });
  const first = await b.rpc('claim', { request_id: 'req_h1_second', claimant: 'run-a', acquisition_id: 'a1' }); assert.ok(first.claim_id, short(first));
  await ask(b, 'req_h1_second', first.claim_id);
  await b.rpc('release', { request_id: 'req_h1_second', claim_id: first.claim_id, epoch: first.epoch });
  await b.ok(['answer', 'req_h1_second', 'q1', 'this one']);
  // The second question is written as the store writes it: a run that takes an answered job over cannot ask in this fixture.
  const file = ['dalan', 'dot-bridge'].map(d => path.join(b.home, '.local/share', d, 'bridge.db')).find(f => fs.existsSync(f)), db = new DatabaseSync(file);
  const row = db.prepare("SELECT * FROM job_questions WHERE request_id='req_h1_second'").get(), open = { ...row, question_id: 'q2', answer: null, answered_at: null, answer_digest: null };
  db.prepare(`INSERT INTO job_questions(${Object.keys(open).join()}) VALUES(${Object.keys(open).map(() => '?').join()})`).run(...Object.values(open));
  db.close();
  assert.ok(JSON.stringify(await b.rpc('list_pending')).includes('req_h1_second'), 'offered before its deadline');
  await sleep(due - Date.now() + 1500);
  assert.ok(!JSON.stringify(await b.rpc('list_pending')).includes('req_h1_second'), 'a job with an unanswered question past its deadline is offered');
});

test('a queued job whose worker waits for an answer says so in the lists, and when it is cancelled', async t => {
  const b = await bridge(t, { worker: { unmediated_effects: true } });
  await b.submit('req_h1_asked'); await b.submit('req_h1_plain');
  const c = await b.rpc('claim', { request_id: 'req_h1_asked', claimant: 'run-a', acquisition_id: 'a1' }); assert.ok(c.claim_id, short(c));
  await ask(b, 'req_h1_asked', c.claim_id);
  await b.rpc('release', { request_id: 'req_h1_asked', claim_id: c.claim_id, epoch: c.epoch });
  for (const words of [['jobs'], ['recent-jobs']]) {
    const { jobs } = await b.ok(words), job = id => jobs.find(row => row.request_id === id);
    assert.equal(job('req_h1_asked').status, 'queued');
    assert.equal(job('req_h1_asked').waiting_on_answer?.question_id, 'q1', words[0]);
    assert.ok(Date.parse(job('req_h1_asked').waiting_on_answer.since), words[0]);
    assert.ok(!('waiting_on_answer' in job('req_h1_plain')), 'a job without a question says nothing');
  }
  const cancelled = await b.cli(['cancel', 'req_h1_asked']);
  assert.equal(cancelled.status, 0, short(cancelled));
  assert.match(JSON.stringify(cancelled), /This job had started: its worker was waiting on your answer since .* \(question q1\)\. Read the question with dalan questions req_h1_asked/);
  assert.ok(JSON.stringify(await b.ok(['questions', 'req_h1_asked'])).includes('q1'), 'the question can still be read');
  assert.doesNotMatch(JSON.stringify(await b.cli(['cancel', 'req_h1_plain'])), /unanswered_question|This job had started/);
  assert.ok(!('waiting_on_answer' in (await b.ok(['jobs'])).jobs.find(row => row.request_id === 'req_h1_asked')), 'a cancelled job waits for nothing');
});
