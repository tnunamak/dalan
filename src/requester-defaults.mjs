// Fill in what a plain request leaves out, on the requester side, before any
// bridge check runs: the full commit for a named repository, the whole
// repository as scope, and host execution so a build's own tests run. Every
// filled field is reported back to the caller; nothing here grants authority,
// and the bridge still applies its own repository, scope and worker checks.
import { execFile } from 'node:child_process';
import { requesterRepositoryAllowance } from './requester-repo-policy.mjs';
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
export async function pinRepositoryInputs(inputs, { resolve, allowRepository } = {}) {
  for (const name of inputs.map(inputRepo)) if(typeof name==='string') checkRepository(name,allowRepository);
  const filled = [];
  const commit = async (repo, ref, label) => {
    if (fullShaAnyCase(ref)) return ref.toLowerCase();
    const sha = await resolveRepositoryPin(repo,ref,{resolve,allowRepository});
    filled.push(`${label}: ${ref ?? 'default branch'} -> ${sha}`);
    return sha;
  };
  const out = await Promise.all(inputs.map(async input => {
    const alias = repositoryAlias(input);
    if (alias) return { github_repo: alias.github_repo, base_sha: await commit(alias.github_repo, alias.ref, `inputs: ${alias.github_repo} ref`), ...namedBranch(alias.ref) };
    if (!input || typeof input.github_repo !== 'string') return input;
    // A pin that is not a string is passed on unchanged for the bridge to refuse; one already in final form is kept as is.
    if ((input.base_sha !== undefined && typeof input.base_sha !== 'string') || (input.head_sha !== undefined && typeof input.head_sha !== 'string')) return input;
    if (isCommitSha(input.base_sha) && (input.head_sha === undefined || isCommitSha(input.head_sha))) return input;
    const base = await commit(input.github_repo, input.base_sha, 'base_sha');
    const named = input.base_ref === undefined ? namedBranch(input.base_sha) : {};
    // A head equal to the old ref named the same commit.
    const head = typeof input.head_sha !== 'string' ? undefined : input.head_sha === input.base_sha ? base : await commit(input.github_repo, input.head_sha, 'head_sha');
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
export async function completeRequest(args, { resolve, allowRepository=requesterRepositoryAllowance() } = {}) {
  const filled = [];
  const out = { ...args, assignment: args.assignment === undefined ? undefined : { ...args.assignment } };
  if (out.repo !== undefined) checkRepository(out.repo,allowRepository);
  for (const name of (Array.isArray(out.assignment?.inputs)?out.assignment.inputs.map(inputRepo):[]))
    if(typeof name==='string') checkRepository(name,allowRepository);
  if (out.repo !== undefined && !fullShaAnyCase(out.base)) {
    const ref = out.base;
    out.base = await resolveRepositoryPin(out.repo,ref,{resolve,allowRepository});
    // An explicit target branch (base_ref) is the requester's selection and wins over the branch the work starts from.
    if (out.base_ref === undefined) Object.assign(out, namedBranch(ref));
    filled.push(`base: ${ref === undefined ? 'default branch' : ref} -> ${out.base}`);
  } else if (out.repo !== undefined) out.base = out.base.toLowerCase();
  const a = out.assignment;
  if (a && Array.isArray(a.inputs)) {
    const pinned = await pinRepositoryInputs(a.inputs, { resolve, allowRepository });
    a.inputs = pinned.inputs;
    filled.push(...pinned.filled);
  }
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
