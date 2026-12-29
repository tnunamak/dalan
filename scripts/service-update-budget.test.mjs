import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { updateService, serviceStatus } from '../src/service-update.mjs';
import { defaultPath } from '../src/paths.mjs';

const packageName = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name;
const release = { name: packageName, version: '0.7.0', dist: { integrity: 'sha512-test' } };
function updateFixture(t, overrides) {
  // Hosted TMPDIR may be an alias; mirror the production updater's canonical home.
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-f6-update-')));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  fs.mkdirSync(path.join(home, '.config', 'dot-bridge'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, 'versions', '0.6.0'), { recursive: true });
  const repo = path.join(home, 'versions', '0.6.0', 'node_modules', ...packageName.split('/'));
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ version: '0.6.0' }));
  fs.symlinkSync(path.relative(home, repo), path.join(home, 'current'));
  fs.writeFileSync(path.join(home, '.config', 'dot-bridge', 'service-install.json'), JSON.stringify({ schema_version: 1, home, unit: 'dalan-unit', workers: ['codex'], repo, node: process.execPath, unit_dir: path.join(home, 'units'), auto_update: true }), { mode: 0o600 });
  fs.writeFileSync(path.join(home, '.config', 'dot-bridge', 'workers.json'), JSON.stringify({ workers: { codex: { repos: [] } } }), { mode: 0o600 });
  fs.mkdirSync(path.join(home, 'units'), { recursive: true });
  // The upgrade custody gate needs the existing Store on disk and a rehearsal that names its schema.
  const storeFile = defaultPath(home, '.local/share/dot-bridge/bridge.db');
  fs.mkdirSync(path.dirname(storeFile), { recursive: true, mode: 0o700 });
  const store = new DatabaseSync(storeFile); store.exec('PRAGMA user_version=82'); store.close();
  fs.writeFileSync(path.join(home, 'units', 'dalan-unit.service'), `WorkingDirectory=${repo}\nExecStart=${process.execPath} ${repo}/src/server.mjs\n`, { mode: 0o600 });
  const events = [];
  const seams = {
    latestRelease: async () => release,
    installRelease: async (canonicalHome, r) => { events.push('install'); const candidate = path.join(canonicalHome, 'versions', r.version, 'node_modules', ...packageName.split('/')); fs.mkdirSync(candidate, { recursive: true }); fs.writeFileSync(path.join(candidate, 'package.json'), JSON.stringify({ name: packageName, version: r.version })); return candidate; },
    probeService: async home => ({ schema_version: 82, version: JSON.parse(fs.readFileSync(path.join(fs.realpathSync(path.join(home, 'current')), 'package.json'), 'utf8')).version, catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] }, enable_workspace: false }),
    probeCandidate: async () => ({ schema_version: 82, version: '0.7.0', catalogs: { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] } }),
    controlService: async (_receipt, action) => { events.push(action); },
    ...overrides,
  };
  return { home, events, seams, repo };
}

test('an over-budget migration rehearsal refuses before stopping or selecting the candidate', async t => {
  for (const [migration_ms, healthTimeoutMs] of [[120_001, 30_000], [105_001, 60_000]]) {
    const f = updateFixture(t, { healthTimeoutMs, rehearseMigration: async () => ({ ok: true, schema_from: 82, schema_to: 82, migration_ms }) });
    const probe = f.seams.probeService;
    f.seams.probeService = async home => ({ ...await probe(home), restart_drain: true });
    f.seams.sealServiceRestart = async () => { f.events.push('drain'); };
    let refusal;
    await assert.rejects(updateService({ home: f.home, yes: true, rehearsalTimeoutSeconds: 3600 }, f.seams), error => {
      refusal = error;
      assert.equal(error.updateOutcome, 'migration_health_window_exceeded');
      assert.match(error.message, /successful migration rehearsal.*270000 ms.*running service was not stopped/i);
      return true;
    });
    assert.deepEqual(f.events, ['install']);
    assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.repo);
    assert.equal(fs.existsSync(path.join(f.home, 'update-transaction.json')), false);
    assert.equal(serviceStatus({ home: f.home }).last_result.message, refusal.message);
  }
});

test('a successful migration rehearsal at the existing limit can still switch', async t => {
  const f = updateFixture(t, { rehearseMigration: async () => ({ ok: true, schema_from: 82, schema_to: 82, migration_ms: 120_000 }) });
  assert.equal((await updateService({ home: f.home, yes: true }, f.seams)).outcome, 'updated');
  assert.ok(f.events.includes('stop'));
  assert.ok(f.events.includes('restart'));
});

function timed(t, preparation, updateManager = { platform: 'linux', invocation: '', cgroup: '0::/session.scope' }) {
  let clock = 1_000_000;
  const f = updateFixture(t, { now: () => clock, updateManager,
    rehearseMigration: async () => {
      clock += preparation;
      return { ok: true, schema_from: 82, schema_to: 82, migration_ms: 78_000 };
    },
    sealServiceRestart: async () => { f.events.push('drain'); },
  });
  const probe = f.seams.probeService;
  f.seams.probeService = async home => ({ ...await probe(home), restart_drain: true });
  f.advance = ms => { clock += ms; };
  f.run = () => updateService({ home: f.home }, f.seams);
  return f;
}

