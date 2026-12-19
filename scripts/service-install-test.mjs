import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultPath } from '../src/paths.mjs';
import * as service from '../src/service.mjs';
import { managedEntries as entriesForFiles } from '../src/service-manifest.mjs';
const { installService: install, uninstallService } = service;
import { createFakeGozar } from '../src/test-support/gozar-fake.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = process.env.DOT_BRIDGE_SERVICE_INSTALL_TMP ?? path.join(os.homedir(), '.tmp');
fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
// Use the real disposable fixture parent, independently of the runner's home alias.
// Individual tests still create their own intentional invalid or linked paths.
const root = fs.mkdtempSync(path.join(fs.realpathSync(scratch), 'si-'));
const userHome = path.join(root, 'user');
fs.mkdirSync(userHome, { mode: 0o700 });
const gozarHome = path.join(root, 'gozar-state');
fs.mkdirSync(gozarHome, { mode: 0o700 });
const xdg = path.join(userHome, '.config');
const env = { ...process.env, HOME: userHome, XDG_CONFIG_HOME: xdg, GOZAR_HOME: gozarHome };
const assertPrivateGozarHome = value => assert.ok(typeof value === 'string' && (path.resolve(value) === root || path.resolve(value).startsWith(`${root}${path.sep}`)), `Gozar home must be inside test root: ${value}`);
const calls = [];
const installService = (options, seams) => install({ gozar: true, ...options }, { consent: async () => true, ...seams });
const route = { origin: 'https://bridge.example.test', target: '192.0.2.10:8787', verification: { status: 'verified', method: 'challenge' } };
const spawn = (command, args, options = {}) => { assertPrivateGozarHome(options.env?.GOZAR_HOME); calls.push([command, ...args]); return { status: 0, stdout: '', stderr: '' }; };
// A contract-faithful Gozar (the unreleased runtime is not needed here). It records the call in the same list as systemctl so order is visible.
const makeGozar = ({ status = 'verified', mutate = r => r, failWith = null, log = calls, statusOf = () => status } = {}) => {
  const gozar = createFakeGozar();
  const ensure = gozar.ensureRoute;
  gozar.ensureRoute = async request => {
    assertPrivateGozarHome(request.home);
    log.push(['gozar-ensureRoute', request.origin, request.target]);
    if (failWith) throw failWith;
    const view = await ensure(request);
    const result = mutate({ ...view, target: view.hostConfiguration.target.value });
    const verified = statusOf() === 'verified';
    return { ...result, state: verified ? 'usable' : 'unverified', published: verified ? result.origin : null,
      hostConfiguration: { target: { known: true, value: result.target } },
      verification: { ...result.verification, status: verified ? 'verified' : 'unverified' } };
  };
  const routeStatus = gozar.routeStatus;
  gozar.routeStatus = async request => {
    const view = await routeStatus(request);
    if (request.handle.kind !== 'external' || statusOf() === 'verified') return view;
    return { ...view, state: 'unverified', published: null, verification: { status: 'unverified' } };
  };
  return gozar;
};
const privateState = home => {
  const config = defaultPath(home, '.config/dot-bridge');
  const required = ['workers.json', 'service-install.json', 'as.json', 'as-jwks.json', 'as-cookie-keys.json', 'env'];
  const optional = ['workers-repos.json', 'workers-audit.jsonl', 'workers-audit-checkpoint.sqlite', 'workers-audit-checkpoint.sqlite-wal', 'workers-audit-checkpoint.sqlite-shm'];
  const paths = [...required.map(name => [name, path.join(config, name), true]),
    ...optional.map(name => [name, path.join(config, name), false]), ['resource-url', path.join(home, 'resource-url'), false]];
  return Object.fromEntries(paths.map(([name, file, mustExist]) => {
    const exists = fs.existsSync(file);
    if (mustExist) assert.ok(exists, `${file} unexpectedly missing`);
    if (!exists) return [name, null];
    const stat = fs.lstatSync(file);
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), `${file} must be a regular file`);
    assert.equal(stat.mode & 0o777, 0o600, `${file} must remain private`);
    let bytes = fs.readFileSync(file);
    // Each install run stamps the receipt with its own operation id (the manifest names the run that wrote it); every other field must stay put.
    if (name === 'service-install.json') { const receipt = JSON.parse(bytes); delete receipt.operation_id; bytes = JSON.stringify(receipt); }
    return [name, { mode: stat.mode & 0o777, sha256: createHash('sha256').update(bytes).digest('hex') }];
  }));
};

