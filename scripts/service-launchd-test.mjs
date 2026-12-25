import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { queryAgent, isLoaded, removeAgents, stopAgentsForRemoval, setUpdateAgent, launchdLabels, MARKER, lintPlist, writeAgentFile, loadAgent } from '../src/service-launchd.mjs';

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

test('removal waits about 10 seconds for a stopped agent to leave launchd, and no longer', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launchd-stop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const unit = 'fixture', labels = Object.values(launchdLabels(unit));
  for (const label of labels) fs.writeFileSync(path.join(dir, `${label}.plist`), MARKER);
  // Each agent stays listed for `linger` ms after its bootout.
  const run = linger => {
    let now = 0; const goneAt = new Map();
    const spawn = (_command, args) => {
      const label = args[1].split('/').at(-1);
      if (args[0] === 'bootout') { goneAt.set(label, now + linger); return { status: 0 }; }
      return goneAt.has(label) && now >= goneAt.get(label) ? { status: 113, stderr: `Could not find service "${label}" in domain for user/501` } : { status: 0 };
    };
    try { return { stopped: stopAgentsForRemoval({ unit, unit_dir: dir }, { uid: 501, spawn, pause: ms => { now += ms; } }) }; }
    catch (error) { return { error, now }; }
  };
  assert.equal(run(0).stopped.length, 2);
  assert.equal(run(9000).stopped.length, 2, 'an agent that needs some seconds to stop is not a failure');
  const never = run(Infinity);
  assert.match(never.error.message, /Could not confirm .* stopped; service files and home were retained\. Run the same command again\./);
  assert.equal(never.now, 10_000);
  for (const label of labels) assert.ok(fs.existsSync(path.join(dir, `${label}.plist`)));
});

test('updating an agent preserves its existing plist when launchd state is unknown or bootout fails', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launchd-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const unit = 'fixture', label = launchdLabels(unit).update;
  const file = path.join(dir, `${label}.plist`), old = `${MARKER}\nold configuration`;
  const receipt = { unit, unit_dir: dir, node: '/usr/bin/node' };
  for (const failure of ['unknown', 'bootout']) {
    fs.writeFileSync(file, old);
    const calls = [];
    const spawn = (_command, args) => {
      calls.push(args[0]);
      if (args[0] === 'print') return failure === 'unknown' ? { status: 1, stderr: 'Operation not permitted' } : { status: 0 };
      if (args[0] === 'bootout') return { status: 1, stderr: 'Operation not permitted' };
      throw new Error(`unexpected launchctl ${args[0]}`);
    };
    assert.throws(() => setUpdateAgent({ receipt, home: dir, enabled: true }, { uid: 501, spawn, plistSpawn: () => ({ status: 0 }) }), /Cannot determine|bootout/);
    assert.equal(fs.readFileSync(file, 'utf8'), old);
    assert.deepEqual(calls, failure === 'unknown' ? ['print'] : ['print', 'bootout', 'print', 'print', 'print']);
  }
});

test('plutil distinguishes missing executable from failed launch', () => {
  assert.equal(lintPlist('fixture', { spawn: () => ({ error: { code: 'ENOENT' } }) }), null);
  assert.equal(lintPlist('fixture', { spawn: () => ({ error: { code: 'EACCES' } }) }), false);
});

test('disabling updates preserves a foreign plist and agent', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launchd-disable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const unit = 'fixture', file = path.join(dir, `${launchdLabels(unit).update}.plist`);
  fs.writeFileSync(file, 'foreign agent');
  assert.throws(() => setUpdateAgent({ receipt: { unit, unit_dir: dir }, enabled: false }, {
    spawn: () => assert.fail('launchctl called before ownership check'),
  }), /generated by dalan/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'foreign agent');
});

test('launchd errors and kickstart details omit subprocess output', () => {
  const diagnostic = 'private fixture diagnostic';
  assert.throws(() => isLoaded(label, seams({ status: 1, stderr: diagnostic })), error =>
    error.message.includes('exit 1') && !error.message.includes(diagnostic));
  assert.deepEqual(loadAgent({ label, plistFile: 'fixture', knownAbsent: true }, {
    spawn: (_command, args) => args[0] === 'bootstrap' ? { status: 0 } : { status: 2, stderr: diagnostic },
  }), { kicked: false, detail: 'exit 2' });
});

test('failed plist rename removes staging files and keeps the original', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launchd-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'fixture.plist');
  fs.writeFileSync(file, MARKER);
  t.mock.method(fs, 'renameSync', () => { throw new Error('rename failed'); });
  assert.throws(() => writeAgentFile(file, `${MARKER} new`), /rename failed/);
  assert.equal(fs.readFileSync(file, 'utf8'), MARKER);
  assert.deepEqual(fs.readdirSync(dir), ['fixture.plist']);
});

for (const failure of ['stage', 'publish', 'bootstrap']) {
  test(`failed timer ${failure} preserves the prior schedule`, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launchd-rollback-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const unit = 'fixture', label = launchdLabels(unit).update;
    const file = path.join(dir, `${label}.plist`), old = `${MARKER}\nprior schedule`;
    fs.writeFileSync(file, old);
    let loaded = true, bootouts = 0;
    const receipt = { unit, unit_dir: dir, node: '/usr/bin/node' };
    const spawn = (_command, args) => {
      if (args[0] === 'print') return loaded ? { status: 0 } : {
        status: 113, stderr: `Could not find service "${label}" in domain for user/501`,
      };
      if (args[0] === 'bootout') { bootouts++; loaded = false; return { status: 0 }; }
      loaded = fs.readFileSync(file, 'utf8') === old;
      return { status: loaded ? 0 : 5 };
    };
    if (failure === 'stage') t.mock.method(fs, 'writeFileSync', () => { throw new Error('stage failed'); });
    if (failure === 'publish') t.mock.method(fs, 'renameSync', () => { throw new Error('publish failed'); });
    assert.throws(() => setUpdateAgent({ receipt, home: dir, enabled: true }, {
      uid: 501, spawn, plistSpawn: () => ({ status: 0 }),
    }), new RegExp(failure));
    assert.equal(loaded, true);
    assert.equal(fs.readFileSync(file, 'utf8'), old);
    assert.equal(bootouts, failure === 'stage' ? 0 : 1);
  });
}
