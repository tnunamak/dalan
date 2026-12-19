import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// All reads from the diagnostic go to throwaway homes. This preload also
// refuses database opens, connection attempts or handing the command to a
// different executable, so the assertions are not just about its output.
const sqliteGuard = new URL('./lib/sqlite-open-guard.mjs', import.meta.url).href;
const tripwires = 'data:text/javascript,' + encodeURIComponent(`
  import { registerHooks, syncBuiltinESMExports } from 'node:module';
  import child from 'node:child_process';
  import fs from 'node:fs';
  import net from 'node:net';
  import os from 'node:os';
  import { guardSqliteOpens } from ${JSON.stringify(sqliteGuard)};
  const trip = name => { process.stderr.write('readiness unexpectedly invoked ' + name); throw Error('readiness unexpectedly invoked ' + name); };
  // The hosted uid may not have a passwd entry. Only unit generation needs
  // the operator home to choose a stable Node path; keep it in this fixture.
  if (process.argv[2] === 'service' && process.argv[3] === 'install' &&
      process.argv.slice(4).includes('--write-units-only')) {
    os.userInfo = () => ({ homedir: process.env.HOME });
  }
  for (const operation of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) child[operation] = () => trip(operation);
  net.Socket.prototype.connect = () => trip('network or admin socket');
  net.Server.prototype.listen = () => trip('network listener/port probe');
  registerHooks({ resolve(specifier, context, next) {
    if (specifier === '@tnunamak/gozar' || specifier.startsWith('@tnunamak/gozar/')) return trip('provider import');
    return next(specifier, context);
  } });
  guardSqliteOpens(() => trip('SQLite'));
  for (const operation of ['openSync', 'readFileSync']) {
    const actual = fs[operation];
    fs[operation] = (target, ...options) => {
      if (/(?:^|\\/)(?:resource-url|bridge\\.db|as\\.sqlite|operator\\.key|acp-secret|home-owner\\.sqlite)(?:$|[-.])/.test(String(target))) trip('private file read');
      return actual(target, ...options);
    };
  }
  if (process.argv[2] === 'doctor') {
    for (const operation of ['writeFileSync', 'appendFileSync', 'renameSync', 'unlinkSync', 'mkdirSync', 'rmSync']) {
      fs[operation] = () => trip('filesystem ' + operation);
    }
    const open = fs.openSync;
    fs.openSync = (target, flags, ...options) => {
      if (typeof flags === 'string' ? !['r','rs','sr'].includes(flags)
        : (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC))) trip('filesystem write/open');
      return open(target, flags, ...options);
    };
  }
  syncBuiltinESMExports();
`);

const cli = fileURLToPath(new URL('../bin/dalan.mjs', import.meta.url));
function makeHome(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dalan-offline-doctor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function receipt(home, value, { mode = 0o600, config = 'dalan' } = {}) {
  const dir = path.join(home, '.config', config);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'service-install.json');
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode });
  fs.chmodSync(file, mode);
  return file;
}
const record = home => ({ schema_version: 1, home, unit: 'fixture-unit', origin: 'https://fixture.invalid' });
const launch = (home, args = ['--readiness', '--json'], selected = home) => spawnSync(
  process.execPath, ['--import', tripwires, cli, 'doctor', ...args],
  { encoding: 'utf8', env: { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), DALAN_HOME: selected, NO_COLOR: '1' } },
);
const launchUnits = (operator, args, selected='') => spawnSync(
  process.execPath, ['--import', tripwires, cli, 'service', 'install', '--write-units-only', ...args],
  { encoding: 'utf8', env: { HOME: operator, XDG_CONFIG_HOME: path.join(operator, '.config'), DALAN_HOME: selected, NO_COLOR: '1' } },
);

