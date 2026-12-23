// What the folder a send comes from holds that the job would not include: questions asked of the requester's own checkout.
// Everything here is read-only git, run so that the repository's own configuration starts no program (see `gitArgs`).
// File contents are sent only by `workingTreeDiff`, which the sender asks for by name (base "working-tree"). Files git does
// not track or ignores are never sent; only the names of new files are shown.
// The folder is the one this process runs in. It may not be the checkout the agent works in, so every answer names it.
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

export const INPUT_PATCH_MAX_BYTES = 262144;
// One limit for all looks of one send together, and a longer one for building a diff that was asked for.
export const LOOK_BUDGET_MS = 3000;
export const DIFF_BUDGET_MS = 15000;
const COMMIT = /^[a-f0-9]{40}$/;

// Variables of an outer git command would point these questions at another repository, index or program.
const OUTSIDE = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE', 'GIT_EXTERNAL_DIFF', 'GIT_DIFF_OPTS', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_PAGER'];
function cleanEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' };
  for (const name of OUTSIDE) delete env[name];
  return env;
}
// No index write, no file watcher, no hooks, no pager, and no fetch of a missing object.
const gitArgs = ['--no-optional-locks', '--no-pager', '-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false',
  '-c', `core.hooksPath=${os.devNull}`, '-c', 'protocol.allow=never'];

/** One look at one folder: every git call shares the deadline. `failed` says why the last failed call failed. */
function reader(budgetMs) {
  const until = Date.now() + budgetMs, env = cleanEnv();
  // `config`: settings added to every later call, as [key, value]. They go in the environment, where a key may hold a "=".
  // `repositoryFilters`: the names of the filters that the repository itself defines.
  const self = { failed: null, config: [], repositoryFilters: new Set() };
  const settings = () => Object.fromEntries([['GIT_CONFIG_COUNT', String(self.config.length)],
    ...self.config.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])]);
  // `absent`: what an exit status of 1 means, for a question whose answer may be "there is none"; any other failure is null.
  self.git = (cwd, args, { buffer = false, input, absent = null } = {}) => new Promise(resolve => {
    const left = until - Date.now();
    if (left <= 0) { self.failed = 'too_slow'; return resolve(null); }
    const child = execFile('git', [...gitArgs, ...args], { cwd, timeout: left, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
      encoding: buffer ? 'buffer' : 'utf8', env: { ...env, ...(self.config.length ? settings() : {}) } }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if (error.code === 1 && absent !== null) return resolve(absent);
      self.failed = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'too_much' : error.killed ? 'too_slow'
        : /not a git repository/.test(String(stderr)) ? 'no_repository' : 'unreadable';
      resolve(null);
    });
    if (input !== undefined) { child.stdin?.on('error', () => {}); child.stdin?.end(input); }
  });
  self.line = async (cwd, args) => (await self.git(cwd, args))?.trim() || null;
  // One value that may not be there: the value, '' when git says there is none, null when the question failed.
  self.value = async (cwd, args) => (await self.git(cwd, args, { absent: '' }))?.trim() ?? null;
  return self;
}
const list = out => (out ?? '').split('\0').filter(Boolean);

export function shownFolder(folder, home = os.homedir()) {
  return folder === home ? '~' : folder.startsWith(home + path.sep) ? `~${folder.slice(home.length)}` : folder;
}

const GITHUB_REMOTE = /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?(?:www\.)?github\.com(?::\d+)?\/|(?:[^@/]+@)?github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

// The checkout at `cwd` and the names of its remotes that are this GitHub repository: origin, or any other one (a fork
// whose upstream is the repository counts). The configured URL and the one git would use (after url.insteadOf) both count.
async function checkout(look, repo, cwd) {
  const top = await look.line(cwd, ['rev-parse', '--show-toplevel']);
  if (top === null) return { folder: cwd, reason: look.failed === 'no_repository' ? 'other_folder' : 'unreadable' };
  const names = (await look.git(top, ['remote']))?.split('\n').filter(Boolean);
  if (!names) return { folder: top, reason: 'unreadable' };
  const matching = [];
  for (const name of names) {
    const urls = [await look.value(top, ['config', '--get', `remote.${name}.url`]), await look.value(top, ['remote', 'get-url', name])];
    if (urls.includes(null)) return { folder: top, reason: 'unreadable' };
    if (urls.some(url => GITHUB_REMOTE.exec(url)?.[1].toLowerCase() === repo.toLowerCase())) matching.push(name);
  }
  if (!matching.length) return { folder: top, reason: 'other_folder' };
  matching.sort((a, b) => Number(b === 'origin') - Number(a === 'origin'));
  return { folder: top, remotes: matching };
}

