#!/usr/bin/env node
// Prepared environments (docs/design/any-client-any-repo.md, Design 1): setup runs once with the network on the base commit,
// the result is frozen, and a check sees it at /cache through a copy-on-write overlay with no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { runHostBudget } from '../src/host-budget.mjs';
import { normalizeSetup, resolveToolchain, resolvePreparedEnv, preparePreparedEnv, setupNetworkMissing } from '../src/prepared-env.mjs';

// The prepared store refuses group- or world-writable parents, so the fixture lives in a private directory under the home directory.
const home = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'prepared-env-test-'));
process.on('exit', () => { spawnSync('chmod', ['-R', 'u+w', home]); fs.rmSync(home, { recursive: true, force: true }); });
const budgets = { cpu_ms: 120000, wall_ms: 180000, memory_bytes: 1024 * 1024 * 1024, processes: 128, disk_write_bytes: 256 * 1024 * 1024, output_bytes: 65536 };
const linux = process.platform === 'linux';
const bwrapOk = linux && spawnSync('/usr/bin/bwrap', ['--version']).status === 0;
const sandbox = !bwrapOk && 'Linux with bubblewrap and systemd user services required';
// A setup run also needs pasta (the passt package) for its public-only network.
const setupSandbox = sandbox || (!['/usr/bin/pasta', '/usr/sbin/pasta', '/bin/pasta'].some(file => fs.existsSync(file)) && 'pasta (passt) not installed');

test('setup validation names what is wrong', () => {
  assert.equal(normalizeSetup(undefined), null);
  assert.deepEqual(normalizeSetup({ argv: ['uv', 'sync'], inputs: ['uv.lock', 'pyproject.toml'] }), { argv: ['uv', 'sync'], inputs: ['pyproject.toml', 'uv.lock'] });
  assert.throws(() => normalizeSetup({ argv: [] }), /setup.argv/);
  assert.throws(() => normalizeSetup({ argv: ['x'], inputs: ['../etc/passwd'] }), /setup.inputs/);
  assert.throws(() => normalizeSetup({ argv: ['x'], inputs: ['/abs'] }), /setup.inputs/);
});

test('setup names a missing network tool', () => {
  assert.deepEqual(setupNetworkMissing(() => false), ['pasta', 'ip']);
  assert.deepEqual(setupNetworkMissing(file => file === '/usr/bin/pasta' || file === '/sbin/ip'), []);
});

test('toolchain: system commands need nothing, others are bound, unknown are named', () => {
  const bin = path.join(home, 'tools', 'bin'); fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'mytool'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
  const sdk = path.join(home, 'opt-like', '.sdkman', 'candidates', 'java', '21', 'bin'); fs.mkdirSync(sdk, { recursive: true });
  fs.writeFileSync(path.join(sdk, 'sdktool-xyz'), '#!/bin/sh\n', { mode: 0o755 });
  const env = { PATH: '/usr/bin:/bin', DALAN_TOOL_PATH: `${bin}:${sdk}` };
  const result = resolveToolchain(['sh', 'mytool', 'sdktool-xyz', 'sdktool-xyz', 'no-such-tool-xyz', './gradlew', '/cache/venv/bin/python', 'npm'], { env });
  assert.deepEqual(result.missing, ['no-such-tool-xyz']);
  assert.deepEqual(result.binds, [
    { host: fs.realpathSync(path.join(bin, 'mytool')), dest: '/budget/bin/mytool' },
    { host: fs.realpathSync(path.join(home, 'opt-like', '.sdkman', 'candidates', 'java', '21')), dest: fs.realpathSync(path.join(home, 'opt-like', '.sdkman', 'candidates', 'java', '21')) },
  ]);
  assert.deepEqual(result.pathDirs, [fs.realpathSync(sdk)]);
  assert.equal(result.identity.length, 2);
});

test('a setup run has the network and writes /cache; a check gets that /cache read-mostly and offline', { skip: setupSandbox }, async () => {
  const project = path.join(home, 'project'); fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'input.txt'), 'v1\n');
  const cache = path.join(home, 'stage-cache'); fs.mkdirSync(cache, { mode: 0o700 });
  // Setup: resolve a public name (DNS works), and write into /cache.
  const setupScript = 'import socket,os; socket.getaddrinfo("github.com",443); os.makedirs("/cache/venv",exist_ok=True); open("/cache/venv/marker","w").write(open("/workspace/input.txt").read())';
  const setup = await runHostBudget({ dir: project, budgets, enabled: true, phases: [{ name: 'setup', argv: ['/usr/bin/python3', '-c', setupScript] }], setupCache: cache });
  assert.equal(setup.error, null, setup.bytes?.toString());
  assert.equal(setup.phases[0].exit.code, 0, setup.bytes.toString());
  assert.equal(fs.readFileSync(path.join(cache, 'venv', 'marker'), 'utf8'), 'v1\n');
  // Check: the marker is visible, writes succeed but stay private, and there is no network.
  const checkScript = 'import socket; print(open("/cache/venv/marker").read().strip()); open("/cache/venv/scratch","w").write("x")\ntry:\n socket.getaddrinfo("github.com",443); print("NET")\nexcept OSError: print("OFFLINE")';
  const check = await runHostBudget({ dir: project, budgets, enabled: true, phases: [{ name: 'check', argv: ['/usr/bin/python3', '-c', checkScript] }], preparedEnv: { treePath: cache } });
  assert.equal(check.error, null, check.bytes.toString());
  assert.match(check.bytes.toString(), /^v1\nOFFLINE\n$/);
  assert.equal(fs.existsSync(path.join(cache, 'venv', 'scratch')), false);
});

