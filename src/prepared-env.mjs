import { defaultPath } from './paths.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readEnv } from './env.mjs';
import { pruneNodeStore } from './prepared-store-prune.mjs';
import { hash, failure, markUsed, readRegular, checkDirectory, checkParents, thawTree } from './prepared-node-modules.mjs';

// A prepared environment is what an owner check's `setup` command leaves in /cache: a Python virtual environment, a Cargo registry,
// a Maven repository. Setup runs once per key in the host-check sandbox with the network on, on the pinned base commit's files
// (never the worker's candidate), and the result is frozen here and mounted under every later check of the same key as a
// copy-on-write overlay, so the check runs offline and the stored tree never changes. The key is the base-commit bytes of the
// setup's declared inputs, the setup command, and the identity of each toolchain the sandbox sees. Design:
// docs/design/any-client-any-repo.md, "Design 1".

export const preparedEnvStore = options => path.resolve(options.cacheDir ?? defaultPath(os.homedir(), '.dot-bridge/prepared-env'));
// Setup output lives on the owner's disk, not in the sandbox's tmpfs; this caps what one entry may publish.
export const PREPARED_ENV_MAX_BYTES = 8 * 1024 ** 3;

// The one rule for setup inputs. The owner-config reader (projects.mjs) uses it too, so an entry that loads also runs.
// Each input is a distinct, already-normalized relative path inside the repository that cannot be read as an option.
// '.' and 'dir/' normalize to themselves but name a directory, never a file setup can read, so they do not load.
const setupInput = name => typeof name === 'string' && name !== '' && !name.includes('\0') && !name.includes('\\') && !name.startsWith('/') &&
  !name.startsWith('-') && path.posix.normalize(name) === name && name !== '..' && !name.startsWith('../') && name !== '.' && !name.endsWith('/');
export const setupInputsOk = inputs => Array.isArray(inputs) && inputs.length > 0 && inputs.length <= 16 && inputs.every(setupInput) && new Set(inputs).size === inputs.length;

export function normalizeSetup(setup) {
  if (setup === undefined || setup === null) return null;
  const argv = setup.argv, inputs = setup.inputs ?? [];
  if (!Array.isArray(argv) || !argv.length || !argv.every(arg => typeof arg === 'string' && arg && !arg.includes('\0')))
    throw failure('owner_check_invalid', 'setup.argv must be a non-empty array of strings');
  if (!setupInputsOk(inputs))
    throw failure('owner_check_invalid', 'setup.inputs must list 1 to 16 distinct relative paths inside the repository: the lock and manifest files setup reads');
  return { argv: [...argv], inputs: [...inputs].sort() };
}

// Toolchains. The sandbox sees /usr, /lib and /etc/alternatives. A command it cannot find there is looked up on the bridge's
// DALAN_TOOL_PATH, then PATH; version-manager shims (mise, rustup) are unwrapped to the real binary. A binary that lives inside
// a versioned toolchain directory (a mise install, a rustup toolchain, an SDK under /opt) brings that whole directory, read-only
// at the same path, because compilers find their libraries relative to themselves. Any other binary (a static uv in ~/.local/bin)
// is bound alone into /budget/bin. Nothing else of the owner's home is visible.
const TOOLCHAIN_ROOTS = [
  /^(.*\/mise\/installs\/[^/]+\/[^/]+)\//, /^(.*\/\.rustup\/toolchains\/[^/]+)\//, /^(.*\/\.asdf\/installs\/[^/]+\/[^/]+)\//,
  /^(.*\/\.sdkman\/candidates\/[^/]+\/[^/]+)\//, /^(.*\/\.nvm\/versions\/node\/[^/]+)\//, /^(.*\/\.pyenv\/versions\/[^/]+)\//,
  /^(.*\/\.dotnet)\//, /^(.*\/\.rbenv\/versions\/[^/]+)\//, /^(\/opt\/[^/]+)\//, /^(\/usr\/local\/go)\//,
];
const VISIBLE = ['/usr/', '/lib/', '/lib64/', '/bin/', '/etc/alternatives/'];
const visibleInSandbox = file => VISIBLE.some(prefix => file.startsWith(prefix));
const SANDBOX_PATH = ['/usr/bin', '/bin'];
// These launchers are not standalone binaries. Binding just the outside
// executable does not make its sibling runtime or installation available.
const SDK_LAUNCHERS = new Set(['mvn', 'mvnDebug', 'gradle', 'java', 'javac', 'bundle', 'bundler', 'ruby', 'dotnet']);
const PREREQUISITES = { mvn: 'java', mvnDebug: 'java', gradle: 'java', gradlew: 'java', bundle: 'ruby', bundler: 'ruby' };
// Paths that exist only inside the sandbox, such as a virtual environment setup made in /cache.
const SANDBOX_OWN = ['/cache/', '/workspace/', '/budget/', '/runtime/', '/tmp/', '/home/worker/'];
// The sandbox supplies these itself: the bridge's own Node.js at /runtime, and npm, npx and a stub systemctl in /budget/bin.
const GUEST_PROVIDED = new Set(['node', 'npm', 'npx', 'systemctl']);
const executable = file => { try { const st = fs.statSync(file); return st.isFile() && (st.mode & 0o111) !== 0; } catch { return false; } };
const searchDirs = env => [...new Set([...(readEnv('DALAN_TOOL_PATH', env) ?? '').split(':'), ...(env.PATH ?? '').split(':')].filter(dir => path.isAbsolute(dir)))];

