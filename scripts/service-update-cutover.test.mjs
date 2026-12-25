import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { servicePlist } from '../src/service-launchd.mjs';
import { serviceMain } from '../src/service.mjs';
import { checkUpdateFence } from '../src/update-fence.mjs';
import { updateService, serviceStatus, goBackService, recoverService, prune as pruneReleases } from '../src/service-update.mjs';
import { updateWindowOpen } from '../src/service-update-gate.mjs';
import { witnessRootFor } from '../src/restore-witness.mjs';
import './requester-plugin-refresh-test.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = () => fs.realpathSync(fs.mkdtempSync(path.join(process.env.HOME, '.tmp', 'dalan-cutover-')));
const mk = t => { fs.mkdirSync(path.join(process.env.HOME, '.tmp'), { recursive: true }); const d = scratch(); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('an invalid update journal makes `service recover` exit nonzero, so the unit does not serve', t => {
  const home = mk(t);
  fs.writeFileSync(path.join(home, 'update-transaction.json'), '{not json', { mode: 0o600 });
  const run = spawnSync(process.execPath, [path.join(root, 'bin/dalan.mjs'), 'service', 'recover', '--home', home, '--quiet'], { encoding: 'utf8' });
  assert.equal(run.status, 78, run.stdout + run.stderr);
  assert.match(run.stderr, /recovery is held/);
  assert.equal(fs.readFileSync(path.join(home, 'update-transaction.json'), 'utf8'), '{not json');
});

test('a journal that fails validation makes `service recover` exit nonzero', t => {
  const home = mk(t);
  fs.writeFileSync(path.join(home, 'update-transaction.json'), JSON.stringify({ home, phase: 'switched' }), { mode: 0o600 });
  const run = spawnSync(process.execPath, [path.join(root, 'bin/dalan.mjs'), 'service', 'recover', '--home', home, '--quiet'], { encoding: 'utf8' });
  assert.notEqual(run.status, 0);
});

test('launchd handoff skips the server and exits cleanly on a held journal, but starts it when safe', t => {
  const home = mk(t), journal = path.join(home, 'update-transaction.json');
  fs.mkdirSync(path.join(home, 'current', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(home, 'current', 'src'));
  fs.symlinkSync(path.join(root, 'bin/dalan.mjs'), path.join(home, 'current/bin/dalan.mjs'));
  fs.writeFileSync(path.join(home, 'current/src/server.mjs'), 'console.log("fixture server reached")');
  const plist = servicePlist({ unit: 'dalan-fixture', node: process.execPath, home, port: 8911 });
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  const shell = plist.match(/<string>-c<\/string>\s*<string>([^<]*)<\/string>/)[1]
    .replaceAll('&amp;', '&').replaceAll('&quot;', '"').replaceAll('&gt;', '>').replaceAll('&lt;', '<');
  const run = () => spawnSync('/bin/sh', ['-c', shell], { encoding: 'utf8' });
  fs.writeFileSync(journal, '{not json', { mode: 0o600 });
  for (let i = 0; i < 2; i++) {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /recovery is held/);
  }
  fs.rmSync(journal);
  assert.match(run().stdout, /fixture server reached/);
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
  journal({ phase: 'switched' }); // a valid journal from a release before the fence existed also does not block
  checkUpdateFence({ home, version: '1.0.0' });
});

test('update fence fails closed on a journal that is present but unreadable', t => {
  const home = mk(t), file = path.join(home, 'update-transaction.json');
  for (const body of ['garbage', '{not json', '', '[]', 'null', '"text"', '7']) {
    fs.writeFileSync(file, body);
    assert.throws(() => checkUpdateFence({ home, version: '1.0.0' }), /update_fence_unreadable: run dalan service recover/, JSON.stringify(body));
  }
  fs.rmSync(file); fs.mkdirSync(file); // present but cannot be read as a file
  assert.throws(() => checkUpdateFence({ home, version: '1.0.0' }), /update_fence_unreadable/);
  fs.rmdirSync(file);
  checkUpdateFence({ home, version: '1.0.0' }); // gone again: no fence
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
    probeService: async () => ({ version: oldVersion, catalogs, enable_workspace: false }),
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
  f.seams.probeService = async () => ({ version: seen.some(x => x[1] === 'restart') ? '1.0.1' : '1.0.0', catalogs: f.catalogs, enable_workspace: false });
  assert.equal((await updateService({ home: f.home }, f.seams)).outcome, 'updated');
  const stop = seen.find(x => x[1] === 'stop'), restart = seen.find(x => x[1] === 'restart');
  assert.deepEqual([stop[2], stop[3]], ['prepared', '1.0.0']);
  assert.deepEqual([restart[2], restart[3]], ['switched', '1.0.1']);
});

test('G4 service switch repoints requester bundles before its existing restart and restores them on rollback', async t => {
  const f = fixture(t);
  const market=path.join(f.home,'requester-integrations-1.0.0','codex');
  const files={
    '.agents/plugins/marketplace.json':{name:'dalan',plugins:[{name:'dalan',source:{source:'local',path:'./dalan'}}]},
    'dalan/.codex-plugin/plugin.json':{name:'dalan',version:'1.0.0'},
  };
  for(const [relative,value] of Object.entries(files)) {
    const file=path.join(market,relative);fs.mkdirSync(path.dirname(file),{recursive:true});f.writeJson(file,value);
  }
  const local=path.join(f.home,'.codex','config.toml');
  fs.mkdirSync(path.dirname(local),{recursive:true});
  fs.writeFileSync(local,`[marketplaces.dalan]\nsource_type = "local"\nsource = ${JSON.stringify(market)}\n`,{mode:0o600});
  fs.cpSync(path.join(root,'integrations','harnesses'),path.join(f.candidate,'integrations','harnesses'),{recursive:true});
  fs.mkdirSync(path.join(f.candidate,'src'));
  fs.copyFileSync(path.join(root,'src','requester-wait-budget.mjs'),path.join(f.candidate,'src','requester-wait-budget.mjs'));
  const seen=[];
  f.seams.controlService=async(_r,action)=>{
    f.calls.push(action);
    if(action!=='restart') return;
    seen.push(fs.readFileSync(local,'utf8'));
    if(seen.length===1) throw Error('injected requester cutover failure');
  };
  await assert.rejects(updateService({home:f.home},f.seams),/injected requester cutover failure/);
  assert.equal(seen.length,2,'one candidate restart, one existing rollback restart');
  assert.match(seen[0],/requester-integrations\/1\.0\.1\/codex/);
  assert.ok(seen[1].includes(market));
  assert.ok(fs.existsSync(market),'the previous marketplace was not removed');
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

// The service-check reply carries the identity fields the updater compares. A promise that exists is never skipped.
test('cutoverMismatch treats a missing or wrong-typed field as a mismatch wherever a promise exists', async () => {
  const { cutoverMismatch } = await import('../src/service-update.mjs');
  const want = { schemaTo: 83, issuer: 'kid-1', workspace: true };
  const good = { schema_version: 83, issuer_generation: 'kid-1', enable_workspace: true };
  assert.equal(cutoverMismatch(good, want), null);
  assert.equal(cutoverMismatch({}, want)[0], 'candidate_schema_mismatch', 'a reply that reports nothing is not trusted');
  assert.equal(cutoverMismatch({ ...good, schema_version: 82 }, want)[0], 'candidate_schema_mismatch');
  assert.equal(cutoverMismatch({ ...good, schema_version: '83' }, want)[0], 'candidate_schema_mismatch', 'wrong type');
  assert.equal(cutoverMismatch({ ...good, schema_version: undefined }, want)[0], 'candidate_schema_mismatch');
  assert.equal(cutoverMismatch({ ...good, issuer_generation: 'kid-2' }, want)[0], 'candidate_issuer_mismatch');
  assert.equal(cutoverMismatch({ ...good, issuer_generation: null }, want)[0], 'candidate_issuer_mismatch');
  assert.equal(cutoverMismatch({ ...good, issuer_generation: undefined }, want)[0], 'candidate_issuer_mismatch');
  assert.equal(cutoverMismatch({ ...good, enable_workspace: false }, want)[0], 'candidate_workspace_mismatch');
  assert.equal(cutoverMismatch({ ...good, enable_workspace: undefined }, want)[0], 'candidate_workspace_mismatch');
  assert.equal(cutoverMismatch({ ...good, enable_workspace: 'true' }, want)[0], 'candidate_workspace_mismatch', 'wrong type');
  assert.equal(cutoverMismatch({ enable_workspace: false }, { workspace: undefined }), null, 'workspace off and reported off');
  assert.equal(cutoverMismatch({}, { workspace: false })[0], 'candidate_workspace_mismatch', 'the workspace gate is always promised');
  // Only a missing promise skips a leg.
  assert.equal(cutoverMismatch({ schema_version: 99, enable_workspace: true }, { issuer: null, workspace: true }), null, 'no rehearsal and no issuer key: no schema or issuer promise');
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
      ? { version: '1.0.1', catalogs: f.catalogs, issuer_generation: 'kid-old', enable_workspace: false, ...live }
      : { version: '1.0.0', catalogs: f.catalogs, issuer_generation: 'kid-old', enable_workspace: false };
    await assert.rejects(updateService({ home: f.home }, f.seams));
    assert.equal(f.result().outcome, outcome);
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.oldRepo, 'old release selected again');
    assert.equal(f.journal(), null, 'the rollback finished');
    assert.deepEqual(f.calls, ['stop', 'daemon-reload', 'restart', 'stop', 'daemon-reload', 'restart'], 'switch, then the rollback stops, reloads and restarts');
  });
}

// A candidate whose service-check omits or mis-types a promised field is not trusted: the update rolls back.
// r091-v3-w6-restore-recovery: a managed update that would change the Store schema is refused before anything starts, so a rehearsed
// update keeps the schema its live Store has (a real Store on disk) and the candidate must report exactly that schema.
for (const [name, live] of [
  ['the wrong schema', { schema_version: SUPPORTED_SCHEMA_VERSION + 1 }],
  ['no schema version at all', { schema_version: undefined }],
  ['a schema version of the wrong type', { schema_version: String(SUPPORTED_SCHEMA_VERSION) }],
]) {
  test(`a candidate reporting ${name} after the switch rolls back with candidate_schema_mismatch`, async t => {
    const f = fixture(t);
    seedDatabase(f.home);
    f.seams.rehearseMigration = async () => ({ schema_from: SUPPORTED_SCHEMA_VERSION, schema_to: SUPPORTED_SCHEMA_VERSION, ok: true });
    let restarts = 0;
    f.seams.controlService = async (_r, action) => { f.calls.push(action); if (action === 'restart') restarts++; };
    f.seams.probeService = async () => restarts === 1
      ? { version: '1.0.1', catalogs: f.catalogs, schema_version: SUPPORTED_SCHEMA_VERSION, enable_workspace: false, ...live }
      : { version: '1.0.0', catalogs: f.catalogs, schema_version: SUPPORTED_SCHEMA_VERSION, enable_workspace: false };
    await assert.rejects(updateService({ home: f.home }, f.seams));
    assert.equal(f.result().outcome, 'candidate_schema_mismatch');
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.oldRepo, 'old release selected again');
    assert.equal(f.journal(), null, 'the rollback finished');
    assert.equal(restarts, 2, 'the candidate started, then the old release came back');
  });
}

