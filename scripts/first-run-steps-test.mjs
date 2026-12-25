// First-run steps: an own-address install never loads Gozar, repository tools can be turned on after install, and self-update
// names the package it came from.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultPath } from '../src/paths.mjs';
import { installService, serviceMain } from '../src/service.mjs';
import { setWorkspace } from '../src/service-workspace.mjs';
import { addWorker, removeWorker } from '../src/workers.mjs';
import { serviceInstallPlanDigest, installPlanBindingMatches } from '../src/service-plan-binding.mjs';
import { servicePlist, launchdLabels } from '../src/service-launchd.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = path.join(os.homedir(), '.tmp');
fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
const root = fs.mkdtempSync(path.join(fs.realpathSync(scratch), 'frs-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const userHome = path.join(root, 'user');
fs.mkdirSync(userHome, { mode: 0o700 });
const xdg = path.join(userHome, '.config');
const env = { ...process.env, HOME: userHome, XDG_CONFIG_HOME: xdg };
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

// Installs through the real installer with a fake service manager. No Gozar seam is given, so any attempt to use one fails.
async function ownAddressInstall(name, extra = {}) {
  const home = path.join(root, name), port = await freePort();
  const calls = [];
  const result = await installService({ home, origin: 'https://own.example.test', port, target: `127.0.0.1:${port}`, workers: ['assistant'], autoUpdate: false, ...extra }, {
    env, platform: 'linux', node: '/usr/bin/node', repo, waitForSocket: async () => true,
    spawn: (command, args) => { calls.push([command, ...args]); return { status: 0, stdout: '', stderr: '' }; },
  });
  return { home, port, result, calls, config: defaultPath(home, '.config/dot-bridge'), unitDir: path.join(xdg, 'systemd/user') };
}

test('an install with your own HTTPS address never loads Gozar', async () => {
  const { home, port, result, config, unitDir } = await ownAddressInstall('own');
  assert.equal(result.started, true);
  assert.equal(result.route, null);
  assert.equal(result.route_checked, false);
  assert.match(fs.readFileSync(path.join(home, 'resource-url'), 'utf8'), /^https:\/\/own\.example\.test\/[a-f0-9]{64}\/mcp\n$/);
  assert.match(fs.readFileSync(path.join(unitDir, result.unit), 'utf8'), /Environment=DALAN_GOZAR_SERVICE=0/);
  const receipt = JSON.parse(fs.readFileSync(path.join(config, 'service-install.json'), 'utf8'));
  for (const field of ['route_handle', 'gozar_home', 'route_custody']) assert.equal(Object.hasOwn(receipt, field), false, `${field} must not be recorded`);

  // The installed service starts with the package resolver blocked: any load of @tnunamak/gozar throws.
  const blocker = path.join(root, 'block-gozar.mjs');
  fs.writeFileSync(blocker, `import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent('export async function resolve(s, c, n) { if (s === "@tnunamak/gozar") throw new Error("GOZAR_LOADED"); return n(s, c); }'));\n`);
  const child = spawn(process.execPath, ['--import', pathToFileURL(blocker).href, path.join(repo, 'src/server.mjs')], { cwd: repo,
    env: { PATH: process.env.PATH, HOME: home, DALAN_AUTH_MODE: 'builtin', DALAN_GOZAR_SERVICE: '0', DALAN_BIND_HOST: '127.0.0.1', DALAN_PORT: String(port) }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  try {
    let listening = false;
    const deadline = Date.now() + 15_000;
    while (child.exitCode === null && !listening && Date.now() < deadline) {
      listening = await new Promise(resolve => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); resolve(true); }); s.on('error', () => resolve(false)); });
      if (!listening) await setImmediate();
    }
    assert.equal(listening, true, `the bridge must start without Gozar: ${stderr.slice(0, 500)}`);
    assert.doesNotMatch(stderr, /GOZAR_LOADED/);
  } finally { child.kill('SIGTERM'); await closed; }
});

