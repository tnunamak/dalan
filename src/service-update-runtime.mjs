import fs from 'node:fs';
import { controlLaunchd, launchdLabels } from './service-launchd.mjs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { defaultPath } from './paths.mjs';
import { adminSocketPath } from './admin-socket.mjs';
import { initAsFiles } from './as-files.mjs';
import { WORKER_TOOL_LISTS } from './worker-tool-list.mjs';
import { persistReleaseDirectory } from './service-update-durability.mjs';

// The package this install came from. A fork or renamed package updates itself from its own name.
const PACKAGE = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name;
const PUBLIC_REGISTRY = 'https://registry.npmjs.org';
const REPO = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const TIMEOUT = 30_000;
const fail = message => { throw new Error(message); };
// A request or probe that ran out of time; callers tell a slow service from a broken one by this code.
const timedOut = message => Object.assign(new Error(message), { code: 'ETIMEDOUT' });
const MAX_TARBALL_BYTES = 200 * 1024 * 1024;

function splitSystemdWords(value) {
  const words = [];
  let word = '', quote = null;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '\\' && i + 1 < value.length) { word += char + value[++i]; continue; }
    if (quote) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === '"' || char === "'") quote = char;
    else if (/\s/.test(char)) { if (word) { words.push(word); word = ''; } }
    else word += char;
  }
  if (quote) fail('systemd returned an invalid service environment');
  if (word) words.push(word);
  return words;
}

function unescapeSystemdValue(value) {
  return value.replace(/\\(x[0-9a-fA-F]{2}|[\\nrtse])/g, (_, code) => {
    if (code[0] === 'x') return String.fromCharCode(Number.parseInt(code.slice(1), 16));
    return ({ '\\': '\\', n: '\n', r: '\r', t: '\t', s: ' ', e: '\x1b' })[code];
  });
}

function effectiveServiceEnvironment(receipt, options = {}) {
  if (receipt.platform === 'darwin' || !receipt.unit) return {};
  const unit = String(receipt.unit).endsWith('.service') ? String(receipt.unit) : `${receipt.unit}.service`;
  if (!/^[A-Za-z0-9_.@-]+\.service$/.test(unit)) fail('invalid service unit name in receipt');
  let output;
  try {
    output = (options.execFileSync ?? execFileSync)('systemctl', ['--user', 'show', '--property=Environment', '--value', unit], {
      encoding: 'utf8', timeout: 10_000, env: { ...process.env, LC_ALL: 'C' },
    });
  } catch { fail('could not read the effective service environment'); }
  const result = {};
  for (const assignment of splitSystemdWords(String(output))) {
    const equals = assignment.indexOf('=');
    if (equals < 1) continue;
    const name = assignment.slice(0, equals);
    if (Object.hasOwn(CATALOG_SETTINGS, name)) result[name] = unescapeSystemdValue(assignment.slice(equals + 1));
  }
  return result;
}

// Only settings that shape the tool catalog reach the candidate; paths, ports, credentials and every other unit value stay behind.
const CATALOG_SETTINGS = Object.freeze({
  DALAN_CATALOG_PROFILE: ['stable', 'questions-v1', 'protocol-v0', 'legacy-v46', 'batch-claim-v1'],
  DALAN_WORKER_TOOL_LIST: WORKER_TOOL_LISTS,
  DALAN_GOZAR_SERVICE: ['0', '1'],
  DALAN_ENABLE_T3_TOOLS: ['0', '1'],
  DALAN_ENABLE_WORKSPACE: ['0', '1'],
});

function catalogSettings(serviceEnv) {
  const result = {};
  for (const [key, value] of Object.entries(serviceEnv ?? {})) {
    if (!Object.hasOwn(CATALOG_SETTINGS, key)) continue;
    if (!CATALOG_SETTINGS[key].includes(value)) fail(`service unit sets an unsupported ${key}`);
    result[key] = value;
  }
  return result;
}

