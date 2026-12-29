// Going back after a failed `dalan service update` must not drop work the owner committed since the snapshot (RollbackPastNewCommit, v3).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { updateService, recoverService, serviceStatus, snapshotMarker, configWriterPostimage } from '../src/service-update.mjs';
import { isServiceHomeEntry } from '../src/service.mjs';
import { historyState } from '../src/restore-witness.mjs';
import { migrationEffect } from '../src/service-update-rehearsal.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-rollback-rows-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const release = { name: '@tnunamak/dalan', version: '0.7.0', dist: { integrity: 'sha512-test' } };
const catalogs = { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] };

function openDb(file) { return new DatabaseSync(file); }
function seedDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = openDb(file);
  db.exec(`PRAGMA user_version=1;
    CREATE TABLE assignments(request_id TEXT PRIMARY KEY, payload_hash TEXT, created_at TEXT, cancelled_at TEXT);
    CREATE TABLE claims(claim_id TEXT PRIMARY KEY, request_id TEXT);
    CREATE TABLE reports(receipt_id TEXT PRIMARY KEY, request_id TEXT, outcome TEXT);
    INSERT INTO assignments VALUES('job-1','h1','2026-12-14T00:00:00Z',NULL);
    INSERT INTO claims VALUES('claim-1','job-1');
    CREATE TABLE owner_decisions(decision_id TEXT PRIMARY KEY, subject TEXT, decision TEXT);
    INSERT INTO reports VALUES('receipt-1','job-1','completed');
    INSERT INTO owner_decisions VALUES('decision-1','relationship-1','granted');`);
  db.close();
}
function fixture(onCandidateRestart, { onRollbackStop, candidateDown = false, rehearseMigration } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'h-')));
  const config = path.join(home, '.config', 'dot-bridge'), unitDir = path.join(home, 'units');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 }); fs.mkdirSync(unitDir, { recursive: true });
  const repo = path.join(home, 'versions', '0.6.0', 'node_modules', '@tnunamak', 'dalan');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ version: '0.6.0' }));
  fs.symlinkSync(path.relative(home, repo), path.join(home, 'current'));
  const receipt = { schema_version: 1, home, unit: 'dalan-unit', workers: ['codex'], repo, node: process.execPath, unit_dir: unitDir, auto_update: true };
  fs.writeFileSync(path.join(config, 'service-install.json'), JSON.stringify(receipt), { mode: 0o600 });
  fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ workers: { codex: { repos: [] } } }), { mode: 0o600 });
  fs.writeFileSync(path.join(unitDir, 'dalan-unit.service'), `WorkingDirectory=${repo}\nExecStart=${process.execPath} ${repo}/src/server.mjs\n`, { mode: 0o600 });
  const dbFile = path.join(home, '.local', 'share', 'dalan', 'bridge.db');
  seedDb(dbFile);
  let restarts = 0, stops = 0;
  const actions = [];
  const seams = {
    latestRelease: async () => release,
    installRelease: async (_h, r) => { const c = path.join(home, 'versions', r.version, 'node_modules', '@tnunamak', 'dalan'); fs.mkdirSync(c, { recursive: true }); fs.writeFileSync(path.join(c, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: r.version })); return c; },
    // Like the real self-check: the running release is the selected one, and it must be the release `receipt.repo` names.
    probeService: async (h, rcpt) => {
      const selected = fs.realpathSync(path.join(h, 'current'));
      if (candidateDown && selected.includes(`${path.sep}0.7.0${path.sep}`)) throw new Error('connection refused');
      const version = JSON.parse(fs.readFileSync(path.join(selected, 'package.json'), 'utf8')).version;
      const expected = JSON.parse(fs.readFileSync(path.join(rcpt?.repo ?? path.join(h, 'current'), 'package.json'), 'utf8')).version;
      if (version !== expected) throw new Error('service self-check version does not match selected package');
      return { version, catalogs, enable_workspace: false, schema_version: 1 };
    },
    probeCandidate: async (_h, _r, repo) => ({ version: JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version, catalogs }),
    // Explicit exact same-schema rehearsal; no migration custody is inferred from a missing report.
    rehearseMigration: rehearseMigration ?? (async () => ({ok:true,schema_from:1,schema_to:1,migration_ms:1})),
    controlService: async (_r, action) => { actions.push(action); if (action === 'stop' && ++stops === 2) onRollbackStop?.(dbFile); if (action === 'restart' && ++restarts === 1) { onCandidateRestart?.(dbFile); throw new Error('candidate restart failed'); } },
    healthTimeoutMs: 200,
  };
  return { home, repo, dbFile, seams, config, actions };
}
const rows = file => { const db = openDb(file); try { return db.prepare('SELECT request_id, payload_hash FROM assignments ORDER BY request_id').all().map(r => `${r.request_id}:${r.payload_hash}`); } finally { db.close(); } };
// The refusal is decided before anything is stopped or rewritten, so "Nothing was changed" is true: the one stop is the update's own, the selection
// still names the candidate, the fence still names the candidate, and the pending update is closed with its saved copy kept, never deleted.
function assertForwardRepair(f) {
  assert.deepEqual(f.actions.filter(a => a === 'stop'), ['stop'], 'the rollback did not stop the service');
  assert.deepEqual(f.actions, ['stop', 'daemon-reload', 'restart'], 'only the update\'s own switch ran; the rollback did not stop, reload or restart');
  assert.equal(path.basename(path.dirname(path.dirname(path.dirname(fs.realpathSync(path.join(f.home, 'current')))))), '0.7.0', 'the candidate is still selected');
  assert.ok(!fs.existsSync(path.join(f.home, 'update-transaction.json')), 'no pending update is left to retry the rollback');
  for (const name of fs.readdirSync(f.home).filter(entry => entry !== 'units')) assert.ok(isServiceHomeEntry(name), `a reinstall over this home must not refuse ${name}`);
  const [kept] = fs.readdirSync(f.home).filter(name => name.startsWith('update-backup.kept-'));
  assert.ok(kept, 'the saved copy is kept');
  const journal = JSON.parse(fs.readFileSync(path.join(f.home, kept, 'update-transaction.json'), 'utf8'));
  assert.equal(journal.fence_release, '0.7.0', 'the fence was not rewritten to the old release');
  assert.ok(fs.existsSync(path.join(f.home, kept, 'update-backup', 'snapshot', '.snapshot-complete.json')));
}
const outcomeOf = home => JSON.parse(fs.readFileSync(path.join(home, 'update-result.json'), 'utf8')).outcome;
// update-result.json is the only record of an unattended run: it keeps the refusal's own words and where the saved copy is.
function assertRefusalRecorded(f) {
  const recorded = JSON.parse(fs.readFileSync(path.join(f.home, 'update-result.json'), 'utf8'));
  assert.match(recorded.message ?? '', /the update could not be undone[\s\S]*--archive OUT/);
  const [kept] = fs.readdirSync(f.home).filter(name => name.startsWith('update-backup.kept-'));
  assert.equal(recorded.kept, path.join(f.home, kept));
  const status = serviceStatus({ home: f.home }).last_result;
  assert.equal(status.outcome, 'rollback_past_new_commit');
  assert.equal(status.kept, recorded.kept);
  assert.equal(status.message, recorded.message);
}

