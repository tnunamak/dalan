import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureRequesterPlugins, prepareRequesterPlugins, switchRequesterPlugins } from '../src/requester-plugins.mjs';
import { acquireUpdateLock } from '../src/service-update-lock.mjs';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { probeCandidate } from '../src/service-update-runtime.mjs';
import { updateService, serviceStatus, recoverService, snapshotMarker, replaceTree, LIVE_PROBE_TIMEOUT_MS, switchHealthWindow, MAX_SWITCH_HEALTH_WINDOW_MS, HEALTH_PROBE_ATTEMPT_TIMEOUT_MS } from '../src/service-update.mjs';
import * as updateModule from '../src/service-update.mjs';
import { updateWindowOpen } from '../src/service-update-gate.mjs';
import { readServiceReadiness, formatServiceReadiness } from '../src/service-readiness.mjs';
import { serviceMain, serviceRestartCommand } from '../src/service.mjs';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-update-test-')));
const release = { name: '@tnunamak/dalan', version: '0.7.0', dist: { integrity: 'sha512-test' } };
function fixture(overrides = {}) {
  const home = path.join(tmp, Math.random().toString(16).slice(2));
  fs.mkdirSync(path.join(home, '.config', 'dot-bridge'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, 'versions', '0.6.0'), { recursive: true });
  const repo = path.join(home, 'versions', '0.6.0', 'node_modules', '@tnunamak', 'dalan');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ version: '0.6.0' }));
  fs.symlinkSync(path.relative(home, repo), path.join(home, 'current'));
  fs.writeFileSync(path.join(home, '.config', 'dot-bridge', 'service-install.json'), JSON.stringify({ schema_version: 1, home, unit: 'dalan-unit', workers: ['codex'], repo, node: process.execPath, unit_dir: path.join(home, 'units'), auto_update: true }), { mode: 0o600 });
  fs.writeFileSync(path.join(home, '.config', 'dot-bridge', 'workers.json'), JSON.stringify({ workers: { codex: { repos: [] } } }), { mode: 0o600 });
  fs.mkdirSync(path.join(home, 'units'), { recursive: true });
  fs.writeFileSync(path.join(home, 'units', 'dalan-unit.service'), `WorkingDirectory=${repo}\nExecStart=${process.execPath} ${repo}/src/server.mjs\n`, { mode: 0o600 });
  const events = [];
  const seams = {
    latestRelease: async () => release,
    installRelease: async (_home, r) => { events.push('install'); const candidate = path.join(home, 'versions', r.version, 'node_modules', '@tnunamak', 'dalan'); fs.mkdirSync(candidate, { recursive: true }); fs.writeFileSync(path.join(candidate, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: r.version })); return candidate; },
    probeService: async home => ({ version: JSON.parse(fs.readFileSync(path.join(fs.realpathSync(path.join(home, 'current')), 'package.json'), 'utf8')).version, catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] }, enable_workspace: false }),
    probeCandidate: async () => ({ version: '0.7.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } }),
    controlService: async (_receipt, action) => { events.push(action); },
    ...overrides,
  };
  return { home, events, seams, repo };
}
test('legacy issuer omission uses the stable configured generation without accepting a changed candidate', async () => {
  for (const nextIssuer of ['fixture-issuer', 'different-issuer', undefined]) {
    const f = fixture();
    fs.writeFileSync(path.join(f.home, '.config/dot-bridge/as-jwks.json'),
      JSON.stringify({ signing_kid: 'fixture-issuer' }), { mode: 0o600 });
    const probe = f.seams.probeService;
    f.seams.probeService = async home => {
      const value = await probe(home);
      return value.version === '0.7.0' ? { ...value, issuer_generation: nextIssuer } : value;
    };
    f.seams.rehearseMigration = async () => undefined;
    if (nextIssuer === 'fixture-issuer') {
      assert.equal((await updateService({ home: f.home }, f.seams)).outcome, 'updated');
      assert.ok(f.events.includes('stop'));
    } else {
      await assert.rejects(updateService({ home: f.home }, f.seams), /issuer key generation/);
      assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.repo);
    }
  }
});

test('legacy issuer omissions do not excuse an observed mismatch or unverified persisted config', async () => {
  for (const reported of ['different-issuer', undefined]) {
    const f = fixture();
    fs.writeFileSync(path.join(f.home, '.config/dot-bridge/as-jwks.json'),
      JSON.stringify(reported ? { signing_kid: 'fixture-issuer' } : {}), { mode: 0o600 });
    const probe = f.seams.probeService;
    f.seams.probeService = async home => ({ ...await probe(home), issuer_generation: reported });
    f.seams.rehearseMigration = async () => undefined;
    await assert.rejects(updateService({ home: f.home }, f.seams), { code: 'update_incompatible', reason: 'issuer' });
    assert.deepEqual(f.events, ['install']);
  }
});

test('legacy issuer omission does not permit changed config during rehearsal', async () => {
  const f = fixture();
  const issuerFile = path.join(f.home, '.config/dot-bridge/as-jwks.json');
  fs.writeFileSync(issuerFile, JSON.stringify({ signing_kid: 'fixture-issuer' }), { mode: 0o600 });
  f.seams.rehearseMigration = async () => {
    fs.writeFileSync(issuerFile, JSON.stringify({ signing_kid: 'different-issuer' }));
    return undefined;
  };
  await assert.rejects(updateService({ home: f.home }, f.seams), { code: 'update_incompatible', reason: 'config' });
  assert.deepEqual(f.events, ['install']);
});

test('the updater seals a modern bridge before stopping it and copying state', async () => {
  const f=fixture();
  const probe=f.seams.probeService;
  f.seams.probeService=async home=>({...await probe(home),restart_drain:true});
  const journal=path.join(f.home,'update-transaction.json');
  f.seams.sealServiceRestart=async home=>{
    assert.equal(home,f.home);
    assert.equal(JSON.parse(fs.readFileSync(journal,'utf8')).phase,'prepared');
    assert.equal(fs.existsSync(path.join(home,'update-backup','snapshot')),false);
    f.events.push('sealed');
  };
  assert.equal((await updateService({home:f.home},f.seams)).outcome,'updated');
  assert.deepEqual(f.events.slice(0,3),['install','sealed','stop']);
});
test('a failed restart drain keeps the running service and its selection', async () => {
  const f=fixture();
  const probe=f.seams.probeService;
  f.seams.probeService=async home=>({...await probe(home),restart_drain:true});
  f.seams.sealServiceRestart=async()=>{throw new Error('fixture seal failure');};
  await assert.rejects(updateService({home:f.home},f.seams),/fixture seal failure/);
  assert.deepEqual(f.events,['install']);
  assert.equal(fs.realpathSync(path.join(f.home,'current')),f.repo);
  assert.equal(fs.existsSync(path.join(f.home,'update-transaction.json')),false);
});
function interruptedSwitch(f, { config = 'present', receiptCommitted = false } = {}) {
  const candidate = path.join(f.home, 'versions', '0.7.0', 'node_modules', '@tnunamak', 'dalan');
  fs.mkdirSync(candidate, { recursive: true }); fs.writeFileSync(path.join(candidate, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: '0.7.0' }));
  const receiptFile = path.join(f.home, '.config', 'dot-bridge', 'service-install.json');
  const oldReceipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
  const txDir = path.join(f.home, 'update-backup'), snapshot = path.join(txDir, 'snapshot');
  // The updater makes this folder private, and automatic recovery refuses a backup folder that is not.
  fs.mkdirSync(snapshot, { recursive: true, mode: 0o700 }); fs.chmodSync(txDir, 0o700); fs.cpSync(path.join(f.home, '.config'), path.join(snapshot, '.config'), { recursive: true });
  fs.writeFileSync(path.join(snapshot, '.snapshot-complete.json'), JSON.stringify(snapshotMarker(snapshot, { '.config': true, '.local': false })));
  if (receiptCommitted) fs.writeFileSync(receiptFile, JSON.stringify({ ...oldReceipt, repo: candidate, version: '0.7.0' }), { mode: 0o600 });
  if (config === 'missing') fs.rmSync(path.join(f.home, '.config'), { recursive: true, force: true });
  if (config === 'partial') {
    fs.rmSync(path.join(f.home, '.config'), { recursive: true, force: true });
    fs.mkdirSync(path.join(f.home, '.config'), { recursive: true });
    fs.writeFileSync(path.join(f.home, '.config', 'partial'), 'interrupted restore');
  }
  fs.unlinkSync(path.join(f.home, 'current')); fs.symlinkSync(path.relative(f.home, candidate), path.join(f.home, 'current'));
  fs.writeFileSync(path.join(f.home, 'update-transaction.json'), JSON.stringify({ home: f.home, oldRepo: f.repo, candidate, snapshot, unitFile: path.join(f.home, 'units', 'dalan-unit.service'), oldUnit: `WorkingDirectory=${f.repo}\nExecStart=${process.execPath} ${f.repo}/src/server.mjs\n`, oldCatalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] }, oldVersion: '0.6.0', oldReceipt, phase: 'switched' }), { mode: 0o600 });
  return { candidate, oldReceipt };
}

