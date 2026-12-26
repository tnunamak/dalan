// What a worker sees of a text, and what a refusal says: lines stay where they are, a secret stays hidden in every layout, and
// nothing is refused or left out without the place being named. All values here are made up.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomInt } from 'node:crypto';
import { test } from 'node:test';
import { maskText, redactOutput, redactSecrets, secretContent } from './redaction.mjs';
import { adviceFromVerdict } from './requester-advice.mjs';
import { validateSubmission } from './submission-policy.mjs';
import { reasonsFromError } from './work-order.mjs';

const MASK = '[redacted secret]';
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const random = (length, from = alphabet) => Array.from({ length }, () => from[randomInt(from.length)]).join('');

test('a hidden value in source code leaves every line in its place, in every layout', () => {
  const values = [() => `hunter${random(4, '0123456789')}`, () => random(12) + '!', () => random(20), () => random(32, '0123456789abcdef')];
  const opens = ['Buffer.from(', '[', 'decrypt(', '(', 'await seal(', 'new Secret('], pairs = { '(': ')', '[': ']' };
  let hidden = 0;
  for (const make of values) for (const open of opens) for (const quote of ['"', "'", '`']) for (const end of ['\n', '\r\n']) for (const name of ['password', 'apiKey', 'secret']) {
    const value = make(), close = pairs[open.at(-1)];
    for (const text of [`const ${name} = ${open}${end}  ${quote}${value}${quote},${end}${close};${end}after();${end}`, `const ${name} =${end}  ${quote}${value}${quote};${end}after();${end}`,
      `const x = { ${name}: ${quote}${value}${quote} };${end}after();${end}`]) {
      const shown = maskText(text);
      assert.equal(shown.split('\n').length, text.split('\n').length, text);
      assert.ok(shown.includes('after();'), text);
      if (!shown.includes(value)) hidden++;
    }
  }
  assert.ok(hidden > 800, `${hidden} hidden`);
  assert.equal(maskText('session\n  password:\n    hunter2abc\nnext line\n').split('\n').length, 5);
});

test('a JSON file keeps its lines: only the value is hidden', () => {
  const file = { name: 'x', list: [1, 2, { token: { type: 'opaque' } }], password: 'hunter2abc', note: 'a "quoted" text\nwith lines', last: true };
  const text = JSON.stringify(file, null, 2), shown = maskText(text);
  assert.ok(!shown.includes('hunter2abc'));
  assert.equal(shown.split('\n').length, text.split('\n').length);
  assert.ok(shown.includes('\n  "last": true\n'), shown);
  // A long row of blanks costs no time: such a text is packed first.
  const started = performance.now(), blanks = maskText(`{"password":${' '.repeat(200000)}"hunter2abc"}`);
  assert.ok(!blanks.includes('hunter2abc') && performance.now() - started < 5000);
  // A value written with an escape, one split over two entries, and a name that stands twice are still found.
  for (const hidden of ['{\n "password": "hunter2\\u0061bc"\n}', '[\n "password=",\n "hunter2abc"\n]', '{\n "password": "hunter2abc",\n "password": "hunter2abc"\n}'])
    assert.ok(!/hunter2(?:a|\\u0061)bc/.test(maskText(hidden)), hidden);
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
  // The word has to be part of the token: a whole one with a note after it or before it is a real one.
  for (const token of [`${github}${random(36)}example`, `${stripe}${random(24)}sample`, `${github}EXAMPLE${random(36)}`]) assert.equal(secretContent.test(`token ${token}`), true, token);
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

test('a changed file with a secret is left out of a review only while something else is left, and never when the scope names it', () => {
  const token = 'gh' + 'p_' + random(36), base = 'a'.repeat(40), head = 'b'.repeat(40);
  const change = (file, line) => `diff --git a/${file} b/${file}\nindex 1..2 100644\n--- a/${file}\n+++ b/${file}\n@@ -1 +1,2 @@\n one\n+${line}\n`;
  const job = (scope_paths, extra = {}) => ({ schema_version: 1, request_id: 'left-out-1', brief: 'Review the change.', expected_output: 'Findings.', execution_scope: 'read-only', inputs: [{ github_repo: 'test/fixture', base_sha: base, head_sha: head }], scope_paths, ...extra });
  const scan = clean => () => ({ files: ['src/a.ts', 'src/b.ts', 'src/c.ts'], symlinks: [], diffFiles: clean ? ['src/a.ts', 'src/b.ts'] : ['src/a.ts'], diff: change('src/a.ts', token) + (clean ? change('src/b.ts', 'two') : '') });
  const warnings = [], kept = validateSubmission(job(['src']), { scanInput: scan(true), warnings });
  assert.deepEqual(kept.scope_excluded.map(one => one.path), ['src/a.ts']);
  assert.ok(warnings.some(text => /does not get 1 file.*src\/a\.ts \(secret content in this change \(added line 2/.test(text)), JSON.stringify(warnings));
  for (const [scope, clean] of [[['src/a.ts', 'src/b.ts'], true], [['src/a.ts'], false], [['src'], false]])
    assert.throws(() => validateSubmission(job(scope), { scanInput: scan(clean) }), error => error.message === 'hard sensitive patch content exclusion: src/a.ts (added line 2, rule token_format)' &&
      error.secret_place.file === 'src/a.ts' && error.secret_place.line === 2 && !error.message.includes(token), JSON.stringify(scope));
});

test('a left-out file that the brief names stands first in the warning, and the job still goes', () => {
  const token = 'gh' + 'p_' + random(36), files = [...Array.from({ length: 7 }, (_, i) => `src/a${i}.ts`), 'src/deep/zeta.ts', 'src/plain.ts'];
  const change = (file, line) => `diff --git a/${file} b/${file}\nindex 1..2 100644\n--- a/${file}\n+++ b/${file}\n@@ -1 +1,2 @@\n one\n+${line}\n`;
  const scan = () => ({ files, symlinks: [], diffFiles: files, diff: files.map(file => change(file, file === 'src/plain.ts' ? 'two' : token)).join('') });
  const told = brief => {
    const warnings = [], kept = validateSubmission({ schema_version: 1, request_id: 'left-out-2', brief, expected_output: 'Findings.', execution_scope: 'read-only', inputs: [{ github_repo: 'test/fixture', base_sha: 'a'.repeat(40), head_sha: 'b'.repeat(40) }], scope_paths: ['src'] }, { scanInput: scan, warnings });
    assert.equal(kept.scope_excluded.length, 8);
    return warnings.find(text => text.startsWith('the worker does not get 8 files'));
  };
  for (const name of ['src/deep/zeta.ts', 'zeta.ts']) assert.match(told(`Review the change in ${name}.`), /of the scope: src\/deep\/zeta\.ts, which the brief names, \(secret content.*, and 3 more/);
  assert.doesNotMatch(told('Review the change.'), /which the brief names|zeta/);
});

test('a value of very short pieces stays hidden in a JSON text with several lines', () => {
  const value = '9f:86:d0:81:88:4c:7d:65';
  for (const text of [`{\n "pass\\u0077ord": "${value}",\n "n": "x"\n}`, `[\n "Authorization: Bearer",\n "${value}"\n]`])
    assert.ok(!maskText(text).includes(value), text);
});