test('a failed update with nothing committed since the snapshot rolls back as before', async () => {
  const f = fixture();
  await assert.rejects(updateService({ home: f.home }, f.seams), /candidate restart failed/);
  assert.equal(outcomeOf(f.home), 'rolled_back');
  assert.deepEqual(rows(f.dbFile), ['job-1:h1']);
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.repo);
});

// R-081: the restore replaces both `.config` and `.local`, and DALAN_WITNESS_DIR may name a folder in either.
for (const root of ['.local', '.config']) {
  test(`a rollback keeps a witness folder inside ${root} as it is now, so checkpoints written since the snapshot survive`, async t => {
    const saved = process.env.DALAN_WITNESS_DIR;
    let f;
    const witness = () => path.join(f.home, root, 'share', 'dalan-witness', 'home1');
    f = fixture(() => fs.writeFileSync(path.join(witness(), 'checkpoint-0000000002.json'), 'written after the snapshot'));
    process.env.DALAN_WITNESS_DIR = path.join(f.home, root, 'share', 'dalan-witness');
    try {
      fs.mkdirSync(witness(), { recursive: true });
      fs.writeFileSync(path.join(witness(), 'checkpoint-0000000001.json'), 'written before the snapshot');
      // A power cut must not undo a move of the witness: its folders are synced before the saved state or the journal goes.
      const steps = [], opened = new Map(), { openSync, fsyncSync, renameSync, rmSync } = fs;
      t.mock.method(fs, 'openSync', (file, ...rest) => { const fd = openSync(file, ...rest); opened.set(fd, String(file)); return fd; });
      t.mock.method(fs, 'fsyncSync', fd => { fsyncSync(fd); steps.push(`sync ${opened.get(fd)}`); });
      t.mock.method(fs, 'renameSync', (from, to) => { renameSync(from, to); steps.push(path.basename(to) === 'witness-kept' ? 'parked' : path.basename(from) === 'witness-kept' ? 'returned' : path.basename(to) === root ? 'replaced' : 'other'); });
      t.mock.method(fs, 'rmSync', (file, ...rest) => { rmSync(file, ...rest); if (path.basename(file) === 'update-transaction.json') steps.push('journal gone'); });
      await assert.rejects(updateService({ home: f.home }, f.seams), /candidate restart failed/);
      t.mock.restoreAll();
      const holder = path.dirname(process.env.DALAN_WITNESS_DIR), between = (from, to) => steps.slice(steps.indexOf(from), steps.indexOf(to, steps.indexOf(from)));
      for (const moved of [between('parked', 'replaced'), between('returned', 'journal gone')])
        assert.ok(moved.some(step => step.startsWith(`sync ${holder}`)) && moved.includes(`sync ${path.join(f.home, 'update-backup')}`), moved.join('\n'));
      assert.equal(outcomeOf(f.home), 'rolled_back');
      assert.deepEqual(fs.readdirSync(witness()).sort(), ['checkpoint-0000000001.json', 'checkpoint-0000000002.json'], 'the newer checkpoint was not rolled back');
      assert.ok(!fs.existsSync(path.join(f.home, 'update-backup', 'witness-kept')), 'nothing is left parked');
    } finally { if (saved === undefined) delete process.env.DALAN_WITNESS_DIR; else process.env.DALAN_WITNESS_DIR = saved; }
  });
}

