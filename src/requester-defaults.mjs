// Fill in what a plain request leaves out, on the requester side, before any
// bridge check runs: the full commit for a named repository, the whole
// repository as scope. Execution belongs to bridge admission. Every
// filled field is reported back to the caller; nothing here grants authority,
// and the bridge still applies its own repository, scope and worker checks.
import { execFile } from 'node:child_process';
import { requesterRepositoryAllowance } from './requester-repo-policy.mjs';
import { isCommitSha } from './assignment-input.mjs';
import { callerHome } from './default-home.mjs';
import { ghLoginHome } from './gh-env.mjs';
import { neverAsk } from './git-env.mjs';
import { validPrBase } from './publication-binding.mjs';
import { completeShortCommit, inspectLocalWork, shownFolder, workingTreeDiff, INPUT_PATCH_MAX_BYTES } from './local-work.mjs';

// A full SHA in either case; the caller lowercases it to the one form the bridge accepts (isCommitSha).
const fullShaAnyCase = value => typeof value === 'string' && isCommitSha(value.toLowerCase());
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
// A commit, a pull request (#N) or a branch or tag name. The name goes into a GitHub API path, where "#" has to be encoded.
const REF = /^(?:#\d{1,9}|[A-Za-z0-9_][A-Za-z0-9._\/+@#-]{0,199})$/;

// What gh and git print when the network, not the name, is the problem. A lookup that ran out of time is the same case.
const NO_NETWORK = /could not resolve host|error connecting to|failed to connect|couldn't connect|connection (?:refused|reset|timed out)|network is unreachable|no route to host|temporary failure in name resolution|no such host/i;
// What git prints when GitHub shows nothing without a sign-in: a private repository, or a name that does not exist.
const NO_SIGN_IN = /could not read (?:username|password)|authentication failed|repository\b.*\bnot found/i;
// gh --include exposes response headers on the same request. Never carry provider text outside this callback.
function rateLimit(stdout, stderr) {
  const headers = String(stdout || '').split(/\r?\n\r?\n/, 1)[0];
  const shownHeaders = /^HTTP\/\S+ (?:403|429)\b/m.test(headers) ? headers : '';
  const explicit = /API rate limit exceeded.*\(HTTP (?:403|429)\)/i.test(stderr);
  if (!explicit && !/^x-ratelimit-remaining:\s*0\s*$/im.test(shownHeaders)) return null;
  const reset = Number(/^x-ratelimit-reset:\s*(\d{1,10})\s*$/im.exec(shownHeaders)?.[1]);
  return Number.isSafeInteger(reset) && reset * 1000 > Date.now() && reset * 1000 < Date.now() + 86400000 ? reset : 0;
}
function lookupFailure(file, stdout, stderr) {
  const words = String(stderr ?? '');
  if (file === 'gh') {
    const reset = rateLimit(stdout, words);
    if (reset !== null) return { kind: 'rate', reset };
    if (/\(HTTP 401\)|bad credentials|not logged in|gh auth login/i.test(words)) return { kind: 'auth' };
  }
  if (NO_SIGN_IN.test(words)) return { kind: 'auth' };
  return { kind: 'unknown' };
}
// These lookups are the caller's own. `dalan` runs with the service's home, where neither gh nor git knows the caller's sign-in,
// so they get the caller's home, unless a login was chosen for the service.
function lookupEnv(file) {
  const env = process.env, home = callerHome(env);
  const own = file === 'gh' ? ghLoginHome(env, () => home) : home;
  // Repositories are always those of github.com: a GH_HOST of the caller must not get their names.
  return neverAsk({ ...env, ...(own ? { HOME: own } : {}), GH_PROMPT_DISABLED: '1', GH_HOST: 'github.com' });
}
// `failures` collects network failures, with only a closed cause for the last command.
function run(file, args, failures = [], timeout = 20000) {
  return new Promise(resolve => {
    execFile(file, args, { timeout, encoding: 'utf8', maxBuffer: 1024 * 1024, env: lookupEnv(file) },
      (error, stdout, stderr) => {
        if (error) { failures.push(error.killed === true || NO_NETWORK.test(String(stderr ?? ''))); failures.cause = lookupFailure(file, stdout, stderr); }
        resolve(error ? null : String(stdout));
      });
  });
}

const WORKING_TREE = 'working-tree';
const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
// File names come from the sender's own checkout; a name that could forge a line of the reply is quoted.
const fileName = name => /[\x00-\x1f\x7f]/.test(name) ? JSON.stringify(name) : name;
const names = files => files.slice(0, 10).map(fileName).join(', ') + (files.length > 10 ? ` and ${files.length - 10} more` : '');
const size = bytes => `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
const notSent = (code, message, extra = {}) => Object.assign(new Error(message), { code, request_certainty: 'not_sent', ...extra });

const leftOut = work => [
  ...(work.untracked?.length ? [`Not included: ${names(work.untracked)} (new; git does not track it, so it is never sent)`] : []),
  ...(work.binary?.length ? [`Not included: ${names(work.binary)} (not text)`] : []),
  ...(work.submodules?.length ? [`Not included: ${names(work.submodules)} (submodule; Dalan does not look inside)`] : []),
];
// The files whose content leaves this computer are all named, so the user can see what was shared.
const sentNames = files => files.slice(0, 200).map(fileName).join(', ') + (files.length > 200 ? ` and ${files.length - 200} more` : '');
// Why the files of a folder were not read (`unread` of a look). Where something is staged, that was looked at.
const OWN_FILTER = 'this repository has its own Git filter setting';
const notLooked = work => {
  const what = `changes that are not ${work.changed?.length ? 'staged' : 'committed'}`;
  return work.unread === 'own_filter' ? `Dalan did not look at ${what}, because ${OWN_FILTER}.`
    : `Dalan could not read this repository's Git settings, so it did not look at ${what}.`;
};
export const FOLDER_UNKNOWN = 'Dalan could not look at your folder, so it does not know whether something is missing';

