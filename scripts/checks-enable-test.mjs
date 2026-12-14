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
  assert.equal(hostChecksStep(opts).state, 'on', 'second run changes nothing');
  assert.deepEqual(fs.readdirSync(path.dirname(on.wrote)), ['20-dalan-checks.conf']);
  const changed = hostChecksStep({ ...opts, env: { PATH: '/usr/bin' }, restart: true });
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
  console.log('checks-enable: ok');
} finally { fs.rmSync(home, { recursive: true, force: true }); }