async function testCommittedRecoveryCleanupFailure() {
  const arm = (f) => {
    const { candidate } = interruptedSwitch(f);
    const marker = path.join(f.home, 'update-transaction.json');
    const journal = JSON.parse(fs.readFileSync(marker, 'utf8'));
    fs.writeFileSync(marker, JSON.stringify({ ...journal, phase: 'committed' }));
    return { candidate, marker, backup: path.join(f.home, 'update-backup') };
  };
  for (const mode of ['manual', 'update', 'managed-start']) {
    const f = fixture();
    const { candidate, marker, backup } = arm(f);
    const originalRm = fs.rmSync;
    fs.rmSync = (target, options) => {
      if (target === backup) throw new Error('fixture cleanup detail');
      return originalRm(target, options);
    };
    // The cleanup decision is journaled before the fallback is removed. A failed removal is
    // surfaced, keeps the confirmed journal, and never rolls back the selected release.
    try {
      if (mode === 'managed-start') {
        const warnings = [];
        const result = await serviceMain(['recover', '--home', f.home, '--quiet'], {err: message => warnings.push(message)});
        assert.equal(result.outcome, 'recovered', 'the managed pre-start condition must admit the selected release');
        assert.match(result.cleanup_warning, /fallback cleanup.*later start/i);
        assert.deepEqual(warnings, [result.cleanup_warning]);
        assert.doesNotMatch(warnings[0], /fixture cleanup detail/);
      } else {
        await assert.rejects(async () => mode === 'update'
          ? await updateService({ home: f.home }, f.seams)
          : recoverService({ home: f.home }), /fixture cleanup detail/);
      }
      assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).cleanup_confirmed, true);
      assert.equal(fs.realpathSync(path.join(f.home, 'current')), candidate);
      assert.equal(fs.existsSync(backup), true);
      assert.deepEqual(f.events, []);
    } finally { fs.rmSync = originalRm; }
    // The next start finishes the cleanup without restoring anything.
    assert.equal(recoverService({ home: f.home, automatic: mode === 'managed-start' }).outcome, 'recovered');
    assert.equal(fs.existsSync(marker), false);
    assert.equal(fs.existsSync(backup), false);
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), candidate);
    assert.deepEqual(f.events, []);
  }
}

function testReplaceTree() {
  const home = fs.mkdtempSync(path.join(tmp, 'restore-tree-'));
  const src = path.join(home, 'source'), dst = path.join(home, 'destination');
  const staging = dst + '.restore-' + process.pid;
  fs.mkdirSync(src); fs.mkdirSync(dst);
  fs.writeFileSync(path.join(src, 'a.txt'), 'new');
  fs.writeFileSync(path.join(src, 'b.txt'), 'second');
  fs.writeFileSync(path.join(dst, 'a.txt'), 'old');
  fs.writeFileSync(path.join(dst, 'old-only.txt'), 'keep until copied');
  for (const code of ['ENOSPC', 'EIO']) {
    const failure = Object.assign(new Error('synthetic copy failure'), { code });
    let calls = 0;
    assert.throws(() => replaceTree(src, dst, { copy: (from, to) => {
      calls++;
      assert.equal(from, src); assert.equal(to, staging);
      fs.mkdirSync(to);
      fs.copyFileSync(path.join(from, 'a.txt'), path.join(to, 'a.txt'));
      assert.equal(fs.readFileSync(path.join(to, 'a.txt'), 'utf8'), 'new');
      throw failure;
    } }), error => error === failure);
    assert.equal(calls, 1);
    assert.equal(fs.readFileSync(path.join(dst, 'a.txt'), 'utf8'), 'old');
    assert.equal(fs.readFileSync(path.join(dst, 'old-only.txt'), 'utf8'), 'keep until copied');
    assert.equal(fs.existsSync(staging), false);
  }
  const rename=fs.renameSync;
  const failure=new Error('synthetic restore activation failure');
  fs.renameSync=(from,to)=>{if(from===staging&&to===dst) throw failure; return rename(from,to);};
  try { assert.throws(()=>replaceTree(src,dst),{code:'restore_recovery_required'}); }
  finally { fs.renameSync=rename; }
  assert.equal(fs.existsSync(dst),false);
  assert.equal(fs.readFileSync(path.join(staging,'a.txt'),'utf8'),'new');
  const aside=fs.readdirSync(home).find(name=>name.startsWith('destination.previous-'));
  assert.equal(fs.readFileSync(path.join(home,aside,'a.txt'),'utf8'),'old');
  assert.throws(()=>replaceTree(src,dst),{code:'restore_recovery_required'});
  const clean=path.join(home,'clean-destination');
  replaceTree(src, clean);
  assert.deepEqual(fs.readdirSync(clean).sort(), ['a.txt', 'b.txt']);
  assert.equal(fs.readFileSync(path.join(clean, 'a.txt'), 'utf8'), 'new');
  assert.equal(fs.existsSync(clean+'.restore-'+process.pid), false);
  assert.equal(fs.readFileSync(path.join(src, 'a.txt'), 'utf8'), 'new');
  replaceTree(path.join(home, 'absent'), clean, { copy: () => assert.fail('missing source must not copy') });
  assert.equal(fs.existsSync(clean), false);

}