function unwrap(name, file, cwd, env) {
  const base = path.basename(fs.realpathSync(file));
  if (base !== 'mise' && base !== 'rustup') return fs.realpathSync(file);
  const run = spawnSync(file === fs.realpathSync(file) ? file : fs.realpathSync(file), ['which', name], { cwd, env: { ...env, PATH: searchDirs(env).join(':') }, encoding: 'utf8', timeout: 20000 });
  const found = run.status === 0 ? run.stdout.trim().split('\n').pop() : '';
  return found && path.isAbsolute(found) && executable(found) ? fs.realpathSync(found) : null;
}

// A toolchain binary is hashed once per (path, size, mtime, ctime, inode): resolveToolchain runs on every check, and node or git is tens of
// megabytes. ctime moves on every write and utimes cannot set it, so a same-size, same-mtime edit still changes the key; and, as git does for
// "racily clean" files, nothing changed in the last RACY_MS is cached, because a second write within the clock's granularity could share its ctime.
// One the bridge can run but not read (mode 0111) is identified by those stat fields instead of failing the check.
const IDENTITY_CACHE_MAX = 64, RACY_MS = 2000;
const identityCache = new Map();
const toolStamp = st => `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
const changingTool = () => Object.assign(new Error('Toolchain binary changed while its identity was read; retry'), { code: 'TOOL_IDENTITY_CHANGED' });
export const fileIdentity = (name, real, now = Date.now()) => {
  const st = fs.statSync(real), stamp = toolStamp(st), hit = identityCache.get(real);
  if (hit?.stamp === stamp) { identityCache.delete(real); identityCache.set(real, hit); return { name, ...hit.identity }; }
  let identity, fd;
  try {
    fd = fs.openSync(real, 'r');
    if (toolStamp(fs.fstatSync(fd)) !== stamp) throw changingTool();
    const bytes = fs.readFileSync(fd);
    if (toolStamp(fs.fstatSync(fd)) !== stamp || toolStamp(fs.statSync(real)) !== stamp || bytes.length !== st.size) throw changingTool();
    identity = { path: real, size: st.size, sha256: hash(bytes) };
  } catch (error) {
    if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
    if (toolStamp(fs.statSync(real)) !== stamp) throw changingTool();
    identity = { path: real, size: st.size, sha256: null, mtime_ms: st.mtimeMs, ctime_ms: st.ctimeMs, ino: st.ino };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  if (now - Math.max(st.mtimeMs, st.ctimeMs) > RACY_MS) {
    identityCache.delete(real);
    identityCache.set(real, { stamp, identity });
    if (identityCache.size > IDENTITY_CACHE_MAX) identityCache.delete(identityCache.keys().next().value);
  }
  return { name, ...identity };
};
// The operating system release: a system upgrade replaces the interpreters a prepared environment links to.
let osRelease;
const systemIdentity = () => osRelease ??= (() => { try { return hash(fs.readFileSync('/etc/os-release')); } catch { return null; } })();

// Resolve the one npm mount used by both the cache identity and the host runner.
export function resolveGuestNpmMount(nodePath) {
  const install = fs.realpathSync(path.resolve(path.dirname(nodePath), '..'));
  if (install === path.parse(install).root) throw changingTool();
  const pending = ['lib', 'node_modules', 'npm'].map(part => ({ part, required: false }));
  let dir = install, links = 0, components = 0;
  while (pending.length) {
    if (++components > 256) throw changingTool();
    const { part, required } = pending.shift();
    if (!part || part === '.') continue;
    if (part === '..') {
      if (dir === install) throw changingTool();
      dir = path.dirname(dir);
      continue;
    }
    const next = path.join(dir, part);
    let stat;
    try { stat = fs.lstatSync(next); }
    catch (error) { if (!required && error.code === 'ENOENT') return null; throw error; }
    if (stat.isDirectory()) { dir = next; continue; }
    if (!stat.isSymbolicLink() || ++links > 32) throw changingTool();
    let target = fs.readlinkSync(next);
    if (path.isAbsolute(target)) {
      if (target !== install && !target.startsWith(install + path.sep)) throw changingTool();
      target = target.slice(install.length);
      dir = install;
    }
    // Process raw components in order: normalizing away a link/.. can
    // turn a different on-disk path into an apparently safe lexical path.
    pending.unshift(...target.split(path.sep).map(part => ({ part, required: true })));
  }
  if (dir === install) throw changingTool();
  return dir;
}

// Hash the mounted distribution, including dependencies, not npm from PATH.
const MAX_NPM_FILES = 20000, MAX_NPM_BYTES = 128 * 1024 ** 2;
function mountedNpmIdentity(root) {
  if (root === null) return 'absent';
  if (!fs.lstatSync(path.join(root, 'bin')).isDirectory()) throw changingTool();
  for (const rel of ['package.json', 'bin/npm-cli.js', 'bin/npx-cli.js']) {
    if (!fs.lstatSync(path.join(root, rel)).isFile()) throw changingTool();
  }
  const records = new Map(), stamps = new Map();
  let bytesLeft = MAX_NPM_BYTES;
  const visit = rel => {
    if (records.size >= MAX_NPM_FILES || rel.split('/').length > 64) throw changingTool();
    const file = path.join(root, rel), st = fs.lstatSync(file);
    const stamp = toolStamp(st), mode = st.mode & 0o7777;
    stamps.set(rel, stamp);
    if (st.isDirectory()) {
      records.set(rel, ['dir', mode]);
      const entries = fs.opendirSync(file);
      try {
        for (let ent; (ent = entries.readSync());) visit(rel ? rel + '/' + ent.name : ent.name);
      } finally { entries.closeSync(); }
    } else if (rel && st.isSymbolicLink()) {
      const target = fs.readlinkSync(file);
      if (path.isAbsolute(target)) throw changingTool();
      records.set(rel, ['link', path.posix.normalize(path.posix.join(path.posix.dirname(rel), target)), target]);
    } else if (rel && st.isFile()) {
      if (st.size > bytesLeft) throw changingTool();
      bytesLeft -= st.size;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        if (toolStamp(fs.fstatSync(fd)) !== stamp) throw changingTool();
        const bytes = Buffer.allocUnsafe(st.size);
        for (let at = 0; at < bytes.length;) {
          const n = fs.readSync(fd, bytes, at, bytes.length - at, null);
          if (!n) throw changingTool();
          at += n;
        }
        if (toolStamp(fs.fstatSync(fd)) !== stamp) throw changingTool();
        records.set(rel, ['file', mode, hash(bytes)]);
      } finally { fs.closeSync(fd); }
    } else throw changingTool();
  };
  visit('');
  for (const [rel, record] of records) {
    // Never follow npm links on the host. Only accept targets observed in the
    // mounted tree; absolute, escaping, chained and dangling links are unproven.
    if (record[0] === 'link' && !['file', 'dir'].includes(records.get(record[1])?.[0])) throw changingTool();
    if (toolStamp(fs.lstatSync(path.join(root, rel))) !== stamps.get(rel)) throw changingTool();
  }
  for (const rel of ['package.json', 'bin/npm-cli.js', 'bin/npx-cli.js']) {
    if (records.get(rel)?.[0] !== 'file') throw changingTool();
  }
  return hash(JSON.stringify([...records.keys()].sort().map(rel => [rel, records.get(rel)])));
}

const GUEST_ALIASES = new Map([
  ['/runtime/node', 'node'], ['/budget/bin/npm', 'npm'], ['/budget/bin/npx', 'npx'],
]);
const guestCommand = name => GUEST_PROVIDED.has(name) ? name : GUEST_ALIASES.get(name);
function mountedNodeIdentity(nodePath) {
  const st = fs.statSync(nodePath);
  if (!st.isFile() || st.size > 256 * 1024 ** 2) throw changingTool();
  const identity = fileIdentity('node', nodePath);
  if (!identity.sha256) throw changingTool();
  return identity;
}

export function resolveToolchain(commands, { cwd = process.cwd(), env = process.env, nodePath = process.execPath, preparedSetup = false } = {}) {
  const binds = [], pathDirs = [], identity = [], missing = [], unsupported = [];
  const seenRoots = new Set(), seenNames = new Set(), selected = new Map();
  // The guest exposes npm to all prepared setups, including opaque shell wrappers.
  const requiresNpm = commands.some(name => ['npm', 'npx'].includes(guestCommand(name)));
  const requested = (preparedSetup ? [...commands, 'npm'] : commands).flatMap(name => {
    if(typeof name!=='string') return [name];
    const prerequisite=PREREQUISITES[path.basename(name)];
    return typeof prerequisite==='string'?[name,prerequisite]:[name];
  });
  for (const name of requested) {
    if (typeof name !== 'string' || !name || seenNames.has(name)) continue;
    seenNames.add(name);
    let real = null;
    if (guestCommand(name)) { selected.set(name,null); continue; }
    if (path.isAbsolute(name)) {
      if (SANDBOX_OWN.some(prefix => name.startsWith(prefix))) continue;
      if (visibleInSandbox(name)&&executable(name)) {
        real=fs.realpathSync(name);
        if(visibleInSandbox(real)) { selected.set(name,real); continue; }
      } else if (executable(name)) real=unwrap(path.basename(name),name,cwd,env);
      if (!real) { missing.push(name); continue; }
    } else {
      if (name.includes('/')) continue; // ./gradlew and friends come from the repository itself
      const sandboxDirectories = [...pathDirs, ...SANDBOX_PATH];
      const system = sandboxDirectories.map(dir => path.join(dir, name)).find(executable);
      if (system) {
        real=fs.realpathSync(system);
        if(visibleInSandbox(real)||pathDirs.includes(path.dirname(real))) {
          selected.set(name,real); continue;
        }
      }
      for (const dir of real?[]:searchDirs(env)) {
        const candidate = path.join(dir, name);
        if (!executable(candidate)) continue;
        real = unwrap(name, candidate, cwd, env);
        if (real) break;
      }
      if (!real) { missing.push(name); continue; }
    }
    const root = TOOLCHAIN_ROOTS.map(pattern => pattern.exec(real)?.[1]).find(Boolean);
    const absoluteAlias=path.isAbsolute(name)&&!visibleInSandbox(name)&&root&&!name.startsWith(root+'/');
    if(SDK_LAUNCHERS.has(path.basename(name))&&((!visibleInSandbox(real)&&!root)||absoluteAlias)) {
      unsupported.push(name);
      continue;
    }
    selected.set(name,real);
    if (visibleInSandbox(real)) { if (!pathDirs.includes(path.dirname(real))) pathDirs.push(path.dirname(real)); continue; }
    if (root) {
      if (!seenRoots.has(root)) { seenRoots.add(root); binds.push({ host: root, dest: root }); }
      if (!pathDirs.includes(path.dirname(real))) pathDirs.push(path.dirname(real));
    } else if (!path.isAbsolute(name)) binds.push({ host: real, dest: '/budget/bin/' + name });
    else binds.push({ host: real, dest: name });
  }
  // Discovery above composes the complete mount and PATH plan. An SDK added by
  // any later command can shadow an earlier discovery in that final PATH.
  // Resolve without host PATH or new binds; only the sandbox's existing views
  // may supply the executable now.
  const covered = file => visibleInSandbox(file) || [...seenRoots].some(root => file.startsWith(root+'/'));
  const finalPath = [...new Set([...pathDirs, ...SANDBOX_PATH])];
  const finalCommand = name => {
    const isolated = binds.find(bind => bind.dest === '/budget/bin/'+name);
    if (isolated) return isolated.host;
    for (const dir of finalPath) {
      // The sandbox creates /bin -> /usr/bin; do not inspect a separate host /bin.
      const candidate = path.join(dir === '/bin' ? '/usr/bin' : dir,name);
      let st;
      try { st = fs.statSync(candidate); }
      catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        // An unresolved symlink is not proof of an absent earlier candidate.
        try { if (fs.lstatSync(candidate).isSymbolicLink()) return null; }
        catch (missing) { if (missing.code !== 'ENOENT' && missing.code !== 'ENOTDIR') throw missing; }
        continue;
      }
      if (!st.isFile() || !(st.mode & 0o111)) continue;
      const real = fs.realpathSync(candidate);
      return covered(candidate) && covered(real) ? real : null;
    }
    return null;
  };
  let guestNode, guestNpm, guestNpmMount;
  const unverified = [];
  for (const name of seenNames) {
    if (path.isAbsolute(name) && !selected.has(name)) continue; // sandbox-owned path, or already refused
    if (!path.isAbsolute(name) && name.includes('/')) continue;
    const guest = guestCommand(name);
    if (guest) {
      if (!preparedSetup || guest === 'systemctl') {
        identity.push({ name, guest: process.version });
      } else {
        try {
          const node = guestNode ??= mountedNodeIdentity(nodePath);
          if (guest !== 'node' && guestNpmMount === undefined) guestNpmMount = resolveGuestNpmMount(nodePath);
          const npm = guest === 'node' ? null : guestNpm ??= mountedNpmIdentity(guestNpmMount);
          if (npm === 'absent' && requiresNpm) throw changingTool();
          identity.push({ name, guest_node: node.sha256, ...(npm ? { guest_npm: npm } : {}) });
        } catch { unverified.push(name); }
      }
      continue;
    }
    // Keep existing typed discovery refusals; do not bless a command that
    // could not be resolved/approved during bind discovery.
    if (!selected.has(name)) continue;
    let real;
    try { real = path.isAbsolute(name) ? selected.get(name) : finalCommand(name); }
    catch { real = null; }
    if (real === null) unsupported.push(name);
    else identity.push(fileIdentity(name,real));
  }
  return { binds, pathDirs, identity, missing, unsupported, unverified, ...(guestNpmMount === undefined ? {} : { guestNpmMount }) };
}

export function toolchainLayoutError(unsupported) {
  return failure('toolchain_unsupported_layout', `${unsupported.join(', ')} could not be resolved within the sandbox's visible system paths and supported SDK layouts; install a supported toolchain on the bridge computer`);
}

