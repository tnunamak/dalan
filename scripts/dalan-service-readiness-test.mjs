import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// All reads from the diagnostic go to throwaway homes. This preload also
// refuses database opens, connection attempts or handing the command to a
// different executable, so the assertions are not just about its output.
const tripwires = 'data:text/javascript,' + encodeURIComponent(`
  import { syncBuiltinESMExports } from 'node:module';
  import child from 'node:child_process';
  import fs from 'node:fs';
  import net from 'node:net';
  import sqlite from 'node:sqlite';
  const trip = name => { throw Error('readiness unexpectedly invoked ' + name); };
  for (const operation of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) child[operation] = () => trip(operation);
  net.Socket.prototype.connect = () => trip('network or admin socket');
  sqlite.DatabaseSync = class { constructor() { trip('SQLite'); } };
  for (const operation of ['openSync', 'readFileSync']) {
    const actual = fs[operation];
    fs[operation] = (target, ...options) => {
      if (/(?:^|\\/)(?:resource-url|bridge\\.db|as\\.sqlite)$/.test(String(target))) trip(String(target));
      return actual(target, ...options);
    };
  }
  syncBuiltinESMExports();
`);

const cli = fileURLToPath(new URL('../bin/dalan.mjs', import.meta.url));
function makeHome(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dalan-offline-doctor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function receipt(home, value, { mode = 0o600, config = 'dalan' } = {}) {
  const dir = path.join(home, '.config', config);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'service-install.json');
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode });
  fs.chmodSync(file, mode);
  return file;
}
const record = home => ({ schema_version: 1, home, unit: 'fixture-unit', origin: 'https://fixture.invalid' });
const launch = (home, args = ['--readiness', '--json'], selected = home) => spawnSync(
  process.execPath, ['--import', tripwires, cli, 'doctor', ...args],
  { encoding: 'utf8', env: { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), DALAN_HOME: selected, NO_COLOR: '1' } },
);
const json = (home, selected = home) => {
  const result = launch(home, undefined, selected);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
const report = (installation, reason) => ({
  schema_version: 1, installation, reason, runtime: 'not-checked', managed_readiness: 'unqualified',
});

test('DoctorReadsImmutableProjectionWithoutEffects', t => {
  const home = makeHome(t);
  const file = receipt(home, record(home));
  const dummy = makeHome(t);
  fs.mkdirSync(path.join(dummy, 'bin'));
  fs.writeFileSync(path.join(dummy, 'bin', 'dalan.mjs'), 'throw Error("wrong diagnostic version");');
  fs.symlinkSync(dummy, path.join(home, 'current'), 'dir');
  const before = fs.readFileSync(file);
  assert.deepEqual(json(home), report('recorded', 'installer-record-present'));
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readdirSync(home).sort(), ['.config', 'current']);
  receipt(home, { ...record(home), enrollment_pending: true });
  assert.deepEqual(json(home), report('enrollment-pending', 'installer-enrollment-pending'));
  const plain = launch(home, ['--readiness']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /enrollment is pending/i);
  assert.match(plain.stdout, /running state was not checked/i);
  assert.doesNotMatch(plain.stdout, /fixture.invalid|fixture-unit/);
});

test('DoctorReadinessSeparatesPreparedAndCompletedInstall', t => {
  const home = makeHome(t);
  receipt(home, { ...record(home), install_phase: 'prepared' });
  assert.deepEqual(json(home), report('prepared', 'installer-install-prepared'));
  receipt(home, { ...record(home), install_phase: 'completed' });
  assert.deepEqual(json(home), report('completed', 'installer-install-completed'));
  receipt(home, { ...record(home), install_phase: 'completed', enrollment_pending: true });
  assert.deepEqual(json(home), report('enrollment-pending', 'installer-enrollment-pending'));
  receipt(home, { ...record(home), install_phase: 'assume-ready' });
  assert.deepEqual(json(home), report('unknown', 'installer-record-unusable'));
});

