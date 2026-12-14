// Put a worker's sealed patch on top of an existing pull request branch. The push is a compare-and-set: it succeeds only while
// the branch still points at the commit the patch was made against. A branch that moved is reported as stale and is never
// pushed over. The commit is built in a private index, so the clone's own files and index are not touched.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitEnv } from './git-env.mjs';
import { ghEnv } from './gh-env.mjs';
import { githubPushRepo, listPatchFiles, publicationBudget, scanPublicationText, verifyPreparedBlobs, verifyPreparedEntries } from './patch-apply.mjs';

const sha40 = /^[a-f0-9]{40}$/;
const branchName = /^dalan\/[-\w]{8,128}$/;
const identityKeys = new Set(['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE']);

function run(clone, args, { input, env, label, timeout = 60000, encoding = 'utf8' }) {
  const result = spawnSync(process.env.DALAN_GIT || 'git', ['-C', clone, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    { input, env, encoding, maxBuffer: 64 * 1024 * 1024, timeout, killSignal: 'SIGKILL' });
  result.label = label;
  return result;
}
function must(clone, args, options) {
  const result = run(clone, args, options);
  if (result.error || result.status !== 0) throw new Error(`steward: ${options.label} failed${result.status == null ? '' : ` (exit ${result.status})`}${result.stderr ? `: ${String(result.stderr).trim().split('\n').pop().slice(0, 200)}` : ''}`);
  return typeof result.stdout === 'string' ? result.stdout.trim() : result.stdout;
}

// The one remote of the clone whose push URL is this GitHub repository, as materialize requires.
export function remoteForRepo(clone, repo) {
  const env = gitEnv();
  must(clone, ['rev-parse', '--show-toplevel'], { env, label: 'verify the clone' });
  const names = must(clone, ['remote'], { env, label: 'list remotes' }).split(/\r?\n/).filter(Boolean);
  const matching = names.filter(name => {
    const urls = must(clone, ['remote', 'get-url', '--push', '--all', '--', name], { env, label: 'read push URL' }).split(/\r?\n/);
    return urls.length === 1 && githubPushRepo(urls[0]) === repo.toLowerCase();
  });
  if (matching.length !== 1) throw new Error(`steward: ${clone} needs exactly one remote whose push URL is github.com/${repo}`);
  return matching[0];
}

// The author and committer the owner's own git would use; the date is fixed so a repeat builds the identical commit.
function commitIdentity(clone, commitDate) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') || identityKeys.has(key)));
  const env = { ...gitEnv(), GIT_TERMINAL_PROMPT: '0' };
  for (const role of ['AUTHOR', 'COMMITTER']) {
    const text = must(clone, ['var', `GIT_${role}_IDENT`], { env: { ...base, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' }, label: 'read the local commit identity' });
    const parts = /^([^<>\u0000-\u001f\u007f]{1,250}) <([^<>\u0000-\u001f\u007f]{1,250})> (\d{1,16}) ([+-]\d{4})$/u.exec(text);
    if (!parts) throw new Error('steward: the clone needs a git user.name and user.email to commit with');
    env[`GIT_${role}_NAME`] = parts[1];
    env[`GIT_${role}_EMAIL`] = parts[2];
    env[`GIT_${role}_DATE`] = commitDate ?? `${parts[3]} ${parts[4]}`;
  }
  return env;
}

function remoteTip(clone, remote, ref, env) {
  const out = must(clone, ['ls-remote', '--heads', remote, ref], { env, label: 'read the remote branch' });
  if (!out) return null;
  const cols = out.split(/\s+/);
  if (cols.length !== 2 || !sha40.test(cols[0]) || cols[1] !== ref) throw new Error('steward: the remote answered with an unexpected branch');
  return cols[0];
}

// Returns {sha, pushed:true}, {sha, already:true} when the branch already holds this exact commit, or {stale:true}.
// beforePush(sha) runs once the commit exists and before the push, so the caller can record the SHA it is about to publish.
// A fix applies to the branch head (expectedSha) and has it as its one parent. A merge applies to another commit (`treeBase`,
// the tip of the base branch) and is committed with `parents` (the branch head, then that tip), so git sees the base's history
// as merged. In both cases the push is leased on expectedSha, the head the caller saw.
export function applySealedPatchToBranch({ clone, remote, branch, expectedSha, patchBytes, message, treeBase = expectedSha, parents = [expectedSha], commitDate = null, beforePush = () => {}, timeoutMs = 120000 }) {
  if (typeof clone !== 'string' || !path.isAbsolute(clone)) throw new Error('steward: a fix needs an absolute clone path');
  if (!branchName.test(branch) || !sha40.test(expectedSha)) throw new Error('steward: a fix needs a dalan branch and the exact commit it was made against');
  if (!sha40.test(treeBase) || !Array.isArray(parents) || !parents.length || parents.length > 2 || !parents.every(parent => sha40.test(parent)) || !parents.includes(expectedSha)) {
    throw new Error('steward: a merge needs the commit it applies to and up to two parent commits, one of them the branch head');
  }
  const body = Buffer.isBuffer(patchBytes) ? patchBytes : Buffer.from(patchBytes);
  const ref = `refs/heads/${branch}`;
  const budget = publicationBudget(timeoutMs);
  const localEnv = gitEnv(); delete localEnv.GIT_ASKPASS; localEnv.GIT_NO_REPLACE_OBJECTS = '1';
  const netEnv = { ...ghEnv(), GIT_TERMINAL_PROMPT: '0' };
  must(clone, ['rev-parse', '--show-toplevel'], { env: localEnv, label: 'verify the clone' });
  const has = sha => run(clone, ['cat-file', '-e', `${sha}^{commit}`], { env: localEnv, label: 'look for the commit' }).status === 0;
  for (const sha of new Set([expectedSha, treeBase, ...parents])) {
    if (has(sha)) continue;
    if (sha === expectedSha) run(clone, ['fetch', '--no-tags', '--no-write-fetch-head', remote, ref], { env: netEnv, label: 'fetch the branch' });
    if (!has(sha)) run(clone, ['fetch', '--no-tags', '--no-write-fetch-head', remote, sha], { env: netEnv, label: 'fetch a commit' });
    if (!has(sha)) throw new Error(`steward: commit ${sha.slice(0, 12)} is not in the clone or on the remote`);
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-steward-'));
  try {
    const files = listPatchFiles(temp, body, undefined, budget.git);
    const indexEnv = { ...localEnv, GIT_INDEX_FILE: path.join(temp, 'index') };
    must(clone, ['read-tree', treeBase], { env: indexEnv, label: 'read the base tree' });
    for (const phase of [['--check'], []]) {
      const applied = run(clone, ['-c', 'apply.ignoreWhitespace=no', 'apply', '--cached', '--whitespace=nowarn', ...phase, '-'], { input: body, env: indexEnv, label: 'apply the sealed patch' });
      if (applied.status !== 0) throw Object.assign(new Error('steward: the sealed patch does not apply to the commit it was made against'), { local_code: 'patch_does_not_apply' });
    }
    const baseTree = must(clone, ['rev-parse', `${treeBase}^{tree}`], { env: localEnv, label: 'read the base tree' });
    const tree = must(clone, ['write-tree'], { env: indexEnv, label: 'write the patched tree' });
    if (tree === baseTree) throw Object.assign(new Error('steward: the sealed patch changes nothing'), { local_code: 'patch_empty' });
    // A merge must carry the pull request's changes. A path the branch changed that the new tree holds as the base tip has it, though
    // the branch's version differed, was dropped; only a path the two sides conflict on may legitimately end up that way.
    if (parents.length === 2) {
      const dropped = pathsDropped({ clone, env: localEnv, head: expectedSha, baseTip: treeBase, tree });
      if (dropped.length) throw Object.assign(new Error(`the merge patch drops changes to ${dropped[0]}${dropped.length > 1 ? ` and ${dropped.length - 1} more` : ''}`), { local_code: 'merge_drops_changes', paths: dropped.slice(0, 20) });
    }
    const changed = run(clone, ['diff-tree', '-r', '--raw', '--no-abbrev', '-z', '--no-renames', '--ignore-submodules=none', '--no-ext-diff', '--no-textconv', '--no-relative', baseTree, tree],
      { env: localEnv, label: 'list the changed files', encoding: 'buffer' });
    const prepared = verifyPreparedEntries(changed, files);
    for (const name of prepared.paths) scanPublicationText(Buffer.from(name), budget);
    scanPublicationText(Buffer.from(message), budget);
    verifyPreparedBlobs(clone, prepared.objects, budget, localEnv);
    const commitEnv = commitIdentity(clone, commitDate);
    const sha = must(clone, ['commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', message], { env: commitEnv, label: 'commit the patched tree' });
    if (!sha40.test(sha)) throw new Error('steward: git did not return a commit');
    const tip = remoteTip(clone, remote, ref, netEnv);
    if (tip === sha) return { sha, already: true };
    if (tip !== expectedSha) return { stale: true };
    beforePush(sha);
    const push = run(clone, ['push', '--no-follow-tags', `--force-with-lease=${ref}:${expectedSha}`, remote, `${sha}:${ref}`], { env: netEnv, label: 'push the branch' });
    if (push.status === 0) return { sha, pushed: true };
    // Either the lease held the push back (the branch moved), the reply was lost after the push worked, or the push failed.
    const after = remoteTip(clone, remote, ref, netEnv);
    if (after === sha) return { sha, already: true };
    if (after !== expectedSha) return { stale: true };
    throw new Error(`steward: the push failed: ${String(push.stderr ?? '').trim().split('\n').pop().slice(0, 200)}`);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

// Names that differ between two trees or commits.
function changedNames(clone, env, a, b) {
  const result = run(clone, ['diff-tree', '-r', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', '--no-ext-diff', '--no-textconv', a, b], { env, label: 'list the changed files' });
  if (result.error || result.status !== 0) throw new Error('steward: git could not list the changed files');
  return new Set(String(result.stdout).split('\0').filter(Boolean));
}

// Paths the pull request changed (since it left the base branch) that `tree` holds exactly as the base tip does, though the branch
// holds something else, and that are not in the conflict list.
function pathsDropped({ clone, env, head, baseTip, tree }) {
  // Without a merge base nothing can be said about what the branch changed, so the merge is refused rather than let through.
  const fork = run(clone, ['merge-base', head, baseTip], { env, label: 'find the merge base' });
  if (fork.status !== 0 || !sha40.test(String(fork.stdout).trim())) throw Object.assign(new Error('the merge base could not be found'), { local_code: 'merge_drops_changes', paths: [] });
  const mergeBase = String(fork.stdout).trim();
  const changedByBranch = changedNames(clone, env, mergeBase, head), branchVsBase = changedNames(clone, env, baseTip, head), treeVsBase = changedNames(clone, env, baseTip, tree);
  const conflicts = new Set(conflictPathsBetween(clone, baseTip, head, Infinity));
  return [...changedByBranch].filter(name => branchVsBase.has(name) && !treeVsBase.has(name) && !conflicts.has(name));
}

// The commit a branch of the remote points at now, fetched into the clone. The clone's FETCH_HEAD is the owner's, so it is left alone.
export function fetchBranchTip({ clone, remote, branch }) {
  const env = { ...ghEnv(), GIT_TERMINAL_PROMPT: '0' };
  const tip = remoteTip(clone, remote, `refs/heads/${branch}`, env);
  if (!tip) throw new Error(`steward: the branch ${branch} is not on the remote`);
  const has = run(clone, ['cat-file', '-e', `${tip}^{commit}`], { env: gitEnv(), label: 'look for the commit' }).status === 0;
  if (!has) must(clone, ['fetch', '--no-tags', '--no-write-fetch-head', remote, tip], { env, label: 'fetch a branch' });
  return tip;
}

// What a merge job needs: the tip of the base branch it is pinned to, and the files a merge of the pull request branch into that
// tip would conflict on ([] when git cannot tell, for example an older git).
export function mergeInputs({ clone, remote, base, branch }) {
  const baseTip = fetchBranchTip({ clone, remote, branch: base });
  const headTip = fetchBranchTip({ clone, remote, branch });
  return { baseTip, paths: conflictPathsBetween(clone, baseTip, headTip) };
}

// The tip of a base branch, fetched into the clone, or null when it cannot be read (for example the branch was deleted).
export function baseTipOrNull({ clone, remote, base }) {
  try { return fetchBranchTip({ clone, remote, branch: base }); } catch { return null; }
}

// Whether the base tip already holds everything a closed pull request changed: merging its head into the base tip would leave the
// base tree as it is. That is true however the changes arrived (a squash, or folded into another pull request). null when git
// cannot tell, for example when the head commit can no longer be fetched.
export function changesOnBase({ clone, remote, baseTip, number, headSha }) {
  if (!sha40.test(String(headSha)) || !sha40.test(String(baseTip)) || !Number.isInteger(number) || number < 1) return null;
  try {
    const has = () => run(clone, ['cat-file', '-e', `${headSha}^{commit}`], { env: gitEnv(), label: 'look for the commit' }).status === 0;
    if (!has()) {
      run(clone, ['fetch', '--no-tags', '--no-write-fetch-head', remote, `refs/pull/${number}/head`], { env: { ...ghEnv(), GIT_TERMINAL_PROMPT: '0' }, label: 'fetch a closed pull request' });
      if (!has()) return null;
    }
    const merged = run(clone, ['merge-tree', '--write-tree', '--no-messages', baseTip, headSha], { env: gitEnv(), label: 'try the merge' });
    if (merged.status === 1) return false;
    if (merged.error || merged.status !== 0) return null;
    return String(merged.stdout).split('\n')[0].trim() === must(clone, ['rev-parse', `${baseTip}^{tree}`], { env: gitEnv(), label: 'read the base tree' });
  } catch { return null; }
}

export function conflictPathsBetween(clone, baseTip, headTip, limit = 50) {
  try {
    const merged = run(clone, ['merge-tree', '--write-tree', '--name-only', '--no-messages', baseTip, headTip], { env: gitEnv(), label: 'try the merge' });
    if (merged.status !== 1) return [];
    const [, ...rest] = String(merged.stdout).split('\n');
    return [...new Set(rest.slice(0, rest.indexOf('') < 0 ? rest.length : rest.indexOf('')))].filter(Boolean).slice(0, limit);
  } catch { return []; }
}
