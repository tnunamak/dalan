import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { applyPatch } from '../src/patch-apply.mjs';

const baseSha = 'a'.repeat(40);
const file = 'draft [local].txt';
for (const {name, present, tracked, refused} of [
  {name: 'existing untracked path', present: true, tracked: false, refused: true},
  {name: 'tracked path with literal metacharacters', present: true, tracked: true, refused: false},
  {name: 'new absent path', present: false, tracked: false, refused: false},
]) {
  test(`apply preflight handles ${name}`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-apply-index-'));
    try {
      if (present) fs.writeFileSync(path.join(dir, file), 'local draft\n');
      const runGit = (_dir, args) => {
        if (args[1] === '--show-toplevel') return {status: 0, stdout: Buffer.from(dir + '\n')};
        if (args[1] === '--numstat') return {status: 0, stdout: Buffer.from(`1\t1\t${file}\0`)};
        if (args[0] === '--literal-pathspecs') {
          assert.deepEqual(args, ['--literal-pathspecs', 'ls-files', '--cached', '-z', '--', file]);
          return {status: 0, stdout: Buffer.from(tracked ? file + '\0' : '')};
        }
        assert.notDeepEqual(args, ['apply', '-'], 'preflight never writes');
        return {status: 0, stdout: baseSha};
      };
      const check = () => applyPatch({dir, patch: 'fixture', baseSha, checkOnly: true, runGit});
      if (refused) assert.throws(check, /patch touches untracked path/);
      else assert.deepEqual(check(), [file]);
      if (present) assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), 'local draft\n');
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
}

// The same guard against a real repository. Each case builds its own repository in a temporary
// directory, commits a base, takes a real diff of a scratch change, puts the tree back and applies it.
function realRepo(dir, files) {
  const repo = path.join(dir, 'repo');
  const env = {...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(dir, 'no-global-config'), HOME: dir};
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) delete env[name];
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'init.defaultBranch=main', ...args],
  {cwd: repo, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe']});
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, name)), {recursive: true});
    fs.writeFileSync(path.join(repo, name), text);
  };
  const read = name => fs.readFileSync(path.join(repo, name), 'utf8');
  const exists = name => fs.existsSync(path.join(repo, name));
  fs.mkdirSync(repo);
  git('init', '-q');
  for (const [name, text] of Object.entries(files)) write(name, text);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD').trim();
  const diffOf = change => {
    change();
    git('add', '-A');
    const patch = git('diff', '--cached', '-M', '--binary', 'HEAD');
    git('reset', '-q', '--hard', 'HEAD');
    return patch;
  };
  const apply = (patch, checkOnly = false) => applyPatch({dir: repo, patch, baseSha, env, checkOnly});
  return {git, write, read, exists, diffOf, apply};
}
const realCase = (name, files, body) => test(`real repository: ${name}`, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-apply-real-'));
  try { body(realRepo(dir, files)); }
  finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

realCase('an untracked file at a touched path is refused and left as it was', {'notes.txt': 'base\n'}, r => {
  const patch = r.diffOf(() => r.write('notes.txt', 'changed\n'));
  // A later commit stops tracking the file, which stays on disk as a local untracked file.
  r.git('rm', '-q', '--cached', 'notes.txt');
  r.git('commit', '-q', '-m', 'stop tracking notes');
  for (const checkOnly of [true, false]) assert.throws(() => r.apply(patch, checkOnly), /patch touches untracked path "notes\.txt"/);
  assert.equal(r.read('notes.txt'), 'base\n');
});
realCase('a tracked file applies, and its preflight writes nothing', {'notes.txt': 'base\n'}, r => {
  const patch = r.diffOf(() => r.write('notes.txt', 'changed\n'));
  assert.deepEqual(r.apply(patch, true), ['notes.txt']);
  assert.equal(r.read('notes.txt'), 'base\n');
  assert.deepEqual(r.apply(patch), ['notes.txt']);
  assert.equal(r.read('notes.txt'), 'changed\n');
});
realCase('a new file applies', {'notes.txt': 'base\n'}, r => {
  const patch = r.diffOf(() => r.write('docs/new.txt', 'fresh\n'));
  assert.equal(r.exists('docs/new.txt'), false);
  assert.deepEqual(r.apply(patch), ['docs/new.txt']);
  assert.equal(r.read('docs/new.txt'), 'fresh\n');
});
realCase('a rename and a delete of tracked files apply', {'old.txt': 'kept text\n', 'gone.txt': 'remove me\n'}, r => {
  const patch = r.diffOf(() => { r.git('mv', 'old.txt', 'renamed.txt'); r.git('rm', '-q', 'gone.txt'); });
  assert.match(patch, /rename from old\.txt/);
  assert.deepEqual(r.apply(patch).sort(), ['gone.txt', 'old.txt', 'renamed.txt']);
  assert.deepEqual([r.exists('old.txt'), r.exists('gone.txt'), r.read('renamed.txt')], [false, false, 'kept text\n']);
});
realCase('a tracked path with a space and glob characters applies', {'draft [local].txt': 'base\n', 'draft l.txt': 'other\n'}, r => {
  const patch = r.diffOf(() => r.write('draft [local].txt', 'changed\n'));
  assert.deepEqual(r.apply(patch), ['draft [local].txt']);
  assert.deepEqual([r.read('draft [local].txt'), r.read('draft l.txt')], ['changed\n', 'other\n']);
});
realCase('an untracked path with glob characters is refused though a tracked file matches it as a pattern', {'draft [local].txt': 'base\n', 'draft l.txt': 'other\n'}, r => {
  const patch = r.diffOf(() => r.write('draft [local].txt', 'changed\n'));
  r.git('--literal-pathspecs', 'rm', '-q', '--cached', 'draft [local].txt');
  r.git('commit', '-q', '-m', 'stop tracking the draft');
  assert.throws(() => r.apply(patch), /patch touches untracked path "draft \[local\]\.txt"/);
  assert.equal(r.read('draft [local].txt'), 'base\n');
});
realCase('an intent-to-add file (git add -N) is in the index and applies', {'notes.txt': 'base\n'}, r => {
  // A follow-up change to a file that an earlier, uncommitted result created and marked with add -N.
  const patch = ['diff --git a/planned.txt b/planned.txt', '--- a/planned.txt', '+++ b/planned.txt',
    '@@ -1 +1 @@', '-draft', '+final', ''].join('\n');
  r.write('planned.txt', 'draft\n');
  r.git('add', '-N', 'planned.txt');
  assert.equal(r.git('ls-files', '--cached', '--', 'planned.txt'), 'planned.txt\n');
  assert.deepEqual(r.apply(patch), ['planned.txt']);
  assert.equal(r.read('planned.txt'), 'final\n');
});
