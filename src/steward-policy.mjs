// The steward policy: one private file that says which repositories the steward publishes for and repairs.
// It follows the rules of materialize.json (regular file, owned by this user, mode 0600, no symlink, small), because it also
// decides where finished work is pushed. A refusal names the field and the fix.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BASE_ADVANCE, validPrBase } from './publication-binding.mjs';

export const MAX_POLICY_BYTES = 16 * 1024;
const repoName = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const workerName = /^[a-z][a-z0-9_-]{0,31}$/;
const excludePattern = /^[-\w*]{1,128}$/;
const executions = ['host', 'worker', 'none'];
const DEFAULT_MAX_OPEN = 5;

const refuse = (field, problem, fix) => Object.assign(new Error(`steward policy: ${field} ${problem}. Fix: ${fix}`), { local_code: 'steward_policy_invalid', field });
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
function onlyKeys(field, value, allowed) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw refuse(`${field}.${key}`, 'is not a known key', `remove it; known keys are ${allowed.join(', ')}`);
}

// A request-ID glob: `*` matches any run of characters, everything else matches itself.
export const excludeMatcher = patterns => {
  const expressions = patterns.map(pattern => new RegExp('^' + pattern.split('*').map(part => part.replace(/[-\\^$.*+?()[\]{}|]/g, '\\$&')).join('.*') + '$'));
  return id => expressions.some(expression => expression.test(id));
};

export function validateStewardPolicy(parsed) {
  if (!isObject(parsed)) throw refuse('the file', 'must be one JSON object', 'start from the example in docs/features/steward.md');
  onlyKeys('policy', parsed, ['schema_version', 'publish_since', 'repos']);
  if (parsed.schema_version !== 1) throw refuse('schema_version', 'must be 1', 'set "schema_version": 1');
  const since = parsed.publish_since;
  if (typeof since !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(since) || Number.isNaN(Date.parse(since))) {
    throw refuse('publish_since', 'must be an ISO-8601 time with a zone', 'write it like "2026-12-14T00:00:00Z"; only jobs finished after it are published');
  }
  if (!isObject(parsed.repos) || !Object.keys(parsed.repos).length) throw refuse('repos', 'must list at least one repository', 'add "OWNER/REPO": { "clone": "/absolute/path", "publish": true }');
  const repos = {};
  for (const [name, entry] of Object.entries(parsed.repos)) {
    const at = `repos.${name}`;
    if (!repoName.test(name)) throw refuse(at, 'is not a repository name', 'use the form OWNER/REPO');
    if (!isObject(entry)) throw refuse(at, 'must be an object', 'give it "clone" and "publish"');
    onlyKeys(at, entry, ['clone', 'publish', 'decide_merged', 'pr_base', 'base_advance', 'exclude', 'repair', 'auto_draft']);
    if (typeof entry.clone !== 'string' || !path.isAbsolute(entry.clone) || entry.clone.includes('\0') || path.resolve(entry.clone) !== entry.clone) {
      throw refuse(`${at}.clone`, 'must be an absolute path to a clone of this repository', 'write the full path, for example "/home/me/code/repo"');
    }
    if (typeof entry.publish !== 'boolean') throw refuse(`${at}.publish`, 'must be true or false', 'set "publish": true to publish finished patches, or false to leave them');
    if (entry.decide_merged !== undefined && typeof entry.decide_merged !== 'boolean') throw refuse(`${at}.decide_merged`, 'must be true or false', 'remove it (default true) or set a boolean');
    if (entry.pr_base !== undefined && !validPrBase(entry.pr_base)) throw refuse(`${at}.pr_base`, 'must be one branch name', 'write the branch the pull requests must target, for example "main"');
    if (entry.base_advance !== undefined && !BASE_ADVANCE.includes(entry.base_advance)) {
      throw refuse(`${at}.base_advance`, `must be one of ${BASE_ADVANCE.join(', ')}`, 'remove it (default allow_same_ref: publish the original verified commit, with a note that the base advanced), write "archive_only" to publish it as a branch only, recorded stale, or write "refuse" to publish nothing once the base moved');
    }
    if (entry.exclude !== undefined) {
      if (!Array.isArray(entry.exclude) || entry.exclude.length > 64 || entry.exclude.some(item => typeof item !== 'string' || !excludePattern.test(item))) {
        throw refuse(`${at}.exclude`, 'must be a list of up to 64 request-ID patterns of 1 to 128 letters, digits, - _ or *', 'write patterns like "draft-notes-*"');
      }
    }
    let autoDraft;
    if (entry.auto_draft !== undefined) {
      const field = `${at}.auto_draft`;
      if (!isObject(entry.auto_draft)) throw refuse(field, 'must be an object', 'write "auto_draft": { "branches": ["main"], "max_open": 5 }, or remove it so that a job that asks for no draft stays a patch');
      onlyKeys(field, entry.auto_draft, ['branches', 'max_open', 'trusted_workers']);
      const { branches, max_open: maxOpen = DEFAULT_MAX_OPEN, trusted_workers: trusted } = entry.auto_draft;
      if (!Array.isArray(branches) || !branches.length || branches.length > 16 || !branches.every(validPrBase) || new Set(branches).size !== branches.length)
        throw refuse(`${field}.branches`, 'must list 1 to 16 different branch names', 'name each branch these drafts may target, for example ["main"]; the first one is used for a job that names none');
      if (!Number.isInteger(maxOpen) || maxOpen < 1 || maxOpen > 50) throw refuse(`${field}.max_open`, 'must be a whole number from 1 to 50', `write how many of these drafts may be open at one time, or remove it (default ${DEFAULT_MAX_OPEN})`);
      if (trusted !== undefined && (!Array.isArray(trusted) || !trusted.length || trusted.length > 16 || !trusted.every(name => typeof name === 'string' && workerName.test(name)) || new Set(trusted).size !== trusted.length))
        throw refuse(`${field}.trusted_workers`, 'must list 1 to 16 different worker names', 'use names from `dalan status`, for example ["builder"], or remove it so that only a result that passed your check becomes a draft');
      if (entry.publish !== true) throw refuse(field, 'needs "publish": true', 'set "publish": true for this repository, or remove auto_draft');
      autoDraft = { branches: [...branches], max_open: maxOpen, ...(trusted ? { trusted_workers: [...trusted] } : {}) };
    }
    let repair;
    if (entry.repair !== undefined) {
      const field = `${at}.repair`;
      if (!isObject(entry.repair)) throw refuse(field, 'must be an object', 'give it "worker", "execution" and "max_fix_attempts"');
      onlyKeys(field, entry.repair, ['worker', 'execution', 'max_fix_attempts']);
      const { worker, execution, max_fix_attempts: attempts } = entry.repair;
      if (typeof worker !== 'string' || !workerName.test(worker)) throw refuse(`${field}.worker`, 'must be a worker name', 'use a name from `dalan status`, lowercase letters, digits, - or _');
      if (!executions.includes(execution)) throw refuse(`${field}.execution`, `must be one of ${executions.join(', ')}`, 'use "host" to run checks on this computer, "worker" for the worker\'s own, or "none"');
      if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10) throw refuse(`${field}.max_fix_attempts`, 'must be a whole number from 1 to 10', 'write the most fix jobs one pull request may use, for example 3');
      repair = { worker, execution, max_fix_attempts: attempts };
    }
    repos[name] = { clone: entry.clone, publish: entry.publish, decide_merged: entry.decide_merged ?? true,
      ...(entry.pr_base !== undefined ? { pr_base: entry.pr_base } : {}), ...(entry.base_advance !== undefined ? { base_advance: entry.base_advance } : {}), exclude: entry.exclude ?? [], ...(repair ? { repair } : {}), ...(autoDraft ? { auto_draft: autoDraft } : {}) };
  }
  return { schema_version: 1, publish_since: since, repos };
}

