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

// Made-up values in the shapes of real ones, put together here so that no scanner takes this file for a leak.
const values = [
  'gh' + 'p_' + 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0hJ3lM6', 'sk' + '_live_' + 'aB3dE6gH9jK2mN5pQ8sT1vW4', 'sk' + '-ant-api03-' + 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0hJ3lM6',
  'xo' + 'xb-123456789012-123456789012-' + 'aB3dE6gH9jK2mN5pQ8sT1vW4', 'AK' + 'IA' + 'QWERTYUIOP234567', 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYzEXAMPLEKEY',
  '3f9a1c5e7b2d4f6a8c0e1b3d5f7a9c2e', 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0hJ3lM6oP9rS2t=', 'Summer2024!', 'P@ssw0rd!23', 'x7$Kq!9z#Lm2', 'fn(aB3)xY9z', 'a^b*C(9)d_E+1', secret,
];
const places = {
  'KEY=value': (k, v) => `${k}=${v}`, 'KEY="value"': (k, v) => `export ${k}="${v}"`, yaml: (k, v) => `${k}: ${v}`, 'yaml quoted': (k, v) => `  ${k}: "${v}"`, ini: (k, v) => `${k} = ${v}`,
  json: (k, v) => JSON.stringify({ [k]: v }), 'json in a string': (k, v) => JSON.stringify({ body: JSON.stringify({ [k]: v }) }), 'name and value': (k, v) => JSON.stringify({ name: k, value: v }),
  const: (k, v) => `const ${k} = "${v}";`, typed: (k, v) => `const ${k}: string = '${v}';`, object: (k, v) => `login({ user: "a", ${k}: "${v}" });`, field: (k, v) => `config.${k} = "${v}";`,
  python: (k, v) => `connect(user="a", ${k}="${v}")`, 'diff line': (k, v) => `+  ${k}: '${v}',`, 'no quotes': (k, v) => `const ${k} = ${v};`,
};

test('a value in the shape of a real secret stays hidden in every place it is usually found', () => {
  for (const value of values) for (const key of ['password', 'API_KEY', 'clientSecret', 'access_token']) for (const [place, put] of Object.entries(places)) {
    const line = put(key, value);
    for (const out of [maskText(line), place === 'name and value' ? '' : redactOutput({ summary: `See:\n${line}\nend` }).summary, JSON.stringify(redactLogEntry({ note: line }))])
      assert.ok(!out.includes(value) && !out.includes(JSON.stringify(value).slice(1, -1)), `${place}: ${line} -> ${out}`);
  }
  for (const value of values) for (const line of [
    `DATABASE_URL=postgres://app:${encodeURIComponent(value)}@db.example/x`, `const url = "mysql://root:${encodeURIComponent(value)}@h/x";`, `https://user:${encodeURIComponent(value)}@h.example/r.git`,
  ]) assert.ok(!maskText(line).includes(encodeURIComponent(value)), line);
});

test('a value after an ordinary label is found, also on the next line', () => {
  for (const line of [`Here is the file:\nAPI_KEY=${secret}\nPORT=1`, `note: password=${secret}`, `{ user: { password: "${secret}" } }`, `const url = "https://h.example/x?token=${secret}";`,
    `log: x = "{\\"password\\":\\"${secret}\\"}"`, `Settings:\n  password: ${secret}`]) assert.ok(!maskText(line).includes(secret), maskText(line));
  for (const line of ['let session: Session | null = null;', 'const session = current && current.id;', 'const token =\n    form\n      .value;'])
    assert.equal(maskText(line), line);
});

test('text on the same line before or after does not keep a value readable', () => {
  const word = 'hunter' + '2abc';
  for (const line of [`      run: export API_TOKEN="${word}"`, `ERROR: login failed password="${word}"`, `Note: the password = "${word}"`, `password: ${word} user=""`, `token: ${word} enabled="true"`,
    `api_key: ${word} ttl="3600"`, `password: ${word} user="bob`, `token: ${word} cmd="first line\nsecond line"`, `INFO: db: password: ${word}`, `ERROR: password: ${word}`, `auth:\n  password: ${word}`])
    assert.ok(!maskText(line).includes(word), line);
  for (const line of ['password: Kq7wZ2mBt(vkd', 'SECRET_KEY: xq7wz2mbt(vkd', 'password: Winter2024(prod)', 'password: Winter(2024)', 'password: Pa$$w0rd(1)', 'token: abc123def456.secret'])
    assert.notEqual(maskText(line), line);
});

test('a header with its value in brackets is hidden whole', () => {
  const value = 'abcdEFGH' + '0123456789xyzw';
  for (const line of [`headers: map[X-Auth-Token:[Bearer ${value}]]`, `auth:\n  token: [Bearer ${value}]`, `x: auth: \`Bearer ${value}\``, 'a: token: [Basic ' + 'dXNlcjpwYXNz' + 'd29yZA==]'])
    for (const out of [maskText(line), redactOutput({ note: line }).note]) assert.ok(!out.includes(value) && !out.includes('dXNlcjpwYXNz'), out);
});

test('a long list of short words costs no more than its length', () => {
  const list = [...Array.from({ length: 8000 }, (_, i) => `a1b2c3${i}`), 'Rotate the token', 'Then deploy it, please.'];
  const started = performance.now();
  redactOutput(list);
  assert.ok(performance.now() - started < 4000, `${Math.round(performance.now() - started)} ms`);
});

test('a word without quotes after a credential name is hidden unless it reads as code', () => {
  for (const value of ['swordfish', 'nLzLKpLVvb', 'APITZGTEYIYBCATQ', 'correct_horse_battery_staple', 'correctHorseBatteryStaple',
    'decode(nLzLKpLVvb)', 'decode(APITZGTEYIYBCATQ)', 'decode(422180333172)', 'decode(Zx9{kQ7}mm42)', 'decode(Zx9&kQ7mm42Pq)', 'decode(purple 7 monkey dishwasher)']) {
    const line = `const password = ${value};`;
    assert.notEqual(maskText(line), line);
  }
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

test('a very long text costs no more than its length', () => {
  const started = performance.now();
  for (const text of [`token: decode(${'a'.repeat(200000)})`, `const token = (${"a".repeat(200000)}`, "a:".repeat(100000), "a=".repeat(100000), "a:<".repeat(70000), "a:\n".repeat(70000)]) maskText(text);
  assert.ok(performance.now() - started < 2000);
});

test('words such as "end-to-end" do not hide the lines around them', () => {
  const lines = ['An end-to-end check of the page.', ...Array.from({ length: 60 }, (_, i) => `Line ${i} says nothing.`), 'The public key and the private part are named here.'];
  for (const text of ['end-to-end success. Track durable private certificate storage', 'End-to-end key rotation - done', lines.join('\n')]) {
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