test('an install with --gozar still registers the address with Gozar', () => {
  const run = spawnSync(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'service', 'install', '--home', path.join(root, 'preview'), '--worker', 'assistant', '--public-url', 'https://own.example.test',
    '--port', '8791', '--target', '127.0.0.1:8791', '--gozar', '--write-units-only'], { env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const unit = fs.readdirSync(path.join(xdg, 'systemd/user')).filter(f => f.endsWith('.service') && fs.readFileSync(path.join(xdg, 'systemd/user', f), 'utf8').includes(`Environment=HOME=${path.join(root, 'preview')}\n`));
  assert.equal(unit.length, 1);
  assert.match(fs.readFileSync(path.join(xdg, 'systemd/user', unit[0]), 'utf8'), /Environment=DALAN_GOZAR_SERVICE=1/);
});

test('repository tools turn on after install and keep the home', async () => {
  const { home, config, unitDir, result } = await ownAddressInstall('later');
  const unitFile = path.join(unitDir, result.unit);
  const workersFile = path.join(config, 'workers.json');
  assert.match(fs.readFileSync(unitFile, 'utf8'), /DALAN_ENABLE_WORKSPACE=0/);
  assert.equal(JSON.parse(fs.readFileSync(workersFile, 'utf8')).workers.assistant.workspaceAllowed, undefined);
  const secret = fs.readFileSync(path.join(config, 'env'), 'utf8');
  const resourceUrl = fs.readFileSync(path.join(home, 'resource-url'), 'utf8');
  const control = [];
  const seams = { platform: 'linux', control: async (receipt, action) => control.push([action, receipt.enable_workspace]), waitForSocket: async () => { control.push(['answers']); return true; } };

  const on = await setWorkspace({ home, enabled: true }, seams);
  assert.equal(on.changed, true);
  assert.match(fs.readFileSync(unitFile, 'utf8'), /Environment=DALAN_ENABLE_WORKSPACE=1/);
  const receipt = JSON.parse(fs.readFileSync(path.join(config, 'service-install.json'), 'utf8'));
  assert.equal(receipt.enable_workspace, true);
  assert.equal(receipt.install_plan_sha256, serviceInstallPlanDigest(receipt));
  assert.equal(installPlanBindingMatches(receipt), true);
  assert.equal(JSON.parse(fs.readFileSync(workersFile, 'utf8')).workers.assistant.workspaceAllowed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(workersFile, 'utf8')).workers.assistant.repos, []);
  assert.equal(fs.readFileSync(path.join(config, 'env'), 'utf8'), secret, 'the connector secret is kept');
  assert.equal(fs.readFileSync(path.join(home, 'resource-url'), 'utf8'), resourceUrl, 'the connector URL is kept');
  assert.deepEqual(control, [['daemon-reload', true], ['restart', true], ['answers']], 'it returns only when the service answers');

  assert.equal((await setWorkspace({ home, enabled: true }, seams)).changed, false, 'running it twice changes nothing');
  assert.equal(control.length, 3, 'a repeat does not restart the service');

  // A worker added while the tools are on gets them by the same command, and the service starts again to see it.
  addWorker(workersFile, 'second');
  assert.equal((await setWorkspace({ home, enabled: true }, seams)).changed, true);
  assert.equal(JSON.parse(fs.readFileSync(workersFile, 'utf8')).workers.second.workspaceAllowed, true);
  assert.equal(control.length, 6, 'the service started again');
  removeWorker(workersFile, 'second');

  // An owner who set a worker to false keeps that choice; turning off flips only the host setting.
  const raw = JSON.parse(fs.readFileSync(workersFile, 'utf8'));
  const off = await setWorkspace({ home, enabled: false }, seams);
  assert.equal(off.changed, true);
  assert.match(fs.readFileSync(unitFile, 'utf8'), /DALAN_ENABLE_WORKSPACE=0/);
  assert.deepEqual(JSON.parse(fs.readFileSync(workersFile, 'utf8')), raw);
  assert.equal(JSON.parse(fs.readFileSync(path.join(config, 'service-install.json'), 'utf8')).enable_workspace, false);

  // A service that does not come back is said so, with the place to look; the setting goes back and the service starts as it was.
  control.length = 0;
  await assert.rejects(setWorkspace({ home, enabled: true }, { ...seams, waitForSocket: async () => false }), /Dalan did not answer after the restart, so repository tools were not turned on\. Look at: systemctl --user status /);
  assert.match(fs.readFileSync(unitFile, 'utf8'), /DALAN_ENABLE_WORKSPACE=0/);
  assert.deepEqual(control, [['daemon-reload', true], ['restart', true], ['daemon-reload', false], ['restart', false]]);

  // The same install command again keeps tools that were turned on later. A flag that asks for tools which are off is refused, and
  // the refusal names the command.
  await setWorkspace({ home, enabled: true }, seams);
  const again = enableWorkspace => installService({ home, origin: 'https://own.example.test', port: receipt.port, target: `127.0.0.1:${receipt.port}`, workers: ['assistant'], autoUpdate: false, enableWorkspace }, {
    env, platform: 'linux', node: '/usr/bin/node', repo, waitForSocket: async () => true, spawn: () => ({ status: 0, stdout: '', stderr: '' }),
  });
  await again(false);
  assert.match(fs.readFileSync(unitFile, 'utf8'), /DALAN_ENABLE_WORKSPACE=1/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(config, 'service-install.json'), 'utf8')).enable_workspace, true);
  await setWorkspace({ home, enabled: false }, seams);
  await assert.rejects(again(true), /dalan service workspace on\|off/);
});

