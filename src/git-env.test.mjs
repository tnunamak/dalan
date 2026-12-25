// Dalan does not enter submodules when it reads a worker's changes. The planted program only makes an empty file in the test's own
// folder. Each case has a control: the same call without Dalan's option or mark does run it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { OUTSIDE_SUBMODULES, SKIP_FOLDERS, gitEnv, skipInput, submoduleFolders } from './git-env.mjs';
import { scratchDir } from './test-support/scratch.mjs';
import { treeDigest } from './workspace.mjs';

const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' }).trim();
// A repository with the submodule `lib é`, whose folder names a program for git in its own settings.
function fixture() {
  const root = scratchDir('git-env-'), dir = path.join(root, 'repo'), lib = path.join(dir, 'lib é'), marker = path.join(root, 'ran'), scratch = path.join(root, 'scratch');
  fs.mkdirSync(scratch);
  execFileSync('git', ['init', '-q', dir]); execFileSync('git', ['init', '-q', lib]);
  fs.writeFileSync(path.join(lib, 'f'), 'a\n'); git(lib, 'add', 'f'); git(lib, 'commit', '-qm', 'one');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Hello\n'); git(dir, 'add', 'README.md');
  git(dir, 'update-index', '--add', '--cacheinfo', `160000,${git(lib, 'rev-parse', 'HEAD')},lib é`); git(dir, 'commit', '-qm', 'one');
  git(lib, 'config', 'filter.x.clean', `touch '${marker}'; cat`); fs.writeFileSync(path.join(lib, '.gitattributes'), '* filter=x\n');
  fs.writeFileSync(path.join(lib, 'f'), 'b\n'); // of the same size, so git has to read it
  const ran = action => { fs.rmSync(marker, { force: true }); action(); return fs.existsSync(marker); };
  const call = (args, input) => { const done = spawnSync('git', ['-C', dir, ...args], { env: gitEnv(), input }); assert.equal(done.status, 0, String(done.stderr)); return done.stdout; };
  return { dir, lib, marker, scratch, ran, call };
}

test('a comparison of files does not enter a submodule, and still shows another commit of it', () => {
  const { dir, lib, ran, call } = fixture();
  assert.equal(ran(() => call(['diff', 'HEAD', '--'])), true, 'the control');
  assert.equal(ran(() => assert.equal(String(call(['diff', OUTSIDE_SUBMODULES, 'HEAD', '--'])), '')), false);
  git(lib, 'commit', '-q', '--allow-empty', '-m', 'two');
  assert.match(String(call(['diff', OUTSIDE_SUBMODULES, '--name-only', '-z', 'HEAD', '--'])), /^lib é\0$/);
});

test('adding every file does not enter a marked submodule', () => {
  const { dir, ran, call } = fixture(), listing = () => call(['ls-files', '--stage', '-z']);
  assert.equal(ran(() => call(['add', '-A'])), true, 'the control');
  const { folders, filled } = submoduleFolders(dir, listing());
  assert.deepEqual([folders.map(String), filled], [['lib é'], ['lib é']]);
  call(SKIP_FOLDERS, skipInput(folders));
  const before = String(listing());
  assert.equal(ran(() => call(['add', '-A'])), false);
  assert.equal(String(listing()), before);
});

test('the digest of a folder is not given while a submodule in it holds something, and is given for an empty one', async () => {
  const { dir, lib, marker, scratch } = fixture();
  assert.deepEqual(await treeDigest(dir, scratch), { sha256: null, reason: 'submodule_folder_not_read' });
  assert.equal(fs.existsSync(marker), false);
  fs.rmSync(lib, { recursive: true }); fs.mkdirSync(lib);
  assert.equal((await treeDigest(dir, scratch)).sha256, git(dir, 'rev-parse', 'HEAD^{tree}'));
});

test('git is looked for only in whole paths of PATH, never in the folder that a call runs in', () => {
  const dir = scratchDir('git-env-path-'), marker = path.join(dir, 'ran');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  const run = env => { fs.rmSync(marker, { force: true }); spawnSync('git', ['--version'], { cwd: dir, env }); return fs.existsSync(marker); };
  for (const PATH of [`:${process.env.PATH}`, `.:${process.env.PATH}`]) {
    assert.equal(run({ ...process.env, PATH }), true, 'the control');
    assert.equal(run(gitEnv({ ...process.env, PATH })), false);
  }
  assert.equal(gitEnv({ PATH: '.:' }).PATH, '/usr/bin:/bin');
  assert.equal('PATH' in gitEnv({}), false);
});