// npm 12 refuses a remote tarball URL as a dependency (allow-remote defaults to none), so the updater fetches the tarball itself,
// checks every byte against the registry's sha512 integrity, and hands npm only a local file. Works the same on npm 10, 11 and 12.
export async function fetchTarball(url, integrity, { timeout = 120_000, fetchImpl = fetch } = {}) {
  let bytes;
  if (/^file:\/\//.test(url)) bytes = fs.readFileSync(fileURLToPath(url));
  else {
    const signal = AbortSignal.timeout(timeout);
    const origin = new URL(url).origin;
    let target = new URL(url), response;
    for (let hops = 0; ; hops++) {
      if (target.origin !== origin || target.username || target.password) fail('release tarball redirect left its approved origin');
      response = await fetchImpl(target.href, { signal, redirect: 'manual' });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (hops >= 5 || !location) fail('release tarball redirect did not resolve');
      target = new URL(location, target);
    }
    if (!response.ok) fail(`release tarball download failed (${response.status})`);
    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > MAX_TARBALL_BYTES) fail('release tarball is too large');
    bytes = Buffer.from(await response.arrayBuffer());
  }
  if (bytes.length > MAX_TARBALL_BYTES) fail('release tarball is too large');
  if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== integrity) fail('release tarball integrity does not match registry metadata');
  return bytes;
}

function validRelease(value, { allowLocalTarball = false } = {}) {
  const localTarball = typeof value?.dist?.tarball === 'string' && (/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//.test(value.dist.tarball) || /^file:\/\//.test(value.dist.tarball));
  let productionTarball = false;
  try { const url = new URL(value?.dist?.tarball); productionTarball = url.protocol === 'https:' && url.hostname === 'registry.npmjs.org'; } catch { /* checked below */ }
  if (!value || value.name !== PACKAGE || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value.version ?? '') ||
      !value.dist || typeof value.dist.tarball !== 'string' || (!productionTarball && !(allowLocalTarball && localTarball)) ||
      typeof value.dist.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(value.dist.integrity)) {
    fail('npm registry returned invalid Dalan release metadata');
  }
  return { name: value.name, version: value.version, dist: { tarball: value.dist.tarball, integrity: value.dist.integrity } };
}

function requestJson(url, { timeout = TIMEOUT, socketPath, headers = {}, allowHttp = false } = {}) {
  return new Promise((resolve, reject) => {
    let absoluteTimer, settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(absoluteTimer);
      fn(value);
    };
    const target = new URL(url);
    const transport = target.protocol === 'https:' ? https : http;
    if (target.protocol !== 'https:' && !socketPath && !(allowHttp && target.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(target.hostname))) return finish(reject, new Error('HTTPS required'));
    const req = transport.request({ ...(socketPath ? { socketPath, path: url } : { hostname: target.hostname, port: target.port || undefined, path: target.pathname + target.search }), method: 'GET', headers, timeout }, res => {
      const chunks = []; let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size > 2 * 1024 * 1024) req.destroy(new Error('response too large')); else chunks.push(chunk); });
      res.on('aborted', () => finish(reject, new Error('response ended before completion')));
      res.on('error', error => finish(reject, error));
      res.on('end', () => {
        if (res.statusCode !== 200) return finish(reject, Object.assign(new Error(`request failed (${res.statusCode})`), { statusCode: res.statusCode }));
        try { finish(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { finish(reject, new Error('invalid JSON response')); }
      });
    });
    req.on('timeout', () => req.destroy(timedOut('request timed out')));
    req.on('error', error => finish(reject, error));
    absoluteTimer = setTimeout(() => req.destroy(timedOut('request timed out')), timeout);
    req.end();
  });
}

function run(command, args, { cwd, env, timeout = TIMEOUT } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '', done = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.stderr.on('data', chunk => { if (stderr.length < 8192) stderr += chunk.toString().slice(0, 8192 - stderr.length); });
    child.on('error', error => { if (done) return; done = true; clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => { if (done) return; done = true; clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`${path.basename(command)} failed (${signal || code})${stderr.trim() ? `: ${stderr.trim().slice(0, 1000)}` : ''}`)); });
  });
}

