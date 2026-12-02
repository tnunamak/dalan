import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { withCheckMetadata } from './projects.mjs';

test('an asynchronous metadata callback retains its pinned files until it settles', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dalan-meta-fixture-'));
  const oldRoot = process.env.DALAN_WORKSPACE_ROOT;
  process.env.DALAN_WORKSPACE_ROOT = join(root, 'work');
  try {
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    writeFileSync(join(root, 'package.json'), '{"name":"fixture"}\n');
    git('add', 'package.json');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
      '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fixture');
    const revision = git('rev-parse', 'HEAD');
    let scratch;
    const value = await withCheckMetadata(root, revision, async directory => {
      scratch = directory;
      await Promise.resolve();
      return JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    });
    assert.deepEqual(value, { name: 'fixture' });
    assert.equal(existsSync(scratch), false);
    const synchronous = withCheckMetadata(root, revision, directory => {
      scratch = directory;
      return readFileSync(join(directory, 'package.json'), 'utf8');
    });
    assert.equal(typeof synchronous, 'string');
    assert.equal(existsSync(scratch), false);
    const syncError = new Error('synchronous metadata failure');
    assert.throws(() => withCheckMetadata(root, revision, directory => {
      scratch = directory;
      throw syncError;
    }), error => error === syncError);
    assert.equal(existsSync(scratch), false);
    const rejection = new Error('asynchronous metadata failure');
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const pending = withCheckMetadata(root, revision, async directory => {
      scratch = directory;
      await gate;
      throw rejection;
    });
    assert.equal(readFileSync(join(scratch, 'package.json'), 'utf8'), '{"name":"fixture"}\n');
    release();
    await assert.rejects(pending, error => error === rejection);
    assert.equal(existsSync(scratch), false);
  } finally {
    if (oldRoot === undefined) delete process.env.DALAN_WORKSPACE_ROOT;
    else process.env.DALAN_WORKSPACE_ROOT = oldRoot;
    rmSync(root, { recursive: true, force: true });
  }
});