// A witness that is the replaced root itself cannot be parked: parking it, restoring the snapshot root and then putting the
// parked root back would report a rollback that changed nothing. It is refused typed, as a forward repair, instead.
for (const root of ['.local', '.config']) {
  test(`a rollback is refused when the witness folder is the ${root} root itself`, async () => {
    const saved = process.env.DALAN_WITNESS_DIR;
    const f = fixture();
    process.env.DALAN_WITNESS_DIR = path.join(f.home, root);
    try {
      await assert.rejects(updateService({ home: f.home }, f.seams), /rollback_witness_is_replaced_root/);
      assert.equal(outcomeOf(f.home), 'rollback_witness_is_replaced_root');
      assert.deepEqual(rows(f.dbFile), ['job-1:h1'], 'the current database is untouched');
      assertForwardRepair(f);
    } finally { if (saved === undefined) delete process.env.DALAN_WITNESS_DIR; else process.env.DALAN_WITNESS_DIR = saved; }
  });
}
test('a rollback is refused when the witness folder is a link to the .local root', async () => {
  const saved = process.env.DALAN_WITNESS_DIR;
  const f = fixture();
  const link = path.join(path.dirname(f.home), `${path.basename(f.home)}-witness-link`);
  fs.symlinkSync(path.join(f.home, '.local'), link);
  process.env.DALAN_WITNESS_DIR = link;
  try {
    await assert.rejects(updateService({ home: f.home }, f.seams), /rollback_witness_is_replaced_root/);
    assert.equal(outcomeOf(f.home), 'rollback_witness_is_replaced_root');
    assertForwardRepair(f);
  } finally { if (saved === undefined) delete process.env.DALAN_WITNESS_DIR; else process.env.DALAN_WITNESS_DIR = saved; }
});

for (const [name, change, expectRows] of [
  ['a new job', db => db.exec("INSERT INTO assignments VALUES('job-2','h2','2026-12-14T01:00:00Z',NULL)"), ['job-1:h1', 'job-2:h2']],
  ['an edit to an existing job in place', db => db.exec("UPDATE assignments SET payload_hash='forged' WHERE request_id='job-1'"), ['job-1:forged']],
  ['a cancel', db => db.exec("UPDATE assignments SET cancelled_at='2026-12-14T02:00:00Z' WHERE request_id='job-1'"), ['job-1:h1']],
  ['a new result receipt', db => db.exec("INSERT INTO reports VALUES('receipt-2','job-1','completed')"), ['job-1:h1']],
]) {
  test(`a rollback does not replace data that holds ${name} made after the snapshot`, async () => {
    const f = fixture(file => { const db = openDb(file); try { change(db); } finally { db.close(); } });
    await assert.rejects(updateService({ home: f.home }, f.seams), /rollback_past_new_commit: the update could not be undone/);
    assert.equal(outcomeOf(f.home), 'rollback_past_new_commit');
    assertRefusalRecorded(f);
    assert.deepEqual(rows(f.dbFile), expectRows, 'the current database is untouched');
    assertForwardRepair(f);
  });
}

// The saved copy is overwritten after the update sealed it, so the snapshot's integrity check refuses the restore before any history is read.
test('a rollback is refused when the saved copy of the database was changed after it was sealed', async () => {
  const f = fixture();
  const seams = { ...f.seams, controlService: async (_r, action) => {
    if (action === 'restart') { fs.writeFileSync(path.join(f.home, 'update-backup', 'snapshot', '.local', 'share', 'dalan', 'bridge.db'), 'not a database'); throw new Error('candidate restart failed'); }
  } };
  await assert.rejects(updateService({ home: f.home }, seams), /rollback failed: transaction snapshot integrity check failed; refusing to restore service state/);
  assert.deepEqual(rows(f.dbFile), ['job-1:h1']);
});

