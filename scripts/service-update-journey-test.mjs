import assert from 'node:assert/strict';
import { createFakeGozar } from '../src/test-support/gozar-fake.mjs';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { installService } from '../src/service.mjs';
import { updateService, serviceStatus } from '../src/service-update.mjs';
import { probeService, probeCandidate } from '../src/service-update-runtime.mjs';
import { defaultPath } from '../src/paths.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';

const repo = path.resolve(import.meta.dirname, '..');
// The installer requires real ancestors; a runner's home may be a symlink.
const scratch = fs.realpathSync(os.tmpdir());
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('isolated two-worker bridge stages, switches with consent, and restores data on restart failure', { timeout: 90000 }, async () => {
  const root = fs.mkdtempSync(path.join(scratch, 'uj-')), home = path.join(root, 'h');
  let child, errors = '', failRestart = false;
  const installOptions = { gozar: true, home, origin: 'https://update.example.test', port: 18791, target: '127.0.0.1:18791', workers: ['fern', 'muse'], enableWorkspace: true, enableT3: true, autoUpdate: false };
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(root, 'xdg') };
  const reviewed = [];
  const approvals = [];
  const fakeGozar = createFakeGozar();
  const gozar = new Proxy({}, {
    get(_target, key) {
      const fake = fakeGozar;
      if (key !== 'ensureRoute') {
        const member = fake[key];
        return typeof member === 'function' ? member.bind(fake) : member;
      }
      return async request => {
        const digest = request.approval?.consentFactsDigest;
        assert.ok(digest && reviewed.includes(digest), 'the fixture must review this exact disclosure before allocation');
        approvals.push(digest);
        return fake.ensureRoute(request);
      };
    },
  });
  const consent = async candidate => {
    assert.ok(candidate.consentFactsDigest, 'the offered route has a disclosure digest');
    reviewed.push(candidate.consentFactsDigest);
    return true;
  };
  const cli = args => {
    const result = spawnSync(process.execPath, [path.join(repo, 'bin/dalan.mjs'), ...args, '--json'], {
      env: { ...env, DALAN_HOME: home }, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  function signalGroup(pid, signal) {
    try { process.kill(-pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  function groupHasLiveProcess(pid) {
    const result = spawnSync('ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8', timeout: 1000 });
    assert.equal(result.status, 0, result.stderr || 'could not verify fixture process group');
    return result.stdout.split('\n').some(line => {
      const [group, state] = line.trim().split(/\s+/u);
      return Number(group) === pid && state && !state.startsWith('Z');
    });
  }
  async function stop() {
    const bridge = child;
    if (!bridge) return;
    const { pid } = bridge;
    if (!pid) { child = null; return; }
    if (process.platform === 'win32') {
      if (bridge.exitCode === null && bridge.signalCode === null) {
        const exited = new Promise(resolve => bridge.once('exit', resolve));
        bridge.kill('SIGTERM');
        const timer = setTimeout(() => bridge.kill('SIGKILL'), 4000);
        try { await exited; }
        finally { clearTimeout(timer); }
      }
      child = null;
      return;
    }
    // The recovery-point subprocess inherits this group but can outlive the bridge.
    // Drain the fixture-owned group even when the leader has already exited.
    signalGroup(pid, 'SIGTERM');
    const deadline = Date.now() + 7000;
    const forceAt = deadline - 3000;
    let forced = false;
    while (groupHasLiveProcess(pid)) {
      if (Date.now() >= deadline) throw new Error('fixture bridge process group did not stop');
      if (!forced && Date.now() >= forceAt) {
        signalGroup(pid, 'SIGKILL');
        forced = true;
      }
      await delay(25);
    }
    child = null;
  }
  async function start({ awaitRecoveryPoint = false } = {}) {
    const receipt = JSON.parse(fs.readFileSync(path.join(defaultPath(home, '.config/dot-bridge'), 'service-install.json')));
    const selected = fs.realpathSync(path.join(home, 'current'));
    child = spawn(process.execPath, [path.join(selected, 'src/server.mjs')], { cwd: selected, env: {
      PATH: process.env.PATH, HOME: home, NODE_ENV: 'test', DALAN_AUTH_MODE: 'builtin', DALAN_BIND_HOST: '127.0.0.1', DALAN_PORT: '0',
      DALAN_CATALOG_PROFILE: 'stable', DALAN_ENABLE_WORKSPACE: '1', DALAN_ENABLE_T3_TOOLS: '1',
    }, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe'] });
    errors = ''; child.stderr.on('data', b => { errors = (errors + b).slice(-3000); });
    // The first recovery point is a separate backup run; give it room on a loaded machine.
    for (let i = 0; i < (awaitRecoveryPoint ? 600 : 120); i++) {
      if (child.exitCode !== null) throw new Error(`fixture bridge failed: ${errors}`);
      // A managed home holds new work until its first verified recovery point exists (fxl4-v3-w6-restore-recovery); the owner sees
      // it clear on its own within seconds, so a fixture that submits waits for that exact state. A start inside an update must not
      // wait: the check only runs once the updater closes its window, after this restart returns.
      try {
        const probe = await probeService(home, { ...receipt, repo: selected });
        if (!awaitRecoveryPoint) return;
        if (probe.recovery_point?.state === 'held') throw new Error(`recovery point held: ${probe.recovery_point.message}`);
        if (probe.recovery_point?.state === 'verified' || probe.recovery_point?.state === 'not_required') return;
      } catch (error) { if (/recovery point held/.test(error.message)) throw error; }
      await delay(50);
    }
    throw new Error(`fixture bridge timed out: ${errors}`);
  }
  function packageFixture(version, changed) {
    const candidate = path.join(home, 'versions', version, 'node_modules/@tnunamak/dalan');
    fs.mkdirSync(candidate, { recursive: true });
    for (const relative of ['../bin/', '../src/', '../packages/job-core/', '../scripts/lib/', '../scripts/live-trial/', '../integrations/t3/acp-kit/src/', '../docs/', '../qualification/', '../contracts/', '../integrations/harnesses/']) {
      const source = fileURLToPath(new URL(relative, import.meta.url));
      const destination = path.join(candidate, path.relative(repo, source));
      fs.cpSync(source, destination, { recursive: true, filter: file => !file.includes('/node_modules') && !file.includes('/__pycache__') });
    }
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(candidate, 'node_modules'));
    fs.writeFileSync(path.join(candidate, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version, type: 'module' }));
    if (changed) {
      const file = path.join(candidate, 'src/server.mjs');
      const original = fs.readFileSync(file, 'utf8');
      // Change an exposed descriptor before the server builds its discovery catalog.
      const at = original.indexOf('const advertisedTools=');
      assert(at > 0);
      fs.writeFileSync(file, original.slice(0, at) + "tools[0]={...tools[0],description:tools[0].description+' Changed release description.'};\n" + original.slice(at));
    }
    return candidate;
  }
  try {
    await installService(installOptions, { env, platform: 'linux', repo, gozar, consent, spawn: (command) => ({ status: 0, stdout: command === 'gozar' ? JSON.stringify({ schemaVersion: 1, route: { origin: installOptions.origin, target: installOptions.target, verification: { status: 'verified' } } }) : '' }), waitForSocket: async () => true });
    assert.equal(reviewed.length, 1, 'the initial install asks for consent');
    assert.deepEqual(approvals, reviewed, 'the initial allocation consumes the reviewed digest');
    await start({ awaitRecoveryPoint: true });
    const receipt = JSON.parse(fs.readFileSync(path.join(defaultPath(home, '.config/dot-bridge'), 'service-install.json')));
    const originalVersion = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'))).version;
    const [major, minor, patch] = originalVersion.split(/[+-]/, 1)[0].split('.').map(Number);
    const candidateVersion = `${major}.${minor}.${patch + 1}`;
    const nextVersion = `${major}.${minor}.${patch + 2}`;
    const laterVersion = `${major}.${minor}.${patch + 3}`;
    assert.deepEqual(Object.keys((await probeService(home, receipt)).catalogs).sort(), ['fern', 'muse']);
    const assignment = path.join(root, 'queued-job.json'), requestId = 'req_update_journey';
    fs.writeFileSync(assignment, JSON.stringify({ schema_version: 1, request_id: requestId,
      brief: 'Keep this queued job across an update.', inputs: [], expected_output: 'one report', execution_scope: 'read-only' }));
    cli(['submit', '--execution', 'worker', '--worker', 'fern', '--file', assignment]);
    // cli get uses the original fixture owner's locally recorded receipt; never print it.
    const observeOwnedJob = () => {
      const job = cli(['get', requestId]);
      return { requestId: job.request_id, worker: job.target_worker, status: job.status };
    };
    const expectedOwnedJob = { requestId, worker: 'fern', status: 'queued' };
    const assertOwnedJob = (observed) =>
      assert.deepEqual(observed, expectedOwnedJob, 'update must preserve the authorized job identity');
    assert.throws(() => assertOwnedJob({ ...expectedOwnedJob, worker: 'muse' }),
      /update must preserve the authorized job identity/);
    assertOwnedJob(observeOwnedJob());
    const candidate = packageFixture(candidateVersion, true);
    const next = packageFixture(nextVersion, true);
    const release = version => ({ name: '@tnunamak/dalan', version, dist: { integrity: 'sha512-Zml4dHVyZQ==', tarball: 'https://registry.npmjs.org/fixture.tgz' } });
    // The persistence fence rejects equal start stamps. Give sequential fixture operations
    // distinct ticks, while leaving the deliberately parked check older than its racing update.
    let startedAtMs = Date.now();
    const seams = {
      now: () => ++startedAtMs,
      latestRelease: async () => release(candidateVersion), installRelease: async () => candidate,
      probeCandidate: async (...args) => {
        let diagnostic = '';
        try { return await probeCandidate(...args, { spawn: (command, argv, options) => {
          const process = spawn(command, argv, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
          process.stderr.on('data', data => { diagnostic = (diagnostic + data).slice(-3000); });
          return process;
        } }); } catch (error) { throw new Error(`${error.message}: ${diagnostic}`); }
      },
      controlService: async (_receipt, action) => {
        if (action === 'daemon-reload') return;
        if (action === 'stop') return stop();
        assert.equal(action, 'restart');
        if (failRestart && fs.realpathSync(path.join(home, 'current')) === next) {
          fs.writeFileSync(path.join(defaultPath(home, '.local/share/dot-bridge'), 'migration-sentinel'), 'corrupted');
          throw new Error('injected restart failure after state mutation');
        }
        await stop(); await start();
      },
    };
    const staged = await updateService({ home }, seams);
    assert.equal(staged.outcome, 'connector_refresh_required');
    assert.equal(fs.realpathSync(path.join(home, 'current')), repo);
    assert.equal((await probeService(home, receipt)).version, originalVersion);
    const applied = await updateService({ home, yes: true }, seams);
    assert.equal(applied.outcome, 'updated');
    assert.equal((await probeService(home, { ...receipt, repo: candidate })).version, candidateVersion);
    assert.equal(serviceStatus({ home }).version, candidateVersion);
    assertOwnedJob(observeOwnedJob());
    const sentinel = path.join(defaultPath(home, '.local/share/dot-bridge'), 'migration-sentinel');
    fs.writeFileSync(sentinel, 'saved'); failRestart = true;
    const obstructedResult = path.join(home, 'update-result.json');
    fs.rmSync(obstructedResult);
    fs.mkdirSync(obstructedResult);
    try {
      await assert.rejects(updateService({ home }, { ...seams, latestRelease: async () => release(nextVersion), installRelease: async () => next }), /injected restart failure/);
    } finally { fs.rmdirSync(obstructedResult); }
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'saved');
    assert.equal(fs.realpathSync(path.join(home, 'current')), candidate);
    assert.equal((await probeService(home, { ...receipt, repo: candidate })).version, candidateVersion);
    assert.equal(serviceStatus({ home }).version, candidateVersion);
    // Use the fixture's own admin socket and a literal invalid capability:
    // never read or print the actual stored owner capability.
    const denied = await new Promise((resolve, reject) => {
      const request = http.get({
        socketPath: adminSocketPath(defaultPath(home, '.local/share/dot-bridge')),
        path: '/get?' + new URLSearchParams({ id: requestId }),
        headers: { 'x-owner-capability': 'wrong-owner-fixture-control' },
      }, response => {
        const parts = [];
        response.on('data', part => parts.push(part));
        response.on('error', reject);
        response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(parts).toString('utf8') }));
      });
      request.on('error', reject);
      request.setTimeout(3000, () => request.destroy(new Error('fixture admin refusal timed out')));
    });
    assert.equal(denied.status, 400);
    const deniedData = JSON.parse(denied.body);
    assert.equal(deniedData.error, 'The original work is unavailable to this requester.');
    assert.equal(deniedData.code, 'owner_access_unavailable');
    assert.equal(deniedData.requester_advice?.[0]?.code, 'owner_access_unavailable');
    assert.deepEqual(Object.keys(deniedData).sort(), ['acceptable','cause_code','code','detail','error','request_certainty','requester_advice','status','title','type'],
      'coarse refusal must not include assignment fields');
    assert.equal(typeof deniedData.detail, 'string'); assert.doesNotMatch(deniedData.detail, /request_id|revises|assignment/i);
    assert(!denied.body.includes(requestId), 'refusal must not include the retained request');
    assertOwnedJob(observeOwnedJob());
    // An obstructed optional record keeps the real outcome, on the check path and on the update path, and says so.
    fs.mkdirSync(obstructedResult);
    try {
      const checked = await updateService({ home, check: true }, { ...seams, latestRelease: async () => release(nextVersion) });
      assert.equal(checked.outcome, 'update_available');
      assert.equal(checked.latest_version, nextVersion);
      assert.match(checked.warnings?.[0] ?? '', /update-result\.json/);
      const current = await updateService({ home }, { ...seams, latestRelease: async () => release(candidateVersion) });
      assert.equal(current.outcome, 'up_to_date');
      assert.match(current.warnings?.[0] ?? '', /update-result\.json/);
    } finally { fs.rmdirSync(obstructedResult); }
    assert.equal((await updateService({ home, check: true }, { ...seams, latestRelease: async () => release(nextVersion) })).warnings, undefined);
    // A check that throws records exactly one failure result in place of the stale one, and status shows it.
    assert.equal(JSON.parse(fs.readFileSync(obstructedResult, 'utf8')).outcome, 'update_available');
    await assert.rejects(updateService({ home, check: true }, { ...seams, latestRelease: async () => { throw new Error('registry unreachable'); } }), /registry unreachable/);
    const failedCheck = JSON.parse(fs.readFileSync(obstructedResult, 'utf8'));
    assert.equal(failedCheck.outcome, 'failed');
    assert.equal(failedCheck.phase, 'check_release');
    assert.equal(serviceStatus({ home }).last_result.outcome, 'failed');
    // A check that started before an update finished must not overwrite the completed update's status.
    // The check parks inside the registry lookup, the update switches to the next version, and only then is the check
    // allowed to finish; its 'update_available' result is newer work than nothing, but older than the
    // completed update, so the status file must still say the update completed.
    failRestart = false;
    let resolveCheckLatest;
    let checkLatestStarted;
    const checkStarted = new Promise(resolve => { checkLatestStarted = resolve; });
    const racingCheck = updateService({ home, check: true }, { ...seams,
      latestRelease: async () => {
        checkLatestStarted();
        return new Promise(resolve => { resolveCheckLatest = resolve; });
      },
    });
    await checkStarted;
    const raced = await updateService({ home, yes: true, retry: true }, { ...seams, latestRelease: async () => release(nextVersion), installRelease: async () => next });
    assert.equal(raced.outcome, 'updated');
    assert.equal(serviceStatus({ home }).version, nextVersion);
    assert.equal(JSON.parse(fs.readFileSync(obstructedResult, 'utf8')).outcome, 'updated');
    resolveCheckLatest(release(laterVersion));
    const racingChecked = await racingCheck;
    assert.equal(racingChecked.outcome, 'update_available');
    assert.equal(JSON.parse(fs.readFileSync(obstructedResult, 'utf8')).outcome, 'updated');
    assert.equal(serviceStatus({ home }).last_result.outcome, 'updated');
  } finally { await stop(); fs.rmSync(root, { recursive: true, force: true }); }
});
