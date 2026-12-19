import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeAtomic } from '../src/as-files.mjs';

test('both atomic publication paths install owner read/write bits despite the umask', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-atomic-mode-'));
  const original = process.umask(0o777);
  try {
    const file = path.join(root, 'receipt.json');
    writeAtomic(file, 'initial', { createOnly: true });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.throws(() => writeAtomic(file, 'not published', { createOnly: true }), { code: 'EEXIST' });
    assert.equal(fs.readFileSync(file, 'utf8'), 'initial');
    writeAtomic(file, 'replacement');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, 'utf8'), 'replacement');
  } finally {
    process.umask(original);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
