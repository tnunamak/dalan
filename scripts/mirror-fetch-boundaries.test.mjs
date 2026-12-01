import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fetchMirror } from '../src/mirror-fetch.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'mirror-boundaries-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), mirror = path.join(root, 'mirror.git');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main', source);
  fs.writeFileSync(path.join(source, 'readme'), 'fixture\n');
  git('-C', source, 'add', 'readme');
  git('-C', source, '-c', 'user.email=fixture@example.test', '-c', 'user.name=fixture', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  const sha = git('-C', source, 'rev-parse', 'HEAD');
  return { root, mirror, sha, git, url: new URL('file://' + source).href };
}

function preload({ root }, content) {
  const file = path.join(root, 'preload.mjs');
  fs.writeFileSync(file, content);
  return { ...process.env, NODE_OPTIONS: '--import=' + file };
}

test('invalid mirror deadlines fail before subprocess or lock creation', t => {
  const mirror = path.join(os.homedir(), '.tmp', 'unused-mirror');
  const subprocess = t.mock.method(childProcess, 'spawnSync', () => assert.fail('subprocess called'));
  t.after(() => { subprocess.mock.restore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  for (const timeout of [NaN, Infinity, 0, -1, 1.1, Number.MAX_SAFE_INTEGER + 1, '10']) {
    assert.throws(() => fetchMirror(mirror, 'file:///unused', process.env, timeout), /timeoutMs must be a positive integer/);
  }
});

test('the caller sets a deadline on the supervisor independently of its settlement', t => {
  const subprocess = t.mock.method(childProcess, 'spawnSync', (_command, _args, options) => {
    assert.ok(options.timeout > 100 && options.timeout < 10_000);
    assert.equal(options.killSignal, 'SIGKILL');
    return { error: Object.assign(new Error('fixture supervisor detail'), { code: 'ETIMEDOUT' }), stderr: '' };
  });
  t.after(() => { subprocess.mock.restore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  assert.throws(() => fetchMirror('/unused', 'file:///unused', process.env, 100), /mirror fetch timed out/);
});

test('oversized anchor receipt is rejected and settled private data is cleaned', t => {
  const f = fixture(t);
  const fixtureBin = path.join(f.root, 'bin');
  fs.mkdirSync(fixtureBin);
  const python = execFileSync('which', ['python3'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(fixtureBin, 'python3'), `#!${python}
import os, sys
if sys.argv[2] == '--anchor':
    print(' ' * 65536 + '{"code":0,"timedOut":false,"stderr":""}')
else:
    os.execv(sys.executable, [sys.executable, *sys.argv[1:]])
`, { mode: 0o700 });
  const env = { ...process.env, PATH: fixtureBin + path.delimiter + process.env.PATH };
  assert.throws(() => fetchMirror(f.mirror, f.url, env, 3000, [f.sha]), /fetch anchor receipt exceeded/);
  assert.equal(fs.existsSync(f.mirror + '.fetch-lock'), false);
});

test('mirror diagnostics classify Git failures without copying subprocess text', t => {
  const f = fixture(t);
  const fixtureBin = path.join(f.root, 'bin');
  fs.mkdirSync(fixtureBin);
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(fixtureBin, 'git'), `#!/bin/sh
for arg do
  if [ "$arg" = fetch ]; then
    printf '%s\\n' 'fixture transport detail' >&2
    exit 1
  fi
done
exec "${git}" "$@"
`, { mode: 0o700 });
  const env = { ...process.env, PATH: fixtureBin + path.delimiter + process.env.PATH };
  assert.throws(() => fetchMirror(f.mirror, f.url, env, 3000, [f.sha]), { message: 'git failed: mirror fetch failed' });
});

test('a durability failure blocks ref publication', t => {
  const f = fixture(t);
  const env = preload(f, `
import fs from 'node:fs';
if (process.argv[2] === '--owned-fetch') {
  const sync = fs.fsyncSync;
  const open = fs.openSync;
  const published = new Set();
  fs.openSync = (file, ...args) => {
    const fd = open(file, ...args);
    if (/mirror\\.git\\/objects\\/(?:[0-9a-f]{2}\\/|pack\\/)/.test(file)) published.add(fd);
    return fd;
  };
  fs.fsyncSync = fd => {
    if (published.has(fd)) throw new Error('fixture object sync failed');
    return sync(fd);
  };
}
`);
  assert.throws(() => fetchMirror(f.mirror, f.url, env, 3000, [f.sha]), /mirror object publication failed/);
  assert.equal(f.git('-C', f.mirror, 'for-each-ref'), '');
});

test('expiry during object publication prevents ref updates', t => {
  const f = fixture(t);
  const env = preload(f, `
import fs from 'node:fs';
if (process.argv[2] === '--owned-fetch') {
  const link = fs.linkSync;
  fs.linkSync = (...args) => {
    link(...args);
    const now = performance.now.bind(performance);
    Object.defineProperty(performance, 'now', { value: () => now() + 10000 });
    fs.linkSync = link;
  };
}
`);
  assert.throws(() => fetchMirror(f.mirror, f.url, env, 3000, [f.sha]), /mirror fetch timed out/);
  assert.equal(f.git('-C', f.mirror, 'for-each-ref'), '');
});
