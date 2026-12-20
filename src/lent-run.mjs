// Lent runs: a run is a durable record of one command the bridge started for one worker, held in its own transient systemd
// unit. The bridge keeps no process handle: it writes intent first, launches, and later reconciles from kept evidence
// (exit.json from the wrapper, the manager's Result, the owner's cancel record). A run survives a bridge restart and ends by
// itself (RuntimeMaxSec is enforced by the manager). Recovery never relaunches.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { LentError, DEFAULT_ISOLATION, reservedEnvName } from './lent-env.mjs';
import { publisherCredentialDirs } from './publisher-credential.mjs';

export function inspectPublisherCredentialDirs(dirs, stat = fs.statSync) {
  return dirs.filter(dir => {
    try { return stat(dir).isDirectory(); }
    catch (error) {
      if (error.code === 'ENOENT') return false;
      throw Object.assign(new Error('credential_isolation_unavailable: could not verify publisher directory isolation',
        { cause: error }), { code: 'credential_isolation_unavailable' });
    }
  });
}

export const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'lost']);
const ACTIVE = ['preparing', 'starting', 'working', 'stopping'];
export const CAPS = Object.freeze({ perWorker: 3, perBridge: 6, queueDepth: 8 });
export const RETENTION = Object.freeze({ logMs: 3 * 86_400_000, rowMs: 30 * 86_400_000, manifestRetryMs: 7 * 86_400_000, perRunBytes: 256 * 1024 ** 2, totalBytes: 5 * 1024 ** 3 });
const GENERATION_MARKER = '.run-generation';
const CAPTURE_RETRY_BASE_MS = 30_000;
const CAPTURE_RETRY_MAX_MS = 15 * 60_000;
const CAPTURE_RETRY_LIMIT = 10;
const ABSENT_OUTPUT = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);
const TRANSIENT_CAPTURE = new Set(['EACCES', 'EAGAIN', 'EBUSY', 'EINTR', 'EIO', 'EMFILE', 'ENFILE', 'ENOMEM', 'ESTALE', 'ETIMEDOUT']);
const WRAPPER = fileURLToPath(new URL('./lent-wrapper.mjs', import.meta.url));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const canonical = value => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
};
// Maps an environment's isolation choice to systemd-run properties. The defaults add nothing, so existing setups launch
// exactly as before. ProtectHome=tmpfs hides the owner's home directories behind an empty tmpfs; the run's own directory
// (which usually lives under that home) is bound back in read-only, and only what the run writes is bound writable: out/ (its
// files), src/ (its checkouts), and the two files the wrapper writes (out.log, exit.json). So the command cannot plant a
// manifest.json or edit launch.json, and each writable path is its own mount, which cannot be renamed, removed or swapped for a link.
// Programs the run needs (the node that starts the wrapper, Dalan's own code, and the environment's PATH entries) often
// live under the home too (nvm, mise, a user npm prefix), so they are bound back read-only; "-" skips a missing path.
export const RUN_WRITABLE = Object.freeze(['out', 'src', 'out.log', 'exit.json']);
export function isolationProperties(isolation, runDir, readOnly = []) {
  const { home, network } = { ...DEFAULT_ISOLATION, ...(isolation ?? {}) };
  const properties = [];
  if (home === 'hidden') {
    properties.push('ProtectHome=tmpfs', `BindReadOnlyPaths=${runDir}`, ...RUN_WRITABLE.map(name => `BindPaths=${path.join(runDir, name)}`));
    for (const dir of [...new Set(readOnly.filter(d => typeof d === 'string' && path.isAbsolute(d) && !/\s/.test(d)))]) properties.push(`BindReadOnlyPaths=-${dir}`);
  }
  if (network === 'off') properties.push('PrivateNetwork=yes');
  return properties;
}
// Credentials only the owner's publisher holds (v3:467: workers never get them). The user service manager passes its own environment
// to every unit, and that environment can carry an ssh agent socket or a GitHub token, so a lent run unsets these whatever its
// isolation. An owner who names one in the environment's own variables or env files chose to lend it, and keeps it.
export const PUBLISHER_CREDENTIAL_ENV = Object.freeze(['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_CONFIG_DIR',
  'SSH_AUTH_SOCK', 'SSH_ASKPASS', 'GIT_ASKPASS']);
// The rest of the manager's environment is unset too (anything imported with `systemctl --user import-environment`: a desktop
// session's bus and display, agent sockets, cloud or npm tokens), except these names, which locate programs, the user and the locale.
export const INHERITED_ENV = Object.freeze(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TERM', 'TMPDIR', 'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS']);
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const inherited = name => INHERITED_ENV.includes(name) || name.startsWith('LC_');
// `managerNames` are the names in the user service manager's environment; the bridge sets DALAN_RUN_OUT and DALAN_RUN_ID itself.
export const maskedCredentials = (env = {}, managerNames = []) => [...new Set([...PUBLISHER_CREDENTIAL_ENV,
  ...managerNames.filter(name => typeof name === 'string' && ENV_NAME_RE.test(name) && !inherited(name))])]
  .filter(key => !Object.hasOwn(env ?? {}, key) && key !== 'DALAN_RUN_OUT' && key !== 'DALAN_RUN_ID');
export const credentialMaskProperties = (env = {}, managerNames = []) => { const keys = maskedCredentials(env, managerNames); return keys.length ? [`UnsetEnvironment=${keys.join(' ')}`] : []; };
// The wrapper's own argv. The manager is asked to drop the masked names (UnsetEnvironment=), and the wrapper refuses to start the
// command if one is still set, but a manager that keeps one anyway (a hosted CI image keeps JAVA_HOME_11_X64) would then refuse every
// run. So `env -u` drops each name before the wrapper starts: the wrapper's process never holds it, not even in /proc/<pid>/environ,
// which the command could read. The refusal stays as the proof that nothing got through.
export const wrapperArgv = (unset, nodePath, wrapper, launchFile) => unset?.length
  ? ['/usr/bin/env', ...unset.flatMap(name => ['-u', name]), nodePath, wrapper, launchFile] : [nodePath, wrapper, launchFile];
// The directories a hidden-home run must still read: the node install (bin's parent), Dalan's package root and each PATH entry.
export function programDirs(nodePath, wrapper, pathValue = '') {
  const real = file => { try { return fs.realpathSync(file); } catch { return file; } };
  const node = path.dirname(path.dirname(real(nodePath)));
  const pkg = path.dirname(path.dirname(real(wrapper)));
  return [node, pkg, ...String(pathValue ?? '').split(':').filter(Boolean)];
}
export const runId = ({ requestId, tool, schemaHash, key }) => sha256(canonical([requestId, tool, schemaHash, key])).slice(0, 16);
const iso = ms => new Date(ms).toISOString();
function lentExitTimeMs(value) {
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  // Date.parse can roll invalid calendar dates forward. Do not age out unknown history.
  return Number.isFinite(ms) && iso(ms).slice(0, 19) === value.slice(0, 19) ? ms : null;
}
const run = (file, args, { timeoutMs = 15_000, env } = {}) => new Promise(resolve => {
  execFile(file, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, ...(env ? { env } : {}) }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr: String(stderr ?? '').slice(0, 400), code: error?.code }));
});
// The launch helper (systemd-run/systemctl) and the unit get separate environments. The helper runs on the host, outside
// every unit property (UnsetEnvironment= and friends bind the service, not the helper), so a job-provided value must never
// reach it: a lent LD_PRELOAD, PATH or HOME merged into the helper's environment would run or redirect host code before
// isolation applies, with the bridge's own environment beside it. The helper therefore gets only the host names it needs
// to locate programs and reach the user manager, taken from the bridge environment alone; the unit's variables travel in
// an owner-only EnvironmentFile the manager reads, so no value (env_files secrets included) rides in argv either, where
// other local users can read /proc/<pid>/cmdline under the default hidepid.
export const LAUNCHER_ENV = Object.freeze(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LANGUAGE', 'TZ', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']);
export const launcherEnv = (baseEnv = process.env) => Object.fromEntries(
  Object.entries(baseEnv ?? {}).filter(([k, v]) => v !== undefined && (LAUNCHER_ENV.includes(k) || k.startsWith('LC_'))));
// One EnvironmentFile assignment per variable (systemd.exec): a single-quoted value is verbatim, newlines included, and
// cannot contain a single quote; a value with one is double-quoted, where backslash preserves only " \ ` $ and every
// other character (a newline included) is literal. No expansion happens in either form.
const environmentFileValue = value => value.includes("'")
  ? `"${value.replace(/[\\"$`]/g, '\\$&')}"` : `'${value}'`;
