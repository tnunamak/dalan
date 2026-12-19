import './child-env-boundaries.test.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLentEnvironments, maskBuffer, readMasked, DEFAULT_LIMITS, DEFAULT_ISOLATION, LentError } from './lent-env.mjs';

const scratch = () => fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'lent-env-'));

test('default exists without a file; an unknown environment is refused by name', () => {
  const envs = createLentEnvironments({ file: '/nonexistent/lent-exec.json', home: '/home/x' });
  const d = envs.environment('default');
  assert.equal(d.env.HOME, '/home/x');
  assert.deepEqual(d.limits, DEFAULT_LIMITS);
  assert.equal(d.limits.wall_ms, 4 * 3600_000); assert.equal(d.limits.memory_bytes, 8 * 1024 ** 3);
  assert.throws(() => envs.environment('nope'), error => error instanceof LentError && error.code === 'environment_unknown');
  assert.equal(envs.hasEnvironment('default'), true); assert.equal(envs.hasEnvironment('nope'), false);
});

test('variables, secret env files, PATH and limits are read from disk each time and versioned', () => {
  const dir = scratch();
  try {
    const secrets = path.join(dir, 'live.env');
    fs.writeFileSync(secrets, '# c\nexport TOKEN="s3cr3t-token-value"\nSHORT=abc\n', { mode: 0o600 });
    const file = path.join(dir, 'lent-exec.json');
    const write = limits => fs.writeFileSync(file, JSON.stringify({ resources: ['pco-hosts'], environments: { 'conformance-live': { variables: { SSH_CONFIG: '/x/ssh_config' }, env_files: [secrets], path: '/a:/b', limits } } }));
    write({ wall_ms: 7200000, memory_bytes: 6 * 1024 ** 3 });
    const envs = createLentEnvironments({ file });
    const e = envs.environment('conformance-live');
    assert.equal(e.env.TOKEN, 's3cr3t-token-value'); assert.equal(e.env.SSH_CONFIG, '/x/ssh_config'); assert.equal(e.env.PATH, '/a:/b');
    assert.equal(e.limits.memory_bytes, 6 * 1024 ** 3); assert.equal(e.limits.tasks, DEFAULT_LIMITS.tasks);
    assert.deepEqual(e.secretValues, ['s3cr3t-token-value'], 'values under 8 bytes are not masked');
    assert.equal(envs.hasResource('pco-hosts'), true); assert.equal(envs.hasResource('other'), false);
    write({ wall_ms: 3600000 });
    assert.notEqual(envs.environment('conformance-live').version, e.version);
    fs.chmodSync(secrets, 0o644);
    assert.throws(() => envs.environment('conformance-live'), error => error.code === 'env_file_mode');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an invalid file is refused with a reason, never half-used', () => {
  const dir = scratch();
  try {
    const file = path.join(dir, 'lent-exec.json');
    for (const bad of [{ environments: { Bad: {} } }, { environments: { a: { limits: { wall_ms: 5 } } } }, { environments: { a: { env_files: ['relative'] } } }, { environments: { a: { x: 1 } } }, { extra: 1 }]) {
      fs.writeFileSync(file, JSON.stringify(bad));
      assert.throws(() => createLentEnvironments({ file }).environment('default'), error => error.code === 'lent_exec_invalid');
    }
    fs.writeFileSync(file, '{nope');
    assert.throws(() => createLentEnvironments({ file }).environment('default'), error => error.code === 'lent_exec_invalid');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the mask replaces a secret with the same number of bytes, so offsets line up', () => {
  const out = maskBuffer(Buffer.from('a s3cr3t-token-value b s3cr3t-token-value'), ['s3cr3t-token-value']);
  assert.equal(out.toString(), 'a ****************** b ******************');
  assert.equal(maskBuffer(Buffer.from('nothing here'), ['s3cr3t-token-value']).toString(), 'nothing here');
});

test('a secret split across two chunks is masked in both', () => {
  const dir = scratch();
  try {
    const secret = 'ABCDEFGH-IJKLMNOP', log = path.join(dir, 'out.log');
    fs.writeFileSync(log, `line one\nkey=${secret} end\n`);
    const fd = fs.openSync(log, 'r');
    const at = 'line one\nkey='.length + 6; // the cut falls inside the secret
    const first = readMasked(fd, 0, at, [secret]).toString(), second = readMasked(fd, at, 100, [secret]).toString();
    fs.closeSync(fd);
    assert.equal(first + second, 'line one\nkey=*****************'.concat(' end\n'));
    assert.ok(!(first + second).includes('ABCDEF') && !first.includes('GH-') && !second.includes('GH-'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an account without a password entry still loads, with HOME as the run home', t => {
  t.mock.method(os, 'userInfo', () => { throw Object.assign(new Error('uv_os_get_passwd returned ENOENT'), { code: 'ERR_SYSTEM_ERROR' }); });
  const envs = createLentEnvironments({ file: '/nonexistent/lent-exec.json' });
  assert.equal(envs.environment('default').env.HOME, os.homedir());
});

for (const [description, fallback] of [['empty', ''], ['null', null]]) {
  test(`an account with ${description} fallback has no HOME or null values in the child environment`, t => {
    t.mock.method(os, 'userInfo', () => { throw new Error('no password entry'); });
    t.mock.method(os, 'homedir', () => fallback);
    const { env } = createLentEnvironments().environment();
    assert.deepEqual(Object.entries(env).filter(([key, value]) => key === 'HOME' || value === null), []);
  });
}

test('a usable fallback home is inherited but an explicit run home takes precedence', t => {
  t.mock.method(os, 'userInfo', () => { throw new Error('no password entry'); });
  t.mock.method(os, 'homedir', () => '/fixture/lent-fallback-home');
  assert.equal(createLentEnvironments().environment().env.HOME, '/fixture/lent-fallback-home');
  assert.equal(createLentEnvironments({ home: '/fixture/lent-explicit-home' }).environment().env.HOME, '/fixture/lent-explicit-home');
});

test('the owner HOME variable overrides the run home even when the account fallback is empty', t => {
  const dir = scratch();
  try {
    const file = path.join(dir, 'lent-exec.json');
    fs.writeFileSync(file, JSON.stringify({ environments: { default: { variables: { HOME: '/fixture/lent-owner-home' } } } }));
    t.mock.method(os, 'userInfo', () => { throw new Error('no password entry'); });
    t.mock.method(os, 'homedir', () => '');
    assert.equal(createLentEnvironments({ file }).environment().env.HOME, '/fixture/lent-owner-home');
    assert.equal(createLentEnvironments({ file, home: '/fixture/lent-explicit-home' }).environment().env.HOME, '/fixture/lent-owner-home');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('isolation defaults to visible home and network on, and merges per key', () => {
  const dir = scratch();
  try {
    const file = path.join(dir, 'lent-exec.json');
    fs.writeFileSync(file, JSON.stringify({ environments: { sealed: { isolation: { home: 'hidden' } }, offline: { isolation: { network: 'off' } }, both: { isolation: { home: 'hidden', network: 'off' } } } }));
    const envs = createLentEnvironments({ file });
    assert.deepEqual(envs.environment('default').isolation, DEFAULT_ISOLATION);
    assert.deepEqual(envs.environment('default').isolation, { home: 'visible', network: 'on' });
    assert.deepEqual(envs.environment('sealed').isolation, { home: 'hidden', network: 'on' });
    assert.deepEqual(envs.environment('offline').isolation, { home: 'visible', network: 'off' });
    assert.deepEqual(envs.environment('both').isolation, { home: 'hidden', network: 'off' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an invalid isolation setting is refused like the other environment fields', () => {
  const dir = scratch();
  try {
    const file = path.join(dir, 'lent-exec.json');
    for (const isolation of [{ home: 'gone' }, { network: 'maybe' }, { cpu: 'off' }, 'hidden', ['hidden'], null, { home: 1 }]) {
      fs.writeFileSync(file, JSON.stringify({ environments: { a: { isolation } } }));
      assert.throws(() => createLentEnvironments({ file }).environment('a'),
        error => error.code === 'lent_exec_invalid' && /isolation/.test(error.message), JSON.stringify(isolation));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('variables that would steer systemd-run itself are refused, from variables and from env files (R-179)', () => {
  const dir = scratch();
  try {
    const file = path.join(dir, 'lent-exec.json');
    for (const name of ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'SYSTEMD_LOG_LEVEL', 'NOTIFY_SOCKET']) {
      fs.writeFileSync(file, JSON.stringify({ environments: { a: { variables: { [name]: 'x' } } } }));
      assert.throws(() => createLentEnvironments({ file }).environment('a'), error => error.code === 'lent_exec_invalid' && error.message.includes(name), `variable ${name}`);
    }
    const secret = path.join(dir, 'secrets.env');
    fs.writeFileSync(secret, 'XDG_RUNTIME_DIR=/tmp/elsewhere\n', { mode: 0o600 });
    fs.writeFileSync(file, JSON.stringify({ environments: { b: { env_files: [secret] } } }));
    assert.throws(() => createLentEnvironments({ file }).environment('b'), error => error.code === 'lent_exec_invalid' && error.message.includes('XDG_RUNTIME_DIR'));
    fs.writeFileSync(file, JSON.stringify({ environments: { c: { variables: { PATH: '/usr/bin', LIVE: '1' } } } }));
    assert.equal(createLentEnvironments({ file }).environment('c').env.LIVE, '1', 'ordinary names stay lendable');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