try {
  testReplaceTree();
  {
    const f = fixture(), file = path.join(f.home, 'update-result.json');
    const status = () => serviceStatus({ home: f.home }).last_result;
    assert.equal(status(), null, 'only an absent result means no update attempt');
    for (const text of ['fixture-non-json', '7', 'null', '[]', '{"outcome":7}', '{"outcome":"fixture-unknown","message":"fixture-private"}']) {
      fs.writeFileSync(file, text);
      assert.deepEqual(status(), { status: 'unavailable', reason: 'malformed' });
    }
    fs.rmSync(file);
    fs.mkdirSync(file);
    assert.deepEqual(status(), { status: 'unavailable', reason: 'unreadable' });
    fs.rmdirSync(file);
    const result = { outcome: 'updated', timestamp: '2026-11-28T00:00:00.000Z' };
    fs.writeFileSync(file, JSON.stringify(result));
    assert.deepEqual(status(), result);
    const retained = {
      outcome: 'updated', version: '0.7.0', previous_version: '0.6.0', cleanup_warning: 'fixture cleanup warning',
      adopted_legacy_server: true, connector_refresh_required: false, current_version: '0.7.0', latest_version: '0.8.0',
      candidate_version: '0.8.0', failed_version: '0.9.0', message: 'fixture message', error: 'fixture error',
      timestamp: '2026-11-28T00:00:00.000Z',
    };
    fs.writeFileSync(file, JSON.stringify({ ...retained, note: 'not a public result field', status: 'foreign' }));
    assert.deepEqual(status(), retained, 'service status retains all known fields and drops unknown keys');
  }
  {
    const f = fixture(); const r = await updateService({ home: f.home, check: true }, f.seams);
    assert.equal(r.outcome, 'update_available'); assert.deepEqual(f.events, []);
  }
  for (const version of [undefined, null, 42, '', '9007199254740992.0.0']) {
    const f = fixture();
    fs.writeFileSync(path.join(f.repo, 'package.json'), JSON.stringify({ version }));
    await assert.rejects(updateService({ home: f.home, check: true }, f.seams), error => {
      assert(!(error instanceof TypeError), `version ${String(version)} must not produce a TypeError`);
      assert.equal(error.message, 'installed service version is not a stable semantic version');
      return true;
    });
    assert.equal(serviceStatus({ home: f.home }).last_result?.phase, 'check_release');
    assert.deepEqual(f.events, []);
  }
  {
    const f = fixture({ latestRelease: async () => ({ ...release, version: '0.6.0' }),
      probeService: async () => assert.fail('an up-to-date check need not contact the service'),
      probeCandidate: async () => assert.fail('an up-to-date check has no candidate'),
      sealServiceRestart: async () => assert.fail('an up-to-date check must not request a drain'),
    });
    const receipt = path.join(f.home, '.config', 'dot-bridge', 'service-install.json');
    const before = fs.readFileSync(receipt,'utf8');
    const r = await updateService({ home: f.home }, f.seams);
    assert.equal(r.outcome, 'up_to_date'); assert.deepEqual(f.events, []);
    assert.equal(serviceStatus({home:f.home}).auto_update,true);
    assert.equal(fs.readFileSync(receipt,'utf8'),before,'a scheduled no-op does not change enrollment');
    assert.equal(fs.realpathSync(path.join(f.home,'current')),f.repo);
    assert.equal(fs.existsSync(path.join(f.home,'update-transaction.json')),false);
  }
  {
    let guardAtRestart = false;
    const f = fixture({ controlService: async (_receipt, action) => { if (action === 'restart') guardAtRestart = fs.existsSync(path.join(f.home, '.config', 'dot-bridge', 'service-catalog.json')); f.events.push(action); } });
    const r = await updateService({ home: f.home }, f.seams);
    assert.equal(r.outcome, 'updated'); assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(path.join(f.home, 'versions', '0.7.0', 'node_modules', '@tnunamak', 'dalan')));
    assert.equal(serviceStatus({ home: f.home }).version, '0.7.0');
    assert.equal(guardAtRestart, true);
    assert.equal(fs.existsSync(path.join(f.home, '.config', 'dot-bridge', 'service-catalog.json')), false);
  }
  {
    const f = fixture();
    for (const v of ['0.1.0', '0.2.0', '0.3.0', '0.4.0', '0.5.0']) fs.mkdirSync(path.join(f.home, 'versions', v), { recursive: true });
    await updateService({ home: f.home }, f.seams);
    const kept = fs.readdirSync(path.join(f.home, 'versions')).sort();
    assert.ok(kept.includes('0.6.0') && kept.includes('0.7.0')); assert.ok(kept.length <= 3);
  }
  {
    const changed = { codex: [{ name: 'different', inputSchema: { type: 'object' } }] };
    const f = fixture({ probeCandidate: async () => ({ version: '0.7.0', catalogs: changed }) });
    const versions = path.join(f.home, 'versions');
    const oldVersionDir = path.join(versions, '0.6.0');
    const liveVersionDir = path.join(versions, '0.6.0-devbuild');
    fs.renameSync(oldVersionDir, liveVersionDir);
    const liveRepo = path.join(liveVersionDir, 'node_modules', '@tnunamak', 'dalan');
    fs.unlinkSync(path.join(f.home, 'current'));
    fs.symlinkSync(path.relative(f.home, liveRepo), path.join(f.home, 'current'));
    const receiptPath = path.join(f.home, '.config', 'dot-bridge', 'service-install.json');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    receipt.repo = liveRepo;
    fs.writeFileSync(receiptPath, JSON.stringify(receipt));
    for (const v of ['0.8.0', '0.9.0']) fs.mkdirSync(path.join(versions, v), { recursive: true });
    const result = await updateService({ home: f.home }, f.seams);
    assert.equal(result.outcome, 'connector_refresh_required');
    assert.equal(fs.existsSync(liveVersionDir), true, 'pruning retains the directory containing current and receipt.repo');
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(liveRepo));
    assert.equal(fs.realpathSync(receipt.repo), fs.realpathSync(liveRepo));
  }
  {
    const f = fixture({ pruneVersions: () => { throw new Error('prune denied'); } });
    const r = await updateService({ home: f.home }, f.seams);
    assert.equal(r.outcome, 'updated'); assert.equal(r.cleanup_warning, 'version pruning failed');
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(path.join(f.home, 'versions', '0.7.0', 'node_modules', '@tnunamak', 'dalan')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, '.config', 'dot-bridge', 'service-install.json'), 'utf8')).version, '0.7.0');
  }
  {
    const f = fixture(), releaseLock = acquireUpdateLock(f.home);
    try { await assert.rejects(updateService({ home: f.home }, f.seams), /already running/); } finally { releaseLock(); }
  }
  {
    const f = fixture();
    const { candidate } = interruptedSwitch(f, { receiptCommitted: true });
    await updateService({ home: f.home }, { ...f.seams, latestRelease: async () => ({ ...release, version: '0.6.0' }) });
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(f.repo));
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, '.config', 'dot-bridge', 'service-install.json'), 'utf8')).version, undefined);
    assert.equal(fs.existsSync(path.join(f.home, '.config', 'dot-bridge', 'service-catalog.json')), false);
    assert.deepEqual(f.events.slice(0, 3), ['stop', 'daemon-reload', 'restart']);
    assert.notEqual(candidate, fs.realpathSync(path.join(f.home, 'current')));
  }
  {
    // Updater killed after the pin was written: a plain service start must recover with no control seam.
    const pin = home => path.join(home, '.config', 'dot-bridge', 'service-catalog.json');
    const killed = () => {
      const f = fixture(); const { candidate } = interruptedSwitch(f);
      fs.writeFileSync(pin(f.home), JSON.stringify({ version: '0.7.0', catalogs: {} }));
      fs.writeFileSync(path.join(f.home, '.config', 'dot-bridge', 'junk'), 'candidate state');
      return { f, candidate };
    };
    const assertRecovered = f => {
      assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(f.repo));
      assert.equal(fs.existsSync(pin(f.home)), false); assert.equal(fs.existsSync(path.join(f.home, '.config', 'dot-bridge', 'junk')), false);
      assert.equal(fs.existsSync(path.join(f.home, 'update-transaction.json')), false);
      assert.equal(fs.existsSync(path.join(f.home, 'update-backup')), false);
      assert.ok(fs.existsSync(path.join(f.home, '.config', 'dot-bridge', 'workers.json')));
    };
    { const { f } = killed(); assert.deepEqual(recoverService({ home: f.home }), { outcome: 'recovered' }); assertRecovered(f); assert.deepEqual(f.events, []);
      assert.deepEqual(recoverService({ home: f.home }), { outcome: 'nothing_pending' }); }
    { const { f, candidate } = killed(), lock = acquireUpdateLock(f.home);
      try { assert.deepEqual(recoverService({ home: f.home }), { outcome: 'update_running' }); } finally { lock(); }
      assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(candidate));
      assert.ok(fs.existsSync(pin(f.home))); assert.ok(fs.existsSync(path.join(f.home, 'update-transaction.json'))); }
    { const f = fixture(); assert.deepEqual(recoverService({ home: f.home }), { outcome: 'nothing_pending' }); }
    { const { f } = killed();
      const run = spawnSync(process.execPath, [path.resolve('bin/dalan.mjs'), 'service', 'recover', '--home', f.home, '--quiet'], { encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr); assert.equal(run.stdout, ''); assertRecovered(f); }
  }
  {
    const f = fixture(); await updateService({ home: f.home }, f.seams);
    const unit = fs.readFileSync(path.join(f.home, 'units', 'dalan-unit.service'), 'utf8');
    const pre = unit.split('\n').filter(l => l.startsWith('ExecCondition='));
    assert.deepEqual(pre, [`ExecCondition=${process.execPath} ${path.join(f.home, 'current')}/bin/dalan.mjs service recover --home ${f.home} --quiet`]);
  }
  for (const configState of ['missing', 'partial']) {
    const f = fixture();
    const { candidate, oldReceipt } = interruptedSwitch(f, { config: configState });
    const controlReceipts = [];
    const seams = { ...f.seams, latestRelease: async () => ({ ...release, version: '0.6.0' }), controlService: async (r, action) => { controlReceipts.push(r); f.events.push(action); } };
    await updateService({ home: f.home }, seams);
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(f.repo));
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, '.config', 'dot-bridge', 'service-install.json'), 'utf8')).home, f.home);
    assert.deepEqual(f.events.slice(0, 3), ['stop', 'daemon-reload', 'restart']);
    assert.ok(controlReceipts.every(r => r.repo === oldReceipt.repo));
    assert.notEqual(candidate, fs.realpathSync(path.join(f.home, 'current')));
  }
  {
    const f = fixture();
    const { candidate } = interruptedSwitch(f);
    fs.rmSync(path.join(f.home, 'update-backup', 'snapshot', '.snapshot-complete.json'));
    fs.writeFileSync(path.join(f.home, '.config', 'dot-bridge', 'keep'), 'important');
    await assert.rejects(updateService({ home: f.home }, f.seams), /snapshot is missing or incomplete/);
    assert.equal(fs.readFileSync(path.join(f.home, '.config', 'dot-bridge', 'keep'), 'utf8'), 'important');
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(candidate));
    assert.deepEqual(f.events, []);
  }
  {
    const f = fixture({ probeCandidate: async () => { throw new Error('selfcheck'); } });
    await assert.rejects(updateService({ home: f.home }, f.seams), /selfcheck/);
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(f.repo)); assert.ok(!f.events.includes('stop'));
  }
  {
    const changed = { codex: [{ name: 'new-tool' }] };
    const f = fixture({ probeService: async home => ({ enable_workspace: false, version: JSON.parse(fs.readFileSync(path.join(fs.realpathSync(path.join(home, 'current')), 'package.json'), 'utf8')).version, catalogs: fs.realpathSync(path.join(home, 'current')).includes('0.7.0') ? changed : { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } }), probeCandidate: async () => ({ version: '0.7.0', catalogs: changed }) });
    const r = await updateService({ home: f.home }, f.seams);
    assert.equal(r.outcome, 'connector_refresh_required'); assert.ok(!f.events.includes('stop'));
  }
  {
    const original = [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }];
    const changed = [{ name: 'ping', inputSchema: { type: 'object', properties: { request_id: { type: 'string' } }, required: ['request_id'] } }];
    const f = fixture({
      probeService: async () => ({ enable_workspace: false, version: '0.6.0', catalogs: { codex: original, muse: original } }),
      probeCandidate: async () => ({ version: '0.7.0', catalogs: { codex: original, muse: changed } }),
    });
    // A worker added after install is absent from the receipt but still must be checked.
    fs.writeFileSync(path.join(f.home, '.config/dot-bridge/workers.json'), JSON.stringify({ workers: { codex: { repos: [] }, muse: { repos: [] } } }));
    const result = await updateService({ home: f.home }, f.seams);
    assert.equal(result.outcome, 'connector_refresh_required');
    assert(!f.events.includes('stop'), 'a schema change confined to the last configured worker must not switch');
  }
  {
    const changed = { codex: [{ name: 'new-tool' }] };
    const f = fixture({ probeService: async home => ({ enable_workspace: false, version: JSON.parse(fs.readFileSync(path.join(fs.realpathSync(path.join(home, 'current')), 'package.json'), 'utf8')).version, catalogs: fs.realpathSync(path.join(home, 'current')).includes('0.7.0') ? changed : { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } }), probeCandidate: async () => ({ version: '0.7.0', catalogs: changed }) });
    const r = await updateService({ home: f.home, yes: true }, f.seams);
    assert.equal(r.outcome, 'updated');
  }
  {
    const f = fixture({ controlService: async (_receipt, action) => { f.events.push(action); if (action === 'restart') throw new Error('restart failed'); } });
    await assert.rejects(updateService({ home: f.home, yes: true }, f.seams), /restart failed/);
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(f.repo));
    assert.equal(fs.existsSync(path.join(f.home, '.config', 'dot-bridge', 'service-catalog.json')), false);
  }
  {
    let candidateHealthAttempts = 0;
    const timeouts = [];
    const f = fixture({ probeService: async (home, receipt, options) => {
      if (options?.timeout !== undefined) timeouts.push(options.timeout);
      const version = JSON.parse(fs.readFileSync(path.join(receipt.repo, 'package.json'), 'utf8')).version;
      if (version === '0.7.0') { candidateHealthAttempts++; throw new Error('candidate admin unavailable'); }
      return { enable_workspace: false, version: '0.6.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } };
    } });
    await assert.rejects(updateService({ home: f.home, yes: true }, { ...f.seams, healthTimeoutMs: 80 }), /candidate admin unavailable/);
    assert.ok(candidateHealthAttempts <= 3, `candidate health retried ${candidateHealthAttempts} times`);
    // The two checks of the running service before the switch wait LIVE_PROBE_TIMEOUT_MS; each health-check attempt after it waits at most 1 s.
    assert.deepEqual(timeouts.slice(0, 2), [LIVE_PROBE_TIMEOUT_MS, LIVE_PROBE_TIMEOUT_MS]);
    const health = timeouts.slice(2);
    assert.ok(health.length > 0 && health.every(timeout => timeout > 0 && timeout <= 1000));
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(f.repo));
  }
  {
    let stopped = false;
    const f = fixture({ controlService: async (_receipt, action) => { f.events.push(action); if (action === 'stop' && !stopped) { stopped = true; throw new Error('stop failed'); } } });
    await assert.rejects(updateService({ home: f.home }, f.seams), /stop failed/);
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(f.repo));
    assert.ok(f.events.includes('restart'));
  }
  {
    let candidateChecks = 0;
    const f = fixture({
      controlService: async (_receipt, action) => { f.events.push(action); if (action === 'stop') fs.writeFileSync(path.join(f.home, '.config', 'dot-bridge', 'workers.json'), JSON.stringify({ workers: { codex: { repos: ['changed'] } } }), { mode: 0o600 }); },
      probeCandidate: async () => { candidateChecks++; return { version: '0.7.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } }; },
    });
    await assert.rejects(updateService({ home: f.home }, f.seams), /configuration changed while stopping/);
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(f.repo));
    assert.equal(candidateChecks, 1);
  }
  {
    let probes = 0;
    const f = fixture({
      probeService: async home => { if (++probes >= 3) throw new Error('old service unhealthy'); return { enable_workspace: false, version: JSON.parse(fs.readFileSync(path.join(fs.realpathSync(path.join(home, 'current')), 'package.json'), 'utf8')).version, catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } }; },
      controlService: async (_receipt, action) => { f.events.push(action); if (action === 'restart' && f.events.filter(x => x === 'restart').length === 1) throw new Error('candidate restart failed'); },
    });
    await assert.rejects(updateService({ home: f.home, yes: true }, { ...f.seams, healthTimeoutMs: 100 }), /rollback failed: service health check timed out.*old service unhealthy/);
    const failed = JSON.parse(fs.readFileSync(path.join(f.home, 'update-result.json'), 'utf8'));
    assert.equal(failed.outcome, 'rollback_failed');
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, 'update-failed.json'), 'utf8')).outcome, 'rollback_failed');
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(f.repo));
  }
  {
    const f = fixture();
    const marker = path.join(f.home, '.config', 'dot-bridge', 'mutable');
    fs.writeFileSync(marker, 'old');
    const rename = fs.renameSync;
    fs.renameSync = function(source, destination) {
      if (destination === path.join(f.home, 'update-transaction.json') && fs.existsSync(source) && JSON.parse(fs.readFileSync(source, 'utf8')).phase === 'committed') {
        throw new Error('committed journal rename failed');
      }
      return rename.call(fs, source, destination);
    };
    try {
      const seams = { ...f.seams, probeService: async (_home, receipt) => {
        if (receipt.repo.includes('/0.7.0/')) fs.writeFileSync(marker, 'candidate mutation');
        return { enable_workspace: false, version: receipt.repo.includes('/0.7.0/') ? '0.7.0' : '0.6.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } };
      } };
      await assert.rejects(updateService({ home: f.home }, seams), /committed journal rename failed/);
    } finally { fs.renameSync = rename; }
    assert.equal(fs.readFileSync(marker, 'utf8'), 'old');
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(f.repo));
  }
  {
    const f = fixture();
    const marker = path.join(f.home, '.config', 'dot-bridge', 'mutable'); fs.writeFileSync(marker, 'old');
    const rename = fs.renameSync;
    fs.renameSync = function(source, destination) {
      if (destination === path.join(f.home, 'update-transaction.json') && fs.existsSync(source) && JSON.parse(fs.readFileSync(source, 'utf8')).phase === 'committed') {
        rename.call(fs, source, destination);
        throw new Error('committed journal directory sync failed');
      }
      return rename.call(fs, source, destination);
    };
    let result;
    try {
      const seams = { ...f.seams, probeService: async (_home, receipt) => {
        if (receipt.repo.includes('/0.7.0/')) fs.writeFileSync(marker, 'candidate mutation');
        return { enable_workspace: false, version: receipt.repo.includes('/0.7.0/') ? '0.7.0' : '0.6.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } };
      } };
      result = await updateService({ home: f.home }, seams);
    } finally { fs.renameSync = rename; }
    assert.equal(result.outcome, 'commit_uncertain'); assert.match(result.cleanup_warning, /durability check failed/);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'candidate mutation');
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(path.join(f.home, 'versions', '0.7.0', 'node_modules', '@tnunamak', 'dalan')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, 'update-transaction.json'), 'utf8')).phase, 'committed');
    assert.ok(fs.existsSync(path.join(f.home, 'update-backup', 'snapshot', '.snapshot-complete.json')));
  }
  {
    const f = fixture();
    const marker = path.join(f.home, '.config', 'dot-bridge', 'mutable'); fs.writeFileSync(marker, 'old');
    const rename = fs.renameSync;
    fs.renameSync = function(source, destination) {
      if (destination === path.join(f.home, 'update-transaction.json') && fs.existsSync(source) && JSON.parse(fs.readFileSync(source, 'utf8')).phase === 'committed') {
        fs.writeFileSync(destination, '{ambiguous journal');
        throw new Error('committed journal visibility is ambiguous');
      }
      return rename.call(fs, source, destination);
    };
    try {
      const seams = { ...f.seams, probeService: async (_home, receipt) => {
        if (receipt.repo.includes('/0.7.0/')) fs.writeFileSync(marker, 'candidate mutation');
        return { enable_workspace: false, version: receipt.repo.includes('/0.7.0/') ? '0.7.0' : '0.6.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } };
      } };
      await assert.rejects(updateService({ home: f.home }, seams), /commit state is uncertain/);
    } finally { fs.renameSync = rename; }
    const uncertain = JSON.parse(fs.readFileSync(path.join(f.home, 'update-result.json'), 'utf8'));
    assert.equal(uncertain.outcome, 'commit_uncertain');
    assert.equal(uncertain.phase, 'commit');
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, 'update-failed.json'), 'utf8')).outcome, 'commit_uncertain');
    assert.equal(f.events.filter(action => action === 'stop').length, 1, 'no rollback stop was attempted');
    assert.equal(fs.readFileSync(marker, 'utf8'), 'candidate mutation');
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(path.join(f.home, 'versions', '0.7.0', 'node_modules', '@tnunamak', 'dalan')));
    assert.ok(fs.existsSync(path.join(f.home, 'update-backup', 'snapshot', '.snapshot-complete.json')));
  }
  {
    // P2: a rolled-back release is not retried by later runs unless retry is explicit.
    const failOnce = f => { let armed = true; return async (_r, action) => { if (action === 'daemon-reload' && armed) { armed = false; throw new Error('reload failed'); } f.events.push(action); }; };
    const f = fixture(); f.seams.controlService = failOnce(f); f.seams.healthTimeoutMs = 200;
    await assert.rejects(updateService({ home: f.home }, f.seams), /reload failed/);
    assert.equal(serviceStatus({ home: f.home }).failed_release, '0.7.0');
    f.events.length = 0;
    const skipped = await updateService({ home: f.home }, f.seams);
    assert.equal(skipped.outcome, 'skipped_failed_release'); assert.equal(skipped.failed_version, '0.7.0');
    assert.equal(skipped.current_version, '0.6.0'); assert.equal(skipped.latest_version, '0.7.0');
    assert.deepEqual(f.events, []);
    assert.equal(serviceStatus({ home: f.home }).failed_release, '0.7.0');
    const retried = await updateService({ home: f.home, retry: true }, f.seams);
    assert.equal(retried.outcome, 'updated'); assert.ok(f.events.includes('install'));
    assert.equal(serviceStatus({ home: f.home }).failed_release, null);
    assert.equal(fs.existsSync(path.join(f.home, 'update-failed.json')), false);
  }
  {
    const f = fixture(), linkedHome = f.home + '-linked';
    fs.symlinkSync(f.home, linkedHome, 'dir');
    const marker = path.join(f.home, 'update-failed.json');
    fs.writeFileSync(marker, JSON.stringify({ version: release.version, integrity: release.dist.integrity, outcome: 'rolled_back' }));
    assert.equal(serviceStatus({ home: linkedHome }).failed_release, release.version);
    assert.equal((await updateService({ home: linkedHome, retry: true }, f.seams)).outcome, 'updated');
    assert.equal(serviceStatus({ home: linkedHome }).failed_release, null);
    assert.equal(serviceStatus({ home: f.home }).version, release.version);
    const receiptFile = path.join(f.home, '.config', 'dot-bridge', 'service-install.json');
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    receipt.repo = path.join(linkedHome, 'current');
    fs.writeFileSync(receiptFile, JSON.stringify(receipt));
    const stale = JSON.stringify({ version: release.version, integrity: release.dist.integrity, outcome: 'rolled_back' });
    fs.writeFileSync(marker, stale);
    assert.equal(serviceStatus({ home: linkedHome }).failed_release, null);
    assert.equal(fs.readFileSync(marker, 'utf8'), stale);
  }
  for (const warnDurability of [false, true]) {
    const f = fixture(), failedMarker = path.join(f.home, 'update-failed.json');
    fs.writeFileSync(failedMarker, JSON.stringify({ version: release.version, integrity: release.dist.integrity, outcome: 'rolled_back' }), { mode: 0o600 });
    const oldMarker = fs.readFileSync(failedMarker, 'utf8');
    const rm = fs.rmSync, rename = fs.renameSync;
    fs.rmSync = function (file, ...rest) {
      if (file === failedMarker) throw Object.assign(new Error('fixture marker removal failed'), { code: 'EIO' });
      return rm.call(fs, file, ...rest);
    };
    if (warnDurability) fs.renameSync = function (from, to) {
      if (to === path.join(f.home, 'update-transaction.json') && JSON.parse(fs.readFileSync(from, 'utf8')).phase === 'committed') {
        rename.call(fs, from, to);
        throw new Error('fixture committed journal durability check failed');
      }
      return rename.call(fs, from, to);
    };
    let result;
    try { result = await updateService({ home: f.home, retry: true }, f.seams); }
    finally { fs.rmSync = rm; fs.renameSync = rename; }
    assert.equal(result.outcome, warnDurability ? 'commit_uncertain' : 'updated');
    const status = serviceStatus({ home: f.home });
    assert.equal(status.version, release.version);
    assert.equal(status.failed_release, null, 'the active exact release is not failed');
    assert.match(status.last_result.cleanup_warning, /failed release marker cleanup failed/);
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), path.join(f.home, 'versions', release.version, 'node_modules', '@tnunamak', 'dalan'));
    assert.ok(fs.existsSync(failedMarker));
    assert.match(result.cleanup_warning ?? '', /failed release marker cleanup failed/);
    if (warnDurability) assert.match(result.cleanup_warning, /durability check failed/);
    assert.equal(fs.readFileSync(failedMarker, 'utf8'), oldMarker, 'status leaves the marker unchanged');
    const followUp = await updateService({ home: f.home }, f.seams);
    assert.equal(followUp.outcome, 'up_to_date');
    assert.equal(fs.readFileSync(failedMarker, 'utf8'), oldMarker, 'no-op update leaves the marker unchanged');

    // A same-version marker with different bytes is not the active release.
    fs.writeFileSync(failedMarker, JSON.stringify({ version: release.version, integrity: 'sha512-other' }));
    assert.equal(serviceStatus({ home: f.home }).failed_release, release.version);
  }
  for (const [label, next] of [['newer version', { version: '0.8.0', dist: { integrity: 'sha512-test' } }], ['different integrity', { dist: { integrity: 'sha512-other' } }]]) {
    const f = fixture(); let armed = true;
    f.seams.controlService = async (_r, action) => { if (action === 'daemon-reload' && armed) { armed = false; throw new Error('reload failed'); } f.events.push(action); };
    f.seams.healthTimeoutMs = 200;
    await assert.rejects(updateService({ home: f.home }, f.seams), /reload failed/);
    f.events.length = 0;
    const newer = { ...release, ...next };
    f.seams.latestRelease = async () => newer;
    f.seams.probeCandidate = async () => ({ version: newer.version, catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } });
    const r = await updateService({ home: f.home }, f.seams);
    assert.equal(r.outcome, 'updated', label); assert.ok(f.events.includes('install'), label);
    assert.equal(serviceStatus({ home: f.home }).failed_release, null, label);
  }
  // 0.6.0 and 0.6.1 wrote WorkingDirectory from a path that ended in a slash, and ExecStart from the same path through path.join (no double slash).
  for (const slash of ['', '/']) {
    // A 0.6.0/0.6.1 service has no `current` link, no receipt.repo/node/unit_dir, and its package lives outside the updater tree.
    // The first update must adopt it from the unit itself, keep the unit's node binary, and need no hand step.
    const f = fixture();
    const receiptFile = path.join(f.home, '.config', 'dot-bridge', 'service-install.json');
    const legacyReceipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    for (const key of ['repo', 'node', 'unit_dir']) delete legacyReceipt[key];
    fs.writeFileSync(receiptFile, JSON.stringify(legacyReceipt), { mode: 0o600 });
    const legacyRepo = path.join(tmp, 'global-prefix', 'lib', 'node_modules', '@tnunamak', 'dalan'); fs.mkdirSync(legacyRepo, { recursive: true });
    fs.writeFileSync(path.join(legacyRepo, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: '0.6.0' }));
    fs.unlinkSync(path.join(f.home, 'current'));
    const xdg = path.join(tmp, 'xdg'), unitDir = path.join(xdg, 'systemd', 'user'); fs.mkdirSync(unitDir, { recursive: true });
    const misoNode = '/opt/mise/installs/node/24.22.1/bin/node';
    const unitFile = path.join(unitDir, 'dalan-unit.service');
    fs.writeFileSync(unitFile, `[Service]\nWorkingDirectory=${legacyRepo}${slash}\nExecStart=${misoNode} ${path.join(legacyRepo, 'src/server.mjs')}\n`, { mode: 0o600 });
    let probedWith; const previousXdg = process.env.XDG_CONFIG_HOME; process.env.XDG_CONFIG_HOME = xdg;
    try {
      f.seams.probeService = async home => ({ enable_workspace: false, version: fs.existsSync(path.join(home, 'current')) && fs.realpathSync(path.join(home, 'current')).includes('0.7.0') ? '0.7.0' : '0.6.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } });
      f.seams.probeCandidate = async (_home, receipt) => { probedWith = receipt; return { version: '0.7.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } }; };
      const r = await updateService({ home: f.home }, f.seams);
      assert.equal(r.outcome, 'updated');
    } finally { if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg; }
    assert.equal(probedWith.node, misoNode, 'the candidate runs under the service node binary, not the updater node');
    const adopted = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    assert.equal(adopted.node, misoNode); assert.equal(adopted.unit_dir, unitDir);
    assert.ok(adopted.repo.includes(`${path.sep}0.7.0${path.sep}`));
    const unit = fs.readFileSync(unitFile, 'utf8');
    assert.ok(unit.includes(`ExecStart=${misoNode} ${path.join(f.home, 'current')}/src/server.mjs`), unit);
    assert.ok(fs.existsSync(legacyRepo), 'the original package stays until a later update succeeds');
  }
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }

test('committed recovery warns and admits managed start while snapshot removal is deferred', testCommittedRecoveryCleanupFailure);

// A candidate's elapsed startup budget must not depend on time of day.
async function candidateClockAdjustment(phase) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-probe-clock-'));
  const asDir=path.join(dir,'.config','dot-bridge');
  fs.mkdirSync(asDir,{recursive:true});
  fs.writeFileSync(path.join(asDir,'as.json'),JSON.stringify({public_url:'https://bridge.example.test'}));
  fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({version:'0.7.0'}));
  const realNow=Date.now;
  let jump=0,spawns=0,calls=0;
  const healthy={version:'0.7.0',catalogs:{dot:[]}};
  try {
    Date.now=()=>realNow()+jump;
    const result=await probeCandidate(dir,{},dir,{
      startupTimeoutMs:2000,guardTimeoutMs:2000,
      spawn() {
        const child=new EventEmitter();
        Object.assign(child,{pid:1,exitCode:null,signalCode:null,stdout:new EventEmitter(),stderr:new EventEmitter()});
        child.kill=signal=>{queueMicrotask(()=>{child.signalCode=signal;child.emit('close');});return true;};
        if (++spawns===1) {
          const close=()=>{child.stderr.emit('data',Buffer.from('service catalog guard mismatch'));child.exitCode=1;child.emit('close');};
          if (phase==='guard') {
            setImmediate(()=>{jump=3600_000;});
            setTimeout(close,75);
          } else queueMicrotask(close);
        }
        return child;
      },
      async probeService() {
        if (++calls===1 && phase==='startup') {jump=3600_000;throw new Error('transient');}
        return healthy;
      },
    });
    assert.deepEqual(result,healthy);
    assert.equal(calls,phase==='startup'?2:1);
    assert.equal(spawns,2);
  } finally {Date.now=realNow;fs.rmSync(dir,{recursive:true,force:true});}
}
await candidateClockAdjustment('startup');
await candidateClockAdjustment('guard');