export function toolchainMissingError(missing) {
  return failure('toolchain_missing', `${missing.join(', ')} not found on the bridge computer; install it, or add its directory to DALAN_TOOL_PATH in the bridge service environment (dalan checks enable records your PATH there)`);
}

// The key: the repository, the bytes of each input file at the base commit (read), the setup command, the toolchain, the system,
// and the sorted mask set: setup without masks may copy a tracked sensitive file into /cache, so a job masking that file must
// never reuse (mount) that copy. `read(name)` returns the base commit's bytes, or null only when the path is absent; a read
// failure throws setup_input_unverified rather than publishing under the absent key. The default reads the files in dir.
function inputs(dir, setup, toolchain, { repo = null, read, masks = [], companion = null } = {}) {
  if (toolchain.unverified?.length)
    throw failure('setup_toolchain_unverified', `could not verify the mounted toolchain for ${toolchain.unverified.join(', ')}; no environment was prepared or reused`);
  const root = path.resolve(dir);
  read ??= name => readRegular(path.join(root, name), true);
  const files = {};
  for (const name of setup.inputs) {
    let bytes;
    try { bytes = read(name); }
    catch (error) { throw failure('setup_input_unverified', `could not read setup input ${name} at the base commit (${error?.message ?? error}); no environment was prepared or reused`); }
    files[name] = bytes === null || bytes === undefined ? null : hash(bytes);
  }
  const maskSet = [...new Set((masks ?? []).filter(name => typeof name === 'string' && name))].sort();
  const identity = { repo, inputs: files, argv: setup.argv, masks: maskSet, ...(companion?{companion}:{}), toolchain: toolchain.identity, toolchainPath: toolchain.pathDirs ?? [], system: systemIdentity(), platform: process.platform, arch: process.arch };
  return { root, identity, name: hash(JSON.stringify({ repo, files })), key: hash(JSON.stringify({ argv: identity.argv, masks: maskSet, ...(companion?{companion}:{}), toolchain: identity.toolchain, toolchainPath: identity.toolchainPath, system: identity.system, platform: identity.platform, arch: identity.arch })) };
}
const entryPath = (base, input) => path.join(base, input.name, input.key);