test('DoctorRejectsStaleInstallPlanBinding', t => {
  const home = makeHome(t);
  const prepared = {
    ...record(home), port: 12345, target: '127.0.0.1:12345',
    enable_workspace: false, enable_t3: false, workers: ['fixture-worker'],
  };
  const tuple = [1, home, prepared.origin, prepared.port, prepared.target, false, false, prepared.unit, prepared.workers];
  const fingerprint = createHash('sha256').update(JSON.stringify(['dalan-install-scope-v1', ...tuple])).digest('hex');
  const completed = { ...prepared, install_plan_sha256: fingerprint, install_phase: 'completed' };
  receipt(home, completed);
  assert.deepEqual(json(home), report('completed', 'installer-install-completed'));
  // Mutable local bookkeeping does not rebind the inspected configuration.
  receipt(home, { ...completed, auto_update: false, route_handle: { id: 'fixture-record' } });
  assert.deepEqual(json(home), report('completed', 'installer-install-completed'));
  for (const change of [
    { unit: 'different-fixture-label' }, { workers: ['other-fixture-worker'] },
    { install_plan_sha256: 'not-a-fingerprint' },
  ]) {
    receipt(home, { ...completed, ...change });
    assert.deepEqual(json(home), report('unknown', 'installer-plan-binding-mismatch'));
  }
});

test('DoctorDoesNotTreatCopiedInstallHomeAsSame', t => {
  const home = makeHome(t);
  const base = { ...record(home), install_phase: 'completed' };
  const file = receipt(home, base);
  const config = path.dirname(file);
  const a = fs.lstatSync(home, { bigint: true }), b = fs.lstatSync(config, { bigint: true });
  const observed = ['dalan-install-home-v1', home, config, a.uid, a.dev, a.ino, b.dev, b.ino].map(String);
  const bound = { ...base, install_home_sha256: createHash('sha256').update(JSON.stringify(observed)).digest('hex') };
  receipt(home, bound);
  assert.deepEqual(json(home), report('completed', 'installer-install-completed'));
  const sameBytes = fs.readFileSync(file);
  fs.renameSync(config, config + '-fixture-old');
  fs.mkdirSync(config, { mode: 0o700 });
  fs.writeFileSync(file, sameBytes, { mode: 0o600 });
  assert.deepEqual(fs.readFileSync(file), sameBytes);
  assert.deepEqual(json(home), report('unknown', 'installer-home-binding-mismatch'));
});

test('DoctorReadinessKeepsMissingAndUntrustedMetadataUnknown', t => {
  const home = makeHome(t);
  assert.deepEqual(json(home, ''), report('unknown', 'no-bridge-home'));
  assert.deepEqual(json(home), report('unknown', 'installer-record-missing'));
  for (const value of [
    '{{broken', { ...record(home), schema_version: 2 }, { ...record(home), home: '/elsewhere' },
    { ...record(home), enrollment_pending: 'yes' }, ' '.repeat(70_000),
  ]) {
    receipt(home, value);
    assert.deepEqual(json(home), report('unknown', 'installer-record-unusable'));
  }
  const file = receipt(home, record(home), { mode: 0o644 });
  assert.deepEqual(json(home), report('unknown', 'installer-record-unusable'));
  const foreign = makeHome(t);
  const other = receipt(foreign, record(foreign));
  fs.unlinkSync(file);
  fs.symlinkSync(other, file);
  assert.deepEqual(json(home), report('unknown', 'installer-record-unusable'));
});

test('DoctorReadinessUsesTheSelectedHomeAndCannotRunOtherDoctorModes', t => {
  const shell = makeHome(t), selected = makeHome(t);
  receipt(selected, record(selected), { config: 'dot-bridge' });
  fs.mkdirSync(path.join(shell, '.config', 'dalan'), { recursive: true });
  fs.writeFileSync(path.join(shell, '.config', 'dalan', 'home'), selected + '\n');
  assert.deepEqual(json(shell, ''), report('recorded', 'installer-record-present'));
  assert.deepEqual(json(shell, shell), report('unknown', 'installer-record-missing'));
  for (const flags of [['--auth'], ['--checks'], ['--worker', 'fake'], ['--readiness']]) {
    const result = launch(shell, ['--readiness', '--json', ...flags]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(result.stderr).error, /cannot be combined|only.*--json/i);
  }
});