try {
  {
    const badHome = path.join(root, 'malformed-uninstall-receipt');
    const file = defaultPath(badHome, '.config/dot-bridge', 'service-install.json');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, '{broken', { mode: 0o600 });
    const unexpectedSpawn = () => assert.fail('invalid receipt must stop before service manager changes');
    await assert.rejects(uninstallService({ home: badHome }, { env, platform: 'linux', spawn: unexpectedSpawn }), /service receipt is missing or invalid/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
  }

  for (const action of ['disable', 'daemon-reload']) await test(`Linux uninstall stops on a failed ${action}`, async () => {
    const home = path.join(root, `failed-uninstall-${action}`), unitDir = path.join(root, `units-${action}`);
    const unit = path.join(unitDir, 'dalan-fixture.service');
    const receiptFile = defaultPath(home, '.config/dot-bridge', 'service-install.json');
    fs.mkdirSync(path.dirname(receiptFile), { recursive: true, mode: 0o700 });
    fs.mkdirSync(unitDir);
    fs.writeFileSync(unit, 'fixture');
    fs.writeFileSync(receiptFile, JSON.stringify({ schema_version: 1, home, unit: 'dalan-fixture', unit_dir: unitDir }), { mode: 0o600 });
    await assert.rejects(uninstallService({ home }, {
      env, platform: 'linux',
      spawn: (_command, args) => ({
        status: args[1] === action ? 1 : 0,
        stdout: args[1] === 'show' ? 'LoadState=loaded\nActiveState=inactive\n' : '',
        stderr: '',
      }),
    }), new RegExp(action));
    assert.equal(fs.existsSync(receiptFile), true);
    assert.equal(fs.existsSync(unit), action === 'disable');
  });

  await test('service manager errors redact connector credentials before showing details', async () => {
    const home = path.join(root, 'private-diagnostic');
    const secret = 'a'.repeat(64);
    await assert.rejects(installService({ home, origin: route.origin, port: 8787,
      target: route.target, lanPort: 8787, workers: ['dot'] }, {
      env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', proxy: '/usr/lib/systemd/systemd-socket-proxyd',
      gozar: makeGozar(),
      spawn: () => ({ status: 1, stdout: '', stderr: `cannot reach https://bridge.example.test/${secret}/mcp` }),
    }), error => /systemd manager|exit 1/.test(error.message) && !error.message.includes(secret));
  });

  for(const syncFailure of [null,'receipt','parent']) await test(`create-only identical receipt reconciles full durability (${syncFailure??'success'})`,t=>{
    const file='/fixture/service-install.json',parent=path.dirname(file),text='synthetic receipt\n',bytes=Buffer.from(text);
    const dir={dev:1,ino:2,isDirectory:()=>true,isSymbolicLink:()=>false};
    const stat={dev:1,ino:3,isFile:()=>true,isSymbolicLink:()=>false,nlink:1,mode:0o600,
      uid:process.getuid?.(),size:bytes.length,mtimeMs:1,ctimeMs:1};
    const events=[],fdNames={8:'staging',9:'parent',10:'receipt'};
    const eio=Object.assign(Error('synthetic directory or file sync failure'),{code:'EIO'});
    const exists=()=>Object.assign(Error('synthetic identical receipt already exists'),{code:'EEXIST'});
    t.mock.method(fs,'lstatSync',name=>name===file?stat:dir);
    t.mock.method(fs,'realpathSync',name=>name);
    t.mock.method(fs,'mkdirSync',()=>{});
    t.mock.method(fs,'openSync',(name,flags)=>{
      if(name===parent)return 9;
      if(name===file)return 10;
      assert.ok(name.startsWith(file+'.')&&name.endsWith('.tmp'));
      assert.equal(flags,'wx');return 8;
    });
    t.mock.method(fs,'fstatSync',fd=>fd===9?dir:stat);
    t.mock.method(fs,'closeSync',fd=>events.push('close:'+fdNames[fd]));
    t.mock.method(fs,'fchmodSync',(fd,mode)=>{assert.equal(fd,8);assert.equal(mode,0o600);});
    t.mock.method(fs,'writeFileSync',(fd,input,options)=>{
      if(fd===file&&options?.flag==='wx')throw exists(); // old create-only fallback never overwrites either
      assert.equal(fd,8);assert.equal(input,text);
    });
    t.mock.method(fs,'readFileSync',fd=>fd===file?text:Buffer.from(bytes));
    t.mock.method(fs,'linkSync',(_from,to)=>{assert.equal(to,file);throw exists();});
    t.mock.method(fs,'renameSync',()=>assert.fail('a create-only retry must not replace the existing receipt'));
    t.mock.method(fs,'rmSync',name=>{assert.ok(name.startsWith(file+'.'));events.push('discard:staging');});
    t.mock.method(fs,'fsyncSync',fd=>{
      const kind=fdNames[fd];events.push('sync:'+kind);
      if(syncFailure===kind)throw eio;
    });
    let outcome;
    try { service.writeServiceReceipt(file,text,true); }
    catch(error) { outcome=error; }
    if(syncFailure) {
      assert.equal(outcome?.code,'service_receipt_durability_unconfirmed');
      assert.equal(outcome?.cause,eio);
    } else assert.equal(outcome,undefined);
    const expected=['sync:staging','close:staging','sync:receipt'];
    if(syncFailure!=='receipt')expected.push('sync:parent');
    expected.push('close:receipt','close:parent','discard:staging');
    assert.deepEqual(events,expected);
  });

  await test('uninstall help explains the saved route confirmation', async () => {
    const lines = [];
    await service.serviceMain(['help'], { out: text => lines.push(text) });
    assert.match(lines.join(' '), /confirms removal of the saved public route before removing local files/);
  });

  {
    const failedHome = path.join(root, 'autoupdate-setup-failure');
    let attemptedTimer = false;
    // New installs default to no automatic updates; this case asks for them so the timer is set up and fails.
    await assert.rejects(installService({ home: failedHome, origin: route.origin, port: 8787,
      target: route.target, lanPort: 8787, workers: ['dot'], autoUpdate: true }, {
      env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', proxy: '/usr/lib/systemd/systemd-socket-proxyd',
      gozar: makeGozar(), waitForSocket: async () => true,
      spawn(command, args, options) {
        if (command === 'systemctl' && args.includes('enable') && args.some(arg => arg.endsWith('-update.timer'))) {
          attemptedTimer = true;
          return { status: 1, stdout: '', stderr: 'fixture update timer failure' };
        }
        return spawn(command, args, options);
      },
    }), /fixture update timer failure/);
    assert.ok(attemptedTimer);
    assert.ok(fs.existsSync(defaultPath(failedHome, '.config/dot-bridge', 'service-install.json')));
    assert.equal(fs.existsSync(path.join(failedHome, 'resource-url')), false);
  }

  await test('socket readiness clamps each attempt and retry to the monotonic deadline', async () => {
    const oldTime = Date.now, oldTimer = globalThis.setTimeout, oldConnect = net.connect;
    const oldPerformanceNow = Object.getOwnPropertyDescriptor(performance, 'now');
    let wall = 100_000, monotonic = 0, ready, attempts = 0;
    const timers = [], probeTimeouts = [];
    Date.now = () => wall;
    Object.defineProperty(performance, 'now', { configurable: true, value: () => monotonic });
    globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return null; };
    net.connect = () => {
      attempts++;
      const probe = new EventEmitter();
      probe.destroy = () => {};
      probe.setTimeout = ms => { probeTimeouts.push(ms); };
      queueMicrotask(() => probe.emit('error', new Error('fixture socket unreachable')));
      return probe;
    };
    try {
      assert.equal(typeof service.socketIsReady, 'function');
      void service.socketIsReady('unused-fixture-socket', 100).then(value => { ready = value; });
      await Promise.resolve();
      wall -= 60_000;
      monotonic += 200;
      assert.equal(timers.length, 1);
      const retry = timers.shift();
      retry.fn();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(ready, false);
      assert.deepEqual({ attempts, remaining: timers.length, retryDelay: retry.ms, probeTimeouts },
        { attempts: 1, remaining: 0, retryDelay: 100, probeTimeouts: [100] });
    } finally {
      Date.now = oldTime; globalThis.setTimeout = oldTimer; net.connect = oldConnect;
      if (oldPerformanceNow) Object.defineProperty(performance, 'now', oldPerformanceNow);
      else delete performance.now;
    }
  });

  // The service installer takes Gozar from the install tree (an injected Gozar here); no executable on PATH is searched.
  const bundledCalls = [];
  const bundledHome = path.join(root, 'bundled-only');
  const bundledResult = await installService({ home: bundledHome, origin: route.origin, port: 8787,
    target: route.target, lanPort: 8787, workers: ['dot'] }, {
    env: { ...env, PATH: '', GOZAR_BIN: '' }, platform: 'linux', node: '/usr/bin/node',
    repo: '/opt/dalan', proxy: '/usr/lib/systemd/systemd-socket-proxyd', gozar: makeGozar({ log: bundledCalls }),
    spawn(command, args) { bundledCalls.push([command, ...args]); return { status: 0, stdout: '', stderr: '' }; }, waitForSocket: async () => true,
  });
  assert.equal(bundledResult.started, true);
  assert.equal(bundledCalls.filter(call => call[0] === 'gozar-ensureRoute').length, 1);
  assert.equal(bundledCalls.some(call => call[0] === 'gozar'), false, 'no Gozar executable is run');

  // Simulate an installed SDK without the route contract; do not depend on the real package being old.
  const missingHome = path.join(root, 'missing-gozar');
  const missingRuntime = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mock } from 'node:test';
