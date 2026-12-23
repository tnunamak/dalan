// The folder question, on a real repository with a local "origin": url.insteadOf stands in for GitHub.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { completeShortCommit, inspectLocalWork, workingTreeDiff } from './local-work.mjs';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
for (const name of ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']) process.env[name] = 'fixture';
for (const name of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) process.env[name] = 'fixture@example.invalid';
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (dir, file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
const commit = (dir, message) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', message); return git(dir, 'rev-parse', 'HEAD'); };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-work-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, 'origin.git'), shop = path.join(root, 'shop');
  git(root, 'init', '-q', '--bare', '-b', 'main', bare);
  git(root, 'init', '-q', '-b', 'main', shop);
  git(shop, 'remote', 'add', 'origin', 'https://github.com/you/shop.git');
  git(shop, 'config', `url.${bare}.insteadOf`, 'https://github.com/you/shop.git');
  write(shop, 'src/login.js', 'export const login = 1;\n');
  write(shop, 'old.js', 'old\n');
  write(shop, '.gitignore', 'secret.local\n');
  const first = commit(shop, 'first');
  git(shop, 'push', '-qu', 'origin', 'main');
  git(shop, 'remote', 'set-head', 'origin', 'main'); // what a clone records
  return { root, bare, shop, first };
}

test('a clean checkout, and one behind origin, hold nothing GitHub lacks', async t => {
  const { shop, first } = fixture(t);
  let work = await inspectLocalWork('You/Shop', { cwd: path.join(shop, 'src') });
  assert.equal(work.inspected, true);
  assert.equal(work.folder, fs.realpathSync(shop));
  assert.deepEqual([work.changed, work.commits, work.branch, work.defaultBranch], [[], 0, 'main', 'main']);
  write(shop, 'src/login.js', 'export const login = 2;\n');
  commit(shop, 'second');
  git(shop, 'push', '-q');
  git(shop, 'reset', '-q', '--hard', first);
  work = await inspectLocalWork('you/shop', { cwd: shop });
  assert.deepEqual([work.changed, work.commits], [[], 0]);
});

test('another folder is not looked at', async t => {
  const { root, shop } = fixture(t);
  for (const [repo, cwd] of [['you/other', shop], ['you/shop', root]]) {
    const work = await inspectLocalWork(repo, { cwd });
    assert.equal(work.inspected, false);
    assert.equal(work.reason, 'other_folder');
    assert.ok(work.folder);
  }
});

test('unpushed commit, edited, staged, deleted and new files: all in the diff but the new and ignored ones', async t => {
  const { shop, first } = fixture(t);
  write(shop, 'src/session.js', 'export const session = 1;\n');
  commit(shop, 'local only');
  write(shop, 'src/login.js', 'export const login = 3;\n');
  write(shop, 'staged.js', 'staged\n');
  git(shop, 'add', 'staged.js');
  fs.rmSync(path.join(shop, 'old.js'));
  write(shop, 'notes.txt', 'not tracked PRIVATE-NOTE\n');
  write(shop, 'secret.local', 'IGNORED-VALUE\n');
  write(shop, 'logo.bin', '\u0000\u0001binary');
  git(shop, 'add', 'logo.bin');
  const work = await inspectLocalWork('you/shop', { cwd: shop });
  assert.equal(work.commits, 1);
  assert.deepEqual(work.changed.sort(), ['logo.bin', 'old.js', 'src/login.js', 'staged.js']);
  assert.deepEqual(work.untracked, ['notes.txt']);
  const diff = await workingTreeDiff('you/shop', { cwd: shop });
  assert.equal(diff.base, first);
  assert.deepEqual(diff.files.sort(), ['old.js', 'src/login.js', 'src/session.js', 'staged.js']);
  assert.deepEqual(diff.binary, ['logo.bin']);
  assert.doesNotMatch(diff.patch, /PRIVATE-NOTE|IGNORED-VALUE|logo\.bin/);
  // The diff applies to the pushed commit and gives the tracked text files as they are here.
  const copy = path.join(shop, '..', 'copy');
  git(shop, 'worktree', 'add', '-q', '--detach', copy, diff.base);
  execFileSync('git', ['apply', '--index', '-'], { cwd: copy, input: diff.patch });
  assert.equal(fs.readFileSync(path.join(copy, 'src/login.js'), 'utf8'), 'export const login = 3;\n');
  assert.equal(fs.existsSync(path.join(copy, 'old.js')), false);
});

test('user diff settings do not change the form of the diff', async t => {
  const { shop } = fixture(t);
  git(shop, 'config', 'diff.noprefix', 'true');
  git(shop, 'config', 'diff.mnemonicprefix', 'true');
  write(shop, 'src/login.js', 'export const login = 4;\n');
  const diff = await workingTreeDiff('you/shop', { cwd: path.join(shop, 'src') });
  assert.match(diff.patch, /^diff --git a\/src\/login\.js b\/src\/login\.js\n/);
});

test('a pushed branch, and a branch that left main long ago', async t => {
  const { shop, first } = fixture(t);
  git(shop, 'switch', '-qc', 'feature');
  write(shop, 'feature.js', 'one\n');
  const pushed = commit(shop, 'feature');
  git(shop, 'push', '-qu', 'origin', 'feature');
  git(shop, 'switch', '-q', 'main');
  for (let i = 0; i < 3; i++) { write(shop, 'src/login.js', `${i}\n`); commit(shop, `main ${i}`); }
  git(shop, 'push', '-q');
  git(shop, 'switch', '-q', 'feature');
  let work = await inspectLocalWork('you/shop', { cwd: shop });
  assert.deepEqual([work.commits, work.changed, work.branch, work.pushedBranch], [0, [], 'feature', true]);
  write(shop, 'feature.js', 'two\n');
  commit(shop, 'not pushed');
  const diff = await workingTreeDiff('you/shop', { cwd: shop });
  assert.equal(diff.base, pushed);
  assert.notEqual(diff.base, first);
  assert.deepEqual(diff.files, ['feature.js']);
});

test('a diff over the job limit is not read into a job', async t => {
  const { shop } = fixture(t);
  write(shop, 'src/login.js', 'x'.repeat(300000) + '\n');
  const diff = await workingTreeDiff('you/shop', { cwd: shop });
  assert.equal(diff.tooLarge, true);
  assert.equal(diff.patch, undefined);
});

test('a short commit name is completed only when it names one commit on a branch of the repository', async t => {
  const { root, shop, first } = fixture(t);
  assert.equal((await completeShortCommit('you/shop', first.slice(0, 7), { cwd: shop })).sha, first);
  write(shop, 'src/login.js', 'local\n');
  const local = commit(shop, 'local');
  assert.match((await completeShortCommit('you/shop', local.slice(0, 8), { cwd: shop })).problem, /on no branch of you\/shop there/);
  assert.match((await completeShortCommit('you/shop', 'ffffffffff', { cwd: shop })).problem, /names no commit/);
  assert.equal(await completeShortCommit('you/shop', first.slice(0, 7), { cwd: root }), null);
  // Two commits with the same first four characters: made by varying the message until one turns up.
  const tree = git(shop, 'rev-parse', 'HEAD^{tree}'), seen = new Map();
  const input = Array.from({ length: 1200 }, (_, i) => `tree ${tree}\nauthor a <a@example.invalid> 1 +0000\ncommitter a <a@example.invalid> 1 +0000\n\n${i}\n`);
  const files = input.map((text, i) => { const file = path.join(root, `c${i}`); fs.writeFileSync(file, text); return file; });
  const shas = git(shop, 'hash-object', '-t', 'commit', '-w', ...files).split('\n');
  let prefix = null;
  for (const sha of shas) { const short = sha.slice(0, 4); if (seen.has(short)) { prefix = short; break; } seen.set(short, sha); }
  assert.ok(prefix, 'among 1200 commits two share four characters');
  assert.match((await completeShortCommit('you/shop', prefix, { cwd: shop })).problem, /names \d+ commits/);
});

test('programs named by the repository\'s own config do not run', async t => {
  const { root, shop } = fixture(t);
  const ran = path.join(root, 'ran'), program = path.join(root, 'program.sh');
  fs.writeFileSync(program, `#!/bin/sh\necho "$0 $*" >> ${ran}\ncat\n`, { mode: 0o755 });
  write(shop, '.gitattributes', '*.js diff=own\n');
  commit(shop, 'attributes');
  git(shop, 'push', '-q');
  for (const [key, value] of [['diff.own.textconv', program], ['diff.own.command', program], ['diff.external', program], ['core.fsmonitor', program],
    ['core.pager', program], ['core.hooksPath', path.join(shop, 'hooks')]]) git(shop, 'config', key, value);
  write(shop, 'hooks/post-index-change', `#!/bin/sh\necho hook >> ${ran}\n`);
  fs.chmodSync(path.join(shop, 'hooks/post-index-change'), 0o755);
  // Same length, so that git has to look into the file to know that it changed.
  write(shop, 'src/login.js', 'export const login = 7;\n');
  const outside = { GIT_DIR: path.join(root, 'nowhere'), GIT_INDEX_FILE: path.join(root, 'index'), GIT_EXTERNAL_DIFF: program };
  Object.assign(process.env, outside);
  t.after(() => { for (const name of Object.keys(outside)) delete process.env[name]; });
  const work = await inspectLocalWork('you/shop', { cwd: shop });
  assert.equal(work.inspected, true);
  assert.deepEqual(work.changed, ['src/login.js']);
  await work.committed();
  const diff = await workingTreeDiff('you/shop', { cwd: shop });
  assert.match(diff.patch, /\+export const login = 7;/);
  assert.equal(fs.existsSync(ran), false, fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '');
});

test('the repository may be any remote; a commit that only a fork has is not on it', async t => {
  const { root, shop } = fixture(t);
  const fork = path.join(root, 'fork.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', fork);
  git(shop, 'remote', 'rename', 'origin', 'upstream');
  git(shop, 'remote', 'add', 'origin', 'https://github.com/me/shop.git');
  git(shop, 'config', `url.${fork}.insteadOf`, 'https://github.com/me/shop.git');
  git(shop, 'switch', '-qc', 'feature');
  write(shop, 'feature.js', 'one\n');
  commit(shop, 'on the fork only');
  git(shop, 'push', '-qu', 'origin', 'feature');
  const upstream = await inspectLocalWork('you/shop', { cwd: shop });
  assert.deepEqual([upstream.inspected, upstream.commits, upstream.pushedBranch], [true, 1, false]);
  assert.deepEqual(await upstream.committed(), ['feature.js']);
  const mine = await inspectLocalWork('me/shop', { cwd: shop });
  assert.deepEqual([mine.commits, mine.pushedBranch], [0, true]);
});

test('same files or not: the commit of the job is compared with the folder', async t => {
  const { shop, first } = fixture(t);
  const work = await inspectLocalWork('you/shop', { cwd: shop });
  assert.equal(await work.sameTree(first), true);
  assert.equal(await work.sameTree('a'.repeat(40)), false, 'a commit that is not here');
});

test('a folder that cannot be looked at in time, or not at all, says so and is never called clean', async t => {
  const { root, shop } = fixture(t);
  const slow = await inspectLocalWork('you/shop', { cwd: shop, budgetMs: 1 });
  assert.deepEqual([slow.inspected, ['too_slow', 'unreadable'].includes(slow.reason)], [false, true]);
  write(shop, 'src/login.js', 'changed\n');
  const diff = await workingTreeDiff('you/shop', { cwd: shop, budgetMs: 1 });
  assert.equal(diff.inspected, false);
  assert.equal(diff.tooLarge, undefined, 'too slow is not too large');
  const pathBefore = process.env.PATH;
  process.env.PATH = root;
  try { assert.equal((await inspectLocalWork('you/shop', { cwd: shop })).reason, 'unreadable', 'no git'); }
  finally { process.env.PATH = pathBefore; }
});

// A stand-in for git-crypt: the repository's own filter stores the file encrypted and writes it back readable.
function encrypted(t) {
  const f = fixture(t), tool = path.join(f.root, 'enc.sh'), back = path.join(f.root, 'dec.sh');
  fs.writeFileSync(tool, '#!/bin/sh\nprintf "\\0ENC\\0"; base64\n', { mode: 0o755 });
  fs.writeFileSync(back, '#!/bin/sh\ntail -c +6 | base64 -d\n', { mode: 0o755 });
  git(f.shop, 'config', 'filter.crypt.clean', tool);
  git(f.shop, 'config', 'filter.crypt.smudge', back);
  write(f.shop, '.gitattributes', 'secrets/** filter=crypt\n');
  write(f.shop, 'secrets/prod.yaml', 'password: fixture-old\n');
  commit(f.shop, 'encrypted secrets');
  git(f.shop, 'push', '-q');
  return f;
}

// The repository's own filter, with a note of every run.
function watched(f) {
  const ran = path.join(f.root, 'ran'), program = path.join(f.root, 'clean.sh');
  fs.writeFileSync(program, `#!/bin/sh\necho run >> ${ran}\ncat\n`, { mode: 0o755 });
  return { ran: () => fs.existsSync(ran), program };
}
const later = file => { const soon = new Date(Date.now() + 5000); fs.utimesSync(file, soon, soon); };

test('a folder whose repository has a filter of its own is not looked into: staged names and commits only', async t => {
  const { shop } = encrypted(t);
  write(shop, 'src/session.js', 'export const session = 1;\n');
  commit(shop, 'local only');
  write(shop, 'secrets/new.yaml', 'key: FIXTURE-PLAINTEXT\n');
  git(shop, 'add', 'secrets/new.yaml');
  write(shop, 'src/login.js', 'export const login = 9;\n');
  const work = await inspectLocalWork('you/shop', { cwd: shop });
  assert.deepEqual([work.inspected, work.unread, work.changed, work.commits], [true, 'own_filter', ['secrets/new.yaml'], 1]);
  const diff = await workingTreeDiff('you/shop', { cwd: shop });
  assert.deepEqual([diff.inspected, diff.reason, diff.patch], [false, 'own_filter', undefined]);
});

test('no filter of the repository runs: any name, from an included file, and on a git that reads no settings from the environment', async t => {
  for (const [name, define] of [['own', (shop, program) => git(shop, 'config', 'filter.own.clean', program)],
    ['a=b', (shop, program) => git(shop, 'config', 'filter.a=b.clean', program)],
    ['inc', (shop, program) => { write(shop, '.git/extra.inc', `[filter "inc"]\n\tprocess = ${program}\n`); git(shop, 'config', 'include.path', 'extra.inc'); }]]) {
    const f = fixture(t), filter = watched(f);
    write(f.shop, '.git/info/attributes', `src/** filter=${name}\n`);
    define(f.shop, filter.program);
    later(path.join(f.shop, 'src/login.js'));
    await withGit(t, 'unset GIT_CONFIG_COUNT', async () => {
      assert.equal((await inspectLocalWork('you/shop', { cwd: f.shop })).unread, 'own_filter', name);
      await workingTreeDiff('you/shop', { cwd: f.shop });
    });
    assert.equal(filter.ran(), false, `the filter "${name}" ran`);
  }
});

test('a filter of the user alone leaves the folder as it was, and settings that cannot be read count as a filter', async t => {
  const f = fixture(t), filter = watched(f), config = path.join(f.root, 'user.gitconfig');
  fs.writeFileSync(config, `[filter "mine"]\n\tclean = ${filter.program}\n`);
  write(f.shop, 'src/login.js', 'export const login = 9;\n');
  process.env.GIT_CONFIG_GLOBAL = config;
  t.after(() => { process.env.GIT_CONFIG_GLOBAL = '/dev/null'; });
  const work = await inspectLocalWork('you/shop', { cwd: f.shop });
  assert.deepEqual([work.unread, work.changed], [null, ['src/login.js']]);
  // An older git, which has no --show-scope, looks into the folder all the same.
  await withGit(t, 'case " $* " in *" --show-scope "*) exit 129;; esac', async () => {
    assert.deepEqual([(await inspectLocalWork('you/shop', { cwd: f.shop })).unread, (await workingTreeDiff('you/shop', { cwd: f.shop })).files], [null, ['src/login.js']]);
  });
  await withGit(t, 'case " $* " in *" --get-regexp "*) exit 128;; esac', async () => {
    const blind = await inspectLocalWork('you/shop', { cwd: f.shop }), diff = await workingTreeDiff('you/shop', { cwd: f.shop });
    assert.deepEqual([blind.unread, blind.changed, diff.reason], ['settings_unread', [], 'settings_unread']);
  });
});

test('a filter in the settings of one worktree counts where git reads them', async t => {
  const f = fixture(t), filter = watched(f);
  git(f.shop, 'config', 'extensions.worktreeConfig', 'true');
  git(f.shop, 'config', '--worktree', 'filter.wt.clean', filter.program);
  write(f.shop, '.git/info/attributes', 'src/** filter=wt\n');
  later(path.join(f.shop, 'src/login.js'));
  assert.equal((await inspectLocalWork('you/shop', { cwd: f.shop })).unread, 'own_filter');
  assert.equal(filter.ran(), false);
});

test('the diff is built on a git that does not know --no-relative, from a folder inside the checkout, with diff.relative set', async t => {
  const { shop } = fixture(t);
  git(shop, 'config', 'diff.relative', 'true');
  write(shop, 'src/login.js', 'export const login = 9;\n');
  write(shop, 'top.txt', 'one\n');
  git(shop, 'add', 'top.txt');
  await withGit(t, 'case " $* " in *" --no-relative "*) exit 129;; esac', async () => {
    const diff = await workingTreeDiff('you/shop', { cwd: path.join(shop, 'src') });
    assert.deepEqual([diff.inspected, diff.files], [true, ['src/login.js', 'top.txt']]);
    assert.match(diff.patch, /^diff --git a\/src\/login\.js b\/src\/login\.js$/m);
    assert.match(diff.patch, /^diff --git a\/top\.txt b\/top\.txt$/m);
  });
});

test('a setting in an included file cannot turn off the worktree settings, and a Git LFS extension counts as a filter', async t => {
  const f = fixture(t), filter = watched(f);
  git(f.shop, 'config', 'extensions.worktreeConfig', 'true');
  git(f.shop, 'config', '--worktree', 'filter.wt.clean', filter.program);
  write(f.shop, '.git/off.inc', '[extensions]\n\tworktreeConfig = false\n');
  git(f.shop, 'config', 'include.path', 'off.inc');
  write(f.shop, '.git/info/attributes', 'src/** filter=wt\n');
  later(path.join(f.shop, 'src/login.js'));
  assert.equal((await inspectLocalWork('you/shop', { cwd: f.shop })).unread, 'own_filter');
  assert.equal(filter.ran(), false);
  const lfs = fixture(t);
  git(lfs.shop, 'config', 'lfs.extension.own.clean', 'own-program %f');
  assert.equal((await inspectLocalWork('you/shop', { cwd: lfs.shop })).unread, 'own_filter');
});

test('a remote that has no address is skipped', async t => {
  const f = fixture(t), config = path.join(f.root, 'user.gitconfig');
  fs.writeFileSync(config, '[remote "upstream"]\n\tprune = true\n');
  process.env.GIT_CONFIG_GLOBAL = config;
  t.after(() => { process.env.GIT_CONFIG_GLOBAL = '/dev/null'; });
  const work = await inspectLocalWork('you/shop', { cwd: f.shop });
  assert.deepEqual([work.inspected, work.remotes], [true, ['origin']]);
});

// git with one line of shell before it.
async function withGit(t, first, work) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'other-git-')), real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\n${first}\nexec ${real} "$@"\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${before}`;
  try { return await work(); } finally { process.env.PATH = before; }
}

test('a question that fails is "unknown", never "none": remotes and branches', async t => {
  const { shop } = fixture(t);
  write(shop, 'src/login.js', 'export const login = 9;\n');
  for (const question of ['remote.origin.url', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']) {
    await withGit(t, `case " $* " in *" ${question} "*) exit 128;; esac`, async () => {
      for (const look of [inspectLocalWork, workingTreeDiff]) {
        const work = await look('you/shop', { cwd: shop });
        assert.deepEqual([work.inspected, work.reason, work.patch], [false, 'unreadable', undefined], question);
      }
    });
  }
});

test('a default branch that no remote names is not guessed', async t => {
  const { shop } = fixture(t);
  git(shop, 'remote', 'set-head', 'origin', '--delete');
  assert.equal((await inspectLocalWork('you/shop', { cwd: shop })).defaultBranch, null);
});
