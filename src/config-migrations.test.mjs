import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG_MIGRATIONS, migrationsBetween, planConfigMigrations, applyConfigMigrations, compareVersions } from './config-migrations.mjs';
import { attestationProblem } from './publisher-credential.mjs';
import { loadRedeliveryLimits } from './store.mjs';
import { updateService } from './service-update.mjs';
import { updateFixture } from './test-support/service-update-fixture.mjs';

// The real path: the update checks the candidate's path against its real path, and a temp folder can sit behind a link.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-config-migrations-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const publisher = {
  schema: 'dalan.publisher_credential.v1', service: 'github', custody: 'owner', principal: 'dalan-publisher', credential_kind: 'fine_grained_pat',
  credential_id: 'sha256:0123456789abcdef', generation: 1, repositories: ['owner/repo'], permissions: ['contents:write'],
};
const legacyPublisher = { ...publisher, reserved_namespace: 'refs/heads/dalan/', installed_at: '2026-12-01T10:00:00.000Z', attested_at: '2026-12-01T10:00:05.000Z' };
const legacyLimits = { max_claimed_outer_assignments: 8, worker_post_start_hold_ms: { dot: 120000, muse: 60000 }, worker_max_claims: { dot: 3, other: 2 } };

function home(files = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'home-'));
  const config = path.join(dir, '.config', 'dot-bridge');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  for (const [name, value] of Object.entries(files)) { fs.writeFileSync(path.join(config, name), JSON.stringify(value), { mode: 0o600 }); fs.chmodSync(path.join(config, name), 0o600); }
  return { dir, file: name => path.join(config, name), read: name => JSON.parse(fs.readFileSync(path.join(config, name), 'utf8')), list: () => fs.readdirSync(config).sort() };
}
const byId = (report, id) => report.find(entry => entry.id === id);
const PUB = '0.9.90-publisher-strict', LIM = '0.9.90-limits-start-window';

test('each migration names an id, a from-version and a to-version, and runs only on an update across its to-version', () => {
  for (const m of CONFIG_MIGRATIONS) { assert.match(m.id, /^\d+\.\d+\.\d+-[a-z-]+$/); assert.equal(compareVersions(m.from, m.to), -1); }
  assert.deepEqual(migrationsBetween('0.9.89', '0.9.90').map(m => m.id), [PUB, LIM]);
  assert.deepEqual(migrationsBetween('0.9.85', '0.9.91').map(m => m.id), [PUB, LIM]);
  assert.deepEqual(migrationsBetween('0.9.90', '0.9.91'), [], 'already past its to-version');
  assert.deepEqual(migrationsBetween('0.9.88', '0.9.89'), [], 'not yet at its to-version');
});

test('publisher.json dry run says what would change and writes nothing', () => {
  const h = home({ 'publisher.json': legacyPublisher });
  const before = fs.readFileSync(h.file('publisher.json'), 'utf8'), files = h.list();
  const entry = byId(planConfigMigrations({ home: h.dir, fromVersion: '0.9.89', toVersion: '0.9.90' }), PUB);
  assert.equal(entry.status, 'planned');
  assert.deepEqual(entry.changes, ['remove installed_at (a timestamp 0.9.90 no longer accepts)', 'remove attested_at (a timestamp 0.9.90 no longer accepts)', 'set reserved_namespace to refs/heads/dalan/v1/']);
  assert.equal(fs.readFileSync(h.file('publisher.json'), 'utf8'), before);
  assert.deepEqual(h.list(), files, 'no backup or temp file');
});

test('publisher.json apply keeps a 0600 backup, writes an accepted file 0600 and reads it back', () => {
  const h = home({ 'publisher.json': legacyPublisher });
  assert.equal(attestationProblem(legacyPublisher), 'unknown field "installed_at"', 'the file 0.9.89 left is refused by this release');
  const before = fs.readFileSync(h.file('publisher.json'), 'utf8');
  const entry = byId(applyConfigMigrations({ home: h.dir, fromVersion: '0.9.89', toVersion: '0.9.90', now: Date.parse('2026-12-18T12:00:00Z') }), PUB);
  assert.equal(entry.status, 'applied');
  assert.equal(fs.statSync(h.file('publisher.json')).mode & 0o777, 0o600);
  assert.equal(attestationProblem(h.read('publisher.json')), null, 'the migrated file is accepted');
  assert.deepEqual(h.read('publisher.json'), { ...publisher, reserved_namespace: 'refs/heads/dalan/v1/' });
  assert.equal(path.dirname(entry.backup), path.dirname(h.file('publisher.json')));
  assert.equal(fs.statSync(entry.backup).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(entry.backup, 'utf8'), before, 'the backup is the file as it was');
  assert.ok(!h.list().some(name => name.endsWith('.tmp')), 'no temp file is left');
});

