import { AGENTS, agentMay } from './worker-signs.mjs';
import {assertBridgeDatabaseOpen, provisionEmptyBridgeDatabase, restoreRecoveryRequired} from './restore-start-fence.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';
import { defaultPath } from './paths.mjs';
import { managedServiceDataPath, matchesStoredServiceHome, serviceHomeDirectoryDigest, readServiceOperatorKey, readStoredServiceOwner, verifyManagedServiceOwner, restoredHomeRebindHint, rebindStoppedLegacyRollback } from './service-home-binding.mjs';
import { installPlanBindingMatches, installPlanFields, serviceInstallPlanDigest } from './service-plan-binding.mjs';
import { adminSocketPath } from './admin-socket.mjs';
import { redactSinkText } from './redaction.mjs';
import { initAsFiles, writeAtomic } from './as-files.mjs';
import { parseWorkers, addWorker, validWorkerName, lenderNames, forgetLenderName, NEW_WORKER } from './workers.mjs';
import { forgetWakeAddress, keepWakeAddress } from './signal.mjs';
import { loadCapacity } from './projects.mjs';
import { parseArgs } from '../scripts/live-trial/common.mjs';
import { buildQuery, closeExactRoute, ensureDurableRoute, explainRouteError, describeCandidate, describeDisclosure, gozarHomeFor, isPublished, requireExternalRoute, resolveGozar, resolveRouteWord, observeRetainedRoute, routeFailure, routeNotDispatched, setupNotTaken, sharedFolderRefusal } from './gozar-routes.mjs';
import { cliCommand, dalanOnPath, NPM_INSTALL_DALAN, onlyThroughNpx, packageInNpxCache, shellQuote, typedCommand } from './cli-name.mjs';
import { ownCommands } from './connect-cli.mjs';
import { docsUrl } from './docs-url.mjs';
import { routeCustodyPath } from './route-custody.mjs';
import { muteableTerminal, offerRouteSetup, runRouteSetup } from './route-setup.mjs';
import { readRouteSetting } from './route-setting.mjs';
import { observeServiceHome, homeStorageRefusal, storageObservationRecord } from './home-storage.mjs';
import { MANIFEST_SCHEMA, managedEntries, verifyManagedEntries, handEdited, driftRefusal } from './service-manifest.mjs';
import { acquirePrivateLock, acquireUpdateLock } from './service-update-lock.mjs';
import { autoUpdateUnits, previousAutoUpdateFiles, setAutoUpdate } from './service-auto-update.mjs';
import { installTrust, trustLines, SAME_UID_PLAN_LINE } from './service-trust.mjs';
import { setSteward } from './service-steward.mjs';
import { addressProblem, addressReport, addressText, isRemovedAddress, openServiceAddress, readAddress } from './service-address.mjs';
import { serviceHomeFor, readDefaultHome, recordDefaultHome, forgetDefaultHome, DEFAULT_SERVICE_HOME } from './default-home.mjs';
import { LOST_KEYS_SENTENCE, RECOVERY_NEW_HOME, findLostKeys } from './lost-keys.mjs';
import { systemdRecoveryCondition } from './service-recovery-exit.mjs';
import { REVOKE_KINDS, readRolesLeftActive, revokeRoles, assertExistingRoleStore } from './service-roles.mjs';
import { requireRecoveryReadback } from './service-recovery-custody.mjs';
import { launchdLabels, launchAgentsDir, servicePlist, updatePlist, preflightAgentFile, preflightAgentPreview, writeAgentFile, writeAgentPreviewFile, loadAgent, unloadAgent, removeAgents, stopAgentsForRemoval, lintPlist, isLoaded } from './service-launchd.mjs';

const REPO = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const SAFE_PATH = /^[A-Za-z0-9_@+=:,./-]+$/;
const DEFAULT_INSTALL_PORT = 8789;
const fail = message => { throw new Error(message); };

function parseOrigin(value) {
  let url;
  try { url = new URL(value); } catch { fail('--public-url must be an HTTPS origin'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || value !== url.origin) {
    fail('--public-url must contain only https://, a host and an optional port');
  }
  return url.origin;
}

// A local-only service answers on this computer's own loopback address. It has no route and no public name.
export const localOrigin = port => `http://127.0.0.1:${port}`;
export const isLocalOrigin = origin => /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin ?? '');

function parseTarget(value) {
  const match = /^((?:\d{1,3}\.){3}\d{1,3}):(\d{1,5})$/.exec(value ?? '');
  if (!match || isIP(match[1]) !== 4 || match[1].split('.').some(part => Number(part) > 255)) {
    fail('--target must be an IPv4 address and port, such as 127.0.0.1:8789');
  }
  const port = Number(match[2]);
  if (port < 1 || port > 65535) fail('--target port must be 1 through 65535');
  return { host: match[1], port, value: `${match[1]}:${port}` };
}

function validateTopology({ port, target, lanPort = null, verifyCmd }) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('--port must be a fixed port from 1024 through 65535');
  if (lanPort !== null && (!Number.isInteger(lanPort) || lanPort < 1024 || lanPort > 65535)) fail('--lan-port must be a port from 1024 through 65535');
  const direct = target.host === '127.0.0.1' && target.port === port;
  if (!direct && lanPort !== target.port) fail('a forwarded --target requires --lan-port matching its port');
  if (direct && lanPort !== null) fail('--lan-port needs a separate --target address and port');
  if (!direct && target.port === port && target.host === '0.0.0.0') fail('same-port --target must not use wildcard 0.0.0.0; it collides with the loopback listener');
  if (verifyCmd != null && (typeof verifyCmd !== 'string' || !verifyCmd.trim() || verifyCmd.length > 4096)) fail('--verify-cmd must be a nonempty command of at most 4096 characters');
  if (target.port !== port && !(typeof verifyCmd === 'string' && verifyCmd.trim())) fail('translated target ports require an explicit nonempty --verify-cmd; challenge verification binds the receiving port');
}

function parseOptions(argv, env) {
  const parsed = parseArgs(argv, {
    values: ['--home', '--public-url', '--port', '--target', '--worker', '--verify-cmd', '--route', '--lan-port'],
    flags: ['--local', '--write-units-only', '--enable-workspace', '--enable-t3', '--gozar', '--accept-same-uid', '--auto-update', '--no-auto-update', '--json', '--help'],
  });
  if (parsed._.length) fail(`unexpected argument ${parsed._[0]}`);
  if (parsed['--help']) return { help: true };
  if (parsed['--auto-update'] && parsed['--no-auto-update']) fail('choose --auto-update or --no-auto-update');
  const home = path.resolve(parsed['--home'] ?? serviceHomeFor(env));
  if (!SAFE_PATH.test(home)) fail('--home contains characters that cannot be written safely in a service definition');
  // `--route NAME` alone is the one-command install: Gozar supplies the public address and Dalan picks a loopback port.
  const local = parsed['--local'] === true;
  for (const flag of ['--public-url', '--target', '--lan-port', '--verify-cmd', '--route', '--gozar']) {
    if (local && parsed[flag] !== undefined && parsed[flag] !== false) fail(`--local keeps the bridge on this computer; it cannot be combined with ${flag}`);
  }
  const auto = !local && parsed['--public-url'] === undefined && parsed['--port'] === undefined && parsed['--target'] === undefined;
  if (auto && (parsed['--lan-port'] !== undefined || parsed['--verify-cmd'] !== undefined)) fail('--lan-port and --verify-cmd belong with an explicit --public-url, --port and --target');
  const origin = auto || local ? null : parseOrigin(parsed['--public-url']);
  // --local without --port picks a free port at install time, as the one-command install does.
  const port = auto || local && parsed['--port'] === undefined ? null : Number(parsed['--port']);
  if (port !== null && (!Number.isInteger(port) || port < 1024 || port > 65535)) fail('--port must be a fixed port from 1024 through 65535');
  const target = auto || local ? null : parseTarget(parsed['--target']);
  const lanPort = parsed['--lan-port'] === undefined ? null : Number(parsed['--lan-port']);
  if (!auto && !local) validateTopology({ port, target, lanPort, verifyCmd: parsed['--verify-cmd'] });
  const workers = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--worker') workers.push(argv[++i]);
    else if (argv[i].startsWith('--worker=')) workers.push(argv[i].slice('--worker='.length));
  }
  if (!workers.every(validWorkerName)) {
    fail('--worker must be a lowercase name of up to 32 letters, digits, - or _');
  }
  if (new Set(workers).size !== workers.length) fail('--worker names must be unique');
  if (parsed['--verify-cmd']?.length > 4096) fail('--verify-cmd is too long');
  const route = parsed['--route'];
  if (route !== undefined && (!route || route.startsWith('-'))) fail('--route must name a Gozar route');
  return { home, auto, local, homeExplicit: parsed['--home'] !== undefined, origin, port, target, lanPort, enableWorkspace: parsed['--enable-workspace'] === true, enableT3: parsed['--enable-t3'] === true, gozar: parsed['--gozar'] === true, sameUidAccepted: parsed['--accept-same-uid'] === true, workers, verifyCmd: parsed['--verify-cmd'] ?? null,
    route, autoUpdate: parsed['--auto-update'] ? true : parsed['--no-auto-update'] ? false : undefined,
    writeUnitsOnly: parsed['--write-units-only'] === true, json: parsed['--json'] === true };
}

function assertRealDirectoryPath(target, { owner = false } = {}) {
  const absolute = path.resolve(target), root = path.parse(absolute).root;
  let current = root, deepest = null;
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let info;
    try { info = fs.lstatSync(current); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (info.isSymbolicLink() || !info.isDirectory() || fs.realpathSync(current) !== current) {
      fail(`${current} is not a real directory; refusing to write through a symlink`);
    }
    deepest = { path: current, info };
  }
  if (owner && deepest && typeof process.getuid === 'function' && deepest.info.uid !== process.getuid()) fail(`${deepest.path} is not owned by the current user`);
}

function nodePath(execPath) {
  let real;
  try { real = fs.realpathSync(execPath); } catch { return execPath; }
  const userHome = os.userInfo().homedir || os.homedir();
  const candidates = ['/opt/homebrew/bin/node', '/usr/local/bin/node', path.join(userHome, '.local/share/mise/installs/node/lts/bin/node')];
  for (const candidate of candidates) {
    try { if (fs.realpathSync(candidate) === real) return candidate; } catch { /* candidate is not installed */ }
  }
  return execPath;
}

function pendingInstallPath(env, home) {
  const config = env.XDG_CONFIG_HOME || path.join(env.HOME ?? os.homedir(), '.config');
  return path.join(config, 'dalan', 'route-installs', createHash('sha256').update(home).digest('hex') + '.json');
}

function readPendingInstall(file) {
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (typeof value?.home !== 'string' || !path.isAbsolute(value.home) || typeof value.operationId !== 'string' ||
      !Number.isInteger(value.port) || value.port < 1024 || value.port > 65535) fail('The pending service route reference is invalid.');
  return value;
}

async function withRouteInstallLock(env, home, action, { cleanUp = false } = {}) {
  const file = pendingInstallPath(env, home);
  fs.mkdirSync(path.dirname(file), { mode: 0o700, recursive: true });
  const lock = file + '.lock.sqlite';
  const unlock = acquirePrivateLock(lock, 'another service install or uninstall is already running', { removable: true });
  try { return await action(); }
  finally {
    // An uninstall leaves nothing behind, unless a route operation is still recorded there. Deleted while the lock is held.
    const done = cleanUp && !fs.existsSync(file);
    try { if (done) fs.rmSync(lock, { force: true }); } finally { unlock(); }
    if (done) for (const dir of [path.dirname(file), path.dirname(path.dirname(file))]) {
      try { fs.rmdirSync(dir); } catch { break; } // not empty: something else is kept there
    }
  }
}

// A receipt may name its home through a symlink; compare resolved real paths, not spellings.
function sameHome(recordedHome, home) {
  if (typeof recordedHome !== 'string') return false;
  if (recordedHome === home) return true;
  try { return fs.realpathSync(recordedHome) === fs.realpathSync(home); } catch { return false; }
}