// Untracked files and folders, counted apart: git names a new folder once, whatever it holds.
const newOnes = work => {
  const folders = work.untracked.filter(name => name.endsWith('/')).length, files = work.untracked.length - folders;
  return [...(files ? [count(files, 'new file')] : []), ...(folders ? [count(folders, 'new folder')] : [])];
};

// The reply to a send that would have left work out: the folder that was looked at, what it holds, and the words that
// choose. `say` is how this caller writes a revision: base "X" in a tool call, --base X on a command line. An agent is told
// to ask its user: which work leaves the computer is not the agent's to decide. Only names and counts are read for this.
async function unpublishedRefusal(repo, work, { change, say, agent, intro, several }) {
  // A default branch that no remote names is not guessed, and then no branch of that name is offered or to be pushed.
  const without = work.defaultBranch ?? 'HEAD';
  const choices = [[say(without), 'without that work']];
  // A branch whose name a send would refuse is not offered; the work then goes to a new one.
  const branch = work.defaultBranch && work.branch && work.branch !== without && REF.test(work.branch) ? work.branch : null;
  if (branch && work.pushedBranch) choices.push([say(work.branch), `what GitHub has on your branch ${work.branch}`]);
  const push = text => [branch ? `push your branch, then ${say(branch)}` : `push your work to a new branch, then ${say('BRANCH')}`, text];
  const tracked = work.changed.length > 0 || work.commits > 0;
  if (tracked && (change || work.unread || several)) choices.push(push('with your commits (commit your edits first)'));
  else if (tracked) {
    const committed = await work.committed?.() ?? null;
    const files = [...new Set([...work.changed, ...(committed ?? [])])];
    choices.push([say(WORKING_TREE), committed === null ? 'with your tracked changes' : `with it: ${names(files)}`]);
  }
  const width = Math.max(...choices.map(([word]) => word.length));
  const holds = [...(work.commits ? [count(work.commits, 'commit')] : []), ...(work.changed.length ? [`${count(work.changed.length, 'file')} with uncommitted changes`] : []),
    ...newOnes(work)];
  const message = [`Not sent. Your folder ${shownFolder(work.folder)} has work that the job would not include: ${holds.join(', ')}.`,
    agent ? 'Ask your user which one they want, then send again with it:' : intro,
    ...choices.map(([word, what]) => `  ${word.padEnd(width)}  ${what}`),
    ...leftOut(work).map(text => `  ${text}`),
    ...(work.unread ? [`  ${notLooked(work)}`] : []),
    ...(work.untracked.length ? ['  To include a new file, add and commit it, or name what the job needs in the text.'] : [])].join('\n');
  return notSent('build_input_unpublished', message, { unpublished_counts: { changed: work.changed.length, commits: work.commits } });
}