test('publisher.json migration run again changes nothing and writes no second backup', () => {
  const h = home({ 'publisher.json': legacyPublisher });
  applyConfigMigrations({ home: h.dir, fromVersion: '0.9.89', toVersion: '0.9.90' });
  const after1 = fs.readFileSync(h.file('publisher.json'), 'utf8'), files = h.list();
  const entry = byId(applyConfigMigrations({ home: h.dir, fromVersion: '0.9.89', toVersion: '0.9.90' }), PUB);
  assert.equal(entry.status, 'unchanged'); assert.deepEqual(entry.changes, []); assert.equal(entry.backup, undefined);
  assert.equal(fs.readFileSync(h.file('publisher.json'), 'utf8'), after1);
  assert.deepEqual(h.list(), files);
});

test('publisher.json with an unknown key that is not a timestamp is refused and nothing changes', () => {
  for (const extra of [{ token: 'ghp_secret' }, { installed_at: 'yesterday' }, { notes: '2026-12-01T10:00:00Z' }]) {
    const h = home({ 'publisher.json': { ...legacyPublisher, ...extra }, 'limits.json': legacyLimits });
    const before = h.list().map(name => fs.readFileSync(h.file(name), 'utf8'));
    for (const run of [planConfigMigrations, applyConfigMigrations])
      assert.throws(() => run({ home: h.dir, fromVersion: '0.9.89', toVersion: '0.9.90' }), err => err.code === 'config_migration_refused' && /publisher\.json has the field/.test(err.message) && !err.message.includes('ghp_secret'), JSON.stringify(extra));
    assert.deepEqual(h.list().map(name => fs.readFileSync(h.file(name), 'utf8')), before, 'neither file changed: every file is planned before any is written');
  }
});

test('limits.json dry run says what would change and writes nothing', () => {
  const h = home({ 'limits.json': legacyLimits });
  const before = fs.readFileSync(h.file('limits.json'), 'utf8'), files = h.list();
  const entry = byId(planConfigMigrations({ home: h.dir, fromVersion: '0.9.89', toVersion: '0.9.90' }), LIM);
  assert.equal(entry.status, 'planned');
  assert.deepEqual(entry.changes, ['set worker_start_window_ms.dot to 120000 (its worker_post_start_hold_ms)', 'set worker_start_window_ms.muse to 60000 (its worker_post_start_hold_ms)', 'remove worker_max_claims.dot (its start window now applies)']);
  assert.equal(fs.readFileSync(h.file('limits.json'), 'utf8'), before);
  assert.deepEqual(h.list(), files);
  assert.equal(byId(planConfigMigrations({ home: h.dir, fromVersion: '0.9.89', toVersion: '0.9.90' }), PUB).status, 'absent', 'a missing file stays missing');
});

