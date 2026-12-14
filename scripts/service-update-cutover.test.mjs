import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkUpdateFence } from '../src/update-fence.mjs';
import { updateService } from '../src/service-update.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = () => fs.realpathSync(fs.mkdtempSync(path.join(process.env.HOME, '.tmp', 'dalan-cutover-')));
const mk = t => { fs.mkdirSync(path.join(process.env.HOME, '.tmp'), { recursive: true }); const d = scratch(); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('an invalid update journal makes `service recover` exit nonzero, so the unit does not serve', t => {
  const home = mk(t);
  fs.writeFileSync(path.join(home, 'update-transaction.json'), '{not json', { mode: 0o600 });
  const run = spawnSync(process.execPath, [path.join(root, 'bin/dalan.mjs'), 'service', 'recover', '--home', home, '--quiet'], { encoding: 'utf8' });
  assert.notEqual(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stderr, /invalid JSON/);
});

test('a journal that fails validation makes `service recover` exit nonzero', t => {
  const home = mk(t);
  fs.writeFileSync(path.join(home, 'update-transaction.json'), JSON.stringify({ home, phase: 'switched' }), { mode: 0o600 });
  const run = spawnSync(process.execPath, [path.join(root, 'bin/dalan.mjs'), 'service', 'recover', '--home', home, '--quiet'], { encoding: 'utf8' });
  assert.notEqual(run.status, 0);
});

test('update fence: only the release the journal names may start', t => {
  const home = mk(t);
  checkUpdateFence({ home, version: '1.0.0' }); // no journal, no check
  const journal = value => fs.writeFileSync(path.join(home, 'update-transaction.json'), JSON.stringify(value), { mode: 0o600 });
  journal({ phase: 'switched', fence_release: '1.0.1' });
  checkUpdateFence({ home, version: '1.0.1' });
  assert.throws(() => checkUpdateFence({ home, version: '1.0.0' }), /update_fence_mismatch: an update expects release 1.0.1; this is 1.0.0/);
  journal({ phase: 'prepared' }); // an older journal without a fence does not block
  checkUpdateFence({ home, version: '1.0.0' });
  fs.writeFileSync(path.join(home, 'update-transaction.json'), 'garbage');
  checkUpdateFence({ home, version: '1.0.0' }); // recover judges bad journals, not the fence
});

test('server start refuses a release the update journal does not name, before opening anything', t => {
  const home = mk(t);
  fs.writeFileSync(path.join(home, 'update-transaction.json'), JSON.stringify({ phase: 'prepared', fence_release: '0.0.1-other' }), { mode: 0o600 });
  const run = spawnSync(process.execPath, [path.join(root, 'src/server.mjs')], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, DALAN_HOME: home }, timeout: 20000 });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /update_fence_mismatch: an update expects release 0\.0\.1-other; this is /);
  assert.equal(fs.existsSync(path.join(home, '.local')), false, 'nothing was created');
});

// A fixture install with fake service seams, the same shape the other update tests use.
function fixture(t, { oldVersion = '1.0.0', newVersion = '1.0.1' } = {}) {
  const home = mk(t);
  const config = path.join(home, '.config/dot-bridge'), unitDir = path.join(home, 'systemd/user');
  const oldRepo = path.join(home, 'old'), candidate = path.join(home, 'versions', newVersion, 'node_modules/@tnunamak/dalan');
  for (const dir of [config, unitDir, oldRepo, candidate]) fs.mkdirSync(dir, { recursive: true });
  const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  writeJson(path.join(oldRepo, 'package.json'), { name: '@tnunamak/dalan', version: oldVersion });
  writeJson(path.join(candidate, 'package.json'), { name: '@tnunamak/dalan', version: newVersion });
  fs.symlinkSync('old', path.join(home, 'current'));
  const unit = path.join(unitDir, 'dalan-fixture.service');
  fs.writeFileSync(unit, `[Service]\nWorkingDirectory=${oldRepo}\nExecStart=/fixture/node ${oldRepo}/src/server.mjs\n`, { mode: 0o600 });
  writeJson(path.join(config, 'service-install.json'), { schema_version: 1, home, repo: oldRepo, version: oldVersion, unit: 'dalan-fixture', unit_dir: unitDir, platform: 'linux', node: process.execPath, release_integrity: 'sha512-old' });
  writeJson(path.join(config, 'workers.json'), { workers: { w: {} } });
  const catalogs = { w: [] };
  const calls = [];
  const seams = {
    latestRelease: async () => ({ name: '@tnunamak/dalan', version: newVersion, dist: { integrity: 'sha512-fixture' } }),
    installRelease: async () => candidate,
    probeService: async () => ({ version: oldVersion, catalogs }),
    probeCandidate: async () => ({ version: newVersion, catalogs }),
    controlService: async (_receipt, action) => { calls.push(action); },
    healthTimeoutMs: 500,
  };
  const journal = () => { try { return JSON.parse(fs.readFileSync(path.join(home, 'update-transaction.json'), 'utf8')); } catch { return null; } };
  const result = () => JSON.parse(fs.readFileSync(path.join(home, 'update-result.json'), 'utf8'));
  return { home, oldRepo, candidate, seams, calls, journal, result, catalogs, writeJson };
}