export async function latestRelease(_receipt, { registry = PUBLIC_REGISTRY } = {}) {
  const localTestRegistry = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(registry);
  if (!/^https:\/\//.test(registry) && !localTestRegistry) fail('npm registry must use HTTPS');
  const metadata = await requestJson(`${registry.replace(/\/$/, '')}/${PACKAGE.replace('/', '%2f')}/latest`, { allowHttp: localTestRegistry });
  return validRelease(metadata, { allowLocalTarball: localTestRegistry });
}

function packageAt(home, version) { return path.join(home, 'versions', version, 'node_modules', ...PACKAGE.split('/')); }
function installEnv(dir) {
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, npm_config_userconfig: path.join(dir, '.npmrc'), npm_config_cache: path.join(dir, '.cache') };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  return env;
}

export async function installRelease(home, input, options = {}) {
  const localTestRegistry = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(options.registry ?? '');
  const release = validRelease(input, { allowLocalTarball: localTestRegistry }), versions = path.join(home, 'versions'), destination = packageAt(home, release.version);
  fs.mkdirSync(versions, { recursive: true, mode: 0o700 });
  const versionDir = path.join(versions, release.version);
  const marker = path.join(path.dirname(path.dirname(path.dirname(destination))), '.dalan-release.json');
  if (fs.existsSync(destination)) {
    let existing;
    try { existing = JSON.parse(fs.readFileSync(marker, 'utf8')); } catch { fail(`installed version ${release.version} has no valid integrity receipt`); }
    const pkg = JSON.parse(fs.readFileSync(path.join(destination, 'package.json'), 'utf8'));
    if (existing.integrity !== release.dist.integrity || pkg.name !== PACKAGE || pkg.version !== release.version) fail(`installed version ${release.version} does not match registry integrity`);
    persistReleaseDirectory(versionDir, versionDir);
    return destination;
  }
  const staging = path.join(versions, `.stage-${release.version}-${process.pid}-${randomBytes(5).toString('hex')}`);
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  const registry = options.registry ?? PUBLIC_REGISTRY;
  if (!/^https:\/\//.test(registry) && !/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(registry)) fail('npm registry must use HTTPS');
  try {
    const tarballName = `dalan-${release.version}.tgz`;
    fs.writeFileSync(path.join(staging, tarballName), await fetchTarball(release.dist.tarball, release.dist.integrity, { timeout: options.timeout, fetchImpl: options.fetch }), { mode: 0o600 });
    const pkg = { private: true, name: 'dalan-release-stage', version: '1.0.0', dependencies: { [PACKAGE]: `file:./${tarballName}` } };
    fs.writeFileSync(path.join(staging, 'package.json'), JSON.stringify(pkg), { mode: 0o600 });
    const env = installEnv(staging), npm = options.npm ?? 'npm';
    const base = ['--ignore-scripts', '--no-audit', '--no-fund', '--registry', registry];
    await (options.run ?? run)(npm, ['install', '--package-lock-only', ...base], { cwd: staging, env, timeout: options.timeout ?? TIMEOUT });
    const lock = JSON.parse(fs.readFileSync(path.join(staging, 'package-lock.json'), 'utf8'));
    if (lock.packages?.[`node_modules/${PACKAGE}`]?.integrity !== release.dist.integrity) fail('npm lock integrity does not match registry metadata');
    await (options.run ?? run)(npm, ['ci', ...base, '--omit=dev'], { cwd: staging, env, timeout: options.timeout ?? TIMEOUT });
    const installed = JSON.parse(fs.readFileSync(path.join(staging, 'node_modules', PACKAGE, 'package.json'), 'utf8'));
    if (installed.name !== PACKAGE || installed.version !== release.version) fail('installed package identity does not match registry metadata');
    fs.writeFileSync(path.join(staging, '.dalan-release.json'), JSON.stringify({ name: PACKAGE, version: release.version, integrity: release.dist.integrity }), { mode: 0o600 });
    fs.rmSync(path.join(staging, '.cache'), { recursive: true, force: true });
    fs.rmSync(path.join(staging, '.npmrc'), { force: true });
    fs.rmSync(path.join(staging, tarballName), { force: true });
    persistReleaseDirectory(staging, path.join(versions, release.version));
    return destination;
  } catch (error) { fs.rmSync(staging, { recursive: true, force: true }); throw error; }
}

// The running service reads its workers at the start, so one that was added since is missing there. The remedy is safe in every other case.
const WORKERS_DIFFER = 'service self-check worker set does not match configuration: a worker was added or removed since the service started. Restart the service, then try again';

function validateProbe(value, { expectedWorkers, expectedVersion } = {}) {
  if (!value || typeof value !== 'object' || typeof value.version !== 'string' || value.update_protocol !== 1 || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535 || value.self_check !== true ||
      !value.catalogs || typeof value.catalogs !== 'object' || Array.isArray(value.catalogs) || !Object.keys(value.catalogs).length) fail('service self-check response is incomplete');
  for (const [worker, tools] of Object.entries(value.catalogs)) {
    const names = new Set();
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(worker) || !Array.isArray(tools) || !tools.length || tools.some(tool => {
      if (!tool || typeof tool.name !== 'string' || !tool.name || names.has(tool.name) || typeof tool.description !== 'string' || !tool.inputSchema || typeof tool.inputSchema !== 'object') return true;
      names.add(tool.name); return false;
    })) fail('service self-check returned an invalid worker catalog');
  }
  if (expectedWorkers && JSON.stringify(Object.keys(value.catalogs).sort()) !== JSON.stringify([...expectedWorkers].sort())) fail(WORKERS_DIFFER);
  if (expectedVersion && value.version !== expectedVersion) fail('service self-check version does not match selected package');
  return value;
}

