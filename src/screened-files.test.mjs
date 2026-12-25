// What a worker sees of a whole file, and what a refusal says: ordinary code and made-up values come through, a secret in the
// same place does not, and nothing is refused or hidden without the place being named. All values here are made up.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomInt } from 'node:crypto';
import { test } from 'node:test';
import { SCREENED, maskFile, maskText, redactOutput, redactSecrets, secretContent } from './redaction.mjs';
import { adviceFromVerdict } from './requester-advice.mjs';
import { validateSubmission } from './submission-policy.mjs';
import { reasonsFromError } from './work-order.mjs';

const MASK = '[redacted secret]';
const around = line => `import { a } from "b";\nexport function f(x: string) { return \`\${x}: \${a}\`; }\n${line}\nexport default f;\n`;
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const random = (length, from = alphabet) => Array.from({ length }, () => from[randomInt(from.length)]).join('');

test('ordinary lines of a source file are readable', () => {
  for (const line of [
    'login({ token: owner, secret: SECRET, password });', 'const h = { Cookie: cookie, authorization: withoutReviewer };', 'type S = { secrets: StartupSecrets; refresh: Evidence | null };',
    'const h = { Authorization: `Bearer ${token}` };', 'const h = { Cookie: `${NAME}=${session}` };', 'let credential = loadKey();', 'const p = { password: "wrong", token: "not-a-real-token" };',
    'const p = { ownerToken: "owner-token", deviceToken: "device-token-2" };', 'fetch(url, { credentials: "include" });', 'const TEST_TOKEN = "synthetic-owner-token";', 'const h = { Cookie: csrfCookie ?? "" };',
    'const token =\n  current;',
  ]) assert.equal(maskFile('src/a.ts', around(line)), around(line));
});

test('a secret in a source file stays hidden, and so does one in a comment, a template or a file with doubtful grammar', () => {
  const values = [() => `hunter${random(4, '0123456789')}`, () => 'correct-horse-battery-staple', () => 'swordfish', () => `test-${random(8, 'abcdefghijkmnopqrstuvwxyz')}`, () => `test-${random(8)}`, () => random(12) + '!',
    () => 'admin', () => 'secret-walnut', () => random(32, '0123456789abcdef'), () => 'Bearer ' + random(24), () => random(10, '0123456789')];
  const places = [v => `const password = "${v}";`, v => `login({ user: "a", apiKey: '${v}' });`, v => `const password = process.env.X ?? "${v}";`, v => `const password: string = "${v}";`, v => 'const password = `' + v + '`;',
    v => `const password = "test" + "${v}";`, v => `// password: ${v}`, v => 'const yaml = `\n  password: ' + v + '\n`;', v => `run("password=${v} tool");`, v => 'const h = { Authorization: `Bearer ${t ?? "' + v + '"}` };',
    v => `const quote = "it's"; const re = /["'\`]/; const password = "${v}";`];
  for (const make of values) for (const place of places) {
    const value = make(), text = around(place(value));
    // "Bearer" alone is no secret, and neither is a value that the ordinary rules let through in this place.
    if (maskText(text).includes(value)) continue;
    assert.ok(!maskFile('src/a.ts', text).includes(value), text);
    assert.ok(!maskFile('src/a.ts', text + '\nconst open = `').includes(value), 'an open template: ' + text);
  }
  // The same words in a file that is no source code.
  assert.ok(!maskFile('deploy.yml', 'password: swordfish\n').includes('swordfish'));
  assert.ok(!maskFile('.env.example', 'API_KEY=not-a-real-token\n').includes('not-a-real-token'));
});

test('a JSON file keeps its lines: only the value is hidden', () => {
  const file = { name: 'x', list: [1, 2, { token: { type: 'opaque' } }], password: 'hunter2abc', note: 'a "quoted" text\nwith lines', last: true };
  const text = JSON.stringify(file, null, 2), shown = maskFile('a.json', text);
  assert.ok(!shown.includes('hunter2abc'));
  assert.equal(shown.split('\n').length, text.split('\n').length);
  assert.ok(shown.includes('\n  "last": true\n'), shown);
  // A value written with an escape, one split over two entries, and a name that stands twice are still found.
  for (const hidden of ['{\n "password": "hunter2\\u0061bc"\n}', '[\n "password=",\n "hunter2abc"\n]', '{\n "password": "hunter2abc",\n "password": "hunter2abc"\n}'])
    assert.ok(!/hunter2(?:a|\\u0061)bc/.test(maskFile('a.json', hidden)), hidden);
});