// A send that names no revision takes the default branch. Refused when that would leave work of the folder out; otherwise
// the returned function says, once the commit is known, what there is to say about the folder.
async function lookBeforeDefault(repo, context) {
  const work = await context.localWork(repo);
  if (!work.inspected) return () => work.reason === 'other_folder' ? []
    : [`base: ${FOLDER_UNKNOWN} (${work.reason === 'too_slow' ? 'it took too long' : 'git could not read it'})`];
  // New files alone do not stop a send: they are named, so that the sender knows the worker does not see them.
  if (work.changed.length || work.commits) {
    // A repeat of a job that the bridge already has is that job, whatever the folder holds by now.
    if (await context.accepted?.()) return () => [];
    throw await unpublishedRefusal(repo, work, context);
  }
  return async sha => {
    const lines = [
      ...(work.untracked.length ? [`base: the worker does not see ${names(work.untracked)} in ${shownFolder(work.folder)} (git does not track ${work.untracked.length === 1 ? 'it' : 'them'}). ` +
        'To include one, commit and push it and start the job from that branch, or put what the job needs in the text.'] : []),
      ...(work.unread ? [`base: ${notLooked(work)}`] : []),
      ...(work.submodules?.length ? [`base: ${names(work.submodules)} (submodule): Dalan does not look inside`] : [])];
    // Nothing is claimed about GitHub from this folder's old view of it: only the commit of the job and the folder are compared.
    if (await work.sameTree(sha)) return lines;
    const other = work.defaultBranch && work.branch && work.branch !== work.defaultBranch && work.pushedBranch && REF.test(work.branch) ? `; ${context.say(work.branch)} uses your branch` : '';
    return [`base: The job uses ${work.defaultBranch ?? 'the default branch'} at ${sha.slice(0, 7)}; your folder is at ${work.head.slice(0, 7)}${other}`, ...lines];
  };
}

// base "working-tree": the pushed commit under HEAD, and the tracked changes since as a diff the worker applies. A review
// with a diff keeps an explicit whole-repository scope, which the bridge refuses when the repository holds a secret file (one .env
// is enough), so such a send asks for those files to be left out (excludeSensitive). A diff that touches one
// is still refused.
async function workingTreeInput(repo, context, filled) {
  if (context.change) throw notSent('working_tree_read_only',
    `Not sent. ${context.say(WORKING_TREE)} is for read-only jobs. For a code change, push your branch, then ${context.say('BRANCH')}.`);
  const diff = await context.workingTree(repo);
  if ((!diff.inspected || diff.tooLarge || diff.notText) && await context.accepted?.()) throw notSent('working_tree_unavailable',
    'Nothing new was sent: the bridge already has a job with this ID, and your folder has changed since. Read that job by its ID, or send the new work under a new ID.');
  if (!diff.inspected) throw notSent('working_tree_unavailable', diff.reason === 'settings_unread'
    ? `Not sent. ${notLooked({ ...diff, unread: 'settings_unread' })} Push a branch and send that.`
    : diff.reason === 'own_filter'
    ? `Not sent. ${OWN_FILTER[0].toUpperCase()}${OWN_FILTER.slice(1)}, so Dalan cannot send your folder's work as it would be stored. Push a branch and send that.`
    : diff.reason === 'other_folder'
    ? `Not sent. ${context.say(WORKING_TREE)} needs a checkout of ${repo}, and ${shownFolder(diff.folder)} is not one. Run it there, or name a pushed branch.`
    : diff.reason === 'nothing_pushed' ? `Not sent. No commit under HEAD in ${shownFolder(diff.folder)} is on a branch of ${repo}. Push a branch, then ${context.say('BRANCH')}.`
      : `Not sent. ${diff.reason === 'too_slow' ? `git was too slow in ${shownFolder(diff.folder)}` : `git could not read ${shownFolder(diff.folder)}`}. Push a branch instead, then ${context.say('BRANCH')}.`);
  if (diff.tooLarge) throw notSent('input_patch_too_large', `Not sent. The unpushed work in ${shownFolder(diff.folder)} is ${diff.bytes ? size(diff.bytes) : 'far over the limit'}; ` +
    `a job carries at most ${INPUT_PATCH_MAX_BYTES / 1024} KB. Push a branch instead, then ${context.say('BRANCH')}.`);
  if (diff.notText) throw notSent('working_tree_unavailable', `Not sent. The unpushed work in ${shownFolder(diff.folder)} holds text that is not UTF-8. Push a branch instead, then ${context.say('BRANCH')}.`);
  filled.push(`base: working-tree of ${shownFolder(diff.folder)} -> ${diff.base}` +
    (diff.files.length ? `; the job ${context.preview ? 'would carry' : 'carries'} your changes to ${sentNames(diff.files)} (${size(diff.bytes)})`
      : leftOut({ ...diff, untracked: [] }).length ? ' (no change that can travel as text)' : ' (nothing tracked differs from it)'));
  filled.push(...leftOut(diff));
  return { github_repo: repo, base_sha: diff.base, head_sha: diff.base, ...(diff.patch ? { input_patch: diff.patch } : {}) };
}