function expectedProbe(home, receipt, repo) {
  const workers = JSON.parse(fs.readFileSync(defaultPath(home, '.config/dot-bridge', 'workers.json'), 'utf8'))?.workers;
  if (!workers || typeof workers !== 'object' || Array.isArray(workers)) fail('worker configuration is invalid for service self-check');
  const packageDir = repo ?? receipt?.repo ?? path.join(home, 'current');
  const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  return { expectedWorkers: Object.keys(workers), expectedVersion: manifest.version };
}

export async function probeService(home, _receipt, options = {}) {
  const socketPath = adminSocketPath(defaultPath(home, '.local/share/dot-bridge'));
  const operator = fs.readFileSync(defaultPath(home, '.config/dot-bridge', 'operator.key'), 'utf8').trim();
  if (!operator || operator.length > 1024) fail('service operator key is invalid');
  const timeout = options.timeout ?? TIMEOUT;
  if (!Number.isFinite(timeout) || timeout <= 0) fail('service probe timeout must be positive');
  const deadline = performance.now() + timeout;
  const expected = expectedProbe(home, _receipt);
  let value;
  try { value = validateProbe(await requestJson('http://localhost/service-check', { socketPath, headers: { 'x-operator-key': operator }, timeout }), expected); }
  catch (error) {
    // A 0.6.0 or 0.6.1 server answers on its admin socket but has no /service-check. That is a running legacy server with no update gate:
    // the updater stops it, switches the package and starts it again. Its catalogs are unknown, so none are compared.
    if (error.statusCode !== 404 || !_receipt?.port) throw error;
    const left = deadline - performance.now();
    if (left <= 0) throw timedOut('service probe timed out');
    await checkLoopback(_receipt.port, left);
    return { legacy: true, version: expected.expectedVersion, update_protocol: 0, port: _receipt.port, self_check: false, catalogs: null };
  }
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw timedOut('service probe timed out');
  await checkLoopback(value.port, remaining);
  return value;
}

