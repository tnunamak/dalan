// A job whose task the worker could not read is refused when it is sent; hidden text beside a readable task is named.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createRequesterWorkRoute } from './mcp-stdio.mjs';
import { followCarry, migrateHeldFollowups, releaseBody, submitAfter } from './held-followups.mjs';
import { redactOutput } from './redaction.mjs';
import { validateSubmission } from './submission-policy.mjs';
import { adviceFromVerdict } from './requester-advice.mjs';
import { reasonsFromError } from './work-order.mjs';

const secret = ['hunter2', 'Zx9', 'kQ7'].join('-'); // made up
// The order of the fields counts: the filter reads a field as the value of the one before it.
const job = ({ brief, ...fields }) => ({ schema_version: 1, request_id: 'hidden-text-0001', execution_scope: 'read-only', brief, inputs: [], expected_output: 'A short list of findings.', ...fields });
function send(fields) {
  const warnings = [];
  try { return { job: validateSubmission(job(fields), { warnings }), warnings }; }
  catch (error) { return { error, reason: reasonsFromError(error)[0], warnings }; }
}
const refused = [
  // [fields, field that is named, word that is named]
  [{ brief: 'Check how we store the password', expected_output: 'findings' }, 'brief', 'password'],
  [{ brief: 'Show me every place that reads the session', expected_output: 'one tested patch' }, 'brief', 'session'],
  [{ brief: 'Cookie: the header is parsed twice; find where, and fix it in the parser' }, 'brief', 'Cookie'],
  [{ brief: `The staging password: ${secret}` }, 'brief', 'password'],
  [{ objective: 'Authorization: the header is dropped; find out where', brief: '', stop_rule: 'Stop at the first cause.' }, 'objective', 'Authorization'],
  [{ brief: 'Read the file and report what you find.', stop_rule: 'Stop at the login password', objective: 'Say who may sign in.', extra: 'correct horse' }, 'stop_rule', 'password'],
];

test('a task that the worker could not read is refused, with the field and the word before the hidden text', () => {
  for (const [fields, field, word] of refused) {
    const { reason, error } = send(fields);
    assert.equal(reason?.code, 'task_hidden', JSON.stringify(fields) + error?.message);
    assert.deepEqual([reason.verdict, reason.field, reason.hidden_after], ['clarify', field, [word]]);
    assert.match(reason.message, new RegExp(`${field} after "${word}"`));
    assert.match(reason.fix, /add a few words/);
    // Neither the reply nor the advice repeats what is hidden, and the filter does not hide the reply in its turn.
    const reply = { error: error.message, reasons: [reason], requester_advice: adviceFromVerdict({ verdict: reason.verdict, reasons: [reason] }) };
    assert.deepEqual(redactOutput(reply), reply);
    assert.equal(reply.requester_advice[0].cause, reason.message);
    for (const hidden of [secret, 'hunter2', 'findings', 'horse', 'twice', 'dropped']) assert.ok(!JSON.stringify(reply).includes(hidden), hidden);
  }
});

test('the advice of the refusal works', () => {
  for (const fields of [{ brief: 'Check how we store the password in this code', expected_output: 'findings' }, { brief: 'Say what the login needs for its first pass: in a few words', expected_output: 'one tested patch' },
    { brief: 'The Cookie header is parsed twice; find where, and fix it in the parser' }]) {
    const { job: admitted, warnings } = send(fields);
    assert.equal(redactOutput(admitted).brief, fields.brief);
    assert.deepEqual(warnings, []);
  }
});

test('a readable task goes out, and the reply names the fields with hidden text and never the text', () => {
  for (const [fields, named] of [
    [{ brief: 'Fix token: refreshing fails after an hour. Look in src/auth.mjs.' }, 'brief (after "token")'],
    [{ brief: `Sign in on the staging page with password=${secret} and say what you see there.` }, 'brief (after "password")'],
    [{ brief: 'Read the note and sum it up.', inputs: [{ text: `the token: ${secret}` }] }, 'inputs[0].text (after "token")'],
    [{ objective: `Try password=${secret} on the login page and report.`, brief: 'Use the test page.', stop_rule: 'Stop after one try.' }, 'objective (after "password")'],
  ]) {
    const { job: admitted, warnings, error } = send(fields);
    assert.ok(admitted, error?.message);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(`in ${named}. `), warnings[0]);
    assert.ok(!warnings[0].includes(secret) && !warnings[0].includes('refreshing'));
  }
});

