import assert from 'node:assert/strict';
import { createFakeGozar } from '../src/test-support/gozar-fake.mjs';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installService } from '../src/service.mjs';
import { updateService, serviceStatus } from '../src/service-update.mjs';
import { installRelease, latestRelease, probeService, probeCandidate } from '../src/service-update-runtime.mjs';
import { rehearseMigration } from '../src/service-update-rehearsal.mjs';
import { MANAGED_RECOVERY_POINT_ENFORCED } from '../src/service-recovery-point.mjs';
import { managedServiceDataPath } from '../src/service-home-binding.mjs';
import { defaultPath } from '../src/paths.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { DatabaseSync } from 'node:sqlite';
import { installRehearsalPackage, makeWritable, rehearsalRegistry } from './lib/offline-rehearsal-package.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const scratch = path.join(fs.realpathSync(os.homedir()), '.tmp');
fs.mkdirSync(scratch, { recursive: true });
const previousTarball = process.env.DALAN_RELEASE_PREVIOUS_TGZ;
const rehearse = Boolean(previousTarball || process.env.DALAN_RELEASE_ADMISSION_PROOF === '1');
const expectRefusal = process.env.DALAN_RELEASE_EXPECT_CUSTODY_REFUSAL === '1';
assert.ok(!expectRefusal || previousTarball, 'custody refusal needs the authentic previous archive');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('isolated two-worker bridge stages, switches with consent, and restores data on restart failure', { timeout: rehearse ? 300000 : 90000 }, async t => {
  const wrapperRoot = process.env.DALAN_RELEASE_SCRATCH_ROOT;
  if (wrapperRoot) {
    assert.equal(path.dirname(wrapperRoot), scratch);
    assert.match(path.basename(wrapperRoot), /^dalan-rehearsal-[A-Za-z0-9]+$/);
    assert.equal(fs.realpathSync(wrapperRoot), wrapperRoot);
  }
  const root = fs.mkdtempSync(path.join(wrapperRoot || scratch, 'uj-')), home = path.join(root, 'h');
  let child, errors = '', failRestart = false, startMs, registryFixture, actualMigration;
  const serviceActions = [];
  t.after(async () => {
    const errors = [];
    try { await registryFixture?.stop(); } catch (error) { errors.push(error); }
    try { if (fs.existsSync(root)) { makeWritable(root); fs.rmSync(root,{recursive:true,force:true}); } }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors,'fixture cleanup incomplete');
  });
  let overall = false;
  const startedAt = performance.now();
  const installOptions = { gozar: true, home, origin: 'https://update.example.test', port: 18791, target: '127.0.0.1:18791', workers: ['fern', 'muse'], enableWorkspace: true, enableT3: true, autoUpdate: false };
  // Do not inherit any actual profile, provider, npm configuration, or a qualification-record test override.
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: path.join(root, 'tmp'),
    XDG_CONFIG_HOME: path.join(root, 'xdg') };
  fs.mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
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
    const result = spawnSync(process.execPath, [path.join(rehearse && fs.existsSync(path.join(home, 'current')) ? home : repo, rehearse && fs.existsSync(path.join(home, 'current')) ? 'current/bin/dalan.mjs' : 'bin/dalan.mjs'), ...args, '--json'], {
      env: { ...env, DALAN_HOME: home }, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  async function stop() {
    const current = child, pid = current?.pid;
    if (!current || current.exitCode !== null || current.signalCode !== null) { child = null; return; }
    const stopErrors = [];
    const signal = name => {
      if (!pid || current.exitCode !== null || current.signalCode !== null) return;
      try { process.kill(pid, name); } catch (error) { if (error.code !== 'ESRCH') stopErrors.push(error); }
    };
    signal('SIGTERM');
    let exited = await pollUntil(80, () => current.exitCode !== null || current.signalCode !== null ? true : undefined);
    if (!exited) {
      signal('SIGKILL');
      exited = await pollUntil(80, () => current.exitCode !== null || current.signalCode !== null ? true : undefined);
    }
    if (!exited) stopErrors.push(new Error('fixture server PID did not stop'));
    else child = null;
    if (stopErrors.length) throw new AggregateError(stopErrors, 'fixture server stop unverified');
  }
  async function start({ awaitRecoveryPoint = false } = {}) {
    const beginning = performance.now();
    const receipt = JSON.parse(fs.readFileSync(path.join(defaultPath(home, '.config/dot-bridge'), 'service-install.json')));
    const selected = fs.realpathSync(path.join(home, 'current'));
    child = spawn(process.execPath, [path.join(selected, 'src/server.mjs')], { cwd: selected, env: {
      PATH: process.env.PATH, HOME: home, NODE_ENV: 'test', DALAN_AUTH_MODE: 'builtin', DALAN_BIND_HOST: '127.0.0.1', DALAN_PORT: '0',
      DALAN_CATALOG_PROFILE: 'stable', DALAN_ENABLE_WORKSPACE: '1', DALAN_ENABLE_T3_TOOLS: '1', TMPDIR: env.TMPDIR,
    }, stdio: ['ignore', 'ignore', 'pipe'] });
    errors = ''; child.once('error', error => { errors = error.message; });
    child.stderr.on('data', b => { errors = (errors + b).slice(-3000); });
    // The first recovery point is a separate backup run; give it room on a loaded machine.
    const ready = await pollUntil(awaitRecoveryPoint ? 600 : 120, async () => {
      if (child.exitCode !== null) throw new Error(`fixture bridge failed: ${errors}`);
      // A report-only check is not an updater-readiness or intake gate.
      // In enforcing mode, an ordinary startup that submits waits for verification.
      // A start inside an update still waits only for the updater's own window.
      try {
        const probe = await probeService(home, { ...receipt, repo: selected });
        if (!awaitRecoveryPoint || probe.recovery_point?.enforced === false) return true;
        if (probe.recovery_point?.state === 'held') throw new Error(`recovery point held: ${probe.recovery_point.message}`);
        if (probe.recovery_point?.state === 'verified' || probe.recovery_point?.state === 'not_required') return true;
      } catch (error) { if (/recovery point held/.test(error.message)) throw error; }
      return undefined;
    });
    if (!ready) throw new Error(`fixture bridge timed out: ${errors}`);
    startMs = Math.round(performance.now() - beginning);
  }
  // Polls a condition every 50 ms; returns its first defined value, or undefined after `tries`.
  async function pollUntil(tries, check) {
    for (let i = 0; i < tries; i++) {
      const value = await check();
      if (value !== undefined) return value;
      await delay(50);
    }
    return undefined;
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
    const previousPackage = previousTarball ? installRehearsalPackage({ repo, root: path.join(root, 'previous-package'),
      previous: path.resolve(previousTarball), previousLockFile: process.env.DALAN_RELEASE_PREVIOUS_LOCK,
      previousModuleRoot: process.env.DALAN_RELEASE_PREVIOUS_NODE_MODULES }) : null;
    const oldRepo = previousPackage?.installed ?? repo;
    await installService(installOptions, { env, platform: 'linux', repo: oldRepo, node: process.execPath, gozar, consent, spawn: (command) => ({ status: 0, stdout: command === 'gozar' ? JSON.stringify({ schemaVersion: 1, route: { origin: installOptions.origin, target: installOptions.target, verification: { status: 'verified' } } }) : '' }), waitForSocket: async () => true });
    assert.equal(reviewed.length, 1, 'the initial install asks for consent');
    assert.deepEqual(approvals, reviewed, 'the initial allocation consumes the reviewed digest');
    const receipt = JSON.parse(fs.readFileSync(path.join(defaultPath(home, '.config/dot-bridge'), 'service-install.json')));
    let unverifiedFixture;
    if(!rehearse && !MANAGED_RECOVERY_POINT_ENFORCED) {
      const data=managedServiceDataPath(home,defaultPath(home,'.local/share/dot-bridge'),receipt);
      const stage=path.join(data,'.service-recovery-work','candidate');
      fs.mkdirSync(stage,{recursive:true,mode:0o700});
      unverifiedFixture=path.join(stage,'fixture-unrecognized-entry');
      fs.writeFileSync(unverifiedFixture,'detached fixture, not a backup',{mode:0o600});
    }
    const dbFile = path.join(managedServiceDataPath(home, defaultPath(home, '.local/share/dot-bridge'), receipt), 'bridge.db');
    const dbRead = method => { const db = new DatabaseSync(dbFile, { readOnly: true }); try { return method(db); } finally { db.close(); } };
    const history = db => Object.fromEntries(['reports', 'artifacts', 'lifecycle_events'].map(table => [table,
      db.prepare("SELECT count(*) AS n FROM " + table + " WHERE request_id GLOB 'req_rehearsal_history_*'").get().n]));
    const historySamples = (db, size) => [0, Math.floor(size / 2), size - 1].filter((x,i,a)=>a.indexOf(x)===i).map(index => {
      const req = 'req_rehearsal_history_' + index;
      const artifact = db.prepare('SELECT sha256, path FROM artifacts WHERE request_id=?').get(req);
      assert.ok(artifact?.path, 'sampled artifact has a sealed body path');
      const digest = createHash('sha256').update(fs.readFileSync(artifact.path)).digest('hex');
      const expected = createHash('sha256').update('Invented report artifact for historical job ' + index + '\n').digest('hex');
      assert.equal(artifact.sha256, expected, 'sampled stored artifact digest');
      assert.equal(digest, expected, 'sampled artifact bytes');
      const report = db.prepare('SELECT * FROM reports WHERE request_id=?').get(req);
      const values = Object.values(report ?? {}).filter(v=>typeof v==='string');
      assert.ok(values.some(v=>v.includes('Synthetic history')), 'sampled report summary');
      assert.ok(values.some(v=>v.includes('Fixture report')), 'sampled report result');
      return [req, digest, values.filter(v=>v.includes('Synthetic history')||v.includes('Fixture report'))];
    });
    let previousHistory, previousSamples, size;
    if (rehearse) {
      // The installed previous service, not the fixture writer, initializes and migrates its store.
      await start({ awaitRecoveryPoint: true });
      await stop();
      size = previousPackage ? 2000 : 4;
      const seed = fileURLToPath(new URL('./lib/release-rehearsal-seed.mjs', import.meta.url));
      const seeded = spawnSync(process.execPath, [seed, oldRepo, dbFile, String(size)], {
        env, encoding: 'utf8', timeout: 150_000,
      });
      assert.equal(seeded.status, 0, seeded.stderr || seeded.error?.message);
      previousHistory = dbRead(history);
      previousSamples = dbRead(db => historySamples(db,size));
      assert.equal(previousHistory.reports, size);
      assert.equal(previousHistory.artifacts, size);
      assert.ok(previousHistory.lifecycle_events >= 3 * size);
    }
    await start({ awaitRecoveryPoint: true });
    const beforeSchema = dbRead(db => db.prepare('PRAGMA user_version').get().user_version);
    if(unverifiedFixture) {
      const check=await pollUntil(200, async () => {
        const point=(await probeService(home, receipt)).recovery_point;
        return point.state==='held' ? point : undefined;
      });
      assert.equal(check?.state,'held');
      assert.equal(check.enforced,false);
      assert.match(check.reason,/fixture-unrecognized-entry/);
      const status=cli(['status']).recovery_point;
      assert.equal(status.state,'held');
      assert.equal(status.enforced,false);
      assert.equal(Object.hasOwn(status,'code'),false);
    }
    const originalVersion = JSON.parse(fs.readFileSync(path.join(oldRepo, 'package.json'))).version;
    const [major, minor, patch] = originalVersion.split(/[+-]/, 1)[0].split('.').map(Number);
    const versionFixture = `${major}.${minor}.${patch + 1}`;
    const packageInput = rehearse ? installRehearsalPackage({ repo, root: path.join(root, 'candidate-package'),
      prepareCandidate: true, candidateVersion: previousPackage ? undefined : versionFixture }) : null;
    const candidateVersion = packageInput?.version ?? versionFixture;
    if (rehearse) registryFixture = await rehearsalRegistry(packageInput);
    if (previousPackage) console.log(`PASS previous package installed offline: ${previousPackage.version}`);
    const nextVersion = `${major}.${minor}.${patch + 2}`;
    const laterVersion = `${major}.${minor}.${patch + 3}`;
    assert.deepEqual(Object.keys((await probeService(home, receipt)).catalogs).sort(), ['fern', 'muse']);
    const assignment = path.join(root, 'queued-job.json'), requestId = 'req_update_journey';
    fs.writeFileSync(assignment, JSON.stringify({ schema_version: 1, request_id: requestId,
      brief: 'Keep this queued job across an update.', inputs: [], expected_output: 'one report', execution_scope: 'read-only' }));
    cli(['submit', '--execution', 'worker', '--worker', 'fern', '--file', assignment, '--consumer', 'owner-digest']);
    const heldFixtureId = 'req_update_journey_held';
    if (rehearse) {
      const heldFile = path.join(root, 'held-job.json');
      fs.writeFileSync(heldFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(assignment)), request_id: heldFixtureId }));
      const held = cli(['submit', '--execution', 'worker', '--worker', 'muse', '--file', heldFile,
        '--consumer', 'owner-digest', '--after', requestId]);
      assert.equal(held.status, 'held');
    }
    if(unverifiedFixture)fs.unlinkSync(unverifiedFixture);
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
    let candidate = rehearse ? undefined : packageFixture(candidateVersion, true);
    const next = rehearse ? null : packageFixture(nextVersion, true);
    const release = version => ({ name: '@tnunamak/dalan', version, dist: { integrity: 'sha512-Zml4dHVyZQ==', tarball: 'https://registry.npmjs.org/fixture.tgz' } });
    const npmGlobal = path.join(root, 'empty-global.npmrc');
    fs.writeFileSync(npmGlobal, '', {mode:0o600});
    // Still run npm install and npm ci. Bound its process and isolate all config to this fixture.
    const runNpm = (command, argv, options) => new Promise((resolve, reject) => {
      const npm = spawn(command, [...argv,'--globalconfig',npmGlobal,'--fetch-retries=0'],
        {cwd:options.cwd,env:options.env,stdio:['ignore','ignore','pipe']});
      let stderr = '';
      const timer = setTimeout(() => npm.kill('SIGKILL'), options.timeout);
      npm.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-1600); });
      npm.once('error', error => {clearTimeout(timer);reject(error);});
      npm.once('close', (code,signal)=>{clearTimeout(timer);code===0?resolve():reject(new Error(`fixture npm ${signal||code}: ${stderr}`));});
    });
    const realInstall = (target, metadata) => installRelease(target, metadata,
      {registry:registryFixture.registry,run:runNpm,timeout:45000});
    if(rehearse) {
      const bad = {...registryFixture.release, dist:{...registryFixture.release.dist,
        integrity:'sha512-'+createHash('sha512').update('not the candidate bytes').digest('base64')}};
      await assert.rejects(realInstall(path.join(root,'integrity-negative'),bad),/tarball integrity does not match/);
      assert.equal(fs.existsSync(path.join(root,'integrity-negative','versions',candidateVersion)),false);
      const wrong = {...registryFixture.release, version:'9000.0.1'};
      await assert.rejects(realInstall(path.join(root,'contents-negative'),wrong),/installed package identity does not match/);
      assert.equal(fs.existsSync(path.join(root,'contents-negative','versions',wrong.version)),false);
      console.log('PASS real installer rejects wrong integrity and wrong packaged contents');
    }
    // The persistence fence rejects equal start stamps. Give sequential fixture operations
    // distinct ticks, while leaving the deliberately parked check older than its racing update.
    let startedAtMs = Date.now();
    const seams = {
      now: () => ++startedAtMs,
      latestRelease: rehearse ? () => latestRelease(null,{registry:registryFixture.registry}) : async () => release(candidateVersion),
      installRelease: rehearse ? async (...args) => (candidate = await realInstall(...args)) : async () => candidate,
      rehearseMigration: rehearse ? async (...args) => (actualMigration = await rehearseMigration(...args)) : undefined,
      probeCandidate: async (...args) => {
        let diagnostic = '';
        try { return await probeCandidate(...args, {
          scratchBase: root,
          serviceEnvironment: () => ({ DALAN_CATALOG_PROFILE: 'stable', DALAN_ENABLE_WORKSPACE: '1', DALAN_ENABLE_T3_TOOLS: '1' }),
          spawn: (command, argv, options) => {
          const process = spawn(command, argv, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
          process.stderr.on('data', data => { diagnostic = (diagnostic + data).slice(-3000); });
          return process;
        } }); } catch (error) { throw new Error(`${error.message}: ${diagnostic}`); }
      },
      controlService: async (_receipt, action) => {
        serviceActions.push(action);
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
    if (staged.outcome === 'connector_refresh_required') {
      assert.equal(fs.realpathSync(path.join(home, 'current')), oldRepo);
      assert.equal((await probeService(home, receipt)).version, originalVersion);
    }
    if (!rehearse) assert.equal(staged.outcome, 'connector_refresh_required');
    const refusedAs = error => {
      if (!expectRefusal || error?.code !== 'upgrade_custody_unverified') throw error;
      return { outcome: error.code, detail: error.detail };
    };
    const applied = staged.outcome === 'connector_refresh_required'
      ? await updateService({ home, yes: true }, seams).catch(refusedAs)
      : staged;
    let expectedSchema;
    if (rehearse) {
      assert.ok(candidate, 'updater must install the packed candidate itself');
      const marker = JSON.parse(fs.readFileSync(path.resolve(candidate,'../../../.dalan-release.json')));
      assert.deepEqual(marker, {name:packageInput.name,version:candidateVersion,integrity:packageInput.integrity});
      const { SUPPORTED_SCHEMA_VERSION } = await import(pathToFileURL(path.join(candidate,'src/store.mjs')).href);
      expectedSchema = SUPPORTED_SCHEMA_VERSION;
      assert.ok(Number.isSafeInteger(expectedSchema) && expectedSchema>0,'candidate exports an exact schema version');
      if (beforeSchema !== expectedSchema && !expectRefusal) {
        assert.ok(actualMigration?.ok, 'different schemas require a real isolated migration receipt');
        assert.deepEqual([actualMigration.schema_from,actualMigration.schema_to],[beforeSchema,expectedSchema]);
      }
      if (expectRefusal) {
        assert.deepEqual([beforeSchema,expectedSchema],[90,92], 'refusal mode covers exactly 90 to 92');
        assert.equal(applied.outcome,'upgrade_custody_unverified', JSON.stringify(applied));
        assert.deepEqual(serviceActions, [], 'custody refusal must happen before service control');
        assert.equal(fs.realpathSync(path.join(home,'current')),oldRepo);
        assert.equal((await probeService(home,receipt)).version,originalVersion);
        assert.equal(dbRead(db=>db.prepare('PRAGMA user_version').get().user_version),beforeSchema);
        assertOwnedJob(observeOwnedJob());
        assert.equal(cli(['get',heldFixtureId]).status,'held');
        assert.deepEqual(dbRead(db=>historySamples(db,size)),previousSamples);
        console.log(`PASS expected managed refusal: ${originalVersion} (schema 90) -> ${candidateVersion} (schema 92): upgrade_custody_unverified; old service and history unchanged`);
        overall = true;
        return;
      }
    }
    assert.equal(applied.outcome, 'updated', JSON.stringify(applied));
    assert.equal((await probeService(home, { ...receipt, repo: candidate })).version, candidateVersion);
    assert.equal(serviceStatus({ home }).version, candidateVersion);
    assertOwnedJob(observeOwnedJob());
    if (rehearse) {
      const checked = await probeService(home, { ...receipt, repo: candidate });
      const afterSchema = dbRead(db => db.prepare('PRAGMA user_version').get().user_version);
      assert.equal(afterSchema, expectedSchema, 'live Store must equal the installed candidate schema');
      console.log(`PASS managed switch ${originalVersion} -> ${candidateVersion}; listen ${startMs} ms; schema ${beforeSchema} -> ${afterSchema}`);
      assert.equal(cli(['get', heldFixtureId]).status, 'held');
      console.log('PASS queued and held fixtures kept their identities and states');
      assert.deepEqual(dbRead(history), previousHistory);
      assert.deepEqual(dbRead(db=>historySamples(db,size)),previousSamples);
      console.log(`PASS retained ${previousHistory.reports} finished jobs, ${previousHistory.artifacts} artifacts, ${previousHistory.lifecycle_events} lifecycle rows`);
      const errors = [];
      const check = async (label, run) => {
        try { await run(); console.log('PASS ' + label); }
        catch (error) { errors.push(error); console.error('FAIL ' + label + ': ' + error.message); }
      };
      const recovery = async () => (await probeService(home, { ...receipt, repo: candidate })).recovery_point;
      const statusIs = state => {
        assert.equal(typeof state.state, 'string');
        assert.equal(typeof state.enforced, 'boolean');
        assert.ok(Object.hasOwn(state, 'reason'), 'status must say why the backup check is in this state');
      };
      const submit = (label, id, consumer, extra = []) => check(label, () => {
        const filename = path.join(root, id + '.json');
        fs.writeFileSync(filename, JSON.stringify({ schema_version: 1, request_id: id, inputs: [], expected_output: 'one report',
          execution_scope: 'read-only', brief: 'Synthetic release rehearsal job.' }), { mode: 0o600 });
        const result = cli(['submit', '--execution', 'worker', '--worker', 'fern', '--file', filename, '--consumer', consumer, ...extra]);
        const expected = extra.includes('--after') ? 'held' : 'queued';
        assert.equal(result.status, expected);
        const admitted = cli(['get', id]);
        assert.equal(admitted.request_id, id);
        assert.equal(admitted.status, expected);
        if (expected === 'held') assert.equal(result.after, requestId); // A held receipt does not expose the eventual consumer yet.
        else assert.equal(admitted.consumer, consumer);
      });
      const t3 = 't3:00000000-0000-4000-8000-0000000000a1'; // qualified synthetic consumer only; no network delivery.
      const round = phase => Promise.resolve()
        .then(() => submit('owner digest during ' + phase, 'req_rehearse_owner_' + phase, 'owner-digest'))
        .then(() => submit('T3 consumer during ' + phase, 'req_rehearse_t3_' + phase, t3))
        .then(() => submit('follow-up during ' + phase, 'req_rehearse_follow_' + phase, 'owner-digest', ['--after', requestId]));
      const rounds = [];
      if (checked.recovery_point?.state === 'checking') {
        await check('backup status at switch', () => statusIs(checked.recovery_point));
        await round('checking'); rounds.push('checking');
      }
      const settled = await pollUntil(1200, async () => {
        const state = await recovery();
        return state?.state && state.state !== 'checking' ? state : undefined;
      });
      if (settled) {
        await check('backup status settled', () => statusIs(settled));
        await round('settled'); rounds.push('settled');
      }
      assert.ok(rounds.length, 'neither checking nor settled backup admission was observable');
      console.log('PASS observed backup admission rounds: '+rounds.join(', '));
      if (errors.length) throw new AggregateError(errors, `${errors.length} release rehearsal checks failed`);
      overall = true;
      return;
    }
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
  } finally {
    await stop();
    if (previousTarball) makeWritable(root);
    fs.rmSync(root, { recursive: true, force: true });
    if (rehearse) console.log(`${overall ? 'PASS' : 'FAIL'} offline rehearsal (${Math.round(performance.now() - startedAt)} ms; scratch removed)`);
  }
});