function readReceipt(home, file = defaultPath(home, '.config/dot-bridge', 'service-install.json')) {
  assertRealDirectoryPath(path.dirname(file));
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP') fail(`${file} must be a private regular file`);
    fail(`service receipt is missing or invalid: ${file}`);
  }
  try {
    const stat = fs.fstatSync(fd);
    const owned = typeof process.getuid !== 'function' || stat.uid === process.getuid();
    if (!stat.isFile() || !owned || stat.nlink!==1) fail(`${file} must be a private regular file`);
    if((stat.mode&0o7777)!==0o600)fs.fchmodSync(fd,0o600);
    let value;
    try { value = JSON.parse(fs.readFileSync(fd, 'utf8')); }
    catch { fail(`service receipt is missing or invalid: ${file}`); }
    if (!value || value.schema_version !== 1 || !sameHome(value?.home, home) || !value.unit) fail(`${file} has an unsupported service receipt`);
    return value;
  } finally { fs.closeSync(fd); }
}

function firstFreePort(start) {
  return new Promise((resolve, reject) => {
    const attempt = port => {
      if (port > 65535) return reject(new Error('no free port from 8789 upward'));
      const probe = net.createServer();
      probe.once('error', () => attempt(port + 1));
      probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(port)));
    };
    attempt(start);
  });
}

// A new service on a port that another program holds would start, fail and start again for ever.
function portIsTaken(port) {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', error => resolve(error.code === 'EADDRINUSE'));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(false)));
  });
}

export function unitName(home) { return `dalan-${createHash('sha256').update(home).digest('hex').slice(0, 10)}`; }

function unitFiles(o, { home, repo = REPO, node = nodePath(process.execPath), proxy = null, recover = true } = {}) {
  const name = unitName(home);
  for (const [label, value] of [['home', home], ['repo', repo], ['node', node]]) {
    if (!SAFE_PATH.test(value)) fail(`${label} contains characters that cannot be written safely in a systemd unit`);
  }
  const base = {
    [`${name}.service`]: [
      '[Unit]', 'Description=Dalan worker bridge', 'After=network-online.target', '', '[Service]',
      'TimeoutStartSec=20min',
      `WorkingDirectory=${repo}`, `ExecStart=${node} ${path.join(repo, 'src/server.mjs')}`,
      ...(recover === 'legacy-pre' ? [systemdRecoveryCondition(node, repo, home).replace('ExecCondition=', 'ExecStartPre=')]
        : recover ? [systemdRecoveryCondition(node, repo, home)] : []),
      `Environment=HOME=${home}`, 'Environment=NODE_ENV=production', 'Environment=DALAN_AUTH_MODE=builtin',
      'Environment=DALAN_BIND_HOST=127.0.0.1', `Environment=DALAN_GOZAR_SERVICE=${o.useGozar === false ? '0' : '1'}`, 'Environment=DALAN_CATALOG_PROFILE=stable',
      `Environment=DALAN_ENABLE_WORKSPACE=${o.enableWorkspace ? '1' : '0'}`, `Environment=DALAN_ENABLE_T3_TOOLS=${o.enableT3 ? '1' : '0'}`,
      `Environment=DALAN_PORT=${o.port}`, `Environment=PATH=${[path.dirname(node), '/usr/local/bin', '/usr/bin', '/bin'].join(':')}`,
      ...(o.local ? ['Environment=DALAN_LOOPBACK=1'] : []),
      `UnsetEnvironment=OPENAI_API_KEY ANTHROPIC_API_KEY ${o.local ? '' : 'DALAN_LOOPBACK '}DOT_BRIDGE_LOOPBACK DALAN_WORKERS_FILE DOT_BRIDGE_WORKERS_FILE DALAN_TRIAL_WORKER DOT_BRIDGE_TRIAL_WORKER`, 'Restart=on-failure', 'RestartSec=3', 'UMask=0077', '',
      '[Install]', 'WantedBy=default.target', '',
    ].join('\n'),
  };
  const enable = [`${name}.service`];
  const isDirect = o.target.host === '127.0.0.1' && o.target.port === o.port;
  if (!isDirect) {
    if (!proxy || !SAFE_PATH.test(proxy)) fail('systemd-socket-proxyd is required when --target is not 127.0.0.1:<port>');
    base[`${name}-target.socket`] = [
      '[Unit]', 'Description=Gozar target for Dalan', '', '[Socket]',
      `ListenStream=${o.target.host}:${o.target.port}`, 'FreeBind=true', '', '[Install]', 'WantedBy=sockets.target', '',
    ].join('\n');
    base[`${name}-target.service`] = [
      // PartOf stops this proxy with the bridge but never starts the bridge (Requires would start the old one in the middle of a
      // deploy). The socket unit stays bound while the bridge restarts; a call that arrives meanwhile activates this unit, which waits
      // for the bridge port, so the caller waits instead of getting a 502.
      '[Unit]', 'Description=Forward Gozar target to the Dalan bridge', `After=${name}.service`, `PartOf=${name}.service`, '', '[Service]',
      `ExecStartPre=/usr/bin/timeout 170 /bin/bash -c 'until exec 3<>/dev/tcp/127.0.0.1/${o.port}; do sleep 0.5; done'`, 'TimeoutStartSec=180',
      `ExecStart=${proxy} 127.0.0.1:${o.port}`, 'Restart=on-failure', '',
    ].join('\n');
    enable.push(`${name}-target.socket`);
  }
  return { files: base, enable, name };
}

function findProxy() {
  return ['/usr/lib/systemd/systemd-socket-proxyd', '/lib/systemd/systemd-socket-proxyd'].find(file => fs.existsSync(file)) ?? null;
}

// Format a reinstall refusal without making any worker-selection or grant changes.
export function reinstallWorkerConflictMessage(file, dropped, lenders) {
  if (lenders === null) return 'Dalan cannot read which workers were made for other people\'s computers, so it lists none. Run dalan doctor, then try again. A reinstall keeps every configured worker and its repository grants.';
  return `${file} already exists with worker${dropped.length === 1 ? '' : 's'} ${dropped.join(', ')}; pass the whole worker set or omit --worker. A reinstall keeps every configured worker and its repository grants (remove one with dalan worker remove)`;
}

function profileFor(home, workers, workspace = false) {
  const file = path.join(defaultPath(home, '.config/dot-bridge'), 'workers.json');
  if (fs.existsSync(file)) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600) fail(`${file} must be a private regular file`);
    let profile;
    try { profile = parseWorkers(JSON.parse(fs.readFileSync(file, 'utf8')), { builtin: true }); }
    catch (error) { fail(`${file} is not a built-in OAuth worker profile: ${error.message}`); }
    if (!profile.workers.size || profile.legacy) fail(`${file} must contain a built-in OAuth worker profile`);
    const configuredWorkers = [...profile.workers.keys()].sort();
    // A reinstall may ADD names (dalan worker add does the same); it never drops one, which would drop its repository grants.
    // Nobody names a lender's worker (app-approval.mjs) on a command line; it is kept like every other.
    const lenders = lenderNames(path.dirname(file));
    const dropped = configuredWorkers.filter(name => workers.length && !workers.includes(name) && !lenders?.has(name));
    if (dropped.length) {
      fail(reinstallWorkerConflictMessage(file, dropped, lenders));
    }
    const added = workers.filter(name => !configuredWorkers.includes(name));
    return { file, workers: [...configuredWorkers, ...added].sort(), existing: true, added };
  }
  if (!workers.length) fail(`no ${file}; run dalan service migrate-workers first or pass --worker NAME`);
  const value = { workers: Object.fromEntries(workers.map(name => [name, { repos: [], ...NEW_WORKER, ...(workspace ? { workspaceAllowed: true } : {}) }])), default_execution: 'none' };
  parseWorkers(value, { builtin: true });
  return { file, workers, value, existing: false };
}

const POLICY_HOME_FILES = new Set([
  'service-migration.json', 'workers.json', 'workers.json.bak', 'workers-audit.jsonl', 'workers-audit-checkpoint.sqlite',
  'workers-audit-checkpoint.sqlite-wal', 'workers-audit-checkpoint.sqlite-shm', 'workers-repos.json', 'limits.json', 'operator.key',
]);
const WORKSPACE_RUNTIME_DIRS = new Set(['artifacts', 'caches', 'host-receipts', 'materialized-candidates', 'mirrors', 'run', 'set-aside', 'worktrees']);
// A crash can leave the folder of one check there (src/workspace.mjs).
const isWorkspaceRuntimeDir = name => WORKSPACE_RUNTIME_DIRS.has(name) || /^candidate-check-[A-Za-z0-9]{6}$/.test(name);
const WORKSPACE_RUNTIME_FILES = new Map([['github-askpass', 0o700]]);

function installReceipt(home, configDir, o, workers, previous = null) {
  // An install from before the opt-in keeps its original plan digest; a fresh install records the opt-in, and a re-run keeps the recorded answer.
  const trust = previous && previous.isolation === undefined ? {} : installTrust({ local: o.local, ownerManagedOrigin: !o.auto, optIn: previous ? previous.opt_in : o.sameUidOptIn });
  return { schema_version: 1, install_phase: 'prepared', home, origin: o.origin, port: o.port, target: o.target.value, enable_workspace: !!o.enableWorkspace, enable_t3: !!o.enableT3,
    unit: unitName(home), workers: [...workers].sort(), ...trust, created_at: new Date().toISOString() };
}

function validateWorkspaceRuntime(home) {
  const scratch = path.join(home, '.tmp');
  const runtime = path.join(scratch, 'dalan');
  for (const directory of [scratch, runtime]) assertRealDirectoryPath(directory, { owner: true });
  const scratchEntries = fs.readdirSync(scratch);
  if (scratchEntries.length !== 1 || scratchEntries[0] !== 'dalan') fail(`${scratch} contains data outside Dalan runtime scratch`);
  if ((fs.lstatSync(runtime).mode & 0o777) !== 0o700) fail(`${runtime} must be private`);
  const runtimeEntries = fs.readdirSync(runtime).sort();
  for (const name of runtimeEntries) {
    const entry = path.join(runtime, name);
    if (!isWorkspaceRuntimeDir(name) && !WORKSPACE_RUNTIME_FILES.has(name)) fail(`${runtime} contains an unknown Dalan workspace entry`);
    const info = fs.lstatSync(entry);
    if (WORKSPACE_RUNTIME_FILES.has(name)) {
      const owned = typeof process.getuid !== 'function' || info.uid === process.getuid();
      if (!info.isFile() || info.isSymbolicLink() || !owned || (info.mode & 0o777) !== WORKSPACE_RUNTIME_FILES.get(name)) {
        fail(`${entry} must be a private regular Dalan file`);
      }
      continue;
    }
    assertRealDirectoryPath(entry, { owner: true });
    if ((info.mode & 0o777) !== 0o700) fail(`${entry} must be private`);
  }
}

