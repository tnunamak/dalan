import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { markUsed, npmCliPath, prepareInChild, prepareNodeModules, readRegular, thawTree, validateTree } from '../src/prepared-node-modules.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.homedir(), 'dalan-prep-regression-'));
  t.after(() => { thawTree(root); fs.rmSync(root, { recursive: true, force: true }); });
  return root;
}

test('ignores an npm hint outside the Node installation', t => {
  const root = fixture(t);
  const ambient = path.join(root, 'npm-cli.js');
  fs.writeFileSync(ambient, '');
  assert.equal(npmCliPath({ env: { npm_execpath: ambient } }), npmCliPath({ env: {} }));
});

test('rejects a large regular file before reading it', t => {
  const file = path.join(fixture(t), 'package-lock.json');
  fs.closeSync(fs.openSync(file, 'w'));
  fs.truncateSync(file, 129 * 1024 * 1024);
  const read = t.mock.method(fs, 'readFileSync', () => assert.fail('over-budget file was read'));
  assert.throws(() => readRegular(file), /size limit/);
  assert.equal(read.mock.callCount(), 0);
});

test('rejects deeply nested dependency trees', t => {
  const root = fixture(t);
  let dir = root;
  for (let depth = 0; depth < 140; depth++) {
    dir = path.join(dir, 'd');
    fs.mkdirSync(dir, { mode: 0o555 });
    if (depth < 139) fs.chmodSync(dir, 0o755);
  }
  for (let current = dir; current.startsWith(root); current = path.dirname(current)) fs.chmodSync(current, 0o555);
  assert.throws(() => validateTree(root), /depth limit/);
});

function preparationFixture(t) {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
  const cli = path.join(root, 'npm');
  fs.writeFileSync(cli, '');
  return { root, options: { cacheDir: path.join(root, 'cache'), execPath: path.join(root, 'node') } };
}

test('restores the old slot when a replacement cannot be published', t => {
  const { root, options } = preparationFixture(t);
  const spawn = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0 }));
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const original = prepareNodeModules(root, options);
  const destination = path.dirname(original.treePath);
  fs.unlinkSync(path.join(destination, 'metadata.json'));
  const inode = fs.statSync(destination).ino;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === destination && path.basename(src).startsWith('.stage-')) throw new Error('fixture publish failure');
    return rename(src, dest);
  });
  assert.throws(() => prepareNodeModules(root, { ...options, replaceInvalid: true }), /fixture publish failure/);
  assert.equal(fs.statSync(destination).ino, inode);
});

test('reports staging cleanup failure alongside the preparation error', t => {
  const { root, options } = preparationFixture(t);
  const spawn = t.mock.method(childProcess, 'spawnSync', () => ({ status: 1 }));
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const remove = fs.rmSync;
  const rm = t.mock.method(fs, 'rmSync', (file, ...args) => {
    if (path.basename(file).startsWith('.stage-')) throw new Error('fixture cleanup failure');
    return remove(file, ...args);
  });
  try {
    assert.throws(() => prepareNodeModules(root, options), {
      code: 'dependencies_install_failed',
      message: /exit status 1.*fixture cleanup failure/,
    });
  } finally { rm.mock.restore(); }
});

function childFixture(t) {
  const base = fixture(t);
  const child = Object.assign(new EventEmitter(), { pid: 10000, stdout: new EventEmitter(), stderr: new EventEmitter() });
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  return { base, child, options: { root: base, base, key: 'a'.repeat(64) + ':' + 'b'.repeat(64), flags: [] } };
}

test('rejects a zero-exit child receipt with the wrong shape', async t => {
  const { child, options } = childFixture(t);
  const result = prepareInChild(options);
  child.stdout.emit('data', '[]');
  child.emit('close', 0);
  await assert.rejects(result, /invalid preparation receipt/);
});

test('rejects a child receipt pointing outside its expected slot', async t => {
  const { base, child, options } = childFixture(t);
  const result = prepareInChild(options);
  child.stdout.emit('data', JSON.stringify({ treePath: path.join(base, 'other', 'node_modules'), workspaceTrees: [] }));
  child.emit('close', 0);
  await assert.rejects(result, /invalid preparation receipt/);
});

test('reports when the parent cannot clean a stopped child stage', async t => {
  const { base, child, options } = childFixture(t);
  const stage = path.join(base, '.stage-10000-fixture');
  fs.mkdirSync(stage);
  const remove = fs.rmSync;
  const rm = t.mock.method(fs, 'rmSync', (file, ...args) => {
    if (file === stage) throw new Error('fixture cleanup failure');
    return remove(file, ...args);
  });
  try {
    const result = prepareInChild(options);
    child.emit('close', 1);
    await assert.rejects(result, /exit 1.*fixture cleanup failure/);
  } finally { rm.mock.restore(); }
});

test('corrects future cache timestamps on use', t => {
  const root = fixture(t);
  const meta = path.join(root, 'metadata.json');
  fs.writeFileSync(meta, '{}');
  const now = 100000000;
  fs.utimesSync(meta, now / 1000 + 1, now / 1000 + 1);
  markUsed(root, now);
  assert.equal(fs.statSync(meta).mtimeMs, now);
});

test('accepts a well-formed receipt for the expected cache slot', async t => {
  const { base, child, options } = childFixture(t);
  const [lock, slot] = options.key.split(':');
  const receipt = {
    treePath: path.join(base, lock, slot, 'node_modules'),
    workspaceTrees: [{ path: 'packages/core', treePath: path.join(base, lock, slot, 'workspaces/packages/core/node_modules') }],
    lock_sha256: lock,
    manifest_sha256: 'c'.repeat(64),
    runtime: { node: process.version },
  };
  const result = prepareInChild(options);
  child.stdout.emit('data', JSON.stringify(receipt));
  child.emit('close', 0);
  assert.deepEqual(await result, receipt);
});
