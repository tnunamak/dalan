#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const home = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'dalan-checks-enable-'));
process.env.HOME = home;
delete process.env.DALAN_CHECKS_FILE;
const config = path.join(home, '.config/dot-bridge');
fs.mkdirSync(config, { recursive: true, mode: 0o700 });
const { planEnable, applyEnable, applyDisable, describePlan, hostChecksStep, trustedToolPath, listChecks, defaultFiles, NEEDS_LINUX } = await import('../src/checks-enable.mjs');
const { ownerCheck, normalizeOwnerCheck, detectCheck } = await import('../src/projects.mjs');
const { readHostCheckAllowlist, hostCheckPairAllowed } = await import('../src/host-check-allowlist.mjs');
const { unitName } = await import('../src/service.mjs');

const files = defaultFiles();
assert.equal(files.checks, path.join(config, 'checks.json'));
const mode = file => fs.statSync(file).mode & 0o777;
const clone = path.join(home, 'clone');
fs.mkdirSync(clone);
fs.writeFileSync(path.join(clone, 'uv.lock'), '');
fs.writeFileSync(path.join(clone, 'pyproject.toml'), '[project]\nname="x"\n');
const budget = { cpu_ms: 1000, wall_ms: 5000, memory_bytes: 134217728, processes: 16, disk_write_bytes: 1048576, output_bytes: 4096 };