// R-080: a live database that cannot be read is refused as its own typed outcome, and the update record keeps its words, the kept copy and the release selected.
test('a rollback is refused as rollback_unverified when the live database cannot be read, and the record keeps the kept copy', async () => {
  const f = fixture(file => fs.writeFileSync(file, 'not a database'));
  await assert.rejects(updateService({ home: f.home }, f.seams), /rollback_unverified: the live database could not be read/);
  assert.equal(outcomeOf(f.home), 'rollback_unverified');
  const recorded = JSON.parse(fs.readFileSync(path.join(f.home, 'update-result.json'), 'utf8'));
  const [kept] = fs.readdirSync(f.home).filter(name => name.startsWith('update-backup.kept-'));
  assert.match(recorded.message ?? '', /the live database could not be read[\s\S]*release/);
  assert.equal(recorded.kept, path.join(f.home, kept));
  const status = serviceStatus({ home: f.home }).last_result;
  assert.equal(status.outcome, 'rollback_unverified');
  assert.equal(status.kept, recorded.kept);
  assertForwardRepair(f);
});

test('recovery at service start takes the same decision as the live rollback', async () => {
  const f = fixture();
  // Interrupt after the switch: snapshot taken, new service already wrote a job, journal says switched.
  const snapshot = path.join(f.home, 'update-backup', 'snapshot');
  fs.mkdirSync(snapshot, { recursive: true }); fs.chmodSync(path.dirname(snapshot), 0o700); // the updater's own folder is private
  fs.cpSync(path.join(f.home, '.config'), path.join(snapshot, '.config'), { recursive: true });
  fs.cpSync(path.join(f.home, '.local'), path.join(snapshot, '.local'), { recursive: true });
  fs.writeFileSync(path.join(snapshot, '.snapshot-complete.json'), JSON.stringify(snapshotMarker(snapshot, { '.config': true, '.local': true })));
  const candidate = path.join(f.home, 'versions', '0.7.0', 'node_modules', '@tnunamak', 'dalan');
  fs.mkdirSync(candidate, { recursive: true }); fs.writeFileSync(path.join(candidate, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: '0.7.0' }));
  const oldReceipt = JSON.parse(fs.readFileSync(path.join(f.config, 'service-install.json'), 'utf8'));
  fs.unlinkSync(path.join(f.home, 'current')); fs.symlinkSync(path.relative(f.home, candidate), path.join(f.home, 'current'));
  const unitFile = path.join(f.home, 'units', 'dalan-unit.service');
  fs.writeFileSync(path.join(f.home, 'update-transaction.json'), JSON.stringify({ home: f.home, oldRepo: f.repo, candidate, snapshot, unitFile, oldUnit: fs.readFileSync(unitFile, 'utf8'), oldCatalogs: catalogs, oldVersion: '0.6.0', oldReceipt, phase: 'switched' }), { mode: 0o600 });
  const db = openDb(f.dbFile); db.exec("INSERT INTO assignments VALUES('job-2','h2','2026-12-14T01:00:00Z',NULL)"); db.close();
  const result = recoverService({ home: f.home });
  assert.equal(result.outcome, 'rolled_forward');
  assert.equal(result.code, 'rollback_past_new_commit');
  assert.match(result.message, /the update could not be undone[\s\S]*dalan service update[\s\S]*--archive OUT/);
  assert.ok(fs.existsSync(path.join(result.kept, 'update-backup', 'snapshot')), 'the saved copy is kept');
  assert.ok(!fs.existsSync(path.join(f.home, 'update-transaction.json')), 'the service can start; no pending update remains');
  assert.deepEqual(rows(f.dbFile), ['job-1:h1', 'job-2:h2']);
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), candidate, 'nothing was switched back');
  assert.equal(recoverService({ home: f.home }).outcome, 'nothing_pending', 'a second start does not retry');
});

test('the home layout a refused rollback leaves is one a reinstall accepts, and look-alikes are not', () => {
  assert.equal(isServiceHomeEntry('update-backup.kept-20261214T213045-4242'), true);
  for (const name of ['update-backup.kept-', 'update-backup.kept-x', 'update-backup.kept-20261214T213045', 'update-backup.kept-20261214T213045-4242/../x', 'other']) assert.equal(isServiceHomeEntry(name), false, name);
});