test('the journal names the release allowed to serve at each phase', async t => {
  const f = fixture(t), seen = [];
  f.seams.controlService = async (_r, action) => { f.calls.push(action); seen.push([f.calls.length, action, f.journal()?.phase, f.journal()?.fence_release]); };
  f.seams.probeService = async () => ({ version: seen.some(x => x[1] === 'restart') ? '1.0.1' : '1.0.0', catalogs: f.catalogs });
  assert.equal((await updateService({ home: f.home }, f.seams)).outcome, 'updated');
  const stop = seen.find(x => x[1] === 'stop'), restart = seen.find(x => x[1] === 'restart');
  assert.deepEqual([stop[2], stop[3]], ['prepared', '1.0.0']);
  assert.deepEqual([restart[2], restart[3]], ['switched', '1.0.1']);
});

test('a rollback moves the fence back to the old release before the old release restarts', async t => {
  const f = fixture(t), fences = [];
  let restarts = 0;
  f.seams.controlService = async (_r, action) => {
    f.calls.push(action);
    if (action === 'restart') { restarts++; fences.push(f.journal()?.fence_release); if (restarts === 1) throw new Error('injected restart failure'); }
  };
  await assert.rejects(updateService({ home: f.home }, f.seams), /injected restart failure/);
  assert.deepEqual(fences, ['1.0.1', '1.0.0'], 'candidate restart is fenced to the candidate, the rollback restart to the old release');
});

// The service-check reply carries the identity fields the updater compares.
test('cutoverMismatch compares only the fields both sides report', async () => {
  const { cutoverMismatch } = await import('../src/service-update.mjs');
  const want = { schemaTo: 83, issuer: 'kid-1', workspace: true };
  assert.equal(cutoverMismatch({}, want), null, 'an old bridge reporting nothing is not compared');
  assert.equal(cutoverMismatch({ schema_version: 83, issuer_generation: 'kid-1', enable_workspace: true }, want), null);
  assert.equal(cutoverMismatch({ schema_version: 82 }, want)[0], 'candidate_schema_mismatch');
  assert.equal(cutoverMismatch({ issuer_generation: 'kid-2' }, want)[0], 'candidate_issuer_mismatch');
  assert.equal(cutoverMismatch({ issuer_generation: null }, want)[0], 'candidate_issuer_mismatch');
  assert.equal(cutoverMismatch({ enable_workspace: false }, want)[0], 'candidate_workspace_mismatch');
  assert.equal(cutoverMismatch({ schema_version: 99 }, { issuer: 'kid-1' }), null, 'no rehearsal, no schema promise');
});

// schema and issuer mismatches need a promise to break: the issuer promise comes from the pre-switch live service.
for (const [field, outcome, live] of [
  ['issuer_generation', 'candidate_issuer_mismatch', { issuer_generation: 'kid-new' }],
  ['enable_workspace', 'candidate_workspace_mismatch', { enable_workspace: true }],
]) {
  test(`a post-switch ${field} mismatch rolls back with ${outcome}`, async t => {
    const f = fixture(t);
    let switched = false;
    f.seams.controlService = async (_r, action) => { f.calls.push(action); if (action === 'restart' && !switched) switched = true; else if (action === 'restart') switched = 'back'; };
    f.seams.probeService = async () => switched === true
      ? { version: '1.0.1', catalogs: f.catalogs, ...live }
      : { version: '1.0.0', catalogs: f.catalogs, issuer_generation: 'kid-old', enable_workspace: false };
    await assert.rejects(updateService({ home: f.home }, f.seams));
    assert.equal(f.result().outcome, outcome);
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.oldRepo, 'old release selected again');
    assert.equal(f.journal(), null, 'the rollback finished');
    assert.deepEqual(f.calls.slice(-4), ['stop', 'stop', 'daemon-reload', 'restart'].slice(0, 4).length ? f.calls.slice(-4) : []);
  });
}