function lookup(input, base) {
  const entry = entryPath(base, input);
  try {
    checkParents(base); checkDirectory(base, true); checkDirectory(path.dirname(entry), true); checkDirectory(entry, true);
    const metaPath = path.join(entry, 'metadata.json'), st = fs.lstatSync(metaPath);
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o222)) return null;
    const metadata = JSON.parse(readRegular(metaPath));
    if (JSON.stringify(metadata.identity) !== JSON.stringify(input.identity)) return null;
    const treePath = path.join(entry, 'env'), tree = fs.lstatSync(treePath);
    if (!tree.isDirectory() || tree.isSymbolicLink() || tree.uid !== process.getuid()) return null;
    markUsed(entry);
    return { treePath, key: `${input.name}/${input.key}` };
  } catch { return null; }
}

// Walks without following links. Links stay as they are: they are only ever resolved inside the sandbox, where the owner's files are absent.
function treeBytes(dir) {
  let total = 0;
  const walk = file => {
    const st = fs.lstatSync(file);
    if (st.uid !== process.getuid()) throw failure('dependencies_invalid', 'prepared environment contains a file of another user');
    if (st.isDirectory()) for (const name of fs.readdirSync(file)) walk(path.join(file, name));
    else if (st.isFile()) total += st.blocks * 512;
    else if (!st.isSymbolicLink()) throw failure('dependencies_invalid', 'special file in prepared environment');
  };
  walk(dir);
  return total;
}