try {
  // The normalizer accepts setup, carries it, and rejects bad shapes.
  const ok = { argv: ['pytest'], host_budget: budget, setup: { argv: ['uv', 'sync'], inputs: ['uv.lock'] } };
  assert.deepEqual(normalizeOwnerCheck(ok, 'default').setup, { argv: ['uv', 'sync'], inputs: ['uv.lock'] });
  assert.equal('setup' in normalizeOwnerCheck({ argv: ['pytest'] }, 'default'), false);
  for (const bad of [
    { argv: [], inputs: [] }, { argv: ['x'] }, { argv: ['x'], inputs: ['/abs'] }, { argv: ['x'], inputs: ['../up'] },
    { argv: ['x'], inputs: Array.from({ length: 17 }, (_, i) => `f${i}`) }, { argv: ['x'], inputs: [], network: true },
    { argv: ['x'], inputs: ['a', 'a'] }, { argv: ['x'], inputs: [] }, 'uv sync', ['uv', 'sync'], null,
  ]) assert.throws(() => normalizeOwnerCheck({ ...ok, setup: bad }, 'default'), /owner_check_invalid: .*review setup/, JSON.stringify(bad));
  // A repository's own check file never gains setup.
  fs.writeFileSync(path.join(clone, '.dalan.json'), JSON.stringify({ checks: { default: { argv: ['true'], setup: { argv: ['curl', 'x'], inputs: [] } } } }));
  assert.equal(detectCheck('o/r', clone, 'default').setup, undefined);
  fs.rmSync(path.join(clone, '.dalan.json'));

  // enable writes both files, which the real readers accept.
  const plan = planEnable({ repo: 'o/r', dir: clone });
  assert.equal(plan.ecosystem, 'python-uv');
  assert.deepEqual(plan.entry.host_budget, { cpu_ms: 900000, wall_ms: 1200000, memory_bytes: 6442450944, processes: 512, disk_write_bytes: 2147483648, output_bytes: 262144 });
  assert.match(describePlan(plan, files), /uv sync --frozen[\s\S]*uv run --offline --frozen pytest -q/);
  assert.match(describePlan(plan, files), /When: every job that may change all of o\/r runs it[^\n]*\n  A job limited to some folders or files is not tested by itself/);
  const first = applyEnable(plan, files);
  assert.equal(first.already_enabled, false);
  assert.equal(first.checks.backup, null);
  // The enabled check becomes the repository's verification plan, so a published job gets Dalan's own verdict.
  const planOf = repo => JSON.parse(fs.readFileSync(files.checks, 'utf8'))[repo].verification_plan;
  assert.equal(first.verification_plan, 'written');
  assert.deepEqual(planOf('o/r'), { id: 'dalan-checks-enable', version: 1, checks: ['default'] });
  assert.deepEqual([mode(files.checks), mode(files.allowlist)], [0o600, 0o600]);
  assert.equal(fs.statSync(files.checks).uid, process.getuid());
  assert.deepEqual(ownerCheck('o/r', 'default').setup, { argv: ['uv', 'sync', '--frozen'], inputs: ['pyproject.toml', 'uv.lock'] });
  assert.equal(ownerCheck('o/r', 'default').timeout_ms, 1200000);
  assert.equal(hostCheckPairAllowed('o/r', 'default'), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(files.allowlist, 'utf8')), { version: 1, checks: [{ repo: 'o/r', check_id: 'default' }] });

  // Idempotent: the same enable changes nothing and makes no backup.
  const again = applyEnable(planEnable({ repo: 'o/r', dir: clone }), files);
  assert.equal(again.already_enabled, true);
  assert.deepEqual(planOf('o/r'), { id: 'dalan-checks-enable', version: 1, checks: ['default'] });
  assert.deepEqual(fs.readdirSync(config).filter(n => n.includes('.bak-')), []);

  // Another repository keeps the first; changed contents back up the previous file; owners' other keys survive.
  const current = JSON.parse(fs.readFileSync(files.checks, 'utf8'));
  current['o/r'].other_key = 1;
  fs.writeFileSync(files.checks, JSON.stringify(current), { mode: 0o600 });
  const custom = planEnable({ repo: 'o/other', checkId: 'unit', argv: ['pytest', '-q', 'tests/unit'], setup: { argv: ['uv', 'sync'], inputs: ['uv.lock'] } });
  // Dalan runs only the check named default by itself, so the text for another one must not promise it.
  assert.equal(custom.entry.runs_by_default, undefined);
  assert.match(describePlan(custom, files), /When: only for a job that asks for this check by name/);
  assert.equal(custom.ecosystem, 'custom');
  const second = applyEnable(custom, files);
  assert.ok(second.checks.backup && second.allowlist.backup);
  assert.equal(mode(second.checks.backup), 0o600);
  assert.equal(JSON.parse(fs.readFileSync(files.checks, 'utf8'))['o/r'].other_key, 1);
  assert.deepEqual([...readHostCheckAllowlist(files.allowlist)].sort(), ['o/other\0unit', 'o/r\0default']);
  assert.deepEqual(listChecks(files).map(r => [r.repo, r.check_id, r.enabled]), [['o/other', 'unit', true], ['o/r', 'default', true]]);

  // Only the backups this command made are pruned, to five; hand-named ones stay.
  fs.writeFileSync(path.join(config, 'checks.json.bak-hand'), '{}');
  for (let i = 0; i < 8; i++) applyEnable(planEnable({ repo: 'o/other', checkId: 'unit', argv: ['pytest', `-k${i}`] }), files);
  const backups = fs.readdirSync(config).filter(n => /^checks\.json\.bak-\d{8}T\d{9}Z(?:-\d+)?$/.test(n));
  assert.equal(backups.length, 5);
  assert.ok(fs.existsSync(path.join(config, 'checks.json.bak-hand')));

  // Refusals.
  assert.throws(() => planEnable({ repo: 'o/none' }), /checkout_needed: pass --dir PATH_TO_A_CLONE/);
  assert.throws(() => planEnable({ repo: 'o/r', dir: home + '/missing' }), /checkout_needed/);
  const wide = fs.mkdtempSync(path.join(home, 'wide-'));
  fs.writeFileSync(path.join(wide, 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\n');
  for (let i = 0; i < 30; i++) { fs.mkdirSync(path.join(wide, 'crates', `m${i}`), { recursive: true }); fs.writeFileSync(path.join(wide, 'crates', `m${i}`, 'Cargo.toml'), ''); }
  assert.throws(() => planEnable({ repo: 'o/wide', dir: wide }), error => error.code === 'too_many_setup_inputs' && /pass --argv JSON/.test(error.message));
  assert.throws(() => planEnable({ repo: 'o/empty', dir: fs.mkdtempSync(path.join(home, 'empty-')) }), /no_default_check/);
  assert.throws(() => planEnable({ repo: 'bad', dir: clone }), /invalid_repo/);
  assert.throws(() => planEnable({ repo: 'o/r', argv: ['x'], setup: { argv: ['x'], inputs: ['/abs'] } }), /invalid_check/);
  assert.throws(() => planEnable({ repo: 'o/r', argv: ['x'], setup: ['uv', 'sync'] }), /setup needs --inputs/);
  fs.chmodSync(files.allowlist, 0o644);
  assert.throws(() => applyEnable(plan, files), /allowlist_invalid/);
  fs.chmodSync(files.allowlist, 0o600);

  // disable removes the pair and its entry; the default entry stays while a named pair needs it.
  applyEnable(planEnable({ repo: 'o/r', dir: clone, checkId: 'named' }), files);
  assert.deepEqual(planOf('o/r'), { id: 'dalan-checks-enable', version: 2, checks: ['default', 'named'] });
  fs.writeFileSync(files.allowlist, JSON.stringify({ version: 1, checks: [{ repo: 'o/r', check_id: 'default' }, { repo: 'o/r', check_id: 'named' }] }), { mode: 0o600 });
  let done = applyDisable({ repo: 'o/r', checkId: 'default' }, files);
  assert.deepEqual([done.removed_pairs, done.removed_entries], [['default'], []]);
  assert.ok(ownerCheck('o/r', 'default'));
  done = applyDisable({ repo: 'o/r' }, files);
  assert.deepEqual(done.removed_pairs, ['named']);
  assert.equal(hostCheckPairAllowed('o/r', 'named'), false);
  assert.deepEqual(planOf('o/r'), { id: 'dalan-checks-enable', version: 3, checks: ['default'] });
  done = applyDisable({ repo: 'o/r', checkId: 'default' }, files);
  assert.deepEqual(done, { repo: 'o/r', removed_pairs: [], removed_entries: [] });
  // A verification plan the owner wrote is never changed by enable or disable.
  const hand = JSON.parse(fs.readFileSync(files.checks, 'utf8'));
  hand['o/hand'] = { verification_plan: { id: 'mine', version: 'v7', checks: ['ci'] } };
  fs.writeFileSync(files.checks, JSON.stringify(hand), { mode: 0o600 });
  assert.equal(applyEnable(planEnable({ repo: 'o/hand', checkId: 'unit', argv: ['make', 'test'] }), files).verification_plan, 'owner_plan_kept');
  assert.deepEqual(planOf('o/hand'), { id: 'mine', version: 'v7', checks: ['ci'] });
  applyDisable({ repo: 'o/hand', checkId: 'unit' }, files);
  assert.deepEqual(planOf('o/hand'), { id: 'mine', version: 'v7', checks: ['ci'] });

  // Host checks: macOS and Windows write nothing; Linux writes a drop-in only with prerequisites and an installed unit.
  const unitDir = path.join(home, 'units');
  fs.mkdirSync(unitDir);
  for (const platform of ['darwin', 'win32']) {
    const step = hostChecksStep({ platform, home, unitDir });
    assert.deepEqual([step.state, step.message, step.wrote], ['unsupported', NEEDS_LINUX, null]);
  }
  assert.match(hostChecksStep({ platform: 'linux', home, unitDir, prerequisites: () => 'bwrap not found' }).message, /bwrap not found/);
  assert.equal(hostChecksStep({ platform: 'linux', home, unitDir, env: {}, prerequisites: () => null }).state, 'needs_environment');
  assert.deepEqual(fs.readdirSync(unitDir), []);
  const unit = unitName(home);
  fs.writeFileSync(path.join(unitDir, `${unit}.service`), '[Service]\nEnvironment=HOME=/x\n');
  const bin = path.join(home, 'bin'), loose = path.join(home, 'loose');
  fs.mkdirSync(bin, { mode: 0o755 }); fs.mkdirSync(loose); fs.chmodSync(loose, 0o777);
  const pathEnv = [bin, loose, 'relative/dir', path.join(home, 'absent'), '/usr/bin', bin].join(':');
  assert.equal(trustedToolPath(pathEnv), `${bin}:/usr/bin`);
  const calls = [];
  const opts = { platform: 'linux', home, unitDir, env: { PATH: pathEnv }, prerequisites: () => null, run: (...c) => (calls.push(c), { status: 0 }) };
  const on = hostChecksStep(opts);
  assert.equal(on.state, 'enabled');
  assert.equal(fs.readFileSync(on.wrote, 'utf8'), `[Service]\nEnvironment=DALAN_HOST_CHECKS=1\nEnvironment=DALAN_TOOL_PATH=${bin}:/usr/bin\n`);
  assert.equal(mode(on.wrote), 0o600);
  assert.equal(path.basename(on.wrote), '20-dalan-checks.conf');
  assert.equal(on.restart, `systemctl --user daemon-reload && systemctl --user restart ${unit}.service`);
  assert.deepEqual(calls, [], 'no restart without --yes');
  assert.match(on.message, /counts after the restart/, 'a written setting is not a running one');
  const repeated = hostChecksStep(opts);
  assert.deepEqual([repeated.state, repeated.wrote], ['on', null], 'second run changes nothing');
  assert.equal(repeated.restart, on.restart, 'and it still names the restart that the first run asked for');
  assert.deepEqual(calls, []);
  const failedRestart = hostChecksStep({ ...opts, restart: true, run: () => ({ status: 1 }) });
  assert.deepEqual([failedRestart.restarted, failedRestart.restart], [false, on.restart]);
  const applied = hostChecksStep({ ...opts, restart: true });
  assert.deepEqual([applied.state, applied.wrote, applied.restarted, applied.restart], ['on', null, true, null]);
  assert.deepEqual(calls.splice(0).map(c => c[1].join(' ')), ['--user daemon-reload', `--user restart ${unit}.service`], '--yes restarts a service that may not use the setting yet');
  assert.deepEqual(fs.readdirSync(path.dirname(on.wrote)), ['20-dalan-checks.conf']);
  const changed = hostChecksStep({ ...opts, env: { PATH: '/usr/bin' }, restart: true });
  assert.match(changed.message, /^turned host checks on for the service/);
  assert.ok(changed.backup && fs.existsSync(changed.backup), 'a changed drop-in is backed up');
  assert.equal(changed.restarted, true);
  assert.deepEqual(calls.map(c => c[1].join(' ')), ['--user daemon-reload', `--user restart ${unit}.service`]);

  // CLI: no terminal and no --yes refuses before writing anything; --yes writes.
  const run = args => spawnSync(process.execPath, ['bin/dot-worker.mjs', ...args], { encoding: 'utf8', input: '', env: { ...process.env, HOME: home, DALAN_HOME: '' } });
  fs.rmSync(files.checks); fs.rmSync(files.allowlist);
  let r = run(['checks', 'enable', 'o/cli', '--dir', clone]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /confirmation_required: rerun with --yes/);
  assert.equal(fs.existsSync(files.checks) || fs.existsSync(files.allowlist), false);
  r = run(['checks', 'enable', 'o/cli', '--dir', clone, '--yes', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).written, true);
  assert.equal(hostCheckPairAllowed('o/cli', 'default'), true);
  r = run(['checks', 'list', '--json']);
  assert.deepEqual(JSON.parse(r.stdout).checks.map(c => [c.repo, c.enabled]), [['o/cli', true]]);
  r = run(['checks', 'disable', 'o/cli']);
  assert.match(r.stdout, /disabled o\/cli: default; removed check entries: default/);
  assert.deepEqual(JSON.parse(fs.readFileSync(files.checks, 'utf8')), {});

  // M-051: a Node repository's enabled check carries no install command, so the owner plan can run it; the prepared npm or
  // pnpm tree supplies the dependencies. A Node layout the preparer cannot supply is refused, not written as a dead check.
  const nodeRepo = fs.mkdtempSync(path.join(home, 'node-'));
  fs.writeFileSync(path.join(nodeRepo, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node --test' }, dependencies: { left: '1.0.0' } }));
  fs.writeFileSync(path.join(nodeRepo, 'package-lock.json'), JSON.stringify({ name: 'x', lockfileVersion: 3, packages: {} }));
  const nodePlan = planEnable({ repo: 'o/node', dir: nodeRepo });
  assert.equal(nodePlan.ecosystem, 'node');
  assert.equal('install_argv' in nodePlan.entry, false);
  assert.equal(nodePlan.spec.install_argv ?? null, null);
  const yarnRepo = fs.mkdtempSync(path.join(home, 'yarn-'));
  fs.writeFileSync(path.join(yarnRepo, 'package.json'), JSON.stringify({ name: 'y', packageManager: 'yarn@1.22.0', scripts: { test: 'yarn lint && node --test' }, dependencies: { left: '1.0.0' } }));
  fs.writeFileSync(path.join(yarnRepo, 'yarn.lock'), '');
  assert.throws(() => planEnable({ repo: 'o/yarn', dir: yarnRepo }), error => error.code === 'no_default_check' && /package-lock\.json or pnpm-lock\.yaml/.test(error.message));
  // An owner entry may not carry both a setup and the obsolete install command.
  assert.throws(() => normalizeOwnerCheck({ argv: ['pytest'], install_argv: ['npm', 'ci'], setup: { argv: ['uv', 'sync'], inputs: ['uv.lock'] } }, 'default'),
    /owner_check_invalid: .*review install_argv/);

  // M-250: the owner-config reader and the run-time setup reader accept and refuse the same setup inputs.
  const { normalizeSetup: runtimeSetup } = await import('../src/prepared-env.mjs');
  const loads = inputs => { try { normalizeOwnerCheck({ argv: ['pytest'], setup: { argv: ['uv', 'sync'], inputs } }, 'default'); return true; } catch { return false; } };
  const runs = inputs => { try { runtimeSetup({ argv: ['uv', 'sync'], inputs }); return true; } catch { return false; } };
  for (const inputs of [['.'], ['./uv.lock'], ['a//uv.lock'], ['a/./uv.lock'], ['a/../uv.lock'], ['-uv.lock'], ['a\\uv.lock'], ['uv.lock', 'uv.lock'], ['/uv.lock'], ['../uv.lock']])
    assert.deepEqual([loads(inputs), runs(inputs)], [false, false], JSON.stringify(inputs));
  for (const inputs of [['uv.lock'], ['sub/uv.lock', 'pyproject.toml']]) assert.deepEqual([loads(inputs), runs(inputs)], [true, true], JSON.stringify(inputs));

  // M-251: the allowlist is written before checks.json, so a failed allowlist write leaves no plan naming a refused check.
  const lockedDir = fs.mkdtempSync(path.join(home, 'locked-'));
  fs.chmodSync(lockedDir, 0o500);
  const before = fs.readFileSync(files.checks, 'utf8');
  assert.throws(() => applyEnable(planEnable({ repo: 'o/half', checkId: 'unit', argv: ['make', 'test'] }), { checks: files.checks, allowlist: path.join(lockedDir, 'allowlist.json') }));
  assert.equal(fs.readFileSync(files.checks, 'utf8'), before);
  fs.chmodSync(lockedDir, 0o700);

  // M-067: disable refuses to drop a check an owner-written plan still names; the plan would then freeze nothing on every job.
  applyEnable(planEnable({ repo: 'o/owned', checkId: 'unit', argv: ['make', 'test'] }), files);
  const owned = JSON.parse(fs.readFileSync(files.checks, 'utf8'));
  owned['o/owned'].verification_plan = { id: 'mine', version: 1, checks: ['unit'] };
  fs.writeFileSync(files.checks, JSON.stringify(owned), { mode: 0o600 });
  const allowBefore = fs.readFileSync(files.allowlist, 'utf8'), checksBefore = fs.readFileSync(files.checks, 'utf8');
  assert.throws(() => applyDisable({ repo: 'o/owned', checkId: 'unit' }, files), error => error.code === 'check_in_owner_plan' && /verification_plan "mine"/.test(error.message));
  assert.deepEqual([fs.readFileSync(files.allowlist, 'utf8'), fs.readFileSync(files.checks, 'utf8')], [allowBefore, checksBefore]);

  // M-489: with no installed unit, the "on" state comes from the stored drop-in, not the CLI environment:
  // DALAN_HOST_CHECKS=1 in this shell says nothing about the environment that starts the bridge.
  const bareUnits = path.join(home, 'bare-units');
  fs.mkdirSync(bareUnits);
  assert.equal(hostChecksStep({ platform: 'linux', home, unitDir: bareUnits, env: { DALAN_HOST_CHECKS: '1' }, prerequisites: () => null }).state, 'needs_environment');
  const storedDropIn = path.join(bareUnits, `${unit}.service.d`, '20-dalan-checks.conf');
  fs.mkdirSync(path.dirname(storedDropIn), { recursive: true });
  fs.writeFileSync(storedDropIn, '[Service]\nEnvironment=DALAN_HOST_CHECKS=1\n');
  const stored = hostChecksStep({ platform: 'linux', home, unitDir: bareUnits, env: {}, prerequisites: () => null });
  assert.equal(stored.state, 'on');
  assert.match(stored.message, /stored/);
  assert.match(stored.message, /takes effect only once that service is installed/, 'R-152: a drop-in with no installed unit is not presented as active');

  // M-489: a mirror file past the 8 MiB git-show buffer is refused, not staged truncated for detection.
  const bigSrc = path.join(home, 'big-src');
  fs.mkdirSync(bigSrc);
  fs.writeFileSync(path.join(bigSrc, 'package.json'), `{"name":"x","pad":"${'a'.repeat(9 * 1024 * 1024)}"}`);
  const gitRun = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  gitRun(bigSrc, 'init', '-q');
  gitRun(bigSrc, 'add', 'package.json');
  gitRun(bigSrc, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'big');
  const wsRoot = path.join(home, 'ws');
  fs.mkdirSync(path.join(wsRoot, 'mirrors/o'), { recursive: true });
  gitRun(home, 'clone', '-q', '--bare', bigSrc, path.join(wsRoot, 'mirrors/o/big.git'));
  process.env.DALAN_WORKSPACE_ROOT = wsRoot;
  try {
    assert.throws(() => planEnable({ repo: 'o/big' }), error => error.code === 'mirror_file_too_large' && /package\.json.*exceeds 8 MiB/.test(error.message));
  } finally { delete process.env.DALAN_WORKSPACE_ROOT; }
  console.log('checks-enable: ok');
} finally { fs.rmSync(home, { recursive: true, force: true }); }