// What may sit at the top of a service home. `update-backup.kept-*` is what a refused rollback leaves (src/service-update.mjs `keepForward`): the saved copy
// of the data from before the update. It is Dalan's own, so a reinstall over the home must not refuse it.
// `.bridge-restore-open.sqlite` is the lock that keeps a Store open and a restore apart (src/restore-start-fence.mjs); it is kept, never deleted.
const SERVICE_HOME_ENTRIES = ['.bridge-restore-open.sqlite', '.config', '.local', '.tmp', 'resource-url', 'logs', 'current', 'versions', 'requester-integrations', 'update-result.json', 'update-failed.json', 'update-transaction.json', 'update-backup', 'update-lock.sqlite', 'update-lock.sqlite-journal'];
export const isServiceHomeEntry = name => SERVICE_HOME_ENTRIES.includes(name) || /^update-backup\.kept-[0-9TZ]+-[0-9]+$/.test(name);
function checkHomeScope(home, configDir, o, workers) {
  if (!fs.existsSync(home)) return { receiptFile: path.join(configDir, 'service-install.json'), hasReceipt: false };
  const rootEntries = fs.readdirSync(home);
  if (!rootEntries.length) return { receiptFile: path.join(configDir, 'service-install.json'), hasReceipt: false };
  if (rootEntries.some(name => !isServiceHomeEntry(name))) fail(`${home} contains unrelated data; use a fresh home or one created by dalan service migrate-workers`);
  if (!rootEntries.includes('.config')) fail(`${home} has no Dalan config directory; refusing to adopt it`);
  const configRoot = path.join(home, '.config');
  if (fs.lstatSync(configRoot).isSymbolicLink() || !fs.lstatSync(configRoot).isDirectory()) fail(`${configRoot} must be a real directory`);
  const configEntries = fs.readdirSync(configRoot);
  const configName = path.basename(configDir);
  if (configEntries.some(name => name !== configName)) fail(`${home} contains config outside the service home; refusing to adopt it`);
  if (!configEntries.length) {
    if (rootEntries.includes('.local') || rootEntries.includes('.tmp') || rootEntries.includes('resource-url')) fail(`${home} already contains bridge data; use a fresh home or one created by dalan service migrate-workers`);
    return { receiptFile: path.join(configDir, 'service-install.json'), hasReceipt: false };
  }
  const configInfo = fs.lstatSync(configDir);
  if (configInfo.isSymbolicLink() || !configInfo.isDirectory()) fail(`${configDir} must be a real directory`);
  const receiptFile = path.join(configDir, 'service-install.json');
  let entries = fs.readdirSync(configDir);
  if (entries.includes('limits.json')) {
    const file = path.join(configDir, 'limits.json'), info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || (typeof process.getuid === 'function' && info.uid !== process.getuid()) || (info.mode & 0o777) !== 0o600) fail(`${file} must be a private regular file`);
    loadCapacity(file);
  }
  const hasReceipt = entries.includes('service-install.json');
  if (!hasReceipt && rootEntries.some(name => !['.config', '.local', '.tmp', 'resource-url', 'logs'].includes(name))) fail(`${home} contains update data without a service receipt`);
  if (hasReceipt) {
    const existing = readReceipt(home, receiptFile);
    if (!existing) fail(`service receipt changed during install preflight: ${receiptFile}`);
    const homeBinding = serviceHomeDirectoryDigest(home, configDir);
    if (!homeBinding || !matchesStoredServiceHome(existing, homeBinding)) {
      fail(restoredHomeRebindHint(o.home,configDir,defaultPath(o.home,'.local/share/dot-bridge'),existing) ?? 'this is no longer the inspected service home; refusing to change its install record');
    }
    const data=managedServiceDataPath(home,defaultPath(home,'.local/share/dot-bridge'),existing);
    if (Object.hasOwn(existing,'install_owner_sha256')||readStoredServiceOwner(data)!==null)
      verifyManagedServiceOwner(home,configDir,readServiceOperatorKey(configDir),existing,data);
    if (!installPlanBindingMatches(existing)) fail('the service receipt no longer matches the inspected install plan; refusing to change it');
    const wanted = installReceipt(home, configDir, o, workers);
    for (const field of installPlanFields) {
      // dalan worker add leaves workers.json ahead of the receipt; the install records the added names.
      if (field === 'workers' && Array.isArray(existing.workers) && existing.workers.every(name => wanted.workers.includes(name))) continue;
      if (JSON.stringify(existing[field]) !== JSON.stringify(wanted[field])) fail(`${receiptFile} belongs to a different service configuration (${field}); refusing to change it${field === 'enable_workspace' ? '. To change repository tools on an installed service, run dalan service workspace on|off' : ''}`);
    }
    if (rootEntries.includes('.tmp')) validateWorkspaceRuntime(home);
    if (rootEntries.includes('.local')) assertRealDirectoryPath(defaultPath(home, '.local/share/dot-bridge'));
    return { receiptFile, hasReceipt, receipt: existing, homeBinding };
  }
  if (rootEntries.includes('.local') || rootEntries.includes('.tmp') || rootEntries.includes('resource-url')) fail(`${home} already contains bridge data; use a fresh home or one created by dalan service migrate-workers`);
  // A crash between staging and publishing a receipt leaves service-install.json.<hex>.tmp; it is ours and never adopted.
  entries = entries.filter(name => !/^service-install\.json\.[0-9a-f]{16}\.tmp$/.test(name));
  for (const name of entries) {
    if (POLICY_HOME_FILES.has(name) || hasReceipt && name === 'service-install.json') continue;
    fail(`${configDir}/${name} is outside a fresh or migrated policy-only home; refusing to adopt it`);
  }
  if (entries.length && !entries.includes('workers.json')) fail(`${configDir} has no worker policy; refusing to adopt it`);
  return { receiptFile, hasReceipt };
}

function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try { fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o600 || fs.readFileSync(file, 'utf8') !== text) {
      fail(`${file} already exists with different or unsafe contents; refusing to replace it`);
    }
  }
}