test('OwnerInstallDoesNotImportProviderOrProbe', t => {
  const operator = makeHome(t), home = path.join(operator, 'plan-only-home');
  const args = ['--home', home, '--worker', 'fictional-worker', '--no-auto-update'];
  const fresh = launchUnits(operator, [...args, '--json']);
  assert.equal(fresh.status, 0, fresh.stderr);
  const planned = JSON.parse(fresh.stdout);
  assert.equal(planned.started, false);
  assert.equal(planned.route, null);
  assert.equal(planned.port_checked, false);
  assert.equal(planned.target, '127.0.0.1:8789');
  assert.equal(Object.hasOwn(planned, 'resource_url_file'), false);
  assert.equal(fs.existsSync(home), false, 'offline unit preparation creates no bridge home');
  const unitDir = process.platform === 'darwin' ? path.join(operator, 'Library', 'LaunchAgents')
    : path.join(operator, '.config', 'systemd', 'user');
  assert(planned.units.length > 0);
  assert(planned.units.every(unit => fs.lstatSync(path.join(unitDir, unit)).isFile()));

  const rerun = launchUnits(operator, args);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.match(rerun.stdout, /Local target: 127\.0\.0\.1:8789 \(not checked\)/);
  assert.match(rerun.stdout, /No service was started/);
  assert.doesNotMatch(rerun.stdout, /Connector URL|Public address/);

  const dummy = makeHome(t), packageHome = makeHome(t);
  fs.mkdirSync(path.join(packageHome, 'bin'));
  fs.writeFileSync(path.join(packageHome, 'bin', 'dalan.mjs'), 'throw Error("wrong installer version");');
  fs.symlinkSync(packageHome, path.join(dummy, 'current'), 'dir');
  const help = launchUnits(operator, ['--help'], dummy);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--write-units-only/);
});

const json = (home, selected = home) => {
  const result = launch(home, undefined, selected);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
const LOCAL_STORAGE = { fstype: 'local', sync_markers: [], supported: true };
const report = (installation, reason, home_storage = LOCAL_STORAGE) => ({
  schema_version: 1, installation, reason, runtime: 'not-checked', managed_readiness: 'unqualified', home_storage,
  ...(installation === 'unknown' ? {} : { managed_entries: 'unrecorded', artifact_pin:null, worker_mcp:'not_checked', requester_mcp:'not_checked' }),
});


const restoreCli = fileURLToPath(new URL('../src/restore-check.mjs', import.meta.url));
const restoreTripwires = 'data:text/javascript,' + encodeURIComponent(`
  import { syncBuiltinESMExports } from 'node:module';
  import child from 'node:child_process';
  import fs from 'node:fs';
  import net from 'node:net';
  import path from 'node:path';
  import { guardSqliteOpens } from ${JSON.stringify(sqliteGuard)};
  const trip = name => { throw Error('restore check unexpectedly invoked ' + name); };
  guardSqliteOpens((file, options) => {
    if (process.env.DALAN_TEST_FORBID_RESTORE_OPEN === '1') trip('SQLite before refusing the archive');
    if (file !== path.join(process.argv[2], 'bridge.db') || options?.readOnly !== true) {
      trip('an unexpected or writable SQLite open');
    }
  });
  for (const operation of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) child[operation] = () => trip(operation);
  for (const operation of ['appendFileSync', 'writeFileSync', 'mkdirSync', 'renameSync', 'rmSync', 'unlinkSync']) {
    fs[operation] = () => trip(operation);
  }
  net.Socket.prototype.connect = () => trip('network or admin socket');
  net.Server.prototype.listen = () => trip('network listener');
  globalThis.fetch = () => trip('fetch');
  syncBuiltinESMExports();
`);

test('MissingOrStaleWitnessIsArchiveOnly: a successful restore check is not activation evidence', t => {
  const root = makeHome(t), data = path.join(root, 'data'), config = path.join(root, 'config');
  fs.mkdirSync(data); fs.mkdirSync(config);
  const file = path.join(data, 'bridge.db');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA user_version=49; CREATE TABLE assignments(request_id TEXT PRIMARY KEY, status TEXT)');
    db.prepare('INSERT INTO assignments VALUES(?,?)').run('archive_fixture_done', 'finished');
  } finally { db.close(); }
  const before = fs.readFileSync(file);
  for (const args of [[], ['archive_fixture_done']]) {
    const child = spawnSync(process.execPath, ['--import', restoreTripwires, restoreCli, data, config, ...args],
      { encoding: 'utf8', env: { HOME: root, NO_COLOR: '1' }, timeout: 12000 });
    assert.equal(child.status, 0, child.error?.message ?? child.stderr);
    const result = JSON.parse(child.stdout);
    assert.equal(result.bridge_db, 'ok');
    assert.equal(result.schema, 49);
    assert.deepEqual(result.restore_qualification, {
      status: 'archive-only',
      independent_latest_history: 'not-verified',
      previous_writer_stop: 'not-verified',
      target_requalification: 'not-verified',
    });
    if (args.length) assert.deepEqual(result.request, { request_id: args[0], status: 'finished' });
    else assert.equal(result.assignments, 1);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(fs.readdirSync(data), ['bridge.db']);
    assert.deepEqual(fs.readdirSync(config), []);
  }
});