async function refused(f, message) {
  await assert.rejects(f.run(), message);
  assert.deepEqual(f.events, ['install']);
  assert.equal(serviceStatus({home:f.home}).failed_release, null);
  for (const name of ['update-transaction.json', 'update-backup/snapshot.pending']) assert.equal(fs.existsSync(path.join(f.home,name)),false);
}

// These are the terse replies to busctl, in the order of the requested properties.
function manager(seconds, pid = process.pid, start = 1_000_000) {
  return { platform: 'linux', invocation: '01'.repeat(16), run(command, args) {
    assert.equal(command, 'busctl');
    if (args.includes('GetUnitByPID')) return 'o "/org/freedesktop/systemd1/unit/test"';
    if (args.includes('MainPID')) return `u ${pid}\ns "oneshot"\nt ${seconds * 1e6}`;
    return 's "dalan-unit-update.service"\ns "activating"\nay 16' + ' 1'.repeat(16) + '\nt ' + start * 1000;
  } };
}

test('224 s of preparation still leaves a fresh switch budget for the 716 s reserve', async t => {
  for (const unit of [undefined, manager(1980)]) {
    const f = timed(t, 224_000, unit);
    assert.equal((await f.run()).outcome, 'updated');
    assert.deepEqual(f.events, ['install','drain','stop','daemon-reload','restart']);
  }
});

test('preparation and switch admission each keep the last millisecond', async t => {
  assert.equal((await timed(t, 899_999).run()).outcome, 'updated');
  await refused(timed(t, 900_000), /preparation.*service kept running/i);
  for (const elapsed of [184_000,184_001]) {
    const f = timed(t, 224_000), rename = fs.renameSync;
    const mock = t.mock.method(fs, 'renameSync', (from,to) => {
      rename(from,to);
      if (to === path.join(f.home,'update-transaction.json') && !f.events.includes('drain')) f.advance(elapsed);
    });
    try {
      if (elapsed === 184_000) assert.equal((await f.run()).outcome, 'updated');
      else await refused(f, /716 s needed/);
    } finally { mock.mock.restore(); }
  }
});

test('effective short, old and ambiguous unit limits cannot grant another 15 minutes', async t => {
  for (const unit of [manager(1080), manager(1200), manager(1980, 0), { ...manager(1980), run(){throw Error('no reply');} }])
    await refused(timed(t,850_000,unit),/not enough time/);
  await refused(timed(t,1000,manager(896)),/716 s needed/);
  // With a longer unit, also charge the time before the updater began.
  assert.equal((await timed(t,224_000,manager(1980,process.pid,140_000)).run()).outcome, 'updated');
  await refused(timed(t,224_000,manager(1980,process.pid,139_999)),/716 s needed/);
});

test('the second live check follows the early copy and changes invalidate the trial', async t => {
  for (const change of ['layout','schema','key','growth','settings','selection','integrity']) {
    const f = timed(t,0), probe = f.seams.probeService, file = defaultPath(f.home,'.local/share/dot-bridge/bridge.db');
    fs.mkdirSync(file+'.secrets');
    const key = path.join(file+'.secrets','storage.key');
    fs.writeFileSync(key,Buffer.alloc(32),{mode:0o600});
    let calls = 0;
    f.seams.probeService = async home => {
      const live = await probe(home);
      if (++calls === 2) {
        assert.ok(fs.existsSync(path.join(home,'update-backup/snapshot.pending')));
        if (change === 'integrity') fs.writeFileSync(path.join(home,'versions/0.7.0/.dalan-release.json'),'{"integrity":"different"}');
        else if (change === 'settings') fs.writeFileSync(path.join(home,'.config/dot-bridge/env'),'changed');
        else if (change === 'selection') fs.writeFileSync(path.join(f.repo,'package.json'),'{"version":"0.6.1"}');
        else if (change === 'key') fs.writeFileSync(key,Buffer.alloc(32,1));
        else {
          const db = new DatabaseSync(file);
          try { db.exec(change==='layout' ? 'CREATE TABLE changed(n)' : change==='schema' ? 'PRAGMA user_version=83' : 'INSERT INTO data VALUES(zeroblob(65536))'); } finally { db.close(); }
        }
      }
      return live;
    };
    if (change === 'growth') { const db = new DatabaseSync(file); db.exec('CREATE TABLE data(b)'); db.close(); }
    await refused(f,/changed|grew/i);
  }
});

test('growth from two to three pages scales the live health reserve by half the measured allowance', async t => {
  const f = timed(t, 0, manager(930)), file = defaultPath(f.home,'.local/share/dot-bridge/bridge.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE data(b)');
  db.close();
  const rehearse = f.seams.rehearseMigration;
  f.seams.rehearseMigration = async () => {
    const result = await rehearse(), writer = new DatabaseSync(file);
    try { writer.exec('INSERT INTO data VALUES(zeroblob(4096))'); } finally { writer.close(); }
    return result;
  };
  await refused(f,/794 s needed/);
});
