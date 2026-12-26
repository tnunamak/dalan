import { gitEnv } from './git-env.mjs';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { assignmentInput, mirrorPath, checkSpecsAt, prepareGithubRepo, ownerChecks } from './projects.mjs';
import { hostCheckIds, hostCheckPairAllowed } from './host-check-allowlist.mjs';
import { hostCheckAuthorization, hostCheckRefusal, narrowScope, ownerWidensBuildReads } from './host-execution-policy.mjs';

// The check sandbox ro-binds the host /usr and puts /usr/bin on PATH, so presence in /usr/bin on the host is the honest signal.
const sandboxBinDirs = ['/usr/bin'];
const lockfileNames = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'uv.lock', 'poetry.lock', 'Cargo.lock', 'go.sum'];

const testDir = /(?:^|\/)(?:test|tests|__tests__|spec)(?:\/|$)/;
const testFile = /\.(?:test|spec)\.[^/]+$|_test\.[^/]+$|(?:^|\/)test_[^/]+\.py$|^scripts\/[^/]*-(?:test|e2e)\.mjs$/;
const regressionAsk = /\bregression[- ]tests?\b/i;
const regressionNegated = /\b(?:no|not|without|never|don't|do not|skip)\b[^.\n;]{0,40}\bregression[- ]tests?\b/i;

const clean = p => p === './...' ? p : p.replace(/^\.\//, '').replace(/\/$/, '');

export const isConventionalTest = file => testDir.test(file) || testFile.test(file);

// A scope entry is a test path by convention, when it equals, contains or sits inside a path the check links to its tests,
// or when it is a directory whose tree at base_sha already holds a conventional test file (colocated tests: src/x.test.ts, pkg/x_test.go).
export function isTestScopePath(entry, linked = null, treeFiles = null) {
  const p = clean(entry);
  if (isConventionalTest(p)) return true;
  if (treeFiles && p !== './...') { const files = typeof treeFiles === 'function' ? treeFiles() : treeFiles; if (files.some(f => (p === '.' || p === '' || f.startsWith(`${p}/`)) && isConventionalTest(f))) return true; }
  // `./...` (Go) runs tests beside the code in every package, so any directory in scope can hold the new test.
  if ((linked || []).includes('./...') && !/\.[^/]+$/.test(p.split('/').pop())) return true;
  return (linked || []).map(clean).filter(l => l && !l.endsWith('...')).some(l => p === '.' || p === l || p.startsWith(`${l}/`) || l.startsWith(`${p}/`));
}

export function asksForRegressionTest(text) {
  return regressionAsk.test(text || '') && !regressionNegated.test(text || '');
}

// Returns null when fine, else the error message naming the rule.
export function regressionTestRule(assignment, linkedPaths = null, treeFiles = null) {
  if (assignment.execution_scope !== 'implementation' || !asksForRegressionTest(assignment.expected_output)) return null;
  const scope = assignment.scope_paths || [];
  if (scope.some(p => isTestScopePath(p, linkedPaths, treeFiles))) return null;
  return `regression_test_scope: expected_output asks for a regression test but no scope_paths entry is a test path (conventional test/, tests/, __tests__/, spec/, *.test.*, *.spec.*, *_test.*, test_*.py, scripts/*-test.mjs, scripts/*-e2e.mjs, a directory that already holds such a test${linkedPaths ? `, or linked test paths: ${linkedPaths.join(', ')}` : ''}); add the test file or its directory to scope_paths`;
}

const versionParts = v => v.split('.').map(n => Number.parseInt(n, 10) || 0);
export function versionAtLeast(have, need) {
  const a = versionParts(have), b = versionParts(need);
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return true;
}

function hostBinary(name, dirs) {
  return dirs.some(dir => { try { const f = `${dir}/${name}`; return fs.statSync(f).isFile() && (fs.accessSync(f, fs.constants.X_OK), true); } catch { return false; } });
}

// Every file path at the pinned commit; read only when a scope directory needs the colocated-test lookup.
function repoFiles(mirror, sha) {
  const r = spawnSync('git', ['-C', mirror, 'ls-tree', '-r', '-z', '--name-only', sha], { encoding: 'utf8', timeout: 10000, maxBuffer: 64 * 1024 * 1024, env: gitEnv() });
  if (r.error || r.status !== 0) throw new Error(`BLOCKED: cannot list files at ${sha.slice(0, 12)} for the regression-test rule`);
  return r.stdout.split('\0').filter(Boolean);
}

function inRepo(mirror, sha, file) {
  return spawnSync('git', ['-C', mirror, 'cat-file', '-e', `${sha}:${file}`], { timeout: 10000, env: gitEnv() }).status === 0;
}

// Static probe of one check's prerequisites. Returns {unmet: string[], skipped: [{what, reason}]}.
export function probePrerequisites(spec, { mirror, sha, binDirs = sandboxBinDirs, nodeVersion = process.versions.node }) {
  const unmet = [], skipped = [], p = spec.prerequisites;
  if (!p) skipped.push({ what: `prerequisites of ${spec.id}`, reason: spec.prerequisites_reason });
  else {
    for (const bin of p.binaries || []) if (!hostBinary(bin, binDirs)) unmet.push(`binary ${bin} not found in ${binDirs.join(':')}`);
    if (p.lockfile) {
      const wanted = p.lockfile === true ? lockfileNames : [p.lockfile];
      if (!wanted.some(f => inRepo(mirror, sha, f))) unmet.push(p.lockfile === true ? `no lockfile at ${sha.slice(0, 12)} (looked for ${wanted.join(', ')})` : `lockfile ${p.lockfile} missing at ${sha.slice(0, 12)}`);
    }
    if (p.runtime) {
      const [name, need] = p.runtime.split('>=');
      if (name === 'node') { if (!versionAtLeast(nodeVersion, need)) unmet.push(`runtime node ${nodeVersion} is older than required >=${need}`); }
      else skipped.push({ what: `runtime ${p.runtime}`, reason: 'host version probe exists for node only' });
    }
  }
  if (spec.readiness_argv) skipped.push({ what: `readiness_argv of ${spec.id}`, reason: 'declared but not run at admission: running a repository-declared command needs the sandboxed checkout, and it is unsafe on the host' });
  return { unmet, skipped };
}

const maxCheckObservations = 64;

// All reads for one job together may take this long: the service waits for them. Each read gets what the earlier ones left.
const pinnedReadMs = 5000;
function pinnedFileKind(mirror, sha, file, timeout = pinnedReadMs) {
  if (!mirror) return 'unknown';
  const read = spawnSync('git', ['--literal-pathspecs', '-C', mirror, 'ls-tree', '-z', '--full-tree', sha, '--', file],
    { encoding: 'utf8', timeout, maxBuffer: 1024 * 1024, env: gitEnv() });
  if (read.error || read.status !== 0) return 'unknown';
  if (!read.stdout) return 'absent';
  const entry = /^(10[0-7]{4}) blob [a-f0-9]{40,64}\t([^\0]+)\0$/u.exec(read.stdout);
  return entry && (entry[1] === '100644' || entry[1] === '100755') && entry[2] === file ? 'regular' : 'unknown';
}

function observedBinary(name, dirs) {
  let unknown = false;
  for (const dir of dirs) {
    const file = `${dir}/${name}`;
    try {
      // Resolve symlinks (merged /usr links /usr/bin into ../bin): stat follows the link,
      // so a linked executable is present and a broken link is absent (ENOENT below).
      const found = fs.statSync(file);
      if (!found.isFile()) continue;
      try { fs.accessSync(file, fs.constants.X_OK); return 'present'; }
      catch (error) { if (error.code !== 'EACCES') unknown = true; }
    } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') unknown = true; }
  }
  return unknown ? 'unknown' : 'absent';
}

/** Observation only. Read fixed host/pin metadata, never a repository-declared command. */
export function observeHostChecks(assignment, {
  input = assignment.inputs?.[0], execution = 'host', mirror, specs = {}, unobserved = null,
  binDirs = sandboxBinDirs, nodeVersion = process.versions.node,
  refuse = hostCheckRefusal, authorizeNamed = hostCheckAuthorization, readPinned = pinnedFileKind, preparedDefinitions, now = () => performance.now(),
} = {}) {
  const requested = (Array.isArray(assignment.checks) ? assignment.checks.slice(0, 8) : []).map((_, i) => `named/${i + 1}`);
  const ids = [...new Set([...requested, 'default', ...Object.keys(specs)])];
  const repo = input?.github_repo ?? null, sha = input?.base_sha ?? null;
  const wide = Array.isArray(assignment.scope_paths) && assignment.scope_paths.length > 0 &&
    (!narrowScope(assignment) || ownerWidensBuildReads(assignment)) &&
    !assignment.paged_read_scope && !assignment.filtered_host_read && !assignment.scope_excluded?.length;
  const pinned = new Map();
  let left = pinnedReadMs;
  const fileKind = file => {
    if (!pinned.has(file)) {
      if (pinned.size >= 16 || left < 1) return 'unknown';
      const started = now();
      pinned.set(file, readPinned(mirror, sha, file, Math.ceil(left)));
      left -= now() - started;
    }
    return pinned.get(file);
  };
  const observation = (id, status, reason) => ({ check_id: id, status, ...(reason ? { reason } : {}) });
  const checks = ids.slice(0, maxCheckObservations).map(id => {
    const unknown = reason => observation(id, 'not_observed', reason);
    if (execution === 'worker' || execution === 'none') return observation(id, 'host_unavailable', 'execution_mode');
    if (!wide) return unknown('scope_not_observed');
    if (unobserved) return unknown(unobserved);
    if (execution !== 'host' || !repo || typeof sha !== 'string' || !/^[a-f0-9]{40}$/u.test(sha)) return unknown('pin_not_observed');
    try {
      let spec = Object.hasOwn(specs, id) ? specs[id] : null;
      const named = requested.includes(id);
      if (named) {
        const permission = authorizeNamed(repo, id, null, assignment);
        if (permission.refusal) return unknown('host_policy_not_observed');
        spec = permission.spec;
      }
      if (!spec) return unknown('check_not_registered');
      if (refuse(assignment, repo, id, spec)) return unknown('host_policy_not_observed');
      // An owner who enabled the check approved its command and its setup command, so neither needs to be observed first.
      const enabled = spec.runs_by_default === true;
      if (spec.readiness_argv || spec.install_argv || spec.first_party_build || !enabled && (spec.setup || spec.companion)) return unknown('setup_not_observed');
      const p = spec.prerequisites ?? (enabled ? {} : null);
      if (!p) return unknown('prerequisites_not_declared');
      if (named) {
        const file = spec.test_paths?.[0];
        if (!file || fileKind(file) !== 'regular') return unknown('named_path_not_observed');
      }
      const facts = (p.binaries ?? []).map(name => observedBinary(name, binDirs));
      if (p.lockfile) {
        const files = (p.lockfile === true ? lockfileNames : [p.lockfile]).map(fileKind);
        facts.push(files.includes('regular') ? 'present' : files.every(kind => kind === 'absent') ? 'absent' : 'unknown');
      }
      if (p.runtime) {
        const [name, need] = p.runtime.split('>=');
        facts.push(name !== 'node' ? 'unknown' : versionAtLeast(nodeVersion, need) ? 'present' : 'absent');
      }
      if (facts.includes('absent')) return observation(id, 'prerequisite_absent');
      if (!facts.length && !enabled || facts.includes('unknown')) return unknown('prerequisite_not_observed');
      preparedDefinitions?.set(id,spec);
      return observation(id, 'prerequisites_observed');
    } catch { return unknown('observation_unavailable'); }
  });
  return { repository: repo, base_sha: sha, scope: wide ? 'repository_wide' : 'not_observed',
    execution, test_result: 'not_run', checks, omitted_checks: ids.length - checks.length };
}

/** The look at a registered check that did not come to an answer (a slow git, an unreadable folder): not a yes, and not a no either.
 * Returns why, or null when every look was answered. A thrown error counts only when it is about time or a fetch that is still going on. */
export function unfinishedLook({ observation, error } = {}) {
  if (error) return error.code === 'ETIMEDOUT' || /already in progress|timed out/.test(error.message ?? '') ? 'the repository could not be read in time' : null;
  return observation?.checks?.some(check => !check.check_id.startsWith('named/') &&
    ['prerequisite_not_observed', 'observation_unavailable'].includes(check.reason)) ? 'what the check needs could not be read' : null;
}

// A check that a job runs without naming it: the owner enabled it so, or its declared prerequisites can be looked up beforehand
// (observeHostChecks decides that for each job).
const startsByItself = spec => !(spec.readiness_argv || spec.install_argv || spec.first_party_build) &&
  (spec.runs_by_default === true || !!spec.prerequisites && !spec.setup && !spec.companion);

/** Why a code change that named no execution gets no run of an owner's check: one of UNTESTED_CAUSES. The first reason in the order
 * in which the owner would meet them. Null when the owner's settings cannot be read. */
export function untestedCause(assignment) {
  const repo = assignment?.inputs?.[0]?.github_repo;
  try {
    const defined = ownerChecks()?.[repo]?.checks ?? {};
    const checks = hostCheckIds(repo).filter(id => Object.hasOwn(defined, id)).map(id => [id, defined[id]]);
    if (!checks.length) return 'no_check';
    if (!checks.some(([, spec]) => startsByItself(spec))) return checks.some(([id]) => id === 'default') ? 'default_check_not_automatic' : 'no_automatic_check';
    if (hostCheckRefusal()) return 'host_checks_unavailable';
    if (narrowScope(assignment) && !ownerWidensBuildReads(assignment)) return 'part_of_repository';
    return assignment.scope_excluded?.length ? 'files_held_back' : 'check_not_ready';
  } catch { return null; }
}

/** The same as one sentence for the requester when the job is sent. Null when the owner set up no check, or when nothing the requester or the owner sets explains it. */
export function untestedCheckNote(assignment, cause = untestedCause(assignment)) {
  const repo = assignment?.inputs?.[0]?.github_repo;
  // Checks that a job must ask for by name do not make a job tested. Their names stay with the owner.
  if (cause === 'no_automatic_check') return `This job is untested: ${repo} has checks, but none that a job runs by itself. The owner can add one with \`dalan checks enable ${repo}\`. After that, a change sent under a new request ID can be tested.`;
  const why = cause === 'default_check_not_automatic' ? `the check for ${repo} was enabled before jobs ran checks by themselves. The owner can run \`dalan checks enable ${repo}\` again (with the same options) to turn that on`
    : cause === 'host_checks_unavailable' ? `host checks do not work on the bridge computer now. The owner can run \`dalan doctor\` there`
    : cause === 'part_of_repository' ? "scope_paths names only part of the repository, and a check reads all of it. Use scope_paths [\".\"]"
    : null;
  return why && `This job is untested: ${why}. For a tested change, send it under a new request ID, or ask for --execution host.`;
}

function withBlockedObservation(message, assignment, options) {
  return Object.assign(new Error(message), { host_check_observation: observeHostChecks(assignment, options) });
}

// Admission gate for a new implementation assignment. Metadata comes from the pinned base_sha, the same way availableChecksFor reads it.
// Only the default check blocks; unmet prerequisites of other checks come back as warnings.
// The host-prerequisite probes (binaries in /usr/bin, lockfile, runtime) exist because the bridge runs the check. With execution
// none or worker nobody on this host runs it, so those probes do not apply and an unreadable check file does not block the job.
export function admitImplementation(assignment, options = {}) {
  if (assignment.execution_scope !== 'implementation') return null;
  const { execution = 'host', worker, ...probeOptions } = options;
  // A tested build needs the whole repository: refuse it at submit instead of running it with every check turned off,
  // unless the owner lets this repository's checks read past a build's scope.
  if (execution === 'host' && narrowScope(assignment) && !ownerWidensBuildReads(assignment)) {
    const paths = assignment.scope_paths.slice(0, 3);
    const omitted = assignment.scope_paths.length - paths.length;
    const scope = paths.join(', ') + (omitted > 0 ? `; ${omitted} more` : '');
    throw withBlockedObservation(`BLOCKED: no check can run: scope_paths (${scope}) hides the rest of the repository, and the owner has not let this repository's checks read past a build's scope (check_read_scope "repository")`, assignment, { execution });
  }
  const input = assignmentInput(assignment);
  const cachedMirror = mirrorPath(input.github_repo,{worker});
  const prepared = !fs.existsSync(cachedMirror);
  const mirror = prepared ? prepareGithubRepo(input,{worker}) : cachedMirror;
  let specs;
  const invalidOwnerChecks = new Map();
  try { specs = checkSpecsAt(input.github_repo, mirror, input.base_sha, invalidOwnerChecks); }
  catch (error) {
    if (execution === 'host') throw withBlockedObservation(`BLOCKED: check metadata unreadable at ${input.base_sha.slice(0, 12)}: ${error.message}`,
      assignment, { input, execution, unobserved: 'check_metadata_unreadable' });
    specs = {};
  }
  const observationOptions = { input, execution, mirror, specs, binDirs: probeOptions.binDirs, nodeVersion: probeOptions.nodeVersion,
    unobserved: prepared ? 'checkout_prepared_not_observed' : null, preparedDefinitions:probeOptions.preparedDefinitions };
  const withObservation = result => ({ ...result, host_check_observation: observeHostChecks(assignment, observationOptions) });
  let tree = null;
  const treeFiles = () => tree ??= repoFiles(mirror, input.base_sha);
  const rule = regressionTestRule(assignment, specs.default?.test_paths ?? null, treeFiles);
  if (rule) throw new Error(rule);
  if (execution !== 'host') return withObservation({ probed: [], warnings: [], skipped: [{ what: 'host check prerequisites', reason: `execution=${execution}: the bridge host runs no check for this job` }] });
  const defaultRefusal = hostCheckAuthorization(input.github_repo, 'default').refusal;
  const invalidDefault = invalidOwnerChecks.get('default');
  if (invalidDefault && (defaultRefusal?.startsWith('owner_check_invalid:') || assignment.checks?.length))
    throw withBlockedObservation(`BLOCKED: ${invalidDefault.reason}`, assignment, { ...observationOptions, unobserved: 'invalid_check_metadata' });
  const blocking = [], warnings = [...invalidOwnerChecks.values()].map(entry => entry.reason), skipped = [], probed = [];
  const defaultRunnable = !defaultRefusal;
  for (const [id, spec] of Object.entries(specs)) {
    const result = probePrerequisites(spec, { mirror, sha: input.base_sha, ...probeOptions });
    probed.push(id);
    skipped.push(...result.skipped);
    for (const item of result.unmet) (id === 'default' && defaultRunnable ? blocking : warnings).push(`${id}: ${item}`);
  }
  if (blocking.length) throw withBlockedObservation(`BLOCKED: check prerequisites unmet: ${blocking.join('; ')}`, assignment, observationOptions);
  return withObservation({ probed, warnings, skipped });
}