test('setup reaches the internet but not this machine, its LAN or its tailnet', { skip: setupSandbox }, async () => {
  const http = await import('node:http');
  const server = http.createServer((req, res) => res.end('host')).listen(0, '0.0.0.0');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const port = server.address().port;
    const own = Object.values(os.networkInterfaces()).flat().filter(a => a && a.family === 'IPv4' && !a.internal).map(a => a.address);
    const targets = ['127.0.0.1', ...own];
    const project = path.join(home, 'project-net'); fs.mkdirSync(project);
    const cache = path.join(home, 'stage-net'); fs.mkdirSync(cache, { mode: 0o700 });
    const script = `import socket\nfor host in ${JSON.stringify(targets)}:\n try:\n  socket.create_connection((host, ${port}), timeout=3).close(); print(host, "REACHED")\n except OSError: print(host, "blocked")`;
    const run = await runHostBudget({ dir: project, budgets, enabled: true, phases: [{ name: 'setup', argv: ['/usr/bin/python3', '-c', script] }], setupCache: cache });
    const out = run.bytes.toString();
    assert.equal(run.error, null, out);
    for (const host of targets) assert.match(out, new RegExp(`^${host.replaceAll('.', '\\.')} blocked$`, 'm'), out);
  } finally { server.close(); }
});

test('a check sees a bound toolchain on PATH', { skip: sandbox }, async () => {
  const bin = path.join(home, 'tc', 'bin'); fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'hello-tool'), '#!/bin/sh\necho tool-ran\n', { mode: 0o755 });
  const toolchain = resolveToolchain(['hello-tool'], { env: { PATH: bin } });
  const project = path.join(home, 'project2'); fs.mkdirSync(project);
  const result = await runHostBudget({ dir: project, budgets, enabled: true, toolchain, phases: [{ name: 'check', argv: ['hello-tool'] }] });
  assert.equal(result.error, null, result.bytes.toString());
  assert.equal(result.bytes.toString(), 'tool-ran\n');
});

test('preparePreparedEnv publishes once per key, reuses, and reports setup failure output', { skip: setupSandbox }, async () => {
  const project = path.join(home, 'project3'); fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'deps.lock'), 'a==1\n');
  const cacheDir = path.join(home, 'store'); fs.mkdirSync(cacheDir, { mode: 0o700 });
  const setup = normalizeSetup({ argv: ['/usr/bin/sh', '-c', 'mkdir -p /cache/venv && cp /workspace/deps.lock /cache/venv/installed'], inputs: ['deps.lock'] });
  const toolchain = resolveToolchain(setup.argv);
  const exportBase = dest => fs.copyFileSync(path.join(project, 'deps.lock'), path.join(dest, 'deps.lock'));
  let runs = 0;
  const run = options => { runs++; return runHostBudget({ ...options, enabled: true }); };
  const first = await preparePreparedEnv({ dir: project, setup, toolchain, budgets, exportBase, run, cacheDir });
  assert.equal(first.state, 'prepared');
  assert.equal(fs.readFileSync(path.join(first.treePath, 'venv', 'installed'), 'utf8'), 'a==1\n');
  assert.equal(fs.statSync(path.join(first.treePath, '..', 'metadata.json')).mode & 0o222, 0);
  const again = await preparePreparedEnv({ dir: project, setup, toolchain, budgets, exportBase, run, cacheDir });
  assert.equal(again.state, 'reused'); assert.equal(runs, 1);
  assert.equal(resolvePreparedEnv(project, setup, toolchain, { cacheDir }).treePath, first.treePath);
  // A changed input is a different key: nothing to reuse.
  fs.writeFileSync(path.join(project, 'deps.lock'), 'a==2\n');
  assert.equal(resolvePreparedEnv(project, setup, toolchain, { cacheDir }), null);
  const failing = normalizeSetup({ argv: ['/usr/bin/sh', '-c', 'echo resolver could not find a==2 >&2; exit 3'], inputs: ['deps.lock'] });
  await assert.rejects(preparePreparedEnv({ dir: project, setup: failing, toolchain, budgets, exportBase, run, cacheDir }),
    error => error.code === 'dependencies_install_failed' && /exited with status 3/.test(error.message) && /resolver could not find a==2/.test(error.message));
  assert.deepEqual(fs.readdirSync(cacheDir).filter(name => name.startsWith('.stage-')), []);
});

test('a check whose job changed a setup input is refused, and a missing tool is named', async () => {
  const { Workspace } = await import('../src/workspace.mjs');
  const repo = path.join(home, 'gitrepo'); fs.mkdirSync(repo);
  const git = (...args) => { const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q'); fs.writeFileSync(path.join(repo, 'uv.lock'), 'v1\n'); git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  const prepare = (ownerSpec, spec) => Workspace.prototype.prepareEnvironment.call({}, repo, base, ownerSpec, spec, { budgets });
  assert.deepEqual(await prepare({}, { argv: ['/usr/bin/true'] }), { state: 'none', toolchain: null, preparedEnv: null });
  await assert.rejects(prepare({}, { argv: ['no-such-tool-xyz', 'test'] }), error => error.code === 'toolchain_missing' && /no-such-tool-xyz not found on the bridge computer/.test(error.message));
  fs.writeFileSync(path.join(repo, 'uv.lock'), 'v2\n');
  await assert.rejects(prepare({ setup: { argv: ['/usr/bin/true'], inputs: ['uv.lock'] } }, { argv: ['/usr/bin/true'] }),
    error => error.code === 'dependencies_changed_by_job' && /uv.lock differs from the base commit/.test(error.message));
});