const namesWorkingTree = input => (repositoryAlias(input)?.ref ?? input?.base_sha) === WORKING_TREE;

// The repo and base of a plain request as the one typed input the bridge admits.
export const repositoryInput = args => ({ github_repo: args.repo, base_sha: args.base, head_sha: args.base, ...(args.base_ref !== undefined ? { base_ref: args.base_ref } : {}) });

// Plan only exact advertised remote identities. Unqualified names can identify one
// head OR one tag; hexadecimal abbreviations require the API (or an explicit named ref).
function gitFallbackTargets(ref, pr) {
  if (pr) return { head: `refs/pull/${pr}/head` };
  if (ref === undefined || ref === 'HEAD') return { head: 'HEAD' };
  if (typeof ref !== 'string') return null;
  if (ref.startsWith('refs/heads/') && ref.length > 'refs/heads/'.length) return { head: ref };
  if (ref.startsWith('refs/tags/') && ref.length > 'refs/tags/'.length) return { tag: ref };
  if (ref.startsWith('refs/') || /^[a-f0-9]{4,40}$/i.test(ref)) return null;
  return { head: `refs/heads/${ref}`, tag: `refs/tags/${ref}` };
}

function exactGitRef(stdout, { head, tag }) {
  if (typeof stdout !== 'string') return null;
  const peeled = tag && `${tag}^{}`;
  const requested = new Set([head, tag, peeled].filter(Boolean));
  const matches = new Map();
  for (const row of stdout.split(/\r?\n/)) {
    if (row === '') continue;
    const fields = /^([a-f0-9]{40})\t([^\s]+)$/i.exec(row);
    if (!fields) return null;
    const [, sha, name] = fields;
    if (!requested.has(name)) continue;
    if (matches.has(name) || /^0{40}$/.test(sha)) return null;
    matches.set(name, sha.toLowerCase());
  }
  const headSha = matches.get(head), tagSha = matches.get(tag), peeledSha = matches.get(peeled);
  if ((headSha && tagSha) || (peeledSha && !tagSha)) return null;
  // A peeled row identifies the exact tag's target, not another candidate ref.
  // The bridge still verifies that the selected object can be used as a commit.
  return headSha ?? peeledSha ?? tagSha ?? null;
}


// The code stays base_unresolved for the programs that read it; `unreachable` says that the name was never checked.
const offlineError = (ref, repo) => Object.assign(new Error(`could not reach GitHub from this computer, so Dalan could not look up ${ref ?? 'the default branch'} of ${repo}`), { code: 'base_unresolved', unreachable: true });