test('limits.json apply keeps a 0600 backup, writes a file this release loads and reads it back', () => {
  const h = home({ 'limits.json': legacyLimits });
  const before = fs.readFileSync(h.file('limits.json'), 'utf8');
  const entry = byId(applyConfigMigrations({ home: h.dir, fromVersion: '0.9.89', toVersion: '0.9.90' }), LIM);
  assert.equal(entry.status, 'applied');
  assert.deepEqual(h.read('limits.json'), { max_claimed_outer_assignments: 8, worker_post_start_hold_ms: { dot: 120000, muse: 60000 }, worker_start_window_ms: { dot: 120000, muse: 60000 }, worker_max_claims: { other: 2 } });
  assert.equal(fs.statSync(h.file('limits.json')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(entry.backup).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(entry.backup, 'utf8'), before);
  const loaded = loadRedeliveryLimits(h.file('limits.json'));
  assert.deepEqual(loaded.workerStartWindowMs, { dot: 120000, muse: 60000 });
  assert.deepEqual(loaded.workerMaxClaims, { other: 2 });
});

test('limits.json migration run again changes nothing, and an owner-set start window is left as it is', () => {
  const h = home({ 'limits.json': legacyLimits });
  applyConfigMigrations({ home: h.dir, fromVersion: '0.9.89', toVersion: '0.9.90' });
  const after1 = fs.readFileSync(h.file('limits.json'), 'utf8'), files = h.list();
  const entry = byId(applyConfigMigrations({ home: h.dir, fromVersion: '0.9.89', toVersion: '0.9.90' }), LIM);
  assert.equal(entry.status, 'unchanged'); assert.equal(entry.backup, undefined);
  assert.equal(fs.readFileSync(h.file('limits.json'), 'utf8'), after1); assert.deepEqual(h.list(), files);
  const own = home({ 'limits.json': { worker_post_start_hold_ms: { dot: 120000 }, worker_start_window_ms: { dot: 30000 }, worker_max_claims: { dot: 3 } } });
  assert.equal(byId(planConfigMigrations({ home: own.dir, fromVersion: '0.9.89', toVersion: '0.9.90' }), LIM).status, 'unchanged');
});

test('limits.json with an unknown key that is not a timestamp is refused; a timestamp key is removed', () => {
  const h = home({ 'limits.json': { ...legacyLimits, worker_max_claim: { dot: 3 } } });
  const before = fs.readFileSync(h.file('limits.json'), 'utf8');
  assert.throws(() => applyConfigMigrations({ home: h.dir, fromVersion: '0.9.89', toVersion: '0.9.90' }), err => err.code === 'config_migration_refused' && /limits\.json has the key "worker_max_claim"/.test(err.message));
  assert.equal(fs.readFileSync(h.file('limits.json'), 'utf8'), before);
  const stamped = home({ 'limits.json': { max_claimed_outer_assignments: 2, edited_at: '2026-12-10T09:00:00Z' } });
  const entry = byId(applyConfigMigrations({ home: stamped.dir, fromVersion: '0.9.89', toVersion: '0.9.90' }), LIM);
  assert.deepEqual(entry.changes, ['remove edited_at (a timestamp no release reads)']);
  assert.deepEqual(stamped.read('limits.json'), { max_claimed_outer_assignments: 2 });
});

test('a file that is not owner-only is refused, not rewritten', () => {
  const h = home({ 'limits.json': legacyLimits });
  fs.chmodSync(h.file('limits.json'), 0o644);
  assert.throws(() => planConfigMigrations({ home: h.dir, fromVersion: '0.9.89', toVersion: '0.9.90' }), /limits\.json is not owner-only/);
  assert.equal(fs.statSync(h.file('limits.json')).mode & 0o777, 0o644);
});

function crossingFixture() {
  const f = updateFixture(root);
  fs.writeFileSync(path.join(f.repo, 'package.json'), JSON.stringify({ version: '0.9.89' }));
  const release = { name: '@tnunamak/dalan', version: '0.9.90', dist: { integrity: 'sha512-test' } };
  f.seams.latestRelease = async () => release;
  const probe = f.seams.probeCandidate;
  f.seams.probeCandidate = async (...args) => ({ ...(await probe(...args)), version: '0.9.90' });
  f.seams.rehearseMigration = async () => null;
  const config = path.join(f.home, '.config', 'dot-bridge');
  fs.writeFileSync(path.join(config, 'publisher.json'), JSON.stringify(legacyPublisher), { mode: 0o600 });
  fs.writeFileSync(path.join(config, 'limits.json'), JSON.stringify(legacyLimits), { mode: 0o600 });
  return { ...f, config };
}

test('dalan service update --check prints the config migrations the update would run, and changes nothing', async () => {
  const f = crossingFixture();
  const before = fs.readFileSync(path.join(f.config, 'publisher.json'), 'utf8');
  const result = await updateService({ home: f.home, check: true }, f.seams);
  assert.equal(result.outcome, 'update_available');
  assert.deepEqual(result.config_migrations.map(m => [m.id, m.status]), [[PUB, 'planned'], [LIM, 'planned']]);
  assert.ok(result.config_migrations.every(m => m.changes.length && m.from === '0.9.89' && m.to === '0.9.90'));
  assert.equal(fs.readFileSync(path.join(f.config, 'publisher.json'), 'utf8'), before);
});

test('dalan service update migrates publisher.json and limits.json while the service is stopped', async () => {
  const f = crossingFixture();
  let seenAtRestart = null;
  const control = f.seams.controlService;
  f.seams.controlService = async (receipt, action) => {
    if (action === 'restart' && !seenAtRestart) seenAtRestart = JSON.parse(fs.readFileSync(path.join(f.config, 'publisher.json'), 'utf8'));
    return control(receipt, action);
  };
  const result = await updateService({ home: f.home }, f.seams);
  assert.equal(result.outcome, 'updated', JSON.stringify(result));
  assert.deepEqual(result.config_migrations.map(m => [m.id, m.status]), [[PUB, 'applied'], [LIM, 'applied']]);
  assert.equal(attestationProblem(seenAtRestart), null, 'the new release starts on a publisher.json it accepts');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.config, 'limits.json'), 'utf8')).worker_start_window_ms, { dot: 120000, muse: 60000 });
  for (const m of result.config_migrations) assert.equal(fs.statSync(m.backup).mode & 0o777, 0o600);
});

test('dalan service update refuses an unknown publisher.json key before it stops anything', async () => {
  const f = crossingFixture();
  fs.writeFileSync(path.join(f.config, 'publisher.json'), JSON.stringify({ ...legacyPublisher, note: 'hand edit' }), { mode: 0o600 });
  const before = fs.readFileSync(path.join(f.config, 'publisher.json'), 'utf8');
  await assert.rejects(updateService({ home: f.home }, f.seams), err => err.code === 'config_migration_refused');
  assert.ok(!f.events.includes('stop'), 'the service was never stopped');
  assert.equal(fs.readFileSync(path.join(f.config, 'publisher.json'), 'utf8'), before);
  const recorded = JSON.parse(fs.readFileSync(path.join(f.home, 'update-result.json'), 'utf8'));
  assert.equal(recorded.outcome, 'config_migration_refused');
  assert.match(recorded.message, /publisher\.json has the field "note"/);
  assert.ok(!fs.existsSync(path.join(f.home, 'update-failed.json')), 'the release is not marked failed');
});