// Setup ran as the owner: a set-user-ID file it left would run as the owner if anything on the host executed it.
function dropSpecialBits(file) {
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink()) return;
  if (st.mode & 0o7000) fs.chmodSync(file, st.mode & 0o777);
  if (st.isDirectory()) for (const name of fs.readdirSync(file)) dropSpecialBits(path.join(file, name));
}

export function resolvePreparedEnv(dir, setup, toolchain, options = {}) {
  return lookup(inputs(dir, setup, toolchain, options), preparedEnvStore(options));
}

// The last bytes of setup output, for the owner and the worker to see why setup failed.
const tail = bytes => { const text = Buffer.from(bytes ?? []).subarray(-2048).toString('utf8'); return text ? `; last output:\n${text}` : ''; };

const inFlight = new Map();
// dir: the job checkout (only read for the input hashes, which the caller has already compared with the base commit).
// exportBase(destination): writes the base commit's files into destination. run(options): runHostBudget.
// A setup run's public-only network comes from pasta and ip (host-budget-storage.py, start_setup_sandbox).
const SYSTEM_BIN = ['/usr/bin', '/usr/sbin', '/bin', '/sbin'];
export function setupNetworkMissing(exists = fs.existsSync) {
  return ['pasta', 'ip'].filter(name => !SYSTEM_BIN.some(dir => exists(path.join(dir, name))));
}