export async function sealServiceRestart(home) {
  const cwd=fileURLToPath(new URL('../',import.meta.url));
  const budget=Number(process.env.DALAN_UPGRADE_DRAIN_TIMEOUT_MS??300000);
  if(!Number.isSafeInteger(budget)||budget<1000)fail('DALAN_UPGRADE_DRAIN_TIMEOUT_MS must be an integer of at least 1000');
  // The drain script prints one DRAIN_RESULT line; the updater records it. Output is bounded and only that line is read.
  const out=await new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['scripts/upgrade-drain.mjs','--until-quiescent'],{cwd,env:{...process.env,HOME:home,DALAN_HOME:home},stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='',done=false;
    const timer=setTimeout(()=>child.kill('SIGKILL'),budget+20000);
    child.stdout.on('data',chunk=>{stdout=(stdout+chunk).slice(-16384);});
    child.stderr.on('data',chunk=>{if(stderr.length<8192)stderr+=chunk.toString().slice(0,8192-stderr.length);});
    child.on('error',error=>{if(done)return;done=true;clearTimeout(timer);reject(error);});
    child.on('close',(code,signal)=>{if(done)return;done=true;clearTimeout(timer);code===0?resolve(stdout):reject(new Error(`node failed (${signal||code})${stderr.trim()?`: ${stderr.trim().slice(0,1000)}`:''}`));});
  });
  const line=out.split('\n').find(l=>l.startsWith('DRAIN_RESULT '));
  try { return line?JSON.parse(line.slice('DRAIN_RESULT '.length)):null; } catch { return null; }
}

export function checkLoopback(port, timeout = 1500) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const timer = setTimeout(() => socket.destroy(timedOut('service listener check timed out')), timeout);
    socket.once('connect', () => { clearTimeout(timer); socket.end(); resolve(); });
    socket.once('error', error => { clearTimeout(timer); const wrapped = new Error(`reported loopback listener is unavailable: ${error.message}`); if (error.code === 'ETIMEDOUT') wrapped.code = 'ETIMEDOUT'; reject(wrapped); });
  });
}

