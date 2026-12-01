import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { queryAgent, isLoaded, removeAgents, setUpdateAgent, launchdLabels, lintPlist, writeAgentFile, MARKER } from '../src/service-launchd.mjs';

const label = 'xyz.dalan.fixture';
const seams = result => ({ uid: 501, spawn(command, args) {
  assert.equal(command, 'launchctl');
  assert.deepEqual(args, ['print', `user/501/${label}`]);
  return result;
} });

test('launchctl print distinguishes loaded, label-specific absence and unknown', () => {
  const loaded = seams({ status: 0, stdout: 'service = { pid = 123; }', stderr: '' });
  assert.equal(queryAgent(label, loaded).state, 'loaded');
  assert.equal(isLoaded(label, loaded), true);
  for (const stream of ['stdout', 'stderr']) {
    const absent = seams({ status: 113, [stream]: `Bad request.\nCould not find service "${label}" in domain for user/501` });
    assert.equal(queryAgent(label, absent).state, 'absent');
    assert.equal(isLoaded(label, absent), false);
  }
  for (const result of [
    { status: 1, stderr: 'Operation not permitted' },
    { status: 113, stderr: '' },
    { status: 113, stderr: 'Could not find service "another.label" in domain for user/501' },
    { error: new Error('spawn launchctl ENOENT') },
    { status: null, signal: 'SIGTERM' },
  ]) {
    assert.equal(queryAgent(label, seams(result)).state, 'unknown');
    assert.throws(() => isLoaded(label, seams(result)), /Cannot determine whether launchd service/);
  }
});

test('unknown state on either label preserves both plists before teardown', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launchd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const unit = 'fixture', labels = Object.values(launchdLabels(unit));
  for (const label of labels) fs.writeFileSync(path.join(dir, `${label}.plist`), MARKER);
  for (const unknown of labels) {
    const calls = [];
    const seam = { uid: 501, spawn(command, args) {
      calls.push(args);
      assert.equal(args[0], 'print', 'no launchctl mutation before all states are known');
      const label = args[1].split('/').at(-1);
      return label === unknown ? { status: 1, stderr: 'Operation not permitted' } : { status: 0 };
    } };
    assert.throws(() => removeAgents({ unit, unit_dir: dir }, seam), /Cannot determine whether launchd service/);
    for (const label of labels) assert.equal(fs.readFileSync(path.join(dir, `${label}.plist`), 'utf8'), MARKER);
    assert(calls.length > 0);
  }
  assert.throws(() => setUpdateAgent({ receipt: { unit, unit_dir: dir }, enabled: false }, {
    uid: 501, spawn: () => ({ status: 1, stderr: 'Operation not permitted' }),
  }), /Cannot determine whether launchd service/);
  for (const label of labels) assert.equal(fs.readFileSync(path.join(dir, `${label}.plist`), 'utf8'), MARKER);
});

test('updating an agent preserves its existing plist when launchd state is unknown or bootout fails', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launchd-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const unit = 'fixture', label = launchdLabels(unit).update;
  const file = path.join(dir, `${label}.plist`), old = `${MARKER}\nold configuration`;
  const receipt = { unit, unit_dir: dir, node: '/usr/bin/node' };
  for (const failure of ['unknown', 'bootout']) {
    fs.writeFileSync(file, old, { mode: 0o644 });
    const calls = [];
    const spawn = (_command, args) => {
      calls.push(args[0]);
      if (args[0] === 'print') return failure === 'unknown' ? { status: 1, stderr: 'Operation not permitted' } : { status: 0 };
      if (args[0] === 'bootout') return { status: 1, stderr: 'Operation not permitted' };
      throw new Error(`unexpected launchctl ${args[0]}`);
    };
    assert.throws(() => setUpdateAgent({ receipt, home: dir, enabled: true }, { uid: 501, spawn }), /Cannot determine|bootout/);
    assert.equal(fs.readFileSync(file, 'utf8'), old);
    assert.deepEqual(calls, failure === 'unknown' ? ['print'] : ['print', 'bootout']);
  }
});

test('only a missing plutil is unchecked', () => {
  const result = code => ({ spawn: () => ({ error: Object.assign(new Error('fixture failure'), { code }) }) });
  assert.equal(lintPlist('fixture.plist', result('ENOENT')), null);
  for (const code of ['ETIMEDOUT', 'EACCES']) {
    assert.throws(() => lintPlist('fixture.plist', result(code)), /could not check.*plutil/i);
  }
  assert.equal(lintPlist('fixture.plist', { spawn: () => ({ status: 1 }) }), false);
  assert.equal(lintPlist('fixture.plist', { spawn: () => ({ status: 0 }) }), true);
});

test('plist publication preserves a destination created during staging', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launchd-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'fixture.plist');
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    write(target, ...args);
    if (target !== file) write(file, 'other configuration');
  });
  assert.throws(() => writeAgentFile(file, MARKER), /already exists|changed|EEXIST/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'other configuration');
  assert.deepEqual(fs.readdirSync(dir), ['fixture.plist']);
});

test('a failed staging write leaves no temporary plist', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launchd-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'fixture.plist');
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    write(target, ...args);
    throw new Error('fixture write failed');
  });
  assert.throws(() => writeAgentFile(file, MARKER), /fixture write failed/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a changed generated plist is preserved when another writer updates it during staging', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launchd-replacement-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'fixture.plist');
  const original = `${MARKER}\nold`, concurrent = `${MARKER}\nconcurrent`, wanted = `${MARKER}\nnew`;
  const write = fs.writeFileSync;
  write(file, original, { mode: 0o644 });
  const staging = t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    write(target, ...args);
    if (target !== file) write(file, concurrent);
  });
  assert.throws(() => writeAgentFile(file, wanted), /changed/);
  assert.equal(fs.readFileSync(file, 'utf8'), concurrent);
  staging.mock.restore();
  assert.equal(writeAgentFile(file, wanted), true);
  assert.equal(writeAgentFile(file, wanted), false);
  assert.equal(fs.readFileSync(file, 'utf8'), wanted);
  assert.deepEqual(fs.readdirSync(dir), ['fixture.plist']);
});
