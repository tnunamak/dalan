// What the folder a send comes from holds that the job would not include: questions asked of the requester's own checkout.
// Everything here is read-only git, run so that the repository's own configuration starts no program (see `gitArgs`). Where
// that configuration has a filter of its own, no command that reads a file of the folder is run at all (`whyNotRead`).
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
  const self = { failed: null };
  // `absent`: what an exit status of 1 means, for a question whose answer may be "there is none"; any other failure is null.
  self.git = (cwd, args, { buffer = false, absent = null } = {}) => new Promise(resolve => {
    const left = until - Date.now();
    if (left <= 0) { self.failed = 'too_slow'; return resolve(null); }
    execFile('git', [...gitArgs, ...args], { cwd, timeout: left, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
      encoding: buffer ? 'buffer' : 'utf8', env }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if (error.code === 1 && absent !== null) return resolve(absent);
      self.failed = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'too_much' : error.killed ? 'too_slow'
        : /not a git repository/.test(String(stderr)) ? 'no_repository' : 'unreadable';
      resolve(null);
    });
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
    const configured = await look.value(top, ['config', '--get', `remote.${name}.url`]);
    // A remote with no address, such as one that only has a setting in the user's config, is no remote of this repository.
    if (configured === '') continue;
    const urls = [configured, configured === null ? null : await look.value(top, ['remote', 'get-url', name])];
    if (urls.includes(null)) return { folder: top, reason: 'unreadable' };
    if (urls.some(url => GITHUB_REMOTE.exec(url)?.[1].toLowerCase() === repo.toLowerCase())) matching.push(name);
  }
  if (!matching.length) return { folder: top, reason: 'other_folder' };
  matching.sort((a, b) => Number(b === 'origin') - Number(a === 'origin'));
  return { folder: top, remotes: matching };
}

// `git status` and `git diff` run a file's clean or process filter, and a repository's own config can name any program as
// one, or one that stores a file encrypted; an `lfs.extension` program runs from inside the user's Git LFS filter. So a folder whose own config (local or worktree scope, and what those include)
// defines one is not looked into, and neither is one whose settings cannot be read. Returns why not ('own_filter' or
// 'settings_unread'), or null. The scopes are asked one by one: --show-scope needs a newer git than some systems have.
async function whyNotRead(look, top) {
  const own = (scope, ...question) => look.value(top, ['config', scope, '--includes', ...question]);
  const filters = scope => own(scope, '--name-only', '--get-regexp', '^(filter|lfs\\.extension)\\..*\\.(clean|process)$');
  const local = await filters('--local');
  // git has a worktree scope of its own only where this is set.
  // git takes this switch from the repository's own file alone, so an included file cannot turn it off.
  const split = local === null ? null : await look.value(top, ['config', '--local', '--bool', '--get', 'extensions.worktreeConfig']);
  const worktree = split === 'true' ? await filters('--worktree') : split === null ? null : '';
  if (local || worktree) return 'own_filter';
  return local === null || worktree === null ? 'settings_unread' : null;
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
  const unread = await whyNotRead(look, top);
  // "dirty": a submodule's committed change shows; git does not start inside the submodule, whose config is its own.
  // Where the files are not read, only what is staged is compared, which git knows without reading a file.
  const changes = await look.git(top, unread
    ? ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', '--ignore-submodules=dirty', '--']
    : ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--no-renames', '--ignore-submodules=dirty']);
  const ahead = changes === null ? null : await look.line(top, ['rev-list', '--count', 'HEAD', '--not', ...remoteRefs(remotes)]);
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
  return { inspected: true, folder: top, remotes, head, unread, changed: unread ? list(changes) : list(changes).map(row => row.slice(3)),
    commits: Number(ahead), untracked: list(untracked), submodules: list(index).filter(row => row.startsWith('160000 ')).map(row => row.slice(row.indexOf('\t') + 1)),
    branch: branch || null, pushedBranch, defaultBranch: main || null };
}

/** {inspected:false, folder, reason: 'other_folder' | 'unreadable' | 'too_slow'} or what the checkout holds: changed tracked
 *  files (only the staged ones when `unread` says why the files were not read), commits on no branch of the repository, new files (names only),
 *  submodules, HEAD and the current branch.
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
      return names === null ? null : list(names);
    } };
}

/** The work to send for base "working-tree": the pushed commit it starts from, and the diff from there to the tracked
 *  files as they are now. Binary files and submodules are left out and named: no secret check can read them. */
export async function workingTreeDiff(repo, { cwd = process.cwd(), budgetMs = DIFF_BUDGET_MS } = {}) {
  const look = reader(budgetMs);
  const work = await inspect(look, repo, cwd);
  if (!work.inspected) return work;
  if (work.unread) return { ...work, inspected: false, reason: work.unread };
  const top = work.folder, failed = () => ({ ...work, inspected: false, reason: look.failed === 'too_slow' ? 'too_slow' : 'unreadable' });
  const base = await pushedAncestor(look, top, work.remotes);
  if (!COMMIT.test(base ?? '')) return look.failed === 'too_slow' ? failed() : { ...work, inspected: false, reason: 'nothing_pushed' };
  const shape = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color'];
  const numstat = await look.git(top, ['diff', ...shape, '--ignore-submodules=all', '--numstat', '-z', base, '--']);
  const names = numstat === null ? null : await look.git(top, ['diff', ...shape, '--ignore-submodules=all', '--name-only', '-z', base, '--']);
  const gitlinks = names === null ? null : await look.git(top, ['diff', ...shape, '--ignore-submodules=dirty', '--raw', '-z', base, '--']);
  if (numstat === null || names === null || gitlinks === null) return failed();
  const binary = list(numstat).filter(row => row.startsWith('-\t-\t')).map(row => row.slice(4));
  const raw = list(gitlinks), submodules = new Set(work.submodules);
  for (let i = 0; i + 1 < raw.length; i += 2) if (/^:(?:160000 \d{6}|\d{6} 160000) /.test(raw[i])) submodules.add(raw[i + 1]);
  const files = list(names).filter(file => !binary.includes(file) && !submodules.has(file));
  const sent = { ...work, base, files, binary, submodules: [...submodules] };
  let patch = '';
  if (files.length) {
    const bytes = await look.git(top, ['diff', ...shape, '--ignore-submodules=all', '--src-prefix=a/', '--dst-prefix=b/', base, '--', '.',
      ...binary.map(file => `:(top,exclude,literal)${file}`)], { buffer: true });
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
