// What a worker may read: ordinary source code and job texts come through; a secret in the same shapes does not.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { artifactSecretPlace, artifactSecretRule, maskText, redactLogEntry, redactOutput, secretContent } from './redaction.mjs';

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

test('a cancel reason that ends in a credential word does not hide the job it belongs to', () => {
  for (const reason of ['cancelled from another session', 'wrong token', 'replaced by a newer job; new session']) {
    const record = { request_id: 'job_example_1', status: 'cancelled', cancelled_reason: reason, cancelled_at: '2026-12-25T08:04:11.287Z',
      payload_hash: `sha256:${'0b81f10d'.repeat(8)}`, failure_type: 'owner_cancelled', failure_type_source: 'bridge' };
    assert.deepEqual(redactOutput(record), record, reason);
    const listed = { group: 'cancelled_unread', request_id: 'job_example_1', status: 'cancelled', reason, updated_at: '2026-12-25T08:04:11.287Z' };
    assert.deepEqual(redactOutput(listed), listed, reason);
  }
  // A secret in the reason, or in the field after it, is still hidden, and so is one after any other sentence.
  assert.ok(!JSON.stringify(redactOutput({ cancelled_reason: `the password: ${secret}`, status: 'cancelled' })).includes(secret));
  assert.ok(!JSON.stringify(redactOutput({ cancelled_reason: 'wrong session', token: secret })).includes(secret));
  for (const field of ['note', 'reason']) assert.ok(!JSON.stringify(redactOutput({ [field]: 'the wrong session', x: secret })).includes(secret));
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

test('a key after "front-end", "back-end" or "end-to-end" is hidden, a commit ID or a path is not', () => {
  const hex = '0f1e2d3c4b5a6978', digits = '9081726354';
  for (const value of [hex.repeat(4), `0x${hex.repeat(4)}`, hex.repeat(2), hex.repeat(3), secret, `q7${'mzx4kd'.repeat(3)}`, digits.repeat(4), 'qwmzxkd'.repeat(5)]) {
    for (const text of [`back-end key: ${value}`, `The front-end signing key ${value} is new.`, `end-to-end private key\n${value}`, `the back-end uses ${value} as its key`]) {
      for (const out of [maskText(text), JSON.stringify(redactOutput({ text }))]) assert.equal(out.includes(value), false, text);
    }
  }
  for (const text of [`back-end key at ${hex.repeat(2)}${hex.slice(0, 8)}`, 'The front-end key handler is in src/ui/key2handler.mjs.', 'front-end private API v2beta1 is documented.']) assert.equal(maskText(text), text);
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

test('a value after a flag or in a command is hidden', () => {
  for (const value of [...values, 'swordfish', 'p$W0rdLong', '+hunter' + '2abc']) {
    const quoted = value.replaceAll('\'', '');
    for (const line of [`mytool --password '${quoted}'`, `mytool --api-key='${quoted}' --verbose`, `mytool --client-secret "${quoted}"`, `sshpass -p '${quoted}' ssh host`,
      `curl -s -u 'user:${quoted}' https://h.example`, `curl https://h.example \\\n  --user 'user:${quoted}'`, `mysql -u root -p'${quoted}' db`, `spawn("mytool", ["--password", "${quoted}"])`,
      `java -Ddb.password="${quoted}" -jar a.jar`, `ENV password ${value}`, `docker login -u me -p '${quoted}'`, `redis-cli -h host -a '${quoted}' ping`, `machine h.example login me password ${value}`])
      for (const out of [maskText(line), redactOutput({ note: `Run:\n${line}` }).note, JSON.stringify(redactLogEntry({ note: line })), maskText(JSON.stringify({ brief: `Run:\n${line}\nthen stop` }))])
        assert.ok(!out.includes(quoted) && !out.includes(JSON.stringify(quoted).slice(1, -1)), `${line} -> ${out}`);
    for (const out of [redactOutput(['mytool', '--password', value, 'run']), redactLogEntry({ args: ['--token', value] })]) assert.ok(!JSON.stringify(out).includes(JSON.stringify(value).slice(1, -1)));
  }
  for (const line of [`mytool --password ${secret}`, `mytool --api-key=${secret} -v`, `sshpass -p${secret} ssh h`, `mysql -p${secret} db`, `curl -u me:${secret} https://h`, `docker run -e API_KEY=${secret} image`, `docker run -eAPI_KEY=${secret} image`])
    assert.ok(!maskText(line).includes(secret), line);
  assert.equal(maskText(`mytool --password ${secret} --verbose`), 'mytool --password [redacted secret] --verbose');
});

test('an ordinary flag stays readable', () => {
  for (const line of ['--token-limit 4000', '--password-file /run/secrets/db', '--no-session', '--secret-name production', '-p 8080:80', 'mkdir -p dir', '--max-tokens 4096', '--token "$API_TOKEN"', '--token=${token}',
    '--token <token>', '--password PASSWORD', '--api-key YOUR_API_KEY', '--session review-1', '--rotate-token staging', '--password "$(cat file)"', '--credentials ./creds.json', '--private-key @key.pem', '--password --verbose',
    'use --password when the file is missing', 'the --token flag is required.', '"--token=" + token + "&x"', '--password  The password of the account', 'curl -u "$USER:$PASSWORD" https://h', 'curl -u user:password https://h',
    'docker run --name mysql -p 3306:3306 mysql', 'mysql -u root -p db', "program.option('--token <value>', 'The token')", "args.push('--token', '--verbose')", 'gh auth login --with-token < file', 'docker build --secret id=npm,src=file .'])
    for (const text of [line, `mytool ${line}`]) assert.equal(maskText(text), text);
  const args = ['mytool', '--token-limit', '4000', '--password-file', 'secrets/db', '--session', 'review-1'];
  assert.deepEqual(redactOutput(args), args);
});

test('a quoted value one step after a credential name in code is hidden', () => {
  const word = 'hunter' + '2abcZx9';
  for (const key of ['password', 'API_KEY', 'clientSecret', 'access_token']) for (const line of [
    `const ${key} = process.env.X ?? "${word}";`, `const ${key} = process.env.X || '${word}';`, `const ${key} = prod ? "${word}" : "";`, `const ${key} = prod ? "" : "${word}";`, `if (${key} === "${word}") return;`,
    `if (body.${key} != '${word}') {`, `store.set("${key}", "${word}");`, `define('${key}', '${word}');`, `config["${key}"] = "${word}";`, `${key} := "${word}"`, `${key} => '${word}'`, `'${key}' => '${word}',`,
    `const ${key} string = "${word}"`, `public string ${key} { get; } = "${word}";`, `const ${key}: &'static str = "${word}";`, `${key} = os.environ.get("X", "${word}")`, `${key} = os.getenv('X', '${word}')`,
    `${key}: |\n  ${word}\nnext: 1`, `  ${key}: >-\n    ${word}`, `- name: ${key}\n  value: ${word}`, `<${key}>${word}</${key}>`, `<add key="${key}" value="${word}" />`, `CREATE USER a WITH PASSWORD '${word}';`,
    `CREATE USER a IDENTIFIED BY '${word}';`, `const ${key} = ["${word}"];`, `//registry.example/:_authToken=${word}`,
  ]) for (const out of [maskText(line), redactOutput({ note: `See:\n${line}\nend` }).note, maskText(JSON.stringify({ brief: `Fix:\n${line}\nend` }))]) assert.ok(!out.includes(word), `${line} -> ${out}`);
  for (const line of [`password: ${word}`, `password=${word}`, `  token: '${word}'`]) assert.ok(!maskText(JSON.stringify({ brief: `Fix:\n${line}\nend` })).includes(word), line);
  for (const line of ['if (typeof credential === "object") return;', 'if (token === "function") return;', 'console.log(`${ok ? "PASS" : "FAIL"} ${name}`);', "const secret = createHash('sha256');", 'const fields = ["password", "token", "session"];',
    "'password' => 'required',", 'const token = read("access_token");', 'const session = cookies.get("sid") ?? "none";', 'const header = isToken ? "a" : "b";', 'const line = `run-${token}`;', "headers['Authorization'] = 'Bearer ' + value",
    'secrets: |\n  ${{ secrets.ALL }}', '<password>${password}</password>', '- name: API_KEY\n  value: $API_KEY', 'Identified by `client_id`.', 'credentials === "omit"'])
    assert.equal(maskText(line), line);
});

test('a value in brackets after a header name is hidden', () => {
  const value = 'abcd' + 'EFGH01234567';
  for (const line of [`X-Auth-Token: [Bearer ${value}]`, `x-api-key: [Token ${value}]`]) assert.ok(!maskText(line).includes(value), maskText(line));
});

test('a key that is split over two fields in its rows stays hidden', () => {
  const rows = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'sec1', format: 'pem' }).trim().split('\n');
  for (const last of [rows.length, rows.length - 1]) for (const cut of [2, 3]) {
    const value = { a: rows.slice(0, cut).join('\n'), b: rows.slice(cut, last).join('\n') };
    for (const out of [redactOutput(value), redactLogEntry(value), redactOutput(Object.values(value))]) for (const row of rows.slice(1, -1).filter(row => row.length > 16)) assert.ok(!JSON.stringify(out).includes(row), `${cut} ${last}`);
  }
  assert.equal(redactOutput({ a: rows.slice(0, 2).join('\n'), b: 'Read the file and report.' }).b, 'Read the file and report.');
});

test('a password under a short name, in an address, or in the form of a known key is hidden', () => {
  const word = 'hunter' + '2abcZx9', send = 'SG' + '.' + 'aB3dE6gH9jK2mN5pQ8sT1v' + '.' + 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0hJ3lM6oP9rS2t', hug = 'hf' + '_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgH';
  const account = 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0hJ3lM6oP9rS2t' + 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0hJ3lM6oP9rS2t==';
  for (const [line, value] of [
    ...['DB_PASS', 'SMTP_PASS', 'MYSQL_PWD', 'DB_PW', 'db_admin_pw', 'SECRET_KEY_BASE', 'dbPass', 'spring.mail.smtp_pass'].flatMap(name => [`${name}=${word}`, `export ${name}="${word}"`, `${name}: ${word}`, `"${name}": "${word}"`, `const ${name.replaceAll('.', '_')} = '${word}';`, `ENV ${name} ${word}`].map(line => [line, word])),
    ['npmAuthIdent: "me:' + word + '"', word],
    ...['postgres', 'mysql', 'mongodb+srv', 'amqp', 'https'].map(scheme => [`${scheme}://app:${word}@db.internal/x`, word]),
    [`redis://:${word}@cache.internal:6379/0`, word], [`postgres://app:${word}@localhost:5432/x`, word], [`url = "mysql://root:${word}@db/x"`, word], [`postgres://app:${word}@postgres-db:5432/x`, word], [`dsn := "app:${word}@tcp(db.internal:3306)/x"`, word],
    [`redis://:correcthorse@cache.internal`, 'correcthorse'],
    ['DefaultEndpointsProtocol=https;AccountName=a;AccountKey=' + account + ';EndpointSuffix=x', account],
    [`mail.key(${send})`, send], [`key: ${send}`, send], [`"${send}"`, send], [`login(${hug})`, hug], [`HF=${hug}`, hug],
  ]) for (const out of [maskText(line), redactOutput({ note: `See:\n${line}\nend` }).note, maskText(JSON.stringify({ brief: `Fix:\n${line}\nend` }))]) assert.ok(!out.includes(value), `${line} -> ${out}`);
  for (const key of [send, hug]) assert.equal(artifactSecretRule(Buffer.from(`+key = ${key}\n`)), 'token_format');
  for (const length of [29, 30, 40, 41]) {
    const key = 'hf' + '_' + 'aB3d'.repeat(11).slice(0, length);
    assert.equal(maskText(`login ${key} now`).includes(key), length < 30 || length > 40, `${length} characters`);
  }
});

test('a password under a joined name is hidden, and a word that ends in "pass" is no such name', () => {
  const word = 'hunter' + '2abcZx9';
  for (const name of ['PGPASSWORD', 'DBPASS', 'MYSQLPASSWORD', 'ADMINPASSWD', 'pgpassword', 'dbpass', 'userpass', 'app.dbpass', 'APP_DBPASS']) for (const line of [
    `${name}=${word}`, `${name}=${word} psql -h db`, `docker run -e ${name}=${word} image`, `docker run --env ${name}=${word} image`, `export ${name}="${word}"`, `ENV ${name} ${word}`, `ENV ${name}=${word}`,
    `    environment:\n      ${name}: ${word}`, `    environment:\n      - ${name}=${word}`, `      - "${name}=${word}"`, `"${name}": "${word}"`, `const c = { ${name.replaceAll('.', '_')}: '${word}' };`,
  ]) for (const out of [maskText(line), redactOutput({ note: `See:\n${line}\nend` }).note, maskText(JSON.stringify({ brief: `Fix:\n${line}\nend` }))]) assert.ok(!out.includes(word), `${line} -> ${out}`);
  for (const line of ['COMPASS=north', 'COMPASS=northwest42', 'bypass=enabled1', 'BYPASS: strictMode2', 'AUTH_BYPASS=local4dev', 'trespass = "allowed3x"', 'encompass: "all4things"', 'const underpass = "tunnel9b";', 'overpass: "bridge7c"',
    'SSH_ASKPASS=/usr/lib/ssh/askpass1', 'renderpass = "shadow2map"', 'subpass: "depth16x"', 'lowpass = "butter4th"', 'firstpass: "loops2x"', 'multipass: ubuntu2404', 'npass=12', 'PGPASSWORD=$PGPASSWORD psql', 'DBPASS=${DBPASS}', 'DBPASS=', 'PGPASSFILE=/run/pgpass7'])
    assert.equal(maskText(line), line);
});

test('ordinary code and example addresses near those shapes stay readable', () => {
  for (const line of ['postgres://user:password@localhost:5432/app', 'postgres://postgres:postgres@localhost/test', 'mysql://root:root@127.0.0.1/x', 'redis://localhost:6379', 'postgres://user:pass@db/x', 'postgres://app:changeit@postgres-db:5432/x', 'redis://default:local@redis_cache:6379', 'root:password@tcp(localhost:3306)/x',
    'DATABASE_URL=postgres://${DB_USER}:${DB_PASS}@localhost/x', 'http://localhost:3000/@scope/name', 'https://example.com:8443/a@b', 'git@github.com:owner/name.git', 'see http://a.example:80 and me@a.example',
    'const last_pass = runPass(module);', 'canary_pass: 3 of 4', '"tests_pass": "yes"', 'render_pass = "shadow"', 'first_pass: optimise the loops', 'result.pass = "yes"', 'max_slices_per_pass=4', 'old_pwd=$(pwd)', 'START_PWD="/srv/app"',
    'DB_PASS=$DB_PASS', 'DB_PASS=${DB_PASS}', 'DB_PASS=', 'pass_count: 12', 'const passed = "all of them";',
    'msg.SG.length', 'SG.addRule("https")', 'aws.SG.default.id', 'from huggingface_hub import hf_hub_download', 'hf_transfer = "0.1.4"', 'hf_hub_download(repo_id="a/b")', 'AccountKey=<your key>', 'key_based: true'])
    assert.equal(maskText(line), line);
});

test('"Basic" before ordinary words is prose, before a login it is hidden', () => {
  // The last ones decode to text with a colon in it, by chance.
  for (const line of ['## Basic authentication', '// Basic authentication is not supported', 'Basic configuration of the server', '## Basic Installation', 'Basic understanding', 'Basic information', '### Basic Constraints',
    'Basic Input/Output System', 'Basic day-to-day work', 'Basic knowledge-base', 'class BasicAuthentication', 'Basic Operations', '## Basic Overview', 'title: Basic Organization', '<h2 title="Basic Overview">', 'Basic Oklahoma', 'Basic Operations/Options']) {
    assert.equal(maskText(line), line);
    assert.equal(artifactSecretRule(Buffer.from(`+${line}\n`)), null, line);
  }
  for (const login of [`reader:${secret}`, `x:${secret}`, `:${secret}`, `${secret}:`, `ren\u00e9:${secret}`, `user:p\u00e4ss-${secret}`, `user:${secret}\n`, `a-very-long-account-name:${secret}`, 'user:password']) {
    const plain = Buffer.from(login).toString('base64');
    for (const encoded of [plain, plain.replace(/=+$/, ''), Buffer.from(login).toString('base64url'), Buffer.from(login, 'latin1').toString('base64')])
      for (const line of [`curl -H "Authorization: Basic ${encoded}" https://h`, `Basic ${encoded}`, `{"header":"Basic ${encoded}"}`, `const h = 'Basic ${encoded}';`]) {
        assert.ok(!maskText(line).includes(encoded), `${line} -> ${maskText(line)}`);
        assert.equal(artifactSecretRule(Buffer.from(line)), 'basic_credential', line);
      }
  }
  // One opaque key without a name, as some services take it, also where no "Authorization:" stands before it, and a login that
  // is wrapped before its colon.
  const id = '1a11111b-2222-3333-4444-5555555c5555';
  for (const key of [Buffer.from(id).toString('base64'), id, Buffer.from('5e'.repeat(16), 'hex').toString('hex'), Buffer.from(`${id}${id}`).toString('base64').slice(0, 76), Buffer.from(`reader:${secret}`, 'utf16le').toString('base64')])
    for (const line of [`PUSH_AUTH=Basic ${key}`, `const PUSH_HEADER = "Basic ${key}"`, `headers.set("Authorization", "Basic ${key}")`, `auth_header: "Basic ${key}"`]) {
      assert.ok(!maskText(line).includes(key), `${line} -> ${maskText(line)}`);
      assert.equal(artifactSecretRule(Buffer.from(line)), 'basic_credential', line);
    }
  // After a name such as Authorization a short key counts as well: twelve characters are the base64 of eight.
  for (const key of ['q7Rk2' + 'vXz9Lm=', 'kTqWz' + 'RbNxLp', Buffer.from('x9f' + 'K2mQ7').toString('base64')])
    for (const line of [`Authorization: Basic ${key}`, `headers.set("Authorization", "Basic ${key}")`]) assert.equal(artifactSecretRule(Buffer.from(`+${line}\n`)) !== null, true, line);
  for (const line of ['Authorization: Basic YOUR_TOKEN', 'Authorization: Basic encodedCredentials', 'Authorization: Basic base64-encoded-credentials', 'Authorization: Basic YOUR_BASE64_CREDENTIALS', 'Authorization: Basic YOUR-API-KEY', 'Authorization: Basic b64_creds', 'Authorization: Basic authentication']) assert.equal(artifactSecretRule(Buffer.from(`+${line}\n`)), null, line);
  // Without such a name, a key of twelve characters counts when it mixes letters and digits.
  assert.equal(artifactSecretRule(Buffer.from('+use Basic ' + 'q7Rk2' + 'vXz9Lm=\n')), 'basic_credential');
  // Letters alone, which may be a word: a header, a credential name or an option before it says that it is a login.
  const letters = 'Operations';
  for (const line of [`Authorization: Basic ${letters}`, `curl -H "Authorization: Basic ${letters}"`, `auth = "Basic ${letters}"`, `{"authorization":"Basic ${letters}"}`]) assert.equal(artifactSecretRule(Buffer.from(line)), 'basic_credential', line);
});

test('ordinary text that used to hold a patch back goes through; a value in the same place that is no public one does not', () => {
  const word = 'Bea' + 'rer', key = '9fK2'.repeat(5), kind = 'PRIVATE', armor = `-----BEGIN ${kind} KEY-----`;
  const patch = line => Buffer.from(['diff --git a/docs/a.md b/docs/a.md', '--- a/docs/a.md', '+++ b/docs/a.md', '@@ -7 +7 @@', line, '+the key comes later', ''].join('\n'));
  const open = ['- Begin with the public key of the sender, then compare it.', 'BEGIN;', `'www-authenticate': '${word} error=invalid_token'`,
    `${word} resource_metadata="\${origin}/.well-known/oauth-protected-resource"`, `${word} error_description="expired", error="invalid_token", scope="read write", realm="api"`];
  const shut = [`${word} fixture-${key}`, `${word} ${key}`, `${word} correct-horse-battery-staple`, `${word} test` + 'q'.repeat(30), `${word} test_` + 'kqzvwxbn'.repeat(2), `${word} fake-access-token-value`,
    `${word} error_description="${key}"`, `${word} resource_metadata="https://a.example/${key}"`, armor, `- BEGIN ${kind} KEY`, `-- BEGIN RSA ${kind} KEY --`, `- Begin ${kind.toLowerCase()} key`,
    // After a public parameter only the names that a challenge has may follow.
    ...['password', 'token', 'nonce', 'x-key', 'k2'].map(name => `${word} error_description="expired", ${name}="hunter22"`), `${word} error_description="expired", realm="${key}"`];
  for (const mark of ['+', '-', ' ']) {
    for (const line of open) assert.equal(artifactSecretRule(patch(mark + line)), null, mark + line);
    for (const line of shut) assert.notEqual(artifactSecretRule(patch(mark + line)), null, mark + line);
  }
});

test('a refused patch names the file and the line, and never the text', () => {
  const login = `Basic ${Buffer.from(`reader:${secret}`).toString('base64')}`;
  const patch = (...rows) => Buffer.from(['diff --git a/x.md b/x.md', '--- a/x.md', '+++ b/x.md', '@@ -1 +1 @@', '-a', '+b', 'diff --git a/docs/my guide.md b/docs/my guide.md', '--- a/docs/my guide.md\t', '+++ b/docs/my guide.md\t', '@@ -10,3 +11,3 @@ head', ' one', ...rows, ''].join('\n'));
  assert.equal(artifactSecretPlace(patch('-two', `+${login}`, ' three')), ' in docs/my guide.md, line 12');
  assert.equal(artifactSecretPlace(patch(`-${login}`, '+two', ' three')), ' in docs/my guide.md, line 11 (removed)');
  assert.equal(artifactSecretPlace(patch('-two', '+++ b/other.md', ` ${login}`)), ' in docs/my guide.md, line 13');
  // Only LF ends a line of a patch: a header after another sign that some readers take for a line end does not move the place.
  for (const sign of ['\r', '\u2028', '\u2029', '\v', '\f', '\u0085'])
    assert.equal(artifactSecretPlace(patch('-two', `+x${sign}diff --git a/q b/q${sign}+++ b/q${sign}@@ -1 +1 @@${sign}${login}`, ' three')), ' in docs/my guide.md, line 12', JSON.stringify(sign));
  const named = `password=${secret}.txt`;
  assert.equal(artifactSecretPlace(Buffer.from([`diff --git a/${named} b/${named}`, `--- a/${named}`, `+++ b/${named}`, '@@ -1 +1 @@', '-a', `+${login}`, ''].join('\n'))), '', 'a file name that holds a password is not shown');
  assert.equal(artifactSecretPlace(patch('-two', '+2', ' three')), '');
  assert.equal(artifactSecretPlace(Buffer.from(`a report\n${login}\n`)), '', 'no patch, no place');
});

// Processor time, not time on the clock, and one length against the double: about twice for a good rule, four times for one that
// reads the text again from every place in it. A busy machine changes neither.
test('a text of double length takes about double the time, for every rule', () => {
  const fill = (unit, length) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
  const begin = `-----BEGIN ${'PRIVATE KEY'}-----`, row = 'QUJDREVGR0hJSktMTU5PUA';
  const texts = {
    'marks after a flag value': n => `tool --token a${fill(',', n)}x`,
    'a long name': n => `token${fill('a', n)}. := "x1y2z3w4"`,
    'an open variable': n => `token := "\${${fill('-', n)}"`,
    'a long name before a block': n => `token${fill('a', n)}_token: |${fill('\n  x', n)}`,
    'spaces around a type': n => fill(`token:${' '.repeat(9)}a${' '.repeat(20)}=${' '.repeat(40)}${'?'.repeat(80)}`, n),
    'an open flag value': n => `--token "${fill('.', n)}`,
    'marks in a quoted value': n => `token := "${fill('.', n)}x"`,
    'a long value': n => `password := "${fill('a1.', n)}"`,
    'lines of a block': n => `password: |${fill('\n  x', n)}`,
    'words after a phrase': n => `back-end key ${fill('a/', n)}!`,
  };
  // One place for each rule in the table, over and over.
  for (const unit of ['--token ', '--token=(', '"--token", "', 'sshpass -p ', 'machine a login b password ', 'mysql ', 'mysql -p', 'docker login -p ', 'mongosh ', 'redis-cli -a ', 'curl ', 'curl -u ', '\nENV token ', 'token := "', 'token["', 'token string = ',
    'token { get; } = ', 'token => "', 'token === "', 'a.token = "', '_token=', 'a.token=', '.set("token", "', '"token", ', 'token = a ?? ', 'token = a ? b ', 'token = a ? "b" : ', 'token = "a" + ', 'token = env("a", ', 'token = a(', 'token=[redacted secret]"a", ',
    'token=[redacted secret]  ', '\\ntoken: ', 'name: token\n value: ', 'WITH PASSWORD ', 'IDENTIFIED WITH a ', '<token>', '<token ', 'password: |\n x\n', 'front-end key ', 'token: [Bearer abcdefg ', 'token:\\"',
    'a://b:c', 'a://:b@', 'a://b:c@localhost ', '"a:b', ',a:b@tcp(', 'AccountKey=', 'AccountKey=a1B2c3', 'SG.', 'SG.a1B2c3d4e5f6a7b8c9d0e1.', 'hf_', 'hf_a1B2c3d4', 'a_pass=', 'a_pass=x1y2z3 ', 'DBPASS=x1y2z3 ', 'dbpass', 'compass=x1y2z3 ', 'key_base: ', 'last_pass=a ', 'Basic abcdefgh ', 'Basic T3BlcmE6eA ', 'Authorization= Basic Operations ']) texts[unit] = n => fill(unit, n);
  const fields = {
    'spaces in a key row': n => ({ a: `${begin}\n${fill(' ', n)}x`, b: row }),
    'spaces in a key comment': n => ({ a: `${begin}\nComment:${fill(' ', n)}\rx`, b: row }),
    'dashes after BEGIN': n => ({ a: `-BEGIN ${fill('-', n)}x`, b: row }),
    'dashes after END': n => ({ a: `${begin}\n${row}`, b: `-END ${fill('-', n)}x` }),
    'a cut key and many fields': n => [`${begin}\n${fill(`${row}\n`, n).trim()}`, ...Array(n / 20).fill(row)],
    'a long BEGIN line and many fields': n => [`-----BEGIN ${fill('A ', n)}PRIVATE KEY-----`, ...Array(n / 50).fill(row)],
    'a list of flags': n => Array(n / 10).fill('--token'),
  };
  const time = run => { const from = process.threadCpuUsage(); run(); const { user, system } = process.threadCpuUsage(from); return (user + system) / 1000; };
  const slow = [];
  for (const [mask, shapes] of [[maskText, texts], [redactOutput, fields]]) for (const [name, make] of Object.entries(shapes)) {
    const one = make(15000), two = make(30000);
    let single = Infinity, double = Infinity;
    // The best of a few tries: a pause for clearing memory falls into one of them.
    for (let tries = 0; tries < 6 && !(double < single * 3 + 5); tries += 1) {
      if (tries > 1 && double > 400) break;
      single = Math.min(single, time(() => mask(one)));
      double = Math.min(double, time(() => mask(two)));
    }
    if (!(double < single * 3 + 5)) slow.push(`${name}: ${Math.round(single)} ms, double length ${Math.round(double)} ms`);
  }
  assert.deepEqual(slow, []);
});

test('a list or record may hold anything beside its texts: nothing stops the filter, and the flag rule still works', () => {
  const secret = ['hunter2', 'Zq9x'].join('');
  const others = [() => null, () => undefined, () => 7, () => true, () => [], () => ({}), () => Object.create(null), () => ({ note: 'plain words' }), () => ['plain words']];
  for (const other of others) {
    for (const list of [[other(), other()], [other(), 'plain words'], ['plain words', other()], ['--password', other()]]) {
      assert.doesNotThrow(() => redactOutput(list));
      assert.doesNotThrow(() => redactOutput({ a: list[0], b: list[1], c: list }));
    }
    assert.ok(!JSON.stringify(redactOutput([other(), '--password', secret, other()])).includes(secret));
  }
});

test('an address with a password is hidden and refused at the very start of a changed line', () => {
  for (const scheme of ['https', 'postgres', 'git+ssh', 'svn+https', 'HTTPS', 'Postgres', 'Git+SSH']) {
    const address = `${scheme}://bob:${secret}@api.acme.io/v1`;
    for (const sign of ['+', '-', '']) {
      const line = `${sign}${address}`, patch = `@@ -1 +1 @@\n${line}\n tail`;
      for (const text of [line, patch]) {
        assert.ok(!maskText(text).includes(secret), `shown: ${scheme} ${sign}`);
        assert.equal(artifactSecretRule(text), 'password_url', `${scheme} ${sign}`);
        assert.ok(secretContent.test(text), `${scheme} ${sign}`);
      }
    }
  }
  // Several addresses on one line without a space between them: each one is hidden.
  const more = [secret, `${secret}Two`, `${secret}Three`].map((word, i) => [word, `https://u${i}:${word}@h${i}.acme.io`]);
  for (const sign of ['+', '-', '']) for (const between of [',', ';', '|', '","', '\\n', '-', '.', '+']) for (const count of [2, 3]) {
    const shown = maskText(sign + more.slice(0, count).map(([, address]) => address).join(between));
    for (const [, address] of more.slice(0, count)) assert.ok(!shown.includes(address.slice(address.lastIndexOf(':'), address.indexOf('@') + 1)), `${sign} ${between} ${count}: ${shown}`);
  }
  for (const line of ['+https://api.acme.io/v1', '+postgres://user:pass@localhost/app', '+Postgres://user:pass@LOCALHOST/app', 'HTTPS://user:pass@Example.com/']) assert.ok(!secretContent.test(`@@ -1 +1 @@\n${line}\n`), line);
});

test('the handle of a job never hides the job number and its state', () => {
  const handle = id => 'sg_' + createHash('sha256').update(id).digest('base64url');
  for (const id of ['req_fixture_2', 'req_fixture_1390']) {
    const answer = { subagent_id: handle(id), request_id: id, status: 'queued', offer_fingerprint: 'a1'.repeat(32), next: 'Call dalan_wait.' };
    assert.deepEqual(redactOutput(answer), answer);
    assert.deepEqual(redactLogEntry(answer), answer);
  }
  // A later answer about the same handle has another job number.
  const later = { subagent_id: handle('req_fixture_2'), request_id: 'req_fixture_next', status: 'queued', offer_fingerprint: 'a1'.repeat(32) };
  assert.deepEqual(redactOutput(later), later);
});

test('nothing but the handle of this very job passes as one', () => {
  const token = 'ghp_' + 'aB3dE6gH9jK2mN5pQ8rS1tU4vW7xY0zAbCd6';
  const real = 'sg_' + createHash('sha256').update('req_fixture_1390').digest('base64url');
  const hides = (record, value) => { for (const clean of [redactOutput(record), redactLogEntry(record)]) assert.ok(!JSON.stringify(clean).includes(value), JSON.stringify(clean)); };
  hides({ subagent_id: token, request_id: 'req_fixture_1' }, token);
  // The form of a handle with a token inside, which is not the hash of the job number beside it.
  hides({ subagent_id: real, request_id: 'req_fixture_1' }, real);
  hides({ subagent_id: real }, real);
  hides({ other_id: real, request_id: 'req_fixture_1390' }, real);
  // A name and its value that stand on both sides of a handle.
  hides({ note: 'password', subagent_id: 'sg_' + createHash('sha256').update('req_fixture_2').digest('base64url'), detail: secret, request_id: 'req_fixture_2' }, secret);
  // A secret in the handle's place, in any other form.
  hides({ note: 'password', subagent_id: secret }, secret);
});
