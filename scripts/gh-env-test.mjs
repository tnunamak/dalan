import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { ghEnv } from '../src/gh-env.mjs';
import { gitEnv } from '../src/git-env.mjs';
import { hostGitEnv } from '../src/projects.mjs';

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

// ghEnv is used only where the host is fixed to github.com (publishing a draft pull request). The password helper for
// fetches follows the same order, and borrows the user's login only when git asks for github.com itself: see the tests below.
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

// A stand-in for gh with its login in the system keychain: it finds the login by HOME, and a config directory alone is not enough.
const bin = path.join(root, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh
[ "$1 $2" = "auth token" ] || exit 2
printf 'host=%s\\n' "$GH_HOST" >> "$FIXTURE_LOG"
if [ -n "$GH_TOKEN" ]; then echo from-variable; exit 0; fi
if [ -n "$GH_CONFIG_DIR" ]; then echo from-config-dir; exit 0; fi
if [ -n "$XDG_CONFIG_HOME" ]; then echo from-xdg; exit 0; fi
[ -r "$HOME/.config/gh/hosts.yml" ] || exit 1
echo "from-home:$HOME"
`, { mode: 0o755 });
const log = path.join(root, 'gh.log');
process.env.DALAN_WORKSPACE_ROOT = path.join(root, 'workspace');
const fetchEnv = (given = {}, user = () => userHome) =>
  gitEnv(hostGitEnv({ PATH: `${bin}:${process.env.PATH}`, HOME: bridgeHome, FIXTURE_LOG: log, ...given }, user));
// Git itself asks here, so its own words for the question are part of the test.
const password = (env, host = 'github.com') => {
  fs.writeFileSync(log, '');
  const asked = spawnSync('git', ['credential', 'fill'], { cwd: root, env, encoding: 'utf8', input: `protocol=https\nhost=${host}\n\n` });
  return /^password=(.*)$/m.exec(asked.stdout)?.[1] ?? '';
};

test('a private repository is fetched with the login of the person, although Dalan has its own home', () => {
  const env = fetchEnv();
  assert.equal(password(env), `from-home:${userHome}`);
  assert.equal(fs.readFileSync(log, 'utf8'), 'host=github.com\n', 'gh is asked once, for github.com');
  assert.equal(env.HOME, bridgeHome, 'git and everything else keep the home of Dalan');
  assert.equal(env.GH_CONFIG_DIR, undefined);
  assert.doesNotMatch(JSON.stringify(env), /from-home/, 'the login is not in the environment');
  assert.doesNotMatch(fs.readFileSync(env.GIT_ASKPASS, 'utf8'), /from-home/, 'and not in the helper file');
});

test('a fetch from another host never gets the login of the person', () => {
  for (const host of ['git.example.invalid', 'github.com.example.invalid', 'github.com:8443'])
    assert.equal(password(fetchEnv(), host), '', host);
});

test('a login that was chosen for Dalan keeps its place for a fetch', () => {
  assert.equal(password(fetchEnv({ GH_TOKEN: 'fixture' })), 'from-variable');
  assert.equal(password(fetchEnv({ GH_CONFIG_DIR: path.join(root, 'elsewhere') })), 'from-config-dir');
  assert.equal(password(fetchEnv({ XDG_CONFIG_HOME: path.join(root, 'elsewhere') })), 'from-xdg');
  const own = fs.mkdtempSync(path.join(root, 'own-login-'));
  fs.mkdirSync(path.join(own, '.config', 'gh'), { recursive: true });
  fs.writeFileSync(path.join(own, '.config', 'gh', 'hosts.yml'), 'github.com:\n  user: own-fixture\n');
  assert.equal(password(fetchEnv({ HOME: own })), `from-home:${own}`);
});

test('without a login of the person nothing is borrowed, also not a home that the environment names', () => {
  const nobody = () => path.join(root, 'nobody');
  assert.equal(password(fetchEnv({}, nobody)), '');
  assert.equal(password(fetchEnv({ DALAN_GH_HOME: userHome }, nobody)), '');
});