// A long migration is not a failed start: the switch waits for the migration time the rehearsal measured.
for (const [label, migrationMs, outcome] of [['covers the measured migration', 400, 'updated'], ['without a measured migration keeps the base window', undefined, 'rolled_back']]) {
  test(`the post-switch health window ${label}`, async t => {
    const f = fixture(t);
    seedDatabase(f.home);
    f.seams.healthTimeoutMs = 150;
    f.seams.rehearseMigration = async () => ({ schema_from: SUPPORTED_SCHEMA_VERSION, schema_to: SUPPORTED_SCHEMA_VERSION, ok: true, ...(migrationMs === undefined ? {} : { migration_ms: migrationMs }) });
    let restarts = 0, switchedAt = 0;
    f.seams.controlService = async (_r, action) => { f.calls.push(action); if (action === 'restart' && ++restarts === 1) switchedAt = performance.now(); };
    // The candidate migrates for 500 ms after the switch, then answers; the old release answers at once.
    f.seams.probeService = async () => {
      if (restarts !== 1) return { version: '1.0.0', catalogs: f.catalogs, schema_version: SUPPORTED_SCHEMA_VERSION, enable_workspace: false };
      if (performance.now() - switchedAt < 500) throw new Error('candidate still migrating');
      return { version: '1.0.1', catalogs: f.catalogs, schema_version: SUPPORTED_SCHEMA_VERSION, enable_workspace: false };
    };
    if (outcome === 'updated') assert.equal((await updateService({ home: f.home }, f.seams)).outcome, 'updated');
    else await assert.rejects(updateService({ home: f.home }, f.seams), /service health check timed out after 150ms/);
    assert.equal(f.result().outcome, outcome);
  });
}
test('switchHealthWindow adds the factor times a valid measured migration only', async () => {
  const { switchHealthWindow, MIGRATION_HEALTH_FACTOR } = await import('../src/service-update.mjs');
  assert.equal(switchHealthWindow(30_000, { migration_ms: 57_000 }), 30_000 + MIGRATION_HEALTH_FACTOR * 57_000);
  for (const rehearsal of [undefined, null, {}, { migration_ms: -1 }, { migration_ms: 1.5 }, { migration_ms: '57000' }]) assert.equal(switchHealthWindow(30_000, rehearsal), 30_000, JSON.stringify(rehearsal));
});

