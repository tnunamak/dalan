import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { mock } from 'node:test';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fetchTarball, latestRelease, installRelease, controlService, probeService, probeCandidate, stopChild, checkLoopback } from '../src/service-update-runtime.mjs';
import { initAsFiles } from '../src/as-files.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { defaultPath } from '../src/paths.mjs';
import './update-probe-unsettled-scratch-test.mjs';

const unresponsiveChild = new EventEmitter();
Object.assign(unresponsiveChild, { pid: 123, exitCode: null, signalCode: null, spawned: true, signals: [] });
unresponsiveChild.kill = signal => { unresponsiveChild.signals.push(signal); return true; };
mock.timers.enable({ apis: ['setTimeout'] });
try {
  const stopping = stopChild(unresponsiveChild, { termTimeoutMs: 10, killTimeoutMs: 10 });
  assert.deepEqual(unresponsiveChild.signals, ['SIGTERM']);
  mock.timers.tick(9);
  await Promise.resolve();
  assert.deepEqual(unresponsiveChild.signals, ['SIGTERM'], 'allow the full TERM grace before escalating');
  mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(unresponsiveChild.signals, ['SIGTERM', 'SIGKILL']);
  mock.timers.tick(9);
  await Promise.resolve();
  assert.equal(unresponsiveChild.listenerCount('close'), 1, 'the KILL wait still has a close listener');
  mock.timers.tick(1);
  assert.equal(await stopping, false, 'an unresponsive probe child must finish bounded shutdown without throwing');
  assert.equal(unresponsiveChild.listenerCount('close'), 0, 'stopChild must remove its close listener after the bounded wait');
} finally {
  mock.timers.reset();
}

// M-274: a loopback check that exhausts the probe deadline must keep ETIMEDOUT
// through the wrap, so the updater reports live_service_unresponsive, not failed.
{
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const checking = checkLoopback(9, 10);
    const rejection = assert.rejects(checking, error => error.code === 'ETIMEDOUT' && /reported loopback listener is unavailable/.test(error.message));
    mock.timers.tick(10);
    await rejection;
  } finally {
    mock.timers.reset();
  }
}

const termResponsiveChild = new EventEmitter();
Object.assign(termResponsiveChild, { pid: 124, exitCode: null, signalCode: null, spawned: true, signals: [] });
termResponsiveChild.kill = signal => {
  termResponsiveChild.signals.push(signal);
  termResponsiveChild.signalCode = 'SIGTERM';
  termResponsiveChild.emit('close', null, 'SIGTERM');
  return true;
};
assert.equal(await stopChild(termResponsiveChild, { termTimeoutMs: 10, killTimeoutMs: 10 }), true);
assert.deepEqual(termResponsiveChild.signals, ['SIGTERM'], 'a child that closes on SIGTERM must not receive SIGKILL');
assert.equal(termResponsiveChild.listenerCount('close'), 0);

// BEGIN isolated registry redirect check
{
  const origin = 'https://registry.npmjs.org';
  const bytes = Buffer.from('synthetic approved response');
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const seen = [];
  const result = await fetchTarball(origin + '/fixture', integrity, {fetchImpl: async (url, options) => {
    seen.push([url, options.redirect]);
    return seen.length === 1
      ? new Response(null, {status: 302, headers: {location: '/fixture-archive'}})
      : new Response(bytes);
  }});
  assert.deepEqual(result, bytes);
  assert.deepEqual(seen, [[origin + '/fixture', 'manual'], [origin + '/fixture-archive', 'manual']]);
}
// END isolated registry redirect check