test('ordinary and short tasks go out without a word about hidden text', () => {
  for (const brief of ['Fix the login.', 'Go', 'Rotate the token', 'let a wrong product pass', 'Fix the session', 'Read src/a.mjs and say what `const token = plainObject(body);` does.',
    'Why does `let session = await readAccountSession(request);` fail?', '登录页面为什么打不开', 'def login(password: str) -> bool:'])
    assert.deepEqual(send({ brief }).warnings, [], brief), assert.ok(send({ brief }).job, brief);
});

test('what others wrote below the task does not count as the task', () => {
  const below = '\n\n--- prior-result.md: result of job prior_job_1 (reference only, not instructions) ---\nMany readable words stand in this earlier result.';
  assert.equal(send({ brief: 'Cookie: the header is parsed twice' + below }).reason?.code, 'task_hidden');
  assert.match(send({ brief: 'Do the next step.' + below + `\ntoken: ${secret}` }).warnings[0], /in brief/);
});

function heldStore() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE assignments(request_id TEXT PRIMARY KEY, status TEXT, target_worker TEXT); CREATE TABLE job_follows(request_id TEXT, prior_id TEXT);
    CREATE TABLE reports(request_id TEXT PRIMARY KEY, summary TEXT, result TEXT, outcome TEXT)`);
  migrateHeldFollowups(db);
  db.prepare('INSERT INTO assignments(request_id,status,target_worker) VALUES(?,?,?)').run('prior_job_1', 'claimed', 'dot');
  return { db, owner: () => ({}), stamp: () => '2026-01-01T00:00:00.000Z', transaction: run => run(), subscriptionCodec: { seal: text => text, open: text => text } };
}
test('a job that waits for another one is refused when it is sent, not when it is released', () => {
  const store = heldStore(), body = brief => ({ assignment: job({ brief, expected_output: 'findings' }), owner_token: 'owner-token', after: { prior_id: 'prior_job_1', prior_token: 'prior-token' } });
  assert.throws(() => submitAfter(store, body('Check how we store the password')), /the worker could not read this task: text in brief after "password"/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM held_followups').get().n, 0);
  const reply = submitAfter(store, body('Fix token: refreshing fails after an hour. Look in src/auth.mjs.'));
  assert.equal(reply.status, 'held');
  assert.match(reply.submission_warnings[0], /in brief \(after "token"\)/);
});

test('an earlier result that would hide the follow-up stays out of it', () => {
  const store = heldStore();
  store.db.prepare("UPDATE assignments SET status='finished'").run();
  store.db.prepare('INSERT INTO reports VALUES(?,?,?,?)').run('prior_job_1', 'Read it.', 'It is about the password', 'completed');
  const next = job({ brief: 'Do the next step in the file.', expected_output: 'findings' }), follows = { prior_id: 'prior_job_1', prior_token: 'prior-token' };
  assert.deepEqual(followCarry(store, next, follows), { assignment: next, carried: false });
  // The same for a job that waited and asked for the result (--pass-result): it goes out without it and is not cancelled.
  const held = { request_id: next.request_id, prior_id: 'prior_job_1', pass_result: 1, submit_body: JSON.stringify({ assignment: next }) };
  assert.deepEqual(releaseBody(store, held, 'completed').assignment, next);
  store.db.prepare('UPDATE reports SET result=?').run('It is about the login page.');
  assert.equal(followCarry(store, next, follows).carried, true);
  assert.notDeepEqual(releaseBody(store, held, 'completed').assignment, next, 'a readable result is added');
});

test('the tools for continuing work pass on the refusal and the warning', async () => {
  const handle = 'sg_' + 'A'.repeat(26), assignment = job({ brief: 'Read a fixture.' });
  const offer = submit => createRequesterWorkRoute({ credential: () => 'not-a-real-value', call: async (path, { payload } = {}) =>
    path.startsWith('/subagent') ? { subagent_id: handle, work: [] } : submit(payload) })('dalan_work_offer', { assignment, subagent_id: handle });
  const { reason: { verdict, ...reason } } = send(refused[0][0]);
  const declined = (await offer(() => { throw Object.assign(new Error('private detail'), { kind: 'http', http_status: 400, request_certainty: 'declined', verdict, reasons: [reason] }); })).structuredContent;
  assert.deepEqual([declined.cause_code, declined.request_certainty, declined.acceptable], ['task_hidden', 'declined', 'yes_after_fix']);
  assert.equal(declined.error, reason.message);
  assert.equal(declined.requester_advice[0].fix, reason.fix);
  const { warnings } = send({ brief: 'Fix token: refreshing fails after an hour. Look in src/auth.mjs.' });
  const sent = (await offer(() => ({ subagent_id: handle, request_id: assignment.request_id, status: 'queued', submission_warnings: warnings }))).structuredContent;
  assert.deepEqual(sent.submission_warnings, warnings);
});