// A busy running service is given time to answer, and a service that still does not answer is named, not counted as a failed release.
test('the pre-update probes wait LIVE_PROBE_TIMEOUT_MS for the running service', async t => {
  const { LIVE_PROBE_TIMEOUT_MS } = await import('../src/service-update.mjs');
  const f = fixture(t), timeouts = [];
  let restarted = false;
  f.seams.controlService = async (_r, action) => { f.calls.push(action); if (action === 'restart') restarted = true; };
  f.seams.probeService = async (_home, _receipt, options = {}) => {
    if (!restarted) timeouts.push(options.timeout);
    return { version: restarted ? '1.0.1' : '1.0.0', catalogs: f.catalogs, enable_workspace: false };
  };
  assert.equal((await updateService({ home: f.home }, f.seams)).outcome, 'updated');
  assert.ok(LIVE_PROBE_TIMEOUT_MS >= 120_000, 'longer than a loaded bridge took to answer');
  assert.deepEqual(timeouts, [LIVE_PROBE_TIMEOUT_MS, LIVE_PROBE_TIMEOUT_MS], 'both probes of the running service use the long deadline');
});
test('a running service that does not answer in time stops the update as live_service_unresponsive, with nothing stopped and the release not marked failed', async t => {
  const f = fixture(t);
  f.seams.probeService = async () => { throw Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' }); };
  await assert.rejects(updateService({ home: f.home }, f.seams), /too busy to update safely/);
  const result = f.result();
  assert.equal(result.outcome, 'live_service_unresponsive');
  assert.match(result.message, /was not stopped or changed/);
  assert.deepEqual(f.calls, [], 'the service was never stopped or restarted');
  assert.equal(fs.existsSync(path.join(f.home, 'update-failed.json')), false, 'the release is not recorded as failed, so the next run tries it again');
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.oldRepo);
  // Any other probe error keeps the plain failure.
  const g = fixture(t);
  g.seams.probeService = async () => { throw new Error('service operator key is invalid'); };
  await assert.rejects(updateService({ home: g.home }, g.seams), /operator key is invalid/);
  assert.equal(g.result().outcome, 'failed');
});

// --- offline migration rehearsal ---
import { rehearseMigration } from '../src/service-update-rehearsal.mjs';
import { Store, SUPPORTED_SCHEMA_VERSION } from '../src/store.mjs';

const liveDb = home => path.join(home, '.local/share/dot-bridge/bridge.db');
// The rehearsal also reports what the candidate's open did to the copy (M-506), for the rollback guard; its contents depend on the Store.
const assertMigrationEffect = migrated => {
  assert.equal(typeof migrated?.history_changed, 'boolean', 'the rehearsal reports whether the migration moved the version-1 history');
  assert.equal(typeof migrated.counts_changed, 'boolean');
  assert.ok(Array.isArray(migrated.rewritten_tables) && migrated.rewritten_tables.every(table => typeof table === 'string'), 'the rehearsal names the fact tables the open rewrote');
};
function seedDatabase(home) {
  fs.mkdirSync(path.dirname(liveDb(home)), { recursive: true, mode: 0o700 });
  const store = new Store(liveDb(home), { allowDefaultHomeMigration: true });
  store.db.close();
}
const leftovers = home => fs.existsSync(path.join(home, 'update-backup')) ? fs.readdirSync(path.join(home, 'update-backup')) : [];

test('the candidate migrates a private copy; the copy is deleted and the live database is untouched', async t => {
  const home = mk(t);
  seedDatabase(home);
  const before = fs.readFileSync(liveDb(home));
  const result = await rehearseMigration({ home, candidate: root });
  const { migration_ms, migrated, ...shape } = result;
  assert.deepEqual(shape, { schema_from: SUPPORTED_SCHEMA_VERSION, schema_to: SUPPORTED_SCHEMA_VERSION, ok: true });
  assertMigrationEffect(migrated);
  assert.ok(Number.isSafeInteger(migration_ms) && migration_ms >= 0, 'the rehearsal reports how long the migration took');
  assert.deepEqual(leftovers(home), [], 'the rehearsal copy is deleted');
  assert.deepEqual(fs.readFileSync(liveDb(home)), before, 'the live database file is unchanged');
  assert.equal(await rehearseMigration({ home: mk(t), candidate: root }), null, 'no database, nothing to rehearse');
});

test('an older-schema database with its storage key present migrates on the copy to the current schema; the live file and update-backup/ are left as they were', async t => {
  const home = mk(t);
  seedDatabase(home);
  // Schema 70 is the oldest the current Store can migrate from this way. The file is a current database relabelled as schema 70, so the
  // migrations above 70 run again over tables that already have their shape; it is not a database written by a release from that time.
  const OLD = 70;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(liveDb(home)); db.exec(`PRAGMA user_version=${OLD}`); db.close();
  assert.ok(fs.existsSync(`${liveDb(home)}.secrets/storage.key`), 'the storage key is present');
  const before = fs.readFileSync(liveDb(home));
  const result = await rehearseMigration({ home, candidate: root });
  const { migration_ms, migrated, ...shape } = result;
  assert.deepEqual(shape, { schema_from: OLD, schema_to: SUPPORTED_SCHEMA_VERSION, ok: true });
  assertMigrationEffect(migrated);
  assert.ok(Number.isSafeInteger(migration_ms) && migration_ms > 0, 'the rehearsal reports how long the migration took');
  assert.deepEqual(fs.readFileSync(liveDb(home)), before, 'the live database is byte-identical');
  assert.deepEqual(leftovers(home), [], 'no rehearsal folder is left under update-backup/');
});

test('an update removes rehearsal copies a crash left behind, and keeps the saved copy', async t => {
  const f = fixture(t);
  const stale = path.join(f.home, 'update-backup', 'rehearsal-0123456789ab');
  fs.mkdirSync(path.join(stale, 'bridge.db.secrets'), { recursive: true });
  fs.writeFileSync(path.join(stale, 'bridge.db'), 'copy'); fs.writeFileSync(path.join(stale, 'bridge.db.secrets/storage.key'), 'key');
  const other = path.join(f.home, 'update-backup', 'notes'); fs.mkdirSync(other);
  f.seams.latestRelease = async () => ({ name: '@tnunamak/dalan', version: '1.0.0', dist: { integrity: 'sha512-fixture' } });
  assert.equal((await updateService({ home: f.home }, f.seams)).outcome, 'up_to_date');
  assert.equal(fs.existsSync(stale), false, 'the stale rehearsal folder is gone');
  assert.equal(fs.existsSync(other), true, 'only rehearsal folders are removed');
});