after(() => fs.rmSync(tmp, {recursive:true,force:true}));

test('durable update errors and cleanup warnings omit helper diagnostics', async () => {
  const marker='fixture-private-helper-diagnostic';
  const check=fixture({latestRelease:async()=>{throw new Error(marker);}});
  await assert.rejects(updateService({home:check.home,check:true},check.seams), new RegExp(marker));
  const failure=JSON.parse(fs.readFileSync(path.join(check.home,'update-result.json'),'utf8'));
  assert.equal(failure.outcome,'failed');
  assert(!JSON.stringify(failure).includes(marker));
  assert.equal(failure.phase,'check_release');

  const update=fixture({installRelease:async()=>{throw new Error(marker);}});
  await assert.rejects(updateService({home:update.home},update.seams),new RegExp(marker));
  assert.equal(serviceStatus({home:update.home}).last_result.phase,'install');
  assert(!fs.readFileSync(path.join(update.home,'update-result.json'),'utf8').includes(marker));

  const cleanup=fixture({pruneVersions:()=>{throw new Error(marker);}});
  const result=await updateService({home:cleanup.home},cleanup.seams);
  assert.equal(result.cleanup_warning,'version pruning failed');
  assert(!fs.readFileSync(path.join(cleanup.home,'update-result.json'),'utf8').includes(marker));
});

