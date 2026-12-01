import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gitEnv, gitEnvWithoutFilters } from '../src/git-env.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-env-safety-'));
const run = (cwd, args, env = gitEnv()) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env });
try {
  const repo = path.join(root, 'repo'), marker = path.join(root, 'ssh-ran');
  fs.mkdirSync(repo); assert.equal(run(repo, ['init', '-q'], gitEnv()).status, 0);
  const config = run(repo, ['config', 'core.sshCommand', `sh -c 'printf ran > ${marker}; exit 1'`], gitEnv());
  assert.equal(config.status, 0, config.stderr);
  const remote = run(repo, ['ls-remote', 'ssh://example.invalid/repo'], gitEnv());
  assert.equal(fs.existsSync(marker), false, 'repository config cannot choose the SSH command');
  assert.notEqual(remote.status, 0, 'the safe SSH attempt remains an ordinary failed lookup');

  const external = path.join(root, 'external-ran');
  assert.equal(run(repo, ['config', 'diff.external', `sh -c 'printf ran > ${external}; exit 0'`]).status, 0);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'before');
  assert.equal(run(repo, ['add', 'tracked.txt']).status, 0);
  assert.equal(run(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']).status, 0);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'after');
  assert.equal(run(repo, ['diff', '--no-ext-diff', '--no-textconv']).status, 0);
  assert.equal(fs.existsSync(external), false, 'repository config cannot choose an external diff command');

  const filter = path.join(root, 'filter-ran');
  assert.equal(run(repo, ['config', 'filter.marker.clean', `sh -c 'printf ran > ${filter}; cat'`]).status, 0);
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.probe filter=marker\n');
  fs.writeFileSync(path.join(repo, 'a.probe'), 'safe');
  const privateIndex = path.join(root, 'private-index');
  fs.copyFileSync(path.join(repo, '.git', 'index'), privateIndex);
  const objects = path.join(root, 'objects'); fs.mkdirSync(objects);
  const stagingEnv = gitEnvWithoutFilters(repo, {
    ...gitEnv(), GIT_INDEX_FILE: privateIndex, GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(repo, '.git', 'objects'),
  });
  assert.equal(run(repo, ['add', '-A'], stagingEnv).status, 0);
  assert.equal(fs.existsSync(filter), false, 'repository filters cannot run during isolated bridge staging');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
