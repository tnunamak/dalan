// Uninstall says which access stays active and revokes chosen roles only on request.
// Restore-check and install say plainly when keys are lost.
import { spawn as startProcess } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { defaultPath } from '../src/paths.mjs';
import { installService, uninstallService, serviceMain } from '../src/service.mjs';
import { acquireUpdateLock } from '../src/service-update-lock.mjs';
import { AsStore } from '../src/as-store.mjs';
import { LOST_KEYS_SENTENCE, findLostKeys } from '../src/lost-keys.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = path.join(os.homedir(), '.tmp');
fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
const root = fs.mkdtempSync(path.join(fs.realpathSync(scratch), 'sur-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const userHome = path.join(root, 'user');
fs.mkdirSync(userHome, { mode: 0o700 });
const env = { ...process.env, HOME: userHome, XDG_CONFIG_HOME: path.join(userHome, '.config') };
const spawn = (_command, args) => ({ status: 0, stdout: args[1] === 'show' ? 'LoadState=loaded\nActiveState=inactive\n' : '', stderr: '' });
let port = 8901;
const ports = new Map();

async function installedHome(name) {
  const home = path.join(root, name);
  ports.set(home, port);
  await installService({ home, origin: `https://${name}.example.test`, port: port, target: `127.0.0.1:${port++}`, workers: ['dot', 'muse'] },
    { env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', spawn, waitForSocket: async () => true });
  return home;
}
const configOf = home => defaultPath(home, '.config/dot-bridge');
// One live worker connection ("dot"), one revoked ("muse"), and one owner-added requester client.
function seedStore(home) {
  const store = new AsStore(path.join(configOf(home), 'as.sqlite'));
  store.addStaticClient('requester_client_1', { client_name: 'Laptop requester', redirect_uris: ['http://127.0.0.1:1/cb'] });
  // A hosted app registers itself (not a static client) and is paired as a worker connection.
  const window = store.openWindow('dot', 10);
  store.admission.run(window.generation, () => store.upsert('Client', 'dcr_client_1', { client_name: 'Hosted app', redirect_uris: ['https://claude.ai/cb'] }, undefined));
  store.closeWindow();
  const pair = (worker, uid, code, grantId) => {
    store.openWindow(worker, 10);
    store.pairingFor(uid, { client_id: 'dcr_client_1', client_name: 'Hosted app', redirect_uri: 'https://claude.ai/cb', resource: 'https://r.example.test/x/mcp',
      scopes: 'dalan.work', interaction_expires_at: Date.now() + 600000 }, store.window());
    const row = store.db.prepare('SELECT code FROM pairings WHERE uid=?').get(uid);
    const plan = { expected: 'seed', digestOf: () => 'seed' };
    assert.ok(store.reserve(row.code, plan));
    store.commitApproval({ code: row.code, worker, grantId, snapshot: { client_id: 'dcr_client_1', redirect_uri: 'https://claude.ai/cb', resource: 'https://r.example.test/x/mcp', scopes: 'dalan.work' }, replace: false, plan });
    store.closeWindow();
  };
  pair('dot', 'uid-dot', 'x', 'g1');
  pair('muse', 'uid-muse', 'y', 'g2');
  store.revokeGrant('g2', 'owner_revoked');
  store.db.close();
}
function state(home) {
  const db = new DatabaseSync(path.join(configOf(home), 'as.sqlite'), { readOnly: true });
  try {
    return { active: db.prepare('SELECT worker FROM connections WHERE revoked_at IS NULL').all().map(r => r.worker),
      statics: db.prepare('SELECT client_id FROM static_clients').all().map(r => r.client_id) };
  } finally { db.close(); }
}
// Reads a backed-up copy of the home's state that has been moved aside.
const moved = result => { assert.ok(result.moved_to); return result.moved_to; };

test('uninstall lists the roles left active and revokes nothing by default', async () => {
  const home = await installedHome('list');
  seedStore(home);
  const result = await uninstallService({ home }, { env, platform: 'linux', spawn });
  assert.deepEqual(result.roles_left_active, { workers: ['dot'], requesters: ['Laptop requester'], configured_workers: ['muse'] });
  assert.equal(result.revoked, undefined);
  assert.deepEqual(state(moved(result)), { active: ['dot'], statics: ['requester_client_1'] });
});

test('uninstall accepts a receipt whose home is named through a symlink', async () => {
  const home = await installedHome('symlink-receipt');
  const link = path.join(root, 'symlink-receipt-link');
  fs.symlinkSync(home, link, 'dir');
  const receiptFile = path.join(configOf(home), 'service-install.json');
  const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
  fs.writeFileSync(receiptFile, `${JSON.stringify({ ...receipt, home: link }, null, 2)}\n`, { mode: 0o600 });
  const result = await uninstallService({ home }, { env, platform: 'linux', spawn });
  assert.equal(result.home, home);
  assert.ok(result.moved_to);
});

test('--revoke workers revokes worker connections only', async () => {
  const home = await installedHome('workers');
  seedStore(home);
  const out = [];
  const result = await serviceMain(['uninstall', '--home', home, '--revoke', 'workers'], { env, platform: 'linux', spawn, out: line => out.push(line) });
  assert.deepEqual(result.revoked, { workers: ['dot'] });
  assert.deepEqual(result.roles_left_active, { workers: [], requesters: ['Laptop requester'], configured_workers: ['muse'] });
  assert.deepEqual(state(moved(result)), { active: [], statics: ['requester_client_1'] });
  assert.ok(out.includes(`Revoked workers: ${'dot'}`));
  assert.ok(out.some(line => /Still authorized \(requesters\): Laptop requester\. Revoke with dalan service uninstall --revoke requesters/.test(line)));
  assert.ok(!out.some(line => /Still authorized \(workers\)/.test(line)));
  assert.ok(out.some(line => /^Configured workers not connected now: muse\./.test(line)));
});

test('--revoke workers --revoke requesters revokes both; a bad kind is refused', async () => {
  const bad = await installedHome('bad');
  await assert.rejects(uninstallService({ home: bad, revoke: ['proxy'] }, { env, platform: 'linux', spawn }), /--revoke takes workers or requesters/);
  assert.ok(fs.existsSync(bad));
  const home = await installedHome('both');
  seedStore(home);
  const result = await serviceMain(['uninstall', '--home', home, '--revoke=workers', '--revoke', 'requesters', '--json'], { env, platform: 'linux', spawn, out() {} });
  assert.deepEqual(result.revoked, { workers: ['dot'], requesters: ['Laptop requester'] });
  assert.deepEqual(state(moved(result)), { active: [], statics: [] });
});

test('an unreadable store gives unknown with a reason, never an empty list', async () => {
  const home = await installedHome('unreadable');
  fs.writeFileSync(path.join(configOf(home), 'as.sqlite'), 'this is not a database', { mode: 0o600 });
  const result = await uninstallService({ home }, { env, platform: 'linux', spawn });
  for (const kind of ['workers', 'requesters']) {
    assert.equal(result.roles_left_active[kind].unknown, true);
    assert.match(result.roles_left_active[kind].reason, /could not be read/);
  }
  const missing = await installedHome('missing');
  const result2 = await uninstallService({ home: missing }, { env, platform: 'linux', spawn });
  assert.equal(result2.roles_left_active.workers.unknown, true);
  assert.match(result2.roles_left_active.workers.reason, /missing/);
});

test('configured workers not connected are listed by name; an unreadable workers config is unknown, never empty', async () => {
  const home = await installedHome('configured');
  seedStore(home);
  const before = fs.readFileSync(path.join(configOf(home), 'workers.json'), 'utf8');
  const result = await uninstallService({ home }, { env, platform: 'linux', spawn });
  assert.deepEqual(result.roles_left_active.configured_workers, ['muse']);
  assert.equal(fs.readFileSync(path.join(configOf(moved(result)), 'workers.json'), 'utf8'), before, 'listing changes nothing');
  const broken = await installedHome('configured-broken');
  seedStore(broken);
  fs.writeFileSync(path.join(configOf(broken), 'workers.json'), '{not json', { mode: 0o600 });
  const out = [];
  const result2 = await serviceMain(['uninstall', '--home', broken], { env, platform: 'linux', spawn, out: line => out.push(line) });
  assert.equal(result2.roles_left_active.configured_workers.unknown, true);
  assert.match(result2.roles_left_active.configured_workers.reason, /workers\.json could not be read/);
  assert.deepEqual(result2.roles_left_active.workers, ['dot']);
  assert.ok(out.some(line => /^Configured workers not connected now: unknown, /.test(line)));
  const absent = await installedHome('configured-absent');
  fs.rmSync(path.join(configOf(absent), 'workers.json'));
  const result3 = await uninstallService({ home: absent }, { env, platform: 'linux', spawn });
  assert.match(result3.roles_left_active.configured_workers.reason, /workers\.json is missing/);
});

test('restore-check with a missing key reports recovery new_home_required and the sentence', () => {
  const data = path.join(root, 'rc-data'), config = path.join(root, 'rc-config');
  fs.mkdirSync(data, { mode: 0o700 }); fs.mkdirSync(config, { mode: 0o700 });
  const db = new DatabaseSync(path.join(data, 'bridge.db'));
  db.exec('CREATE TABLE subscription_storage_meta(id INTEGER PRIMARY KEY, verifier TEXT); CREATE TABLE assignments(request_id TEXT, status TEXT); PRAGMA user_version=52');
  db.close();
  const run = spawnSync(process.execPath, [path.join(repo, 'src/restore-check.mjs'), data, config], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.equal(JSON.parse(run.stdout).recovery, 'new_home_required');
  assert.ok(run.stderr.includes(LOST_KEYS_SENTENCE));
});

test('service install over a home whose store key is gone says keys are lost', async () => {
  const home = await installedHome('lostkey');
  const store = new AsStore(path.join(configOf(home), 'as.sqlite'));
  store.db.close();
  fs.rmSync(path.join(configOf(home), 'as-storage.key'));
  const opts = { home, origin: 'https://lostkey.example.test', port: ports.get(home), target: `127.0.0.1:${ports.get(home)}`, workers: ['dot', 'muse'] };
  await assert.rejects(installService(opts, { env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', spawn, waitForSocket: async () => true }),
    error => error.recovery === 'new_home_required' && error.message.includes(LOST_KEYS_SENTENCE));
});

test('a missing key with an unreadable database refuses instead of passing', () => {
  const data = path.join(root, 'uk-data'), config = path.join(root, 'uk-config');
  fs.mkdirSync(data, { mode: 0o700 }); fs.mkdirSync(config, { mode: 0o700 });
  fs.writeFileSync(path.join(config, 'as.sqlite'), 'this is not a database, it is long enough to be rejected by sqlite as garbage content');
  const found = findLostKeys({ dataRoot: data, configRoot: config });
  assert.equal(found.lost, false);
  assert.match(found.detail, /^cannot verify the authorization storage key: the database is unreadable/);
});

// Another process that reads the lock file for `ms` milliseconds.
function lookAt(file, ms) {
  const code = `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1], { readOnly: true }); db.exec('BEGIN'); db.prepare('SELECT count(*) FROM sqlite_schema').get();
    process.stdout.write('looking'); setTimeout(() => db.close(), ${ms});`;
  const child = startProcess(process.execPath, ['--no-warnings', '-e', code, file], { stdio: ['ignore', 'pipe', 'inherit'] });
  return { started: once(child.stdout, 'data'), ended: once(child, 'exit') };
}
test('uninstall refuses while an update runs or a journal is pending, stopping nothing', async () => {
  const calls = [];
  const recordingSpawn = (command, args) => { calls.push([command, ...args]); return spawn(command, args); };
  const journalHome = await installedHome('journal');
  fs.writeFileSync(path.join(journalHome, 'update-transaction.json'), JSON.stringify({ phase: 'switched' }), { mode: 0o600 });
  await assert.rejects(uninstallService({ home: journalHome }, { env, platform: 'linux', spawn: recordingSpawn }), /update is pending recovery/);
  assert.ok(fs.existsSync(journalHome), 'home with a pending journal is not moved aside');
  const lockedHome = await installedHome('updating');
  const release = acquireUpdateLock(lockedHome);
  try {
    await assert.rejects(uninstallService({ home: lockedHome }, { env, platform: 'linux', spawn: recordingSpawn }), /another service update is already running/);
  } finally { release(); }
  assert.ok(fs.existsSync(lockedHome), 'home is not moved aside while an update runs');
  assert.ok(!calls.some(call => call.includes('disable')), 'no units are stopped on refusal');
  // The service looks at that lock now and then. A look is over in a moment, and the uninstall waits for it.
  const looking = lookAt(path.join(lockedHome, 'update-lock.sqlite'), 100);
  await looking.started;
  const result = await uninstallService({ home: lockedHome }, { env, platform: 'linux', spawn });
  assert.ok(result.moved_to, 'uninstall proceeds once the update lock is free');
  await looking.ended;
});
