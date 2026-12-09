import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { treeDigest } from '../src/workspace.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP ?? path.join(os.homedir(), '.tmp'), 'tree-digest-deadline-'));
  const dir = path.join(root, 'repo'), scratch = path.join(root, 'digest');
  fs.mkdirSync(dir);
  fs.mkdirSync(scratch);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function git(...args) {
    const result = childProcess.spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'fixture.txt'), 'tracked fixture\n');
  git('add', 'fixture.txt');

  let monotonic = 0, wall = Date.now();
  t.mock.method(performance, 'now', () => monotonic);
  t.mock.method(Date, 'now', () => wall);
  const copy = fs.copyFileSync;
  const setAfterCopy = (elapsed, wallChange = 0) => {
    t.mock.method(fs, 'copyFileSync', (...args) => {
      copy(...args);
      monotonic = elapsed;
      wall += wallChange;
    });
  };
  const spawn = childProcess.spawn;
  const invocations = [];
  const expireAfterWriteTree = { enabled: false };
  const spy = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    invocations.push({ step: args[2], timeout: options.timeout });
    const child = spawn(command, args, options);
    if (expireAfterWriteTree.enabled && args[2] === 'write-tree') child.once('close', () => { monotonic = 120_001; });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  return { dir, scratch, invocations, setAfterCopy, expireAfterWriteTree, git };
}

test('elapsed monotonic time stops new digest commands even if the wall clock moves back', async t => {
  const { dir, scratch, invocations, setAfterCopy } = fixture(t);
  setAfterCopy(120_001, -3_600_000);
  assert.deepEqual(await treeDigest(dir, scratch), { sha256: null, reason: 'git_timeout_or_error' });
  assert.deepEqual(invocations.map(({ step }) => step), ['rev-parse', 'rev-parse']);
  assert.ok(fs.readdirSync(scratch).every(name => !name.startsWith('index-')));
});

test('each digest command receives at most the remaining time', async t => {
  const { dir, scratch, invocations, setAfterCopy, git } = fixture(t);
  git('update-index', '--skip-worktree', 'fixture.txt');
  fs.unlinkSync(path.join(dir, 'fixture.txt'));
  setAfterCopy(119_100, 119_100);
  assert.match((await treeDigest(dir, scratch, ['fixture.txt'])).sha256, /^[a-f0-9]{40}$/);
  assert.ok(invocations.some(({ step }) => step === 'update-index'));
  assert.ok(invocations.slice(2).every(({ timeout }) => timeout === 900), JSON.stringify(invocations));
});

test('a final digest completed after the deadline is unavailable', async t => {
  const { dir, scratch, expireAfterWriteTree } = fixture(t);
  expireAfterWriteTree.enabled = true;
  assert.deepEqual(await treeDigest(dir, scratch), { sha256: null, reason: 'git_timeout_or_error' });
  assert.ok(fs.readdirSync(scratch).every(name => !name.startsWith('index-')));
});