export function systemdRunInvocation({ unit, properties, env, envFile, cwd, argv }, baseEnv = process.env) {
  const entries = Object.entries(env ?? {}).map(([k, v]) => [k, String(v)]);
  const reserved = entries.find(([k]) => reservedEnvName(k));
  if (reserved) throw new LentError('launch_failed', `variable ${reserved[0].slice(0, 40)} is reserved for the service manager and cannot be lent`);
  const invalid = entries.find(([k, v]) => !ENV_NAME_RE.test(k) || v.includes('\0'));
  if (invalid) throw new LentError('launch_failed', `variable ${invalid[0].slice(0, 40)} cannot be lent`);
  if (entries.length && !(typeof envFile === 'string' && path.isAbsolute(envFile) && !/[\r\n]/.test(envFile)))
    throw new LentError('launch_failed', 'a lent run needs an absolute environment file for its variables');
  return {
    args: ['--user', '--quiet', `--unit=${unit.replace(/\.service$/, '')}`, `--working-directory=${cwd}`,
      ...properties.map(p => `--property=${p}`), ...(entries.length ? [`--property=EnvironmentFile=${envFile}`] : []), '--', ...argv],
    env: launcherEnv(baseEnv),
    environmentFile: entries.map(([k, v]) => `${k}=${environmentFileValue(v)}\n`).join(''),
  };
}

// ---- reading what a command wrote ----------------------------------------------------------------------------------------
// A lent command can write its run directory while the bridge reads it, so the bridge never follows a link there and never looks
// a path up twice. O_NOFOLLOW refuses a link as the last part; O_NONBLOCK keeps a planted FIFO from blocking the event loop. A path
// below out/ is opened one part at a time from a held directory descriptor: Linux resolves /proc/self/fd/N as that directory itself
// (openat), so swapping a folder for a link between two steps cannot move the read outside out/.
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = fs.constants;
export const openNoFollow = (file, { directory = false } = {}) => fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (directory ? O_DIRECTORY : 0));
// `name` is one path part (no "/", never "." or ".."), as readdir returns it or as the caller checked.
export const openAt = (dirFd, name, options) => openNoFollow(`/proc/self/fd/${dirFd}/${name}`, options);
// The run's own out/, never where a link named out/ points.
export const openOutDir = runDir => openNoFollow(path.join(fs.realpathSync(runDir), 'out'), { directory: true });
// An incomplete probe must not become durable evidence of missing output.
const incompleteCapture = () => Object.assign(new Error('run output observation incomplete'), { code: 'EAGAIN' });
function strictOpenFailure(file, error, { directory = false } = {}) {
  if (!ABSENT_OUTPUT.has(error.code)) throw error;
  // Top-level absence/special-file policy is intentional. A plain object still
  // at this name means the failed open did not prove it was absent.
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (directory ? stat?.isDirectory() : stat?.isFile()) throw incompleteCapture();
}
// SHA-256 of the first `size` bytes of an open file.
const hashFd = (fd, size, strict = false) => {
  const hash = createHash('sha256'), buffer = Buffer.alloc(Math.max(1, Math.min(1 << 20, size)));
  for (let at = 0; at < size;) {
    const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - at), at);
    if (n === 0) {
      if (strict) throw incompleteCapture();
      break;
    }
    hash.update(buffer.subarray(0, n));
    at += n;
  }
  return hash.digest('hex');
};
// Size and SHA-256 (up to `cap` bytes) of the regular file at `file`: undefined when it does not exist, null when it is a link or
// anything else. One descriptor serves the check and the read.
export function regularDigest(file, cap = RETENTION.perRunBytes, { strict = false } = {}) {
  let fd;
  try { fd = openNoFollow(file); } catch (error) {
    if (strict) strictOpenFailure(file, error);
    return error.code === 'ENOENT' ? undefined : null;
  }
  try {
    const stat = fs.fstatSync(fd);
    return stat.isFile() ? { bytes: stat.size, sha256: stat.size <= cap ? hashFd(fd, stat.size, strict) : null } : null;
  } finally { fs.closeSync(fd); }
}
// The regular files under a run's out/, sorted, at most `max`, each with its size and SHA-256 up to `hashCap` bytes. A linked out/
// lists nothing; a link, FIFO or device inside it is left out.
export function listOutFiles(runDir, { max, hashCap, runFd, strict = false }) {
  const files = [];
  const afterObservation = error => {
    if (strict) throw ABSENT_OUTPUT.has(error.code) ? incompleteCapture() : error;
  };
  let root;
  try { root = runFd === undefined ? openOutDir(runDir) : openAt(runFd, 'out', { directory: true }); }
  catch (error) {
    if (strict) strictOpenFailure(runFd === undefined ? path.join(runDir, 'out') : `/proc/self/fd/${runFd}/out`, error, { directory: true });
    return files;
  }
  const walk = (dirFd, rel) => {
    let entries;
    try { entries = fs.readdirSync(`/proc/self/fd/${dirFd}`, { withFileTypes: true }); } catch (error) { afterObservation(error); return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= max) return;
      if (!entry.isDirectory() && !entry.isFile()) continue;
      let fd;
      try { fd = openAt(dirFd, entry.name, { directory: entry.isDirectory() }); } catch (error) { afterObservation(error); continue; }
      try {
        const stat = fs.fstatSync(fd), p = rel ? path.join(rel, entry.name) : entry.name;
        if (strict && (stat.isDirectory() !== entry.isDirectory() || stat.isFile() !== entry.isFile())) throw incompleteCapture();
        if (stat.isDirectory()) walk(fd, p);
        else if (stat.isFile()) files.push({ path: p, bytes: stat.size, sha256: stat.size <= hashCap ? hashFd(fd, stat.size, strict) : null });
      } finally { fs.closeSync(fd); }
    }
  };
  try { walk(root, ''); } finally { fs.closeSync(root); }
  return files;
}
// exit.json is written inside the unit, where the command can write too. The wrapper exits with the command's own status (128 plus
// the signal number for a signal), and the manager is the issuer of that status: when it reports a failed unit, exit.json counts
// only if it names the same status.
export const exitMatchesManager = (exit, shown) => Number(shown?.ExecMainCode) === 1
  && Number(shown?.ExecMainStatus) === (exit.signal ? 128 + (os.constants.signals[exit.signal] ?? 0) : exit.code);

// The only code that talks to systemd. Tests substitute a fake for the pure-logic cases and use this one for the real ones.
export function createSystemd({ unitSuffix = process.env.DALAN_HOST_CHECK_UNIT_SUFFIX } = {}) {
  if (unitSuffix && !/^[a-zA-Z0-9-]{1,80}$/.test(unitSuffix)) throw new Error('invalid DALAN_HOST_CHECK_UNIT_SUFFIX');
  let available;
  return {
    unitName: id => `dalan-run-${unitSuffix ? `${unitSuffix}-` : ''}${id}.service`,
    async available() {
      if (available === undefined) available = (await run('systemctl', ['--user', 'show-environment'], { timeoutMs: 5000, env: launcherEnv() })).ok && fs.existsSync('/usr/bin/systemd-run');
      return available;
    },
    // The names in the manager's environment, which every unit would inherit. Fails closed: a launch that cannot read them does not run.
    async environmentNames() {
      const result = await run('systemctl', ['--user', 'show-environment'], { timeoutMs: 5000, env: launcherEnv() });
      if (!result.ok) throw new LentError('launch_failed', 'cannot read the user service manager environment');
      return result.stdout.split('\n').map(line => /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1]).filter(Boolean);
    },
    async launch(spec) {
      const { args, env, environmentFile } = systemdRunInvocation(spec);
      // The manager reads the unit's variables from this file; the helper never sees a value. Written owner-only and
      // never over an existing file, and removed once systemd-run reports the unit started (Type=exec: the manager
      // has read it by then), so lent secrets do not sit in the retained run directory. A failed or uncertain launch
      // keeps it: the unit may still be starting and about to read it.
      if (environmentFile) fs.writeFileSync(spec.envFile, environmentFile, { mode: 0o600, flag: 'wx' });
      const result = await run('/usr/bin/systemd-run', args, { timeoutMs: 20_000, env });
      if (!result.ok) throw new LentError('launch_failed', `systemd-run failed: ${result.stderr.trim().slice(0, 200)}`);
      if (environmentFile) fs.rmSync(spec.envFile, { force: true });
    },
    async show(unit) {
      const result = await run('systemctl', ['--user', 'show', unit, '-p', 'LoadState', '-p', 'ActiveState', '-p', 'Result', '-p', 'ExecMainCode', '-p', 'ExecMainStatus'], { env: launcherEnv() });
      if (!result.ok) return null;
      return Object.fromEntries(result.stdout.split('\n').filter(Boolean).map(line => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)]; }));
    },
    async stop(unit) { return (await run('systemctl', ['--user', 'stop', '--no-block', unit], { env: launcherEnv() })).ok; },
    async resetFailed(unit) { await run('systemctl', ['--user', 'reset-failed', unit], { env: launcherEnv() }); },
  };
}

