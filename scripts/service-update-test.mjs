import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireUpdateLock } from '../src/service-update-lock.mjs';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { probeCandidate } from '../src/service-update-runtime.mjs';
import { updateService, serviceStatus, recoverService, replaceTree } from '../src/service-update.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-update-test-'));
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
    probeService: async home => ({ version: JSON.parse(fs.readFileSync(path.join(fs.realpathSync(path.join(home, 'current')), 'package.json'), 'utf8')).version, catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } }),
    probeCandidate: async () => ({ version: '0.7.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } }),
    controlService: async (_receipt, action) => { events.push(action); },
    ...overrides,
  };
  return { home, events, seams, repo };
}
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
  fs.mkdirSync(snapshot, { recursive: true }); fs.cpSync(path.join(f.home, '.config'), path.join(snapshot, '.config'), { recursive: true });
  fs.writeFileSync(path.join(snapshot, '.snapshot-complete.json'), JSON.stringify({ complete: true, roots: { '.config': true, '.local': false } }));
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
  try { assert.throws(()=>replaceTree(src,dst),error=>error===failure); }
  finally { fs.renameSync=rename; }
  assert.equal(fs.readFileSync(path.join(dst,'a.txt'),'utf8'),'old');
  assert.equal(fs.existsSync(staging),false);
  assert.equal(fs.readdirSync(home).some(name=>name.startsWith('destination.previous-')),false);
  replaceTree(src, dst);
  assert.deepEqual(fs.readdirSync(dst).sort(), ['a.txt', 'b.txt']);
  assert.equal(fs.readFileSync(path.join(dst, 'a.txt'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(dst, 'b.txt'), 'utf8'), 'second');
  assert.equal(fs.existsSync(staging), false);
  assert.equal(fs.readFileSync(path.join(src, 'a.txt'), 'utf8'), 'new');
  replaceTree(path.join(home, 'absent'), dst, { copy: () => assert.fail('missing source must not copy') });
  assert.equal(fs.existsSync(dst), false);
  assert.equal(fs.existsSync(staging), false);
}

