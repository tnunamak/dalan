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
import { fileIdentity, normalizeSetup, resolveToolchain, resolvePreparedEnv, preparePreparedEnv, setupNetworkMissing } from '../src/prepared-env.mjs';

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
  // An environment is keyed by the files it was built from; a setup that names none would be shared by every repository.
  assert.throws(() => normalizeSetup({ argv: ['x'] }), /setup.inputs must list 1 to 16/);
  assert.throws(() => normalizeSetup({ argv: ['x'], inputs: [] }), /setup.inputs must list 1 to 16/);
});

test('the key reads setup inputs through the caller, so the working files of a job never choose it', () => {
  const project = path.join(home, 'keyproject'); fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'deps.lock'), 'edited by the job\n');
  const setup = normalizeSetup({ argv: ['/usr/bin/true'], inputs: ['deps.lock'] });
  const reads = [];
  assert.equal(resolvePreparedEnv(project, setup, resolveToolchain(setup.argv), { cacheDir: path.join(home, 'keystore'), repo: 'owner/a',
    read: name => { reads.push(name); return Buffer.from('a==1\n'); } }), null);
  assert.deepEqual(reads, ['deps.lock']);
});

test('a failed setup-input read is unverified, never the absent key', () => {
  const project = path.join(home, 'unverifiedproject'); fs.mkdirSync(project);
  const setup = normalizeSetup({ argv: ['/usr/bin/true'], inputs: ['deps.lock'] });
  assert.throws(() => resolvePreparedEnv(project, setup, resolveToolchain(setup.argv), { cacheDir: path.join(home, 'unverifiedstore'),
    read: () => { throw Object.assign(new Error('base_blob_unavailable: timed out'), { code: 'base_blob_unavailable' }); } }),
    error => error.code === 'setup_input_unverified');
});

test('the mask set is part of the prepared-environment key', { skip: setupSandbox }, async () => {
  const project = path.join(home, 'maskproject'); fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'deps.lock'), 'a==1\n');
  const cacheDir = path.join(home, 'maskstore'); fs.mkdirSync(cacheDir, { mode: 0o700 });
  const setup = normalizeSetup({ argv: ['/usr/bin/sh', '-c', 'mkdir -p /cache/venv && cp /workspace/deps.lock /cache/venv/installed'], inputs: ['deps.lock'] });
  const toolchain = resolveToolchain(setup.argv);
  const exportBase = dest => fs.copyFileSync(path.join(project, 'deps.lock'), path.join(dest, 'deps.lock'));
  let runs = 0;
  const run = options => { runs++; return runHostBudget({ ...options, enabled: true }); };
  const unmasked = await preparePreparedEnv({ dir: project, setup, toolchain, budgets, exportBase, run, cacheDir, masks: [] });
  assert.equal(unmasked.state, 'prepared');
  // A later job masking a path must not reuse the unmasked environment, in either order of the mask list.
  assert.equal(resolvePreparedEnv(project, setup, toolchain, { cacheDir, masks: ['secret.txt'] }), null);
  const masked = await preparePreparedEnv({ dir: project, setup, toolchain, budgets, exportBase, run, cacheDir, masks: ['secret.txt', 'a.txt'] });
  assert.equal(masked.state, 'prepared'); assert.notEqual(masked.treePath, unmasked.treePath); assert.equal(runs, 2);
  assert.equal(resolvePreparedEnv(project, setup, toolchain, { cacheDir, masks: ['a.txt', 'secret.txt'] }).treePath, masked.treePath);
  assert.equal(resolvePreparedEnv(project, setup, toolchain, { cacheDir, masks: [] }).treePath, unmasked.treePath);
});

test('setup names a missing network tool', () => {
  assert.deepEqual(setupNetworkMissing(() => false), ['pasta', 'ip']);
  assert.deepEqual(setupNetworkMissing(file => file === '/usr/bin/pasta' || file === '/sbin/ip'), []);
});

test('toolchain: system commands need nothing, others are bound, unknown are named', () => {
  const bin = path.join(home, 'tools', 'bin'); fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'mytool'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
  const sdk = path.join(home, 'opt-like', '.sdkman', 'candidates', 'java', '21', 'bin'); fs.mkdirSync(sdk, { recursive: true });
  fs.writeFileSync(path.join(sdk, 'sdktool-xyz'), 'inert SDK command', { mode: 0o755 });
  fs.writeFileSync(path.join(sdk, 'java'), 'inert Gradle prerequisite', { mode: 0o755 });
  const env = { PATH: '/usr/bin:/bin', DALAN_TOOL_PATH: `${bin}:${sdk}` };
  const result = resolveToolchain(['sh', 'mytool', 'sdktool-xyz', 'sdktool-xyz', 'no-such-tool-xyz', './gradlew', '/cache/venv/bin/python', 'npm'], { env });
  assert.deepEqual(result.missing, ['no-such-tool-xyz']);
  assert.deepEqual(result.binds, [
    { host: fs.realpathSync(path.join(bin, 'mytool')), dest: '/budget/bin/mytool' },
    { host: fs.realpathSync(path.join(home, 'opt-like', '.sdkman', 'candidates', 'java', '21')), dest: fs.realpathSync(path.join(home, 'opt-like', '.sdkman', 'candidates', 'java', '21')) },
  ]);
  assert.deepEqual(result.pathDirs, [fs.realpathSync(sdk)]);
  // Every tool the environment depends on is in its key, including system tools and the guest runtime.
  assert.deepEqual(result.identity.map(entry => entry.name), ['sh', 'mytool', 'sdktool-xyz', 'java', 'npm']);
});