const testScratch = path.join(os.homedir(), '.tmp'); fs.mkdirSync(testScratch, { recursive: true, mode: 0o700 });
const tmp = fs.mkdtempSync(path.join(testScratch, 'du-'));
const packageDir = path.join(tmp, 'package'); fs.mkdirSync(packageDir);
fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: '0.7.0', files: ['index.js'] }));
fs.writeFileSync(path.join(packageDir, 'index.js'), 'export default 7;\n');
const pack = spawnSync('npm', ['pack', '--pack-destination', tmp], { cwd: packageDir, encoding: 'utf8' });
assert.equal(pack.status, 0, pack.stderr);
const tarball = fs.readFileSync(path.join(tmp, 'tnunamak-dalan-0.7.0.tgz'));
const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64');
let release;
const server = http.createServer((req, res) => {
  if (req.url === '/dalan-0.7.0.tgz' || req.url === '/@tnunamak/dalan/-/dalan-0.7.0.tgz') { res.setHeader('content-type', 'application/octet-stream'); return res.end(tarball); }
  release = { name: '@tnunamak/dalan', version: '0.7.0', dist: { tarball: new URL(`file://${path.join(tmp, 'tnunamak-dalan-0.7.0.tgz')}`).href, integrity } };
  res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(release));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const registry = `http://127.0.0.1:${server.address().port}`;
try {
  assert.deepEqual(await latestRelease({}, { registry }), release);
  await assert.rejects(latestRelease({}, { registry: 'http://example.com' }), /HTTPS/);
  await assert.rejects(latestRelease({}, { registry: 'https://example.invalid' }), /registry|ENOTFOUND|fetch/i);

  const home = path.join(tmp, 'home'); fs.mkdirSync(home, { recursive: true });
  let runs = 0;
  const fakeNpm = async (_command, args, { cwd }) => {
    runs++;
    if (args.includes('--package-lock-only')) {
      fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/@tnunamak/dalan': { integrity } } }));
    } else {
      const dir = path.join(cwd, 'node_modules', '@tnunamak', 'dalan'); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: '0.7.0' }));
    }
  };
  const installed = await installRelease(home, release, { run: fakeNpm, registry });
  assert.equal(path.basename(installed), 'dalan'); assert.equal(runs, 2);
  assert.equal(await installRelease(home, release, { run: () => assert.fail('verified install should be reused'), registry }), installed);
  const bad = { ...release, dist: { ...release.dist, integrity: 'sha512-' + Buffer.alloc(64, 8).toString('base64') } };
  await assert.rejects(installRelease(home, bad, { run: fakeNpm, registry }), /integrity/);

  const realHome = path.join(tmp, 'real-home'); fs.mkdirSync(realHome);
  const realInstalled = await installRelease(realHome, release, { registry, timeout: 60_000 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(realInstalled, 'package.json'), 'utf8')).version, '0.7.0');
  assert.equal(JSON.parse(fs.readFileSync(path.join(realHome, 'versions', '0.7.0', '.dalan-release.json'), 'utf8')).integrity, integrity);
  // npm 12 refuses a remote tarball as a dependency (allow-remote defaults to none). The updater downloads the tarball itself,
  // checks it against the registry's integrity and installs from the local file; the registry's URL here is plain http on loopback.
  const remoteRelease = { ...release, dist: { ...release.dist, tarball: `${registry}/@tnunamak/dalan/-/dalan-0.7.0.tgz` } };
  const remoteHome = path.join(tmp, 'remote-home'); fs.mkdirSync(remoteHome);
  const remoteInstalled = await installRelease(remoteHome, remoteRelease, { registry, timeout: 60_000 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(remoteInstalled, 'package.json'), 'utf8')).version, '0.7.0');
  assert.equal(JSON.parse(fs.readFileSync(path.join(remoteHome, 'versions', '0.7.0', '.dalan-release.json'), 'utf8')).integrity, integrity);
  const remoteBad = path.join(tmp, 'remote-bad'); fs.mkdirSync(remoteBad);
  await assert.rejects(installRelease(remoteBad, { ...remoteRelease, dist: { ...remoteRelease.dist, integrity: 'sha512-' + Buffer.alloc(64, 5).toString('base64') } }, { registry, timeout: 60_000 }), /integrity/);
  assert.deepEqual(fs.readdirSync(path.join(remoteBad, 'versions')), [], 'a tarball that fails its integrity check leaves no staging directory');

  const corrupt = { ...release, dist: { ...release.dist, integrity: 'sha512-' + Buffer.alloc(64, 3).toString('base64') } };
  const badHome = path.join(tmp, 'bad-home');
  await assert.rejects(installRelease(badHome, corrupt, { registry, timeout: 60_000 }), /integrity/);
  assert.deepEqual(fs.readdirSync(path.join(badHome, 'versions')), [], 'failed install must remove its staging directory');

  const config = path.join(home, '.config', 'dot-bridge');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(config, 'operator.key'), 'operator-secret\n', { mode: 0o600 });
  fs.writeFileSync(path.join(config, 'as.json'), JSON.stringify({ version: 1, public_url: 'https://example.test', callbacks: [] }), { mode: 0o600 });
  fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ workers: { codex: { repos: [] } } }), { mode: 0o600 });
  const candidate = path.join(tmp, 'candidate'); fs.mkdirSync(path.join(candidate, 'src'), { recursive: true });
  fs.writeFileSync(path.join(candidate, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: '0.6.0' }));
  const failedScratch = [];
  await assert.rejects(probeCandidate(home, { enable_workspace: false, enable_t3: false }, candidate, { spawn: (_command, _args, options) => {
    failedScratch.push(options.env.HOME); throw new Error('spawn failed');
  } }), /spawn failed/);
  await assert.rejects(probeCandidate(home, { node: path.join(tmp, 'missing-node'), enable_workspace: false, enable_t3: false }, candidate, { spawn: (command, args, options) => {
    failedScratch.push(options.env.HOME); return spawn(command, args, options);
  } }), /could not start/);
  assert.equal(failedScratch.length, 2);
  assert(failedScratch.every(directory => !fs.existsSync(directory)), 'failed probes remove their own scratch without depending on other concurrent probes');

  const fakeCandidateSpawn = () => {
    let calls = 0;
    return () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      child.exitCode = null; child.signalCode = null;
      if (++calls === 1) queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from('service catalog guard mismatch'));
        child.exitCode = 1;
        child.emit('close');
      });
      return child;
    };
  };
  const receipt = { unit: 'dalan-fixture.service', enable_workspace: false, enable_t3: false };
  {
    const guard = fakeCandidateSpawn();
    const child = new EventEmitter();
    Object.assign(child, { pid: 125, exitCode: null, signalCode: null, spawned: true, signals: [] });
    child.kill = signal => { child.signals.push(signal); return true; };
    let scratch;
    await assert.rejects(probeCandidate(home, receipt, candidate, {
      serviceEnvironment: () => ({}),
      scratchBase: tmp,
      spawn: (command, args, options) => {
        if (!scratch) { scratch = options.env.HOME; return guard(command, args, options); }
        return child;
      },
      stopBounds: { termTimeoutMs: 1, killTimeoutMs: 1 },
      probeService: async () => ({ version: '0.6.0', catalogs: {} }),
    }), { code: 'service_update_probe_cleanup_failed' });
    assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(child.listenerCount('close'), 1, 'only the original child observer remains');
    assert.ok(fs.existsSync(scratch), 'unconfirmed shutdown retains the disposable home');
  }
  {
    let unitQuery = 0;
    const launchEnvironments = [];
    let launches = 0;
    const probe = await probeCandidate(home, receipt, candidate, {
      execFileSync: (command, args) => {
        unitQuery++;
        assert.equal(command, 'systemctl');
        assert.deepEqual(args, ['--user', 'show', '--property=Environment', '--value', 'dalan-fixture.service']);
        return 'DALAN_CATALOG_PROFILE=batch-claim-v1 DALAN_GOZAR_SERVICE=1 DALAN_PRIVATE_FIXTURE="fixture value" DALAN_HOME=/real/bridge-home OTHER_VALUE=excluded';
      },
      spawn: (_command, _args, options) => {
        launchEnvironments.push(options.env);
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
        Object.assign(child, { pid: 123, exitCode: null, signalCode: null, spawned: true });
        child.kill = signal => {
          child.signalCode = signal;
          child.emit('close');
          return true;
        };
        if (++launches === 1) queueMicrotask(() => {
          child.stderr.emit('data', Buffer.from('service catalog guard mismatch'));
          child.exitCode = 1;
          child.emit('close');
        });
        return child;
      },
      startupTimeoutMs: 100,
      probeService: async () => ({ version: '0.6.0', catalogs: {} }),
    });
    assert.equal(probe.version, '0.6.0');
    assert.equal(launchEnvironments.length, 2);
    for (const env of launchEnvironments) {
      assert.equal(env.DALAN_CATALOG_PROFILE, 'batch-claim-v1');
      assert.equal(env.DALAN_GOZAR_SERVICE, '1');
      assert.equal(env.DALAN_PRIVATE_FIXTURE, undefined, 'unit settings outside the catalog allowlist stay behind');
      assert.equal(env.DALAN_HOME, env.HOME, 'candidate configuration stays in its disposable home');
      assert.equal(env.OTHER_VALUE, undefined, 'the candidate receives only the service-specific DALAN environment');
      assert.equal(env.DALAN_BIND_HOST, '127.0.0.1');
      assert.equal(env.DALAN_PORT, '0');
      assert.notEqual(env.HOME, home, 'candidate checks use their disposable home');
    }
    assert.equal(unitQuery, 1, 'the unit environment is read once and shared by the catalog guard and candidate');
  }
  await assert.rejects(probeCandidate(home, receipt, candidate, {
    serviceEnvironment: () => ({ DALAN_CATALOG_PROFILE: 'made-up-profile' }),
    spawn: () => { throw new Error('candidate must not start with an unsupported catalog setting'); },
  }), /unsupported DALAN_CATALOG_PROFILE/);
  for (const [message, expected] of [
    ['service self-check version does not match selected package', 'candidate service did not pass its self-check: service self-check version does not match selected package'],
    ['connect ECONNREFUSED fixture-private-socket-path', 'candidate service did not pass its self-check before timeout'],
  ]) {
    await assert.rejects(probeCandidate(home, receipt, candidate, {
      spawn: fakeCandidateSpawn(), startupTimeoutMs: 100,
      probeService: async () => { throw new Error(message); },
    }), { message: expected });
  }

  const socketDir = path.join(home, '.local', 'share', 'dot-bridge'); fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  const socketPath = path.join(socketDir, 'admin.sock');
  const admin = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ version: '0.6.0', catalogs: { codex: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' } }] }, port: 65535, self_check: false })); });
  await new Promise((resolve, reject) => admin.listen(socketPath, error => error ? reject(error) : resolve()));
  await assert.rejects(probeService(home, { repo: candidate }), /self-check response/);
  await new Promise(resolve => admin.close(resolve));
  const hanging = http.createServer((req, res) => {
    const drip = setInterval(() => res.write(' '), 5);
    res.on('close', () => clearInterval(drip));
  });
  await new Promise((resolve, reject) => hanging.listen(socketPath, error => error ? reject(error) : resolve()));
  const started = Date.now();
  const hangingProbe = probeService(home, { repo: candidate }, { timeout: 50 });
  let raceTimer;
  try {
    const outcome = await Promise.race([hangingProbe.then(value => ({ value }), error => ({ error })), new Promise(resolve => { raceTimer = setTimeout(() => resolve(null), 500); })]);
    assert.notEqual(outcome, null, 'admin probe ignored its absolute request deadline while response bytes continued');
    assert.ok(outcome.error && /timed out/.test(outcome.error.message), 'admin probe must reject on its absolute request deadline');
    assert.equal(outcome.error.code, 'ETIMEDOUT', 'a probe that ran out of time is marked so the updater can name a busy service');
    assert.ok(Date.now() - started < 500, 'admin probe must honor its total request timeout');
  } finally {
    clearTimeout(raceTimer);
    hanging.closeAllConnections();
    await new Promise(resolve => hanging.close(resolve));
    await hangingProbe.catch(() => {});
  }

  const isolated = path.join(tmp, 'isolated-service');
  const isolatedConfig = path.join(isolated, '.config', 'dot-bridge');
  fs.mkdirSync(isolatedConfig, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(isolatedConfig, 'workers.json'), JSON.stringify({ workers: { codex: { repos: [] }, claude: { repos: [] } } }), { mode: 0o600 });
  initAsFiles(isolatedConfig, { publicUrl: 'https://service-check.example.test' });
  fs.writeFileSync(path.join(isolatedConfig, 'operator.key'), 'isolated-operator-key\n', { mode: 0o600 });
  fs.writeFileSync(path.join(isolatedConfig, 'as-storage.key'), Buffer.from('LIVE-STORAGE-KEY-0123456789abcde'), { mode: 0o600 });
  // Production secrets must never reach a candidate: record every byte it can read in its scratch HOME at each spawn.
  const liveSecrets = ['as-jwks.json', 'as-cookie-keys.json', 'as-storage.key', 'operator.key'].map(name => ({ name, bytes: fs.readFileSync(path.join(isolatedConfig, name)) }));
  const scratchReadable = [];
  const recordScratch = home => {
    const walk = dir => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const file = path.join(dir, entry.name); entry.isDirectory() ? walk(file) : scratchReadable.push(fs.readFileSync(file)); } };
    walk(home);
  };
  let unauthorizedStatus = null, unauthorizedError = null, candidateStarts = 0;
  const candidateSpawn = (command, args, options) => {
    candidateStarts++;
    recordScratch(options.env.HOME);
    return spawn(command, args, options);
  };
  const checkedProbe = async (scratchHome, receipt) => {
    const result = await probeService(scratchHome, receipt);
    const socket = adminSocketPath(defaultPath(scratchHome, '.local/share/dot-bridge'));
    // The accepted probe proves readiness. Complete the negative probe on the
    // same service before returning and allowing the candidate to shut down.
    await new Promise(resolve => {
      const req = http.request({ socketPath: socket, path: '/service-check', method: 'GET', headers: { 'x-operator-key': 'wrong-key' }, timeout: 1500 }, res => {
        unauthorizedStatus = res.statusCode; res.resume(); res.on('end', resolve);
      });
      req.on('timeout', () => req.destroy(new Error('unauthorized check timed out')));
      req.on('error', error => { unauthorizedError = error; resolve(); }); req.end();
    });
    return result;
  };
  const probe = await probeCandidate(isolated, { node: process.execPath, enable_workspace: true, enable_t3: true }, fileURLToPath(new URL('..', import.meta.url)), {
    spawn: candidateSpawn, probeService: checkedProbe, scratchBase: path.join(tmp, 'long-' + 'x'.repeat(100)),
  });
  assert.equal(probe.self_check, true);
  assert.ok(candidateStarts >= 2 && scratchReadable.length > 0, 'the candidate scratch HOME was inspected at every spawn');
  // Compare distinguishing material (key ids, private values, whole raw keys), not the JSON framing that every key file shares.
  for (const secret of liveSecrets) {
    const tokens = secret.name.endsWith('.json') ? [...secret.bytes.toString('utf8').matchAll(/[A-Za-z0-9_-]{20,}/g)].map(match => Buffer.from(match[0])) : [Buffer.from(secret.bytes.toString('latin1').trim(), 'latin1')];
    assert.ok(tokens.length > 0);
    for (const token of tokens) assert.ok(!scratchReadable.some(bytes => bytes.includes(token)), `candidate scratch HOME exposes production ${secret.name}`);
  }
  assert.deepEqual(Object.keys(probe.catalogs).sort(), ['claude', 'codex']);
  assert.equal(unauthorizedError, null);
  assert.ok(unauthorizedStatus !== null && unauthorizedStatus !== 200, `wrong operator key returned ${unauthorizedStatus}`);

  let systemctlArgs;
  await controlService({ unit: 'dalan-test' }, 'restart', { run: async (...args) => { systemctlArgs = args; } });
  assert.deepEqual(systemctlArgs[1], ['--user', 'restart', 'dalan-test.service']);
  await assert.rejects(controlService({ unit: 'bad;unit' }, 'restart'), /unit/);
} finally {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
}
