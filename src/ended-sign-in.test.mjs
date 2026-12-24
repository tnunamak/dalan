// What a worker reads when its sign-in ended during a call: never the reply itself, and whether the call was carried out.
import assert from 'node:assert/strict';
import test from 'node:test';
import { endedSignInResult } from './ended-sign-in.mjs';

const reply = (value, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], isError });
const message = (result, tool) => {
  const answer = endedSignInResult(result, tool);
  assert.equal(answer.isError, true);
  assert.equal(answer.content.length, 1);
  const { error, message: text } = JSON.parse(answer.content[0].text);
  assert.equal(error, 'connection_not_live');
  assert.doesNotMatch(text, /SECRET-WORDS/);
  return text;
};
const finish = { name: 'finish', writes: true };

test('a stored finish is said to be carried out, and not to be repeated', () => {
  assert.match(message(reply({ receipt_id: 'r', status: 'finished', next_job: 'SECRET-WORDS' }), finish), /was carried out: do not send it again, and do not do its work again/);
});

test('a finish that Dalan did not store is not said to be carried out', () => {
  for (const [label, result] of Object.entries({
    'turned back for a new note': reply({ status: 'claimed', deferred: true, owner_notes: [{ text: 'SECRET-WORDS' }] }),
    'refused as data': reply({ ok: false, status: 'refused' }),
    'refused with an error in the reply': reply({ error: 'SECRET-WORDS' }),
    'an error': reply('SECRET-WORDS', true),
    'an error without a result': { isError: true },
  })) {
    const text = message(result, finish);
    assert.match(text, /may have been carried out: .*call get for the job/, label);
    assert.doesNotMatch(text, /was carried out/, label);
  }
});

test('a claim is not to be worked on', () => {
  assert.match(message(reply({ claim_id: 'c', assignment: { brief: 'SECRET-WORDS' } }), { name: 'claim', writes: true }), /Do not start a job from this claim/);
});

test('a reading call says nothing about work, and a call that was not run says so', () => {
  assert.doesNotMatch(message(reply({ assignment: { brief: 'SECRET-WORDS' } }), { name: 'get', writes: false }), /carried out/);
  assert.match(message(undefined, { name: 'ack_message', writes: true }), /was not carried out/);
});

test('the refusal of the store stays as it is, but a reply that only looks like one is held back', () => {
  const refusal = reply({ error: 'connection_not_live', request_id: 'job', message: 'Claim mutation refused.' }, true);
  assert.equal(endedSignInResult(refusal, finish), refusal);
  message(reply({ error: 'connection_not_live', brief: 'SECRET-WORDS' }), { name: 'get', writes: false });
});