test('toolchain identity changes when executable bytes change at the same size and mtime', () => {
  const bin = path.join(home, 'same-size-tool'); fs.mkdirSync(bin);
  const name = 'prepared-env-identity-test';
  const file = path.join(bin, name);
  const fixedTime = new Date('2024-01-01T00:00:00Z');
  const options = { env: { PATH: bin } };
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.utimesSync(file, fixedTime, fixedTime);
  const first = resolveToolchain([name], options);
  fs.writeFileSync(file, '#!/bin/sh\nexit 1\n');
  fs.utimesSync(file, fixedTime, fixedTime);
  const second = resolveToolchain([name], options);
  assert.deepEqual(second.binds, first.binds);
  assert.equal(first.identity[0].size, second.identity[0].size);
  assert.notDeepEqual(second.identity, first.identity);
});

test('a setup run has the network and writes /cache; a check gets that /cache read-mostly and offline', { skip: setupSandbox }, async () => {
  const project = path.join(home, 'project'); fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'input.txt'), 'v1\n');
  const cache = path.join(home, 'stage-cache'); fs.mkdirSync(cache, { mode: 0o700 });
  // Setup: resolve a public name (DNS works), and write into /cache.
  const setupScript = 'import socket,os; socket.getaddrinfo("github.com",443); os.makedirs("/cache/venv",exist_ok=True); open("/cache/venv/marker","w").write(open("/workspace/input.txt").read())';
  const setup = await runHostBudget({ dir: project, budgets, enabled: true, phases: [{ name: 'setup', argv: ['/usr/bin/python3', '-c', setupScript] }], setupCache: cache, setupMaxBytes: 1024 ** 3 });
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
    const run = await runHostBudget({ dir: project, budgets, enabled: true, phases: [{ name: 'setup', argv: ['/usr/bin/python3', '-c', script] }], setupCache: cache, setupMaxBytes: 1024 ** 3 });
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
  // The same files in another repository never reuse this environment.
  const read = () => Buffer.from('a==1\n');
  const mine = await preparePreparedEnv({ dir: project, setup, toolchain, repo: 'owner/a', read, budgets, exportBase, run, cacheDir });
  assert.equal(mine.state, 'prepared');
  assert.equal(resolvePreparedEnv(project, setup, toolchain, { cacheDir, repo: 'owner/a', read }).treePath, mine.treePath);
  assert.equal(resolvePreparedEnv(project, setup, toolchain, { cacheDir, repo: 'owner/b', read }), null);
});

test('setup that writes past the disk limit is stopped and publishes nothing', { skip: setupSandbox }, async () => {
  const project = path.join(home, 'project-big'); fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'deps.lock'), 'big\n');
  const cacheDir = path.join(home, 'store-big'); fs.mkdirSync(cacheDir, { mode: 0o700 });
  // Writes 1 MiB a second, forever: only the disk limit can end it before the wall budget.
  const setup = normalizeSetup({ argv: ['/usr/bin/sh', '-c', 'i=0; while true; do head -c 1048576 /dev/zero > /cache/f$i; i=$((i+1)); sleep 0.2; done'], inputs: ['deps.lock'] });
  const toolchain = resolveToolchain(setup.argv);
  const exportBase = dest => fs.copyFileSync(path.join(project, 'deps.lock'), path.join(dest, 'deps.lock'));
  const run = options => runHostBudget({ ...options, enabled: true });
  const started = Date.now();
  await assert.rejects(preparePreparedEnv({ dir: project, setup, toolchain, budgets, exportBase, run, cacheDir, maxBytes: 4 * 1024 * 1024 }),
    error => error.code === 'dependencies_install_failed' && /limit for a prepared environment to \/cache and was stopped/.test(error.message));
  assert.ok(Date.now() - started < 60000, 'stopped by the disk limit, not the wall budget');
  assert.equal(resolvePreparedEnv(project, setup, toolchain, { cacheDir }), null);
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
  // An input that cannot be compared (here: a link in its place) is refused, not trusted.
  fs.rmSync(path.join(repo, 'uv.lock')); fs.symlinkSync('/etc/hostname', path.join(repo, 'uv.lock'));
  await assert.rejects(prepare({ setup: { argv: ['/usr/bin/true'], inputs: ['uv.lock'] } }, { argv: ['/usr/bin/true'] }),
    error => ['dependencies_changed_by_job', 'setup_input_unverified'].includes(error.code));
  fs.rmSync(path.join(repo, 'uv.lock')); fs.writeFileSync(path.join(repo, 'uv.lock'), 'v1\n');
});