test('a macOS service gets the same setting in its plist', async () => {
  const { home, config, unitDir } = await ownAddressInstall('mac');
  const receiptFile = path.join(config, 'service-install.json');
  const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
  const plist = path.join(unitDir, `${launchdLabels(receipt.unit).service}.plist`);
  fs.writeFileSync(plist, servicePlist({ unit: receipt.unit, node: receipt.node, home, port: receipt.port, gozarService: false }));
  const control = [];
  await setWorkspace({ home, enabled: true }, { platform: 'darwin', control: async (_receipt, action) => control.push(action), waitForSocket: async () => true });
  const text = fs.readFileSync(plist, 'utf8');
  assert.match(text, /<key>DALAN_ENABLE_WORKSPACE<\/key>\s*<string>1<\/string>/);
  assert.match(text, /<key>DALAN_GOZAR_SERVICE<\/key>\s*<string>0<\/string>/, 'the Gozar setting is kept');
  assert.deepEqual(control, ['stop', 'daemon-reload', 'restart']);

  // launchd has stopped the service before the failure: it is started again, with the plist as it was.
  control.length = 0;
  let refuse = true;
  await assert.rejects(setWorkspace({ home, enabled: false }, { platform: 'darwin', waitForSocket: async () => true, control: async (_receipt, action) => {
    control.push(action);
    if (action === 'restart' && refuse) { refuse = false; throw new Error('restart refused'); }
  } }), /^Error: restart refused$/);
  assert.equal(fs.readFileSync(plist, 'utf8'), text);
  assert.deepEqual(control, ['stop', 'daemon-reload', 'restart', 'daemon-reload', 'restart']);
});

test('install with --enable-workspace lets the worker use repository tools', async () => {
  const { config, unitDir, result } = await ownAddressInstall('flag', { enableWorkspace: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(config, 'workers.json'), 'utf8')).workers.assistant.workspaceAllowed, true);
  assert.match(fs.readFileSync(path.join(unitDir, result.unit), 'utf8'), /DALAN_ENABLE_WORKSPACE=1/);
});

test('workspace needs on or off', async () => {
  await assert.rejects(serviceMain(['workspace', 'maybe'], { out: () => {} }), /dalan service workspace on\|off/);
});

