import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ghEnv } from '../src/gh-env.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-gh-env-'));
const userHome = path.join(root, 'user');
const bridgeHome = path.join(root, 'bridge');
fs.mkdirSync(path.join(userHome, '.config', 'gh'), { recursive: true });
fs.mkdirSync(bridgeHome, { recursive: true });
fs.writeFileSync(path.join(userHome, '.config', 'gh', 'hosts.yml'), 'github.com:\n  user: fixture\n');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('a bridge home without its own login borrows the real user gh config directory, never a token', () => {
  const env = ghEnv({ HOME: bridgeHome }, () => userHome);
  assert.equal(env.GH_CONFIG_DIR, path.join(userHome, '.config', 'gh'));
  assert.equal(env.GH_TOKEN, undefined);
});

// The helper is used only where the host is fixed to github.com (publishing a draft pull request); the mirror askpass keeps the operator-configured service credential.
test('an explicit login source is left alone', () => {
  for (const given of [{ GH_TOKEN: 'x' }, { GITHUB_TOKEN: 'x' }, { GH_CONFIG_DIR: '/elsewhere' }, { XDG_CONFIG_HOME: '/elsewhere' }]) {
    const base = { HOME: bridgeHome, ...given };
    assert.equal(ghEnv(base, () => userHome), base);
  }
});

test('nothing changes when HOME is already the user home or the user has no gh config', () => {
  const same = { HOME: userHome };
  assert.equal(ghEnv(same, () => userHome), same);
  const none = { HOME: bridgeHome };
  assert.equal(ghEnv(none, () => path.join(root, 'nobody')), none);
  assert.equal(ghEnv(none, () => { throw new Error('no user'); }), none);
});

test('a login in the bridge home wins over the user home fallback', () => {
  const custom = fs.mkdtempSync(path.join(root, 'separate-bridge-'));
  const config = path.join(custom, '.config', 'gh');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'hosts.yml'), 'github.com:\n  user: bridge-fixture\n');
  const env = { HOME: custom };
  assert.equal(ghEnv(env, () => userHome), env);
});