test('RestoreCheckRefusesSQLiteSidecarsBeforeOpeningAnyDatabase', t => {
  const root = makeHome(t), data = path.join(root, 'data'), config = path.join(root, 'config');
  fs.mkdirSync(data); fs.mkdirSync(config);
  const database = path.join(data, 'bridge.db');
  const archive = Buffer.from('inert archive placeholder');
  const marker = Buffer.from('inert sidecar marker, never interpreted');
  fs.writeFileSync(database, archive);
  for (const [dir, name] of [
    [data, 'bridge.db-wal'],
    [config, 'as.sqlite-journal'],
    [config, 'workers-audit-checkpoint.sqlite-shm'],
  ]) {
    const sidecar = path.join(dir, name);
    fs.writeFileSync(sidecar, marker);
    const child = spawnSync(process.execPath, ['--import', restoreTripwires, restoreCli, data, config], {
      encoding: 'utf8', env: { HOME: root, NO_COLOR: '1', DALAN_TEST_FORBID_RESTORE_OPEN: '1' }, timeout: 12000,
    });
    assert.equal(child.status, 1, child.error?.message ?? child.stderr);
    assert.equal(child.stdout, '', 'a refused archive must not have a success report');
    assert.ok(child.stderr.includes('archive-sqlite-sidecar: ' + name + ';'), child.stderr);
    assert.doesNotMatch(child.stderr, /unexpectedly invoked/);
    assert.deepEqual(fs.readFileSync(database), archive);
    assert.deepEqual(fs.readFileSync(sidecar), marker);
    assert.deepEqual(fs.readdirSync(data).sort(), dir === data ? ['bridge.db', name].sort() : ['bridge.db']);
    assert.deepEqual(fs.readdirSync(config), dir === config ? [name] : []);
    fs.rmSync(sidecar);
  }
});

test('DoctorReadsImmutableProjectionWithoutEffects', t => {
  const home = makeHome(t);
  const file = receipt(home, record(home));
  const dummy = makeHome(t);
  fs.mkdirSync(path.join(dummy, 'bin'));
  fs.writeFileSync(path.join(dummy, 'bin', 'dalan.mjs'), 'throw Error("wrong diagnostic version");');
  fs.symlinkSync(dummy, path.join(home, 'current'), 'dir');
  const config = path.dirname(file);
  for (const name of ['bridge.db', 'home-owner.sqlite', 'operator.key', 'acp-secret']) {
    fs.writeFileSync(path.join(config, name), 'inert sentinel, not a credential', { mode: 0o600 });
  }
  const snapshot = () => fs.readdirSync(config).sort().map(name => {
    const entry = path.join(config, name), st = fs.statSync(entry);
    return [name, st.mode, st.ino, st.mtimeNs ?? st.mtimeMs, fs.readFileSync(entry).toString('hex')];
  });
  const before = snapshot();
  const first = launch(home);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stderr, '', 'a swallowed attempt to open SQLite, probe or read a token still fails');
  assert.deepEqual(JSON.parse(first.stdout), report('recorded', 'installer-record-present'));
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(fs.readdirSync(home).sort(), ['.config', 'current']);
  receipt(home, { ...record(home), schema_version: 2 });
  const unknown = launch(home);
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.equal(unknown.stderr, '');
  assert.deepEqual(JSON.parse(unknown.stdout), report('unknown', 'installer-record-unusable'));
  receipt(home, { ...record(home), enrollment_pending: true });
  assert.deepEqual(json(home), report('enrollment-pending', 'installer-enrollment-pending'));
  const plain = launch(home, ['--readiness']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /enrollment is pending/i);
  assert.match(plain.stdout, /running state was not checked/i);
  assert.doesNotMatch(plain.stdout, /fixture.invalid|fixture-unit/);
});