test('a noncooperative candidate health probe cannot postpone rollback', async t => {
  const f=fixture();
  const healthy=f.seams.probeService;
  let probeReturned=false, guard;
  t.after(()=>clearTimeout(guard));
  f.seams.probeService=async (home,receipt,options)=>{
    if(!receipt.repo.includes('/0.7.0/')) return healthy(home,receipt,options);
    const result=await healthy(home,receipt,options);
    return new Promise(resolve=>{
      // Lets trunk finish and fail the assertion even though it ignores the health deadline.
      guard=setTimeout(()=>{probeReturned=true;resolve(result);},300);
    });
  };
  await assert.rejects(updateService({home:f.home}, {...f.seams,healthTimeoutMs:30}), /service health check timed out/);
  assert.equal(probeReturned,false);
  assert.equal(fs.realpathSync(path.join(f.home,'current')),f.repo);
  assert.equal(serviceStatus({home:f.home}).last_result.outcome,'rolled_back');
});

test('a new service that needs longer to answer is kept while one process stays up and time is left', async () => {
  const run = async ({ servicePid, answersAfter = 250, restartTook = 0 }) => {
    let clock = 0, first = null;
    const f = fixture();
    const healthy = f.seams.probeService;
    f.seams.probeService = async (home, receipt, options) => {
      if (receipt.repo.includes('/0.7.0/')) {
        first ??= performance.now();
        if (performance.now() - first < answersAfter) throw new Error('not answering yet');
      }
      return healthy(home, receipt, options);
    };
    const control = f.seams.controlService;
    f.seams.controlService = async (receipt, action) => { if (action === 'restart' && !clock) clock = restartTook; return control(receipt, action); };
    try { return (await updateService({ home: f.home }, { ...f.seams, now: () => clock, healthTimeoutMs: 100, slowStartMs: 2000, slowStartLookMs: 40, servicePid })).outcome; }
    catch (error) { assert.match(error.message, /service health check timed out after 100ms/); return serviceStatus({ home: f.home }).last_result.outcome; }
  };
  assert.equal(await run({ servicePid: async () => 4242 }), 'updated');
  assert.equal(await run({ servicePid: async () => null }), 'rolled_back', 'a stopped process gets no extra time');
  let next = 1;
  assert.equal(await run({ servicePid: async () => next++ }), 'rolled_back', 'a process that is started again and again gets no extra time');
  assert.equal(await run({ servicePid: async () => 4242, answersAfter: Infinity }), 'rolled_back', 'a service that never answers goes back, also when its process stays up');
  // Each look at the process takes 1.5 s of the 2.1 s, on a clock that is moved instead of waited for.
  const now = performance.now;
  let asked = 0, moved = 0;
  performance.now = () => now.call(performance) + moved;
  try { assert.equal(await run({ servicePid: async () => { asked++; moved += 1500; return 4242; }, answersAfter: Infinity }), 'rolled_back'); }
  finally { performance.now = now; }
  assert.equal(asked, 2, 'the time of the process looks counts: no look begins after the end');
  assert.equal(await run({ servicePid: undefined }), 'rolled_back', 'without a process to ask about, the window is as before');
  assert.equal(await run({ servicePid: async () => 4242, restartTook: updateModule.UPDATE_DEADLINE_MS - 60_000 }), 'rolled_back',
    'the time that going back needs is never used for waiting');
});