try {
  testReplaceTree();
  {
    const cleanupFailure = { code: 'probe_child_not_stopped', pid: 123 };
    const f = fixture();
    const probe = f.seams.probeCandidate;
    f.seams.probeCandidate = async () => ({ ...await probe(), cleanupFailure });
    await assert.rejects(updateService({ home: f.home, yes: true }, f.seams), error =>
      /child did not stop/.test(error.message) && error.cleanupFailure === cleanupFailure);
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.repo);
    assert.deepEqual(f.events, ['install'], 'no stop, reload or restart');
    assert.equal(serviceStatus({ home: f.home }).last_result.outcome, 'failed');
  }
  {
    const primary = Object.assign(new Error('fixture primary probe error'), { cleanupFailure: { code: 'probe_child_not_stopped', pid: 123 } });
    const f = fixture({ probeCandidate: async () => { throw primary; } });
    await assert.rejects(updateService({ home: f.home, yes: true }, f.seams), error => error === primary);
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.repo);
    assert.deepEqual(f.events, ['install']);
  }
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
    const manifest = path.join(f.repo, 'package.json');
    const before = JSON.stringify({ version });
    fs.writeFileSync(manifest, before);
    await assert.rejects(updateService({ home: f.home, check: true }, f.seams), error => {
      assert(!(error instanceof TypeError), `version ${String(version)} must not produce a TypeError`);
      assert.equal(error.message, 'installed service version is not a stable semantic version');
      return true;
    });
    const retained = serviceStatus({ home: f.home }).last_result;
    assert.equal(retained?.phase, 'check_release');
    assert.equal(retained?.error, 'installed service version is not a stable semantic version');
    assert.deepEqual(f.events, []);
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.repo);
    assert.equal(fs.readFileSync(manifest, 'utf8'), before);
  }
  {
    const f = fixture({ latestRelease: async () => ({ ...release, version: '0.6.0' }) });
    const r = await updateService({ home: f.home }, f.seams);
    assert.equal(r.outcome, 'up_to_date'); assert.deepEqual(f.events, []);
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
    const pre = unit.split('\n').filter(l => l.startsWith('ExecStartPre='));
    assert.deepEqual(pre, [`ExecStartPre=${process.execPath} ${path.join(f.home, 'current')}/bin/dalan.mjs service recover --home ${f.home} --quiet`]);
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
    const f = fixture({ probeService: async home => ({ version: JSON.parse(fs.readFileSync(path.join(fs.realpathSync(path.join(home, 'current')), 'package.json'), 'utf8')).version, catalogs: fs.realpathSync(path.join(home, 'current')).includes('0.7.0') ? changed : { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } }), probeCandidate: async () => ({ version: '0.7.0', catalogs: changed }) });
    const r = await updateService({ home: f.home }, f.seams);
    assert.equal(r.outcome, 'connector_refresh_required'); assert.ok(!f.events.includes('stop'));
  }
  {
    const original = [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }];
    const changed = [{ name: 'ping', inputSchema: { type: 'object', properties: { request_id: { type: 'string' } }, required: ['request_id'] } }];
    const f = fixture({
      probeService: async () => ({ version: '0.6.0', catalogs: { codex: original, muse: original } }),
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
    const f = fixture({ probeService: async home => ({ version: JSON.parse(fs.readFileSync(path.join(fs.realpathSync(path.join(home, 'current')), 'package.json'), 'utf8')).version, catalogs: fs.realpathSync(path.join(home, 'current')).includes('0.7.0') ? changed : { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } }), probeCandidate: async () => ({ version: '0.7.0', catalogs: changed }) });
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
      return { version: '0.6.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } };
    } });
    await assert.rejects(updateService({ home: f.home, yes: true }, { ...f.seams, healthTimeoutMs: 80 }), /candidate admin unavailable/);
    assert.ok(candidateHealthAttempts <= 3, `candidate health retried ${candidateHealthAttempts} times`);
    assert.ok(timeouts.length > 0 && timeouts.every(timeout => timeout > 0 && timeout <= 1000));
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
      probeService: async home => { if (++probes >= 3) throw new Error('old service unhealthy'); return { version: JSON.parse(fs.readFileSync(path.join(fs.realpathSync(path.join(home, 'current')), 'package.json'), 'utf8')).version, catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } }; },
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
        return { version: receipt.repo.includes('/0.7.0/') ? '0.7.0' : '0.6.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } };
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
        return { version: receipt.repo.includes('/0.7.0/') ? '0.7.0' : '0.6.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } };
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
        return { version: receipt.repo.includes('/0.7.0/') ? '0.7.0' : '0.6.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } };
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
      f.seams.probeService = async home => ({ version: fs.existsSync(path.join(home, 'current')) && fs.realpathSync(path.join(home, 'current')).includes('0.7.0') ? '0.7.0' : '0.6.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } });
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

test('a disposable update keeps queued work, live claim identity and the exact owner result through a switch or rollback', async () => {
  const { Store } = await import('../src/store.mjs');
  const ids = ['fixture-waiting', 'fixture-active', 'fixture-finished'];
  const resultText = 'First line\r\nSecond line: café\n';
  for (const rollback of [false, true]) {
    const f = fixture();
    const db = path.join(f.home, '.local', 'share', 'dot-bridge', 'bridge.db');
    fs.mkdirSync(path.dirname(db), { recursive: true });
    const useStore = fn => {
      const store = new Store(db);
      try { return fn(store); }
      finally { store.db.close(); }
    };
    const enqueue = (store, request_id) => store.submit({
      schema_version:1, request_id, inputs:[], brief:'Synthetic upgrade continuity record',
      expected_output:'An exact result', execution_scope:'read-only',
    }, {mode:'none'}, '', 'fixture-owner');
    const capture = store => ids.map(id => {
      const job = store.get(id);
      return {
        id:job.request_id, status:job.status, claimId:job.claim?.claim_id ?? null,
        epoch:job.claim?.epoch ?? null, receiptId:job.report?.receipt_id ?? null,
        result:job.report?.result ?? null,
      };
    });
    const before = useStore(store => {
      for (const id of ids) enqueue(store,id);
      store.claim(ids[1], 'fixture-worker');
      const done = store.claim(ids[2], 'fixture-worker');
      store.finish(ids[2],done.claim_id,'completed','Fixture report',resultText);
      return capture(store);
    });
    assert.deepEqual(before.map(x=>x.status), ['queued','claimed','finished']);
    assert.ok(before[1].claimId && before[2].receiptId);
    assert.equal(before[2].result,resultText);

    const probe = f.seams.probeService;
    let inspectedCandidate = false;
    f.seams.probeService = async (home, receipt) => {
      const observed = await probe(home, receipt);
      if (observed.version !== release.version) return observed;
      useStore(store => {
        assert.deepEqual(capture(store),before,'records remain readable after candidate selection');
        if (rollback) enqueue(store,'fixture-candidate-only');
      });
      inspectedCandidate = true;
      // Reject the candidate only after it saw the data and durably wrote its own fixture row.
      return rollback ? {...observed,version:'0.0.0'} : observed;
    };
    if (rollback) {
      await assert.rejects(updateService({home:f.home},f.seams), /updated service health or worker catalogs failed/);
      assert.equal(serviceStatus({home:f.home}).last_result.outcome,'rolled_back');
      assert.equal(fs.realpathSync(path.join(f.home,'current')),f.repo);
    } else {
      const applied = await updateService({home:f.home},f.seams);
      assert.equal(applied.outcome,'updated');
      assert.equal(serviceStatus({home:f.home}).version,release.version);
    }
    assert.ok(inspectedCandidate,'live candidate probe verified the copied state');
    useStore(store => {
      assert.deepEqual(capture(store),before);
      if (rollback) assert.equal(store.hasAssignment('fixture-candidate-only'),false,'restore discarded only the candidate fixture write');
    });
  }
});

test('the offline packed package carries the exact-text requester route from the checked source', () => {
  const repo = path.resolve(import.meta.dirname, '..');
  const f = fixture();
  const scratch = path.join(f.home, 'pack');
  fs.mkdirSync(scratch);
  const userRc = path.join(scratch, 'empty-user-npmrc');
  const globalRc = path.join(scratch, 'empty-global-npmrc');
  fs.writeFileSync(userRc, '');
  fs.writeFileSync(globalRc, '');
  const env = {
    PATH:process.env.PATH, HOME:scratch, USERPROFILE:scratch, TMPDIR:scratch,
    ...(process.env.SystemRoot ? {SystemRoot:process.env.SystemRoot} : {}),
  };
  const run = (command, args, options = {}) => {
    const proc = spawnSync(command,args,{cwd:scratch,env,timeout:60_000,maxBuffer:8*1024*1024,...options});
    assert.ifError(proc.error);
    assert.equal(proc.status,0,command + ' could not read the local package fixture');
    return proc.stdout;
  };
  const [packed] = JSON.parse(run('npm', [
    'pack',repo,'--offline','--ignore-scripts','--json','--pack-destination',scratch,
    '--cache',path.join(scratch,'npm-cache'),'--userconfig',userRc,'--globalconfig',globalRc,
  ],{encoding:'utf8'}));
  assert.equal(packed.name,'@tnunamak/dalan');
  assert.equal(packed.version,JSON.parse(fs.readFileSync(path.join(repo,'package.json'),'utf8')).version);
  assert.equal(path.basename(packed.filename),packed.filename);
  const archive = path.join(scratch,packed.filename);
  for (const file of ['bin/dalan.mjs','src/mcp-stdio.mjs','src/requester-local-context.mjs','src/submission-policy.mjs']) {
    assert.ok(packed.files.some(entry=>entry.path===file),file + ' is required in the package');
    const bytes = run('tar',['-xOf',archive,'package/'+file]);
    assert.ok(bytes.equals(fs.readFileSync(path.join(repo,file))),file + ' differs from the checked source');
  }
});