test('DoctorReadinessSeparatesPreparedAndCompletedInstall', t => {
  const home = makeHome(t);
  receipt(home, { ...record(home), install_phase: 'prepared' });
  assert.deepEqual(json(home), report('prepared', 'installer-install-prepared'));
  receipt(home, { ...record(home), install_phase: 'completed' });
  assert.deepEqual(json(home), report('completed', 'installer-install-completed'));
  const guide = fs.readFileSync(new URL('../docs/service-setup.md', import.meta.url), 'utf8');
  const proof = guide.split('### Verify the first job in four steps')[1]?.split('### More workers and advanced setup')[0];
  assert.equal(typeof proof, 'string');
  assert.match(proof, /installation: completed.*runtime: not-checked.*managed_readiness: unqualified/);
  assert.match(proof, /Running bridge:.*dalan status --json/);
  assert.match(proof, /actual worker client.*list_pending.*without claiming a job/);
  assert.match(proof, /dalan wait REQUEST_ID.*dalan get REQUEST_ID --json/);
  assert.match(proof, /same request ID with.*report\.outcome: completed.*requested report text/);
  receipt(home, { ...record(home), install_phase: 'completed', enrollment_pending: true });
  assert.deepEqual(json(home), report('enrollment-pending', 'installer-enrollment-pending'));
  receipt(home, { ...record(home), install_phase: 'assume-ready' });
  assert.deepEqual(json(home), report('unknown', 'installer-record-unusable'));
});

test('DoctorRejectsStaleInstallPlanBinding', t => {
  const home = makeHome(t);
  const prepared = {
    ...record(home), port: 12345, target: '127.0.0.1:12345',
    enable_workspace: false, enable_t3: false, workers: ['fixture-worker'],
  };
  const tuple = [1, home, prepared.origin, prepared.port, prepared.target, false, false, prepared.unit, prepared.workers];
  const fingerprint = createHash('sha256').update(JSON.stringify(['dalan-install-scope-v1', ...tuple])).digest('hex');
  const completed = { ...prepared, install_plan_sha256: fingerprint, install_phase: 'completed' };
  receipt(home, completed);
  assert.deepEqual(json(home), report('completed', 'installer-install-completed'));
  // Mutable local bookkeeping does not rebind the inspected configuration.
  receipt(home, { ...completed, auto_update: false, route_handle: { id: 'fixture-record' } });
  assert.deepEqual(json(home), report('completed', 'installer-install-completed'));
  for (const change of [
    { unit: 'different-fixture-label' }, { workers: ['other-fixture-worker'] },
    { install_plan_sha256: 'not-a-fingerprint' },
  ]) {
    receipt(home, { ...completed, ...change });
    assert.deepEqual(json(home), report('unknown', 'installer-plan-binding-mismatch'));
  }
});

test('DoctorDoesNotTreatCopiedInstallHomeAsSame', t => {
  const home = makeHome(t);
  const base = { ...record(home), install_phase: 'completed' };
  const file = receipt(home, base);
  const config = path.dirname(file);
  const a = fs.lstatSync(home, { bigint: true }), b = fs.lstatSync(config, { bigint: true });
  const observed = ['dalan-install-home-v1', home, config, a.uid, a.dev, a.ino, b.dev, b.ino].map(String);
  const bound = { ...base, install_home_sha256: createHash('sha256').update(JSON.stringify(observed)).digest('hex') };
  receipt(home, bound);
  assert.deepEqual(json(home), report('completed', 'installer-install-completed'));
  const sameBytes = fs.readFileSync(file);
  fs.renameSync(config, config + '-fixture-old');
  fs.mkdirSync(config, { mode: 0o700 });
  fs.writeFileSync(file, sameBytes, { mode: 0o600 });
  assert.deepEqual(fs.readFileSync(file), sameBytes);
  assert.deepEqual(json(home), report('unknown', 'installer-home-binding-mismatch'));
});