// The candidate runs before promotion and may be incompatible or hostile. It receives configuration shape (workers, public origin)
// but never a live secret: signing keys, cookie keys, the storage key and the operator key are generated fresh for each probe.
// The owner files that shape a worker's tool catalog. limits.json sets the claim lease, which bounds lease_ms and
// run_timeout_ms in the claim tools: a candidate run without it advertises a different catalog than the live service.
export const CANDIDATE_CONFIG_FILES = Object.freeze(['workers.json', 'workers-repos.json', 'limits.json']);
function prepareProbeConfig(from, to) {
  const source = defaultPath(from, '.config/dot-bridge'), target = defaultPath(to, '.config/dot-bridge');
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const name of CANDIDATE_CONFIG_FILES) {
    const a = path.join(source, name); if (!fs.existsSync(a)) continue;
    const stat = fs.lstatSync(a); if (!stat.isFile() || stat.isSymbolicLink()) continue;
    const b = path.join(target, name);
    if (name === 'limits.json') {
      // The candidate must not bind owner attention to the owner's real thread: the copy drops both thread settings.
      // A file that is not valid JSON is copied as is, so the candidate fails on it exactly as the live service would.
      let value = null;
      try { value = JSON.parse(fs.readFileSync(a, 'utf8')); } catch { /* copied unchanged below */ }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        delete value.owner_thread_id;
        delete value.worker_notes_thread_id;
        fs.writeFileSync(b, JSON.stringify(value), { mode: stat.mode & 0o777, flag: 'wx' }); fs.chmodSync(b, stat.mode & 0o777);
        continue;
      }
    }
    fs.copyFileSync(a, b, fs.constants.COPYFILE_EXCL); fs.chmodSync(b, stat.mode & 0o777);
  }
  const origin = JSON.parse(fs.readFileSync(path.join(source, 'as.json'), 'utf8'));
  // The probe listens on a port the system picks, so a local-only service (http://127.0.0.1:PORT) cannot keep its address here.
  // The address does not shape the catalog; a reserved HTTPS name that resolves nowhere takes its place.
  initAsFiles(target, { publicUrl: /^http:/.test(origin.public_url) ? 'https://local-service.invalid' : origin.public_url });
  fs.writeFileSync(path.join(target, 'operator.key'), `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
}

function waitForChildClose(child, timeoutMs) {
  return new Promise(resolve => {
    let timer;
    const finish = closed => {
      clearTimeout(timer);
      child.removeListener('close', onClose);
      resolve(closed);
    };
    const onClose = () => finish(true);
    child.once('close', onClose);
    timer = setTimeout(() => finish(false), timeoutMs);
  });
}

export async function stopChild(child, { termTimeoutMs = 3000, killTimeoutMs = 5000 } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.spawned === false || !child.pid) return true;
  const termWait = waitForChildClose(child, termTimeoutMs);
  try { child.kill('SIGTERM'); } catch { /* a probe child may exit while it is being stopped */ }
  if (await termWait) return true;
  if (child.exitCode !== null || child.signalCode !== null || child.spawned === false) return true;
  const killWait = waitForChildClose(child, killTimeoutMs);
  try { child.kill('SIGKILL'); } catch { /* bounded cleanup must not replace the probe result */ }
  return await killWait || child.exitCode !== null || child.signalCode !== null || child.spawned === false;
}

async function requireCatalogGuard(repo, env, receipt, options, stopProbe) {
  const child = (options.spawn ?? spawn)(receipt.node ?? process.execPath, [path.join(repo, 'src/server.mjs')], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  let spawnError = null, closed = false;
  child.on('error', error => { spawnError = error; });
  child.once('close', () => { closed = true; });
  child.stdout?.on('data', chunk => { if (stdout.length < 8192) stdout += chunk.toString().slice(0, 8192 - stdout.length); });
  child.stderr?.on('data', chunk => { if (stderr.length < 8192) stderr += chunk.toString().slice(0, 8192 - stderr.length); });
  try {
    const deadline = performance.now() + (options.guardTimeoutMs ?? 10_000);
    while (performance.now() < deadline) {
      if (spawnError) fail(`candidate service could not start: ${spawnError.message}`);
      if (/MCP listening|admin socket/.test(stdout)) fail('candidate started despite mismatched service catalog pin');
      if (closed) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!closed) fail('candidate did not enforce the service catalog pin before timeout');
    if (/MCP listening|admin socket/.test(stdout)) fail('candidate announced a listener before enforcing the service catalog pin');
    if (child.exitCode === 0 || !stderr.includes('service catalog guard mismatch')) fail('candidate did not reject the mismatched service catalog pin');
  } finally { await stopProbe(child); }
}

// Only fixed diagnostics authored by this module; never propagate socket or filesystem data.
const SAFE_CANDIDATE_PROBE_FAILURES = new Set([
  'service self-check response is incomplete',
  'service self-check returned an invalid worker catalog',
  WORKERS_DIFFER,
  'service self-check version does not match selected package',
  'worker configuration is invalid for service self-check',
  'service operator key is invalid',
  'service probe timeout must be positive',
  'service probe timed out',
]);

export async function probeCandidate(home, receipt, repo, options = {}) {
  const scratchBase = options.scratchBase ?? path.join(os.homedir(), '.tmp');
  fs.mkdirSync(scratchBase, { recursive: true, mode: 0o700 });
  const scratch = fs.mkdtempSync(path.join(scratchBase, 'dalan-candidate-'));
  fs.chmodSync(scratch, 0o700);
  let child;
  let settled = true, succeeded = false;
  const stopProbe = async candidate => {
    if (!(await stopChild(candidate, options.stopBounds))) settled = false;
  };
  try {
    prepareProbeConfig(home, scratch);
    const serviceEnv = await (options.serviceEnvironment?.(receipt) ?? effectiveServiceEnvironment(receipt, options));
    const inherited = catalogSettings(serviceEnv);
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin', NODE_ENV: 'production',
      DALAN_ENABLE_WORKSPACE: receipt.enable_workspace ? '1' : '0', DALAN_ENABLE_T3_TOOLS: receipt.enable_t3 ? '1' : '0',
      ...inherited,
      HOME: scratch, DALAN_HOME: scratch, DALAN_AUTH_MODE: 'builtin', DALAN_BIND_HOST: '127.0.0.1', DALAN_PORT: '0',
    };
    const configDir = defaultPath(scratch, '.config/dot-bridge');
    const pinFile = path.join(configDir, 'service-catalog.json');
    const version = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
    fs.writeFileSync(pinFile, JSON.stringify({ version, catalogs: {} }), { mode: 0o600, flag: 'wx' });
    try { await requireCatalogGuard(repo, env, receipt, options, stopProbe); }
    finally { if (settled) fs.rmSync(pinFile, { force: true }); }
    child = (options.spawn ?? spawn)(receipt.node ?? process.execPath, [path.join(repo, 'src/server.mjs')], { cwd: repo, env, stdio: ['ignore', 'ignore', 'ignore'] });
    let spawnError = null, closed = false;
    child.on('error', error => { spawnError = error; });
    child.once('close', () => { closed = true; });
    const deadline = performance.now() + (options.startupTimeoutMs ?? 20_000);
    let result, lastSafeProbeFailure;
    const probe = options.probeService ?? probeService;
    while (performance.now() < deadline) {
      if (spawnError) fail(`candidate service could not start: ${spawnError.message}`);
      if (closed) fail('candidate service exited before self-check');
      if (child.exitCode !== null || child.signalCode !== null) fail('candidate service exited before self-check');
      try { result = await probe(scratch, { ...receipt, repo }); break; }
      catch (error) {
        if (error instanceof Error && SAFE_CANDIDATE_PROBE_FAILURES.has(error.message)) lastSafeProbeFailure = error.message;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }
    if (!result) fail(lastSafeProbeFailure
      ? `candidate service did not pass its self-check: ${lastSafeProbeFailure}`
      : 'candidate service did not pass its self-check before timeout');
    succeeded = true;
    return result;
  } finally {
    await stopProbe(child);
    if (settled) {
      try { fs.rmSync(scratch, { recursive: true, force: true }); }
      catch {
        const warning = 'Candidate probe temporary files could not be removed.';
        if (succeeded) fail(warning);
        // Keep the initiating error; cleanup is a separate failure.
        console.warn(warning);
      }
    } else {
      const cleanup = Object.assign(new Error('Candidate probe did not confirm child shutdown; temporary files were retained. Stop the remaining probe before removing its temporary files.'), {
        code: 'service_update_probe_cleanup_failed',
      });
      if (succeeded) throw cleanup;
      // Report the cleanup failure separately without replacing the initiating error or exposing a private path.
      console.warn(`${cleanup.code}: ${cleanup.message}`);
    }
  }
}

export async function controlService(receipt, action, options = {}) {
  if (!['stop', 'restart', 'daemon-reload'].includes(action)) fail('unsupported service action');
  const unit = String(receipt.unit ?? '');
  if (!/^[A-Za-z0-9_.@-]+$/.test(unit)) fail('invalid service unit name');
  if (receipt.platform === 'darwin') { (options.launchd ?? controlLaunchd)(receipt, action, options.launchdSeams); return; }
  const name = unit.endsWith('.service') ? unit : `${unit}.service`;
  await (options.run ?? run)('systemctl', ['--user', action, ...(action === 'daemon-reload' ? [] : [name])], { timeout: TIMEOUT });
}

/** The process ID of the running service, or null when it has none or the service manager does not say. */
export async function servicePid(receipt, options = {}) {
  const unit = String(receipt.unit ?? '');
  if (!/^[A-Za-z0-9_.@-]+$/.test(unit)) return null;
  try {
    const [command, args, pattern] = receipt.platform === 'darwin'
      ? ['launchctl', ['print', `user/${process.getuid()}/${launchdLabels(unit).service}`], /^\s*pid = (\d+)$/m]
      : ['systemctl', ['--user', 'show', '--property=MainPID', unit.endsWith('.service') ? unit : `${unit}.service`], /^MainPID=(\d+)$/m];
    const out = (options.execFileSync ?? execFileSync)(command, args, { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' } });
    return Number(pattern.exec(out)?.[1]) || null;
  } catch { return null; }
}