test('a candidate that cannot open the copy fails the rehearsal and the copy is deleted', async t => {
  const home = mk(t), bad = mk(t);
  seedDatabase(home);
  fs.mkdirSync(path.join(bad, 'src'));
  fs.writeFileSync(path.join(bad, 'src/store.mjs'), "export class Store { constructor() { throw new Error('schema 999 cannot be migrated'); } }\n");
  await assert.rejects(rehearseMigration({ home, candidate: bad }), /schema 999 cannot be migrated/);
  assert.deepEqual(leftovers(home), []);
  await assert.rejects(rehearseMigration({ home, candidate: mk(t) }), /no database migration entry/);
});

test('the rehearsal child runs with its home inside the rehearsal folder, never the owner home', async t => {
  const home = mk(t), probe = mk(t);
  seedDatabase(home);
  fs.mkdirSync(path.join(probe, 'src'));
  fs.writeFileSync(path.join(probe, 'src/store.mjs'), "import os from 'node:os';\nexport class Store { constructor() { throw new Error('CHILD_HOME=' + os.homedir() + ' HOME=' + process.env.HOME + ' XDG=' + process.env.XDG_CONFIG_HOME); } }\n");
  await assert.rejects(rehearseMigration({ home, candidate: probe }), error => {
    const m = /CHILD_HOME=(\S+) HOME=(\S+) XDG=(\S+)/.exec(error.message);
    assert.ok(m, error.message);
    const prefix = path.join(home, 'update-backup', 'rehearsal-');
    for (const value of [m[1], m[2], m[3]]) assert.ok(value.startsWith(prefix), `${value} is inside the rehearsal folder`);
    assert.notEqual(m[1], os.homedir());
    return true;
  });
});

test('a live database that needs an upgrade but has lost its storage key fails the rehearsal with owner_key_required, before any switch', async t => {
  const home = mk(t);
  seedDatabase(home);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(liveDb(home)); db.exec('PRAGMA user_version=70'); db.close();
  fs.rmSync(`${liveDb(home)}.secrets/storage.key`);
  const before = fs.readFileSync(liveDb(home));
  await assert.rejects(rehearseMigration({ home, candidate: root }), /owner_key_required/);
  assert.deepEqual(leftovers(home), [], 'the rehearsal copy is deleted');
  assert.deepEqual(fs.readFileSync(liveDb(home)), before, 'the live database is not upgraded or changed');
});

test('a failed rehearsal refuses the update with candidate_migration_failed and switches nothing', async t => {
  const f = fixture(t);
  seedDatabase(f.home);
  fs.mkdirSync(path.join(f.candidate, 'src'));
  fs.writeFileSync(path.join(f.candidate, 'src/store.mjs'), "export class Store { constructor() { throw new Error('migration 84 failed'); } }\n");
  await assert.rejects(updateService({ home: f.home }, f.seams));
  const r = f.result();
  assert.equal(r.outcome, 'candidate_migration_failed');
  assert.match(r.message, /migration 84 failed/);
  assert.deepEqual(f.calls, [], 'no service action was taken');
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.oldRepo);
  assert.equal(f.journal(), null);
  assert.deepEqual(leftovers(f.home), []);
});

test('a successful rehearsal is recorded, and a schema that differs from it rolls back', async t => {
  const S = SUPPORTED_SCHEMA_VERSION, rehearsed = { schema_from: S, schema_to: S, ok: true, migration_ms: 6666 };
  const ok = fixture(t);
  seedDatabase(ok.home);
  ok.seams.rehearseMigration = async () => rehearsed;
  let up = false;
  ok.seams.controlService = async (_r, action) => { ok.calls.push(action); if (action === 'restart') up = true; };
  ok.seams.probeService = async () => ({ version: up ? '1.0.1' : '1.0.0', catalogs: ok.catalogs, schema_version: S, enable_workspace: false });
  const said = [];
  const done = await serviceMain(['update', '--home', ok.home], { ...ok.seams, out: line => said.push(line) });
  assert.match(said.at(-1), /opened a copy of your data without a fault\. That took 6\.7 seconds\.$/, 'the owner reads how long the rehearsal took');
  assert.deepEqual(done.migration_rehearsal, rehearsed);
  assert.deepEqual(ok.result().migration_rehearsal, rehearsed);

  const bad = fixture(t);
  seedDatabase(bad.home);
  bad.seams.rehearseMigration = async () => rehearsed;
  let back = 0;
  bad.seams.controlService = async (_r, action) => { bad.calls.push(action); if (action === 'restart') back++; };
  bad.seams.probeService = async () => back === 1 ? { version: '1.0.1', catalogs: bad.catalogs, schema_version: S + 1, enable_workspace: false } : { version: '1.0.0', catalogs: bad.catalogs, schema_version: S, enable_workspace: false };
  await assert.rejects(updateService({ home: bad.home }, bad.seams));
  assert.equal(bad.result().outcome, 'candidate_schema_mismatch');
  assert.equal(fs.realpathSync(path.join(bad.home, 'current')), bad.oldRepo);
});

// A change of the data format is one-way for the old release, so the owner says yes, and the full copy from before stays.
const formatChange = { schema_from: SUPPORTED_SCHEMA_VERSION, schema_to: SUPPORTED_SCHEMA_VERSION + 1, ok: true };
function formatChangeFixture(t) {
  const f = fixture(t);
  seedDatabase(f.home);
  f.seams.rehearseMigration = async () => formatChange;
  let up = false;
  f.seams.controlService = async (_r, action) => { f.calls.push(action); if (action === 'restart') up = true; };
  f.seams.probeService = async () => ({ version: up ? '1.0.1' : '1.0.0', catalogs: f.catalogs, schema_version: SUPPORTED_SCHEMA_VERSION + Number(up), enable_workspace: false });
  return f;
}

test('a change of the data format is not switched without --yes, and the owner is told why', async t => {
  const f = formatChangeFixture(t);
  assert.equal((await updateService({ home: f.home }, f.seams)).outcome, 'data_format_change_requires_yes');
  assert.equal(f.result().outcome, 'data_format_change_requires_yes');
  assert.match(f.result().message, /1\.0\.0 cannot read the new format.*Nothing was switched.*--yes/s);
  assert.deepEqual(f.calls, [], 'no service action was taken');
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.oldRepo);
  assert.equal(f.journal(), null);
  assert.equal(fs.existsSync(path.join(f.home, 'update-failed.json')), false, 'the release is not marked failed');
  // A release that also changes the tool lists asks for --yes for that reason first; the owner still learns about the format.
  f.seams.probeService = async () => ({ version: '1.0.0', catalogs: f.catalogs, schema_version: SUPPORTED_SCHEMA_VERSION, enable_workspace: false });
  f.seams.probeCandidate = async () => ({ version: '1.0.1', catalogs: { w: [{ name: 'new' }] }, schema_version: SUPPORTED_SCHEMA_VERSION + 1 });
  assert.equal((await updateService({ home: f.home }, f.seams)).outcome, 'connector_refresh_required');
  assert.match(f.result().message, /tool catalogs changed\. Release 1\.0\.1 changes the format of your data/);
});

