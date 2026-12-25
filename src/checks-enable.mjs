// `dalan checks enable|list|disable`: the owner's checks.json entry and host-check allowlist pair, written in one step.
// Both files keep the rules their readers enforce (owner uid, mode 0600, atomic replace); the readers validate what is written.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { writeAtomic } from './as-files.mjs';
import { defaultOwnerCheck } from './ecosystem-checks.mjs';
import { COMPANION_DIGEST_ALGORITHM } from './check-companions.mjs';
import { mirrorPath, normalizeOwnerCheck, ownerChecks, ownerChecksFile } from './projects.mjs';
import { hostCheckAllowlistFile, readHostCheckAllowlist } from './host-check-allowlist.mjs';
import { hostBudgetBackendRefusal } from './host-execution-policy.mjs';
import { hostPrerequisiteRefusal } from './execution.mjs';
import { sandboxRefusal } from './host-sandbox-probe.mjs';
import { validRepo } from './assignment-input.mjs';
import { unitName, SAFE_PATH } from './service.mjs';
import { gitEnv } from './git-env.mjs';
import { serviceHomeFor } from './default-home.mjs';
import { untrustedFolders } from './delegated-materialized-candidate.mjs';
import { shellQuote } from './prepared-node-modules.mjs';
import { workspaceRoot } from './paths.mjs';

export const DEFAULT_HOST_BUDGET = Object.freeze({ cpu_ms: 900000, wall_ms: 1200000, memory_bytes: 6442450944, processes: 512, disk_write_bytes: 2147483648, output_bytes: 262144 });
export const NEEDS_LINUX = 'host checks need Linux; jobs on this repo return untested patches';
const BACKUPS_KEPT = 5, BACKUP_SUFFIX = /\.bak-\d{8}T\d{9}Z(?:-\d+)?$/;
const refuse = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });
const checkIdOk = id => typeof id === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(id) && !id.includes('..');

// ---- finding what to detect from ------------------------------------------------------------------------------------

