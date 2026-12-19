import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { formatGetSummary, formatGetEndNote } from './get-summary.mjs';
import { applyPatch } from './patch-apply.mjs';
import { workerPushGuidance } from './implementation-patch-guidance.mjs';

const display = { id: 'fixture-job', cli: 'dalan', decideWords: 'accepted' };
const job = artifact => ({ status: 'finished', artifacts: [], report: {
  outcome: 'blocked', summary: 'More evidence is needed.', workspace_evidence: { patch_artifact: artifact },
} });

test('Get surfaces a retained partial artifact without turning a blocked build into acceptance', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dalan-partial-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '--template=');
  await writeFile(join(dir, 'result.txt'), 'before\n');
  git('add', 'result.txt');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture');
  const baseSha = git('rev-parse', 'HEAD');
  const patch = Buffer.from('diff --git a/result.txt b/result.txt\n--- a/result.txt\n+++ b/result.txt\n@@ -1 +1 @@\n-before\n+after\n');
  const sha256 = createHash('sha256').update(patch).digest('hex');
  const artifact = { artifact_id: 'art_fixture', size: patch.length, sha256 };
  const record = job(artifact);
  assert.match(formatGetSummary(record, display), /Partial patch:.*still blocked/);
  assert.match(formatGetEndNote(record, display), /dalan apply fixture-job/);
  assert.deepEqual(applyPatch({ dir, patch, sha256, baseSha }), ['result.txt']);
  assert.equal(await readFile(join(dir,'result.txt'),'utf8'), 'after\n');
  assert.equal(record.report.outcome, 'blocked');
});

test('a zero-byte snapshot is not promoted as a partial patch or an acceptance', () => {
  const record = job({ artifact_id: 'art_empty', size: 0 });
  assert.doesNotMatch(formatGetSummary(record, display), /Partial patch:|decide .* accepted/);
  assert.equal(formatGetEndNote(record, display), null);
});

test('draft guidance requires proof against the named branch and keeps the branch-only fallback', () => {
  const named = workerPushGuidance('worker/fixture/example', 'release/next');
  assert.match(named,/only if the pinned base commit is an ancestor of the current tip of the branch release\/next \(check with git merge-base --is-ancestor\), open a draft pull request against that branch\./);
  assert.match(named,/If that ancestry cannot be confirmed, open no pull request, push the branch alone and say so in the report/);
  assert.doesNotMatch(named,/against the repository's default branch/);
  assert.match(workerPushGuidance('worker/fixture/example'),/only if the pinned base commit is an ancestor of the current tip of the repository's default branch/);
});