// After the update the owner's data moves on; going back must restore exactly the state from before.
async function updatedWithNewerData(t) {
  const f = formatChangeFixture(t), data = path.join(f.home, '.local/share/dot-bridge'), config = path.join(f.home, '.config/dot-bridge');
  const receipt = path.join(config, 'service-install.json'), before = fs.readFileSync(receipt, 'utf8');
  fs.writeFileSync(path.join(data, 'note.txt'), 'before', { mode: 0o600 });
  const done = await updateService({ home: f.home, yes: true }, f.seams);
  assert.equal(done.outcome, 'updated');
  fs.writeFileSync(path.join(data, 'note.txt'), 'after');
  fs.writeFileSync(path.join(data, 'new.txt'), 'after');
  f.calls.length = 0;
  f.seams.probeService = async (_home, r) => ({ version: JSON.parse(fs.readFileSync(path.join(r.repo, 'package.json'), 'utf8')).version, catalogs: f.catalogs });
  const isBack = label => {
    assert.equal(fs.readFileSync(path.join(data, 'note.txt'), 'utf8'), 'before', label);
    assert.equal(fs.existsSync(path.join(data, 'new.txt')), false, label);
    assert.deepEqual(JSON.parse(fs.readFileSync(receipt, 'utf8')), JSON.parse(before), label);
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.oldRepo, label);
    assert.equal(f.journal(), null, label);
    assert.ok(fs.existsSync(path.join(done.kept, 'update-backup/snapshot/.snapshot-complete.json')), `${label}: the saved copy stays`);
    assert.deepEqual(fs.readdirSync(f.home).filter(name => /^\.(config|local)\./.test(name) || name === 'update-backup'), [], `${label}: nothing is left over`);
  };
  return { ...f, data, done, isBack };
}

test('a change of the data format keeps the full copy from before, and go-back restores it after a yes', async t => {
  const f = await updatedWithNewerData(t);
  assert.ok(f.done.kept.startsWith(path.join(f.home, 'update-backup.kept-')));
  assert.equal(f.result().message, f.done.message);
  assert.match(f.done.message, /1\.0\.0 cannot read the new format.*run dalan service go-back/s);
  assert.deepEqual(serviceStatus({ home: f.home }).kept_updates, [{ path: f.done.kept, remedy: f.done.message }]);
  const asked = await goBackService({ home: f.home }, f.seams);
  assert.equal(asked.outcome, 'go_back_requires_yes');
  assert.match(asked.message, /Every job, result and setting since then is lost, and access that you took away since then comes back.*Nothing was changed\./);
  await assert.rejects(goBackService({ home: f.home, yes: true }, { ...f.seams, freeBytes: () => 1e6 }), /Nothing was changed\. Free some space/);
  assert.deepEqual(f.calls, [], 'the service was not touched');
  assert.equal(fs.readFileSync(path.join(f.data, 'note.txt'), 'utf8'), 'after');
  assert.equal((await goBackService({ home: f.home, yes: true }, f.seams)).outcome, 'went_back');
  assert.deepEqual(f.calls, ['stop', 'daemon-reload', 'restart']);
  f.isBack('after go-back');
  assert.equal(serviceStatus({ home: f.home }).last_result.outcome, 'went_back');
  assert.match(serviceStatus({ home: f.home }).kept_updates[0].remedy, /Release 1\.0\.0 runs now\. Delete that folder/);
});

// The possible orders of two runs that record an outcome. Each start time is given, never waited for: the order of the
// records must not depend on it.
const NOON = Date.UTC(2026, 0, 1, 12), CLOCKS = { 'the same millisecond': 0, 'a clock set back': -60_000, 'a later time': 60_000 };
const at = (f, ms, more = {}) => ({ ...f.seams, now: () => ms, ...more });
const lastOutcome = f => serviceStatus({ home: f.home }).last_result?.outcome;
// A release lookup that waits until the test answers it.
function parkedLookup(f) {
  let answer, asked;
  const started = new Promise(resolve => { asked = resolve; });
  const latestRelease = () => { asked(); return new Promise((resolve, reject) => { answer = { release: async () => resolve(await f.seams.latestRelease()), fail: () => reject(new Error('registry unreachable')) }; }); };
  return { latestRelease, started, release: () => answer.release(), fail: () => answer.fail() };
}
function updatableFixture(t) {
  const f = fixture(t);
  f.seams.probeService = async (_home, r) => ({ version: JSON.parse(fs.readFileSync(path.join(r.repo, 'package.json'), 'utf8')).version, catalogs: f.catalogs, enable_workspace: false });
  return f;
}

test('status tells the last of two go-backs, at whatever time each started', async t => {
  for (const [label, offset] of Object.entries(CLOCKS)) {
    const f = await updatedWithNewerData(t);
    await assert.rejects(goBackService({ home: f.home, yes: true }, at(f, NOON, { freeBytes: () => 1e6 })), /Free some space/);
    assert.equal(lastOutcome(f), 'go_back_failed', label);
    assert.equal((await goBackService({ home: f.home, yes: true }, at(f, NOON + offset))).outcome, 'went_back');
    assert.equal(lastOutcome(f), 'went_back', label);
  }
});

test('an update or check that starts after the last record replaces it, also a record of an installed release', async t => {
  for (const [label, offset] of Object.entries(CLOCKS)) for (const check of [false, true]) {
    const f = updatableFixture(t);
    f.writeJson(path.join(f.home, 'update-result.json'), { outcome: 'go_back_failed', message: 'fixture', started_at_ms: NOON, timestamp: new Date(NOON).toISOString() });
    assert.equal(lastOutcome(f), 'go_back_failed', 'the record of an installed release is still read');
    const done = await updateService({ home: f.home, check }, at(f, NOON + offset));
    assert.equal(done.outcome, check ? 'update_available' : 'updated');
    assert.equal(lastOutcome(f), done.outcome, `${label}, check ${check}`);
    assert.equal(f.result().started_at_ms, NOON + offset, 'an installed release still finds the start time it orders by');
  }
});

test('a slow check never replaces the record of an update that finished after the check started', async t => {
  for (const [label, offset] of Object.entries(CLOCKS)) for (const end of ['release', 'fail']) for (const earlier of [false, true]) {
    const f = updatableFixture(t), slow = parkedLookup(f), name = `${label}, ${end}, earlier record ${earlier}`;
    if (earlier) f.writeJson(path.join(f.home, 'update-result.json'), { outcome: 'up_to_date', started_at_ms: NOON - 1, timestamp: new Date(NOON - 1).toISOString() });
    const check = updateService({ home: f.home, check: true }, at(f, NOON + offset, { latestRelease: slow.latestRelease }));
    await slow.started;
    assert.equal((await updateService({ home: f.home }, at(f, NOON))).outcome, 'updated', name);
    slow[end]();
    if (end === 'fail') await assert.rejects(check, /registry unreachable/); else await check;
    assert.equal(lastOutcome(f), 'updated', name);
  }
});

