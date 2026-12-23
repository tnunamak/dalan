#!/usr/bin/env node
// The shape of the messages on the app line (docs/app-approval.md), against the example file that the app's side also uses.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { APP_LINE_ERRORS, APP_LINE_VERSION, MAX_APPROVALS, MAX_LINE_BYTES, isLenderKey, lineReader, parseAppMessage } from '../src/app-line-messages.mjs';

const examples = JSON.parse(fs.readFileSync(new URL('../docs/examples/app-approval-messages.json', import.meta.url), 'utf8'));
const doc = fs.readFileSync(new URL('../docs/app-approval.md', import.meta.url), 'utf8');
const SHAPE_ERRORS = new Set(['too_long', 'bad_message', 'bad_key', 'bad_worker_name']);
const lineOf = send => Buffer.from(typeof send === 'string' ? send : JSON.stringify(send));
const key = Buffer.alloc(32, 7).toString('base64url');
const approve = { id: 'a', type: 'approve', click: 'c'.repeat(16), key, worker: 'lender-a1', circle: 'circle-1' };

test('every example of the file is judged as the file says', () => {
  assert.equal(examples.version, APP_LINE_VERSION);
  for (const step of examples.steps) {
    const parsed = parseAppMessage(lineOf(step.send));
    if (!SHAPE_ERRORS.has(step.answer.error)) {
      assert.deepEqual(parsed.message, step.send, step.name);
      continue;
    }
    assert.equal(parsed.error, step.answer.error, step.name);
    assert.equal(parsed.id, step.answer.id, step.name);
    assert.equal(parsed.closes, step.answer.lenders_refused === true, step.name);
  }
});

test('the file has a good and a bad example of each kind', () => {
  for (const type of ['approve', 'end', 'end_circle', 'standing']) {
    const of = examples.steps.filter(step => step.send?.type === type);
    assert.ok(of.some(step => step.answer.ok === true), `good ${type}`);
    assert.ok(of.some(step => step.answer.ok === false), `bad ${type}`);
  }
});

test('every error word of the parser and of the examples is on the page', () => {
  for (const word of Object.keys(APP_LINE_ERRORS)) assert.ok(doc.includes(`\`${word}\``), word);
  for (const step of examples.steps) if (step.answer.error) assert.ok(APP_LINE_ERRORS[step.answer.error], step.answer.error);
});

test('fields: exactly those of the type, each in its shape', () => {
  assert.deepEqual(parseAppMessage(lineOf(approve)).message, approve);
  for (const field of Object.keys(approve)) {
    const { [field]: omitted, ...rest } = approve;
    assert.ok(parseAppMessage(lineOf(rest)).error, `without ${field}`);
  }
  for (const [field, value, error] of [
    ['id', '', 'bad_message'], ['id', 'x'.repeat(65), 'bad_message'], ['id', 7, 'bad_message'],
    ['click', 'c'.repeat(15), 'bad_message'], ['click', 'c'.repeat(65), 'bad_message'], ['click', 'c'.repeat(16) + '\n', 'bad_message'],
    ['circle', '', 'bad_message'], ['circle', 'a b', 'bad_message'], ['circle', 'c'.repeat(129), 'bad_message'],
    ['key', `${key}=`, 'bad_key'], ['key', key.slice(1), 'bad_key'], ['key', 32, 'bad_key'],
    ['worker', 'pool', 'bad_worker_name'], ['worker', 'unknown', 'bad_worker_name'], ['worker', 'dot', 'bad_worker_name'],
    ['worker', '1a', 'bad_worker_name'], ['worker', 'a'.repeat(33), 'bad_worker_name'], ['worker', ['lender'], 'bad_worker_name'],
    ['type', '__proto__', 'bad_message'], ['type', 'constructor', 'bad_message'],
  ]) assert.equal(parseAppMessage(lineOf({ ...approve, [field]: value })).error, error, `${field}=${JSON.stringify(value)}`);
  for (const line of ['', 'null', '[]', '"end"', '{', '{}{}']) assert.equal(parseAppMessage(Buffer.from(line)).error, 'bad_message', line);
  assert.equal(parseAppMessage(Buffer.from([0x7b, 0xff, 0x7d])).error, 'bad_message');
});

test('one key has one spelling', () => {
  assert.equal(isLenderKey(key), true);
  const other = key.slice(0, -1) + (key.at(-1) === 'd' ? 'e' : 'd'); // differs only in bits that base64url drops
  assert.equal(Buffer.from(other, 'base64url').equals(Buffer.from(key, 'base64url')), true);
  assert.equal(isLenderKey(other), false);
});

test('a wrong end, end_circle or standing closes; a wrong approve does not', () => {
  assert.equal(parseAppMessage(lineOf({ ...approve, worker: 'pool' })).closes, false);
  for (const value of [{ id: 'a', type: 'end' }, { id: 'a', type: 'end_circle', circle: ' ' }, { id: 'a', type: 'standing', clicks: [1] }])
    assert.equal(parseAppMessage(lineOf(value)).closes, true);
});

test('the list holds at most the most approvals, and that list fits on one line', () => {
  const clicks = Array.from({ length: MAX_APPROVALS }, (_, i) => String(i).padStart(64, 'c'));
  const full = lineOf({ id: 'x'.repeat(64), type: 'standing', clicks });
  assert.ok(full.length + 1 <= MAX_LINE_BYTES);
  assert.ok(parseAppMessage(full).message);
  assert.equal(parseAppMessage(lineOf({ id: 'a', type: 'standing', clicks: [...clicks, 'c'.repeat(16)] })).error, 'bad_message');
});

test('lines: split across and within chunks; an over-long line is reported once and dropped', () => {
  const lines = []; let tooLong = 0;
  const read = lineReader(line => lines.push(line.toString()), () => { tooLong += 1; });
  for (const byte of Buffer.from('one\ntwo\n')) read(Buffer.from([byte]));
  read(Buffer.from('three\n\nfo')); read(Buffer.from('ur\n'));
  assert.deepEqual(lines.splice(0), ['one', 'two', 'three', '', 'four']);
  read(Buffer.alloc(MAX_LINE_BYTES - 1, 'a')); read(Buffer.from('\n'));
  assert.equal(lines.splice(0)[0].length, MAX_LINE_BYTES - 1);
  assert.equal(tooLong, 0);
  read(Buffer.alloc(MAX_LINE_BYTES, 'a'));
  assert.equal(tooLong, 1);
  read(Buffer.alloc(3 * MAX_LINE_BYTES, 'b')); read(Buffer.from('b\nafter\n'));
  assert.equal(tooLong, 1);
  assert.deepEqual(lines, ['after']);
});

test('a type that is not a word is bad_message, never an exception', () => {
  for (const type of ['{"toString":1,"valueOf":1}', `${'['.repeat(30_000)}${']'.repeat(30_000)}`, '["approve"]', '{}', '7', 'true', 'null'])
    assert.deepEqual(parseAppMessage(lineOf(`{"id":"a","type":${type}}`)), { error: 'bad_message', id: 'a', closes: true }, type.slice(0, 40));
});
