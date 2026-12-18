import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createLentSource, createMirrorProvider, validSha } from './lent-source.mjs';
import { gitEnv } from './git-env.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' }).trim();
const commit = (dir, message) => { git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-am', message); return git(dir, 'rev-parse', 'HEAD'); };
function fixture() {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'lent-source-'));
  const work = path.join(root, 'work'), mirror = path.join(root, 'mirror.git');
  fs.mkdirSync(work); git(work, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\n'); fs.writeFileSync(path.join(work, 'b.txt'), 'bee\n'); git(work, 'add', '.');
  const base = commit(work, 'base');
  fs.writeFileSync(path.join(work, 'a.txt'), 'two\n'); const second = commit(work, 'second');
  git(root, 'clone', '-q', '--bare', work, mirror);
  const source = createLentSource({ mirrorFor: async () => mirror, cloneUrl: repo => `https://example.com/${repo}.git` });
  return { root, base, second, mirror, source, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('a {repo, sha} checkout is that exact commit, detached, with origin pointing at the real remote', async () => {
  const f = fixture();
  try {
    const frozen = f.source.freezeRepo({ repo: 'o/kit', sha: f.base });
    const dest = path.join(f.root, 'run', 'src', 'kit');
    const measured = await f.source.materialize(frozen, dest);
    assert.equal(measured.head_sha, f.base);
    assert.equal(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8'), 'one\n');
    assert.equal(git(dest, 'rev-parse', 'HEAD'), f.base);
    assert.equal(git(dest, 'remote', 'get-url', 'origin'), 'https://example.com/o/kit.git');
    assert.equal(git(dest, 'rev-parse', 'HEAD^{tree}'), measured.tree_sha);
    assert.equal(f.source.digestOf(frozen), `repo:o/kit@${f.base}`);
  } finally { f.cleanup(); }
});

test('a {claim} checkout is the pinned base plus the frozen patch, committed so HEAD measures it', async () => {
  const f = fixture();
  try {
    const patch = `diff --git a/b.txt b/b.txt\n--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-bee\n+patched\n`;
    const frozen = f.source.freezeClaim({ repo: 'o/suite', request_id: 'req_1', claim_id: 'claim_abc', epoch: 3, base_sha: f.base, patch, mirror: f.mirror });
    const dest = path.join(f.root, 'run', 'src', 'suite');
    const measured = await f.source.materialize(frozen, dest);
    assert.equal(fs.readFileSync(path.join(dest, 'b.txt'), 'utf8'), 'patched\n', 'the worker\'s patched file, not the base');
    assert.notEqual(measured.head_sha, f.base);
    assert.equal(git(dest, 'rev-parse', 'HEAD'), measured.head_sha);
    assert.equal(git(dest, 'status', '--porcelain'), '', 'the patch is committed, not left in the working tree');
    assert.equal(measured.patch_sha256, frozen.patch_sha256);
    assert.equal(f.source.record(frozen).patch, undefined, 'the database keeps digests, not the patch text');
  } finally { f.cleanup(); }
});

test('a claim whose epoch moved before launch refuses to start with source_changed, and leaves no checkout', async () => {
  const f = fixture();
  try {
    const frozen = f.source.freezeClaim({ repo: 'o/suite', request_id: 'req_1', claim_id: 'claim_abc', epoch: 3, base_sha: f.base, patch: '', mirror: f.mirror });
    const dest = path.join(f.root, 'run', 'src', 'suite');
    await assert.rejects(f.source.materialize(frozen, dest, { stillCurrent: () => false }), error => error.code === 'source_changed');
    assert.ok(!fs.existsSync(dest));
  } finally { f.cleanup(); }
});

test('a patch that changes after freezing is not the frozen patch: the digest differs and the frozen bytes win', async () => {
  const f = fixture();
  try {
    const one = f.source.freezeClaim({ repo: 'o/suite', request_id: 'r', claim_id: 'c', epoch: 1, base_sha: f.base, patch: 'x', mirror: f.mirror });
    const two = f.source.freezeClaim({ repo: 'o/suite', request_id: 'r', claim_id: 'c', epoch: 1, base_sha: f.base, patch: 'y', mirror: f.mirror });
    assert.notEqual(f.source.digestOf(one), f.source.digestOf(two));
    one.patch = 'tampered';
    await assert.rejects(f.source.materialize(one, path.join(f.root, 'd')), error => error.code === 'source_changed');
  } finally { f.cleanup(); }
});

test('bad repositories and commits are refused; an unavailable commit is source_unreachable', async () => {
  const f = fixture();
  try {
    for (const bad of [{ repo: '../x', sha: f.base }, { repo: 'o/kit', sha: 'main' }, { repo: 'o/kit', sha: 'A'.repeat(40) }]) assert.throws(() => f.source.freezeRepo(bad), error => error.code === 'invalid_source');
    assert.equal(validSha(f.base), true);
    const missing = f.source.freezeRepo({ repo: 'o/kit', sha: 'f'.repeat(40) });
    await assert.rejects(f.source.materialize(missing, path.join(f.root, 'd2')), error => error.code === 'source_unreachable');
  } finally { f.cleanup(); }
});

test('the mirror provider uses a mirror that already holds the commit and does not fetch', async () => {
  const f = fixture();
  try {
    const provider = createMirrorProvider({ root: path.join(f.root, 'lent-mirrors'), candidates: () => [f.mirror] });
    assert.equal(await provider('o/kit', f.second), f.mirror);
    assert.ok(!fs.existsSync(path.join(f.root, 'lent-mirrors')));
  } finally { f.cleanup(); }
});

test('the mirror provider initializes a new repo once for concurrent shas and repairs a mirror with no origin', async () => {
  const f = fixture();
  try {
    const root = path.join(f.root, 'lent-mirrors');
    const provider = createMirrorProvider({ root, cloneUrl: () => f.mirror });
    const [a, b] = await Promise.all([provider('o/kit', f.base), provider('o/kit', f.second)]);
    assert.equal(a, b);
    assert.equal(git(a, 'cat-file', '-t', f.base), 'commit');
    assert.equal(git(a, 'cat-file', '-t', f.second), 'commit');
    // A mirror left by a failed init (bare, no origin) is repaired, not trusted forever.
    const brokenRoot = path.join(f.root, 'broken-mirrors');
    const broken = path.join(brokenRoot, 'o', 'kit.git');
    fs.mkdirSync(path.dirname(broken), { recursive: true });
    git(brokenRoot, 'init', '-q', '--bare', broken);
    const repairing = createMirrorProvider({ root: brokenRoot, cloneUrl: () => f.mirror });
    assert.equal(await repairing('o/kit', f.base), broken);
    assert.equal(git(broken, 'remote', 'get-url', 'origin'), f.mirror);
    assert.equal(git(broken, 'cat-file', '-t', f.base), 'commit');
  } finally { f.cleanup(); }
});
