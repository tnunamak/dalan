import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareInChild, prepareNodeModules, resolvePreparedNodeModules, thawTree } from '../src/prepared-node-modules.mjs';

test('preparation deadline rejects even when close never fires', async t => {
  const base = mkdtempSync(join(tmpdir(), 'dalan-prepare-deadline-'));
  const children = [];
  const signals = [];
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 10000 + children.length,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    children.push(child);
    return child;
  });
  const kill = t.mock.method(process, 'kill', (...args) => { signals.push(args); return true; });
  syncBuiltinESMExports();
  let sentinel;
  try {
    const options = { root: base, base, key: 'fixture', flags: [], timeoutMs: 5, env: {} };
    const timeout = { code: 'dependencies_install_failed', message: /timed out/ };
    const watchdog = new Promise((_, reject) => {
      sentinel = setTimeout(() => reject(new Error('fixture deadline did not settle')), 300);
    });
    const first = prepareInChild(options);
    assert.strictEqual(prepareInChild(options), first, 'concurrent callers join before deadline');
    const oldStage = join(base, '.stage-10000-fixture');
    mkdirSync(oldStage);
    await assert.rejects(Promise.race([first, watchdog]), timeout);
    assert.equal(existsSync(oldStage), true, 'timeout must not clean a live child stage');
    assert.deepEqual(signals, [[-10000, 'SIGKILL']]);
    const retry = prepareInChild(options);
    assert.notStrictEqual(retry, first);
    assert.equal(children.length, 2);
    const nextStage = join(base, '.stage-10001-fixture');
    mkdirSync(nextStage);
    children[0].emit('close', null);
    assert.equal(existsSync(oldStage), false, 'late close cleans only its stage');
    assert.equal(existsSync(nextStage), true);
    await assert.rejects(Promise.race([retry, watchdog]), timeout);
    assert.deepEqual(signals, [[-10000, 'SIGKILL'], [-10001, 'SIGKILL']]);
  } finally {
    clearTimeout(sentinel);
    spawn.mock.restore();
    kill.mock.restore();
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test('two owner processes cannot both replace the same invalid preparation', t => {
  const root = mkdtempSync(join(fs.realpathSync(homedir()), 'dalan-publish-'));
  t.after(() => { thawTree(root); rmSync(root, { recursive: true, force: true }); });
  const source = join(root, 'repo'), cacheDir = join(root, 'cache'), execPath = join(root, 'fixture-installer');
  mkdirSync(source);
  // An empty dependency tree is sufficient to exercise publication. No package manager runs.
  fs.writeFileSync(execPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const manifest = { name: 'fixture', version: '1.0.0' };
  fs.writeFileSync(join(source, 'package.json'), JSON.stringify(manifest));
  fs.writeFileSync(join(source, 'package-lock.json'), JSON.stringify({ ...manifest, lockfileVersion: 3, packages: { '': manifest } }));
  const options = { cacheDir, execPath, replaceInvalid: true };
  const initial = prepareNodeModules(source, options);
  const destination = join(initial.treePath, '..');
  fs.chmodSync(join(destination, 'metadata.json'), 0o600);

  const moduleUrl = new URL('../src/prepared-node-modules.mjs', import.meta.url).href;
  const runContender = `
    const { prepareNodeModules } = await import(process.argv[1]);
    try {
      prepareNodeModules(process.argv[2], JSON.parse(process.argv[3]));
      console.log(JSON.stringify({ published: true }));
    } catch (error) {
      console.log(JSON.stringify({ code: error.code ?? null }));
    }
  `;
  const { renameSync } = fs;
  let contender;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === destination && contender === undefined) {
      const child = childProcess.spawnSync(process.execPath, ['--input-type=module', '-e', runContender,
        moduleUrl, source, JSON.stringify(options)], { encoding: 'utf8', timeout: 5000 });
      assert.equal(child.status, 0, child.error?.message ?? child.stderr);
      contender = JSON.parse(child.stdout);
    }
    return renameSync(from, to);
  });
  const repaired = prepareNodeModules(source, options);
  assert.deepEqual({
    contender,
    replaced: fs.readdirSync(cacheDir).filter(name => name.startsWith('.replaced-')).length,
  }, { contender: { code: 'dependencies_install_failed' }, replaced: 1 });
  assert.deepEqual(resolvePreparedNodeModules(source, options), repaired);
  assert.ok(!fs.readdirSync(cacheDir).some(name => name.startsWith('.stage-')));
});
