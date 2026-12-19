import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as rehearsal from '../src/service-update-rehearsal.mjs';
import { serviceMain } from '../src/service.mjs';
import { updateService, serviceStatus } from '../src/service-update.mjs';
import { defaultPath } from '../src/paths.mjs';

function fixture(t, body) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-rehearsal-timeout-'));
  t.after(() => fs.rmSync(home,{force:true,recursive:true}));
  const candidate = path.join(home,'candidate'), live = path.join(home,'.local/share/dot-bridge/bridge.db');
  fs.mkdirSync(path.dirname(live),{recursive:true});
  const db = new DatabaseSync(live);
  db.exec('CREATE TABLE fixture(n INTEGER); INSERT INTO fixture VALUES(7);');
  db.close();
  fs.mkdirSync(path.join(candidate,'src'),{recursive:true});
  fs.writeFileSync(path.join(candidate,'src/store.mjs'),'// node stub deliberately does not load a Store\n');
  const node = path.join(home,'fixture-node');
  fs.writeFileSync(node,'#!/bin/sh\n'+body+'\n',{mode:0o700});
  return {home,candidate,node};
}

test('a large copy gets a longer rehearsal and a validated option may raise, not lower, its budget',()=>{
  const GiB = 1024 ** 3;
  assert.equal(rehearsal.rehearsalTimeoutMs(0),120_000);
  assert.equal(rehearsal.rehearsalTimeoutMs(2*GiB),360_000);
  assert.equal(rehearsal.rehearsalTimeoutMs(50*GiB),1_800_000);
  assert.equal(rehearsal.rehearsalTimeoutMs(2*GiB,600),600_000);
  assert.equal(rehearsal.rehearsalTimeoutMs(2*GiB,200),360_000);
  assert.throws(()=>rehearsal.rehearsalTimeoutMs(0,Infinity),/whole number/);
});

test('a killed child names the elapsed limit, copy size and retry command, not child source',async t=>{
  const f = fixture(t,'while :; do :; done');
  await assert.rejects(rehearsal.rehearseMigration({...f,timeout:50}),error=>{
    assert.match(error.message,/0\.05 second time limit/);
    assert.match(error.message,/database copy/);
    assert.match(error.message,/\([1-9][0-9]* bytes\)/);
    assert.match(error.message,/dalan service update --retry --rehearsal-timeout-seconds [1-9]/);
    assert.doesNotMatch(error.message,/pathToFileURL|process\.argv|Command failed|integrity_check/);
    return true;
  });
  assert.deepEqual(fs.readdirSync(path.join(f.home,'update-backup')),[]);
});

test('a failing child keeps the first stderr error and an empty stderr never dumps source',async t=>{
  const failed = fixture(t,"printf '%s\\n' 'Error: fixture migration cannot add column' '    at irrelevant frame' 'Error: later detail' >&2; exit 8");
  await assert.rejects(rehearsal.rehearseMigration(failed),error=>{
    assert.match(error.message,/Error: fixture migration cannot add column$/);
    assert.doesNotMatch(error.message,/irrelevant frame|later detail|pathToFileURL/);
    return true;
  });
  const silent = fixture(t,'exit 8');
  await assert.rejects(rehearsal.rehearseMigration(silent),error=>{
    assert.match(error.message,/code 8 without reporting an error/);
    assert.doesNotMatch(error.message,/pathToFileURL|process\.argv|Command failed|integrity_check/);
    return true;
  });
});

test('the updater option is documented and rejects misuse without touching a service',async()=>{
  const out=[];
  await serviceMain(['help'],{out:text=>out.push(text)});
  assert.match(out.join(''),/--rehearsal-timeout-seconds N/);
  await assert.rejects(serviceMain(['status','--rehearsal-timeout-seconds','900']),/only applies/);
  await assert.rejects(serviceMain(['update','--check','--rehearsal-timeout-seconds','900']),/only applies/);
  await assert.rejects(serviceMain(['update','--rehearsal-timeout-seconds','--retry']),/whole number|requires/);
  await assert.rejects(serviceMain(['update','--rehearsal-timeout-seconds','999999']),/from 1 to 3600/);
});

test('the actual updater deadline caps a raised child budget and tells the operator why',async t=>{
  const f=fixture(t,'while :; do :; done');
  await assert.rejects(rehearsal.rehearseMigration({...f,minimumSeconds:600,remainingMs:()=>40}),
    /0\.04 second time limit.*overall update deadline/);
});

test('the private child script receives the scratch copy and returns the schema verdict',async t=>{
  const f=fixture(t,'exit 99');
  fs.writeFileSync(path.join(f.candidate,'src/store.mjs'),"export class Store { constructor(copy, {upgradeSnapshot}) { if (!copy.includes('rehearsal-') || !upgradeSnapshot.witnessDir.endsWith('/witness')) throw new Error('not a scratch copy'); this.db={prepare:sql=>({get:()=>sql.includes('integrity_check')?{integrity_check:'ok'}:{user_version:3}}),close(){}}; } }\n");
  const result=await rehearsal.rehearseMigration({...f,node:process.execPath});
  assert.equal(result.schema_from,0);
  assert.equal(result.schema_to,3);
  assert.equal(result.ok,true);
});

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