// `git status` and `git diff` run a file's clean filter, and a repository's own config can name any program as one.
// Filters that the repository defines are turned off for this look, and the files they apply to are left out whole (see
// `filteredFiles`): without the filter their text is not what git stores. The user's own filters (global or system) run.
// False when the filters cannot be listed, and then nothing may be looked at.
async function withoutRepositoryFilters(look, top) {
  const out = await look.git(top, ['config', '--includes', '--show-scope', '--name-only', '-z', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'], { absent: '' });
  if (out === null) return false;
  const rows = list(out);
  for (let i = 0; i + 1 < rows.length; i += 2) if (rows[i] === 'local' || rows[i] === 'worktree') look.repositoryFilters.add(rows[i + 1].slice('filter.'.length, rows[i + 1].lastIndexOf('.')));
  look.config = [...look.repositoryFilters].flatMap(name => [[`filter.${name}.clean`, ''], [`filter.${name}.smudge`, ''], [`filter.${name}.process`, ''], [`filter.${name}.required`, 'false']]);
  return true;
}

// Those of `files` whose filter attribute names a filter of the repository; null when the attributes cannot be read.
async function filteredFiles(look, top, files) {
  if (!look.repositoryFilters.size || !files.length) return [];
  const out = await look.git(top, ['check-attr', '-z', '--stdin', 'filter'], { input: files.join('\0') + '\0' });
  if (out === null) return null;
  const rows = out.split('\0'), found = [];
  if (rows.length !== files.length * 3 + 1) return null;
  for (let i = 0; i + 2 < rows.length; i += 3) if (look.repositoryFilters.has(rows[i + 2])) found.push(rows[i]);
  return found;
}

const remoteRefs = remotes => remotes.map(name => `--remotes=${name}`);

// The newest commit under HEAD that a branch of the repository has; null when there is none.
async function pushedAncestor(look, top, remotes) {
  const unpushed = await look.git(top, ['rev-list', '--boundary', 'HEAD', '--not', ...remoteRefs(remotes)]);
  if (unpushed === null) return null;
  const rows = unpushed.split('\n').filter(Boolean);
  if (!rows.length) return await look.line(top, ['rev-parse', 'HEAD']);
  return rows.find(row => row.startsWith('-'))?.slice(1) ?? null;
}

// The default branch a remote says it has; '' when none says so (it is not guessed), null when the question failed.
async function defaultBranch(look, top, remotes) {
  for (const remote of remotes) {
    const prefix = `refs/remotes/${remote}/`;
    const head = await look.value(top, ['symbolic-ref', '--quiet', `${prefix}HEAD`]);
    if (head === null) return null;
    if (head.startsWith(prefix)) return head.slice(prefix.length);
  }
  return '';
}

async function inspect(look, repo, cwd) {
  const found = await checkout(look, repo, cwd);
  if (!found.remotes) return { inspected: false, folder: found.folder, reason: found.reason };
  const { folder: top, remotes } = found;
  const unknown = () => ({ inspected: false, folder: top, reason: look.failed === 'too_slow' ? 'too_slow' : 'unreadable' });
  if (!await withoutRepositoryFilters(look, top)) return unknown();
  // "dirty": a submodule's committed change shows; git does not start inside the submodule, whose config is its own.
  const status = await look.git(top, ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--no-renames', '--ignore-submodules=dirty']);
  const rows = status === null ? null : list(status).map(row => row.slice(3));
  const filtered = rows === null ? null : await filteredFiles(look, top, rows);
  const ahead = filtered === null ? null : await look.line(top, ['rev-list', '--count', 'HEAD', '--not', ...remoteRefs(remotes)]);
  const untracked = ahead === null ? null : await look.git(top, ['ls-files', '--others', '--exclude-standard', '--directory', '--no-empty-directory', '-z']);
  const index = untracked === null ? null : await look.git(top, ['ls-files', '--stage', '-z']);
  const head = index === null ? null : await look.line(top, ['rev-parse', 'HEAD']);
  const branch = head === null ? null : await look.value(top, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const main = branch === null ? null : await defaultBranch(look, top, remotes);
  if (main === null || !/^\d+$/.test(ahead)) return unknown();
  let pushedBranch = false;
  for (const remote of branch ? remotes : []) {
    const sha = await look.value(top, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`]);
    if (sha === null) return unknown();
    pushedBranch ||= sha !== '';
  }
  return { inspected: true, folder: top, remotes, head, changed: rows.filter(file => !filtered.includes(file)), filtered, commits: Number(ahead),
    untracked: list(untracked), submodules: list(index).filter(row => row.startsWith('160000 ')).map(row => row.slice(row.indexOf('\t') + 1)),
    branch: branch || null, pushedBranch, defaultBranch: main || null };
}

/** {inspected:false, folder, reason: 'other_folder' | 'unreadable' | 'too_slow'} or what the checkout holds: changed tracked
 *  files, commits on no branch of the repository, new files (names only), submodules, HEAD and the current branch.
 *  `sameTree(commit)` says whether that commit holds the files HEAD holds (false also when the commit is not here);
 *  `committed()` names the files the unpushed commits change. Both share the time limit of the look. */
export async function inspectLocalWork(repo, { cwd = process.cwd(), budgetMs = LOOK_BUDGET_MS } = {}) {
  const look = reader(budgetMs);
  const work = await inspect(look, repo, cwd);
  if (!work.inspected) return work;
  return { ...work,
    sameTree: async commit => {
      if (commit === work.head) return true;
      const trees = await look.git(work.folder, ['rev-parse', `${commit}^{tree}`, 'HEAD^{tree}']);
      const [a, b] = trees?.trim().split('\n') ?? [];
      return a !== undefined && a === b;
    },
    committed: async () => {
      if (!work.commits) return [];
      const base = await pushedAncestor(look, work.folder, work.remotes);
      if (base === null) return null;
      const names = await look.git(work.folder, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', base, 'HEAD', '--']);
      const files = names === null ? null : list(names);
      const filtered = files === null ? null : await filteredFiles(look, work.folder, files);
      return filtered === null ? null : files.filter(file => !filtered.includes(file));
    } };
}

/** The work to send for base "working-tree": the pushed commit it starts from, and the diff from there to the tracked
 *  files as they are now. Binary files and submodules are left out and named: no secret check can read them. */
export async function workingTreeDiff(repo, { cwd = process.cwd(), budgetMs = DIFF_BUDGET_MS } = {}) {
  const look = reader(budgetMs);
  const work = await inspect(look, repo, cwd);
  if (!work.inspected) return work;
  const top = work.folder, failed = () => ({ ...work, inspected: false, reason: look.failed === 'too_slow' ? 'too_slow' : 'unreadable' });
  const base = await pushedAncestor(look, top, work.remotes);
  if (!COMMIT.test(base ?? '')) return look.failed === 'too_slow' ? failed() : { ...work, inspected: false, reason: 'nothing_pushed' };
  const shape = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--no-relative'];
  const numstat = await look.git(top, ['diff', ...shape, '--ignore-submodules=all', '--numstat', '-z', base, '--']);
  const names = numstat === null ? null : await look.git(top, ['diff', ...shape, '--ignore-submodules=all', '--name-only', '-z', base, '--']);
  const gitlinks = names === null ? null : await look.git(top, ['diff', ...shape, '--ignore-submodules=dirty', '--raw', '-z', base, '--']);
  if (numstat === null || names === null || gitlinks === null) return failed();
  const binary = list(numstat).filter(row => row.startsWith('-\t-\t')).map(row => row.slice(4));
  const raw = list(gitlinks), submodules = new Set(work.submodules);
  for (let i = 0; i + 1 < raw.length; i += 2) if (/^:(?:160000 \d{6}|\d{6} 160000) /.test(raw[i])) submodules.add(raw[i + 1]);
  const filtered = await filteredFiles(look, top, list(names));
  if (filtered === null) return failed();
  const files = list(names).filter(file => !binary.includes(file) && !submodules.has(file) && !filtered.includes(file));
  const sent = { ...work, base, files, binary: binary.filter(file => !filtered.includes(file)), submodules: [...submodules],
    filtered: [...new Set([...filtered, ...work.filtered])] };
  let patch = '';
  if (files.length) {
    const bytes = await look.git(top, ['diff', ...shape, '--ignore-submodules=all', '--src-prefix=a/', '--dst-prefix=b/', base, '--', '.',
      ...[...binary, ...filtered].map(file => `:(top,exclude,literal)${file}`)], { buffer: true });
    // Past the read limit is far past the job limit too; a diff that was too slow or unreadable is not "too large".
    if (bytes === null) return look.failed === 'too_much' ? { ...sent, tooLarge: true } : failed();
    if (bytes.length > INPUT_PATCH_MAX_BYTES) return { ...sent, tooLarge: true, bytes: bytes.length };
    try { patch = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { return { ...sent, notText: true }; }
  }
  return { ...sent, patch, bytes: Buffer.byteLength(patch) };
}

/** The full commit a short name stands for in this checkout: {sha}, or {problem} when there is no single pushed one;
 *  null when the folder is not this repository. */
export async function completeShortCommit(repo, short, { cwd = process.cwd() } = {}) {
  const look = reader(LOOK_BUDGET_MS);
  const found = await checkout(look, repo, cwd);
  if (!found.remotes || !/^[a-f0-9]{4,39}$/i.test(short)) return null;
  const top = found.folder, objects = (await look.git(top, ['rev-parse', `--disambiguate=${short.toLowerCase()}`]) ?? '').split('\n').filter(Boolean);
  const commits = [];
  for (const sha of objects) if (await look.line(top, ['cat-file', '-t', sha]) === 'commit') commits.push(sha);
  if (commits.length > 1) return { problem: `${short} names ${commits.length} commits in ${shownFolder(top)}` };
  if (!commits.length) return { problem: `${short} names no commit in ${shownFolder(top)}` };
  const branches = await look.git(top, ['for-each-ref', '--contains', commits[0], '--format=%(refname)', ...found.remotes.map(name => `refs/remotes/${name}/`)]);
  if (!branches?.trim()) return { problem: `${short} is in ${shownFolder(top)}, but on no branch of ${repo} there` };
  return { sha: commits[0], folder: top };
}