test('nothing that starts while an update runs replaces its record', async t => {
  for (const [label, offset] of Object.entries(CLOCKS)) {
    const f = updatableFixture(t), slowUpdate = parkedLookup(f), slowCheck = parkedLookup(f);
    const update = updateService({ home: f.home }, at(f, NOON, { latestRelease: slowUpdate.latestRelease }));
    await slowUpdate.started;
    const check = updateService({ home: f.home, check: true }, at(f, NOON + offset, { latestRelease: slowCheck.latestRelease }));
    await slowCheck.started;
    await assert.rejects(updateService({ home: f.home }, at(f, NOON + offset)), /already running/);
    await assert.rejects(goBackService({ home: f.home, yes: true }, at(f, NOON + offset)), /already running/);
    await updateService({ home: f.home, check: true }, at(f, NOON + offset));
    assert.equal(lastOutcome(f), undefined, `${label}: only the holder of the lock records`);
    slowUpdate.release();
    assert.equal((await update).outcome, 'updated');
    slowCheck.fail();
    await assert.rejects(check, /registry unreachable/);
    assert.equal(lastOutcome(f), 'updated', label);
  }
});

test('of two checks that overlap, the one that finishes last does not replace the record', async t => {
  for (const [label, offset] of Object.entries(CLOCKS)) {
    const f = updatableFixture(t), slow = parkedLookup(f);
    const check = updateService({ home: f.home, check: true }, at(f, NOON + offset, { latestRelease: slow.latestRelease }));
    await slow.started;
    await updateService({ home: f.home, check: true }, at(f, NOON));
    slow.fail();
    await assert.rejects(check, /registry unreachable/);
    assert.equal(lastOutcome(f), 'update_available', label);
  }
});

test('a go-back killed at any point is finished by the next service start or by the same command', async t => {
  const points = {
    copying: `const copy=fs.copyFileSync;fs.copyFileSync=(from,to,...rest)=>{copy(from,to,...rest);if(to.includes('.local.restore-'))stop();};`,
    'settings back, data not': `const rename=fs.renameSync;fs.renameSync=(from,to)=>{rename(from,to);if(from.includes('.config.restore-'))stop();};`,
    'settings moved aside': `const rename=fs.renameSync;fs.renameSync=(from,to)=>{rename(from,to);if(to.includes('.config.previous-'))stop();};`,
    'data moved aside': `const rename=fs.renameSync;fs.renameSync=(from,to)=>{rename(from,to);if(to.includes('.local.previous-'))stop();};`,
    'data back': `const rename=fs.renameSync;fs.renameSync=(from,to)=>{rename(from,to);if(from.includes('.local.restore-'))stop();};`,
    'finished record written': `const rename=fs.renameSync;fs.renameSync=(from,to)=>{rename(from,to);if(to.endsWith('update-transaction.json')&&JSON.parse(fs.readFileSync(to)).phase==='committed')stop();};`,
    'older release selected': `const rename=fs.renameSync;fs.renameSync=(from,to)=>{rename(from,to);if(from.includes('.current-'))stop();};`,
  };
  for (const [at, patch] of Object.entries(points)) for (const finish of ['service start', 'command']) {
    const f = await updatedWithNewerData(t), label = `${at}, ${finish}`;
    const script = `import fs from 'node:fs';
      import { goBackService } from ${JSON.stringify(new URL('../src/service-update.mjs', import.meta.url).href)};
      const stop = () => process.kill(process.pid, 'SIGKILL');
      ${patch}
      await goBackService({ home: process.argv[1], yes: true }, { controlService: async () => {} });`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.home], { encoding: 'utf8', timeout: 30000 });
    assert.equal(child.signal, 'SIGKILL', `${label}: ${child.stderr}`);
    assert.equal(f.journal().owner_go_back, true, label);
    // Only the newer release is sure to know this journal, so it stays selected until everything else is back.
    assert.equal(fs.realpathSync(path.join(f.home, 'current')) === f.oldRepo, at === 'older release selected', label);
    assert.equal(updateWindowOpen(f.home, { onAbandoned: () => {} }), true, `${label}: nothing is served before it is finished`);
    // An older release knows only the plain record of a finished update in the usual place, and removes it.
    if (at === 'older release selected') {
      const { phase, snapshot, backup_migration: migration } = f.journal();
      assert.deepEqual([phase, snapshot, migration], ['committed', path.join(f.home, 'update-backup', 'snapshot'), undefined], label);
    }
    if (finish === 'command') assert.equal((await goBackService({ home: f.home, yes: true }, f.seams)).outcome, 'went_back', label);
    else assert.equal(recoverService({ home: f.home, automatic: true }).outcome, 'recovered', label);
    f.isBack(label);
  }
});

function killedGoBack(f, patch) {
  const script = `import fs from 'node:fs';
    import { goBackService } from ${JSON.stringify(new URL('../src/service-update.mjs', import.meta.url).href)};
    const stop = () => process.kill(process.pid, 'SIGKILL');
    ${patch}
    await goBackService({ home: process.argv[1], yes: true }, { controlService: async () => {} });`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.home], { encoding: 'utf8', timeout: 30000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}
const DATA_MOVED_ASIDE = `const rename=fs.renameSync;fs.renameSync=(from,to)=>{rename(from,to);if(to.includes('.local.previous-'))stop();};`;

test('an update does not start, or change anything, while a go-back is unfinished', async t => {
  const f = await updatedWithNewerData(t);
  killedGoBack(f, DATA_MOVED_ASIDE);
  const journal = f.journal(), entries = () => fs.readdirSync(f.home).filter(name => /^\.(config|local)/.test(name) || name === 'current').sort(), names = entries();
  await assert.rejects(updateService({ home: f.home, yes: true }, f.seams), /going back to release 1\.0\.0 is not finished\. Run dalan service go-back --yes/);
  assert.deepEqual(f.calls, [], 'the service was not touched');
  assert.deepEqual(f.journal(), journal);
  assert.deepEqual(entries(), names);
  assert.equal((await goBackService({ home: f.home, yes: true }, f.seams)).outcome, 'went_back');
  f.isBack('after the refused update');
});

test('checkpoints inside the data folder survive a go-back that was killed while that folder was away', async t => {
  const f = await updatedWithNewerData(t), saved = process.env.DALAN_WITNESS_DIR;
  t.after(() => { if (saved === undefined) delete process.env.DALAN_WITNESS_DIR; else process.env.DALAN_WITNESS_DIR = saved; });
  process.env.DALAN_WITNESS_DIR = path.join(f.home, '.local', 'share', 'checkpoints', 'deep');
  const folder = witnessRootFor(f.home);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'newest'), 'written after the update');
  killedGoBack(f, DATA_MOVED_ASIDE);
  assert.equal(fs.existsSync(path.join(f.home, '.local')), false);
  assert.equal(recoverService({ home: f.home, automatic: true }).outcome, 'recovered');
  assert.equal(fs.readFileSync(path.join(folder, 'newest'), 'utf8'), 'written after the update');
  assert.equal(fs.readFileSync(path.join(f.data, 'note.txt'), 'utf8'), 'before');
});