test('a service that answers after 60 seconds is inside the time that an update gives it', () => {
  // The test above runs the same steps in tenths of a second; these are the times that a real update uses.
  assert.ok(updateModule.SLOW_START_MS >= 90_000);
  assert.ok(updateModule.UPDATE_DEADLINE_MS > updateModule.SLOW_START_MS + 60_000, 'time is left to go back');
});

test('the process of the service is read from the service manager, and an unclear answer names none', async () => {
  const { servicePid } = await import('../src/service-update-runtime.mjs');
  const ask = (receipt, answer) => servicePid(receipt, { execFileSync: (command, args) => { assert.ok(args.at(-1).includes('fixture')); return answer(command); } });
  assert.equal(await ask({ unit: 'fixture-unit' }, () => 'MainPID=812\n'), 812);
  assert.equal(await ask({ unit: 'fixture-unit' }, () => 'MainPID=0\n'), null);
  assert.equal(await ask({ unit: 'fixture-unit', platform: 'darwin' }, () => '\tstate = running\n\tpid = 77\n'), 77);
  assert.equal(await ask({ unit: 'fixture-unit' }, () => { throw new Error('no service manager'); }), null);
});

test('a visible but non-durable commit has its own outcome', async t => {
  const f=fixture();
  const marker=path.join(f.home,'update-transaction.json');
  const rename=fs.renameSync.bind(fs);
  t.mock.method(fs,'renameSync',(from,to)=>{
    rename(from,to);
    if(to===marker&&JSON.parse(fs.readFileSync(to,'utf8')).phase==='committed') {
      throw new Error('fixture directory sync failed');
    }
  });
  const result=await updateService({home:f.home},f.seams);
  assert.equal(result.outcome,'commit_uncertain');
  assert.equal(serviceStatus({home:f.home}).last_result.outcome,'commit_uncertain');
  assert.equal(serviceStatus({home:f.home}).version,release.version);
  assert(fs.existsSync(path.join(f.home,'update-backup','snapshot')));
});

// fw-deploy-2 M-332: the staged catalog-change path removes old versions through the same seam as a commit.
test('a staged catalog change prunes versions through the pruneVersions seam', async () => {
  const calls=[];
  const f=fixture({pruneVersions:(...args)=>{calls.push(args);}});
  f.seams.probeCandidate=async()=>({version:'0.7.0',catalogs:{codex:[{name:'pong',inputSchema:{type:'object'}}]}});
  const r=await updateService({home:f.home},f.seams);
  assert.equal(r.outcome,'connector_refresh_required');
  assert.deepEqual(calls,[[fs.realpathSync(f.home),'0.6.0','0.7.0',f.repo]]);
});

// fw-deploy-2 M-023: the updater keeps its own deadline below the daily timer's limit, so the limit never falls after the switch.
const drainingFixture=()=>{
  const f=fixture();
  const probe=f.seams.probeService;
  f.seams.probeService=async(home,receipt,options)=>({...await probe(home,receipt,options),restart_drain:true});
  f.seams.sealServiceRestart=async()=>{f.events.push('sealed');};
  return f;
};
test('an update with an unknown unit limit keeps the shared deadline and refuses before the drain', async () => {
  assert.equal(typeof updateModule.UPDATE_DEADLINE_MS,'number','the updater has its own deadline');
  const f=drainingFixture();
  let t=1_000_000; f.seams.now=()=>t;
  f.seams.updateManager={platform:'linux',invocation:'unknown'};
  f.seams.rehearseMigration=async()=>{t+=updateModule.UPDATE_DEADLINE_MS-60_000;return null;};
  await assert.rejects(updateService({home:f.home},f.seams),/not enough time/);
  assert.deepEqual(f.events,['install'],'no seal, stop or restart');
  assert.equal(fs.realpathSync(path.join(f.home,'current')),f.repo);
  assert.equal(fs.existsSync(path.join(f.home,'update-transaction.json')),false);
  const status=serviceStatus({home:f.home});
  assert.equal(status.last_result.outcome,'update_deadline_reached');
  assert.match(status.last_result.message,/nothing was changed/i);
  assert.equal(status.failed_release,null,'a lack of time does not mark the release as failed');
});
test('a snapshot that eats the time left goes back to the old release instead of switching', async () => {
  assert.equal(typeof updateModule.UPDATE_DEADLINE_MS,'number','the updater has its own deadline');
  const f=drainingFixture();
  let t=1_000_000; const start=t; f.seams.now=()=>t;
  const control=f.seams.controlService;
  // The stop returns at once; the snapshot copy that follows is what takes the time. Model it as the clock moving on during the stop.
  f.seams.controlService=async(receipt,action)=>{ if(action==='stop'&&!f.events.includes('stop')) t=start+updateModule.UPDATE_DEADLINE_MS-1000; return control(receipt,action); };
  await assert.rejects(updateService({home:f.home},f.seams),/not enough time/);
  assert.deepEqual(f.events,['install','sealed','stop','stop','daemon-reload','restart']);
  assert.equal(fs.realpathSync(path.join(f.home,'current')),f.repo,'the old release stays selected');
  assert.equal(fs.existsSync(path.join(f.home,'update-transaction.json')),false);
  const status=serviceStatus({home:f.home});
  assert.equal(status.last_result.outcome,'update_deadline_reached');
  assert.equal(status.failed_release,null);
});

