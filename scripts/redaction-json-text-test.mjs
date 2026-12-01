import assert from 'node:assert/strict';
import {test} from 'node:test';
import {maskText} from '../src/redaction.mjs';

// JSON text bound for a sink: a credential-named field that holds an object or array is masked whole.
test('credential field holding an object is masked whole',() => {
  assert.equal(maskText('{"password": {"a": "hunter2-secret-value"}}'),'{"password":"[redacted secret]"}');
});
test('credential field holding an array is masked whole',() => {
  assert.equal(maskText('{"password": ["aa-secret-value","bb"]}'),'{"password":"[redacted secret]"}');
  assert.equal(maskText('{"secrets":[{"k":"x-secret-value"}]}'),'{"secrets":"[redacted secret]"}');
});
test('ordinary JSON and non-credential names pass unchanged',() => {
  for(const text of ['{"request_id":{"x":1}}','{"token_count":3}','{"a":{"b":[1,2]}}','{"name":"plain","list":[1,2,3]}'])
    assert.equal(maskText(text),text);
});

test('JSON credential scalars are masked without masking usage or identity fields', () => {
  const input = {otp: 123456, access_token: '42', session_token: 'x', password: null,
    request_id: 'fixture-id', token_count: 3, idempotency_key: 'fixture-key'};
  assert.deepEqual(JSON.parse(maskText(JSON.stringify(input))), {...input,
    otp: '[redacted secret]', access_token: '[redacted secret]', session_token: '[redacted secret]'});
});