test('a claim taken while the service drains is seen: the rollback restarts the candidate instead of stranding both releases', async () => {
  const f = fixture(undefined, { onRollbackStop: file => { const db = openDb(file); try { db.exec("INSERT INTO claims VALUES('claim-drain','job-1')"); } finally { db.close(); } } });
  await assert.rejects(updateService({ home: f.home }, f.seams), /rollback_past_new_commit: the update could not be undone/);
  assert.equal(outcomeOf(f.home), 'rollback_past_new_commit');
  assertRefusalRecorded(f);
  // The update's own stop, reload and failed restart; then the rollback's stop, and a restart of the candidate that undoes it. No reload or fence rewrite for the old release.
  assert.deepEqual(f.actions, ['stop', 'daemon-reload', 'restart', 'stop', 'restart']);
  const [kept] = fs.readdirSync(f.home).filter(name => name.startsWith('update-backup.kept-'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, kept, 'update-transaction.json'), 'utf8')).fence_release, '0.7.0', 'the fence still names the release that was running');
  assert.equal(path.basename(path.dirname(path.dirname(path.dirname(fs.realpathSync(path.join(f.home, 'current')))))), '0.7.0');
  const db = openDb(f.dbFile);
  try { assert.equal(db.prepare("SELECT COUNT(*) AS n FROM claims WHERE claim_id='claim-drain'").get().n, 1, 'the claim is kept'); } finally { db.close(); }
});

for (const [name, candidateDown, expected, forbidden] of [
  ['says the service is running only when it answers', false, /The service is running release 0\.7\.0\./, /not answering/],
  ['says plainly that the service is not answering when the candidate crashed', true, /The service is not answering\./, /is running release/],
]) {
  test(`the refusal ${name}`, async () => {
    const f = fixture(file => { const db = openDb(file); try { db.exec("INSERT INTO assignments VALUES('job-2','h2','2026-12-14T01:00:00Z',NULL)"); } finally { db.close(); } }, { candidateDown });
    let message = '';
    try { await updateService({ home: f.home }, { ...f.seams, healthTimeoutMs: 100 }); } catch (error) { message = error.message; }
    assert.match(message, /rollback_past_new_commit/);
    assert.match(message, expected);
    assert.doesNotMatch(message, forbidden);
    assert.doesNotMatch(message, /was not stopped and still runs/);
  });
}

test('after a refused rollback the install record names the release that is selected, so the next update works', async () => {
  const f = fixture(file => { const db = openDb(file); try { db.exec("INSERT INTO assignments VALUES('job-2','h2','2026-12-14T01:00:00Z',NULL)"); } finally { db.close(); } });
  await assert.rejects(updateService({ home: f.home }, f.seams), /rollback_past_new_commit/);
  const receipt = JSON.parse(fs.readFileSync(path.join(f.config, 'service-install.json'), 'utf8'));
  assert.ok(receipt.repo.includes(`${path.sep}0.7.0${path.sep}`), 'receipt.repo names the candidate');
  assert.equal(receipt.version, '0.7.0');
  assert.equal(receipt.release_integrity, 'sha512-test');
  assert.ok(Array.isArray(receipt.managed_entries), 'the unit the switch rewrote is recorded');
  assert.ok(!fs.existsSync(path.join(f.config, 'service-catalog.json')), 'the candidate catalog record is gone, as after a commit');
  const next = { name: '@tnunamak/dalan', version: '0.7.1', dist: { integrity: 'sha512-next' } };
  const result = await updateService({ home: f.home }, { ...f.seams, latestRelease: async () => next });
  assert.equal(result.outcome, 'updated');
  assert.equal(result.version, '0.7.1');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.config, 'service-install.json'), 'utf8')).version, '0.7.1');
});

test('recovery at service start moves the install record to the selected release too', async () => {
  const f = fixture();
  const snapshot = path.join(f.home, 'update-backup', 'snapshot');
  fs.mkdirSync(snapshot, { recursive: true }); fs.chmodSync(path.dirname(snapshot), 0o700); // the updater's own folder is private
  fs.cpSync(path.join(f.home, '.config'), path.join(snapshot, '.config'), { recursive: true });
  fs.cpSync(path.join(f.home, '.local'), path.join(snapshot, '.local'), { recursive: true });
  fs.writeFileSync(path.join(snapshot, '.snapshot-complete.json'), JSON.stringify(snapshotMarker(snapshot, { '.config': true, '.local': true })));
  const candidate = path.join(f.home, 'versions', '0.7.0', 'node_modules', '@tnunamak', 'dalan');
  fs.mkdirSync(candidate, { recursive: true }); fs.writeFileSync(path.join(candidate, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: '0.7.0' }));
  const oldReceipt = JSON.parse(fs.readFileSync(path.join(f.config, 'service-install.json'), 'utf8'));
  fs.unlinkSync(path.join(f.home, 'current')); fs.symlinkSync(path.relative(f.home, candidate), path.join(f.home, 'current'));
  const unitFile = path.join(f.home, 'units', 'dalan-unit.service');
  const catalogText=JSON.stringify({ version:'0.7.0',catalogs });
  const config_postimages={[path.join('dot-bridge','service-catalog.json')]:configWriterPostimage(catalogText)};
  fs.writeFileSync(path.join(f.home, 'update-transaction.json'), JSON.stringify({ home: f.home, oldRepo: f.repo, candidate, candidate_integrity: 'sha512-test', snapshot, unitFile, oldUnit: fs.readFileSync(unitFile, 'utf8'), oldCatalogs: catalogs, oldVersion: '0.6.0', oldReceipt, phase: 'switched', config_postimages }), { mode: 0o600 });
  fs.writeFileSync(path.join(f.config,'service-catalog.json'),catalogText,{mode:0o600});
  const db = openDb(f.dbFile); db.exec("INSERT INTO assignments VALUES('job-2','h2','2026-12-14T01:00:00Z',NULL)"); db.close();
  assert.equal(recoverService({ home: f.home }).outcome, 'rolled_forward');
  const receipt = JSON.parse(fs.readFileSync(path.join(f.config, 'service-install.json'), 'utf8'));
  assert.equal(receipt.repo, candidate);
  assert.equal(receipt.version, '0.7.0');
  assert.equal(receipt.release_integrity, 'sha512-test');
  assert.ok(!fs.existsSync(path.join(f.config, 'service-catalog.json')));
});

