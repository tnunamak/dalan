// What the folder a send comes from holds that GitHub does not: the questions asked of the requester's own checkout.
// Everything here is read-only git. File contents are read only for `workingTreeDiff`, which the sender asks for by name
// (base "working-tree"). Files git does not track or ignores are never read; only the names of new files are shown.
// The folder is the one this process runs in. It may not be the checkout the agent works in, so every answer names it.
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

export const INPUT_PATCH_MAX_BYTES = 262144;
const COMMIT = /^[a-f0-9]{40}$/;

function git(cwd, args, { buffer = false } = {}) {
  return new Promise(resolve => {
    execFile('git', ['--no-optional-locks', '-c', 'core.quotePath=false', ...args], { cwd, timeout: 15000, maxBuffer: 8 * 1024 * 1024,
      encoding: buffer ? 'buffer' : 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    (error, stdout) => resolve(error ? null : stdout));
  });
}
const line = async (cwd, args) => (await git(cwd, args))?.trim() || null;
const list = out => (out ?? '').split('\0').filter(Boolean);

export function shownFolder(folder, home = os.homedir()) {
  return folder === home ? '~' : folder.startsWith(home + path.sep) ? `~${folder.slice(home.length)}` : folder;
}

const GITHUB_REMOTE = /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?(?:www\.)?github\.com(?::\d+)?\/|(?:[^@/]+@)?github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

// The checkout at `cwd`, when its origin is this GitHub repository; else {folder} alone. The configured URL and the one
// git would use (after url.insteadOf) are both accepted, so a mirror or a short alias does not hide the repository.
export async function findCheckout(repo, cwd = process.cwd()) {
  const top = await line(cwd, ['rev-parse', '--show-toplevel']);
  if (top === null) return { folder: cwd, matches: false };
  const urls = await Promise.all([line(top, ['config', '--get', 'remote.origin.url']), line(top, ['remote', 'get-url', 'origin'])]);
  return { folder: top, matches: urls.some(url => GITHUB_REMOTE.exec(url ?? '')?.[1].toLowerCase() === repo.toLowerCase()) };
}

// The newest commit under HEAD that an origin branch has; null when there is none.
async function pushedAncestor(top) {
  const unpushed = await git(top, ['rev-list', '--boundary', 'HEAD', '--not', '--remotes=origin']);
  if (unpushed === null) return null;
  const rows = unpushed.split('\n').filter(Boolean);
  if (!rows.length) return await line(top, ['rev-parse', 'HEAD']);
  return rows.find(row => row.startsWith('-'))?.slice(1) ?? null;
}

async function defaultBranch(top) {
  const head = await line(top, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (head?.startsWith('refs/remotes/origin/')) return head.slice('refs/remotes/origin/'.length);
  for (const name of ['main', 'master']) if (await line(top, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`])) return name;
  return null;
}

/** {inspected:false, folder, reason} or what the checkout holds: changed tracked files, commits on no origin branch,
 *  new files (names only), the current branch and whether origin has it. */
export async function inspectLocalWork(repo, { cwd = process.cwd() } = {}) {
  const checkout = await findCheckout(repo, cwd);
  if (!checkout.matches) return { inspected: false, folder: checkout.folder, reason: 'other_folder' };
  const top = checkout.folder;
  const [status, ahead, untracked, branch, fallback] = await Promise.all([
    git(top, ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--no-renames']),
    line(top, ['rev-list', '--count', 'HEAD', '--not', '--remotes=origin']),
    git(top, ['ls-files', '--others', '--exclude-standard', '--directory', '--no-empty-directory', '-z']),
    line(top, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    defaultBranch(top),
  ]);
  if (status === null || !/^\d+$/.test(ahead ?? '')) return { inspected: false, folder: top, reason: 'unreadable' };
  const pushedBranch = branch !== null && await line(top, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]) !== null;
  return { inspected: true, folder: top, changed: list(status).map(row => row.slice(3)), commits: Number(ahead),
    untracked: list(untracked), branch, pushedBranch, defaultBranch: fallback };
}

/** The work to send for base "working-tree": the pushed commit it starts from, and the diff from there to the tracked
 *  files as they are now. Binary files and submodules are left out and named: no secret check can read them. */
export async function workingTreeDiff(repo, { cwd = process.cwd() } = {}) {
  const work = await inspectLocalWork(repo, { cwd });
  if (!work.inspected) return work;
  const top = work.folder, base = await pushedAncestor(top);
  if (!COMMIT.test(base ?? '')) return { ...work, inspected: false, reason: 'nothing_pushed' };
  const shape = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--no-relative', '--ignore-submodules=all'];
  const [numstat, names, gitlinks] = await Promise.all([
    git(top, ['diff', ...shape, '--numstat', '-z', base, '--']),
    git(top, ['diff', ...shape, '--name-only', '-z', base, '--']),
    git(top, ['diff', '--no-renames', '--no-relative', '--ignore-submodules=none', '--raw', '-z', base, '--']),
  ]);
  if (numstat === null || names === null) return { ...work, inspected: false, reason: 'unreadable' };
  const binary = list(numstat).filter(row => row.startsWith('-\t-\t')).map(row => row.slice(4));
  const raw = list(gitlinks), submodules = [];
  for (let i = 0; i + 1 < raw.length; i += 2) if (/^:(?:160000 \d{6}|\d{6} 160000) /.test(raw[i])) submodules.push(raw[i + 1]);
  const files = list(names).filter(file => !binary.includes(file) && !submodules.includes(file));
  let patch = '';
  if (files.length) {
    const bytes = await git(top, ['diff', ...shape, '--src-prefix=a/', '--dst-prefix=b/', base, '--', '.',
      ...binary.map(file => `:(top,exclude,literal)${file}`)], { buffer: true });
    // Past the read limit is far past the job limit too.
    if (bytes === null) return { ...work, base, files, binary, submodules, tooLarge: true };
    if (bytes.length > INPUT_PATCH_MAX_BYTES) return { ...work, base, files, binary, submodules, tooLarge: true, bytes: bytes.length };
    try { patch = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { return { ...work, base, files, binary, submodules, notText: true }; }
  }
  return { ...work, base, files, binary, submodules, patch, bytes: Buffer.byteLength(patch) };
}

/** The full commit a short name stands for in this checkout: {sha}, or {problem} when there is no single pushed one;
 *  null when the folder is not this repository. */
export async function completeShortCommit(repo, short, { cwd = process.cwd() } = {}) {
  const checkout = await findCheckout(repo, cwd);
  if (!checkout.matches || !/^[a-f0-9]{4,39}$/i.test(short)) return null;
  const top = checkout.folder, objects = (await git(top, ['rev-parse', `--disambiguate=${short.toLowerCase()}`]) ?? '').split('\n').filter(Boolean);
  const types = await Promise.all(objects.map(sha => line(top, ['cat-file', '-t', sha])));
  const commits = objects.filter((_, i) => types[i] === 'commit');
  if (commits.length > 1) return { problem: `${short} names ${commits.length} commits in ${shownFolder(top)}` };
  if (!commits.length) return { problem: `${short} names no commit in ${shownFolder(top)}` };
  const branches = await git(top, ['for-each-ref', '--contains', commits[0], '--format=%(refname)', 'refs/remotes/origin/']);
  if (!branches?.trim()) return { problem: `${short} is in ${shownFolder(top)}, but on no origin branch` };
  return { sha: commits[0], folder: top };
}