// fw-deploy-2 M-023 and M-162: a journal whose updater died (lock free) makes the server hand itself to recovery; a live updater's journal does not.
test('a pending update whose updater died is handed to recovery, and a live one is not', () => {
  const seen=[];
  const onAbandoned=(home,phase)=>seen.push(phase);
  const f=fixture(); interruptedSwitch(f);
  assert.equal(updateWindowOpen(f.home,{onAbandoned}),true);
  assert.deepEqual(seen,['switched'],'a switched journal with a free update lock is recovered');
  const live=fixture(); interruptedSwitch(live);
  const release=acquireUpdateLock(live.home);
  try { assert.equal(updateWindowOpen(live.home,{onAbandoned}),true); } finally { release(); }
  assert.deepEqual(seen,['switched'],'an updater that holds the lock is left alone');
  const sealed=fixture(); interruptedSwitch(sealed);
  const marker=path.join(sealed.home,'update-transaction.json');
  fs.writeFileSync(marker,JSON.stringify({...JSON.parse(fs.readFileSync(marker,'utf8')),phase:'prepared'}),{mode:0o600});
  assert.equal(updateWindowOpen(sealed.home,{onAbandoned}),false);
  assert.deepEqual(seen,['switched','prepared'],'a prepared journal left after a drain is recovered too');
  const bare=fixture();
  fs.writeFileSync(path.join(bare.home,'update-transaction.json'),JSON.stringify({home:bare.home,phase:'switched'}),{mode:0o600});
  assert.equal(updateWindowOpen(bare.home,{onAbandoned}),true);
  assert.deepEqual(seen,['switched','prepared'],'a journal recovery cannot act on stays held');
});
test('a recovery that already failed for this journal is not handed over again, so a persistent refusal is a held bridge and not a restart loop', () => {
  const seen=[]; let clock=1_000_000;
  const opts={onAbandoned:(home,phase)=>seen.push(phase),now:()=>clock};
  const f=fixture(); interruptedSwitch(f);
  assert.equal(updateWindowOpen(f.home,opts),true);
  assert.deepEqual(seen,['switched']);
  // The server starts again (a new process, so the probe clock is long past); recovery did not remove the journal.
  for (let start=0; start<3; start++) { clock+=60_000; assert.equal(updateWindowOpen(f.home,opts),true); }
  assert.deepEqual(seen,['switched'],'the same journal is handed over once');
  // A journal the updater writes again is a new transaction.
  const marker=path.join(f.home,'update-transaction.json');
  const journal=JSON.parse(fs.readFileSync(marker,'utf8'));
  fs.writeFileSync(marker,JSON.stringify({...journal,phase:'prepared'}),{mode:0o600});
  fs.utimesSync(marker,new Date(clock+1000),new Date(clock+1000));
  clock+=60_000; updateWindowOpen(f.home,opts);
  assert.deepEqual(seen,['switched','prepared']);
  // A recovery that completes removes the folder that holds the record.
  const g=fixture(); interruptedSwitch(g);
  updateWindowOpen(g.home,opts); assert.equal(recoverService({home:g.home}).outcome,'recovered');
  assert.equal(fs.existsSync(path.join(g.home,'update-backup')),false);
});
test('by default the server exits with an error so its service manager restarts it through recovery', () => {
  const f=fixture(); interruptedSwitch(f);
  const gate=new URL('../src/service-update-gate.mjs',import.meta.url).href;
  const run=spawnSync(process.execPath,['--input-type=module','-e',`const {updateWindowOpen}=await import(${JSON.stringify(gate)}); updateWindowOpen(${JSON.stringify(f.home)}); console.log('still running');`],{encoding:'utf8',timeout:20000});
  assert.equal(run.status,75,run.stdout+run.stderr);
  assert.doesNotMatch(run.stdout,/still running/);
  assert.match(run.stderr,/dalan service recover/);
});

// fw-deploy-2 M-163: status and readiness name a pending update journal and kept copies, with what to do.
test('service status and readiness report a pending update and kept copies with the remedy', () => {
  const clean=fixture();
  const none=serviceStatus({home:clean.home});
  assert.equal(none.pending_update,null); assert.deepEqual(none.kept_updates,[]);
  assert.equal(Object.hasOwn(readServiceReadiness(fs.realpathSync(clean.home)),'pending_update'),false);
  const f=fixture(); interruptedSwitch(f);
  let status=serviceStatus({home:f.home});
  assert.equal(status.pending_update?.phase,'switched');
  assert.equal(status.pending_update.updater_running,false);
  assert.equal(typeof status.pending_update.age_s,'number');
  assert.match(status.pending_update.remedy,/systemctl --user restart dalan-unit\.service/);
  const release=acquireUpdateLock(f.home);
  try { status=serviceStatus({home:f.home}); } finally { release(); }
  assert.equal(status.pending_update.updater_running,true);
  assert.match(status.pending_update.remedy,/running/);
  const kept=path.join(f.home,'update-backup.kept-20261214T213045-4242');
  fs.mkdirSync(path.join(kept,'update-backup','snapshot'),{recursive:true});
  // A kept copy now carries the closed update's own marker, and its custody is only confirmed with it.
  fs.writeFileSync(path.join(kept,'update-transaction.json'),JSON.stringify({phase:'switched'}),{mode:0o600});
  status=serviceStatus({home:f.home});
  assert.deepEqual(status.kept_updates.map(entry=>entry.path),[kept]);
  assert.match(status.kept_updates[0].remedy,/dalan service update[\s\S]*--archive/);
  const ready=readServiceReadiness(fs.realpathSync(f.home));
  assert.equal(ready.pending_update?.phase,'switched');
  assert.deepEqual(ready.kept_updates?.map(entry=>entry.path),[kept]);
  assert.match(formatServiceReadiness(ready),/update[\s\S]*stopped part way|pending update/i);
});

// fw-deploy-2 M-276: a receipt that names its home through a link still belongs to that home in every reader.
test('a receipt that records its home through a link is read as that home', () => {
  const f=fixture();
  const home=fs.realpathSync(f.home);
  const link=path.join(tmp,`link-${Math.random().toString(16).slice(2)}`);
  fs.symlinkSync(home,link);
  const file=path.join(home,'.config','dot-bridge','service-install.json');
  fs.writeFileSync(file,JSON.stringify({...JSON.parse(fs.readFileSync(file,'utf8')),home:link}),{mode:0o600});
  assert.equal(serviceStatus({home}).version,'0.6.0','update already accepts it');
  assert.notEqual(readServiceReadiness(home).reason,'installer-record-unusable');
  assert.equal(serviceRestartCommand(home,{platform:'linux'}),'systemctl --user restart dalan-unit.service');
});
test('an unsealed 0.9.89 snapshot is preserved for explicit owner recovery', () => {
  const legacy = f => fs.writeFileSync(path.join(f.home, 'update-backup', 'snapshot', '.snapshot-complete.json'), JSON.stringify({ complete: true, roots: { '.config': true, '.local': false } }));
  const f = fixture(); const {candidate} = interruptedSwitch(f); legacy(f);
  fs.writeFileSync(path.join(f.home, '.config', 'dot-bridge', 'junk'), 'candidate state');
  assert.throws(() => recoverService({ home: f.home }), /snapshot integrity is unverified/);
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(candidate));
  assert.equal(fs.existsSync(path.join(f.home, '.config', 'dot-bridge', 'junk')), true);
  assert.equal(fs.existsSync(path.join(f.home, 'update-transaction.json')), true);
  // A legacy marker whose roots disagree with the copy is also refused, and a current-format marker still needs its entries.
  const bad = fixture(); interruptedSwitch(bad);
  fs.writeFileSync(path.join(bad.home, 'update-backup', 'snapshot', '.snapshot-complete.json'), JSON.stringify({ complete: true, roots: { '.config': true, '.local': true } }));
  assert.throws(() => recoverService({ home: bad.home }), /snapshot integrity is unverified/);
  const half = fixture(); interruptedSwitch(half);
  fs.writeFileSync(path.join(half.home, 'update-backup', 'snapshot', '.snapshot-complete.json'), JSON.stringify({ complete: true, version: 1, roots: { '.config': true, '.local': false } }));
  assert.throws(() => recoverService({ home: half.home }), /integrity manifest/);
});
test('a switched journal without its complete saved copy stays held instead of restarting into a refusal', () => {
  const seen=[];
  const f=fixture(); interruptedSwitch(f);
  fs.rmSync(path.join(f.home,'update-backup','snapshot','.snapshot-complete.json'));
  assert.equal(updateWindowOpen(f.home,{onAbandoned:(home,phase)=>seen.push(phase)}),true);
  assert.deepEqual(seen,[]);
});

test('health window is capped at 270s and probe attempts may exceed 1s (M-205, M-235)', async () => {
  assert.equal(switchHealthWindow(30_000, { migration_ms: 120_030 }), MAX_SWITCH_HEALTH_WINDOW_MS);
  assert.equal(switchHealthWindow(60_000, { migration_ms: 120_000 }), MAX_SWITCH_HEALTH_WINDOW_MS);
  assert.equal(switchHealthWindow(30_000, { migration_ms: 10_000 }), 50_000);
  assert.ok(HEALTH_PROBE_ATTEMPT_TIMEOUT_MS > 1500);
  const f = fixture();
  const healthy = f.seams.probeService;
  f.seams.probeService = async (home, receipt, options) => {
    // A candidate answering in 1.5s: only an attempt allowed over 1s can ever see it healthy.
    if (receipt.repo.includes('/0.7.0/') && !(options?.timeout > 1000)) throw new Error('probe aborted at 1s');
    return healthy(home, receipt, options);
  };
  assert.equal((await updateService({ home: f.home, yes: true }, { ...f.seams, healthTimeoutMs: 5000 })).outcome, 'updated');
});

test('rewriteUnit preserves ExecStart arguments after server.mjs (M-275)', async () => {
  const f = fixture();
  const unitFile = path.join(f.home, 'units', 'dalan-unit.service');
  fs.writeFileSync(unitFile, `WorkingDirectory=${f.repo}\nExecStart=${process.execPath} ${f.repo}/src/server.mjs --inspect=9230\n`, { mode: 0o600 });
  assert.equal((await updateService({ home: f.home, yes: true }, f.seams)).outcome, 'updated');
  const unit = fs.readFileSync(unitFile, 'utf8');
  assert.ok(unit.includes(`ExecStart=${process.execPath} ${path.join(f.home, 'current')}/src/server.mjs --inspect=9230`), unit);
});