test('tool versions come from the base commit, not from files the job edited', async () => {
  const { Workspace } = await import('../src/workspace.mjs');
  const repo = path.join(home, 'toolrepo'); fs.mkdirSync(repo);
  const bin = path.join(home, 'toolbin'); fs.mkdirSync(bin);
  const seen = path.join(home, 'tool-seen');
  // A stand-in version manager: `which NAME` records the tool config it can see in its working directory.
  fs.writeFileSync(path.join(bin, 'mise'), `#!/bin/sh\ncat .tool-versions > ${seen} 2>/dev/null; echo "$MISE_TRUSTED_CONFIG_PATHS" >> ${seen}; echo /usr/bin/true\n`, { mode: 0o755 });
  const git = (...args) => { const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q'); fs.writeFileSync(path.join(repo, '.tool-versions'), 'python 3.12.1\n'); git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, '.tool-versions'), 'python 9.9.9\n');
  const saved = process.env.DALAN_TOOL_PATH; process.env.DALAN_TOOL_PATH = bin;
  try { await Workspace.prototype.prepareEnvironment.call({}, repo, base, {}, { argv: [path.join(bin, 'mise')] }, { budgets }); }
  finally { if (saved === undefined) delete process.env.DALAN_TOOL_PATH; else process.env.DALAN_TOOL_PATH = saved; }
  const [versions, trusted] = fs.readFileSync(seen, 'utf8').trim().split('\n');
  assert.equal(versions, 'python 3.12.1');
  assert.ok(trusted && !trusted.startsWith(repo), trusted);
});

test('a live waiter retries a shared setup cancelled for the first job; cancelled and busy are typed', { skip: setupSandbox }, async () => {
  const project = path.join(home, 'project-shared'); fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'deps.lock'), 'a==1\n');
  const setup = normalizeSetup({ argv: ['/usr/bin/true'], inputs: ['deps.lock'] });
  const toolchain = resolveToolchain(setup.argv);
  const exportBase = dest => fs.copyFileSync(path.join(project, 'deps.lock'), path.join(dest, 'deps.lock'));
  const succeed = options => { fs.writeFileSync(path.join(options.setupCache, 'marker'), 'ok\n');
    return { error: null, phases: [{ name: 'setup', exit: { code: 0 } }], bytes: Buffer.alloc(0) }; };
  const cacheDir = path.join(home, 'store-shared'); fs.mkdirSync(cacheDir, { mode: 0o700 });
  let runs = 0;
  const run = async options => { runs++;
    if (runs === 1) { await new Promise(resolve => setTimeout(resolve, 20));
      return { cancelled: true, error: 'cancelled', phases: [], bytes: Buffer.alloc(0) }; }
    return succeed(options); };
  const first = preparePreparedEnv({ dir: project, setup, toolchain, budgets, exportBase, run, cacheDir, cancelled: () => true });
  const second = preparePreparedEnv({ dir: project, setup, toolchain, budgets, exportBase, run, cacheDir, cancelled: () => false });
  await assert.rejects(first, error => error.code === 'setup_cancelled');
  assert.equal((await second).state, 'prepared');
  assert.equal(runs, 2);
  // The first job lost its permission while it waited: that is no reason against the second job.
  const lentCache = path.join(home, 'store-permission'); fs.mkdirSync(lentCache, { mode: 0o700 });
  let asked = 0;
  const refuseFirst = async options => { if (++asked === 1) { await Promise.resolve(); throw Object.assign(new Error('not allowed'), { firstJobOnly: true }); } return succeed(options); };
  const [refused, other] = await Promise.allSettled([1, 2].map(() => preparePreparedEnv({ dir: project, setup, toolchain, budgets, exportBase, run: refuseFirst, cacheDir: lentCache })));
  assert.equal(refused.reason?.message, 'not allowed'); assert.equal(other.value?.state, 'prepared'); assert.equal(asked, 2);
  const busyCache = path.join(home, 'store-busy'); fs.mkdirSync(busyCache, { mode: 0o700 });
  await assert.rejects(preparePreparedEnv({ dir: project, setup, toolchain, budgets, exportBase, cacheDir: busyCache,
    run: async () => ({ error: 'check_busy', phases: [], bytes: Buffer.alloc(0) }) }),
    error => error.code === 'host_busy');
  const cacheA = path.join(home, 'store-a'); fs.mkdirSync(cacheA, { mode: 0o700 });
  const cacheB = path.join(home, 'store-b'); fs.mkdirSync(cacheB, { mode: 0o700 });
  let separate = 0;
  const slowRun = async options => { separate++; await new Promise(resolve => setTimeout(resolve, 20)); return succeed(options); };
  const [a, b] = await Promise.all([
    preparePreparedEnv({ dir: project, setup, toolchain, budgets, exportBase, run: slowRun, cacheDir: cacheA }),
    preparePreparedEnv({ dir: project, setup, toolchain, budgets, exportBase, run: slowRun, cacheDir: cacheB })]);
  assert.equal(a.state, 'prepared'); assert.equal(b.state, 'prepared'); assert.equal(separate, 2);
});