test('a candidate that crashed before the check is started again, and a refusal that cannot restart it says so', async () => {
  const f = fixture(file => { const db = openDb(file); try { db.exec("INSERT INTO assignments VALUES('job-2','h2','2026-12-14T01:00:00Z',NULL)"); } finally { db.close(); } }, { candidateDown: true });
  await assert.rejects(updateService({ home: f.home }, { ...f.seams, healthTimeoutMs: 100 }), /not answering/);
  assert.deepEqual(f.actions, ['stop', 'daemon-reload', 'restart', 'restart'], 'a service that does not answer is started once before the message is written');
  // The post-stop case: nothing newer before the stop, a claim during it, and the restart of the candidate fails. Both releases are down, and the message says so.
  const h = fixture(undefined, { onRollbackStop: file => { const db = openDb(file); try { db.exec("INSERT INTO claims VALUES('claim-drain','job-1')"); } finally { db.close(); } } });
  const base = h.seams.controlService;
  await assert.rejects(updateService({ home: h.home }, { ...h.seams, healthTimeoutMs: 100, controlService: async (r, action) => { if (h.actions.filter(a => a === 'stop').length >= 2 && action === 'restart') { h.actions.push('restart-failed'); throw new Error('cannot start'); } return base(r, action); }, probeService: async () => { if (h.actions.includes('restart-failed')) throw new Error('connection refused'); return h.seams.probeService(h.home, { repo: fs.realpathSync(path.join(h.home, 'current')) }); } }), /The service is not answering\. Start it again/);
  assert.equal(path.basename(path.dirname(path.dirname(path.dirname(fs.realpathSync(path.join(h.home, 'current')))))), '0.7.0');
});

// A rehearsal seam that reports the candidate's migration effect the way the real rehearsal does (M-506): historyState of a copy of the live
// database before and after the candidate's migration (here, optionally rewriting an existing column value). `afterCopy` stands for the old
// service committing a row after the rehearsal copy was taken and before it stopped: the saved copy, taken after the stop, holds that row.
const rehearsalSeam = (rewrite, { afterCopy } = {}) => async ({ home }) => {
  const live = path.join(home, '.local', 'share', 'dalan', 'bridge.db');
  const copy = path.join(fs.mkdtempSync(path.join(tmp, 'rehearsal-')), 'bridge.db');
  fs.copyFileSync(live, copy);
  const before = historyState(copy);
  if (rewrite) { const db = openDb(copy); try { rewrite(db); } finally { db.close(); } }
  const migrated = migrationEffect(before, historyState(copy, { shape: before.fact_shape }));
  afterCopy?.(live);
  return { schema_from: 1, schema_to: 1, ok: true, migration_ms: 1, migrated };
};
const execOn = sql => file => { const db = openDb(file); try { db.exec(sql); } finally { db.close(); } };

test('a migration rewriting one decision cannot hide the withdrawal of another in the same table', async () => {
  const rewrite = "UPDATE owner_decisions SET subject='migrated' WHERE decision_id='decision-1'";
  const f = fixture(execOn(rewrite + "; UPDATE owner_decisions SET decision='revoked' WHERE decision_id='decision-2'"),
    { rehearseMigration: rehearsalSeam(db => db.exec(rewrite)) });
  execOn("INSERT INTO owner_decisions VALUES('decision-2','relationship-2','granted')")(f.dbFile);
  await assert.rejects(updateService({ home: f.home }, f.seams), /rollback_past_new_commit/);
  const db = openDb(f.dbFile);
  try { assert.equal(db.prepare("SELECT decision FROM owner_decisions WHERE decision_id='decision-2'").get().decision, 'revoked'); } finally { db.close(); }
  assertForwardRepair(f);
});