// Resolve a branch, tag, short SHA or the default branch (ref undefined) to the
// full pushed commit SHA. GitHub's API resolves all of these; plain git can
// resolve only names, so it is the fallback for hosts without the gh CLI.
export async function resolveGithubCommit(repo, ref, { cwd } = {}) {
  if (!REPO.test(repo ?? '')) throw Object.assign(new Error('repository must be owner/name'), { code: 'invalid_repo' });
  if (ref !== undefined && !REF.test(ref)) throw Object.assign(new Error('base must be a commit SHA or branch name'), { code: 'invalid_base' });
  const unresolved = why => Object.assign(new Error(why), { code: 'base_unresolved' });
  const short = /^[a-f0-9]{4,39}$/i.test(ref ?? '');
  // Hermetic tests set this so no network lookup is attempted.
  const offline = process.env.DALAN_TEST_NO_GITHUB === '1';
  // A PR name (short or full) denotes its current head, never its merge ref.
  const pr = /^(?:#|pull\/)(\d{1,9})$/.exec(ref ?? '')?.[1] ??
    /^refs\/pull\/(\d{1,9})\/head$/.exec(ref ?? '')?.[1];
  // The last lookup decides: git still answers where gh is missing, not signed in or blocked.
  let failures = [], apiFailure, unreachable = false, checkedMissing = false;
  if (!offline) {
    const viaApi = await run('gh', pr ? ['api', `repos/${repo}/pulls/${pr}`, '--include', '--jq', '.head.sha'] : ['api', `repos/${repo}/commits/${(ref ?? 'HEAD').replaceAll('#', '%23')}`, '--include', '--jq', '.sha'], failures);
    const sha = viaApi?.trim().split(/\r?\n/).at(-1);
    apiFailure = failures.cause;
    if (fullShaAnyCase(sha)) return sha.toLowerCase();
    const targets = gitFallbackTargets(ref, pr);
    if (targets) {
      const { head, tag } = targets;
      const patterns = [head, tag, tag && `${tag}^{}`].filter(Boolean);
      const remote = await run('git', ['ls-remote', `https://github.com/${repo}.git`, ...patterns], failures = []);
      const found = exactGitRef(remote, targets);
      if (found !== null) return found;
      checkedMissing = remote !== null;
    }
    unreachable = failures.at(-1) === true;
  }
  const knownFailure = () => {
    if (checkedMissing) return null;
    const cause = apiFailure?.kind === 'rate' ? apiFailure : failures.cause?.kind === 'auth' || !unreachable && apiFailure?.kind === 'auth' ? {kind:'auth'} : null;
    if (cause?.kind === 'rate') {
      const when = cause.reset ? ` It resets at ${new Date(cause.reset * 1000).toLocaleString(undefined, {timeZoneName:'short'})}.` : '';
      return unresolved(`GitHub's rate limit has been reached for ${repo}.${when} ${cause.reset ? 'Send the job again after that.' : 'It resets within an hour; send the job again then.'}`);
    }
    if (cause?.kind === 'auth') return Object.assign(unresolved(`could not resolve ${ref ?? 'the default branch'} of ${repo} to a pushed commit: GitHub did not accept the sign-in or cannot show the repository. Run \`gh auth status\` and \`gh auth login\`. Check the repository name if it is public.`), {sign_in:true});
    return null;
  };
  if (short) {
    // Plain git cannot complete a short name over the network; the sender's own checkout of this repository can.
    const local = await completeShortCommit(repo, ref, { cwd });
    if (local?.sha) return local.sha;
    const failure=knownFailure();
    if (failure) throw failure;
    if (unreachable) throw offlineError(ref, repo);
    throw unresolved(`could not resolve ${ref} of ${repo} to a pushed commit${local?.problem ? ` (${local.problem})` : ''}: send the full 40-character commit, or a branch name`);
  }
  const failure=knownFailure();
  if (failure) throw failure;
  if (unreachable) throw offlineError(ref, repo);
  if (!offline && !checkedMissing) throw unresolved(`could not resolve ${ref ?? 'the default branch'} of ${repo} to a pushed commit. Dalan cannot tell whether GitHub refused access, the name is wrong, or the lookup failed.`);
  throw unresolved(`could not resolve ${ref ?? 'the default branch'} of ${repo} to a pushed commit`);
}

function checkRepository(repo, allowRepository) {
  if (allowRepository && (!REPO.test(repo??'') || allowRepository(repo)!==true))
    throw Object.assign(new Error('The requested repository is outside the configured allowlist'),{code:'repo_not_allowed'});
}
export async function resolveRepositoryPin(repo, ref, {resolve=resolveGithubCommit,allowRepository}={}) {
  checkRepository(repo,allowRepository);
  if (fullShaAnyCase(ref)) return ref.toLowerCase();
  const resolved=await resolve(repo,ref);
  if(!fullShaAnyCase(resolved)) throw Object.assign(new Error('Could not resolve the base to a full commit SHA'),{code:'base_unresolved'});
  checkRepository(repo,allowRepository);
  return resolved.toLowerCase();
}

// What pull request #N changes: its merge base and head, or null when GitHub does not tell. The head of a pull request from a fork
// is in the named repository too.
export async function resolveGithubPullRequestChange(repo, ref) {
  const number = /^#([1-9]\d{0,8})$/.exec(ref ?? '')?.[1];
  if (!REPO.test(repo ?? '') || !number || process.env.DALAN_TEST_NO_GITHUB === '1') return null;
  const read = async (path, jq) => { try { return JSON.parse(await run('gh', ['api', `repos/${repo}/${path}`, '--jq', jq])); } catch { return null; } };
  const pr = await read(`pulls/${number}`, '{base: .base.sha, head: .head.sha, files: .changed_files}');
  if (!fullShaAnyCase(pr?.base) || !fullShaAnyCase(pr?.head) || !Number.isSafeInteger(pr.files) || pr.files < 1) return null;
  const merge = await read(`compare/${pr.base}...${pr.head}`, '{base: .merge_base_commit.sha}');
  if (!fullShaAnyCase(merge?.base) || merge.base.toLowerCase() === pr.head.toLowerCase()) return null;
  return { base_sha: merge.base.toLowerCase(), head_sha: pr.head.toLowerCase(), files: pr.files };
}

const inputRepo = input => repositoryAlias(input)?.github_repo ?? input?.github_repo;

// The bridge admits only typed inputs and refuses a repository named by a branch, tag or short name (src/w4-route.mjs).
// Packaging is the caller's job (v3 "Portable context"), so the requester tools pin here, before anything is sent:
// a pin whose base_sha or head_sha names a ref gets the commit that ref names now, and the older repository entry
// {kind: 'repo', repo, ref} (kind optional, no other fields) becomes the pin {github_repo, base_sha}. A ref that cannot be
// resolved throws (code base_unresolved) and nothing is sent. Any other entry is passed on unchanged for the bridge to judge.
const ALIAS_KEYS = new Set(['kind', 'repo', 'ref']);
const githubName = repo => repo.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/, '');
export function repositoryAlias(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.github_repo !== undefined || typeof input.repo !== 'string') return null;
  if ((input.kind !== undefined && input.kind !== 'repo') || (input.ref !== undefined && typeof input.ref !== 'string')) return null;
  return Object.keys(input).every(key => ALIAS_KEYS.has(key)) ? { github_repo: githubName(input.repo), ref: input.ref } : null;
}
// The branch the requester named, kept beside the commit it resolved to (W3-11): the pull request for this job's patch goes to that
// branch. Only a plain branch name is kept; a commit SHA, a pull request name or a full ref names no branch to publish to.
const namedBranch = ref => typeof ref === 'string' && ref !== 'HEAD' && !/^[a-f0-9]{4,40}$/i.test(ref) && !/^(?:#|pull\/|refs\/)/.test(ref) && validPrBase(ref) ? { base_ref: ref } : {};
const requesterContext = ({ localWork = inspectLocalWork, workingTree = workingTreeDiff, say, agent = say === undefined, change = false, preview = false,
  accepted, several = false, intro = 'Send again with one of these:' } = {}) =>
  // A caller with its own wording is the command line; the default wording is a tool call, so an agent reads it.
  // `accepted()` says whether the bridge already has this job; it is asked only when the folder would stop the send.
  ({ localWork, workingTree, say: say ?? (value => `base "${value}"`), agent, change, preview, accepted, several, intro });
// The words that choose a revision for a repository named in the job's inputs: the older {kind, repo} entry takes "ref",
// the pin takes "base_sha". `jobFile`: a person writes them in a file, not an agent in a tool call.
const inputContext = (input, { jobFile = false, ...local }) => requesterContext({ ...local, agent: !jobFile,
  say: value => `"${repositoryAlias(input) ? 'ref' : 'base_sha'}": "${value}"${jobFile ? '' : ' in assignment.inputs'}`,
  ...(jobFile ? { intro: 'Set one of these in the job file, then run the same command again:' } : {}) });
// `plain`: the input was made from a plain repo and base, so the caller chooses a revision as for those.
export async function pinRepositoryInputs(inputs, { resolve, allowRepository, plain = false, ...local } = {}) {
  const wording = input => plain ? requesterContext(local) : inputContext(input, { ...local, several: inputs.length > 1 });
  for (const name of inputs.map(inputRepo)) if(typeof name==='string') checkRepository(name,allowRepository);
  const filled = [];
  let carriesPatch = false;
  if (inputs.some(namesWorkingTree)) {
    const [input] = inputs;
    if (inputs.length !== 1 || input.input_patch !== undefined || input.head_sha !== undefined && input.head_sha !== WORKING_TREE)
      throw notSent('working_tree_unavailable', 'Not sent. base "working-tree" goes with one repository input and no head_sha or input_patch of its own.');
    const { repo: _repo, ref: _ref, kind: _kind, ...rest } = input;
    const built = await workingTreeInput(repositoryAlias(input)?.github_repo ?? input.github_repo, wording(input), filled);
    carriesPatch = built.input_patch !== undefined;
    inputs = [{ ...rest, ...built }];
    // The diff's base is already a full commit, checked against the allowlist above.
    return { inputs, filled, ...(carriesPatch ? { excludeSensitive: true } : {}) };
  }
  const commit = async (repo, ref, label, input, inspect = true) => {
    if (fullShaAnyCase(ref)) return ref.toLowerCase();
    const notes = ref === undefined && inspect ? await lookBeforeDefault(repo, wording(input)) : null;
    const sha = await resolveRepositoryPin(repo,ref,{resolve,allowRepository});
    if (notes) filled.push(...await notes(sha));
    filled.push(`${label}: ${ref ?? 'default branch'} -> ${sha}`);
    return sha;
  };
  const out = await Promise.all(inputs.map(async input => {
    const alias = repositoryAlias(input);
    if (alias) return { github_repo: alias.github_repo, base_sha: await commit(alias.github_repo, alias.ref, `inputs: ${alias.github_repo} ref`, input), ...namedBranch(alias.ref) };
    if (!input || typeof input.github_repo !== 'string') return input;
    // A pin that is not a string is passed on unchanged for the bridge to refuse; one already in final form is kept as is.
    if ((input.base_sha !== undefined && typeof input.base_sha !== 'string') || (input.head_sha !== undefined && typeof input.head_sha !== 'string')) return input;
    if (isCommitSha(input.base_sha) && (input.head_sha === undefined || isCommitSha(input.head_sha))) return input;
    const base = await commit(input.github_repo, input.base_sha, 'base_sha', input, input.head_sha === undefined && input.input_patch === undefined);
    const named = input.base_ref === undefined ? namedBranch(input.base_sha) : {};
    // A head equal to the old ref named the same commit.
    const head = typeof input.head_sha !== 'string' ? undefined : input.head_sha === input.base_sha ? base : await commit(input.github_repo, input.head_sha, 'head_sha', input);
    return { ...input, ...named, base_sha: base, ...(head !== undefined ? { head_sha: head } : {}) };
  }));
  return { inputs: out, filled };
}

// Returns {args, filled}. args is a new object; filled names each default used.
// Mirrors the bridge's rule for a read-only job with no scope_paths (src/submission-policy.mjs omittedPinnedReadScope).
function bridgeWidensReadOnly(a) {
  const inputs = Array.isArray(a.inputs) ? a.inputs : [];
  return a.execution_scope === 'read-only' && a.read_paths === undefined && a.read_list === undefined && a.scope_text === undefined &&
    a.protocol === undefined && !(Array.isArray(a.output_paths) && a.output_paths.length) && inputs.length <= 1 && inputs[0]?.input_patch === undefined;
}
export async function completeRequest(args, { resolve, resolveChange=resolveGithubPullRequestChange, allowRepository=requesterRepositoryAllowance(), correction = false, ...local } = {}) {
  const filled = [];
  local.change = args.assignment?.execution_scope === 'implementation';
  const context = requesterContext(local);
  let excludeSensitive = false;
  const out = { ...args, assignment: args.assignment === undefined ? undefined : { ...args.assignment } };
  if (out.repo !== undefined) checkRepository(out.repo,allowRepository);
  for (const name of (Array.isArray(out.assignment?.inputs)?out.assignment.inputs.map(inputRepo):[]))
    if(typeof name==='string') checkRepository(name,allowRepository);
  const given = out.assignment?.inputs;
  // The working tree travels as a diff on one typed input, so the plain form becomes that input first.
  let plain = false;
  if (out.repo !== undefined && out.base === WORKING_TREE && (given === undefined || Array.isArray(given) && !given.length)) {
    out.assignment = { ...out.assignment, inputs: [{ github_repo: out.repo, base_sha: WORKING_TREE, ...(out.base_ref !== undefined ? { base_ref: out.base_ref } : {}) }] };
    delete out.repo; delete out.base; delete out.base_ref;
    plain = true;
  }
  // A read-only job for a pull request is about its change, so it gets the merge base and the head. A build starts at the head.
  let withoutChange = '';
  if (out.repo !== undefined && /^#[1-9]\d{0,8}$/.test(out.base ?? '') && out.assignment?.execution_scope === 'read-only' && (given === undefined || Array.isArray(given) && !given.length)) {
    const change = await resolveChange(out.repo, out.base);
    if (change) {
      checkRepository(out.repo, allowRepository);
      filled.push(`base: ${out.base} -> its change, ${count(change.files, 'file')} (${change.base_sha} to ${change.head_sha})`);
      out.assignment.inputs = [{ github_repo: out.repo, base_sha: change.base_sha, head_sha: change.head_sha, ...(out.base_ref !== undefined ? { base_ref: out.base_ref } : {}) }];
      delete out.repo; delete out.base; delete out.base_ref;
      plain = true;
    } else withoutChange = '. Dalan could not find out what the pull request changes, so the worker gets only its finished files; to send the change, give base_sha and head_sha in inputs';
  }
  if (out.repo !== undefined && !fullShaAnyCase(out.base)) {
    const ref = out.base;
    const notes = ref === undefined ? await lookBeforeDefault(out.repo, context) : null;
    out.base = await resolveRepositoryPin(out.repo,ref,{resolve,allowRepository});
    if (notes) filled.push(...await notes(out.base));
    // An explicit target branch (base_ref) is the requester's selection and wins over the branch the work starts from.
    if (out.base_ref === undefined) Object.assign(out, namedBranch(ref));
    filled.push(`base: ${ref === undefined ? 'default branch' : ref} -> ${out.base}${withoutChange}`);
  } else if (out.repo !== undefined) out.base = out.base.toLowerCase();
  const a = out.assignment;
  if (a && Array.isArray(a.inputs)) {
    const pinned = await pinRepositoryInputs(a.inputs, { resolve, allowRepository, plain, ...local });
    a.inputs = pinned.inputs;
    excludeSensitive = pinned.excludeSensitive === true;
    filled.push(...pinned.filled);
  }
  const pinned = out.repo !== undefined || (Array.isArray(a?.inputs) && a.inputs.some(input => input?.github_repo));
  // An offer that carries a selected local file keeps its explicit writable-scope rule.
  const attached = out.local_context_file !== undefined || out.require_local_context === true;
  // A build gets the whole repository; its secret files are withheld by the bridge. A read-only job leaves scope_paths out,
  // which the bridge reads as the whole repository minus secret files: an explicit "." would instead refuse any repository
  // that holds one (one .env is enough), as plain `dalan submit` does for the same shape.
  // Only the plain read-only shape the bridge widens itself loses scope_paths; any other read-only job (read lists, a protocol,
  // outputs, a patch, several inputs) keeps the explicit "." it always got. A scope_paths that is not a list is left for the bridge to refuse.
  // A correction that names no paths has those of the job it corrects; the bridge knows them and fills them in.
  if (a && correction) { if (Array.isArray(a.scope_paths) && !a.scope_paths.length) delete a.scope_paths; }
  else if (a && pinned && !attached && (a.scope_paths === undefined || Array.isArray(a.scope_paths) && !a.scope_paths.length)) {
    if (bridgeWidensReadOnly(a)) delete a.scope_paths;
    else a.scope_paths = ['.'];
    filled.push('scope_paths: whole repository (secret files stay withheld)');
  }
  return { args: out, filled, ...(excludeSensitive ? { excludeSensitive } : {}) };
}