test('DoctorReadinessKeepsMissingAndUntrustedMetadataUnknown', t => {
  const home = makeHome(t);
  assert.deepEqual(json(home, ''), report('unknown', 'no-bridge-home', null));
  assert.deepEqual(json(home), report('unknown', 'installer-record-missing'));
  for (const value of [
    '{{broken', { ...record(home), schema_version: 2 }, { ...record(home), home: '/elsewhere' },
    { ...record(home), enrollment_pending: 'yes' }, ' '.repeat(70_000),
  ]) {
    receipt(home, value);
    assert.deepEqual(json(home), report('unknown', 'installer-record-unusable'));
  }
  const file = receipt(home, record(home), { mode: 0o644 });
  assert.deepEqual(json(home), report('unknown', 'installer-record-unusable'));
  const foreign = makeHome(t);
  const other = receipt(foreign, record(foreign));
  fs.unlinkSync(file);
  fs.symlinkSync(other, file);
  assert.deepEqual(json(home), report('unknown', 'installer-record-unusable'));
});

test('DoctorReadinessUsesTheSelectedHomeAndCannotRunOtherDoctorModes', t => {
  const shell = makeHome(t), selected = makeHome(t);
  receipt(selected, record(selected), { config: 'dot-bridge' });
  fs.mkdirSync(path.join(shell, '.config', 'dalan'), { recursive: true, mode: 0o700 }); // private like an installed home, whatever the umask
  fs.writeFileSync(path.join(shell, '.config', 'dalan', 'home'), selected + '\n');
  assert.deepEqual(json(shell, ''), report('recorded', 'installer-record-present'));
  assert.deepEqual(json(shell, shell), report('unknown', 'installer-record-missing'));
  for (const flags of [['--auth'], ['--checks'], ['--worker', 'fake'], ['--readiness']]) {
    const result = launch(shell, ['--readiness', '--json', ...flags]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(result.stderr).error, /cannot be combined|only.*--json/i);
  }
});

test('W6b-01: readiness shows home storage; storage that is not supported names itself and is never ready', async t => {
  const { withHomeStorage, formatServiceReadiness } = await import('../src/service-readiness.mjs');
  const home = makeHome(t);
  receipt(home, { ...record(home), install_phase: 'completed' });
  assert.equal(json(home).home_storage.supported, true);
  // A sync marker makes the home unsupported: the reason names storage, the record's reason is kept, and readiness stays unqualified.
  fs.mkdirSync(path.join(home, '.stfolder'));
  const marked = json(home);
  assert.equal(marked.reason, 'home-storage-unsupported');
  assert.equal(marked.installer_reason, 'installer-install-completed');
  assert.equal(marked.home_storage.supported, false);
  assert.match(marked.home_storage.sync_markers.join(' '), /Syncthing/);
  assert.equal(marked.managed_readiness, 'unqualified');
  assert.match(formatServiceReadiness(marked), /local, unsynced disk/);
  // Unobserved storage is never reported as fine.
  const unknown = withHomeStorage({ ...report('completed', 'installer-install-completed', undefined) }, home,
    () => ({ fstype: 'unknown', sync_markers: [], supported: 'unknown', reason: 'not observed here' }));
  assert.deepEqual([unknown.reason, unknown.home_storage.supported, unknown.managed_readiness], ['home-storage-not-observed', 'unknown', 'unqualified']);
  const failed = withHomeStorage(report('completed', 'installer-install-completed'), home, () => { throw new Error('boom'); });
  assert.equal(failed.reason, 'home-storage-not-observed');
  assert.match(formatServiceReadiness(unknown), /could not be observed/);
});