test('an owner decision committed after the snapshot refuses the rollback when the rehearsal reported its effect (M-506)', async () => {
  const f = fixture(execOn("UPDATE owner_decisions SET decision='revoked' WHERE decision_id='decision-1'"), { rehearseMigration: rehearsalSeam() });
  await assert.rejects(updateService({ home: f.home }, f.seams), /rollback_past_new_commit: the update could not be undone/);
  assert.equal(outcomeOf(f.home), 'rollback_past_new_commit');
  const db = openDb(f.dbFile);
  try { assert.equal(db.prepare("SELECT decision FROM owner_decisions WHERE decision_id='decision-1'").get().decision, 'revoked', 'the revocation is kept'); } finally { db.close(); }
  assertForwardRepair(f);
});

test('a migration that rewrites an existing column value, with no new owner facts, still rolls back (M-506)', async () => {
  const rewrite = execOn("UPDATE assignments SET payload_hash='h1-migrated' WHERE request_id='job-1'");
  const f = fixture(rewrite, { rehearseMigration: rehearsalSeam(db => db.exec("UPDATE assignments SET payload_hash='h1-migrated' WHERE request_id='job-1'")) });
  await assert.rejects(updateService({ home: f.home }, f.seams), /candidate restart failed/);
  assert.equal(outcomeOf(f.home), 'rolled_back');
  assert.deepEqual(rows(f.dbFile), ['job-1:h1'], 'the saved copy is restored');
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.repo);
});

test('a migration that rewrites one table still refuses a rollback over a new owner fact in another (M-506)', async () => {
  const f = fixture(file => { execOn("UPDATE assignments SET payload_hash='h1-migrated' WHERE request_id='job-1'")(file); execOn("INSERT INTO owner_decisions VALUES('decision-2','relationship-2','granted')")(file); },
    { rehearseMigration: rehearsalSeam(db => db.exec("UPDATE assignments SET payload_hash='h1-migrated' WHERE request_id='job-1'")) });
  await assert.rejects(updateService({ home: f.home }, f.seams), /rollback_past_new_commit/);
  assert.equal(outcomeOf(f.home), 'rollback_past_new_commit');
  assertForwardRepair(f);
});

test('a row the old service committed after the rehearsal copy and before it stopped does not refuse the rollback (M-506)', async () => {
  const f = fixture(undefined, { rehearseMigration: rehearsalSeam(undefined, { afterCopy: execOn("INSERT INTO owner_decisions VALUES('decision-drain','relationship-3','granted')") }) });
  await assert.rejects(updateService({ home: f.home }, f.seams), /candidate restart failed/);
  assert.equal(outcomeOf(f.home), 'rolled_back', 'the saved copy, not the rehearsal copy, is the reference');
  const db = openDb(f.dbFile);
  try { assert.equal(db.prepare("SELECT COUNT(*) AS n FROM owner_decisions WHERE decision_id='decision-drain'").get().n, 1, 'the row the saved copy holds is back'); } finally { db.close(); }
});

// A rehearsal that succeeded but could not report the candidate's effect leaves only the version-1 history digest, which does not
// cover owner decisions. A grant revoked during the health window must still refuse the rollback rather than be undone by it.
test('an owner decision committed after the snapshot refuses the rollback when the rehearsal reported no effect', async () => {
  const f = fixture(execOn("UPDATE owner_decisions SET decision='revoked' WHERE decision_id='decision-1'"),
    { rehearseMigration: async () => ({ schema_from: 1, schema_to: 1, ok: true, migration_ms: 1 }) });
  await assert.rejects(updateService({ home: f.home }, f.seams), /rollback_past_new_commit: the update could not be undone/);
  assert.equal(outcomeOf(f.home), 'rollback_past_new_commit');
  const db = openDb(f.dbFile);
  try { assert.equal(db.prepare("SELECT decision FROM owner_decisions WHERE decision_id='decision-1'").get().decision, 'revoked', 'the revocation is kept'); } finally { db.close(); }
  assertForwardRepair(f);
});

test('with no reported effect and no new owner facts, the rollback still happens', async () => {
  const f = fixture(undefined, { rehearseMigration: async () => ({ schema_from: 1, schema_to: 1, ok: true, migration_ms: 1 }) });
  await assert.rejects(updateService({ home: f.home }, f.seams), /candidate restart failed/);
  assert.equal(outcomeOf(f.home), 'rolled_back');
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.repo);
});

test('a managed store without exact rehearsal evidence refuses before stopping or switching', async () => {
  const f = fixture(undefined,{rehearseMigration:async()=>null});
  const before=rows(f.dbFile);
  await assert.rejects(updateService({ home: f.home }, f.seams), {code:'upgrade_inputs_unverified'});
  assert.deepEqual(f.actions,[]);
  assert.deepEqual(rows(f.dbFile),before);
  assert.equal(fs.realpathSync(path.join(f.home,'current')),f.repo);
});