test('a refusal first seen by restoreFiles closes as forward repair, not rollback_failed', async () => {
  const f = fixture();
  let restarts = 0;
  f.seams.controlService = async (_receipt, action) => { f.events.push(action); if (action === 'restart' && ++restarts === 1) throw new Error('candidate restart failed'); };
  const journal = path.join(f.home, 'update-transaction.json');
  const rename = fs.renameSync;
  let corrupted = false;
  fs.renameSync = function(source, destination) {
    const result = rename.call(fs, source, destination);
    // The fence journal naming the old release is written after the last refusal check and before restoreFiles:
    // making the live database unreadable there is the race restoreFiles itself then refuses on.
    if (!corrupted && destination === journal) {
      try {
        const tx = JSON.parse(fs.readFileSync(destination, 'utf8'));
        if (tx.phase === 'switched' && tx.fence_release === '0.6.0') {
          corrupted = true;
          const db = path.join(f.home, '.local', 'share', 'dot-bridge', 'bridge.db');
          fs.mkdirSync(path.dirname(db), { recursive: true });
          fs.writeFileSync(db, 'not a database');
        }
      } catch { /* not a journal write */ }
    }
    return result;
  };
  let error;
  try { await updateService({ home: f.home, yes: true }, f.seams); } catch (e) { error = e; } finally { fs.renameSync = rename; }
  assert.equal(corrupted, true);
  assert.equal(error?.updateOutcome, 'rollback_unverified');
  assert.ok(error.kept && fs.existsSync(path.join(error.kept, 'update-backup', 'snapshot', '.snapshot-complete.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(error.kept, 'update-transaction.json'), 'utf8')).fence_release, '0.7.0');
  assert.equal(fs.existsSync(journal), false);
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(path.join(f.home, 'versions', '0.7.0', 'node_modules', '@tnunamak', 'dalan')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, '.config', 'dot-bridge', 'service-install.json'), 'utf8')).version, '0.7.0');
  assert.equal(f.events.at(-1), 'restart');
  const status = serviceStatus({ home: f.home });
  assert.equal(status.last_result.outcome, 'rollback_unverified');
  assert.equal(status.last_result.kept, error.kept);
});

test('startup restores the plugin on either side of an interrupted switch', async () => {
  for(const switched of [false,true]) {
    const f=fixture(), home=f.home, candidate=path.resolve(import.meta.dirname,'..');
    await configureRequesterPlugins({home,candidate,version:'0.6.0',account:home,action:'on'});
    const link=path.join(home,'requester-integrations/local/current'), old=fs.realpathSync(link);
    const plan=await prepareRequesterPlugins({home,candidate,version:'0.7.0'});
    interruptedSwitch(f);
    const journal=path.join(home,'update-transaction.json');
    fs.writeFileSync(journal,JSON.stringify({...JSON.parse(fs.readFileSync(journal)),requester_plugins:plan}));
    if(switched) {switchRequesterPlugins(home,plan);assert.notEqual(fs.realpathSync(link),old);}
    assert.equal(recoverService({home,automatic:true}).outcome,'recovered');
    assert.equal(fs.realpathSync(link),old);
    assert.equal(fs.realpathSync(path.join(home,'current')),f.repo);
  }
});

test('a plugin folder that others can write never blocks an update or the way back', async () => {
  const candidate=path.resolve(import.meta.dirname,'..');
  const updated=fixture();
  await configureRequesterPlugins({home:updated.home,candidate,version:'0.6.0',account:updated.home,action:'on'});
  const link=path.join(updated.home,'requester-integrations/local/current'), old=fs.realpathSync(link);
  fs.chmodSync(path.dirname(link),0o777);
  const r=await updateService({home:updated.home},updated.seams);
  assert.equal(r.outcome,'updated');
  assert.match(r.cleanup_warning,/plugin for Claude Code and Codex was not updated: .*not owner-controlled/);
  assert.equal(fs.realpathSync(link),old);

  const cut=fixture();
  await configureRequesterPlugins({home:cut.home,candidate,version:'0.6.0',account:cut.home,action:'on'});
  const plan=await prepareRequesterPlugins({home:cut.home,candidate,version:'0.7.0'});
  interruptedSwitch(cut);
  const journal=path.join(cut.home,'update-transaction.json');
  fs.writeFileSync(journal,JSON.stringify({...JSON.parse(fs.readFileSync(journal)),requester_plugins:plan}));
  fs.chmodSync(path.join(cut.home,'requester-integrations/local'),0o777);
  assert.equal(recoverService({home:cut.home,automatic:true}).outcome,'recovered');
  assert.equal(fs.realpathSync(path.join(cut.home,'current')),cut.repo);
});

test('an update leaves versioned registrations and concurrent client edits alone', async () => {
  const f=fixture();
  const old=path.join(f.home,'requester-integrations-0.6.0','codex');
  const write=(file,body)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,body,{mode:0o600});};
  write(path.join(old,'.agents/plugins/marketplace.json'),JSON.stringify({name:'dalan-local',plugins:[{name:'dalan',source:{source:'local',path:'./dalan'}}]}));
  write(path.join(old,'dalan/.codex-plugin/plugin.json'),JSON.stringify({name:'dalan',version:'0.6.0'}));
  const config=path.join(f.home,'.codex/config.toml');
  const registration=`[marketplaces.dalan-local]\nsource_type = "local"\nsource = ${JSON.stringify(old)}\n`;
  write(config,registration);
  const edited=registration.replace(old,old+'-owner-edit');
  const {controlService}=f.seams;
  f.seams.controlService=async (...args)=>{
    if(args[1]==='stop') write(config,edited);
    await controlService(...args);
  };
  const r=await updateService({home:f.home},f.seams);
  assert.equal(r.outcome,'updated');
  assert.equal(r.cleanup_warning,undefined);
  assert.ok(fs.existsSync(old));
  assert.equal(fs.readFileSync(config,'utf8'),edited);
});
for (const mode of ['owner-edit','no-drift','copy-refused']) {
  test(`failed update keeps changed config without changing rollback (${mode})`,async()=>{
    const f=fixture(), local=path.join('dot-bridge','owner-fixture.json');
    const dir=path.join(f.home,'.config'), file=path.join(dir,local);
    const before='fixture pre-update value', edited='fixture changed value';
    fs.writeFileSync(file,before,{mode:0o640});
    const originalProbe=f.seams.probeService, mkdir=fs.mkdirSync;
    let changed=false, forced=false;
    f.seams.probeService=async(home,receipt,options)=>{
      const result=await originalProbe(home,receipt,options);
      if(result.version!=='0.7.0')return result;
      if(!changed){changed=true;if(mode!=='no-drift')fs.writeFileSync(file,edited);}
      return {...result,version:'fixture-unhealthy'};
    };
    if(mode==='copy-refused')fs.mkdirSync=function(target,...args){
      if(path.basename(String(target))==='changed-config'){
        forced=true;throw Object.assign(new Error('fixture retained copy refused'),{code:'EIO'});
      }
      return mkdir.call(this,target,...args);
    };
    try {
      await assert.rejects(updateService({home:f.home},f.seams),error=>{
        assert.equal(error.updateOutcome,'rolled_back');
        const note=error.message.match(/Configuration files changed during the update were kept in (.*); compare them with the restored files\./);
        if(mode==='no-drift'){assert.equal(note,null);return true;}
        assert.ok(note);
        const output=note[1];
        assert.equal(path.basename(output),mode==='copy-refused'?'changed-config.replaced':'changed-config');
        assert.equal(fs.readFileSync(path.join(output,local),'utf8'),edited);
        assert.equal(fs.statSync(path.join(output,local)).mode&0o777,fs.statSync(file).mode&0o777);
        if(mode==='owner-edit'){
          assert.equal(fs.statSync(output).mode&0o777,0o700);
          assert.equal(fs.existsSync(path.join(output,'dot-bridge','service-catalog.json')),false);
        }
        return true;
      });
    } finally {fs.mkdirSync=mkdir;}
    assert.equal(changed,true);
    assert.equal(forced,mode==='copy-refused');
    assert.equal(fs.readFileSync(file,'utf8'),before);
    assert.equal(fs.realpathSync(path.join(f.home,'current')),fs.realpathSync(f.repo));
  });
}

test('rollback retains custody across an indeterminate archive move and next recovery',async()=>{
  const f=fixture(),leaf=path.join('dot-bridge','rollback-owner-test.json');
  const file=path.join(f.home,'.config',leaf);
  const before='old owner fixture', edited='new owner fixture';
  fs.writeFileSync(file,before,{mode:0o640});
  const probe=f.seams.probeService,rename=fs.renameSync;
  let editedOnce=false,failed=false;
  f.seams.probeService=async(...args)=>{
    const result=await probe(...args);
    if(result.version!=='0.7.0')return result;
    if(!editedOnce){editedOnce=true;fs.writeFileSync(file,edited);}
    return {...result,version:'fixture-unhealthy'};
  };
  fs.renameSync=function(source,destination,...args){
    if(!failed&&source===path.join(f.home,'update-backup')&&path.basename(path.dirname(destination)).startsWith('update-backup.kept-')){
      failed=true;throw Object.assign(new Error('fixture archive rename failed'),{code:'EIO'});
    }
    return rename.call(this,source,destination,...args);
  };
  try {
    await assert.rejects(updateService({home:f.home},f.seams),error=>{
      assert.equal(error.code,'restore_recovery_required');
      assert.match(error.message,/retention is not confirmed/);
      assert.doesNotMatch(error.message,/were kept/);
      return true;
    });
  } finally {fs.renameSync=rename;}
  assert.equal(failed,true);
  const journal=path.join(f.home,'update-transaction.json');
  const pending=JSON.parse(fs.readFileSync(journal,'utf8'));
  assert.ok(fs.existsSync(pending.snapshot));
  assert.equal(fs.readFileSync(file,'utf8'),before);
  assert.equal(fs.readFileSync(path.join(f.home,pending.rollback_retention.aside,leaf),'utf8'),edited);
  assert.equal(recoverService({home:f.home}).outcome,'recovered');
  assert.equal(fs.existsSync(journal),false);
  const archives=fs.readdirSync(f.home).filter(name=>name.startsWith('update-backup.kept-'));
  const retained=archives.map(name=>path.join(f.home,name,'changed-config.replaced',leaf)).filter(p=>fs.existsSync(p));
  assert.equal(retained.length,1);
  assert.equal(fs.readFileSync(retained[0],'utf8'),edited);
  assert.equal(fs.readFileSync(file,'utf8'),before);
});
