// Fill in what a plain request leaves out, on the requester side, before any
// bridge check runs: the full commit for a named repository, the whole
// repository as scope, and host execution so a build's own tests run. Every
// filled field is reported back to the caller; nothing here grants authority,
// and the bridge still applies its own repository, scope and worker checks.
import { execFile } from 'node:child_process';
import { isCommitSha } from './assignment-input.mjs';
import { validPrBase } from './publication-binding.mjs';

// A full SHA in either case; the caller lowercases it to the one form the bridge accepts (isCommitSha).
const fullShaAnyCase = value => typeof value === 'string' && isCommitSha(value.toLowerCase());
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const REF = /^(?:#\d{1,9}|[A-Za-z0-9][A-Za-z0-9._/-]{0,199})$/;

function run(file, args, timeout = 20000) {
  return new Promise(resolve => {
    execFile(file, args, { timeout, encoding: 'utf8', maxBuffer: 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout) => resolve(error ? null : String(stdout)));
  });
}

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


// Resolve a branch, tag, short SHA or the default branch (ref undefined) to the
// full pushed commit SHA. GitHub's API resolves all of these; plain git can
// resolve only names, so it is the fallback for hosts without the gh CLI.
export async function resolveGithubCommit(repo, ref) {
  if (!REPO.test(repo ?? '')) throw Object.assign(new Error('repository must be owner/name'), { code: 'invalid_repo' });
  if (ref !== undefined && !REF.test(ref)) throw Object.assign(new Error('base must be a commit SHA or branch name'), { code: 'invalid_base' });
  // Hermetic tests set this so no network lookup is attempted.
  if (process.env.DALAN_TEST_NO_GITHUB === '1') throw Object.assign(new Error(`could not resolve ${ref ?? 'the default branch'} of ${repo} to a pushed commit`), { code: 'base_unresolved' });
  // A PR name (short or full) denotes its current head, never its merge ref.
  const pr = /^(?:#|pull\/)(\d{1,9})$/.exec(ref ?? '')?.[1] ??
    /^refs\/pull\/(\d{1,9})\/head$/.exec(ref ?? '')?.[1];
  const viaApi = await run('gh', pr ? ['api', `repos/${repo}/pulls/${pr}`, '--jq', '.head.sha'] : ['api', `repos/${repo}/commits/${ref ?? 'HEAD'}`, '--jq', '.sha']);
  const sha = viaApi?.trim();
  if (fullShaAnyCase(sha)) return sha.toLowerCase();
  const targets = gitFallbackTargets(ref, pr);
  if (targets) {
    const { head, tag } = targets;
    const patterns = [head, tag, tag && `${tag}^{}`].filter(Boolean);
    const remote = await run('git', ['ls-remote', `https://github.com/${repo}.git`, ...patterns]);
    const found = exactGitRef(remote, targets);
    if (found !== null) return found;
  }
  throw Object.assign(new Error(`could not resolve ${ref ?? 'the default branch'} of ${repo} to a pushed commit`), { code: 'base_unresolved' });
}

// The repository's default branch name and the commit it names now, in one lookup: GitHub's API returns both together, and the
// git fallback reads both from one ls-remote --symref. Used only at submit, when the requester named no base branch, so the name is
// frozen with the job and publication has a base fixed at admission (M-509). Publication itself never reads it (v3:577, M-048).
// Throws (code base_unresolved) when either part is unknown.
export async function resolveGithubDefaultBranch(repo) {
  if (!REPO.test(repo ?? '')) throw Object.assign(new Error('repository must be owner/name'), { code: 'invalid_repo' });
  const unresolved = () => Object.assign(new Error(`could not read the default branch of ${repo}`), { code: 'base_unresolved' });
  // Hermetic tests set either variable: the shared test environment sets DALAN_TEST_NO_DEFAULT_BRANCH, because fixture jobs name
  // made-up repositories by commit and must not each wait on GitHub (scripts/test-runner-env.mjs).
  if (process.env.DALAN_TEST_NO_GITHUB === '1' || process.env.DALAN_TEST_NO_DEFAULT_BRANCH === '1') throw unresolved();
  const [owner, name] = repo.split('/');
  const pair = (branch, sha) => validPrBase(branch) && fullShaAnyCase(sha) ? { branch, sha: sha.toLowerCase() } : null;
  const viaApi = await run('gh', ['api', 'graphql', '-f', `owner=${owner}`, '-f', `name=${name}`,
    '-f', 'query=query($owner:String!,$name:String!){repository(owner:$owner,name:$name){defaultBranchRef{name target{oid}}}}',
    '--jq', '.data.repository.defaultBranchRef | "\\(.name) \\(.target.oid)"'], 10000);
  const api = /^(\S+) (\S+)\s*$/.exec(viaApi ?? '');
  const fromApi = api && pair(api[1], api[2]);
  if (fromApi) return fromApi;
  const remote = await run('git', ['ls-remote', '--symref', `https://github.com/${repo}.git`, 'HEAD'], 10000);
  const symref = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(remote ?? '')?.[1];
  const shaRow = /^([a-f0-9]{40})\tHEAD$/im.exec(remote ?? '')?.[1];
  const fromGit = symref && shaRow && pair(symref, shaRow);
  if (fromGit) return fromGit;
  throw unresolved();
}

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
// M-509: a job that can publish (an implementation job) and names no base branch, either because it names no revision (the default
// branch) or because it names a commit, gets the default branch's name frozen as its base at submit. The fill is reported back like
// every other default, so the requester sees the selected target; publication then checks that the commit is on that branch.
// A pull request, a tag or a full ref is not filled: it names a revision whose branch is not the default one. When the default
// branch cannot be read the job is sent without a base, and publishing it refuses publication_binding_unavailable, as before.
const namesDefault = ref => ref === undefined || ref === 'HEAD';
const namesCommit = ref => typeof ref === 'string' && /^[a-f0-9]{4,40}$/i.test(ref);
// One pinning context per request: the commit resolver, the default-branch lookup (read at most once per repository) and the fills.
// A caller that brings its own commit resolver (a test) brings its own default-branch lookup too, or none (null): nothing then
// reaches GitHub behind its back.
function pinner({ resolve = resolveGithubCommit, defaultBranch = resolve === resolveGithubCommit ? resolveGithubDefaultBranch : null, nameDefault = false } = {}) {
  const filled = [], defaults = new Map();
  const defaultOf = repo => {
    if (!defaultBranch) return null;
    if (!defaults.has(repo)) defaults.set(repo, Promise.resolve().then(() => defaultBranch(repo))
      .then(found => validPrBase(found?.branch) && fullShaAnyCase(found?.sha) ? { branch: found.branch, sha: found.sha.toLowerCase() } : null, () => null));
    return defaults.get(repo);
  };
  // {sha, base_ref?} for ref of repo. `named` is the base_ref the requester sent, if any.
  const pin = async (repo, ref, label, named) => {
    const found = nameDefault && named === undefined && (namesDefault(ref) || namesCommit(ref)) ? await defaultOf(repo) : null;
    let sha;
    if (fullShaAnyCase(ref)) sha = ref.toLowerCase();
    else {
      sha = namesDefault(ref) && found ? found.sha : await resolve(repo, ref);
      filled.push(`${label}: ${ref ?? 'default branch'} -> ${sha}`);
    }
    if (found) filled.push(`base_ref: ${repo} default branch -> ${found.branch} (the pull request base)`);
    return { sha, ...(named !== undefined ? {} : found ? { base_ref: found.branch } : namedBranch(ref)) };
  };
  return { pin, filled };
}
async function pinInputs(inputs, { pin }) {
  return Promise.all(inputs.map(async input => {
    const alias = repositoryAlias(input);
    if (alias) {
      const { sha, ...named } = await pin(alias.github_repo, alias.ref, `inputs: ${alias.github_repo} ref`);
      return { github_repo: alias.github_repo, base_sha: sha, ...named };
    }
    if (!input || typeof input.github_repo !== 'string') return input;
    // A pin that is not a string is passed on unchanged for the bridge to refuse.
    if ((input.base_sha !== undefined && typeof input.base_sha !== 'string') || (input.head_sha !== undefined && typeof input.head_sha !== 'string')) return input;
    const { sha: base, ...named } = await pin(input.github_repo, input.base_sha, 'base_sha', input.base_ref);
    // A head equal to the old ref named the same commit.
    const head = typeof input.head_sha !== 'string' ? undefined : input.head_sha === input.base_sha ? base
      : (await pin(input.github_repo, input.head_sha, 'head_sha', null)).sha;
    // A pin already in final form with nothing to add is kept as is.
    if (base === input.base_sha && head === input.head_sha && !Object.keys(named).length) return input;
    return { ...input, ...named, base_sha: base, ...(head !== undefined ? { head_sha: head } : {}) };
  }));
}
// `nameDefault` (M-509): fill the default branch's name as base_ref for a commit or default-branch pin that names no branch. Callers set
// it for implementation jobs, the only jobs that publish.
export async function pinRepositoryInputs(inputs, options = {}) {
  const context = pinner(options);
  const out = await pinInputs(inputs, context);
  return { inputs: out, filled: context.filled };
}

// Returns {args, filled}. args is a new object; filled names each default used.
// Mirrors the bridge's rule for a read-only job with no scope_paths (src/submission-policy.mjs omittedPinnedReadScope).
function bridgeWidensReadOnly(a) {
  const inputs = Array.isArray(a.inputs) ? a.inputs : [];
  return a.execution_scope === 'read-only' && a.read_paths === undefined && a.read_list === undefined && a.scope_text === undefined &&
    a.protocol === undefined && !(Array.isArray(a.output_paths) && a.output_paths.length) && inputs.length <= 1 && inputs[0]?.input_patch === undefined;
}
// Options: resolve (commit resolver) and defaultBranch (default-branch lookup), as for pinRepositoryInputs. Only an implementation job
// gets the default branch's name filled as its base (M-509).
export async function completeRequest(args, options = {}) {
  const out = { ...args, assignment: args.assignment === undefined ? undefined : { ...args.assignment } };
  const a = out.assignment;
  const context = pinner({ ...options, nameDefault: a?.execution_scope === 'implementation' });
  const { filled } = context;
  if (out.repo !== undefined) {
    const { sha, ...named } = await context.pin(out.repo, out.base, 'base', out.base_ref);
    out.base = sha;
    Object.assign(out, named);
  }
  if (a && Array.isArray(a.inputs)) a.inputs = await pinInputs(a.inputs, context);
  const pinned = out.repo !== undefined || (Array.isArray(a?.inputs) && a.inputs.some(input => input?.github_repo));
  // An offer that carries a selected local file keeps its explicit writable-scope rule.
  const attached = out.local_context_file !== undefined || out.require_local_context === true;
  // A build gets the whole repository; its secret files are withheld by the bridge. A read-only job leaves scope_paths out,
  // which the bridge reads as the whole repository minus secret files: an explicit "." would instead refuse any repository
  // that holds one (an .env.example is enough), as plain `dalan submit` does for the same shape.
  // Only the plain read-only shape the bridge widens itself loses scope_paths; any other read-only job (read lists, a protocol,
  // outputs, a patch, several inputs) keeps the explicit "." it always got. A scope_paths that is not a list is left for the bridge to refuse.
  if (a && pinned && !attached && (a.scope_paths === undefined || Array.isArray(a.scope_paths) && !a.scope_paths.length)) {
    if (bridgeWidensReadOnly(a)) delete a.scope_paths;
    else a.scope_paths = ['.'];
    filled.push('scope_paths: whole repository (secret files stay withheld)');
  }
  if (a && pinned && a.execution_scope === 'implementation' && out.execution === undefined) {
    out.execution = 'host';
    filled.push('execution: host (the bridge runs the change\'s tests before the result returns)');
  }
  return { args: out, filled };
}