export function preparePreparedEnv({ dir, setup, toolchain, repo = null, read, budgets, exportBase, run, maskPaths = () => [], masks = [], cancelled, cacheDir, maxBytes = PREPARED_ENV_MAX_BYTES, companionMount = null, companion = null, _sharedRetry = false }) {
  const input = inputs(dir, setup, toolchain, { repo, read, masks, companion }), base = preparedEnvStore({ cacheDir });
  const found = lookup(input, base);
  if (found) return Promise.resolve({ ...found, state: 'reused' });
  const missingNetwork = setupNetworkMissing();
  if (missingNetwork.length) return Promise.reject(failure('setup_network_unavailable',
    `setup needs ${missingNetwork.join(' and ')} on the bridge computer, for a network that reaches public addresses only; install passt and iproute2 (for example \`sudo apt install passt iproute2\`)`));
  const flight = `${base}\0${input.name}/${input.key}`;
  if (inFlight.has(flight)) return inFlight.get(flight).catch(error => {
    // The shared run carried the first job's cancel, budgets and masks. A waiter still live must not inherit a rejection
    // caused by that job (its cancellation, its withdrawn permission, a busy host, or its smaller budget): retry once under its own signal/budgets.
    const firstJobOnly = error?.firstJobOnly === true || ['setup_cancelled', 'host_busy'].includes(error?.code) || /budget exceeded/.test(error?.message ?? '');
    if (_sharedRetry || !firstJobOnly || cancelled?.()) throw error;
    return preparePreparedEnv({ dir, setup, toolchain, repo, read, budgets, exportBase, run, maskPaths, masks, cancelled, cacheDir, maxBytes, companionMount, companion, _sharedRetry: true });
  });
  const work = (async () => {
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    checkParents(base); checkDirectory(base, true);
    fs.mkdirSync(path.join(base, input.name), { mode: 0o700, recursive: true }); checkDirectory(path.join(base, input.name), true);
    const stage = fs.mkdtempSync(path.join(base, `.stage-${process.pid}-`));
    try {
      const source = path.join(stage, 'source'), env = path.join(stage, 'env');
      fs.mkdirSync(source, { mode: 0o700 }); fs.mkdirSync(env, { mode: 0o700 });
      exportBase(source);
      // The error of a setup run says when its stop is not proved: then something of it may still be at work.
      let result;
      try { result = await run({ dir: source, budgets, phases: [{ name: 'setup', argv: setup.argv }], setupCache: env, setupMaxBytes: maxBytes, toolchain, maskPaths: maskPaths(source), companionMount, cancelled }); }
      catch (error) { if (error?.hostInvoked) error.setupStopUnproved = true; throw error; }
      const ended = result.notStarted === true || result.stop?.verified === true;
      const refused = (code, message) => Object.assign(failure(code, message), ended ? {} : { setupStopUnproved: true });
      const phase = result.phases?.find(p => p.name === 'setup');
      if (result.cancelled || result.error === 'cancelled')
        throw refused('setup_cancelled', `setup ${JSON.stringify(setup.argv.join(' '))} was cancelled before it finished; no environment published${tail(result.bytes)}`);
      if (result.check_busy || result.error === 'check_busy')
        throw refused('host_busy', `setup ${JSON.stringify(setup.argv.join(' '))} could not run because the host is busy; no environment published${tail(result.bytes)}`);
      if (result.error || phase?.exit?.code !== 0) {
        if (result.error === 'budget exceeded: setup disk')
          throw refused('dependencies_install_failed', `setup wrote more than the ${Math.floor(maxBytes / 1024 ** 3)} GiB limit for a prepared environment to /cache and was stopped; no environment published${tail(result.bytes)}`);
        const reason = result.error ?? `setup exited with status ${phase?.exit?.code ?? 'unknown'}`;
        throw refused('dependencies_install_failed', `setup ${JSON.stringify(setup.argv.join(' '))} failed (${reason}); no environment published${tail(result.bytes)}`);
      }
      const bytes = treeBytes(env);
      if (bytes > maxBytes) throw failure('dependencies_install_failed', `setup wrote ${Math.ceil(bytes / 1024 ** 2)} MiB to /cache, over the ${Math.floor(maxBytes / 1024 ** 3)} GiB limit for a prepared environment; no environment published`);
      fs.rmSync(source, { recursive: true, force: true });
      // The tree keeps the modes setup gave it: a check mounts it only as the read-only lower layer of an overlay, and tools
      // there must be able to write beside what setup installed (Python bytecode, lock files), which a read-only mode would deny.
      dropSpecialBits(env);
      fs.writeFileSync(path.join(stage, 'metadata.json'), JSON.stringify({ identity: input.identity, bytes }) + '\n', { mode: 0o400 });
      const destination = entryPath(base, input);
      if (fs.existsSync(destination)) {
        const existing = lookup(input, base);
        if (existing) return { ...existing, state: 'reused' };
        // Keep the old inodes for any running read-only mount; the new bytes go to a new path.
        fs.renameSync(destination, path.join(base, '.replaced-' + randomUUID()));
      }
      // Another bridge process may publish the same key first; then its entry is the one to use.
      try { fs.renameSync(stage, destination); }
      catch (error) { const winner = lookup(input, base); if (winner) return { ...winner, state: 'reused' }; throw error; }
      const published = lookup(input, base);
      if (!published) throw failure('dependencies_invalid', 'prepared environment failed validation after publication');
      return { ...published, state: 'prepared' };
    } finally {
      if (fs.existsSync(stage)) { thawTree(stage); fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
    }
  })();
  inFlight.set(flight, work);
  return work.finally(() => inFlight.delete(flight));
}

export const prunePreparedEnvStore = (options = {}) => pruneNodeStore({ ...options, base: preparedEnvStore(options) });