test('self-update uses the package name from package.json', async () => {
  const fork = path.join(root, 'fork');
  fs.mkdirSync(fork);
  fs.cpSync(path.join(repo, 'src'), path.join(fork, 'src'), { recursive: true, filter: file => !/\.test\.mjs$/.test(file) });
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(fork, 'package.json'), JSON.stringify({ ...pkg, name: '@acme/dalan-fork' }));
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(fork, 'node_modules'));
  const requests = [];
  let served = '@acme/dalan-fork';
  const registry = http.createServer((req, res) => {
    requests.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name: served, version: '9.9.9', dist: { tarball: 'http://127.0.0.1:1/x.tgz', integrity: `sha512-${Buffer.alloc(64).toString('base64')}` } }));
  });
  registry.listen(0, '127.0.0.1');
  await once(registry, 'listening');
  const base = `http://127.0.0.1:${registry.address().port}`;
  try {
    for (const [dir, name] of [[fork, '@acme/dalan-fork'], [repo, pkg.name]]) {
      const { latestRelease } = await import(pathToFileURL(path.join(dir, 'src/service-update-runtime.mjs')).href);
      served = name;
      assert.equal((await latestRelease({}, { registry: base })).name, name);
      assert.equal(requests.at(-1), `/${name.replace('/', '%2f')}/latest`);
      served = name === pkg.name ? '@acme/dalan-fork' : pkg.name;
      await assert.rejects(latestRelease({}, { registry: base }), /invalid Dalan release metadata/, 'a release of another package is refused');
    }
  } finally { registry.close(); }
});

test('a failed restart takes back the tools that this run gave, and the next run finishes', async () => {
  const { home, config } = await ownAddressInstall('failed-restart');
  const workersFile = path.join(config, 'workers.json');
  const allowed = () => Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(workersFile, 'utf8')).workers).map(([name, worker]) => [name, worker.workspaceAllowed]));
  const receipt = () => JSON.parse(fs.readFileSync(path.join(config, 'service-install.json'), 'utf8'));
  const actions = [];
  const seams = { platform: 'linux', control: async (_receipt, action) => actions.push(action), waitForSocket: async () => true };
  const noRestart = { ...seams, control: async (_receipt, action) => { if (action === 'restart') throw new Error('restart refused'); } };

  // The unit, the receipt and the worker's setting all change in the same run: all go back.
  await assert.rejects(setWorkspace({ home, enabled: true }, { ...seams, waitForSocket: async () => false }), /did not answer after the restart, so repository tools were not turned on\..*run this command again/i);
  assert.deepEqual(allowed(), { assistant: undefined });
  assert.equal(receipt().enable_workspace, false);
  assert.equal((await setWorkspace({ home, enabled: true }, seams)).changed, true);
  assert.deepEqual(actions.slice(-2), ['daemon-reload', 'restart']);
  assert.deepEqual(allowed(), { assistant: true });

  // Only a worker's setting changes: the one that had the tools before keeps them.
  addWorker(workersFile, 'second');
  await assert.rejects(setWorkspace({ home, enabled: true }, noRestart), /restart refused/);
  assert.deepEqual(allowed(), { assistant: true, second: undefined });
  assert.deepEqual((await setWorkspace({ home, enabled: true }, seams)).workers_granted, ['second']);

  // After the tools were on once, a refused restart still leaves the next run its work, in both directions.
  for (const [first, second] of [[false, true], [true, false]]) {
    await setWorkspace({ home, enabled: first }, seams);
    await assert.rejects(setWorkspace({ home, enabled: second }, noRestart), /restart refused\. Dalan could not be started again, so it may be stopped\. Run this command again\./);
    assert.equal(receipt().enable_workspace, first);
    actions.length = 0;
    assert.equal((await setWorkspace({ home, enabled: second }, seams)).changed, true);
    assert.deepEqual(actions, ['daemon-reload', 'restart']);
  }
});

test('without an installed service the command says what to do', async () => {
  const home = path.join(root, 'no-service');
  for (const action of ['on', 'off']) await assert.rejects(serviceMain(['workspace', action, '--home', home], { platform: 'linux' }),
    /^Error: No Dalan service is installed in .*no-service, so nothing was changed: a trial \(dalan try\) already has repository tools.*DALAN_ENABLE_WORKSPACE=1.*workspaceAllowed/);
  assert.equal(fs.existsSync(home), false);
});