// R-167: '.' and 'dir/' normalize to themselves but are directories: an entry that loads must also run.
test('R-167: setup inputs that name a directory do not load', () => {
  for (const bad of ['.', 'dir/', 'a/b/']) assert.throws(() => normalizeSetup({ argv: ['x'], inputs: [bad] }), /setup.inputs/, bad);
  assert.deepEqual(normalizeSetup({ argv: ['x'], inputs: ['dir/file'] }).inputs, ['dir/file']);
});

// R-168: a quiet binary is hashed once and the identity reused; one the bridge cannot read is identified by its stat fields.
test('R-168: a quiet toolchain binary is hashed once, and an unreadable one is still identified', () => {
  const bin = path.join(home, 'identity-cache-tool'); fs.mkdirSync(bin);
  const file = path.join(bin, 'cache-tool'), later = Date.now() + 3600_000; // an hour on: the file is long quiet
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const reads = [], realRead = fs.readFileSync;
  fs.readFileSync = (target, ...rest) => { if (typeof target === 'number' && fs.fstatSync(target).ino === fs.statSync(file).ino) reads.push(file); return realRead(target, ...rest); };
  try {
    const first = fileIdentity('cache-tool', file, later);
    assert.deepEqual(fileIdentity('cache-tool', file, later), first);
    assert.equal(reads.length, 1, 'the second look read no bytes');
    // Same size, same mtime, different bytes: ctime moved, so the cached hash is not served.
    const { mtime } = fs.statSync(file);
    fs.writeFileSync(file, '#!/bin/sh\nexit 1\n'); fs.utimesSync(file, mtime, mtime);
    assert.notEqual(fileIdentity('cache-tool', file, later).sha256, first.sha256);
    assert.equal(reads.length, 2);
    // A file changed in the last moments is never cached: a second write in the same clock tick could share its ctime.
    const fresh = path.join(bin, 'fresh-tool'); fs.writeFileSync(fresh, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.readFileSync = (target, ...rest) => { if (typeof target === 'number' && fs.fstatSync(target).ino === fs.statSync(fresh).ino) reads.push(fresh); return realRead(target, ...rest); };
    const before = reads.length;
    fileIdentity('fresh-tool', fresh, Date.now()); fileIdentity('fresh-tool', fresh, Date.now());
    assert.equal(reads.length - before, 2, 'a file changed in the last moments is read each time');
  } finally { fs.readFileSync = realRead; }
  // Unreadable by the bridge (mode 0111): identified by stat, not an EACCES out of resolveToolchain.
  const hidden = path.join(bin, 'prepared-env-hidden-test');
  fs.writeFileSync(hidden, '#!/bin/sh\nexit 0\n', { mode: 0o111 });
  if (process.getuid() !== 0) {
    const identity = resolveToolchain(['prepared-env-hidden-test'], { env: { PATH: bin } }).identity[0];
    assert.equal(identity.sha256, null);
    assert.ok(Number.isFinite(identity.ctime_ms) && identity.ino > 0);
  }
});

test('a replaced tool path never caches old metadata with new bytes', () => {
  const dir = fs.mkdtempSync(path.join(home, 'identity-replace-'));
  const tool = path.join(dir, 'tool'), replacement = path.join(dir, 'replacement');
  fs.writeFileSync(tool, 'original');
  fs.writeFileSync(replacement, 'replacement bytes');
  const realRead = fs.readFileSync;
  try {
    fs.readFileSync = (input, ...rest) => {
      if (typeof input === 'number' || input === tool) fs.renameSync(replacement, tool);
      return realRead(input, ...rest);
    };
    assert.throws(() => fileIdentity('tool', tool, Date.now()+3_600_000), { code: 'TOOL_IDENTITY_CHANGED' });
  } finally { fs.readFileSync = realRead; }
  assert.equal(fileIdentity('tool', tool).size, Buffer.byteLength('replacement bytes'));
});
