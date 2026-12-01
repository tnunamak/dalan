import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { asFiles, initAsFiles, loadAsConfig, loadKeys, rotateKeys, saveAsCallbacks } from '../src/as-files.mjs';

const options = { publicUrl: 'https://bridge.example' };
function fixture(t, initialize = true) {
  const dir = fs.mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP ?? path.join(os.homedir(), '.tmp'), 'as-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (initialize) initAsFiles(dir, options);
  return dir;
}

test('a combined rotation resumes after process loss without rotating again', t => {
  const dir = fixture(t);
  const original = loadKeys(dir);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { asFiles, rotateKeys } from './src/as-files.mjs';
    const [dir] = process.argv.slice(1);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === asFiles(dir).jwks) process.exit(71);
    };
    rotateKeys(dir);
  `, dir], { cwd: new URL('..', import.meta.url) });
  assert.equal(child.status, 71, child.stderr.toString());
  const stagedKid = JSON.parse(fs.readFileSync(asFiles(dir).jwks)).signing_kid;
  assert.notEqual(stagedKid, original.signingKid);
  assert.throws(() => loadKeys(dir), /unfinished key update/);
  assert.equal(rotateKeys(dir).signing_kid, stagedKid);
  assert.equal(loadKeys(dir).jwks.keys.length, 2);
  assert.equal(loadKeys(dir).cookieKeys.length, 2);
});

test('a combined rotation resumes after a temporary second-file write failure', t => {
  const dir = fixture(t);
  const { jwks, cookies } = asFiles(dir);
  const open = fs.openSync;
  const fault = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (String(file).startsWith(cookies + '.')) throw new Error('fixture write failure');
    return open(file, ...args);
  });
  assert.throws(() => rotateKeys(dir), /fixture write failure/);
  fault.mock.restore();
  const stagedKid = JSON.parse(fs.readFileSync(jwks)).signing_kid;
  assert.equal(rotateKeys(dir).signing_kid, stagedKid);
  assert.equal(loadKeys(dir).jwks.keys.length, 2);
});

test('first initialization resumes with the same signing key after a publication failure', t => {
  const dir = fixture(t, false);
  const { jwks, cookies } = asFiles(dir);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === cookies) throw new Error('fixture rename failure');
    return rename(from, to);
  });
  assert.throws(() => initAsFiles(dir, options), /fixture rename failure/);
  fault.mock.restore();
  const stagedKid = JSON.parse(fs.readFileSync(jwks)).signing_kid;
  assert.throws(() => loadKeys(dir), /unfinished key update/);
  initAsFiles(dir, options);
  assert.equal(loadKeys(dir).signingKid, stagedKid);
});

test('a failed rename leaves no private temporary file', t => {
  const dir = fixture(t);
  const before = fs.readdirSync(dir);
  t.mock.method(fs, 'renameSync', () => { throw new Error('fixture rename failure'); });
  assert.throws(() => saveAsCallbacks(dir, []), /fixture rename failure/);
  assert.deepEqual(fs.readdirSync(dir), before);
});

test('saving too many callbacks preserves the existing configuration', t => {
  const dir = fixture(t);
  const before = loadAsConfig(dir);
  const callbacks = Array.from({ length: 33 }, (_, i) => `https://vendor.example/callback-${i}`);
  assert.throws(() => saveAsCallbacks(dir, callbacks), /at most 32/);
  assert.deepEqual(loadAsConfig(dir), before);
});

test('configuration loading rejects a symbolic link to a fixture file', t => {
  const dir = fixture(t);
  const { config } = asFiles(dir);
  fs.renameSync(config, config + '.fixture');
  fs.symlinkSync(config + '.fixture', config);
  assert.throws(() => loadAsConfig(dir), /regular file/);
});