test('a go-back that cannot finish at one service start is finished by a later one', async t => {
  const f = await updatedWithNewerData(t), copy = fs.copyFileSync;
  const full = t.mock.method(fs, 'copyFileSync', (from, to, ...rest) => {
    if (to.includes('.local.restore-')) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    return copy(from, to, ...rest);
  });
  await assert.rejects(goBackService({ home: f.home, yes: true }, f.seams), /no space left.*Run dalan service go-back --yes again|no space left/s);
  for (const start of ['first', 'second']) assert.equal(recoverService({ home: f.home, automatic: true }).outcome, 'held', start);
  assert.equal(f.journal().owner_go_back, true);
  full.mock.restore();
  assert.equal(recoverService({ home: f.home, automatic: true }).outcome, 'recovered');
  f.isBack('third start');
});

test('go-back works after an update that also converted a settings file, which the owner then edited', async t => {
  const f = await updatedWithNewerData(t), limits = path.join(f.home, '.config/dot-bridge/limits.json');
  // As if the update had come from 0.9.90: releases between it and this one convert limits.json.
  const journal = path.join(f.done.kept, 'update-transaction.json'), tx = JSON.parse(fs.readFileSync(journal, 'utf8'));
  const manifest = path.join(f.oldRepo, 'package.json');
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')), version: '0.9.90' }));
  fs.writeFileSync(journal, JSON.stringify({ ...tx, oldVersion: '0.9.90' }), { mode: 0o600 });
  fs.writeFileSync(limits, JSON.stringify({ worker_max_claims: { w: 3 } }), { mode: 0o600 });
  assert.equal((await goBackService({ home: f.home, yes: true }, f.seams)).outcome, 'went_back');
  assert.equal(fs.existsSync(limits), false, 'the settings are those from before the update');
  f.isBack('after a converted settings file');
});

test('go-back does not start, or delete anything, while an earlier restore has left a folder', async t => {
  const f = await updatedWithNewerData(t), left = path.join(f.home, '.local.restore-4242');
  fs.mkdirSync(left); fs.writeFileSync(path.join(left, 'only-copy'), 'x');
  await assert.rejects(goBackService({ home: f.home, yes: true }, f.seams), error => error.message.includes(left) && /Nothing was changed/.test(error.message));
  assert.deepEqual(f.calls, [], 'the service was not touched');
  assert.equal(f.journal(), null);
  assert.equal(fs.readFileSync(path.join(left, 'only-copy'), 'utf8'), 'x');
  assert.equal(fs.readFileSync(path.join(f.data, 'note.txt'), 'utf8'), 'after');
  fs.rmSync(left, { recursive: true });
  assert.equal((await goBackService({ home: f.home, yes: true }, f.seams)).outcome, 'went_back');
  f.isBack('after the folder was moved away');
});

test('the older release stays installed for as long as its saved copy exists', async t => {
  const f = await updatedWithNewerData(t), versions = path.join(f.home, 'versions'), old = path.join(versions, '1.0.0');
  const journal = path.join(f.done.kept, 'update-transaction.json'), tx = JSON.parse(fs.readFileSync(journal, 'utf8'));
  for (const v of ['1.0.0', '1.0.2', '1.0.3', '1.0.4']) fs.mkdirSync(path.join(versions, v), { recursive: true });
  fs.writeFileSync(journal, JSON.stringify({ ...tx, oldRepo: old }), { mode: 0o600 });
  pruneReleases(f.home, '1.0.4', '1.0.3', null);
  assert.ok(fs.existsSync(old));
  fs.rmSync(f.done.kept, { recursive: true });
  pruneReleases(f.home, '1.0.4', '1.0.3', null);
  assert.equal(fs.existsSync(old), false);
});

test('a saved copy that differs from the stopped service stops a change of the data format before the switch', async t => {
  const f = formatChangeFixture(t), file = path.join(f.home, '.local/share/dot-bridge/note.txt');
  fs.writeFileSync(file, 'one', { mode: 0o600 });
  const copy = fs.copyFileSync;
  t.mock.method(fs, 'copyFileSync', (src, dst, ...rest) => { copy(src, dst, ...rest); if (src === file) fs.writeFileSync(dst, 'two'); });
  f.seams.probeService = async () => ({ version: '1.0.0', catalogs: f.catalogs, schema_version: SUPPORTED_SCHEMA_VERSION, enable_workspace: false });
  await assert.rejects(updateService({ home: f.home, yes: true }, f.seams), /saved copy does not match the stopped service/);
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.oldRepo);
  assert.equal(fs.readFileSync(file, 'utf8'), 'one');
  assert.deepEqual(f.calls, ['stop', 'stop', 'daemon-reload', 'restart'], 'the old release was started again');
});

test('an update that does not fit on the disk stops before anything is installed, in plain words', async t => {
  const f = fixture(t);
  seedDatabase(f.home);
  f.seams.freeBytes = () => 200e6;
  f.seams.installRelease = async () => { throw new Error('must not install'); };
  await assert.rejects(updateService({ home: f.home }, f.seams), /needs about 0\.3 GB of free disk space and 0\.2 GB is free/);
  assert.equal(f.result().outcome, 'not_enough_disk_space');
  assert.match(f.result().message, /Nothing was changed\. Free some space, then try again\./);
  assert.deepEqual(f.calls, []);
  assert.equal(f.journal(), null);
  assert.equal(fs.existsSync(path.join(f.home, 'update-failed.json')), false);
});

// --- drain counts and carried uncertainty ---
import { carriedUncertain } from '../src/service-update-rehearsal.mjs';

test('the update result records the drain reply and what stays uncertain across the cutover', async t => {
  const f = fixture(t);
  let up = false;
  f.seams.controlService = async (_r, action) => { f.calls.push(action); if (action === 'restart') up = true; };
  f.seams.probeService = async () => ({ version: up ? '1.0.1' : '1.0.0', catalogs: f.catalogs, restart_drain: true, enable_workspace: false });
  const drain = { phase: 'sealed', already_quiesced: false, in_flight_at_start: { admitted_in_flight: 2, delivery_in_flight: 1, host_checks_unverified: 0 }, in_flight_at_seal: { admitted_in_flight: 0, delivery_in_flight: 0, host_checks_unverified: 0 } };
  f.seams.sealServiceRestart = async () => drain;
  f.seams.carriedUncertain = () => ({ uncertain_deliveries: 3, uncertain_deliveries_terminal: 1 });
  const done = await updateService({ home: f.home }, f.seams);
  assert.equal(done.outcome, 'updated');
  assert.deepEqual(f.result().drain, drain);
  assert.deepEqual(f.result().carried_uncertain, { uncertain_deliveries: 3, uncertain_deliveries_terminal: 1 });
});