mock.module('@tnunamak/gozar', { namedExports: {} });
const { installService } = await import(${JSON.stringify(new URL('../src/service.mjs', import.meta.url).href)});
const calls = [];
await assert.rejects(installService(${JSON.stringify({ gozar: true, home: missingHome, origin: route.origin, port: 8787,
  target: route.target, lanPort: 8787, workers: ['dot'] })}, {
  env: process.env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', proxy: '/usr/lib/systemd/systemd-socket-proxyd',
  spawn(command, args) { calls.push([command, ...args]); return { status: 0, stdout: '' }; },
  waitForSocket: async () => true,
}), error => error.code === 'runtime_missing' && /Gozar.*(update|reinstall)/i.test(error.message));
assert.deepEqual(calls, [], 'missing Gozar refuses before starting or enabling any unit');
`], { cwd: repo, env: { ...env, PATH: '', GOZAR_BIN: '' }, encoding: 'utf8' });
  assert.equal(missingRuntime.status, 0, missingRuntime.stderr || missingRuntime.stdout);
  assert.equal(fs.existsSync(missingHome), false);

  // Gozar refuses a group-writable ancestor of its state directory; refuse before any unit or start.
  const wideHome = path.join(root, 'wide-user');
  fs.mkdirSync(path.join(wideHome, '.local'), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(wideHome, '.local'), 0o775);
  const wideCalls = [];
  const wideBridge = path.join(root, 'wide-bridge');
  await assert.rejects(installService({ home: wideBridge, origin: route.origin, port: 8787,
    target: route.target, lanPort: 8787, workers: ['dot'] }, {
    gozar: makeGozar(), env: { ...env, HOME: wideHome, XDG_CONFIG_HOME: xdg, GOZAR_HOME: undefined }, platform: 'linux', node: '/usr/bin/node',
    repo: '/opt/dalan', proxy: '/usr/lib/systemd/systemd-socket-proxyd',
    spawn(command, args) { wideCalls.push([command, ...args]); return { status: 0, stdout: '' }; },
    waitForSocket: async () => true,
  }), error => {
    // Gozar checks from the filesystem root down, so a host ancestor that is already group-writable is named first.
    const named = /Run: chmod go-w (\S+)/.exec(error.message)?.[1];
    return named !== undefined && !error.message.includes('\n') && (fs.statSync(named).mode & 0o022) !== 0
      && path.join(wideHome, '.local').startsWith(named);
  });
  assert.deepEqual(wideCalls, [], 'unsafe Gozar state path refuses before any command runs');
  assert.equal(fs.existsSync(wideBridge), false, 'unsafe Gozar state path refuses before creating the bridge home');
  assert.equal(fs.existsSync(path.join(xdg, 'systemd/user')) && fs.readdirSync(path.join(xdg, 'systemd/user')).some(f => f.includes('wide-bridge')), false);

  const home = path.join(root, 'bridge');
  const bridgeGozar = makeGozar();
  // The worker command below runs the real CLI, so this fixture's current package must contain it.
  const result = await installService({ home, origin: 'https://bridge.example.test', port: 8787,
    target: '192.0.2.10:8787', lanPort: 8787, workers: ['dot', 'muse', 'duet-default', 'duet-dondo'] }, {
    gozar: bridgeGozar, env, platform: 'linux', node: '/usr/bin/node', repo, proxy: '/usr/lib/systemd/systemd-socket-proxyd',
    spawn, waitForSocket: async () => true,
  });
  assert.equal(result.started, true);
  assert.equal(result.route.verification.status, 'verified');
  assert.deepEqual(result.workers, ['dot', 'muse', 'duet-default', 'duet-dondo']);
  assert.equal(fs.statSync(path.join(home, 'resource-url')).mode & 0o777, 0o600);
  const resourceUrl = fs.readFileSync(path.join(home, 'resource-url'), 'utf8').trim();
  assert.match(resourceUrl, /^https:\/\/bridge\.example\.test\/[a-f0-9]{64}\/mcp$/);
  const config = defaultPath(home, '.config/dot-bridge');
  assert.equal(JSON.parse(fs.readFileSync(path.join(config, 'workers.json'))).workers['duet-dondo'].repos.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(config, 'as.json'))).public_url, 'https://bridge.example.test');
  const unitDir = path.join(xdg, 'systemd/user');
  const serviceUnit = fs.readFileSync(path.join(unitDir, result.unit), 'utf8');
  assert.match(serviceUnit, /Environment=DALAN_BIND_HOST=127\.0\.0\.1/);
  assert.match(serviceUnit, /Environment=DALAN_AUTH_MODE=builtin/);
  assert.match(serviceUnit, /Environment=DALAN_GOZAR_SERVICE=1/);
  assert.match(serviceUnit, /Environment=DALAN_CATALOG_PROFILE=stable/);
  const callsBeforeGozar = calls.findIndex(call => call[0] === 'gozar-ensureRoute');
  assert(callsBeforeGozar > 0, 'Gozar route is registered after systemd starts the service');
  assert(calls.some(call => call.join(' ').includes('enable --now') && call.join(' ').includes('target.socket')));
  assert.deepEqual(calls[callsBeforeGozar], ['gozar-ensureRoute', 'https://bridge.example.test', '192.0.2.10:8787']);
  assert(calls.findIndex(call => call.join(' ').includes('enable --now')) < callsBeforeGozar, 'the route is registered only after the service is enabled');

  const grantedRepo = 'example-owner/fixture';
  const grant = spawnSync(process.execPath, ['bin/dalan.mjs', 'worker', 'allow', 'muse', grantedRepo, '--json'], {
    cwd: repo, env: { ...env, HOME: home, DALAN_HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), DALAN_WORKERS_FILE: path.join(config, 'workers.json') }, encoding: 'utf8',
  });
  assert.equal(grant.status, 0, grant.stderr || grant.stdout);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(config, 'workers.json'), 'utf8')).workers.muse.repos, [grantedRepo]);
  const grantEvents = fs.readFileSync(path.join(config, 'workers-audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(grantEvents.some(event => event.worker === 'muse' && event.after.repos.includes(grantedRepo)), 'the existing repository grant must have an owner audit event');

  const installState = privateState(home);
  const retryServiceInstall = () => installService({ home, origin: 'https://bridge.example.test', port: 8787,
    target: '192.0.2.10:8787', lanPort: 8787, workers: ['dot', 'muse', 'duet-default', 'duet-dondo'] }, {
    gozar: bridgeGozar, env, platform: 'linux', node: '/usr/bin/node', repo, proxy: '/usr/lib/systemd/systemd-socket-proxyd',
    spawn, waitForSocket: async () => true,
  });
  // Unit preflight must use the receipt it checked, even if a later pathname read fails.
  {
    const receiptFile = path.join(config, 'service-install.json');
    const readFile = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = (target, ...options) => {
      if (target === receiptFile && ++reads === 3) throw new Error('unchecked receipt reopened');
      return readFile(target, ...options);
    };
    try {
      const preflight = await installService({ home, origin: route.origin, target: route.target, port: 8787, lanPort: 8787,
        workers: ['dot', 'muse', 'duet-default', 'duet-dondo'], writeUnitsOnly: true }, {
        env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', proxy: '/usr/lib/systemd/systemd-socket-proxyd',
        spawn: () => assert.fail('preflight must not run service commands'),
      });
      assert.equal(preflight.started, false);
      assert.equal(reads, 0, 'the receipt is read through its verified descriptor');
    } finally { fs.readFileSync = readFile; }
  }
  const createRuntimeFixture = () => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import path from 'node:path';
    import { hostGitEnv } from ${JSON.stringify(new URL('../src/projects.mjs', import.meta.url).href)};
    const hostEnv = hostGitEnv();
    process.stdout.write(JSON.stringify({ runtime: path.dirname(hostEnv.GIT_ASKPASS), askpass: hostEnv.GIT_ASKPASS }));
  `, root], { env: { ...env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), NODE_OPTIONS: '--disable-warning=ExperimentalWarning' }, encoding: 'utf8' });
  const runtimeFixture = createRuntimeFixture();
  assert.equal(runtimeFixture.status, 0, runtimeFixture.stderr);
  const generatedRuntime = JSON.parse(runtimeFixture.stdout);
  assert.equal(generatedRuntime.runtime, path.join(home, '.tmp/dalan'));
  assert.equal(generatedRuntime.askpass, path.join(generatedRuntime.runtime, 'github-askpass'));
  const sparseRetry = await retryServiceInstall();
  assert.equal(sparseRetry.started, true, 'the hostGitEnv-created sparse runtime root is safe to preserve');
  assert.deepEqual(privateState(home), installState, 'a sparse-runtime retry preserves keys, policy, grants and receipt');
  fs.rmSync(generatedRuntime.askpass);
  const emptyScratchRetry = await retryServiceInstall();
  assert.equal(emptyScratchRetry.started, true, 'empty receipt-backed scratch remains safe to preserve');
  assert.deepEqual(privateState(home), installState, 'an empty-scratch retry preserves keys, policy, grants and receipt');
  assert.equal(createRuntimeFixture().status, 0, 'hostGitEnv restores its private askpass file for later runtime use');

  const runtimeRoot = generatedRuntime.runtime;
  for (const directory of ['artifacts', 'caches', 'host-receipts', 'mirrors', 'run', 'worktrees']) {
    fs.mkdirSync(path.join(runtimeRoot, directory), { mode: 0o700 });
  }
  const worktree = path.join(runtimeRoot, 'worktrees/req_fixture');
  const linkedDirectory = path.join(root, 'linked-repo-content');
  fs.mkdirSync(worktree, { mode: 0o700 });
  fs.mkdirSync(linkedDirectory, { mode: 0o700 });
  fs.symlinkSync(linkedDirectory, path.join(worktree, 'repo-link'));
  const exactRetry = await retryServiceInstall();
  assert.equal(exactRetry.started, true);
  assert.deepEqual(privateState(home), installState, 'an exact --worker retry must preserve keys, policy, grants and receipt');
  assert.equal(fs.lstatSync(path.join(worktree, 'repo-link')).isSymbolicLink(), true, 'repository symlinks inside a workspace are not treated as service-home aliases');

  const runtimeInstallState = privateState(home);
  const askpassFile = generatedRuntime.askpass;
  fs.chmodSync(askpassFile, 0o600);
  await assert.rejects(retryServiceInstall(), /must be a private regular Dalan file/);
  assert.deepEqual(privateState(home), runtimeInstallState, 'unsafe runtime helper mode refusal preserves service state');
  fs.chmodSync(askpassFile, 0o700);
  const savedAskpass = path.join(root, 'saved-askpass');
  fs.renameSync(askpassFile, savedAskpass);
  fs.symlinkSync(savedAskpass, askpassFile);
  await assert.rejects(retryServiceInstall(), /must be a private regular Dalan file/);
  assert.deepEqual(privateState(home), runtimeInstallState, 'runtime helper symlink refusal preserves service state');
  fs.rmSync(askpassFile);
  fs.renameSync(savedAskpass, askpassFile);

  const unrelatedScratch = path.join(home, '.tmp/other');
  fs.mkdirSync(unrelatedScratch, { mode: 0o700 });
  await assert.rejects(installService({ home, origin: 'https://bridge.example.test', port: 8787,
    target: '192.0.2.10:8787', lanPort: 8787, workers: ['dot', 'muse', 'duet-default', 'duet-dondo'] }, {
    gozar: makeGozar(), env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', proxy: '/usr/lib/systemd/systemd-socket-proxyd', spawn,
  }), /contains data outside Dalan runtime scratch/);
  assert.deepEqual(privateState(home), runtimeInstallState, 'unrelated scratch refusal preserves service state');
  fs.rmSync(unrelatedScratch, { recursive: true });

  const unknownRuntime = path.join(runtimeRoot, 'unrecognized');
  fs.mkdirSync(unknownRuntime, { mode: 0o700 });
  await assert.rejects(retryServiceInstall(), /contains an unknown Dalan workspace entry/);
  assert.deepEqual(privateState(home), runtimeInstallState, 'unknown runtime entry refusal preserves service state');
  fs.rmdirSync(unknownRuntime);

  const scratch = path.join(home, '.tmp');
  const scratchBackup = path.join(root, 'scratch-backup');
  fs.renameSync(scratch, scratchBackup);
  fs.symlinkSync(scratchBackup, scratch);
  await assert.rejects(installService({ home, origin: 'https://bridge.example.test', port: 8787,
    target: '192.0.2.10:8787', lanPort: 8787, workers: ['dot', 'muse', 'duet-default', 'duet-dondo'] }, {
    gozar: makeGozar(), env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', proxy: '/usr/lib/systemd/systemd-socket-proxyd', spawn,
  }), /symlink/);
  assert.deepEqual(privateState(home), runtimeInstallState, 'scratch symlink refusal preserves service state');
  fs.rmSync(scratch);
  fs.renameSync(scratchBackup, scratch);

  const runtimeBackup = path.join(root, 'runtime-backup');
  fs.renameSync(runtimeRoot, runtimeBackup);
  fs.symlinkSync(runtimeBackup, runtimeRoot);
  await assert.rejects(installService({ home, origin: 'https://bridge.example.test', port: 8787,
    target: '192.0.2.10:8787', lanPort: 8787, workers: ['dot', 'muse', 'duet-default', 'duet-dondo'] }, {
    gozar: makeGozar(), env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', proxy: '/usr/lib/systemd/systemd-socket-proxyd', spawn,
  }), /symlink/);
  assert.deepEqual(privateState(home), runtimeInstallState, 'runtime symlink refusal preserves service state');
  fs.rmSync(runtimeRoot);
  fs.renameSync(runtimeBackup, runtimeRoot);

  fs.chmodSync(path.join(runtimeRoot, 'artifacts'), 0o755);
  await assert.rejects(installService({ home, origin: 'https://bridge.example.test', port: 8787,
    target: '192.0.2.10:8787', lanPort: 8787, workers: ['dot', 'muse', 'duet-default', 'duet-dondo'] }, {
    gozar: makeGozar(), env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', proxy: '/usr/lib/systemd/systemd-socket-proxyd', spawn,
  }), /must be private/);
  assert.deepEqual(privateState(home), runtimeInstallState, 'non-private container refusal preserves service state');
  fs.chmodSync(path.join(runtimeRoot, 'artifacts'), 0o700);

  const unsafeContainer = path.join(runtimeRoot, 'caches');
  const externalContainer = path.join(root, 'external-cache');
  fs.renameSync(unsafeContainer, externalContainer);
  fs.symlinkSync(externalContainer, unsafeContainer);
  await assert.rejects(installService({ home, origin: 'https://bridge.example.test', port: 8787,
    target: '192.0.2.10:8787', lanPort: 8787, workers: ['dot', 'muse', 'duet-default', 'duet-dondo'] }, {
    gozar: makeGozar(), env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', proxy: '/usr/lib/systemd/systemd-socket-proxyd', spawn,
  }), /symlink/);
  assert.deepEqual(privateState(home), runtimeInstallState, 'container symlink refusal preserves service state');
  fs.rmSync(unsafeContainer);
  fs.renameSync(externalContainer, unsafeContainer);

  const unreceiptedScratchHome = path.join(root, 'unreceipted-scratch');
  fs.mkdirSync(path.join(unreceiptedScratchHome, '.config'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(unreceiptedScratchHome, '.tmp'), { mode: 0o700 });
  await assert.rejects(installService({ home: unreceiptedScratchHome, origin: 'https://bridge.example.test', port: 8787,
    target: '127.0.0.1:8787', workers: ['dot'] }, { env, platform: 'linux', spawn }), /already contains bridge data/);
  assert.equal(fs.existsSync(path.join(unreceiptedScratchHome, '.config/dot-bridge/as.json')), false, 'an empty config directory with scratch is not adopted without a receipt');

  const migratedHome = path.join(root, 'migrated');
  const migratedConfig = defaultPath(migratedHome, '.config/dot-bridge');
  fs.mkdirSync(migratedConfig, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(migratedConfig, 'workers.json'), JSON.stringify({ default_execution: 'none', workers: { dot: { repos: ['example/repo'] } } }) + '\n', { mode: 0o600 });
  let dryCalls = 0;
  const dry = await installService({ home: migratedHome, origin: 'https://bridge.example.test', port: 8790,
    target: '127.0.0.1:8790', workers: [], writeUnitsOnly: true }, {
    gozar: makeGozar(), env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', proxy: null,
    spawn: () => { dryCalls++; throw new Error('write-units-only must not call systemctl or Gozar'); },
  });
  assert.equal(dry.started, false);
  assert.equal(dryCalls, 0);
  assert.equal(fs.existsSync(path.join(migratedConfig, 'as.json')), false, 'write-units-only does not initialize OAuth files');
  assert.equal(fs.readFileSync(path.join(migratedConfig, 'workers.json'), 'utf8').includes('example/repo'), true, 'migration profile is preserved');

  // The preview's optional Node alias probe can use a fixture home if this UID has no passwd entry.
  let previewNodeArgs = [];
  try { os.userInfo(); } catch (error) {
    if (error.code !== 'ERR_SYSTEM_ERROR' || !/uv_os_get_passwd returned ENOENT/.test(error.message)) throw error;
    const fixtureHome = `import os from 'node:os'; os.userInfo = () => ({ homedir: ${JSON.stringify(userHome)} });`;
    previewNodeArgs = ['--import', `data:text/javascript,${encodeURIComponent(fixtureHome)}`];
  }

  const cliHome = path.join(root, 'cli-home');
  const cli = spawnSync(process.execPath, [...previewNodeArgs, path.join(repo, 'bin/dalan.mjs'), 'service', 'install', '--home', cliHome,
    '--public-url', 'https://cli.example.test', '--port', '8798', '--target', '127.0.0.1:8798',
    '--worker=alpha', '--worker', 'beta', '--write-units-only', '--json'], { env, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const cliResult = JSON.parse(cli.stdout);
  assert.equal(cliResult.started, false);
  // The CLI process uses this computer's own service manager: systemd unit names on Linux, one launchd file per agent on macOS.
  if (process.platform === 'linux') assert.deepEqual(cliResult.units, [cliResult.unit, cliResult.unit.replace('.service', '-update.service'), cliResult.unit.replace('.service', '-update.timer')]);
  else console.log(`SKIP systemd unit names of the CLI: they are systemd units, and this is ${process.platform}`);
  assert.equal(fs.existsSync(path.join(cliHome, '.config/dalan/workers.json')), false, 'write-units-only does not create worker or auth state');

  const missingLan = spawnSync(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'service', 'install', '--home', path.join(root, 'bad-lan'), '--public-url', 'https://cli.example.test', '--port', '8798', '--target', '192.0.2.10:8799', '--worker', 'dot', '--write-units-only'], { env, encoding: 'utf8' });
  assert.notEqual(missingLan.status, 0);
  assert.match(missingLan.stderr, /requires --lan-port/);


  // A target other than 127.0.0.1 (a systemd socket proxy) exists on Linux only; macOS refuses it.
  if (process.platform === 'linux') {
    const samePortHome = path.join(root, 'same-port-cli');
    const samePortCli = spawnSync(process.execPath, [...previewNodeArgs, path.join(repo, 'bin/dalan.mjs'), 'service', 'install',
      '--home', samePortHome, '--public-url', 'https://cli.example.test', '--port', '8798',
      '--target', '127.0.0.2:8798', '--lan-port', '8798', '--worker', 'dot', '--write-units-only', '--json'], { env, encoding: 'utf8' });
    assert.equal(samePortCli.status, 0, samePortCli.stderr);
    const samePortResult = JSON.parse(samePortCli.stdout);
    assert.equal(samePortResult.units.length, 5);
    assert.match(fs.readFileSync(path.join(unitDir, samePortResult.unit.replace('.service', '-target.socket')), 'utf8'), /ListenStream=127\.0\.0\.2:8798/);
  } else console.log(`SKIP systemd socket units of the CLI: this is ${process.platform}`);

  const beforeRejectedUnits = fs.readdirSync(unitDir).sort();
  for (const [label, target, lanPort, verifyCmd, error] of [
    ['translation', '192.0.2.10:8799', 8799, undefined, /translated target ports/],
    ['empty-command', '192.0.2.10:8799', 8799, '   ', /nonempty/],
    ['wildcard', '0.0.0.0:8798', 8798, undefined, /wildcard/],
    ['missing-lan', '192.0.2.10:8798', undefined, undefined, /requires --lan-port/],
    ['mismatched-lan', '192.0.2.10:8798', 8797, undefined, /requires --lan-port/],
  ]) {
    const rejectedHome = path.join(root, label);
    const beforeCalls = calls.length;
    await assert.rejects(installService({ home: rejectedHome, origin: route.origin, port: 8798,
      target, lanPort, verifyCmd, workers: ['dot'] }, { env, platform: 'linux', spawn }), error);
    assert.equal(fs.existsSync(rejectedHome), false);
    assert.equal(calls.length, beforeCalls, 'invalid topology must not call systemctl or Gozar');
    const args = [path.join(repo, 'bin/dalan.mjs'), 'service', 'install', '--home', rejectedHome,
      '--public-url', route.origin, '--port', '8798', '--target', target, '--worker', 'dot', '--write-units-only'];
    if (lanPort !== undefined) args.push('--lan-port', String(lanPort));
    if (verifyCmd !== undefined) args.push('--verify-cmd', verifyCmd);
    const rejected = spawnSync(process.execPath, args, { env, encoding: 'utf8' });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, error);
    assert.equal(fs.existsSync(rejectedHome), false);
    assert.deepEqual(fs.readdirSync(unitDir).sort(), beforeRejectedUnits, 'invalid topology must not write units');
  }

  const verifyCmd = 'trusted-check --origin "https://bridge.example.test"';
  const translatedCalls = [];
  await assert.rejects(installService({ home: path.join(root, 'translated'), origin: route.origin, port: 8798,
    target: '192.0.2.10:8799', lanPort: 8799, verifyCmd, workers: ['dot'] }, {
    gozar: makeGozar({ log: translatedCalls, mutate: r => ({ ...r, target: '192.0.2.10:8799' }) }), env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', proxy: '/usr/lib/systemd/systemd-socket-proxyd',
    spawn: () => ({ status: 0, stdout: '', stderr: '' }), waitForSocket: async () => true,
  }), /custom verification command cannot publish/);
  assert.deepEqual(translatedCalls, [], 'a custom verifier grants no route effects');
  assert.equal(fs.existsSync(path.join(root, 'translated')), false);

  const oldHome = path.join(root, 'existing-bridge-data');
  fs.mkdirSync(path.join(oldHome, '.local/share/dalan'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(oldHome, '.local/share/dalan/bridge.db'), 'existing data');
  const oldProfile = path.join(defaultPath(oldHome, '.config/dot-bridge'), 'workers.json');
  fs.mkdirSync(path.dirname(oldProfile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(oldProfile, JSON.stringify({ workers: { dot: { repos: [] } } }) + '\n', { mode: 0o600 });
  await assert.rejects(installService({ home: oldHome, origin: 'https://old.example.test', port: 8799,
    target: '127.0.0.1:8799', workers: [] }, { env, platform: 'linux' }), /already contains bridge data/);
  assert.equal(fs.existsSync(path.join(path.dirname(oldProfile), 'as.json')), false, 'a populated existing bridge home is refused before auth writes');

  const existingWorkerHome = path.join(root, 'existing-worker-profile');
  const existingWorkerConfig = defaultPath(existingWorkerHome, '.config/dot-bridge');
  fs.mkdirSync(existingWorkerConfig, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(existingWorkerConfig, 'workers.json'), JSON.stringify({ workers: { dot: { connections: [{ issuer: 'https://issuer.example', subject: 'dot' }] } } }) + '\n', { mode: 0o600 });
  await assert.rejects(installService({ home: existingWorkerHome, origin: 'https://bridge.example.test', port: 8792,
    target: '127.0.0.1:8792', workers: [] }, { gozar: makeGozar(), env, platform: 'linux', spawn, waitForSocket: async () => true }), /not a built-in OAuth worker profile/);
  await assert.rejects(installService({ home: migratedHome, origin: 'https://bridge.example.test', port: 8793,
    target: '127.0.0.1:8793', workers: ['other'] }, { env, platform: 'linux' }), /already exists with worker .+; pass the whole worker set or omit --worker/);

  const symlinkHome = path.join(root, 'symlink-home');
  fs.symlinkSync(migratedHome, symlinkHome);
  await assert.rejects(installService({ home: symlinkHome, origin: 'https://bridge.example.test', port: 8794,
    target: '127.0.0.1:8794', workers: ['dot'] }, { env, platform: 'linux' }), /symlink/);

  const noReadyHome = path.join(root, 'not-ready');
  await assert.rejects(installService({ home: noReadyHome, origin: 'https://not-ready.example.test', port: 8795,
    target: '127.0.0.1:8795', workers: ['dot'] }, {
    gozar: makeGozar(), env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', spawn, waitForSocket: async () => false,
  }), /did not start on its admin socket/);

  const retryHome = path.join(root, 'retry-route');
  let firstGozarCall = true;
  const retryGozar = makeGozar({ statusOf: () => (firstGozarCall ? 'failed' : 'verified') });
  const retryInstall = workers => installService({ home: retryHome, origin: 'https://retry.example.test', port: 8791,
    target: '127.0.0.1:8791', workers }, {
    gozar: retryGozar, env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', spawn, waitForSocket: async () => true,
  });
  await assert.rejects(retryInstall(['dot']), /did not verify the route/);
  const failedRouteState = privateState(retryHome);
  const retryReceiptFile = defaultPath(retryHome, '.config/dot-bridge', 'service-install.json');
  const readRetryReceipt = () => JSON.parse(fs.readFileSync(retryReceiptFile, 'utf8'));
  const failedRouteReceipt = readRetryReceipt();
  assert.equal(failedRouteReceipt.install_phase, 'prepared', 'no completion milestone before a verified route');
  assert.match(failedRouteReceipt.install_home_sha256, /^[0-9a-f]{64}$/);
  assert.match(failedRouteReceipt.install_plan_sha256, /^[0-9a-f]{64}$/);
  firstGozarCall = false;
  const retried = await retryInstall(['dot']);
  assert.equal(retried.route.verification.status, 'verified', 'an exact own-install receipt permits a safe retry');
  assert.equal(failedRouteState['resource-url'], null, 'an unverified route produces no connector handoff');
  const retriedState = privateState(retryHome);
  assert.ok(retriedState['resource-url'], 'proof creates the handoff');
  const retriedReceipt = readRetryReceipt();
  // Completion also writes the install manifest (this run's operation id and the managed unit fingerprints).
  const { managed_entries: managedEntries, manifest_schema: manifestSchema, operation_id: operationId, ...retriedBinding } = retriedReceipt;
  assert.ok(Array.isArray(managedEntries) && managedEntries.length > 0 && manifestSchema && operationId, 'completion records the install manifest');
  assert.deepEqual(retriedBinding, { ...failedRouteReceipt, install_phase: 'completed' },
    'a verified retry advances only the milestone, preserving the exact home and plan binding');
  assert.equal(retriedState['service-install.json'].mode, failedRouteState['service-install.json'].mode,
    'the completed service receipt remains private');
  const privateMaterial = state => Object.fromEntries(Object.entries(state)
    .filter(([name]) => name !== 'service-install.json' && name !== 'resource-url'));
  assert.deepEqual(privateMaterial(retriedState), privateMaterial(failedRouteState),
    'route retry preserves the private keys, policy and grants byte-for-byte');
  await assert.rejects(installService({ home: retryHome, origin: 'https://changed.example.test', port: 8791,
    target: '127.0.0.1:8791', workers: ['dot'] }, { env, platform: 'linux' }), /belongs to a different service configuration/);

  const legacyHome = path.join(root, 'legacy-unit');
  const legacyGozar = makeGozar({ log: [] });
  const legacyInstall = () => installService({ home: legacyHome, origin: 'https://legacy.example.test', port: 8790,
    target: '127.0.0.1:8790', workers: ['dot'] }, {
    gozar: legacyGozar, env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', spawn: (command, args) => args.includes('service') && args.includes('add')
      ? { status: 0, stdout: JSON.stringify({ schemaVersion: 1, route: { ...route, origin: 'https://legacy.example.test', target: '127.0.0.1:8790', verification: { status: 'verified' } } }), stderr: '' }
      : { status: 0, stdout: '', stderr: '' }, waitForSocket: async () => true,
  });
  const legacyResult = await legacyInstall();
  const legacyReceipt = defaultPath(legacyHome, '.config/dot-bridge', 'service-install.json');
  assert.equal(fs.lstatSync(legacyReceipt).mode & 0o777, 0o600, 'initial service receipt is private');
  // A first install that crashed after staging its receipt leaves only the temp; a retry still installs.
  const strayHome = path.join(root, 'stray-receipt-temp');
  const strayConfig = defaultPath(strayHome, '.config/dot-bridge');
  fs.mkdirSync(strayConfig, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(strayConfig, 'service-install.json.0123456789abcdef.tmp'), '{}', { mode: 0o600 });
  const blockedCleanup = 'service-install.json.fedcba9876543210.tmp';
  fs.mkdirSync(path.join(strayConfig, blockedCleanup), { mode: 0o700 });
  const strayResult = await installService({ home: strayHome, origin: 'https://stray.example.test', port: 8789,
    target: '127.0.0.1:8789', workers: ['dot'] }, {
    gozar: makeGozar({ log: [] }), env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', spawn: (command, args) => args.includes('service') && args.includes('add')
      ? { status: 0, stdout: JSON.stringify({ schemaVersion: 1, route: { ...route, origin: 'https://stray.example.test', target: '127.0.0.1:8789', verification: { status: 'verified' } } }), stderr: '' }
      : { status: 0, stdout: '', stderr: '' }, waitForSocket: async () => true,
  });
  assert.equal(fs.lstatSync(path.join(strayConfig, 'service-install.json')).mode & 0o777, 0o600, 'a stray receipt temp does not block a retried first install');
  assert.equal(fs.existsSync(path.join(strayConfig, 'service-install.json.0123456789abcdef.tmp')), false, 'the retried install removes a regular stale receipt temp');
  assert.equal(fs.statSync(path.join(strayConfig, blockedCleanup)).isDirectory(), true);
  assert.equal(strayResult.started, true);
  assert.match(strayResult.warnings.join(' '), /fedcba9876543210\.tmp/);
  assert.match(fs.readFileSync(strayResult.resource_url_file, 'utf8'), /^https:\/\/stray\.example\.test\/[^/]+\/mcp\n$/);
  const legacyFile = path.join(xdg, 'systemd/user', legacyResult.unit);
  const fresh = fs.readFileSync(legacyFile, 'utf8');
  assert.match(fresh, new RegExp(`^ExecStart=/usr/bin/node .*src/server\\.mjs\\nExecCondition=/usr/bin/node \\S+/current/bin/dalan\\.mjs service recover --home ${legacyHome} --quiet\\n`, 'm'));
  fs.writeFileSync(legacyFile, fresh.split('\n').filter(l => !l.startsWith('ExecCondition=')).join('\n'), { mode: 0o600 });
  // A 0.6.x receipt predates the install manifest, so it records no unit fingerprints to compare against.
  {
    const { managed_entries: _entries, manifest_schema: _schema, operation_id: _operation, ...legacyFields } = JSON.parse(fs.readFileSync(legacyReceipt, 'utf8'));
    fs.writeFileSync(legacyReceipt, `${JSON.stringify(legacyFields, null, 2)}\n`, { mode: 0o600 });
  }
  await test('retryable enrollment stays pending when the connector handoff fails', async () => {
    const handoff = path.join(legacyHome, 'resource-url');
    fs.unlinkSync(handoff);
    fs.mkdirSync(handoff);
    try {
      await assert.rejects(legacyInstall(), { code: 'EISDIR' });
      assert.equal(JSON.parse(fs.readFileSync(legacyReceipt, 'utf8')).enrollment_pending, true);
    } finally { fs.rmdirSync(handoff); }
  });
  await legacyInstall();
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), fresh, 'a unit from 0.6.x without ExecCondition is still enrolled and gains recovery');
  assert.equal(fs.lstatSync(legacyReceipt).mode & 0o777, 0o600, 'enrolling the legacy unit kept its rewritten receipt private');
  // A genuine preceding generated unit can be refreshed; a manifest that no longer matches still fences owner edits.
  fs.writeFileSync(legacyFile, fresh.replace('ExecCondition=', 'ExecStartPre='), { mode: 0o600 });
  await assert.rejects(legacyInstall(), /managed.*(?:edited|changed)|managed_entry_drift/i);
  const priorReceipt = JSON.parse(fs.readFileSync(legacyReceipt, 'utf8'));
  priorReceipt.managed_entries = priorReceipt.managed_entries.map(entry =>
    entry.id === path.basename(legacyFile) ? entriesForFiles(path.dirname(legacyFile), [entry.id])[0] : entry);
  fs.writeFileSync(legacyReceipt, JSON.stringify(priorReceipt), { mode: 0o600 });
  await legacyInstall();
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), fresh, 'refresh recognizes the previous exact ExecStartPre definition');

  const beforeUninstall = fs.readFileSync(legacyReceipt, 'utf8');
  await assert.rejects(uninstallService({ home: legacyHome, confirmRouteStop: async () => true }, {
    env, platform: 'linux', gozar: legacyGozar,
    spawn: (_command, args) => args.includes('disable')
      ? { status: 1, stdout: '', stderr: 'simulated stop failure' }
      : { status: 0, stdout: '', stderr: '' },
  }), /systemctl.*disable.*simulated stop failure/);
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), fresh);
  assert.equal(fs.readFileSync(legacyReceipt, 'utf8'), beforeUninstall);
  assert.equal(fs.existsSync(legacyHome), true);
  const uninstalledLegacy = await uninstallService({ home: legacyHome, confirmRouteStop: async () => true }, {
    env, platform: 'linux', gozar: legacyGozar, spawn: (_command, args) => ({ status: 0, stdout: args[1] === 'show' ? 'LoadState=loaded\nActiveState=inactive\n' : '', stderr: '' }),
  });
  assert.ok(uninstalledLegacy.moved_to);
  assert.ok(!fs.existsSync(legacyFile), 'a rewritten receipt allows uninstall');
  assert.equal(fs.lstatSync(defaultPath(uninstalledLegacy.moved_to, '.config/dot-bridge', 'service-install.json')).mode & 0o777, 0o600);

  for (const field of ['origin', 'target', 'proof-generation']) {
    const mismatchHome = path.join(root, `mismatch-${field}`);
    await assert.rejects(installService({ home: mismatchHome, origin: route.origin, port: 8787,
      target: route.target, lanPort: 8787, workers: ['dot'] }, {
      gozar: makeGozar({ mutate: r => field === 'proof-generation' ? {
        ...r, verification: { ...r.verification, subject: { ...r.verification.subject, handleGeneration: 9 } },
      } : { ...r, [field]: field === 'origin' ? 'https://wrong.example.test' : '192.0.2.11:8789' } }),
      env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', proxy: '/usr/lib/systemd/systemd-socket-proxyd',
      spawn, waitForSocket: async () => true,
    }), field === 'proof-generation' ? /publication proof for a different/ : /does not match/);
    assert.equal(fs.existsSync(path.join(mismatchHome, 'resource-url')), false);
  }

  const gozarFailureHome = path.join(root, 'gozar-failure');
  await assert.rejects(installService({ home: gozarFailureHome, origin: 'https://gozar-failure.example.test', port: 8796,
    target: '127.0.0.1:8796', workers: ['dot'] }, {
    gozar: makeGozar({ failWith: Object.assign(new Error('route verification failed'), { code: 'verification_failed' }) }), env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', spawn, waitForSocket: async () => true,
  }), error => error.code === 'verification_failed');

  // --route NAME: Gozar allocates or finds the named route; an unknown name is Gozar's route_not_found and no service route is registered.
  const named = createFakeGozar();
  await assert.rejects(installService({ home: path.join(root, 'named-unknown'), origin: 'https://named.example.test', port: 8797, target: '127.0.0.1:8797', workers: ['dot'], route: 'zq-invented-7' }, {
    gozar: named, env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', spawn, waitForSocket: async () => true, consent: async () => true,
  }), error => error.code === 'route_not_found');
  assert.deepEqual(named.fake.state.effects, [], 'an unknown route name authorizes no effects');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('service installer: PASS');
