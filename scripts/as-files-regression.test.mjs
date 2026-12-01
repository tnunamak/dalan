import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acquireAsOwner, asFiles, assertPrivateDir, initAsFiles, JWKS_RETAIN_MS, loadAsConfig, loadKeys, rotateKeys, writeAtomic } from '../src/as-files.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-as-files-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  initAsFiles(dir, {publicUrl: 'https://bridge.example.test'});
  return dir;
}

function clock(t) {
  let elapsed = 100_000;
  let boot = '11111111-1111-1111-1111-111111111111';
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => file === '/proc/sys/kernel/random/boot_id' ? boot : read(file, ...args));
  t.mock.method(process.hrtime, 'bigint', () => BigInt(elapsed) * 1_000_000n);
  return {
    advance(ms) { elapsed += ms; },
    reboot() { boot = '22222222-2222-2222-2222-222222222222'; elapsed = 0; },
  };
}

test('a forward wall clock step cannot prematurely prune a retired signing key', {skip: process.platform !== 'linux'}, t => {
  const dir = fixture(t), time = clock(t);
  const at = Date.now();
  const oldKid = loadKeys(dir).signingKid;
  rotateKeys(dir, {cookies: false}, at);
  const owner = acquireAsOwner(dir);
  try {
    const steppedWall = at + 10 * JWKS_RETAIN_MS;
    owner.pruneKeys(steppedWall);
    assert.ok(loadKeys(dir).jwks.keys.some(key => key.kid === oldKid));
    time.advance(JWKS_RETAIN_MS);
    owner.pruneKeys(steppedWall);
    assert.equal(loadKeys(dir).jwks.keys.length, 1);
  } finally { owner.release(); }
});

test('reboot and older timed entries start a fresh conservative retention window', {skip: process.platform !== 'linux'}, t => {
  const dir = fixture(t), time = clock(t);
  const at = Date.now();
  rotateKeys(dir, {cookies: false}, at);
  const file = asFiles(dir).jwks;
  const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete legacy.retirement_clock;
  writeAtomic(file, JSON.stringify(legacy));
  let owner = acquireAsOwner(dir);
  try {
    owner.pruneKeys(at + 10 * JWKS_RETAIN_MS);
    assert.equal(loadKeys(dir).jwks.keys.length, 2);
    time.advance(JWKS_RETAIN_MS - 1);
  } finally { owner.release(); }
  time.reboot();
  owner = acquireAsOwner(dir);
  try {
    owner.pruneKeys(at + 10 * JWKS_RETAIN_MS);
    assert.equal(loadKeys(dir).jwks.keys.length, 2);
    time.advance(JWKS_RETAIN_MS);
    owner.pruneKeys(at + 10 * JWKS_RETAIN_MS);
    assert.equal(loadKeys(dir).jwks.keys.length, 1);
  } finally { owner.release(); }
});

test('distinguishes directory and config I/O errors from missing or invalid JSON', t => {
  const dir = fixture(t);
  const file = asFiles(dir).config;
  const stat = fs.statSync;
  const denied = Object.assign(new Error('private diagnostic'), {code: 'EACCES'});
  const statMock = t.mock.method(fs, 'statSync', (name, ...args) => {
    if (name === dir || name === file) throw denied;
    return stat(name, ...args);
  });
  assert.throws(() => assertPrivateDir(dir), /cannot access .*EACCES/);
  statMock.mock.restore();

  const read = fs.readFileSync;
  const readMock = t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file) throw Object.assign(new Error('private diagnostic'), {code: 'EIO'});
    return read(name, ...args);
  });
  assert.throws(() => loadAsConfig(dir), {message: 'as: cannot read as.json (EIO)'});
  readMock.mock.restore();
  writeAtomic(file, '{');
  assert.throws(() => loadAsConfig(dir), /not valid JSON/);
  fs.unlinkSync(file);
  assert.throws(() => loadAsConfig(dir), /run dalan as-init/);
});

test('an atomic write removes its own temporary file when rename fails', t => {
  const dir = fixture(t), file = asFiles(dir).config;
  const before = fs.readdirSync(dir).sort();
  const original = fs.readFileSync(file);
  const rename = fs.renameSync;
  const problem = new Error('fixture rename failure');
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw problem;
    return rename(from, to);
  });
  assert.throws(() => writeAtomic(file, '{}'), error => error === problem);
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
  assert.deepEqual(fs.readFileSync(file), original);
});
