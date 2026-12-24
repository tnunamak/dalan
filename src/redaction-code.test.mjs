// What a worker may read: ordinary source code and job texts come through; a secret in the same shapes does not.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maskText, redactOutput } from './redaction.mjs';

const secret = ['hunter2', 'Zx9', 'kQ7'].join('-');

test('source code that names a credential without holding one is readable', () => {
  for (const line of [
    'const token = plainObject(body);',
    'const token = requiredObservation(',
    'const VALUE_TOKENS = /([A-Za-z0-9_.~-]+)/u;',
    '+  const token = (issued: typeof candidate, name: string) =>',
    '+  const refreshToken = text(candidate.body.refresh_token);',
    'let session = await readAccountSession(request);',
    'const token = auth.bearerToken;',
    'export function verifyToken(token: string, purpose: Purpose) {',
    '  readonly ownerToken: string;',
    '  secrets: readonly string[],',
    'def login(password: str) -> bool:',
    '  token: grant.token,',
    '  session = exchange.query.has("changes_since");',
    'const headers = { Authorization: `Bearer ${token}` };',
    'return complete ? "pass" : "not-run";',
  ]) {
    assert.equal(maskText(line), line);
    assert.equal(redactOutput({ content: [{ type: 'text', text: `a\n${line}\nb` }] }).content[0].text, `a\n${line}\nb`);
  }
});

test('a secret in the same places is still hidden', () => {
  for (const line of [
    `const token = "${secret}";`, `const token = '${secret}';`, 'const token = `' + secret + '`;',
    `let password="${secret}"`, `token: ${secret}`, `password=${secret}`, `  secret: "${secret}",`,
    `PASSWORD = ${secret}`, `export API_KEY=${secret}`, `pass: ${secret}`, `pass: "${secret}"`,
    `Authorization: Bearer ${secret}`, 'Authorization: `Bearer ' + secret + '`', `Authorization: Basic ${secret}`,
    'Authorization: Bearer ${prefix}' + secret,
  ]) assert.ok(!maskText(line).includes(secret), line);
});

test('a sentence that ends in a credential word does not hide the job', () => {
  for (const end of ['let a wrong product pass', 'Fix the session', 'Test the connector list refresh', 'Rotate the token']) {
    const job = { request_id: 'review-publisher-credential', execution_scope: 'read-only', objective: end,
      stop_rule: 'Stop when the whole part is read.', brief: 'Read the file and report.' };
    assert.deepEqual(redactOutput(job), job);
    assert.equal(maskText(JSON.stringify(job)), JSON.stringify(job));
  }
});

test('a name in one field and its value in the next is still hidden', () => {
  for (const value of [
    { label: 'password', value: secret }, { label: 'Database password', value: secret },
    { label: 'password', value: 'correct horse battery staple' }, { first: 'password=', second: secret },
    { a: 'pass', b: 'word=', c: secret }, { status: 'Bearer', detail: secret + secret },
  ]) {
    const text = JSON.stringify(redactOutput(value));
    assert.ok(!text.includes(secret) && !text.includes('correct horse'), text);
  }
  assert.ok(!JSON.stringify(redactOutput(['token', secret])).includes(secret));
});