// null when the file is absent. Like readMaterializeGrant, it opens without following a symlink and checks the open file.
export function loadStewardPolicy(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw refuse('the file', 'cannot be opened safely (is it a symlink?)', `replace ${file} with a regular file you own`);
  }
  try {
    const state = fs.fstatSync(fd);
    if (!state.isFile() || typeof process.getuid !== 'function' || state.uid !== process.getuid() || (state.mode & 0o7777) !== 0o600) {
      throw refuse('the file', 'must be a regular file owned by you with mode 0600', `run: chmod 600 ${file}`);
    }
    if (state.size > MAX_POLICY_BYTES) throw refuse('the file', `is larger than ${MAX_POLICY_BYTES} bytes`, 'keep only the repositories the steward serves');
    const bytes = fs.readFileSync(fd);
    let parsed;
    try { parsed = JSON.parse(bytes.toString('utf8')); }
    catch { throw refuse('the file', 'is not valid JSON', 'correct the JSON; start from the example in docs/features/steward.md'); }
    return { ...validateStewardPolicy(parsed), policy_sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally { fs.closeSync(fd); }
}

export const repoPolicy = (policy, repo) => {
  const key = Object.keys(policy.repos).find(name => name.toLowerCase() === String(repo).toLowerCase());
  return key ? { name: key, ...policy.repos[key] } : null;
};

// The owner's per-repository choice for a base that moved, read from steward.json; absent means no choice. Read once, at admission,
// and frozen with the job: a later edit of the file never changes a job already admitted (W3-37).
export const baseAdvanceOf = policy => repo => (policy ? repoPolicy(policy, repo)?.base_advance : undefined);
// The owner's enrolled target branch for one repository (pr_base), read at admission so a job that must be published and names no
// branch of its own is admitted only when the owner has bound one (v3:577, M-509). Publication still reads pr_base itself.
export const prBaseOf = policy => repo => (policy ? repoPolicy(policy, repo)?.pr_base : undefined);
// The branches for which the owner lets Dalan open a draft for a job that said nothing about publication, or null: none.
// `trusted_workers`: whose results need no pass of the owner's check for it, and who opens that draft itself. Absent: nobody.
// Read at admission and again before every write, so taking the key out stops the next write (publication-proof.mjs).
export const autoDraftOf = policy => (repo, requestId) => {
  const entry = policy ? repoPolicy(policy, repo) : null;
  if (!entry?.publish || !entry.auto_draft || excludeMatcher(entry.exclude)(requestId)) return null;
  return entry.auto_draft;
};
// Whether the owner trusts this worker in at least one repository: what the approval of its connection has to say.
export const trustsWorkerAnywhere = (policy, worker) => Object.values(policy?.repos ?? {}).some(entry => entry.publish && entry.auto_draft?.trusted_workers?.includes(worker));