// A saved copy taken from a service that was killed holds a live bridge.db-wal and -shm. Reading its history opens the database, which rewrites
// the existing -shm; the snapshot's integrity check then failed on the second look and the rollback ended as rollback_failed with the
// service stopped. The read now works on a throwaway copy, so the snapshot stays byte for byte as it was sealed.
test('a saved copy with a live -wal and -shm is rolled back, and reading it leaves the sealed snapshot untouched', () => {
  const f = fixture();
  const snapshot = path.join(f.home, 'update-backup', 'snapshot');
  fs.mkdirSync(snapshot, { recursive: true }); fs.chmodSync(path.dirname(snapshot), 0o700); // the updater's own folder is private
  fs.cpSync(path.join(f.home, '.config'), path.join(snapshot, '.config'), { recursive: true });
  fs.cpSync(path.join(f.home, '.local'), path.join(snapshot, '.local'), { recursive: true });
  const savedDb = path.join(snapshot, '.local', 'share', 'dalan', 'bridge.db');
  const origin = path.join(tmp, `wal-origin-${path.basename(f.home)}.db`);
  seedDb(origin);
  const live = openDb(origin);
  live.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  live.exec("INSERT INTO assignments VALUES('job-wal','hw','2026-12-14T00:30:00Z',NULL)");
  for (const suffix of ['', '-wal', '-shm']) fs.copyFileSync(origin + suffix, savedDb + suffix);
  live.close();
  const liveDb = openDb(f.dbFile); liveDb.exec("INSERT INTO assignments VALUES('job-wal','hw','2026-12-14T00:30:00Z',NULL)"); liveDb.close();
  assert.ok(fs.statSync(savedDb + '-wal').size > 0 && fs.existsSync(savedDb + '-shm'), 'the fixture holds a live write-ahead log');
  fs.writeFileSync(path.join(snapshot, '.snapshot-complete.json'), JSON.stringify(snapshotMarker(snapshot, { '.config': true, '.local': true })));
  const shmBefore = fs.readFileSync(savedDb + '-shm');
  // Pin the trigger: opening the saved database where it sits rewrites its -shm (this is what the old read did to the snapshot).
  const probeDir = fs.mkdtempSync(path.join(tmp, 'probe-'));
  for (const suffix of ['', '-wal', '-shm']) fs.copyFileSync(savedDb + suffix, path.join(probeDir, 'bridge.db' + suffix));
  historyState(path.join(probeDir, 'bridge.db'));
  assert.notDeepEqual(fs.readFileSync(path.join(probeDir, 'bridge.db-shm')), shmBefore, 'opening a saved database rewrites its -shm');
  const candidate = path.join(f.home, 'versions', '0.7.0', 'node_modules', '@tnunamak', 'dalan');
  fs.mkdirSync(candidate, { recursive: true }); fs.writeFileSync(path.join(candidate, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: '0.7.0' }));
  const oldReceipt = JSON.parse(fs.readFileSync(path.join(f.config, 'service-install.json'), 'utf8'));
  fs.unlinkSync(path.join(f.home, 'current')); fs.symlinkSync(path.relative(f.home, candidate), path.join(f.home, 'current'));
  const unitFile = path.join(f.home, 'units', 'dalan-unit.service');
  fs.writeFileSync(path.join(f.home, 'update-transaction.json'), JSON.stringify({ home: f.home, oldRepo: f.repo, candidate, snapshot, unitFile, oldUnit: fs.readFileSync(unitFile, 'utf8'), oldCatalogs: catalogs, oldVersion: '0.6.0', oldReceipt, phase: 'switched' }), { mode: 0o600 });
  assert.equal(recoverService({ home: f.home }).outcome, 'recovered');
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(f.repo), 'the old release is selected again');
  assert.ok(!fs.existsSync(path.join(f.home, 'update-transaction.json')));
});


test('refused rollback leaves a later catalog revision byte-identical', async () => {
  const bytes='{"fixture":"later catalog revision"}\n';
  const f=fixture(file=>{
    const db=openDb(file);
    try {db.exec("INSERT INTO assignments VALUES('job-2','h2','2026-12-14T01:00:00Z',NULL)");}
    finally {db.close();}
    fs.writeFileSync(path.join(f.config,'service-catalog.json'),bytes);
  });
  await assert.rejects(updateService({home:f.home},f.seams),error=>{
    assert.match(error.message,/rollback_past_new_commit/);
    assert.match(error.message,/service-catalog.json/);
    assert.match(error.message,/dalan service install/);
    return true;
  });
  assert.equal(fs.readFileSync(path.join(f.config,'service-catalog.json'),'utf8'),bytes);
});
