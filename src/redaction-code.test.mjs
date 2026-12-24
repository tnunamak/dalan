// What a worker may read: ordinary source code and job texts come through; a secret in the same shapes does not.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { maskText, redactLogEntry, redactOutput } from './redaction.mjs';

const secret = ['hunter2', 'Zx9', 'kQ7'].join('-');

test('source code that names a credential without holding one is readable', () => {
  for (const line of [
    'const token = plainObject(body);',
    'const token = requiredObservation(',
    'const VALUE_TOKENS = /([A-Za-z0-9_.~-]+)/u;',
    '+  const token = (issued: typeof candidate, name: string) =>',
    '+  const refreshToken = text(candidate.body.refresh_token);',
    'let session = await readAccountSession(request);',
    'const token = auth.bearerToken;', 'const token = current as string;', 'const token = (async () => read())();', 'const session = (current ?? next);',
    "const token = headers.get('x-auth-token');", 'const token = (total - used);',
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
    'Authorization: Bearer ${prefix}' + secret, `Authorization: Bearer \${API_TOKEN:-${secret}}`, `Authorization: Basic \${user:=${secret}}`,
    `const api_key = ${secret}`, `let password = ${secret.replaceAll('-', '')};`, `password: string|${secret}`,
    'const password = correcthorsebatterystaple;', 'const token = (correcthorsebatterystaple)', 'const token = [correcthorsebatterystaple]',
    'let passphrase = correct horse battery staple', 'const password = (correct horse battery staple)',
    'password: check(hunter-staple)', 'token: getToken(verylonglowercaseword)', 'token: getToken(ab12#cd34)', 'const password = correct and horse battery', 'const secret = [hunter-staple];', 'token: decode(ab12.cd34)', 'token: decode(a1b2.c3d4.e5f6.g7h8)', 'const token = decode(a1b2:c3d4:e5f6)', 'const token = (ab12~cd34~ef56~gh78)',
    `api_key: decode(${secret})`, `const token = decode(${secret});`, `const token = (${secret})`,
  ]) assert.ok(maskText(line).includes('[redacted secret]') && !maskText(line).includes(secret), line);
});

test('the form of a settings file is never taken for code', () => {
  for (const line of ['password=correct.horse.password', 'token=prod.eu.secret', 'API_KEY=decode(abc)', 'password=string'])
    assert.notEqual(maskText(line), line);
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
    { a: 'pass', b: 'word=', c: secret }, { label: 'api token', value: `${secret} (production)` },
    { msg: 'the auth token', detail: `${secret} rotated weekly by hand` }, { kind: 'api_key', value: secret },
    { label: 'Database password', value: 'correct horse battery staple' }, { label: 'Database password', value: 'correct horse battery staple.' },
    { label: 'Database password', value: 'correct horse battery staple, rotated' }, { label: 'Vault passphrase', value: 'one two correct horse five six seven eight nine' },
    { label: 'Database password', note: 'See the runbook for rotation.', value: 'correct horse battery staple' }, ['Database password', 'See runbook.', 'correct horse battery staple'],
    { note: 'the staging token', detail: 'correct horse, please rotate it soon' },
    { note: 'staging token', detail: 'correct horse, please rotate it soon' }, { note: 'the staging api auth token', detail: 'correct horse, please rotate it soon' },
    { note: 'the staging api auth access token', detail: 'correct horse, please rotate it soon' }, { note: 'staging token', detail: 'Now correct horse, please rotate it soon' },
    { note: 'Staging token', detail: '"correct horse", please rotate it soon' }, { note: 'the staging database admin user password', detail: 'Now correct horse, please rotate it soon' },
    { note: 'the staging session', detail: 'Now correct horse, please rotate it soon' }, { note: 'the staging database admin user access token', detail: 'Now correct horse, please rotate it soon' },
    { label: 'password', request_id: 'req-123456', other: secret }, ['Rotate session', 'correct horse\nbattery'],
    { title: 'We rotated the api token', note: 'See the runbook for the rest.', value: secret }, ['api_token', '', secret],
    { title: 'Reset the staging admin password', body: 'correct horse battery staple' }, { field: 'password', required: 'true', example: secret },
    ['the staging database password', 'correct horse battery staple extra'], { status: 'Bearer', detail: secret + secret },
  ]) {
    const text = JSON.stringify(redactOutput(value));
    assert.ok(!text.includes(secret) && !text.includes('correct horse'), text);
  }
  assert.ok(!JSON.stringify(redactOutput(['token', secret])).includes(secret));
  // The identifiers of a job name nothing.
  const claim = { request_id: 'review-refresh-token', claim_id: 'claim_c5f89281b4754ed7', worker: 'dot', status: 'claimed' };
  assert.deepEqual(redactOutput(claim), claim);
});

test('a record with a word such as "token" or "pass" in a field stays readable', () => {
  for (const entry of [
    { at: '2026-01-01T00:00:00.000Z', kind: 'as_request', route: 'token', http_method: 'POST', status: 200, ua: 'node' },
    { kind: 'as_token_detail', grant_type: 'refresh_token', client: 'claude-code' }, { tool: 'claim', phase: 'session', auth_outcome: 'success' },
    { name: 'unit', status: 'pass', detail: 'finished in 3 s' }, { detail: 'token: string', status: 'ok' }, { route: 'token', detail: 'token: string', status: 'ok' },
    { lines: ['const token = plainObject(body);', 'const session = await read();', 'return token;'] },
  ]) {
    assert.deepEqual(redactLogEntry(entry), entry);
    assert.deepEqual(redactOutput(entry), entry);
  }
});

test('a very long word costs no more than its length', () => {
  const started = performance.now();
  for (const text of [`token: decode(${'a'.repeat(200000)})`, `const token = (${'a'.repeat(200000)}`]) maskText(text);
  assert.ok(performance.now() - started < 2000);
});

test('words such as "end-to-end" do not hide the lines around them', () => {
  const lines = ['An end-to-end check of the front-end.', ...Array.from({ length: 60 }, (_, i) => `Line ${i} says nothing.`), 'The public key and the private part are named here.'];
  for (const text of ['end-to-end success. Track durable private certificate storage', 'the front-end reads a public key', 'End-to-end key rotation - done', lines.join('\n')]) {
    assert.equal(maskText(text), text);
    assert.deepEqual(redactOutput({ text }), { text });
  }
  assert.deepEqual(redactOutput({ lines }), { lines });
});

test('a key block stays hidden, also a damaged one next to such words', () => {
  const pem = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).trim();
  const rows = pem.split('\n'), body = rows[2].slice(0, 48);
  const single = pem.replaceAll('-----', '-');
  for (const value of [pem, single, single.toLowerCase().split('\n')[0] + '\n' + rows.slice(1).join('\n'), `an end-to-end key: ${pem}`, `front-end ${single}`,
    pem.replace('BEGIN RSA', 'BEGIN  RSA'), rows.slice(1).join('\n'), `x-end rsa private key-\n${rows.slice(1, 4).join('\n')}`,
    `rsa-begin private key----- ${rows.slice(1, -1).join(' ')}`, `rsa-begin private key-----\n${rows.slice(1, 4).map(row => `"${row.slice(0, 48)}"`).join('\n')}`,
    { a: rows.slice(0, 4).join('\n'), b: rows.slice(4).join('\n') }, rows, JSON.stringify({ key: pem })]) {
    assert.ok(!JSON.stringify(redactOutput({ value })).includes(body), JSON.stringify(value).slice(0, 80));
    if (typeof value === 'string') assert.ok(!maskText(value).includes(body), value.slice(0, 60));
  }
});