test('the carried uncertain count is read after the old service stops and before the switch', async t => {
  const f = fixture(t), order = [];
  let up = false;
  f.seams.controlService = async (_r, action) => { order.push(action); if (action === 'restart') up = true; };
  f.seams.probeService = async () => ({ version: up ? '1.0.1' : '1.0.0', catalogs: f.catalogs, enable_workspace: false });
  f.seams.carriedUncertain = () => { order.push('count'); return { uncertain_deliveries: 1, uncertain_deliveries_terminal: 0 }; };
  assert.equal((await updateService({ home: f.home }, f.seams)).outcome, 'updated');
  assert.deepEqual(order.slice(0, 3), ['stop', 'count', 'daemon-reload']);
});

test('old uncertain rows do not block an update, and a bridge that cannot report them still updates', async t => {
  const f = fixture(t);
  let up = false;
  f.seams.controlService = async (_r, action) => { f.calls.push(action); if (action === 'restart') up = true; };
  f.seams.probeService = async () => ({ version: up ? '1.0.1' : '1.0.0', catalogs: f.catalogs, enable_workspace: false });
  f.seams.carriedUncertain = () => { throw new Error('unreadable'); };
  const done = await updateService({ home: f.home }, f.seams);
  assert.equal(done.outcome, 'updated');
  assert.equal(done.carried_uncertain, undefined);
  assert.equal(done.drain, undefined);
});

test('carriedUncertain counts uncertain notifications read-only', t => {
  const home = mk(t);
  assert.equal(carriedUncertain(home), null);
  seedDatabase(home);
  assert.deepEqual(carriedUncertain(home), { uncertain_deliveries: 0, uncertain_deliveries_terminal: 0 });
});

test('the drain script prints one DRAIN_RESULT line for the updater', () => {
  const source = fs.readFileSync(path.join(root, 'scripts/upgrade-drain.mjs'), 'utf8');
  assert.match(source, /console\.log\(`DRAIN_RESULT \$\{JSON\.stringify\(\{phase:/);
});

// --- rollback receipt ---
const readbackProbe = (f, state) => async () => state.back
  ? { version: '1.0.0', catalogs: f.catalogs, schema_version: 83, issuer_generation: 'kid-old' }
  : { version: '1.0.0', catalogs: f.catalogs, schema_version: 83, issuer_generation: 'kid-old', restart_drain: true };

test('a rolled-back result carries the serving, artifact, executable and store groups read back after the restart', async t => {
  const f = fixture(t), state = { back: false };
  let restarts = 0;
  f.seams.controlService = async (_r, action) => { f.calls.push(action); if (action === 'restart' && ++restarts === 1) throw new Error('injected restart failure'); if (restarts) state.back = true; };
  f.seams.probeService = readbackProbe(f, state);
  f.seams.sealServiceRestart = async () => ({ phase: 'sealed', in_flight_at_start: { admitted_in_flight: 1 }, in_flight_at_seal: { admitted_in_flight: 0 } });
  await assert.rejects(updateService({ home: f.home }, f.seams), /injected restart failure/);
  const r = f.result();
  assert.equal(r.outcome, 'rolled_back');
  assert.deepEqual(r.rollback_receipt.serving, { version: '1.0.0', schema_version: 83, issuer_generation: 'kid-old' });
  assert.deepEqual(r.rollback_receipt.artifact, { repo: f.oldRepo, release_integrity: 'sha512-old' });
  assert.deepEqual(r.rollback_receipt.executable, { package_version: '1.0.0', current_link: f.oldRepo });
  assert.equal(r.rollback_receipt.store.database_restored, true);
  assert.equal(r.rollback_receipt.store.drain.phase, 'sealed');
});

test('a rollback that restart-failed before the switch reports the database as not restored', async t => {
  const f = fixture(t), state = { back: true };
  f.seams.controlService = async (_r, action) => { f.calls.push(action); if (action === 'stop' && f.calls.length === 1) throw new Error('injected stop failure'); };
  f.seams.probeService = readbackProbe(f, state);
  await assert.rejects(updateService({ home: f.home }, f.seams), /injected stop failure/);
  const r = f.result();
  assert.equal(r.rollback_receipt.store.database_restored, false);
  assert.equal(r.rollback_receipt.store.drain, null);
});

test('a rollback whose restore fails part way reports the database as unknown, never as not restored', async t => {
  const f = fixture(t), state = { back: false }, unitDir = path.join(f.home, 'systemd/user');
  let restarts = 0, stops = 0;
  f.seams.controlService = async (_r, action) => {
    f.calls.push(action);
    if (action === 'restart' && ++restarts === 1) throw new Error('injected restart failure');
    if (action === 'stop' && ++stops === 2) fs.chmodSync(unitDir, 0o500); // the restore selects the old release, then cannot write the unit file
  };
  f.seams.probeService = readbackProbe(f, state);
  f.seams.sealServiceRestart = async () => ({ phase: 'sealed' });
  try { await assert.rejects(updateService({ home: f.home }, f.seams), /rollback failed/); } finally { fs.chmodSync(unitDir, 0o700); }
  const r = f.result();
  assert.equal(r.outcome, 'rollback_failed');
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.oldRepo, 'the restore had started: the old release is already selected');
  assert.equal(r.rollback_receipt.store.database_restored, null);
  assert.match(r.rollback_receipt.store.database_restore_note, /failed part way.*unknown/);
});

test('recovery after a crash records a rollback receipt in the next result', async t => {
  const f = fixture(t), state = { back: false };
  let restarts = 0, failProbe = true;
  f.seams.controlService = async (_r, action) => { f.calls.push(action); if (action === 'restart' && ++restarts === 1) throw new Error('injected restart failure'); };
  f.seams.probeService = async () => { if (restarts >= 1 && failProbe) throw new Error('old service down'); return { version: '1.0.0', catalogs: f.catalogs, schema_version: 83, issuer_generation: 'kid-old' }; };
  await assert.rejects(updateService({ home: f.home }, f.seams), /rollback failed/);
  assert.equal(f.result().outcome, 'rollback_failed');
  assert.equal(f.result().rollback_receipt.serving, null, 'nothing was read back, so nothing is claimed');
  assert.ok(f.journal(), 'the journal remains for recovery');
  failProbe = false; f.seams.latestRelease = async () => ({ name: '@tnunamak/dalan', version: '1.0.0', dist: { integrity: 'sha512-fixture' } });
  const next = await updateService({ home: f.home }, f.seams);
  assert.equal(next.outcome, 'up_to_date');
  const r = f.result();
  assert.deepEqual(r.rollback_receipt.serving, { version: '1.0.0', schema_version: 83, issuer_generation: 'kid-old' });
  assert.equal(r.rollback_receipt.store.database_restored, true);
  assert.equal(r.rollback_receipt.executable.package_version, '1.0.0');
  assert.equal(f.journal(), null);
});
