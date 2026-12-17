import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readOrCreateSecret } from './owner-capability.mjs';

test('stale predictable temp does not poison a new owner secret, and creation fsyncs file and directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-secret-'));
  try {
    const file = path.join(dir, 'secret');
    // A crashed process with this pid left a short, wrong-mode temp behind.
    const stale = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(stale, 'short\n', { mode: 0o644 });
    fs.chmodSync(stale, 0o644);

    const fsynced = [];
    const originalFsync = fs.fsyncSync;
    fs.fsyncSync = (fd) => { fsynced.push(fd); return originalFsync(fd); };
    let secret;
    try { secret = readOrCreateSecret(file); } finally { fs.fsyncSync = originalFsync; }

    assert.ok(secret.length >= 32);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(readOrCreateSecret(file), secret);
    // One fsync for the temp file's contents, one for the directory entry.
    assert.ok(fsynced.length >= 2, `expected file+dir fsync, got ${fsynced.length}`);
    // No leftover temp files besides the pre-existing stale one.
    assert.deepEqual(fs.readdirSync(dir).sort(), ['secret', path.basename(stale)].sort());
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
