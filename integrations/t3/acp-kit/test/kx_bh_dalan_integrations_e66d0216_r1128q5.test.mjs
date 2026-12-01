import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonPrivate, writeJsonPrivate } from '../src/session-store.mjs';

test('a session removed after its permission check still counts as absent', { skip: process.platform === 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-session-disappeared-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'saved.json');
  writeJsonPrivate(file, { fixture: true });
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file) fs.unlinkSync(file);
    return read(target, ...args);
  });
  assert.equal(readJsonPrivate(file), null);
});

test('a read failure other than missing still reaches the caller', { skip: process.platform === 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-session-read-failed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'saved.json');
  writeJsonPrivate(file, { fixture: true });
  const failure = Object.assign(new Error('fixture read failure'), { code: 'EIO' });
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file) throw failure;
    return read(target, ...args);
  });
  assert.throws(() => readJsonPrivate(file), error => error === failure);
});