export function createLentRuns({ store, root, environments, source, systemd = createSystemd(), now = () => Date.now(), log = () => {}, wrapper = WRAPPER, nodePath = process.execPath, reconcileMs = 30_000, canWrite = () => true }) {
  const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS lent_runs(
    id TEXT PRIMARY KEY, worker TEXT NOT NULL, request_id TEXT NOT NULL, tool TEXT NOT NULL, schema_hash TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, inputs_digest TEXT NOT NULL, args_digest TEXT NOT NULL, argv TEXT NOT NULL, env_name TEXT NOT NULL,
    env_version TEXT, unit TEXT, dir TEXT NOT NULL, state TEXT NOT NULL, cause TEXT, resources TEXT NOT NULL, wall_ms INTEGER NOT NULL,
    sources TEXT NOT NULL, plan TEXT NOT NULL, created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, exit_code INTEGER, signal TEXT,
    cancel_requested_at TEXT, manager_result TEXT, manifest_sha256 TEXT, purged_at TEXT, manifest_pending TEXT, manifest_dir_identity TEXT);
    CREATE INDEX IF NOT EXISTS lent_runs_state ON lent_runs(state);
    CREATE INDEX IF NOT EXISTS lent_runs_request ON lent_runs(request_id);`);
  // Existing runs retain their receipts and can still be followed. Do not guess which epoch started one.
  for (const [name, type] of [['claim_id', 'TEXT'], ['claim_epoch', 'INTEGER'], ['claim_wall_until_ms', 'INTEGER'], ['claim_output_bytes', 'INTEGER NOT NULL DEFAULT 0'], ['claim_live_seen_ms', 'INTEGER'], ['isolation', 'TEXT'], ['manifest_pending', 'TEXT'], ['manifest_dir_identity', 'TEXT'], ['manifest_dir_generation','TEXT'], ['manifest_evidence_ms','INTEGER'], ['manifest_retry_started_ms', 'INTEGER'], ['manifest_retry_next_ms', 'INTEGER'], ['manifest_retry_attempts', 'INTEGER NOT NULL DEFAULT 0'], ['expiry_cleanup', 'TEXT']]) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('lent_runs') WHERE name=?").get(name)) db.exec(`ALTER TABLE lent_runs ADD COLUMN ${name} ${type}`);
  }
  db.function('dalan_lent_exit_time_ms', { deterministic: true }, lentExitTimeMs);
  db.function('dalan_lent_exit_time_iso', { deterministic: true }, value => {
    const ms = lentExitTimeMs(value);
    return ms === null ? null : iso(ms);
  });
  // One atomic, repeatable metadata update. Captured/published evidence and its digests are immutable.
  db.exec(`UPDATE lent_runs SET ended_at=dalan_lent_exit_time_iso(ended_at)
    WHERE ended_at <> dalan_lent_exit_time_iso(ended_at)`);
  const row = id => db.prepare('SELECT * FROM lent_runs WHERE id=?').get(id);
  // Permit one missed reconcile, not the whole wall limit on a cached working row. The flag authorizes no new epoch.
  const holdingClaim = () => db.prepare(`SELECT 1 FROM lent_runs r JOIN assignments a USING (request_id)
    WHERE r.request_id=? AND r.worker=? AND r.claim_id=? AND r.claim_epoch=? AND r.state='working'
      AND a.status='claimed' AND a.cancelled_at IS NULL AND r.cancel_requested_at IS NULL
      AND r.claim_wall_until_ms>? AND r.claim_live_seen_ms>=? LIMIT 1`);
  store.lentRunHoldingClaim = claim => {
    if (claim.state !== 'active' || !claim.request_id || !claim.worker || !claim.claim_id || !Number.isSafeInteger(claim.epoch)) return false;
    const t = now();
    return !!holdingClaim().get(claim.request_id, claim.worker, claim.claim_id, claim.epoch, t, t - 2 * reconcileMs);
  };
  const recordClaimWork = (r, { managerActive = false } = {}) => {
    if (r.state !== 'working' || r.cancel_requested_at || !r.claim_id || !Number.isSafeInteger(r.claim_epoch) || !(now() < r.claim_wall_until_ms)) return;
    let bytes = 0;
    try {
      const fd = openRunLog(r);
      if (fd !== null) {
        try { const stat = fs.fstatSync(fd); if (stat.isFile()) bytes = stat.size; }
        finally { fs.closeSync(fd); }
      }
    } catch { /* unavailable output cannot attest work */ }
    const observedAt = now();
    if (!(observedAt < r.claim_wall_until_ms)) return;
    const grew = bytes > r.claim_output_bytes;
    if (grew) { try { db.prepare('UPDATE lent_runs SET claim_output_bytes=max(claim_output_bytes,?) WHERE id=?').run(bytes, r.id); }
      catch (error) { log({ kind: 'lent_claim_activity_refused', run_id: r.id, reason: error.code ?? 'claim_output_unrecorded' }); return; } }
    if (!managerActive && !grew) return;
    // This is work independently confirmed by the manager or newly observed output, not a poll from the agent.
    // Never let the command revive a revoked claim or fail run reconciliation because its old holder is gone.
    try {
      // Check the old grant/evidence before publishing fresh evidence: an expired active row cannot be revived.
      if (store.recordLentRunClaimWork?.(r.request_id, r.claim_id, r.claim_epoch, r.worker))
        db.prepare('UPDATE lent_runs SET claim_live_seen_ms=? WHERE id=?').run(observedAt, r.id);
    }
    catch (error) { log({ kind: 'lent_claim_activity_refused', run_id: r.id, reason: error.code ?? 'claim_not_current' }); }
  };
  const runDir = id => path.join(root, id);
  const heldPath = (fd, name) => `/proc/self/fd/${fd}/${name}`;
  const directoryIdentity = fd => { const { dev, ino } = fs.fstatSync(fd, { bigint: true }); return `${dev}:${ino}`; };
  function withRunDirectory(r, use) {
    if (!/^[a-f0-9]{16}$/.test(r.id) || r.dir !== runDir(r.id)) throw new Error('run directory does not match its row');
    const rootFd = openNoFollow(root, { directory: true });
    try {
      const fd = openAt(rootFd, r.id, { directory: true });
      try {
        const identity = directoryIdentity(fd);
        if (r.manifest_dir_identity !== null && r.manifest_dir_identity !== undefined && r.manifest_dir_identity !== identity)
          throw new Error('run directory was replaced');
        return use(fd, identity, rootFd);
      } finally { fs.closeSync(fd); }
    } finally { fs.closeSync(rootFd); }
  }
  const hasDirectoryIdentity = r => typeof r?.manifest_dir_identity === 'string' && /^\d+:\d+$/.test(r.manifest_dir_identity)
    && typeof r.manifest_dir_generation === 'string' && /^[a-f0-9]{64}$/.test(r.manifest_dir_generation);
  function requireGeneration(fd, expected) {
    const marker = openAt(fd, GENERATION_MARKER);
    try {
      const stat = fs.fstatSync(marker);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 64 || (stat.mode & 0o777) !== 0o400 ||
          (process.getuid && stat.uid !== process.getuid())) throw new Error('run directory generation unavailable');
      const bytes = Buffer.alloc(64);
      if (fs.readSync(marker, bytes, 0, bytes.length, 0) !== bytes.length || bytes.toString('latin1') !== expected)
        throw new Error('run directory generation changed');
      return directoryIdentity(marker);
    } finally { fs.closeSync(marker); }
  }
  function withBoundRunDirectory(r, use) {
    if (!hasDirectoryIdentity(r)) throw new Error('run directory has no recorded identity');
    return withRunDirectory(r, (fd, identity, rootFd) => {
      requireGeneration(fd, r.manifest_dir_generation);
      return use(fd, identity, rootFd);
    });
  }
  // Do not expose a run's path to output readers. Resolve files only below a
  // held exact-directory descriptor, and never return an OS path in a refusal.
  function withOutputDirectory(r, use) {
    try { return withBoundRunDirectory(r, use); }
    catch (error) {
      if (error instanceof LentError) throw error;
      throw new LentError('output_unavailable', 'the run output is unavailable');
    }
  }
  const openRunLog = r => withOutputDirectory(r, fd => {
    try { return openAt(fd, 'out.log'); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error.code === 'ELOOP') throw new LentError('invalid_path', 'the run output is not a regular file');
      throw error;
    }
  });
  const openRunOut = r => withOutputDirectory(r, fd => {
    try { return openAt(fd, 'out', { directory:true }); }
    catch (error) {
      if (error.code === 'ENOENT') throw new LentError('file_not_found', 'no such file');
      if (error.code === 'ENOTDIR' || error.code === 'ELOOP')
        throw new LentError('invalid_path', 'out/ is not a directory');
      throw error;
    }
  });
  const listRunOut = (r, options) => withOutputDirectory(r, fd => listOutFiles(undefined, { ...options, runFd:fd }));
  const openRunManifest = r => withBoundRunDirectory(r, fd => openAt(fd, 'manifest.json'));
  const setState = (id, state, fields = {}) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE lent_runs SET state=?${keys.map(k => `,${k}=?`).join('')} WHERE id=?`).run(state, ...keys.map(k => fields[k]), id);
  };
  const count = (sql, ...args) => db.prepare(sql).get(...args).n;
  const marks = ACTIVE.map(() => '?').join(',');
  let chain = Promise.resolve();
  const serial = fn => { const next = chain.then(fn, fn); chain = next.catch(() => {}); return next; };

  // ---- start -------------------------------------------------------------------------------------------------------
  // `plan` is everything needed to build and launch the command later, with no secret in it: argv template already resolved
  // to paths, the sources to materialize (frozen), the environment's name.
  function start({ worker, requestId, claim, tool, schemaHash, key, argsDigest, argv, envName, resources = [], wallMs, sources = {}, sourceFacts = {}, stillCurrent }) {
    if(!canWrite())throw new LentError('update_in_progress','The managed schema update is holding writes');
    const id = runId({ requestId, tool, schemaHash, key });
    const env = environments.environment(envName);
    const inputs = sha256(canonical({ args: argsDigest, sources: sourceFacts, env: envName, version: env.version, argv }));
    const existing = row(id);
    if (existing) {
      if (existing.inputs_digest !== inputs) throw new LentError('idempotency_conflict', 'this idempotency key already started a run with different inputs');
      return { run_id: id, state: existing.state, replayed: true };
    }
    if (count(`SELECT count(*) n FROM lent_runs WHERE worker=? AND state IN (${marks})`, worker, ...ACTIVE) >= CAPS.perWorker) throw busy('worker', worker);
    if (count(`SELECT count(*) n FROM lent_runs WHERE state IN (${marks})`, ...ACTIVE) >= CAPS.perBridge) throw busy('bridge');
    if (count("SELECT count(*) n FROM lent_runs WHERE state='queued'") >= CAPS.queueDepth) throw busy('queue');
    const dir = runDir(id);
    // The run id is deterministic. A directory without its row means the database was restored from before this start: the command
    // may already have run, so fail closed and never launch it again under the same key.
    if (fs.existsSync(dir)) throw new LentError('launch_unconfirmed', 'a run with this key left files here but has no record (a restored database?); the owner can look in the runs directory under the bridge data directory, and a new key is safe only after the owner confirms it did not run');
    const newRoot = fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { mode: 0o700 });
    const generation = randomBytes(32).toString('hex');
    const identity = withRunDirectory({ id, dir }, (fd, identity, rootFd) => {
      const marker = fs.openSync(heldPath(fd, GENERATION_MARKER), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o400);
      try { fs.fchmodSync(marker, 0o400); fs.writeFileSync(marker, generation); fs.fsyncSync(marker); } finally { fs.closeSync(marker); }
      fs.mkdirSync(heldPath(fd, 'out'), { mode: 0o700 });
      for (const [name, frozen] of Object.entries(sources)) if (frozen.patch !== undefined) {
        fs.mkdirSync(heldPath(fd, 'inputs'), { recursive: true, mode: 0o700 });
        fs.writeFileSync(heldPath(fd, `inputs/${name}.patch`), frozen.patch, { mode: 0o600 });
      }
      // Never publish a row bound to a generation that was not durable first.
      fs.fsyncSync(fd);
      fs.fsyncSync(rootFd);
      if (newRoot !== undefined) {
        const parent = openNoFollow(path.dirname(root), { directory:true });
        try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      }
      return identity;
    });
    const frozenRecord = Object.fromEntries(Object.entries(sources).map(([name, frozen]) => [name, source.record(frozen)]));
    db.prepare(`INSERT INTO lent_runs(id,worker,request_id,tool,schema_hash,idempotency_key,inputs_digest,args_digest,argv,env_name,env_version,dir,state,resources,wall_ms,sources,plan,created_at,claim_id,claim_epoch,isolation,manifest_dir_identity,manifest_dir_generation)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?,?,?,?)`)
      .run(id, worker, requestId, tool, schemaHash, key, inputs, argsDigest, JSON.stringify(argv), envName, env.version, dir, JSON.stringify(resources), wallMs ?? env.limits.wall_ms, JSON.stringify(frozenRecord), JSON.stringify({ argv }), iso(now()), claim?.claim_id ?? null, claim?.epoch ?? null, JSON.stringify({ ...DEFAULT_ISOLATION, ...(env.isolation ?? {}) }), identity, generation);
    pending.set(id, { sources, stillCurrent });
    setImmediate(() => advance().catch(error => log({ kind: 'lent_advance_failed', error: String(error.message).slice(0, 200) })));
    return { run_id: id, state: 'queued' };
  }
  const busy = (what, who) => {
    const holder = db.prepare(`SELECT id,worker,created_at FROM lent_runs WHERE state IN (${marks}) ORDER BY created_at LIMIT 1`).get(...ACTIVE);
    return new LentError('busy', `too many runs (${what}${who ? ` ${who}` : ''}); ${holder ? `oldest running: ${holder.id} (${holder.worker}, since ${holder.created_at})` : 'retry later'}`);
  };
  const launching = new Set(); // runs whose launch() is in flight in this process: reconcile leaves them alone
  const pending = new Map(); // id -> {sources, stillCurrent}: in-memory, lost on restart (then the run is requeued only if it never launched)

  // ---- advance: queued -> preparing -> starting -> working -----------------------------------------------------------------
  const heldResources = () => {
    const held = new Set();
    for (const r of db.prepare(`SELECT resources FROM lent_runs WHERE state IN (${marks})`).all(...ACTIVE)) for (const name of JSON.parse(r.resources)) held.add(name);
    return held;
  };
  const advance = () => serial(async () => {
    if(!canWrite())return;
    // One scan: a resource held by a running or earlier-queued run stays blocked for every later run in the same scan.
    const blocked = heldResources();
    for (const next of db.prepare("SELECT id,worker,resources,cancel_requested_at FROM lent_runs WHERE state='queued' ORDER BY created_at, rowid").all()) {
      if (next.cancel_requested_at || !pending.has(next.id)) continue;
      const needs = JSON.parse(next.resources);
      const skip = needs.some(n => blocked.has(n));
      for (const n of needs) blocked.add(n);
      if (skip) continue;
      if (count(`SELECT count(*) n FROM lent_runs WHERE state IN (${marks})`, ...ACTIVE) >= CAPS.perBridge) break;
      if (count(`SELECT count(*) n FROM lent_runs WHERE worker=? AND state IN (${marks})`, next.worker, ...ACTIVE) >= CAPS.perWorker) continue;
      setState(next.id, 'preparing');
      launching.add(next.id);
      launch(next.id).finally(() => launching.delete(next.id)).catch(error => log({ kind: 'lent_launch_failed', run_id: next.id, error: String(error.message).slice(0, 200) }));
    }
  });
  async function launch(id) {
    if(!canWrite())return;
    const r = row(id), dir = r.dir;
    const fail = (cause, error) => { if(!canWrite())return; finish(id, 'failed', { cause, ended_at: iso(now()) }); log({ kind: 'lent_run_failed', run_id: id, cause, error: String(error?.message ?? error).slice(0, 200) }); advance().catch(() => {}); };
    const cancelled = () => { if(!canWrite())return; finish(id, 'cancelled', { cause: 'cancelled_before_launch', ended_at: iso(now()) }); advance().catch(() => {}); };
    let env, plan, held;
    const measured = {};
    try {
      env = environments.environment(r.env_name);
      // The environment the run was admitted with is the one it runs with; a rotated secret changes what the mask must hide.
      if (r.env_version && env.version !== r.env_version) throw Object.assign(new Error('the environment changed after the run was admitted'), { code: 'environment_changed' });
      plan = JSON.parse(r.plan);
      held = pending.get(id);
      const sources = held?.sources ?? {};
      for (const [name, frozen] of Object.entries(sources)) {
        if(!canWrite())return;
        measured[name] = await source.materialize(frozen, path.join(dir, 'src', name), { stillCurrent:()=>canWrite()&&(!held.stillCurrent||held.stillCurrent()), worker: r.worker });
      }
      if(!canWrite())return;
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true, mode: 0o700 });
    } catch (error) { pending.delete(id); return row(id).cancel_requested_at ? cancelled() : fail(['source_changed', 'source_unreachable', 'environment_changed'].includes(error.code) ? error.code : 'prepare_failed', error); }
    pending.delete(id);
    let managerEnv;
    try { managerEnv = await systemd.environmentNames?.() ?? []; } catch (error) { return row(id).cancel_requested_at ? cancelled() : fail('launch_failed', error); }
    if(!canWrite())return;
    // A cancel that arrived while the sources were being prepared wins: nothing is launched.
    if (row(id).cancel_requested_at) return cancelled();
    // The claim is judged again at the launch boundary, after every await that prepared the checkouts.
    if (held?.stillCurrent && !held.stillCurrent()) return fail('source_changed', new Error('the claim changed while the checkouts were prepared'));
    // What was actually measured (repository, commit, tree, patch digest) goes into the record the manifest copies.
    db.prepare('UPDATE lent_runs SET sources=? WHERE id=?').run(JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(row(id).sources)).map(([name, frozen]) => [name, { ...frozen, measured: measured[name] ?? null }]))), id);
    const argv = plan.argv.map(item => typeof item === 'string' ? item : item.checkout ? path.join(dir, 'src', item.checkout) : item.out ? path.join(dir, 'out') : '');
    // The wrapper refuses to run the command if the requested isolation did not take effect inside the unit (fail closed):
    // a user service manager without user-namespace rights logs "proceeding without" and runs the unit unconfined.
    const isolation = { ...DEFAULT_ISOLATION, ...(env.isolation ?? {}) };
    // The publisher credential folders that exist here are covered whatever the isolation (v3:571): the command never reads them.
    let hide;
    try { hide = inspectPublisherCredentialDirs(publisherCredentialDirs()); }
    catch (error) { return fail('credential_isolation_unavailable', error); }
    const expect = { ...(isolation.home === 'hidden' || isolation.network === 'off'
      ? { isolation, home: os.homedir(), home_dev: fs.statSync(os.homedir()).dev } : {}), unset: maskedCredentials(env.env, managerEnv), ...(hide.length ? { hide } : {}) };
    fs.writeFileSync(path.join(dir, 'launch.json'), JSON.stringify({ argv, cwd: path.join(dir, 'src'), ...(expect ? { expect } : {}) }), { mode: 0o600 });
    // Both exist before the unit starts, so a hidden-home run can bind each as its own writable mount (isolationProperties).
    for (const name of ['out.log', 'exit.json']) fs.closeSync(fs.openSync(path.join(dir, name), 'a', 0o600));
    const unit = systemd.unitName(id);
    // Intent first, guarded: only a run that is still preparing and not cancelled may take the launch.
    // Persist a conservative bound at launch intent, not at restart/reconciliation.
    if (db.prepare("UPDATE lent_runs SET state='starting', unit=?, env_version=?, claim_wall_until_ms=? WHERE id=? AND state='preparing' AND cancel_requested_at IS NULL").run(unit, env.version, now() + r.wall_ms, id).changes !== 1) return cancelled();
    const limits = env.limits;
    const properties = ['Type=exec', `RuntimeMaxSec=${Math.ceil(r.wall_ms / 1000)}`, `MemoryMax=${limits.memory_bytes}`, `TasksMax=${limits.tasks}`, `CPUWeight=${limits.cpu_weight}`,
      `Nice=${limits.nice}`, 'KillMode=control-group', 'TimeoutStopSec=10s', 'UMask=0077', 'OOMPolicy=continue',
      ...isolationProperties(env.isolation, dir, programDirs(nodePath, wrapper, env.env?.PATH)), ...credentialMaskProperties(env.env, managerEnv)];
    try {
      await systemd.launch({ unit, properties, env: { ...env.env, DALAN_RUN_OUT: path.join(dir, 'out'), DALAN_RUN_ID: id }, envFile: path.join(dir, 'unit.env'), cwd: path.join(dir, 'src'), argv: wrapperArgv(expect.unset, nodePath, wrapper, path.join(dir, 'launch.json')) });
    } catch (error) {
      // A failed systemd-run proves nothing started only when the manager says the unit does not exist. Otherwise leave the row at
      // `starting`: reconcile decides from evidence, and the resource stays held.
      if(!canWrite())return;
      const shown = await systemd.show(unit);
      if(!canWrite())return;
      if (shown && shown.LoadState === 'not-found') return fail('launch_failed', error);
      log({ kind: 'lent_launch_uncertain', run_id: id, error: String(error?.message).slice(0, 200) });
      return;
    }
    if(!canWrite())return;
    if (row(id).state === 'starting') setState(id, 'working', { started_at: iso(now()) });
    else if (!row(id).started_at) db.prepare('UPDATE lent_runs SET started_at=? WHERE id=?').run(iso(now()), id);
    recordClaimWork(row(id), { managerActive: true });
    // A cancel that arrived while the unit was being created stops the unit that now exists.
    if (row(id).cancel_requested_at) { if (row(id).state === 'working') setState(id, 'stopping'); await systemd.stop(unit); }
  }

  // ---- terminal: manifest, cleanup ---------------------------------------------------------------------------------------
  function publishManifest(r) {
    if (!r || !TERMINAL.has(r.state) || !r.manifest_pending || r.manifest_sha256 !== null) return;
    const text = r.manifest_pending;
    try {
      withBoundRunDirectory(r, fd => {
        const file = heldPath(fd, 'manifest.json'), digest = sha256(text);
        // Existing matching bytes can be the result of a cut after rename. Keep those bytes, not a fresh capture.
        if (regularDigest(file, Buffer.byteLength(text), { strict: true })?.sha256 !== digest) {
          const temporary = heldPath(fd, `.manifest-${randomBytes(8).toString('hex')}.tmp`);
          let ownedTemporary = false;
          try {
            const out = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o400);
            ownedTemporary = true;
            try { fs.writeFileSync(out, text); fs.fsyncSync(out); } finally { fs.closeSync(out); }
            // Move a planted directory aside inside this held run directory. Never recurse through it to publish.
            if (fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory())
              fs.renameSync(file, heldPath(fd, `.manifest-obstruction-${randomBytes(8).toString('hex')}`));
            fs.renameSync(temporary, file);
            ownedTemporary = false;
          } finally { if (ownedTemporary) fs.rmSync(temporary, { force: true }); }
        }
        // Sync the actual destination, including the resume path, and the rename before making its digest visible.
        const manifest = openAt(fd, 'manifest.json');
        try {
          const stat = fs.fstatSync(manifest);
          if (!stat.isFile() || stat.size !== Buffer.byteLength(text) || hashFd(manifest, stat.size, true) !== digest)
            throw new Error('published manifest does not match the terminal record');
          fs.fsyncSync(manifest);
        } finally { fs.closeSync(manifest); }
        fs.fsyncSync(fd);
        db.prepare(`UPDATE lent_runs SET manifest_sha256=?, manifest_pending=NULL
          WHERE id=? AND state=? AND manifest_pending=? AND manifest_dir_identity=? AND manifest_dir_generation=? AND manifest_sha256 IS NULL`)
          .run(digest, r.id, r.state, text, r.manifest_dir_identity, r.manifest_dir_generation);
      });
    } catch (error) { log({ kind: 'lent_manifest_failed', run_id: r.id, error: String(error.message).slice(0, 200) }); }
  }
  function captureManifest(done, state) {
    return withBoundRunDirectory(done, (fd, identity) => {
      // Capture once. Replay never inspects mutable logs or output.
      const output = regularDigest(heldPath(fd, 'out.log'), RETENTION.perRunBytes, { strict: true });
      const manifest = { run_id: done.id, worker: done.worker, request_id: done.request_id, tool: done.tool, args_digest: done.args_digest, argv_digest: sha256(done.argv),
        environment: done.env_name, environment_version: done.env_version, isolation: done.isolation ? JSON.parse(done.isolation) : { ...DEFAULT_ISOLATION }, sources: JSON.parse(done.sources), state, cause: done.cause, exit_code: done.exit_code, signal: done.signal,
        started_at: done.started_at, ended_at: done.ended_at, captured_at: iso(now()),
        out_log_bytes: output?.bytes ?? 0, out_log_sha256: output === undefined ? sha256('') : output?.sha256 ?? null,
        files: listOutFiles(null, { runFd: fd, max: 500, hashCap: RETENTION.perRunBytes, strict: true }) };
      return { text: JSON.stringify(manifest, null, 1), identity };
    });
  }
  const cleanCheckout = r => {
    try { withBoundRunDirectory(r, fd => fs.rmSync(heldPath(fd, 'src'), { recursive: true, force: true })); }
    catch { /* best effort; never clean an unproven or replaced directory */ }
  };
  const retryableCapture = error => TRANSIENT_CAPTURE.has(error?.code);
  const captureDelay = attempts => Math.min(CAPTURE_RETRY_MAX_MS, CAPTURE_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
  // Both time and attempt expiry settle through this path. Legacy evidence
  // without a committed generation and clock may not be recaptured.
  function settleCapture(r) {
    const settled = db.prepare("UPDATE lent_runs SET manifest_pending=NULL WHERE id=? AND manifest_pending='' AND manifest_sha256 IS NULL").run(r.id);
    if (settled.changes) cleanCheckout(r);
    return row(r.id);
  }
  function retryCapture(r) {
    if (!r || r.manifest_pending !== '' || r.manifest_sha256 !== null) return r;
    if (!hasDirectoryIdentity(r)) return settleCapture(r);
    const t = now(), started = r.manifest_evidence_ms;
    if (!Number.isSafeInteger(started)) return settleCapture(r);
    if (t - started >= RETENTION.manifestRetryMs || r.manifest_retry_attempts >= CAPTURE_RETRY_LIMIT) return settleCapture(r);
    if (t < (r.manifest_retry_next_ms ?? t)) return r;
    let frozen;
    try { frozen = captureManifest(r, r.state); }
    catch (error) {
      const attempts = r.manifest_retry_attempts + 1;
      if (!retryableCapture(error) || attempts >= CAPTURE_RETRY_LIMIT) return settleCapture(r);
      db.prepare("UPDATE lent_runs SET manifest_retry_started_ms=?, manifest_retry_next_ms=?, manifest_retry_attempts=? WHERE id=? AND manifest_pending='' AND manifest_sha256 IS NULL")
        .run(started, t + captureDelay(attempts), attempts, r.id);
      return row(r.id);
    }
    const written = db.prepare("UPDATE lent_runs SET manifest_pending=? WHERE id=? AND manifest_pending='' AND manifest_sha256 IS NULL AND manifest_dir_identity=? AND manifest_dir_generation=?")
      .run(frozen.text, r.id, r.manifest_dir_identity, r.manifest_dir_generation);
    if (written.changes) cleanCheckout(r);
    return row(r.id);
  }
  function finish(id, state, fields) {
    const current = row(id);
    if (!current || TERMINAL.has(current.state)) return;
    const evidenceAt = now();
    const done = { ...current, ...fields };
    let frozen = null, retry = false;
    try { frozen = captureManifest(done, state); }
    catch (error) {
      retry = retryableCapture(error);
      log({ kind: 'lent_manifest_capture_unavailable', run_id: id, retry });
    }
    // The run still holds its grant until the terminal row commits: credit its final work first, so the grant is not
    // judged silent by a row that already reads terminal. A refusal here never masks the terminal state.
    try { recordClaimWork(current, { managerActive: !!fields.ended_at && state !== 'lost' }); }
    catch (error) { log({ kind: 'lent_claim_activity_refused', run_id: id, reason: error.code ?? 'claim_not_current' }); }
    // A proven terminal state must not depend on file availability. A failed
    // SQL commit is different: it may be retried, and was not terminal.
    const keys = Object.keys(fields);
    const retryStarted = retry ? evidenceAt : null;
    const written = db.prepare(`UPDATE lent_runs SET state=?,manifest_pending=?,manifest_evidence_ms=?,manifest_retry_started_ms=?,manifest_retry_next_ms=?,manifest_retry_attempts=?${keys.map(k => `,${k}=?`).join('')}
      WHERE id=? AND state=? AND manifest_pending IS NULL AND manifest_sha256 IS NULL`)
      .run(state, frozen?.text ?? (retry ? '' : null), evidenceAt, retryStarted, retry ? retryStarted + captureDelay(1) : null, retry ? 1 : 0,
        ...keys.map(k => fields[k]), id, current.state);
    if (!written.changes) return;
    // A capture cannot supply a new identity. Recheck the original recorded identity before cleanup.
    cleanCheckout(current);
    publishManifest(row(id));
    advance().catch(() => {});
  }

  // ---- reconcile ---------------------------------------------------------------------------------------------------------
  // exit.json as a regular file (never through a link the command left there) holding only an exit record's fields.
  const readExit = r => {
    let fd;
    try { fd = withBoundRunDirectory(r, runFd => openAt(runFd, 'exit.json')); } catch { return null; }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 4096) return null;
      const bytes = Buffer.alloc(stat.size);
      const exit = JSON.parse(bytes.subarray(0, fs.readSync(fd, bytes, 0, stat.size, 0)).toString('utf8'));
      const valid = exit && typeof exit === 'object' && (exit.code === null || Number.isInteger(exit.code))
        && (exit.signal === null || exit.signal === undefined || (typeof exit.signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(exit.signal)));
      if (!valid) return null;
      // Only these fields are taken from a file the command can also write. ended_at must be a real ISO time that is not in the
      // future, else the bridge's own time is used where the record is stored.
      const at = lentExitTimeMs(exit.ended_at);
      return { code: exit.code, signal: exit.signal ?? null, ...(at !== null && at <= now() + 60_000 ? { ended_at: iso(at) } : {}), ...(exit.wrapper_terminated === true ? { wrapper_terminated: true } : {}) };
    } catch { return null; } finally { fs.closeSync(fd); }
  };
  // An exit.json that is a link, a directory or holds something other than a record: the command touched it (the bridge
  // pre-creates it empty, and only the wrapper writes it). Success is then unprovable, which is said, not guessed.
  const exitRecordTampered = r => {
    try { const stat = withBoundRunDirectory(r, fd => fs.lstatSync(heldPath(fd, 'exit.json'))); return !stat.isFile() || stat.size > 0; } catch { return false; }
  };
  async function reconcile(id) {
    const r = row(id);
    if (!canWrite() || !r || TERMINAL.has(r.state) || r.state === 'queued') return r;
    if (r.state === 'preparing' || launching.has(id)) return r; // owned by this process's launch(); recover() requeues it after a restart
    const shown = r.unit ? await systemd.show(r.unit) : null;
    if(!canWrite())return row(id);
    const recordedRaw = readExit(r);
    // Unknown is not absent: keep the unit/resource reserved. A wrapper exit, however, ends claim keepalive.
    if (r.unit && shown === null) {
      if (recordedRaw) db.prepare('UPDATE lent_runs SET claim_live_seen_ms=NULL WHERE id=?').run(id);
      else recordClaimWork(row(id));
      return row(id);
    }
    const loaded = shown && shown.LoadState !== 'not-found';
    const activeNow = loaded && ['active', 'activating', 'deactivating', 'reloading'].includes(shown.ActiveState);
    const managerResult = loaded && shown.Result && shown.Result !== 'success' ? shown.Result : r.manager_result;
    if (managerResult && managerResult !== r.manager_result) db.prepare('UPDATE lent_runs SET manager_result=? WHERE id=?').run(managerResult, id);
    // wrapper_terminated says the manager stopped the unit; the command can write that field too, so it counts only where the bridge
    // knows of a stop: its own recorded cancel, or the manager's timeout.
    const recorded = recordedRaw?.wrapper_terminated && !(r.cancel_requested_at || managerResult === 'timeout')
      ? (({ wrapper_terminated, ...rest }) => rest)(recordedRaw) : recordedRaw;
    // A failed unit whose exit.json names another status than the manager saw: the record is not the wrapper's, so it is set aside.
    const refused = recorded && loaded && !activeNow && shown.Result && shown.Result !== 'success' && !recorded.wrapper_terminated && !exitMatchesManager(recorded, shown);
    if (refused) log({ kind: 'lent_exit_record_refused', run_id: id, manager_result: shown.Result, manager_status: shown.ExecMainStatus ?? null });
    const exit = refused ? null : recorded;
    const ended = iso(now());
    // The wrapper's exit record is not the end of the unit: wait until the manager says it is inactive before the resource is freed.
    if (activeNow && exit && !exit.wrapper_terminated) return row(id);
    if (exit && !exit.wrapper_terminated) {
      const cancelled = r.cancel_requested_at && (exit.signal || exit.code !== 0);
      finish(id, cancelled ? 'cancelled' : exit.code === 0 ? 'succeeded' : 'failed', { exit_code: exit.code, signal: exit.signal, ended_at: exit.ended_at ?? ended, ...(exit.signal && !cancelled ? { cause: 'signal' } : {}) });
    } else if (activeNow && r.cancel_requested_at) {
      // A stop intent is durable: whenever the unit is observable and a cancel was asked for, the stop is (re)issued. It is idempotent.
      if (r.state !== 'stopping') setState(id, 'stopping');
      await systemd.stop(r.unit);
      return row(id);
    } else if (activeNow) {
      if (r.state === 'starting') setState(id, 'working', { started_at: r.started_at ?? ended });
      const live = row(id);
      recordClaimWork(live, { managerActive: true });
      return live;
    } else if (r.cancel_requested_at) finish(id, 'cancelled', { exit_code: exit?.code ?? null, signal: exit?.signal ?? null, ended_at: ended });
    else if (managerResult === 'timeout') finish(id, 'timed_out', { cause: 'wall_limit', signal: exit?.signal ?? null, ended_at: ended });
    else if (managerResult === 'oom-kill') finish(id, 'failed', { cause: 'oom', signal: 'SIGKILL', ended_at: ended });
    else if (exit) finish(id, 'failed', { exit_code: exit.code, signal: exit.signal, cause: 'signal', ended_at: ended });
    // The manager saw the unit die by a signal or a non-zero exit with no exit.json (the wrapper was killed with the command).
    else if (['signal', 'exit-code', 'core-dump'].includes(managerResult)) finish(id, 'failed', { cause: managerResult === 'exit-code' ? 'exit_code' : 'signal', signal: Number(shown?.ExecMainStatus) === 9 ? 'SIGKILL' : null, ended_at: ended,
      ...(loaded && managerResult === 'exit-code' && Number(shown.ExecMainCode) === 1 ? { exit_code: Number(shown.ExecMainStatus) } : {}) });
    else if (r.state === 'starting' && !loaded) finish(id, 'lost', { cause: 'launch_unconfirmed', ended_at: ended });
    else finish(id, 'lost', { cause: exitRecordTampered(r) ? 'exit_record_unusable' : 'no_evidence', ended_at: ended });
    if (loaded && !activeNow && r.unit) await systemd.resetFailed(r.unit);
    return row(id);
  }
  function reconcileUnstarted(restarted = false) {
    for (const r of db.prepare("SELECT id,state,cancel_requested_at FROM lent_runs WHERE state IN ('queued','preparing')").all()) {
      if (launching.has(r.id) || (r.state === 'queued' && !r.cancel_requested_at && pending.has(r.id))) continue;
      try {
        finish(r.id, r.cancel_requested_at ? 'cancelled' : 'failed', {
          cause: r.cancel_requested_at ? (r.state === 'queued' ? 'cancelled_while_queued' : 'cancelled_before_launch') : restarted ? 'restarted_before_launch' : 'not_started',
          ended_at: iso(now()),
        });
      } catch (error) {
        log({ kind: 'lent_reconcile_failed', run_id: r.id, error: String(error.message).slice(0, 200) });
      }
    }
  }
  async function reconcileAll(restarted = false) {
    if(!canWrite())return;
    for (const r of db.prepare('SELECT * FROM lent_runs WHERE manifest_pending IS NOT NULL AND manifest_sha256 IS NULL').all()) {
      try { publishManifest(retryCapture(expireManifest(r, now()))); }
      catch (error) { log({ kind: 'lent_manifest_reconcile_failed', run_id: r.id, error: String(error.message).slice(0, 200) }); }
    }
    reconcileUnstarted(restarted);
    for (const r of db.prepare(`SELECT id FROM lent_runs WHERE state IN ('starting','working','stopping')`).all()) {
      try { await reconcile(r.id); } catch (error) { log({ kind: 'lent_reconcile_failed', run_id: r.id, error: String(error.message).slice(0, 200) }); }
    }
    await advance();
  }
  // Lost in-memory preparations cannot be launched again after restart.
  // Reconcile them one at a time, preserving any durable cancellation.
  async function recover() { await reconcileAll(true); }

  // ---- cancel ------------------------------------------------------------------------------------------------------------
  async function cancel(id, { worker } = {}) {
    if(!canWrite())throw new LentError('update_in_progress','The managed schema update is holding writes');
    const r = row(id);
    if (!r || (worker !== undefined && r.worker !== worker)) throw new LentError('run_not_found', 'no such run');
    if (TERMINAL.has(r.state)) throw new LentError('already_terminal', `run is already ${r.state}`);
    if (r.state === 'queued') {
      const result = db.prepare("UPDATE lent_runs SET cancel_requested_at=COALESCE(cancel_requested_at,?) WHERE id=? AND state='queued'").run(iso(now()), id);
      if (!result.changes) throw new LentError('run_state_changed', 'run changed while recording cancellation; read the current state');
      pending.delete(id);
      finish(id, 'cancelled', { cause: 'cancelled_while_queued', ended_at: iso(now()) });
      return row(id);
    }
    db.prepare('UPDATE lent_runs SET cancel_requested_at=COALESCE(cancel_requested_at,?) WHERE id=?').run(iso(now()), id);
    if (r.state === 'working' || r.state === 'starting') setState(id, 'stopping');
    if (r.unit) await systemd.stop(r.unit);
    const watch = setInterval(() => { reconcile(id).then(next => { if (!next || TERMINAL.has(next.state)) clearInterval(watch); }).catch(() => clearInterval(watch)); }, 500);
    watch.unref?.(); setTimeout(() => clearInterval(watch), 60_000).unref?.();
    return row(id);
  }

  // ---- retention ---------------------------------------------------------------------------------------------------------
  // Only an unreadable or raced entry makes the observed size incomplete; it is never counted as zero.
  const dirBytes = dir => {
    let bytes = 0;
    const walk = d => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name), info = fs.lstatSync(p);
        if (info.isDirectory()) walk(p);
        else if (info.isFile()) bytes += info.size;
      }
    };
    walk(dir);
    return bytes;
  };
  function expireManifest(r, t) {
    if (r.manifest_pending === '' && r.manifest_sha256 === null) {
      if (!hasDirectoryIdentity(r) || !Number.isSafeInteger(r.manifest_evidence_ms) || t - r.manifest_evidence_ms >= RETENTION.manifestRetryMs)
        return settleCapture(r);
      return r;
    }
    if (r.manifest_pending !== null && r.manifest_sha256 === null &&
        (!hasDirectoryIdentity(r) || !Number.isSafeInteger(r.manifest_evidence_ms) || t - r.manifest_evidence_ms >= RETENTION.manifestRetryMs)) {
      // An abandoned publication has no committed digest. Never promote a file
      // or publish different bytes; the owner read already says unavailable.
      db.prepare(`UPDATE lent_runs SET manifest_pending=NULL
        WHERE id=? AND manifest_pending=? AND manifest_sha256 IS NULL`).run(r.id, r.manifest_pending);
      return row(r.id);
    }
    return r;
  }
  function removeRunContents(fd, r, removeDirectory) {
    for (const name of fs.readdirSync(`/proc/self/fd/${fd}`)) {
      if (name !== GENERATION_MARKER && (removeDirectory || r.manifest_sha256 === null || name !== 'manifest.json'))
        fs.rmSync(heldPath(fd, name), { recursive: true, force: true });
    }
  }
  function cleanRun(r) {
    return withBoundRunDirectory(r, fd => removeRunContents(fd, r, false));
  }
  function expiryEntry(rootFd, id) {
    try { return { fd: openAt(rootFd, id, { directory: true }) }; }
    catch (error) {
      if (!['ENOENT','ENOTDIR','ELOOP'].includes(error?.code)) throw error;
      const entry = fs.lstatSync(heldPath(rootFd, id), { throwIfNoEntry: false });
      if (!entry) return { disposition: 'absent' };
      if (!entry.isDirectory()) return { disposition: 'replaced' };
      throw error;
    }
  }
  const expiryHeld = () => new Error('run cleanup finalization held');
  const privateDirectory = stat => process.getuid?.() !== undefined && stat.isDirectory() &&
    stat.uid === BigInt(process.getuid()) && (stat.mode & 0o7777n) === 0o700n;
  const entryStat = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const statIdentity = stat => stat && `${stat.dev}:${stat.ino}`;
  const only = (fd, name) => fs.readdirSync(`/proc/self/fd/${fd}`).every(item => item === name);
  function persistExpiry(r, previous, next) {
    // The Store opens its production SQLite connection with synchronous=FULL.
    // Never move evidence under an outer (not yet durable) transaction.
    if (db.isTransaction || db.prepare(`UPDATE lent_runs SET expiry_cleanup=? WHERE id=? AND state IN
        ('succeeded','failed','cancelled','timed_out','lost') AND manifest_pending IS NULL AND expiry_cleanup IS ?`)
        .run(JSON.stringify(next), r.id, previous).changes !== 1) throw expiryHeld();
  }
  function finalizeExpiry(rootFd, linked, r, hold, holdPath) {
    const parent = fs.fstatSync(rootFd, { bigint: true });
    if (!privateDirectory(parent) || !only(linked, GENERATION_MARKER)) throw expiryHeld();
    const marker = requireGeneration(linked, r.manifest_dir_generation);
    fs.mkdirSync(holdPath, { mode: 0o700 });
    const holdFd = openAt(rootFd, hold, { directory: true });
    try {
      const sidecar = fs.fstatSync(holdFd, { bigint: true });
      if (!privateDirectory(sidecar) || sidecar.dev !== parent.dev || !only(holdFd, null)) throw expiryHeld();
      fs.fsyncSync(linked);
      fs.fsyncSync(holdFd);
      fs.fsyncSync(rootFd);
      persistExpiry(r, null, { phase:'prepared', parent:statIdentity(parent), hold:statIdentity(sidecar),
        original:r.manifest_dir_identity, generation:r.manifest_dir_generation, marker });
    } finally { fs.closeSync(holdFd); }
    return resumeExpiry(rootFd, r, hold, holdPath, row(r.id).expiry_cleanup);
  }
  function resumeExpiry(rootFd, r, hold, holdPath, stored) {
    const j = JSON.parse(stored);
    const parent = fs.fstatSync(rootFd, { bigint: true });
    if (!['prepared','removed'].includes(j?.phase) || !privateDirectory(parent) || statIdentity(parent) !== j.parent ||
        j.original !== r.manifest_dir_identity || j.generation !== r.manifest_dir_generation ||
        !/^\d+:\d+$/.test(j.marker) || !/^\d+:\d+$/.test(j.hold)) throw expiryHeld();
    const ls = entryStat(holdPath);
    if (!ls) {
      if (j.phase !== 'removed') throw expiryHeld();
      fs.fsyncSync(rootFd);
      return 'removed';
    }
    const holdFd = openAt(rootFd, hold, { directory: true });
    try {
      const assertHold = () => {
        const stat = fs.fstatSync(holdFd, { bigint: true }), current = entryStat(holdPath);
        if (!privateDirectory(stat) || stat.dev !== parent.dev || !current || !privateDirectory(current) ||
            statIdentity(stat) !== j.hold || statIdentity(current) !== j.hold || !only(holdFd, GENERATION_MARKER)) throw expiryHeld();
      };
      const heldMarker = heldPath(holdFd, GENERATION_MARKER), original = heldPath(rootFd, r.id);
      const verifyMarker = fd => {
        if (requireGeneration(fd, j.generation) !== j.marker) throw expiryHeld();
      };
      assertHold();
      if (j.phase === 'prepared') {
        const entry = expiryEntry(rootFd, r.id);
        if (entry.disposition === 'replaced') throw expiryHeld();
        if (!entry.disposition) {
          const linked = entry.fd, localMarker = heldPath(linked, GENERATION_MARKER);
          try {
            const assertOriginal = () => {
              const current = entryStat(original);
              if (!current?.isDirectory() || statIdentity(current) !== j.original ||
                  directoryIdentity(linked) !== j.original || !only(linked, GENERATION_MARKER)) throw expiryHeld();
            };
            assertOriginal();
            if (entryStat(localMarker)) {
              verifyMarker(linked);
              if (entryStat(heldMarker)) throw expiryHeld();
              assertHold();
              fs.renameSync(localMarker, heldMarker);
            }
            verifyMarker(holdFd);
            fs.fsyncSync(holdFd);
            fs.fsyncSync(linked);
            assertOriginal(); assertHold();
            try { fs.rmdirSync(original); }
            catch (error) {
              // An ordinary busy refusal can restore the exact marker. A crash
              // after rmdir leaves it in escrow for recovery, not reconstruction.
              if (error?.code === 'EBUSY' && entryStat(original) && !entryStat(localMarker)) {
                assertOriginal(); assertHold(); verifyMarker(holdFd);
                fs.renameSync(heldMarker, localMarker);
                fs.fsyncSync(linked); fs.fsyncSync(holdFd);
              }
              throw error;
            }
          } finally { fs.closeSync(linked); }
        }
        assertHold(); verifyMarker(holdFd);
        fs.fsyncSync(rootFd);
        persistExpiry(r, stored, { ...j, phase:'removed' });
      }
      // Removal is durable before custody of the last marker is dropped.
      // Never reopen or mutate the original pathname after that commitment.
      assertHold();
      if (entryStat(heldMarker)) {
        verifyMarker(holdFd);
        fs.unlinkSync(heldMarker);
      }
      fs.fsyncSync(holdFd);
      assertHold();
      fs.rmdirSync(holdPath);
      fs.fsyncSync(rootFd);
      return 'removed';
    } finally { fs.closeSync(holdFd); }
  }
  function clearEmptyExpiryHold(rootFd, hold, holdPath, r) {
    // A pre-move failure may leave only the mkdir. Clearing that sidecar
    // does not grant authority from it: the original must still be bound.
    const held = () => new Error('run cleanup finalization held');
    const uid = process.getuid?.();
    const privateDirectory = stat => uid !== undefined && stat.isDirectory() &&
      stat.uid === BigInt(uid) && (stat.mode & 0o7777n) === 0o700n;
    const parent = fs.fstatSync(rootFd, { bigint: true });
    if (!privateDirectory(parent)) throw held();
    const holdFd = openAt(rootFd, hold, { directory: true });
    try {
      const sidecar = fs.fstatSync(holdFd, { bigint: true });
      if (!privateDirectory(sidecar) || sidecar.dev !== parent.dev) throw held();
      const contents = fs.opendirSync(`/proc/self/fd/${holdFd}`, { bufferSize: 1 });
      try { if (contents.readSync() !== null) throw held(); } finally { contents.closeSync(); }
      const original = expiryEntry(rootFd, r.id);
      if (original.disposition) throw held();
      try {
        if (directoryIdentity(original.fd) !== r.manifest_dir_identity) throw held();
        requireGeneration(original.fd, r.manifest_dir_generation);
        const linked = fs.lstatSync(holdPath, { bigint: true });
        if (!privateDirectory(linked) || linked.dev !== sidecar.dev || linked.ino !== sidecar.ino) throw held();
        // Nonrecursive: if emptiness changed, rmdir refuses. As with final
        // run removal, the private parent is owned by the bridge actor.
        fs.rmdirSync(holdPath);
        fs.fsyncSync(rootFd);
      } finally { fs.closeSync(original.fd); }
    } finally { fs.closeSync(holdFd); }
  }
  function removeExpiredRun(r) {
    if (!hasDirectoryIdentity(r) || !/^[a-f0-9]{16}$/.test(r.id) || r.dir !== runDir(r.id))
      throw new Error('run directory has no exact cleanup locator');
    const rootFd = openNoFollow(root, { directory: true });
    const hold = `.lent-cleanup-${r.id}`, holdPath = heldPath(rootFd, hold);
    try {
      if (r.expiry_cleanup !== null) return resumeExpiry(rootFd, r, hold, holdPath, r.expiry_cleanup);
      // Legacy interrupted marker movement must not rebind the original pathname.
      if (fs.lstatSync(holdPath, { throwIfNoEntry: false })) clearEmptyExpiryHold(rootFd, hold, holdPath, r);
      const entry = expiryEntry(rootFd, r.id);
      if (entry.disposition) return entry.disposition;
      const { fd } = entry;
      try {
        if (directoryIdentity(fd) !== r.manifest_dir_identity) return 'replaced';
        requireGeneration(fd, r.manifest_dir_generation);
        removeRunContents(fd, r, true);
        const current = expiryEntry(rootFd, r.id);
        if (current.disposition) return current.disposition;
        const linked = current.fd;
        try {
          if (directoryIdentity(linked) !== r.manifest_dir_identity) return 'replaced';
          requireGeneration(linked, r.manifest_dir_generation);
          finalizeExpiry(rootFd, linked, r, hold, holdPath);
          return 'removed';
        } finally { fs.closeSync(linked); }
      } finally { fs.closeSync(fd); }
    } finally { fs.closeSync(rootFd); }
  }
  function purge({ force = false, detailed = false } = {}) {
    const t = now(), purged = [], deferred = new Map();
    const hold = (id, code) => { if (!deferred.has(id)) deferred.set(id, { id, state:'retained', code }); };
    // Wrapper timestamps are presentation data. Rows without a bridge clock sort last.
    const terminal = db.prepare("SELECT * FROM lent_runs WHERE state IN ('succeeded','failed','cancelled','timed_out','lost') AND purged_at IS NULL AND expiry_cleanup IS NULL ORDER BY manifest_evidence_ms IS NULL, manifest_evidence_ms, rowid").all();
    const measured = [];
    for (const original of terminal) {
      let r;
      try { r = expireManifest(original, t); }
      catch { log({ kind:'lent_manifest_expiry_failed', run_id:original.id }); continue; }
      let size;
      // An unreadable inventory is not an empty one: hold this run rather than decide on partial bytes.
      try { size = withBoundRunDirectory(r, fd => dirBytes(`/proc/self/fd/${fd}`)); }
      catch { hold(r.id, 'lent_retention_inventory_unavailable'); continue; }
      measured.push({ r, size });
    }
    let total = measured.reduce((n, {size}) => n + size, 0);
    for (const { r, size } of measured) {
      if (r.manifest_pending !== null) continue;
      if (force || (Number.isSafeInteger(r.manifest_evidence_ms) && t - r.manifest_evidence_ms > RETENTION.logMs) || size > RETENTION.perRunBytes || total > RETENTION.totalBytes) {
        try { cleanRun(r); } catch { hold(r.id, 'lent_retention_output_cleanup_unconfirmed'); continue; }
        // Physical cleanup succeeded even if its receipt cannot be recorded.
        total -= size;
        try {
          if (db.prepare('UPDATE lent_runs SET purged_at=? WHERE id=?').run(iso(t), r.id).changes)
            purged.push(r.id);
        } catch { log({ kind:'lent_purge_mark_failed', run_id:r.id }); }
      }
    }
    for (const r of db.prepare("SELECT id,dir,manifest_pending,manifest_dir_identity,manifest_dir_generation,manifest_sha256,expiry_cleanup FROM lent_runs WHERE state IN ('succeeded','failed','cancelled','timed_out','lost') AND manifest_pending IS NULL AND ended_at IS NOT NULL AND COALESCE(manifest_evidence_ms, dalan_lent_exit_time_ms(ended_at)) < ? ORDER BY rowid").all(t - RETENTION.rowMs)) {
      try {
        // Legacy rows expire as metadata only. An exact bound row remains a
        // retry locator unless removed or its entry is proved absent/replaced.
        if (r.expiry_cleanup !== null && !hasDirectoryIdentity(r)) throw expiryHeld();
        if (hasDirectoryIdentity(r)) removeExpiredRun(r);
      } catch {
        log({ kind:'lent_purge_cleanup_held', run_id:r.id });
        hold(r.id, 'lent_retention_inventory_unavailable');
        continue;
      }
      try { db.prepare('DELETE FROM lent_runs WHERE id=?').run(r.id); }
      catch { log({ kind:'lent_purge_delete_failed', run_id:r.id }); hold(r.id, 'lent_retention_row_cleanup_unconfirmed'); }
    }
    for (const item of deferred.values()) log({ kind:'lent_retention_deferred', run_id:item.id, code:item.code });
    return detailed ? { purged, deferred:[...deferred.values()], inventory_complete:![...deferred.values()].some(d => d.code === 'lent_retention_inventory_unavailable') } : purged;
  }

  let timer = null;
  const startTimer = () => { timer ??= setInterval(() => { if(canWrite())reconcileAll().then(() => {if(canWrite())purge();}).catch(() => {}); }, reconcileMs); timer.unref?.(); };
  const stopTimer = () => { clearInterval(timer); timer = null; };
  const forRequest = requestId => db.prepare('SELECT * FROM lent_runs WHERE request_id=? ORDER BY created_at').all(requestId);
  return { start, advance, reconcile, reconcileAll, recover, cancel, purge, row, forRequest, startTimer, stopTimer, systemd, runDir, openRunManifest, openRunLog, openRunOut, listRunOut };
}