// Small root files are copied out of a bare mirror so the same detector reads a checkout and a mirror.
const MIRROR_TEXT = /^(?:package\.json|pyproject\.toml|setup\.py|Cargo\.toml|go\.mod|Makefile|Rakefile|[A-Za-z0-9._-]+\.(?:sln|csproj)|requirements[A-Za-z0-9._-]*\.txt|pnpm-lock\.yaml|yarn\.lock|package-lock\.json|Gemfile\.lock)$/;
function stageMirror(mirror, stage) {
  const git = (...args) => spawnSync('git', ['-C', mirror, ...args], { encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024, env: gitEnv() });
  const listed = git('ls-tree', '-z', 'HEAD');
  if (listed.status !== 0) return false;
  for (const entry of listed.stdout.split('\0').filter(Boolean)) {
    const [meta, name] = [entry.slice(0, entry.indexOf('\t')), entry.slice(entry.indexOf('\t') + 1)];
    if (!/^[A-Za-z0-9._-]+$/.test(name)) continue;
    if (meta.includes(' tree ')) { fs.mkdirSync(path.join(stage, name)); continue; }
    if (!meta.includes(' blob ')) continue;
    let body = '';
    if (MIRROR_TEXT.test(name)) {
      const shown = git('show', `HEAD:${name}`);
      // Past the 8 MiB buffer spawnSync hands back truncated stdout; staging it would detect from a cut-off file.
      if (shown.error?.code === 'ENOBUFS' || shown.error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
        throw refuse('mirror_file_too_large', `${name} in the local mirror exceeds 8 MiB; pass --dir PATH_TO_A_CLONE`);
      if (shown.status !== 0) return false;
      body = shown.stdout ?? '';
    }
    fs.writeFileSync(path.join(stage, name), body);
  }
  return true;
}

// The checkout to read: --dir, else the bridge's own mirror of the repository.
function detectFrom({ repo, dir }) {
  if (dir) {
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw refuse('checkout_needed', `${dir} is not a directory; pass --dir PATH_TO_A_CLONE`);
    return defaultOwnerCheck(path.resolve(dir));
  }
  const mirror = mirrorPath(repo);
  if (!fs.existsSync(mirror)) throw refuse('checkout_needed', 'pass --dir PATH_TO_A_CLONE or --argv JSON to name the test command');
  const caches = path.join(workspaceRoot(), 'caches');
  fs.mkdirSync(caches, { recursive: true, mode: 0o700 });
  const stage = fs.mkdtempSync(path.join(caches, 'checks-enable-'));
  try {
    if (!stageMirror(mirror, stage)) throw refuse('checkout_needed', 'the local mirror has no readable default branch; pass --dir PATH_TO_A_CLONE or --argv JSON to name the test command');
    return defaultOwnerCheck(stage);
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

// ---- plan ---------------------------------------------------------------------------------------------------------------

// What enable would write. Pure of writes: validates the entry with the same normalizer the bridge uses at run time.
export function planEnable({ repo, dir, checkId = 'default', argv, setup, inputs, companion }, detect = detectFrom) {
  if (!validRepo(repo)) throw refuse('invalid_repo', 'expected OWNER/REPO');
  if (!checkIdOk(checkId)) throw refuse('invalid_check', 'a check ID is letters, digits, period, dash or underscore, up to 64 characters');
  const detected = argv && !dir ? null : detect({ repo, dir });
  if (!argv && !detected) throw refuse('no_default_check', 'no known test setup found in the repository root; pass --argv JSON (and --setup JSON) to name the command');
  if (!argv && detected.refused) throw refuse(detected.refused.reason, detected.refused.message);
  const base = argv ? null : detected;
  const setupArgv = setup ? (Array.isArray(setup) ? setup : setup.argv) : base?.setup?.argv;
  const setupInputs = inputs ?? (setup && !Array.isArray(setup) ? setup.inputs : undefined) ?? (argv ? detected?.inputs : base?.inputs) ?? [];
  // A prepared environment is keyed by the files setup reads; with none, any change to them would reuse a stale environment.
  if (setupArgv && !setupInputs.length) throw refuse('invalid_check', 'setup needs --inputs: the manifest and lock files it reads, comma separated (for example pyproject.toml,uv.lock)');
  // A Node check gets its dependencies from the prepared npm or pnpm tree, never an install command: owner verification refuses
  // any check with install_argv (v3:646). Only package-lock.json and pnpm-lock.yaml have a preparer, so other layouts are refused.
  if (base?.install_argv && !(base.install_argv.includes('ci') || base.install_argv[0] === 'pnpm'))
    throw refuse('no_default_check', 'Dalan prepares Node dependencies only from package-lock.json or pnpm-lock.yaml; commit one, or pass --argv JSON (and --setup JSON) to name the command');
  const entry = {
    argv: argv ?? base.argv,
    // The yes to this command is also the yes to running it for jobs that change code, with no --execution on the job. Dalan
    // chooses only the check named default by itself.
    ...(checkId === 'default' ? { runs_by_default: true } : {}),
    ...(setupArgv ? { setup: { argv: setupArgv, inputs: setupInputs } } : {}),
    ...(companion ? { companion } : {}),
    timeout_ms: 1200000, output_bytes: 262144, host_budget: { ...DEFAULT_HOST_BUDGET },
  };
  let spec;
  try { spec = normalizeOwnerCheck(entry, checkId); }
  catch (error) { throw refuse('invalid_check', error.message.replace(/^owner_check_invalid: /, '')); }
  return { repo, check_id: checkId, ecosystem: argv ? 'custom' : base.ecosystem, entry, spec, note: base?.note ?? null };
}

export function describePlan(plan, files) {
  const say = argv => argv.join(' ');
  return [
    `Repository: ${plan.repo}   check: ${plan.check_id}   (${plan.ecosystem})`,
    ...(plan.entry.setup ? [`Setup (runs once per dependency change, with network, on the pinned commit): ${say(plan.entry.setup.argv)}`, `  setup inputs: ${plan.entry.setup.inputs.join(', ') || '(none)'}`] : ['Setup: none']),
    ...(plan.entry.companion ? [`Companion (read-only, verified at the pinned commit before setup): ${plan.entry.companion.repo} via ${plan.entry.companion.path}`, `  approved ${COMPANION_DIGEST_ALGORITHM}: ${plan.entry.companion.digest}`] : []),
    `Check: ${say(plan.entry.argv)}`,
    ...(plan.entry.runs_by_default
      ? [`When: every job that may change all of ${plan.repo} runs it on this computer, without being asked`, '  A job limited to some folders or files is not tested by itself; its reply says so']
      : ['When: only for a job that asks for this check by name']),
    `Limits: ${plan.entry.timeout_ms / 60000} min wall, ${plan.entry.host_budget.memory_bytes / 2 ** 30} GiB memory, ${plan.entry.host_budget.processes} processes, ${plan.entry.host_budget.disk_write_bytes / 2 ** 30} GiB disk writes`,
    ...(plan.note ? [`Note: ${plan.note}`] : []),
    `Will write: ${files.checks} (check entry and verification plan), ${files.allowlist} (allow ${plan.repo} ${plan.check_id})`,
  ].join('\n');
}

// ---- file writes ----------------------------------------------------------------------------------------------------

const stamp = () => new Date().toISOString().replace(/[-:.]/g, '');
function backupThenWrite(file, nextText) {
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (current === nextText) return { changed: false, backup: null };
  let backup = null;
  if (current !== null) {
    // Two writes in the same millisecond get the same stamp; number the later backup instead of failing.
    const at = stamp();
    for (let n = 0; ; n++) {
      backup = `${file}.bak-${at}${n ? `-${n}` : ''}`;
      try { writeAtomic(backup, current, { createOnly: true }); break; }
      catch (error) { if (error?.code !== 'EEXIST' || n >= 100) throw error; }
    }
  }
  writeAtomic(file, nextText);
  if (backup) {
    // Only backups this command made are pruned; hand-named .bak files stay.
    const dir = path.dirname(file), base = path.basename(file) + '.bak-';
    const mine = fs.readdirSync(dir).filter(n => n.startsWith(base) && BACKUP_SUFFIX.test(n)).sort();
    for (const old of mine.slice(0, Math.max(0, mine.length - BACKUPS_KEPT))) fs.rmSync(path.join(dir, old));
  }
  return { changed: true, backup };
}
const json = value => JSON.stringify(value, null, 2) + '\n';

function readAllowlistPairs(file) {
  if (!fs.existsSync(file)) return [];
  const pairs = readHostCheckAllowlist(file);
  if (!pairs) throw refuse('allowlist_invalid', `${file} is not a valid owner-owned mode-0600 allowlist; fix or remove it first`);
  return [...pairs].map(key => { const [repo, check_id] = key.split('\0'); return { repo, check_id }; });
}
const writeAllowlist = (file, pairs) => backupThenWrite(file, json({ version: 1, checks: pairs }));

// The verification plan that makes an enabled check count as Dalan's own verdict on a published job. Enable owns only the plan
// it wrote (id ENABLE_PLAN_ID); a plan the owner wrote by hand is never changed.
export const ENABLE_PLAN_ID = 'dalan-checks-enable';
function planWith(existing, add, remove) {
  if (existing && existing.id !== ENABLE_PLAN_ID) return existing;
  const before = existing?.checks ?? [];
  const checks = [...new Set([...before.filter(id => !remove.includes(id)), ...add])];
  if (!checks.length) return undefined;
  if (existing && checks.length === before.length && checks.every(id => before.includes(id))) return existing;
  return { id: ENABLE_PLAN_ID, version: (Number.isSafeInteger(existing?.version) ? existing.version : 0) + 1, checks };
}
const withPlan = (entry, plan) => { const { verification_plan: _old, ...rest } = entry; return plan ? { ...rest, verification_plan: plan } : rest; };

export function applyEnable(plan, files) {
  const current = ownerChecks();
  const repoEntry = current[plan.repo] ?? {};
  const verification = planWith(repoEntry.verification_plan, [plan.check_id], []);
  const next = { ...current, [plan.repo]: withPlan({ ...repoEntry, checks: { ...(repoEntry.checks ?? {}), [plan.check_id]: plan.entry } }, verification) };
  const pairs = readAllowlistPairs(files.allowlist);
  const pairsNext = pairs.some(p => p.repo === plan.repo && p.check_id === plan.check_id) ? pairs : [...pairs, { repo: plan.repo, check_id: plan.check_id }];
  // The allowlist first: a pair with no entry is inert, but a plan naming a check the host refuses fails every job (check_not_allowlisted).
  const allowlist = writeAllowlist(files.allowlist, pairsNext);
  const checks = backupThenWrite(files.checks, json(next));
  return { checks, allowlist, already_enabled: !checks.changed && !allowlist.changed,
    verification_plan: verification?.id === ENABLE_PLAN_ID ? 'written' : 'owner_plan_kept' };
}

export function applyDisable({ repo, checkId }, files) {
  const pairs = readAllowlistPairs(files.allowlist);
  const removed = pairs.filter(p => p.repo === repo && (!checkId || p.check_id === checkId));
  const kept = pairs.filter(p => !removed.includes(p));
  const current = ownerChecks();
  const entries = { ...(current[repo]?.checks ?? {}) };
  const dropped = [];
  for (const { check_id } of removed) {
    // The default entry also serves the repository's `named` pair; it stays while that pair does.
    if (check_id === 'default' && kept.some(p => p.repo === repo && p.check_id === 'named')) continue;
    if (Object.hasOwn(entries, check_id)) { delete entries[check_id]; dropped.push(check_id); }
  }
  // A plan the owner wrote is never changed here; dropping a check it names would leave every later job with no frozen plan.
  const ownerPlan = current[repo]?.verification_plan;
  if (ownerPlan && ownerPlan.id !== ENABLE_PLAN_ID) {
    const named = [...(Array.isArray(ownerPlan.checks) ? ownerPlan.checks : []), ...(Array.isArray(ownerPlan.acceptance_checks) ? ownerPlan.acceptance_checks : [])];
    const still = dropped.filter(id => named.includes(id));
    if (still.length) throw refuse('check_in_owner_plan', `the verification_plan ${JSON.stringify(String(ownerPlan.id))} for ${repo} still names ${still.join(', ')}; remove it from that plan in ${files.checks} first`);
  }
  const next = { ...current };
  if (dropped.length) {
    const { checks: _gone, ...rest } = next[repo];
    const verification = planWith(rest.verification_plan, [], dropped);
    const remaining = withPlan(rest, verification);
    if (Object.keys(entries).length) next[repo] = { ...remaining, checks: entries };
    else if (Object.keys(remaining).length) next[repo] = remaining;
    else delete next[repo];
  }
  // checks.json first, so the plan stops naming a check before its pair is removed (the reverse of enable).
  if (dropped.length) backupThenWrite(files.checks, json(next));
  if (removed.length) writeAllowlist(files.allowlist, kept);
  return { repo, removed_pairs: removed.map(p => p.check_id), removed_entries: dropped };
}

// Finished patches are copied and checked below the bridge home; a folder above it that others can write stops that.
export function folderWarning(root = path.join(workspaceRoot(serviceHomeFor()), 'materialized-candidates')) {
  const writable = untrustedFolders(root);
  if (!writable.length) return null;
  return `finished patches cannot be checked while other users can write ${writable.join(' and ')}. To repair:\n  chmod go-w ${writable.map(dir => /^[\w./-]+$/.test(dir) ? dir : shellQuote(dir)).join(' ')}`;
}

// ---- host checks switch ---------------------------------------------------------------------------------------------

const userHome = () => os.userInfo().homedir || os.homedir();
const systemdUserDir = (env = process.env) => path.join(env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(userHome(), '.config'), 'systemd/user');
const DROP_IN = '20-dalan-checks.conf';

// The owner's PATH reduced to directories a service may trust: absolute, existing, not group- or world-writable,
// owned by this user or root, and spelled with only characters a unit file can carry safely.
export function trustedToolPath(pathEnv = process.env.PATH ?? '') {
  const ok = dir => {
    if (!path.isAbsolute(dir) || !SAFE_PATH.test(dir)) return false;
    const stat = fs.statSync(dir, { throwIfNoEntry: false });
    return !!stat?.isDirectory() && (stat.mode & 0o022) === 0 && [0, process.getuid()].includes(stat.uid);
  };
  return [...new Set(pathEnv.split(':').filter(Boolean))].filter(ok).join(':');
}

// Reports whether host checks are on and, on Linux with the prerequisites, turns them on for the installed service through a
// systemd drop-in (DALAN_HOST_CHECKS and DALAN_TOOL_PATH, so uv, cargo and the like are found). The bridge's own `env` file is
// not used: it holds only the path secret and a strict reader refuses extra lines. `restart` runs the restart command.
export function hostChecksStep({ platform = process.platform, home = os.homedir(), env = process.env, unitDir = systemdUserDir(env), restart = false,
    prerequisites = () => sandboxRefusal() ?? hostPrerequisiteRefusal() ?? hostBudgetBackendRefusal(), run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' }) } = {}) {
  if (platform !== 'linux') return { state: 'unsupported', message: NEEDS_LINUX, wrote: null, restart: null };
  const refusal = prerequisites();
  if (refusal) return { state: 'prerequisites_missing', message: `host checks do not work here yet: ${refusal}\nThen run dalan checks enable again (same options).`, wrote: null, restart: null };
  const unit = unitName(home), unitFile = path.join(unitDir, `${unit}.service`), dropIn = path.join(unitDir, `${unit}.service.d`, DROP_IN);
  if (!fs.existsSync(unitFile)) {
    // The stored drop-in is the setting that starts the bridge; DALAN_HOST_CHECKS in this CLI's own
    // environment says nothing about the service's, so it never counts as "on" here.
    const stored = fs.existsSync(dropIn) && /^Environment=(?:"DALAN_HOST_CHECKS=1"|DALAN_HOST_CHECKS=1(?:\s|$))/m.test(fs.readFileSync(dropIn, 'utf8'));
    return { state: stored ? 'on' : 'needs_environment', wrote: null, restart: null,
      message: stored ? `DALAN_HOST_CHECKS=1 is set in the stored service drop-in (${dropIn}); no ${unit}.service is installed in ${unitDir} yet, so it takes effect only once that service is installed and (re)started` : 'no installed Dalan service found for this home: set DALAN_HOST_CHECKS=1 in the environment that starts the bridge, then restart it' };
  }
  const toolPath = trustedToolPath(env.PATH ?? '');
  const wanted = `[Service]\nEnvironment=DALAN_HOST_CHECKS=1\n${toolPath ? `Environment=DALAN_TOOL_PATH=${toolPath}\n` : ''}`;
  // The setting can be on disk while the running service does not use it yet, so an unchanged file still restarts when asked.
  const unchanged = fs.existsSync(dropIn) && fs.readFileSync(dropIn, 'utf8') === wanted;
  if (!unchanged) fs.mkdirSync(path.dirname(dropIn), { recursive: true, mode: 0o755 });
  const { backup } = unchanged ? {} : backupThenWrite(dropIn, wanted);
  const command = `systemctl --user daemon-reload && systemctl --user restart ${unit}.service`;
  let restarted = false;
  if (restart) restarted = run('systemctl', ['--user', 'daemon-reload']).status === 0 && run('systemctl', ['--user', 'restart', `${unit}.service`]).status === 0;
  if (unchanged) return { state: 'on', wrote: null, restarted, restart: restarted ? null : command,
    message: `host checks are set to on for the installed service; ${restarted ? 'the restarted service uses that setting' : 'dalan doctor shows whether the running service uses that setting. If it does not, restart the service'}` };
  return { state: 'enabled', wrote: dropIn, backup, tool_path: toolPath, restarted, message: `${restarted ? 'turned host checks on for the service' : 'wrote the setting that turns host checks on; it counts after the restart below'} (${dropIn})`, restart: restarted ? null : command };
}

// ---- list -----------------------------------------------------------------------------------------------------------

export function listChecks(files) {
  const pairs = readHostCheckAllowlist(files.allowlist) ?? new Set();
  const rows = [];
  for (const [repo, value] of Object.entries(ownerChecks())) for (const [id, check] of Object.entries(value.checks ?? {}))
    rows.push({ repo, check_id: id, enabled: pairs.has(`${repo}\0${id}`), command: check.argv?.join(' ') ?? null, setup: check.setup?.argv?.join(' ') ?? null, host_budget: check.host_budget ? true : false, ...(id === 'default' ? { runs_by_default: check.runs_by_default === true } : {}) });
  for (const key of pairs) { const [repo, check_id] = key.split('\0'); if (!rows.some(r => r.repo === repo && r.check_id === check_id)) rows.push({ repo, check_id, enabled: true, command: null, setup: null, host_budget: false }); }
  return rows.sort((a, b) => a.repo.localeCompare(b.repo) || a.check_id.localeCompare(b.check_id));
}

export const defaultFiles = () => ({ checks: ownerChecksFile(), allowlist: hostCheckAllowlistFile() });