// The strict receipt reader requires exactly 0600. Set it on the staged inode
// before publishing, even when the inherited umask masks owner bits.
function writeServiceReceipt(file, text, create = false) {
  const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (create) {
      // Preserve first-install exclusive creation: do not replace an existing receipt.
      try { fs.linkSync(temp, file); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        writePrivate(file, text);
      }
    } else {
      fs.renameSync(temp, file);
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function prepareHome(o, profile) {
  fs.mkdirSync(o.home, { recursive: true, mode: 0o700 });
  fs.chmodSync(o.home, 0o700);
  const config = defaultPath(o.home, '.config/dot-bridge');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  // A name the owner writes is the owner's, also if a click once made it (a lost worker file leaves that record behind).
  if (!profile.existing) {
    for (const name of profile.workers) forgetLenderName(config, name);
    writePrivate(profile.file, `${JSON.stringify(profile.value, null, 2)}\n`);
  }
  for (const name of profile.added ?? []) addWorker(profile.file, name, {}, names => { const lent = lenderNames(config); keepWakeAddress(config, names.filter(other => !lent?.has(other))); forgetLenderName(config, name); forgetWakeAddress(config, name); });
  initAsFiles(config, { publicUrl: o.origin, loopback: o.local === true });
  const envFile = path.join(config, 'env');
  if (!fs.existsSync(envFile)) writePrivate(envFile, `BRIDGE_PATH_SECRET=${randomBytes(32).toString('hex')}\n`);
  const envInfo = fs.lstatSync(envFile);
  const envText = fs.readFileSync(envFile, 'utf8');
  const secret = /^BRIDGE_PATH_SECRET=([a-f0-9]{64})\n?$/.exec(envText)?.[1];
  if (!envInfo.isFile() || envInfo.isSymbolicLink() || (envInfo.mode & 0o777) !== 0o600 || !secret) fail(`${envFile} is not a private bridge secret file`);
  const resourceFile = path.join(o.home, 'resource-url');
  return { config, resourceFile, secret };
}

function writeUnits(dir, files, replaceable = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name);
    try { fs.writeFileSync(file, text, { mode: 0o644, flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const actual = fs.lstatSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null;
      if (actual === text) continue;
      // Only the exact known-older generated text the caller recognised (M-503) is upgraded in place.
      if (replaceable[name] !== undefined && actual === replaceable[name]) { writeAtomic(file, text); fs.chmodSync(file, 0o644); continue; }
      fail(`${file} already exists with different contents; refusing to replace it`);
    }
  }
}

function writeUnitPreview(dir, files) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hasExactUnit = (file, text) => {
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info) return false;
    if (!info.isFile() || fs.readFileSync(file, 'utf8') !== text) {
      fail(`${file} already exists with different contents; refusing to replace it`);
    }
    return true;
  };
  const missing = Object.entries(files).filter(([name, text]) => !hasExactUnit(path.join(dir, name), text));
  if (!missing.length) return;
  const staging = fs.mkdtempSync(path.join(dir, '.dalan-unit-preview-'));
  try {
    // Do not expose any new unit name until every absent unit has been written in full.
    for (const [name, text] of missing) fs.writeFileSync(path.join(staging, name), text, { mode: 0o644, flag: 'wx' });
    for (const [name, text] of missing) {
      const file = path.join(dir, name);
      try { fs.linkSync(path.join(staging, name), file); }
      catch (error) {
        if (error.code !== 'EEXIST' || !hasExactUnit(file, text)) throw error;
      }
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

// Without lingering, systemd stops the user's services at logout and does not start them after a reboot until the user logs in.
// A failed check is silent: the warning is advice, never a reason to fail the install.
function lingerWarning(env, spawn) {
  let user;
  try { user = env.USER || env.LOGNAME || os.userInfo().username; } catch { return null; }
  if (!user || !/^[A-Za-z0-9._-]+$/.test(user)) return null;
  const result = spawn('loginctl', ['show-user', user, '-p', 'Linger'], { encoding: 'utf8', env, timeout: 10000 });
  if (result?.error || result?.status !== 0 || !/^Linger=no\s*$/m.test(result.stdout ?? '')) return null;
  return `Linger is off for ${user}, so the bridge stops when you log out and does not start after a reboot until you log in. Fix: loginctl enable-linger ${user}`;
}

// The one command that makes a running service re-read workers.json; null when this home has no service receipt.
export function serviceRestartCommand(home, { platform = process.platform, uid = process.getuid?.() } = {}) {
  let receipt;
  try { receipt = readReceipt(home); } catch { return null; }
  if (!receipt?.unit) return null;
  return platform === 'darwin' ? `launchctl kickstart -k user/${uid}/${launchdLabels(receipt.unit).service}` : `systemctl --user restart ${receipt.unit}.service`;
}

function runCommand(command, args, { env, spawn = spawnSync, timeout = 30000 } = {}) {
  const result = spawn(command, args, { encoding: 'utf8', env, timeout, maxBuffer: 1024 * 1024 });
  if (result.error) {
    const code = /^[A-Z][A-Z0-9_]+$/.test(result.error.code ?? '') ? result.error.code : 'spawn_failed';
    throw new Error(`${command} ${args.join(' ')} could not run (${code})`);
  }
  if (result.status !== 0) {
    const status = Number.isInteger(result.status) ? result.status : (result.signal ?? 'unknown');
    const details = redactSinkText((result.stderr || result.stdout || '').replace(/\/[a-f0-9]{64}\/mcp\b/gi, '/<secret>/mcp')).trim().slice(0, 1000);
    throw new Error(`${command} ${args.join(' ')} failed (exit ${status})${details ? `: ${details}` : ''}`);
  }
  return result.stdout ?? '';
}

export function socketIsReady(socketPath, timeoutMs = 30000) {
  return new Promise(resolve => {
    const deadline = performance.now() + timeoutMs;
    const attempt = () => {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return resolve(false);
      const probe = net.connect(socketPath);
      let settled = false;
      const done = ready => {
        if (settled) return;
        settled = true;
        probe.destroy();
        const left = deadline - performance.now();
        if (left <= 0) resolve(false);
        else if (ready) resolve(true);
        else setTimeout(attempt, Math.min(200, Math.ceil(left)));
      };
      probe.once('connect', () => done(true));
      probe.once('error', () => done(false));
      probe.setTimeout(Math.min(1000, Math.ceil(remaining)), () => done(false));
    };
    attempt();
  });
}

// Gozar refuses a state path whose ancestors are writable by group or others, but only
// when `service add` runs, after the bridge is already started. Apply the same rule first.
function assertGozarStatePath(env, again) {
  const stateHome = env.GOZAR_HOME ?? path.join(env.HOME ?? os.homedir(), '.local', 'state', 'gozar');
  const refusal = sharedFolderRefusal(stateHome, again);
  if (refusal) throw refusal;
  let canonical = path.resolve(stateHome);
  const missing = [];
  for (;;) {
    try { canonical = path.join(fs.realpathSync(canonical), ...missing); break; }
    catch (error) {
      if (error.code !== 'ENOENT') return; // Gozar reports other failures itself.
      const parent = path.dirname(canonical);
      if (parent === canonical) return;
      missing.unshift(path.basename(canonical));
      canonical = parent;
    }
  }
  const uid = process.getuid();
  const chain = [];
  for (let dir = canonical; ; dir = path.dirname(dir)) { chain.unshift(dir); if (path.dirname(dir) === dir) break; }
  for (const dir of chain) {
    let stat;
    try { stat = fs.lstatSync(dir); } catch { return; }
    const rootSticky = stat.uid === 0 && (stat.mode & 0o1000);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail(`Gozar refuses its state path: ${dir} must be a real directory. Set GOZAR_HOME to a private directory, then retry.`);
    if (stat.uid !== 0 && stat.uid !== uid) fail(`Gozar refuses its state path: ${dir} must be owned by you or root. Set GOZAR_HOME to a directory you own, then retry.`);
    if ((stat.mode & 0o022) && !rootSticky) fail(`Gozar refuses its state path: ${dir} is writable by group or others. Run: chmod go-w ${dir}   (then retry service install)`);
  }
}

export async function installService(o, seams = {}) {
  const env = seams.env ?? process.env;
  if (!path.isAbsolute(o.home) || !SAFE_PATH.test(o.home)) fail('--home must be an absolute service-safe path');
  return o.writeUnitsOnly ? installServiceLocked(o, seams) : withRouteInstallLock(env, o.home, () => installServiceLocked(o, seams));
}

// A supplied address does not silently opt into a provider or strand a route.
export function serviceUsesRouteProvider({external,gozar,previous,pending}) {
  if(!external||gozar===true)return true;
  if(previous?.route_handle||pending) fail('This home still has a provider route or pending install. Resolve that exact route separately, or opt in explicitly with --gozar.');
  return false;
}

const PROVIDER_LIST = 'https://github.com/tnunamak/gozar/blob/main/docs/providers.md';
export const noLastingRouteMessage = (worker = 'assistant', lacksOnlySetup = [], workspace = false) => [
  'This computer has no lasting public address yet, so nothing was installed. Choose by where your agent runs:',
  `  1. On this computer (Claude Code, Codex CLI, opencode): no public address is needed. Run: dalan service install --worker ${worker} --local${workspace ? ' --enable-workspace' : ''}`,
  '  2. Hosted (ChatGPT, Claude, Muse): you need an address that stays the same. Set up a provider on this computer, then run this command again and connect your agent again.',
  ...lacksOnlySetup.map(p => `     ${p.label}: ${p.cost.replace(/\.$/, '')}. Next: ${p.nextStep || PROVIDER_LIST}`),
  ...(!lacksOnlySetup.length ? [`     What each provider needs: ${PROVIDER_LIST}`] : []),
  `  3. Already run an HTTPS address? See ${docsUrl('docs/service-setup.md', 'how-your-bridge-gets-a-public-address')} before running dalan service install --worker ${worker}${workspace ? ' --enable-workspace' : ''} --public-url https://HOST --port 8789 --target 127.0.0.1:8789`,
  'While this computer sleeps, a hosted agent cannot reach Dalan. Waiting jobs may expire.',
  'To try a hosted agent first, without an account for the address: dalan try --public',
].join('\n');

// The last screen of a local install. `dalan worker run` opens its own sign-in, so no `connect start` stands before it. The
// lines name the home when a plain `dalan` uses another one.
export const localNextLines = ({ worker, home, env = process.env }) => {
  const other = readDefaultHome(env) === home ? '' : `DALAN_HOME=${SAFE_PATH.test(home) ? home : shellQuote(home)}`;
  const dalan = other ? `${other} dalan` : 'dalan', npx = onlyThroughNpx(process.argv[1], env), found = dalanOnPath(env);
  return [
    'Next: start the agent that will do the jobs, and leave it running in a terminal.',
    `${agentMay(false)}`,
    `  ${dalan} worker run ${worker} -- ${AGENTS.find(agent => agent.program === 'claude').run}`,
    '  With opencode 2, put this after the two dashes: opencode run --standalone --auto (opencode 1: without --standalone)',
    '  The first time, it asks you to type six characters that it shows.',
    // The plugin, as in the README: only with it does Claude Code hand out work by itself. It starts a plain `dalan`, so where
    // that is not on the PATH, or means another home, Claude Code gets the tools alone.
    ...(other || npx || !found ? ['Then let the agent you work in send it jobs. For Claude Code:',
      `  claude mcp add --scope user dalan ${other ? `--env ${other} ` : ''}-- ${npx ? 'npx -y @tnunamak/dalan' : found ? '"$(command -v dalan)"' : cliCommand(process.argv[1], env)} mcp`,
      '  If you added a trial of Dalan to Claude Code before, that entry still wins in its project. In each folder where you added it, run:',
      '  claude mcp remove dalan --scope local',
    ] : ['Then let the agent you work in hand out work by itself. For Claude Code:',
      '  claude plugin install dalan --marketplace tnunamak/dalan',
      '  If you added Dalan to Claude Code before with "claude mcp add", take that entry out, in the folder where you added it:',
      '  claude mcp remove dalan',
    ]),
    `  For another agent: ${dalan} setup --client NAME (names: dalan setup --help)`,
    `Codex CLI, or another agent that signs in to Dalan by itself, as the worker: ${docsUrl('docs/worker-clients.md')}`,
    `If something does not work: ${dalan} doctor`,
  ].map(line => ownCommands(line, { ...env, DALAN_HOME: undefined }));
};

async function installServiceLocked(o, seams) {
  const env = seams.env ?? process.env;
  const platform = seams.platform ?? process.platform;
  if (!['linux', 'darwin'].includes(platform)) fail('dalan service install needs Linux with a systemd user manager or macOS with launchd');
  const mac = platform === 'darwin';
  assertRealDirectoryPath(path.dirname(o.home), { owner: true });
  assertRealDirectoryPath(o.home, { owner: true });
  // Refuse a synced or network home before anything is written. An unobservable home installs, and the receipt says so.
  const storage = observeServiceHome(o.home, { platform, observe: seams.observeHomeStorage, statfs: seams.statfs, exists: seams.exists });
  const storageRefusal = homeStorageRefusal(storage);
  if (storageRefusal) fail(storageRefusal);
  const storageFields = { storage_class: storage.supported === true ? 'local-unsynced' : 'unobserved', storage_observation: storageObservationRecord(storage) };
  // A public route is allocated after the preflight checks pass. Later writes or startup can still fail.
  // A home installed with --local stays local: a rerun without the flag keeps it, and a public address needs its own install.
  const recorded = readReceipt(o.home);
  if (!o.local && isLocalOrigin(recorded?.origin)) {
    if (!o.auto || o.route !== undefined || o.gozar) fail(`${o.home} is a local-only service. For a hosted agent, install a second service with --home DIR, or run dalan service uninstall first`);
    o = { ...o, auto: false, local: true };
  }
  // Repository tools that were turned on later (`dalan service workspace on`) stay on when the same command runs again.
  if (recorded?.enable_workspace === true && !o.enableWorkspace) o = { ...o, enableWorkspace: true };
  if (o.local) {
    if (recorded?.origin && !isLocalOrigin(recorded.origin)) fail(`${o.home} is a service with the public address ${recorded.origin}. For a local-only service, install a second one with --home DIR`);
    const port = o.port ?? recorded?.port ?? (o.writeUnitsOnly ? DEFAULT_INSTALL_PORT : await (seams.freePort ?? firstFreePort)(DEFAULT_INSTALL_PORT));
    o = { ...o, origin: localOrigin(port), port, target: parseTarget(`127.0.0.1:${port}`) };
  }
  const saved = !o.writeUnitsOnly && o.auto && o.route === undefined ? readRouteSetting(env) : null;
  const external = !o.auto;
  const pendingPath = o.writeUnitsOnly ? null : pendingInstallPath(env, o.home);
  const persisted = o.auto ? readReceipt(o.home) : null;
  let pending = pendingPath === null ? null : readPendingInstall(pendingPath);
  let gozar, allocated, allocate = false;
  if (o.auto) {
    // The one-command install: reuse the port and address a previous run recorded, or pick a free port now and ask Gozar for
    // the address once every check has passed.
    const prior = persisted;
    if (prior?.origin && prior.port) o = { ...o, origin: prior.origin, port: prior.port, target: parseTarget(prior.target) };
    else {
      // Offline preparation proposes the ordinary default without binding a
      // socket. Only a real install looks for an available port or route.
      const port = o.writeUnitsOnly ? DEFAULT_INSTALL_PORT
        : pending?.port ?? await (seams.freePort ?? firstFreePort)(DEFAULT_INSTALL_PORT);
      o = { ...o, origin: null, port, target: parseTarget(`127.0.0.1:${port}`) };
      allocate = !o.writeUnitsOnly;
    }
  }
  const target = parseTarget(typeof o.target === 'string' ? o.target : `${o.target?.host}:${o.target?.port}`);
  o = { ...o, target };
  validateTopology(o);
  if (external && !o.writeUnitsOnly && o.target.port !== o.port) {
    fail('Route proof requires the target and Dalan listener to use the same port. A custom verification command cannot publish the address.');
  }
  const profile = profileFor(o.home, o.workers ?? [], o.enableWorkspace);
  assertRealDirectoryPath(path.dirname(profile.file));
  const unitDir = mac ? launchAgentsDir(env) : path.join(env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(os.homedir(), '.config'), 'systemd/user');
  assertRealDirectoryPath(unitDir, { owner: true });
  const configDir = path.dirname(profile.file);
  const homeScope = checkHomeScope(o.home, configDir, o, profile.workers);
  // A home that holds encrypted bridge data but no key cannot start. Say so plainly instead of failing later in the bridge.
  const lostKeys = findLostKeys({ dataRoot: defaultPath(o.home, '.local/share/dot-bridge'), configRoot: configDir });
  if (lostKeys?.lost) throw Object.assign(new Error(`${LOST_KEYS_SENTENCE} (${lostKeys.detail})`), { recovery: RECOVERY_NEW_HOME });
  if (lostKeys) fail(lostKeys.detail);
  if (mac && !(o.target.host === '127.0.0.1' && o.target.port === o.port)) fail('on macOS the target must be 127.0.0.1:<port> (the same as --port)');
  const proxy = o.target.host === '127.0.0.1' && o.target.port === o.port ? null : (seams.proxy ?? findProxy());
  const repo = seams.repo ?? REPO, node = seams.node ?? nodePath(process.execPath);
  const receiptFile = homeScope.receiptFile;
  const previous = homeScope.receipt ?? null;
  const autoUpdate = o.autoUpdate ?? previous?.auto_update ?? false;
  o = { ...o, useGozar: serviceUsesRouteProvider({external,gozar:o.gozar,previous,pending}) };
  const gozarHome = o.useGozar&&!o.writeUnitsOnly ? (saved?.gozarHome ?? gozarHomeFor(env)) : null;
  const current = path.join(o.home, 'current');
  const hasCurrent = fs.existsSync(current) || (() => { try { fs.lstatSync(current); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } })();
  if (hasCurrent && !fs.lstatSync(current).isSymbolicLink()) fail(`${current} must be the service package symlink`);
  // A package inside a Node version's own folder (nvm, fnm, volta, asdf) goes away with that Node; the link then leads nowhere.
  const currentLost = hasCurrent && !fs.existsSync(current) && fs.existsSync(repo);
  const name = unitName(o.home), labels = launchdLabels(name);
  let files, enable = [];
  if (mac) files = { [`${labels.service}.plist`]: servicePlist({ unit: name, node, home: o.home, port: o.port, enableWorkspace: o.enableWorkspace, enableT3: o.enableT3, gozarService: o.useGozar !== false, local: o.local === true }) };
  else {
    ({ files, enable } = unitFiles(o, { home: o.home, repo: current, node, proxy }));
    Object.assign(files, autoUpdateUnits({ home: o.home, unit: name, node }).files);
  }
  let replaceLegacyUnit = false;
  let updateNeedsReplace = false;
  const replaceableUnits = {};
  const nodeMoved = !!previous?.node && previous.node !== node;
  // A generated unit the owner edited by hand is never overwritten. A receipt without a manifest has nothing to compare.
  // launchd plists are recorded as managed entries too, so the same fence covers them.
  if (!o.writeUnitsOnly && previous) {
    const edited = handEdited(verifyManagedEntries(previous));
    if (edited.length) fail(driftRefusal(edited[0]));
  }
  // Check every collision before creating the bridge home or the first unit file.
  if (mac && !o.writeUnitsOnly) {
    // Disabling also touches the update agent; refuse an unowned plist before route allocation.
    const updateDiffers = preflightAgentFile(path.join(unitDir, `${labels.update}.plist`), updatePlist({ unit: name, node, home: o.home }));
    updateNeedsReplace = autoUpdate && updateDiffers;
  }
  for (const [filename, text] of Object.entries(files)) {
    const file = path.join(unitDir, filename);
    if (mac) {
      if (o.writeUnitsOnly) preflightAgentPreview(file, text);
      else preflightAgentFile(file, text);
      continue;
    }
    if (fs.existsSync(file) && (!fs.lstatSync(file).isFile() || fs.readFileSync(file, 'utf8') !== text)) {
      const actual = fs.lstatSync(file).isFile() ? fs.readFileSync(file, 'utf8') : '';
      const oldRepo = actual.match(/^WorkingDirectory=(.+)$/m)?.[1];
      const oldNode = actual.match(/^ExecStart=(\S+) /m)?.[1];
      const usable = value => !!value && path.isAbsolute(value) && SAFE_PATH.test(value);
      const generated = filename === `${name}.service` && previous && usable(oldRepo) && usable(oldNode);
      // Units generated before 0.9.92 have no start timeout line; they are the same generated unit.
      const withoutStartTimeout = unit => unit.replace('TimeoutStartSec=20min\n', '');
      const expected = generated && [true, false, 'legacy-pre'].some(recover => {
        const former = unitFiles(o, { home: o.home, repo: oldRepo, node: oldNode, proxy, recover }).files[filename];
        return actual === former || actual === withoutStartTimeout(former);
      });
      // The exact unit this release generates, as 0.9.91 and earlier wrote it without the start timeout, upgrades in place.
      if (filename === `${name}.service` && actual === withoutStartTimeout(text)) replaceableUnits[filename] = actual;
      // Only an exact generated unit can be enrolled or retried after interruption: a former form, or today's form with the
      // path of a Node or a package that has moved since.
      else if (expected) replaceLegacyUnit = true;
      // M-503: the exact update unit an earlier release generated (old TimeoutStartSec) upgrades in place; any
      // other differing text, including a hand edit of that older unit, is still refused.
      else if (previousAutoUpdateFiles({ home: o.home, unit: name, node }).some(former => actual === former[filename])) replaceableUnits[filename] = actual;
      // The update unit names the package only through `current`, so in a generated one only the Node path can differ.
      else if (previous && usable(oldNode) && [autoUpdateUnits({ home: o.home, unit: name, node: oldNode }).files, ...previousAutoUpdateFiles({ home: o.home, unit: name, node: oldNode })]
        .some(former => actual === former[filename])) replaceableUnits[filename] = actual;
      else fail(`${file} already exists with different contents; refusing to overwrite it`);
    }
  }
  if (mac && !o.writeUnitsOnly && preflightAgentFile(path.join(unitDir, `${labels.service}.plist`), files[`${labels.service}.plist`])) {
    isLoaded(labels.service, seams.launchd);
  }
  if (updateNeedsReplace) isLoaded(labels.update, seams.launchd);
  if (o.writeUnitsOnly) {
    if (replaceLegacyUnit || Object.keys(replaceableUnits).length) fail('rerun without --write-units-only to enroll an existing service for updates');
    if (mac) {
      for (const [filename, text] of Object.entries(files)) writeAgentPreviewFile(path.join(unitDir, filename), text);
    } else writeUnitPreview(unitDir, files);
    return { schema_version: 1, home: o.home, unit: mac ? labels.service : `${name}.service`, units: Object.keys(files), target: o.target.value, started: false, route: null, port_checked: false };
  }
  if (o.useGozar) {
    gozar = seams.gozar ?? await resolveGozar({ env, home: previous?.gozar_home ?? pending?.home ?? gozarHome, custody: previous?.route_custody });
    assertGozarStatePath({ ...env, GOZAR_HOME: previous?.gozar_home ?? pending?.home ?? gozarHome }, o.again ?? `${cliCommand(process.argv[1], env)} service install`);
  }
  const needsEnrollmentRestart = replaceLegacyUnit || nodeMoved || currentLost || !!previous && (!previous.repo || previous.enrollment_pending === true || previous.install_owner_sha256===undefined);
  const spawn = seams.spawn ?? spawnSync;
  const warnings = [];
  if (!mac) {
    try { runCommand('systemctl', ['--user', 'show-environment'], { env, spawn }); }
    catch (error) { fail(`the user systemd manager is not reachable (${error.message}). Run \`systemctl --user status\` to see why; a login session or \`loginctl enable-linger\` may be needed.`); }
  }
  // An installed service holds its own port. A test that replaces the service manager starts no service, so it needs no port.
  if (!previous && await (seams.portIsTaken ?? (seams.spawn ? async () => false : portIsTaken))(o.port))
    fail(`another program on this computer uses port ${o.port}, so nothing was installed. Stop that program (on Linux, \`ss -ltnp\` names it; a trial of Dalan ends with Ctrl-C), or choose another port with --port, and in --target and your own server if you set them.`);
  if (!mac) { const linger = lingerWarning(env, spawn); if (linger) warnings.push(linger); }
  const routeHome = o.useGozar ? previous?.gozar_home ?? pending?.home ?? gozarHome : null;
  const custody = o.useGozar ? previous?.route_custody ?? routeCustodyPath({ HOME: os.homedir(), ...env }, routeHome) : null;
  const consent = seams.consent ?? (async () => fail('A durable route needs your explicit approval in a terminal.'));
  const setup = seams.setup && (candidate => seams.setup({ gozar, candidate, home: routeHome, env }));
  const allocateRoute = async origin => {
    const remember = ref => {
      const next = { ...ref, port: o.port };
      writeAtomic(pendingPath, JSON.stringify(next));
      pending = next;
    };
    if (pending) {
      const observed = await observeRetainedRoute(gozar, pending);
      if (observed.state === 'recorded') {
        const { view } = observed;
        if (view.cleanup.state === 'confirmed') fail('The retained Gozar operation has been closed. Run dalan service uninstall for this home before starting a new install.');
        if (view.hostConfiguration?.target?.known && view.hostConfiguration.target.value !== o.target.value) fail('The retained route targets a different local listener.');
        if (view.operationId !== pending.operationId || !view.handle) fail('The retained Gozar view does not identify the original operation and handle.');
        // Observation recovery needs the same durable pointer as dispatch delivery,
        // before a receipt or service-start failure can split those two records.
        remember({ home: pending.home, operationId: pending.operationId, handle: view.handle });
        return view;
      }
    }
    const wanted = buildQuery({ home: routeHome, target: o.target.value, usage: { kind: 'durable', routeId: saved?.routeId ?? 'dalan-main' },
      route: o.route ?? saved?.routeName ?? undefined, origin, address: 'stable' });
    const { query, pick } = await resolveRouteWord({ gozar, query: wanted });
    try { return await ensureDurableRoute({ gozar, query, pick, consent, setup, remember, recovery: pending, external }); }
    // A computer behind a home router usually has no lasting public route yet. Say what the choices are, not which route failed.
    catch (error) { if (error?.noRoute && !external && (error.declined || !wanted.route)) fail(noLastingRouteMessage(o.workers?.[0] ?? profile.workers.find(name => !lenderNames(configDir)?.has(name)), error.lacksOnlySetup, o.enableWorkspace)); throw error; }
  };
  if (allocate) {
    const view = await allocateRoute(saved?.origin ?? undefined);
    if (!view.origin) throw routeFailure(view, 'Gozar has not allocated an address for this service.');
    o = { ...o, origin: parseOrigin(view.origin) };
    allocated = view.handle;
  }
  const prepared = installReceipt(o.home, configDir, o, profile.workers, previous);
  const planDigest = serviceInstallPlanDigest(prepared);
  if (!planDigest) fail('could not bind the inspected service install plan');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const homeBinding = serviceHomeDirectoryDigest(o.home, configDir);
  const changedHome = () => fail('this is no longer the inspected service home; refusing to confirm setup');
  if (!homeBinding || (homeScope.homeBinding !== undefined && homeScope.homeBinding !== homeBinding)) changedHome();
  const bindingData=managedServiceDataPath(o.home,defaultPath(o.home,'.local/share/dot-bridge'),previous,{create:true});
  const ownerBinding=verifyManagedServiceOwner(o.home,configDir,readServiceOperatorKey(configDir,{create:previous?.install_owner_sha256===undefined&&readStoredServiceOwner(bindingData)===null}),previous??prepared,bindingData);
  let requireRecordedHome = previous?.install_home_sha256 !== undefined;
  let requireRecordedOwner = previous?.install_owner_sha256 !== undefined;
  let requireRecordedPlan = previous?.install_plan_sha256 !== undefined;
  const checkedReceipt = () => {
    if (serviceHomeDirectoryDigest(o.home, configDir) !== homeBinding) changedHome();
    const row = readReceipt(o.home, receiptFile);
    if (row && (!matchesStoredServiceHome(row, homeBinding) ||
        (requireRecordedHome && row.install_home_sha256 !== homeBinding))) changedHome();
    if(row&&(managedServiceDataPath(o.home,defaultPath(o.home,'.local/share/dot-bridge'),row)!==bindingData||verifyManagedServiceOwner(o.home,configDir,readServiceOperatorKey(configDir),row,bindingData)!==ownerBinding
        || (requireRecordedOwner&&row.install_owner_sha256!==ownerBinding))) changedHome();
    if (!row || !installPlanBindingMatches(row) || serviceInstallPlanDigest(row) !== planDigest ||
      (requireRecordedPlan && row.install_plan_sha256 !== planDigest)) {
      fail('the service receipt no longer matches the inspected install plan; refusing to confirm setup');
    }
    // approved_release was written once, never read or updated; do not carry the misleading record forward.
    delete row.approved_release;
    return row;
  };
  if (!homeScope.hasReceipt) {
    writeServiceReceipt(receiptFile, `${JSON.stringify({ ...prepared, install_home_sha256: homeBinding, install_owner_sha256: ownerBinding, install_data_path: bindingData, install_plan_sha256: planDigest, repo, node, unit_dir: unitDir, auto_update: autoUpdate, platform, install_store: 'pending', ...storageFields, route: o.route ?? saved?.routeName ?? null, ...(o.useGozar ? { gozar_home: routeHome, route_custody: custody } : {}), ...(allocated ? { route_handle: allocated } : {}) }, null, 2)}\n`, true);
    requireRecordedPlan = requireRecordedHome = requireRecordedOwner = true;
  }
  const dbFile = path.join(bindingData, 'bridge.db');
  if (!homeScope.hasReceipt || previous?.install_store === 'pending') {
    // A pending first install has never selected a package or started units.
    // Do not treat a legacy receipt or a previously initialized home as permission to recreate data.
    if (hasCurrent || readStoredServiceOwner(bindingData) !== null) throw restoreRecoveryRequired();
    const pendingStore = checkedReceipt();
    if (pendingStore.install_store !== 'pending' || pendingStore.install_phase !== 'prepared') throw restoreRecoveryRequired();
    const configFd = fs.openSync(configDir, 'r');
    try {
      fs.fsyncSync(configFd);
      (seams.provisionStore ?? provisionEmptyBridgeDatabase)(dbFile, { managedHome: o.home });
      assertBridgeDatabaseOpen(dbFile, { managedHome: o.home });
      writeServiceReceipt(receiptFile, `${JSON.stringify({ ...pendingStore, install_store: 'initialized' }, null, 2)}\n`);
      fs.fsyncSync(configFd); // Never start or select a package before this is durable.
    } finally { fs.closeSync(configFd); }
  } else if (previous?.install_store === 'initialized') {
    assertBridgeDatabaseOpen(dbFile, { managedHome: o.home });
  }
  if (homeScope.hasReceipt && JSON.stringify(previous.workers) !== JSON.stringify(prepared.workers)) {
    // Added workers: record the new set and its plan digest, so the checks below match the inspected plan.
    if (serviceHomeDirectoryDigest(o.home, configDir) !== homeBinding) changedHome();
    const row = readReceipt(o.home, receiptFile);
    if (!row || !matchesStoredServiceHome(row, homeBinding)||verifyManagedServiceOwner(o.home,configDir,readServiceOperatorKey(configDir),row,bindingData)!==ownerBinding) changedHome();
    writeServiceReceipt(receiptFile, `${JSON.stringify({ ...row, workers: prepared.workers, ...(row.install_plan_sha256 !== undefined ? { install_plan_sha256: planDigest } : {}) }, null, 2)}\n`);
  }
  if (!hasCurrent) fs.symlinkSync(repo, current);
  const homeFiles = prepareHome(o, profile);
  if (needsEnrollmentRestart) {
    const prior = checkedReceipt();
    // The check above found no hand edit, so the old fingerprints have done their work. Without them a run that stops between
    // here and the end does not look like a hand edit to the next one, which compares the exact generated text instead.
    delete prior.managed_entries;
    if (currentLost) { delete prior.version; delete prior.release_integrity; }
    writeServiceReceipt(receiptFile, `${JSON.stringify({ ...prior, repo: currentLost ? repo : prior.repo ?? repo, node, unit_dir: unitDir, auto_update: autoUpdate, install_home_sha256: homeBinding, install_owner_sha256: ownerBinding, install_data_path: bindingData, install_plan_sha256: planDigest, install_phase: 'prepared', enrollment_pending: true }, null, 2)}\n`);
    requireRecordedPlan = requireRecordedHome = requireRecordedOwner = true;
  }
  // After the receipt says that this install is not finished, so a stop at this point is repaired by the next run.
  if (currentLost) {
    fs.unlinkSync(current);
    fs.symlinkSync(repo, current);
  }
  if (replaceLegacyUnit) {
    const file = path.join(unitDir, `${name}.service`), mode = fs.statSync(file).mode & 0o777;
    writeAtomic(file, files[`${name}.service`]);
    fs.chmodSync(file, mode);
  }
  if (mac) {
    fs.mkdirSync(path.join(o.home, 'logs'), { recursive: true, mode: 0o700 });
    const plistFile = path.join(unitDir, `${labels.service}.plist`);
    // An agent that runs from a package or a Node that is gone must start again, also when its plist is the same.
    const changed = preflightAgentFile(plistFile, files[`${labels.service}.plist`]) || needsEnrollmentRestart;
    if (changed) unloadAgent({ label: labels.service }, seams.launchd);
    writeAgentFile(plistFile, files[`${labels.service}.plist`]);
    if (lintPlist(plistFile, seams) === false) fail(`${plistFile} is not a valid property list`);
    const { kicked, detail } = loadAgent({ label: labels.service, plistFile, knownAbsent: changed }, seams.launchd);
    if (!kicked) fail(`launchctl kickstart ${labels.service} failed: ${detail}`);
  } else {
    writeUnits(unitDir, files, replaceableUnits);
    runCommand('systemctl', ['--user', 'daemon-reload'], { env, spawn });
    runCommand('systemctl', ['--user', 'enable', '--now', ...enable], { env, spawn });
    if (needsEnrollmentRestart) runCommand('systemctl', ['--user', 'restart', `${name}.service`], { env, spawn });
  }
  const dataDir = defaultPath(o.home, '.local/share/dot-bridge');
  const ready = await (seams.waitForSocket ?? socketIsReady)(adminSocketPath(dataDir), seams.socketTimeoutMs ?? 30000);
  if (!ready) fail(`Dalan did not start on its admin socket; the service and home remain for inspection (if its log says EADDRINUSE, another program uses port ${o.port}): ${mac ? `tail ${path.join(o.home, 'logs', 'bridge.err.log')}` : `systemctl --user status ${name}.service`}`);
  checkedReceipt();
  let routeReply;
  const existingHandle = allocated ?? previous?.route_handle;
  try {
    if (!o.useGozar) routeReply = { origin: o.origin, published: o.origin };
    else {
      try { routeReply = existingHandle ? await readAddress(gozar, { home: routeHome, handle: existingHandle, origin: o.origin }) : await allocateRoute(o.origin); }
      catch (error) { if (previous?.route_handle && isRemovedAddress(error, existingHandle)) fail(addressText({ state: 'closed', origin: o.origin }, o.home)); throw error; }
      const problem = previous?.route_handle && addressProblem(routeReply, previous.target);
      if (problem) fail(addressText(addressReport(problem, { home: routeHome, handle: existingHandle, origin: o.origin }), o.home));
    }
    if (o.useGozar && external) requireExternalRoute(routeReply, o.origin, o.target.value);
    if (routeReply.origin !== o.origin) throw routeFailure(routeReply, 'Gozar returned a different address from the saved service origin.');
  } catch (error) {
    fs.rmSync(homeFiles.resourceFile, { force: true });
    throw error;
  }
  const done = checkedReceipt();
  if (routeReply.handle && (JSON.stringify(done.route_handle) !== JSON.stringify(routeReply.handle) || done.gozar_home !== routeHome || done.route_custody !== custody)) {
    writeServiceReceipt(receiptFile, `${JSON.stringify({ ...done, route_handle: routeReply.handle, gozar_home: routeHome, route_custody: custody }, null, 2)}\n`);
  }
  if (pending && readPendingInstall(pendingPath)?.operationId === pending.operationId) fs.rmSync(pendingPath, { force: true });
  if (o.useGozar && !isPublished(routeReply)) {
    fs.rmSync(homeFiles.resourceFile, { force: true });
    throw routeFailure(routeReply, 'Gozar did not verify the route; the bridge is running and the route needs repair.');
  }
  await setAutoUpdate({ home: o.home, enabled: autoUpdate }, { ...seams, env, spawn, platform });
  // A new node path or home changes the steward units, so an install that had the schedule on writes them again.
  if (previous?.steward === true && platform === 'linux') await setSteward({ home: o.home, enabled: true, refresh: true }, { ...seams, env, spawn, platform });
  const installed = checkedReceipt();
  // A second install with --home does not take plain `dalan` commands away from a working install.
  const usedHome = env.DALAN_HOME ? path.resolve(env.DALAN_HOME) : (o.homeExplicit && readDefaultHome(env)) || o.home;
  if (!env.DALAN_HOME && usedHome === o.home) recordDefaultHome(o.home, env);
  writeAtomic(homeFiles.resourceFile, `${routeReply.published}/${homeFiles.secret}/mcp\n`);
  // Record the milestone only after the existing install finished publishing
  // its local connector file. This receipt does not assert current readiness.
  // Every install run records its own operation id and the fingerprints of the files it manages, as they are on disk now.
  Object.assign(installed, storageFields, {
    manifest_schema: MANIFEST_SCHEMA, operation_id: randomUUID(),
    managed_entries: managedEntries(unitDir, [...Object.keys(files), ...(mac ? [`${labels.update}.plist`] : [])]),
  });
  installed.install_home_sha256 = homeBinding;
  installed.install_owner_sha256 = ownerBinding;
  installed.install_data_path = bindingData;
  installed.install_plan_sha256 = planDigest;
  installed.install_phase = 'completed';
  delete installed.enrollment_pending;
  writeServiceReceipt(receiptFile, `${JSON.stringify(installed, null, 2)}\n`);
  // Local setup is recorded; serving artifact and both MCP roles have not been verified. Leftover staging files from an interrupted install are best-effort cleanup.
  try {
    for (const name of fs.readdirSync(configDir)) {
      if (!/^service-install\.json\.[0-9a-f]{16}\.tmp$/.test(name)) continue;
      try { fs.rmSync(path.join(configDir, name), { force: true }); }
      catch (error) { warnings.push(`Could not remove leftover install file ${name} (${error.code ?? 'I/O error'}).`); }
    }
  } catch (error) {
    warnings.push(`Could not check for leftover install files (${error.code ?? 'I/O error'}).`);
  }
  return { schema_version: 1, origin: routeReply.published, home: o.home, default_home: usedHome, unit: mac ? labels.service : `${name}.service`, already_installed: homeScope.hasReceipt && !needsEnrollmentRestart, units: Object.keys(files), port: o.port,
    workers: profile.workers, public_url: `${o.origin}/<secret>/mcp`, resource_url_file: homeFiles.resourceFile,
    target: o.target.value, ...(o.local ? { local: true } : {}), started: true, managed_readiness: 'unqualified', worker_mcp: 'not_checked', requester_mcp: 'not_checked', route: o.useGozar ? routeReply : null, route_checked: o.useGozar, auto_update: autoUpdate,
    ...(warnings.length ? { warnings } : {}) };
}

// Confirm cleanup of any saved public route before removing local service definitions and forgetting the default home.
// The home itself (secrets, grants, data) stays; delete it by hand if you also want that gone.
// Roles stay authorized unless `revoke` names them: ['workers'] and/or ['requesters'].
export async function uninstallService({ home, confirmRouteStop, revoke = [] }, seams = {}) {
  const env = seams.env ?? process.env;
  home = path.resolve(home);
  for (const kind of revoke) if (!REVOKE_KINDS.includes(kind)) fail(`--revoke takes workers or requesters, not ${JSON.stringify(kind)}`);
  return withRouteInstallLock(env, home, async () => {
    // Never stop units or move the home out from under an update: hold the
    // update lock for the whole uninstall, and refuse while an update
    // journal is pending so its recovery path stays in place.
    let releaseUpdateLock;
    if (readReceipt(home)) {
      releaseUpdateLock = acquireUpdateLock(home);
      if (fs.existsSync(path.join(home, 'update-transaction.json'))) {
        releaseUpdateLock();
        fail('a service update is pending recovery for this home; run dalan service recover before uninstalling');
      }
    }
    try { return await uninstallServiceLocked({ home, confirmRouteStop, revoke: [...new Set(revoke)] }, seams); }
    finally { releaseUpdateLock?.(); }
  }, { cleanUp: true });
}

async function uninstallServiceLocked({ home, confirmRouteStop, revoke }, seams) {
  const env = seams.env ?? process.env, platform = seams.platform ?? process.platform, mac = platform === 'darwin';
  const receipt = readReceipt(home);
  const pendingPath = pendingInstallPath(env, home);
  const pending = readPendingInstall(pendingPath);
  if (receipt && (!receipt.unit || !sameHome(receipt.home, home))) fail(`no Dalan service is installed for ${home}`);
  const configDir=defaultPath(home,'.config/dot-bridge');
  const recovery=receipt?requireRecoveryReadback(defaultPath(home,'.local/share/dot-bridge'),configDir):null;
  if(receipt&&revoke.length)assertExistingRoleStore(configDir);
  const removed = [];
  let releasePending;
  if (pending && !receipt?.route_handle) {
    const gozar = routeNotDispatched(pending) ? null : seams.gozar ?? await resolveGozar({ env, home: pending.home });
    const observed = await observeRetainedRoute(gozar, pending);
    if (observed.state === 'unobserved') fail('Gozar has not confirmed whether the retained operation started. Cleanup is unconfirmed; the reference was kept.');
    const view = observed.view;
    const subject = view?.handle ?? { operationId: pending.operationId };
    if (!confirmRouteStop || !await confirmRouteStop(subject)) fail('The saved route or pending operation requires explicit approval.');
    releasePending = async () => {
      if (view && (view.state !== 'released' || view.cleanup.state !== 'confirmed' || view.published !== null)) {
        const result = await closeExactRoute(gozar, { ...pending, handle: view.handle });
        if (!result.removed) fail(`Public route removal is unconfirmed. Retained the install operation. ${result.detail}`);
      }
      fs.rmSync(pendingPath, { force: true });
      removed.push(view ? 'public route released' : 'pending route operation cancelled before dispatch');
    };
    if (!receipt) {
      await releasePending();
      return { home, removed, kept: 'No service home was created.', moved_to: null };
    }
  }
  if (!receipt) fail(`no Dalan service is installed for ${home}`);
  const unitDir = receipt.unit_dir;
  if (!unitDir || !path.isAbsolute(unitDir)) fail('the service receipt names no unit directory');
  // Verify both jobs before removing either plist or disabling automatic updates.
  if (mac) for (const label of Object.values(launchdLabels(receipt.unit))) isLoaded(label, seams.launchd);
  if (receipt.route_handle && (!confirmRouteStop || !await confirmRouteStop(receipt.route_handle))) {
    fail('Public route stop requires explicit approval for the saved handle.');
  }
  const unitNames = mac ? [] : [`${receipt.unit}.service`, `${receipt.unit}-target.socket`, `${receipt.unit}-target.service`, `${receipt.unit}-update.service`, `${receipt.unit}-update.timer`, `${receipt.unit}-steward.service`, `${receipt.unit}-steward.timer`];
  const units = unitNames.filter(unit => fs.existsSync(path.join(unitDir, unit)));
  const spawn = seams.spawn ?? spawnSync;
  if (!mac) {
    // An unavailable user bus does not prove the service is absent. Do not change files or route custody.
    const systemdEnv = { ...env, LC_ALL: 'C' };
    runCommand('systemctl', ['--user', 'show-environment'], { env: systemdEnv, spawn });
    if (units.length) runCommand('systemctl', ['--user', 'disable', '--now', ...units], { env: systemdEnv, spawn });
    // Query even units whose files are missing: systemd can still have them loaded.
    for (const unit of unitNames) {
      const status = runCommand('systemctl', ['--user', 'show', '--property=LoadState', '--property=ActiveState', unit], { env: systemdEnv, spawn });
      const loadState = /^LoadState=(\S+)$/m.exec(status)?.[1];
      const activeState = /^ActiveState=(\S+)$/m.exec(status)?.[1];
      const stopped = activeState === 'inactive' || activeState === 'failed';
      const absent = loadState === 'not-found' && activeState === undefined;
      if (!stopped && !absent) fail(`Could not confirm ${unit} stopped; service files and home were retained.`);
    }
  } else {
    removed.push(...stopAgentsForRemoval({unit:receipt.unit,unit_dir:unitDir},seams.launchd));
  }
  await releasePending?.();
  if (receipt.route_handle) {
    const home = receipt.gozar_home ?? gozarHomeFor(env);
    const gozar = seams.gozar ?? await resolveGozar({ env, home, custody: receipt.route_custody });
    const result = await closeExactRoute(gozar, { home, handle: receipt.route_handle });
    if (!result.removed) fail(`Public route removal is unconfirmed. Retained the service receipt. ${result.detail}`);
    const file = path.join(defaultPath(receipt.home, '.config/dot-bridge'), 'service-install.json');
    const next = { ...receipt };
    delete next.route_handle;
    writeServiceReceipt(file, `${JSON.stringify(next, null, 2)}\n`);
    if (pending?.handle && JSON.stringify(pending.handle) === JSON.stringify(receipt.route_handle)) fs.rmSync(pendingPath, { force: true });
    removed.push('public route released');
  }
  if (mac) {
    if (receipt.auto_update) {
      await setAutoUpdate({ home, enabled: false }, { ...seams, env, platform, updateLockHeld: true });
      removed.push('automatic updates off');
    }
    removed.push(...removeAgents({ unit: receipt.unit, unit_dir: unitDir }, seams.launchd));
  } else {
    for (const unit of units) {
      fs.rmSync(path.join(unitDir, unit));
      removed.push(`removed ${path.join(unitDir, unit)}`);
    }
    runCommand('systemctl', ['--user', 'daemon-reload'], { env, spawn });
  }
  // The service is stopped here. Reading is read-only; only --revoke takes the AS owner lock.
  const roles_left_active = readRolesLeftActive(configDir);
  const revoked = revoke.length ? revokeRoles(configDir, revoke) : null;
  for (const kind of revoke) roles_left_active[kind] = [];
  const was_default = readDefaultHome(env) === path.resolve(home);
  forgetDefaultHome(home, env);
  // The home holds secrets, grants and data, so it is moved aside, never deleted. A new install then starts from a fresh home at the same path.
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  let aside = `${home}.removed-${stamp}`;
  for (let n = 2; fs.existsSync(aside); n++) aside = `${home}.removed-${stamp}-${n}`;
  fs.renameSync(home, aside);
  return { home, removed, kept: `${aside} (secrets and data, moved aside; delete it yourself to remove them)`, moved_to: aside, was_default, roles_left_active, ...(recovery?{recovery}:{}), ...(revoked ? { revoked } : {}) };
}

// One line per role kind that stays authorized. `unknown` says why; it is never shown as an empty list.
export function rolesLeftLines(roles) {
  const lines = [];
  for (const kind of REVOKE_KINDS) {
    const value = roles?.[kind];
    if (value?.unknown) lines.push(`Still authorized (${kind}): unknown, ${value.reason}. Revoke with dalan service uninstall --revoke ${kind}, or keep them for a later reinstall.`);
    else if (value?.length) lines.push(`Still authorized (${kind}): ${value.join(', ')}. Revoke with dalan service uninstall --revoke ${kind}, or keep them for a later reinstall.`);
  }
  const configured = roles?.configured_workers;
  if (configured?.unknown) lines.push(`Configured workers not connected now: unknown, ${configured.reason}.`);
  else if (configured?.length) lines.push(`Configured workers not connected now: ${configured.join(', ')}. They have no connection to revoke; their configuration stays in the moved-aside home.`);
  return lines;
}

// A new service starts from the package that installs it. npx keeps its packages in a cache that npm may change or clean, so
// a service there could change version by itself or stop starting. A home that already has its package link is left to work as
// before: nothing new would point into the cache, and an installed `dalan` hands its runs to that very package. A link whose
// package is gone does not count: the install points it at the package that runs now.
function refuseNpxPackage(home, repo, args) {
  if (!packageInNpxCache(repo) || fs.existsSync(path.join(home, 'current'))) return;
  fail(`This Dalan was started with npx, which keeps it in a temporary folder that can change or go away. A service cannot run from there, so nothing was installed. Run these two commands instead:
  ${NPM_INSTALL_DALAN}
  ${typedCommand('dalan service install', args)}`);
}

export async function serviceMain(argv, seams = {}) {
  const [action, ...args] = argv;
  if (action === 'migrate-workers') {
    if (args.length === 1 && args[0] === '--help') {
      (seams.out ?? console.log)('Usage: dalan service migrate-workers --home DIR --source workers.json [--source workers.json ...] [--source-db DB ...] [--workspace-worker NAME ...] [--json]');
      return null;
    }
    const { migrationMain } = await import('./service-migrate-workers.mjs');
    return migrationMain(args);
  }
  if (action === 'recover') {
    const parsed = parseArgs(args, { values: ['--home'], flags: ['--quiet', '--help'] });
    if (parsed['--help']) return serviceMain(['help'], seams);
    if (parsed._.length) fail(`unexpected argument ${parsed._[0]}`);
    const home = path.resolve(parsed['--home'] ?? serviceHomeFor(seams.env ?? process.env));
    const { recoverService } = await import('./service-update.mjs');
    // The managed pre-start uses --quiet; the interactive recovery command remains explicit.
    const result = recoverService({ home, automatic: !!parsed['--quiet'] });
    if (result.outcome === 'rolled_forward' || result.outcome === 'held') (seams.err ?? console.error)(result.message);
    if (result.cleanup_warning && parsed['--quiet']) (seams.err ?? console.error)(result.cleanup_warning);
    if (!parsed['--quiet']) (seams.out ?? console.log)(JSON.stringify(result));
    return result;
  }
  if (action === 'open-address') {
    const parsed = parseArgs(args, { values: ['--home'], flags: ['--help'] });
    if (parsed['--help']) return serviceMain(['help'], seams);
    if (parsed._.length) fail(`unexpected argument ${parsed._[0]}`);
    const env = seams.env ?? process.env, home = path.resolve(parsed['--home'] ?? serviceHomeFor(env));
    return withRouteInstallLock(env, home, () => openServiceAddress({ home }, seams));
  }
  if (action === 'plugins') {
    const parsed = parseArgs(args, { values: ['--home'], flags: ['--help'] });
    if (parsed['--help']) return serviceMain(['help'], seams);
    const [choice, token] = parsed._;
    if (!(parsed._.length === 1 && ['on', 'off'].includes(choice) || parsed._.length === 2 && choice === 'accept' && /^[a-f0-9]{12}$/.test(token)))
      fail('use dalan service plugins on|off|accept CODE [--home DIR]');
    const { setRequesterPlugins } = await import('./service-update.mjs');
    const message = await setRequesterPlugins({ home: parsed['--home'] ?? serviceHomeFor(seams.env ?? process.env), action: choice, token, account: seams.account });
    (seams.out ?? console.log)(message);
    return { message };
  }
  if (action === 'workspace') {
    const parsed = parseArgs(args, { values: ['--home'], flags: ['--json', '--help'] });
    if (parsed['--help']) return serviceMain(['help'], seams);
    if (parsed._.length !== 1 || !['on', 'off'].includes(parsed._[0])) fail('use dalan service workspace on|off [--home DIR]');
    const { setWorkspace } = await import('./service-workspace.mjs');
    const result = await setWorkspace({ home: path.resolve(parsed['--home'] ?? serviceHomeFor(seams.env ?? process.env)), enabled: parsed._[0] === 'on' }, seams);
    const out = seams.out ?? console.log;
    if (parsed['--json']) out(JSON.stringify(result));
    else if (!result.changed) out(`Repository tools are already ${result.workspace ? 'on' : 'off'}. Nothing changed.`);
    else out(result.workspace
      ? 'Repository tools are on. Your home, workers, grants and jobs are unchanged and the service restarted.\nRefresh the connector in each hosted worker so it sees the new tools, then grant a repository: dalan worker allow NAME OWNER/REPO'
      : 'Repository tools are off. Your home, workers, grants and jobs are unchanged and the service restarted.\nRefresh the connector in each hosted worker so it stops seeing them.');
    return result;
  }
  if (['update', 'status', 'auto-update', 'steward', 'go-back'].includes(action)) {
    const parsed = parseArgs(args, { values: ['--home', '--rehearsal-timeout-seconds'], flags: ['--check', '--yes', '--retry', '--json', '--help'] });
    if (parsed['--help']) return serviceMain(['help'], seams);
    const rehearsalTimeout = parsed['--rehearsal-timeout-seconds'];
    if (rehearsalTimeout !== undefined && (action !== 'update' || parsed['--check']))
      fail('--rehearsal-timeout-seconds only applies to service update without --check');
    if (rehearsalTimeout !== undefined && !/^[0-9]+$/.test(rehearsalTimeout))
      fail('--rehearsal-timeout-seconds must be a whole number of seconds');
    const home = path.resolve(parsed['--home'] ?? serviceHomeFor(seams.env ?? process.env));
    let result;
    if (action === 'auto-update') {
      if (parsed._.length !== 1 || !['on', 'off'].includes(parsed._[0]) || parsed['--check'] || parsed['--yes'] || parsed['--retry']) fail('use dalan service auto-update on|off [--home DIR]');
      result = await setAutoUpdate({ home, enabled: parsed._[0] === 'on' }, seams);
    } else if (action === 'steward') {
      if (parsed._.length !== 1 || !['on', 'off'].includes(parsed._[0]) || parsed['--check'] || parsed['--yes'] || parsed['--retry']) fail('use dalan service steward on|off [--home DIR]');
      result = await setSteward({ home, enabled: parsed._[0] === 'on' }, seams);
    } else {
      if (parsed._.length) fail(`unexpected argument ${parsed._[0]}`);
      if (parsed['--check'] && parsed['--retry']) fail('--check cannot be used with --retry');
      if (parsed['--check'] && parsed['--yes']) fail('--check cannot be used with --yes');
      if (action === 'status' && (parsed['--check'] || parsed['--yes'] || parsed['--retry'])) fail('service status does not accept --check, --yes or --retry');
      if (action === 'go-back' && (parsed['--check'] || parsed['--retry'])) fail('service go-back does not accept --check or --retry');
      const updater = await import('./service-update.mjs');
      result = await updater[{ status: 'serviceStatus', 'go-back': 'goBackService' }[action] ?? 'updateService']({ home, check: !!parsed['--check'], yes: !!parsed['--yes'], retry: !!parsed['--retry'], rehearsalTimeoutSeconds: rehearsalTimeout === undefined ? undefined : Number(rehearsalTimeout) }, seams);
    }
    (seams.out ?? console.log)(parsed['--json'] ? JSON.stringify(result) : JSON.stringify(result, null, 2));
    if (action === 'status' && !parsed['--json']) for (const line of trustLines(result.trust)) (seams.out ?? console.log)(line);
    if (action === 'update' && !parsed['--json']) for (const line of (await import('./service-update-rehearsal.mjs')).rehearsalLines(result?.migration_rehearsal)) (seams.out ?? console.log)(line);
    return result;
  }
  if (action === 'help' || action === '--help' || !action) {
    (seams.out ?? console.log)('Usage: dalan service install --worker NAME [--accept-same-uid] [--route NAME] [--home DIR] [--enable-workspace] [--enable-t3] [--auto-update|--no-auto-update]\n       dalan service install --public-url https://HOST --port N --target HOST:PORT [--home DIR] [--lan-port N] [--worker NAME ...] [--verify-cmd COMMAND] [--gozar] [--write-units-only]   (an address you already serve; --gozar also registers it with Gozar to check it)\n       dalan service uninstall [--home DIR] [--revoke workers|requesters ...]\n       dalan service migrate-workers --home DIR --source workers.json [--source workers.json ...] [--source-db DB ...] [--workspace-worker NAME ...] [--json]\n       dalan service update [--check|--yes] [--retry] [--rehearsal-timeout-seconds N] [--home DIR] [--json]\n       dalan service go-back [--yes] [--home DIR] [--json]   (after an update that changed the format of your data)\n       dalan service auto-update on|off [--home DIR]\n       dalan service plugins on|off|accept CODE [--home DIR]\n       dalan service workspace on|off [--home DIR]   (repository tools; keeps your data)\n       dalan service steward on|off [--home DIR]\n       dalan service status [--home DIR] [--json]\n       dalan service open-address [--home DIR]   (after somebody closed the public address; asks you in the terminal)\n       dalan service recover --home DIR [--quiet]\nInstall first asks you to accept that tools running as your user can reach the bridge owner key (--accept-same-uid accepts it without a terminal). New installs leave automatic updates off unless you pass --auto-update. Enabled checks run daily with jitter. Catalog changes stage until --yes authorizes a connector refresh. --check reports availability without installing. Runs under systemd on Linux and launchd on macOS.\nUninstall confirms removal of the saved public route before removing local files.');
    return null;
  }
  if (action === 'uninstall') {
    const revoke = [], rest = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--revoke') revoke.push(args[++i] ?? '');
      else if (args[i].startsWith('--revoke=')) revoke.push(args[i].slice('--revoke='.length));
      else rest.push(args[i]);
    }
    const parsed = parseArgs(rest, { values: ['--home'], flags: ['--json', '--help'] });
    if (parsed['--help']) return serviceMain(['help'], seams);
    if (parsed._.length) fail(`unexpected argument ${parsed._[0]}`);
    const confirmRouteStop = seams.confirmRouteStop ?? (async handle => {
      if (!process.stdin.isTTY) return false;
      const { createInterface } = await import('node:readline/promises');
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      const question = handle.operationId ? `Cancel prepared Gozar operation ${handle.operationId}? [y/N] `
        : `Remove Gozar route ${handle.kind} ${handle.id} (generation ${handle.generation})? [y/N] `;
      try { return /^y(es)?$/i.test((await rl.question(question)).trim()); }
      finally { rl.close(); }
    });
    const result = await uninstallService({ home: parsed['--home'] ?? serviceHomeFor(seams.env ?? process.env), confirmRouteStop, revoke }, seams);
    const out = seams.out ?? console.log;
    if (parsed['--json']) out(JSON.stringify(result));
    else {
      for (const line of result.removed) out(line);
      for (const [kind, names] of Object.entries(result.revoked ?? {})) out(`Revoked ${kind}: ${names.length ? names.join(', ') : 'none were active'}`);
      for (const line of rolesLeftLines(result.roles_left_active)) out(line);
      out(`Kept: ${result.kept}`);
      if (result.was_default) out("Plain dalan commands used this install and now reach none. If you have another install, run this first in your terminal, with its folder: export DALAN_HOME='/its/folder'");
    }
    return result;
  }
  if (action !== 'install') fail('use dalan service install, uninstall, update, auto-update, workspace, steward, status, open-address, recover or migrate-workers');
  if(args.includes('--repair-restored-home')) {
    const parsed=parseArgs(args,{values:['--home'],flags:['--repair-restored-home','--confirm-same-home']});
    const home=parsed['--home'];
    if(parsed._.length || typeof home!=='string' || !path.isAbsolute(home) || !SAFE_PATH.test(home))
      fail('Use dalan service install --home ABSOLUTE_PATH --repair-restored-home --confirm-same-home');
    if(!parsed['--confirm-same-home'])fail('Confirm this is the original stopped home by passing --confirm-same-home.');
    const result=rebindStoppedLegacyRollback(home,defaultPath(home,'.config/dot-bridge'),defaultPath(home,'.local/share/dot-bridge'));
    (seams.out??console.log)('Restored home binding repaired. The service was not started and its release, keys and routes were not changed.');
    return result;
  }
  const o = parseOptions(args, seams.env ?? process.env);
  if (o.help) return serviceMain(['help'], seams);
  // The command to repeat, when the install has to stop for something the owner can fix.
  o.again = typedCommand(`${cliCommand(process.argv[1], seams.env ?? process.env)} service install`, args);
  refuseNpxPackage(o.home, seams.repo ?? REPO, args);
  const out0 = seams.out ?? console.log;
  // v3 W6.1: same-UID standalone mode needs an explicit operator-trusted opt-in. The caveat comes before anything is written.
  if (!o.writeUnitsOnly || o.sameUidAccepted) {
    if (!o.json) out0(SAME_UID_PLAN_LINE);
    if (o.sameUidAccepted) o.sameUidOptIn = 'flag';
    else {
      const answer = seams.sameUidOptIn ? await seams.sameUidOptIn(SAME_UID_PLAN_LINE) : process.stdin.isTTY && process.stdout.isTTY
        ? await (async () => { const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
          try { return /^y(es)?$/i.test((await rl.question('Accept this and install? [y/N] ')).trim()); } finally { rl.close(); } })() : false;
      if (!answer) fail(`${SAME_UID_PLAN_LINE} Nothing was installed. Pass --accept-same-uid (or answer y in a terminal) to accept it.`);
      o.sameUidOptIn = 'prompt';
    }
  }
  // Route consent is collected after showing the exact review returned by Gozar.
  const consent = seams.consent ?? (async candidate => {
    out0(describeCandidate(candidate).join('\n')); out0(describeDisclosure(candidate).join('\n'));
    if (!process.stdin.isTTY) { out0('Run this in a terminal to approve the route.'); return false; }
    const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
    try { return /^y(es)?$/i.test((await rl.question('Use this route? [y/N] ')).trim()); } finally { rl.close(); }
  });
  const setup = async request => {
    const tty = process.stdin.isTTY && process.stdout.isTTY;
    const missing = request.candidate.setup.state !== 'ready';
    if (!tty) { if (missing) throw setupNotTaken(request.candidate); return true; }
    const { createInterface } = await import('node:readline/promises');
    const terminal = muteableTerminal(process.stdin, process.stdout);
    const rl = createInterface({ input: process.stdin, output: terminal.output, terminal: terminal.terminal });
    try {
      if (missing) await offerRouteSetup({ candidate: request.candidate, say: out0, ask: message => rl.question(message) });
      return await runRouteSetup({ ...request, say: out0, ask: message => rl.question(message), async askSecret(label) {
        process.stdout.write(`${label} (hidden): `);
        terminal.mute(true);
        try { return Buffer.from(await rl.question('')); }
        finally { terminal.mute(false); process.stdout.write('\n'); }
      }, handoff: href => process.stdout.write(`${href}\n`) });
    } finally { rl.close(); }
  };
  let result;
  try { result = await installService(o, { ...seams, consent, setup }); }
  catch (error) {
    if (error.recovery && o.json) (seams.out ?? console.log)(JSON.stringify({ error: error.message, recovery: error.recovery }));
    throw error;
  }
  if (o.json) (seams.out ?? console.log)(JSON.stringify(result));
  else {
    const print = seams.out ?? console.log, env = seams.env ?? process.env;
    // When plain commands reach another install, each command printed here names this one.
    const other = Boolean(result.default_home) && result.default_home !== result.home, dalan = other ? `DALAN_HOME='${result.home}' dalan` : 'dalan';
    const out = line => print(ownCommands(line, other ? { ...env, DALAN_HOME: undefined } : env));
    if (result.started) {
      // The install ends only after the service took a connection. Who is connected is read, and left out when it cannot be read.
      const { workers: connected } = readRolesLeftActive(defaultPath(result.home, '.config/dot-bridge'));
      out(`Dalan is installed and running.${Array.isArray(connected) && !connected.length ? ' No worker is connected yet.' : ''}`);
    }
    out(`Service: ${result.unit} (${result.started ? (result.already_installed ? 'already installed, running' : 'running') : 'files written'})`);
    out(`Home: ${result.home}`);
    if (o.writeUnitsOnly) {
      out(`Local target: ${result.target} (not checked)`);
      out('No service was started. No public route or connector URL was created.');
      return result;
    }
    if (result.default_home) print(result.default_home === result.home ? 'Plain dalan commands use this install.'
      : `Plain dalan commands still use the install in ${result.default_home}. To use this one, run this first in your terminal: export DALAN_HOME='${result.home}' (or put that line in your shell profile to keep it)`);
    out(result.local ? `Address: ${result.origin} (this computer only)` : `Public address: ${result.origin ?? o.origin ?? result.public_url}`);
    out(`Connector URL (keep private): in ${result.resource_url_file ?? path.join(result.home, 'resource-url')}`);
    if (result.route) out(`Route: ${result.route.verification?.status ?? 'unknown'}`);
    else if (result.route_checked === false && !result.local) out(`Route: not checked. Dalan did not contact a route service for your own address. Make sure ${result.origin} reaches 127.0.0.1:${result.port}.`);
    for (const warning of result.warnings ?? []) out(`Warning: ${warning}`);
    if (result.started) {
      out(result.auto_update ? 'Updates: automatic, once a day' : `Dalan does not update itself. To turn that on: ${dalan} service auto-update on`);
      // A local install names one way for Claude Code below, the one of the README.
      if (!result.local) print(`For a Claude Code or Codex plugin that follows Dalan updates, run ${dalan} service plugins on instead of adding a separate MCP entry.`);
      const worker = o.workers?.[0] ?? result.workers?.[0] ?? 'WORKER';
      if (result.local) {
        for (const line of localNextLines({ worker, home: result.home, env })) print(line);
      } else {
        out(`Next: ${dalan} connect --worker ${worker}`);
        out(`Check: ${dalan} doctor --auth`);
      }
    }
  }
  return result;
}

export { parseOrigin, parseTarget, unitFiles };