test('a screened window is not judged a second time, and only the bridge can say that it was screened', () => {
  const record = { [SCREENED]: true, path: 'a.ts', text: 'token: owner,', note: 'password=hunter2abc' };
  assert.deepEqual({ ...redactOutput({ ...record }) }, { path: 'a.ts', text: 'token: owner,', note: `password=${MASK}` });
  assert.ok(redactOutput(JSON.parse('{"SCREENED":true,"text":"password=hunter2abc"}')).text.includes(MASK));
});

test('a word that ends in "-end" hides no lines, and a key near one stays hidden, also when it is cut over two fields', () => {
  const prose = ['<div className="flex items-end gap-2">', ...Array(40).fill('ordinary line'), 'the key of the map'].join('\n');
  for (const word of ['items-end', 'biome-ignore-end', 'source-end', 'past-the-end']) assert.equal(maskText(prose.replace('items-end', word)), prose.replace('items-end', word));
  // The longest piece of a key row that can be read, compared with a key that has no such word near it.
  const longest = (shown, rows) => Math.max(...rows.map(row => { let best = 0; for (let i = 0; i < row.length; i++) while (i + best < row.length && shown.includes(row.slice(i, i + best + 1))) best++; return best; }));
  for (let i = 0; i < 6; i++) {
    const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).trim(), rows = pem.split('\n').slice(1, -1);
    const single = rows.join('');
    for (const text of [`items-end key\n${pem}`, `the source-end key: ${single}`, `items-end ${pem}`]) assert.ok(longest(maskText(text), rows) < 8, text.slice(0, 30));
    // Whole rows in each field: the first field holds the BEGIN line, the second starts after a "-end" word.
    const at = pem.indexOf(rows[1]);
    assert.ok(longest(JSON.stringify(redactOutput({ a: pem.slice(0, at).trim(), b: pem.slice(at) })), rows) < 8);
    assert.ok(longest(JSON.stringify(redactOutput({ a: `items-end\n${pem.slice(0, at).trim()}`, b: pem.slice(at) })), rows) < 8);
  }
});

test('a token that says it is an example does not stop a job, any other does, and both are hidden from the worker', () => {
  const github = 'gh' + 'p_', stripe = 'sk' + '_live_', aws = 'AK' + 'IA';
  for (const token of [github + 'EXAMPLE'.repeat(5), stripe + 'EXAMPLEexampleEXAMPLE1234', aws + 'IOSFODNN7EXAMPLE']) {
    assert.equal(secretContent.test(`token ${token}`), false, token);
    assert.ok(!redactSecrets(`token ${token}`).text.includes(token), token);
  }
  for (let i = 0; i < 300; i++) for (const token of [github + random(36), stripe + random(24), aws + random(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')]) assert.equal(secretContent.test(`a made-up one ${github + 'EXAMPLE'.repeat(5)} and ${token}`), true, token);
});

test('a refusal names the field, the line and the kind of secret, and never the text', () => {
  const token = 'gh' + 'p_' + 'Qz7Kw2Vh9TrB4mXc8LpN3sYd6FgJ5aRe1UtW';
  const job = { schema_version: 1, request_id: 'screened-files-1', brief: `Read this.\nUse ${token} here.`, inputs: [], expected_output: 'An answer.', execution_scope: 'read-only' };
  let reasons;
  try { validateSubmission(job, {}); } catch (error) { reasons = reasonsFromError(error); }
  const [advice] = adviceFromVerdict({ verdict: 'reject', reasons: JSON.parse(JSON.stringify(reasons)) });
  assert.equal(advice.cause, 'Line 2 of brief holds what looks like a token in the format of a known service. Dalan did not take the job.');
  assert.match(advice.fix, /refer to it by name\. If it is made up, write it so that it says so/);
  assert.ok(!JSON.stringify([reasons, advice]).includes(token));
  // Text of a backend that is none of the closed words is not repeated.
  const [odd] = adviceFromVerdict({ verdict: 'reject', reasons: [{ code: 'secret_content', secret_place: { field: 'brief', file: '../../etc', line: 'x', rule: token } }] });
  assert.ok(!JSON.stringify(odd).includes(token) && !('secret_place' in odd));
});

test('a goal that ends in "every check pass" does not hide a short brief, a password after it is hidden', () => {
  const job = brief => ({ objective: 'Make every check pass', brief });
  assert.deepEqual(redactOutput(job('Fix it')), job('Fix it'));
  for (const record of [job('hunter2abc'), job('Use hunter2abc'), { objective: 'Here is the pass', brief: 'correct horse battery' }, { note: 'check pass', brief: 'correct horse' }])
    assert.ok(JSON.stringify(redactOutput(record)).includes(MASK), JSON.stringify(record));
});
