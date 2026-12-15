#!/usr/bin/env node
// v3 W6.1 "Choose one tenant-owner per canonical home/issuer/daemon for W6 v1 ... Separate owners on one machine have
// disjoint local homes, issuer keys, Store/outbox, process/supervisor, admin IPC ... No shared log, doctor or filesystem
// inspection across those boundaries." Amendment 4: "Fail it if one bridge serves more than one owner."
//
// Entry points that can open or change a home's owner state, and what the test shows for each:
//   (1) `src/server.mjs`, the only code that opens the Store for serving, in the built-in authorization mode and in the other
//       modes: a second service on a home that has an owner is refused, and the first owner keeps its admin socket;
//   (2) `dalan as-init` with another public URL (a second issuer), `dalan as-rotate-keys` and `dalan restore`: each is
//       refused while the owner runs, and no config file or database changes;
//   (3) two homes on one machine: separate Store, owner lock, issuer keys, operator key, admin socket and request log, and
//       the status of one home names nothing of the other.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { Bridge, repo } from './w6a-bridge-fixture.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { until, childOutput } from '../src/test-support/until.mjs';

const scratch = () => fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-owner-'));
const digestOf = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const digests = dir => Object.fromEntries(fs.readdirSync(dir).sort().map(name => [name, path.join(dir, name)])
  .filter(([, file]) => fs.statSync(file).isFile() && !/-wal$|-shm$/.test(file)).map(([name, file]) => [name, digestOf(file)]));
// A timeout is not an error here: the caller's assertion on the exit code reports it, with the service's output.
const exited = (child, ms) => until(() => child.exitCode !== null || child.signalCode !== null, childOutput(child), { timeoutMs: ms, label: 'the service to exit' }).catch(() => {}).then(() => child.exitCode);
// A second server process with the same environment as a running bridge.
async function startSecond(env) {
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = []; child.stdout.on('data', b => out.push(String(b))); child.stderr.on('data', b => out.push(String(b)));
  return { child, text: () => out.join(''), listening: () => /MCP listening on/.test(out.join('')) };
}
const kill = async child => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await new Promise(resolve => child.once('exit', resolve)); } };

test('(1a) a second service on a home that has an owner is refused in built-in authorization mode, and the owner keeps its admin socket', async t => {
  const root = scratch();
  const bridge = new Bridge(root, { lark: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const socket = adminSocketPath(bridge.data);
  const before = fs.statSync(socket).ino;
  const second = await startSecond(bridge.env);
  t.after(() => kill(second.child));
  assert.notEqual(await exited(second.child, 20000), null, `the second service must stop: ${second.text()}`);
  assert.notEqual(second.child.exitCode, 0);
  assert.equal(second.listening(), false, 'the refused service never listened');
  assert.match(second.text(), /ownership unavailable|already owns this home/);
  assert.equal(fs.statSync(socket).ino, before, 'the first owner still holds its own admin socket');
  assert.equal(bridge.cli(['status', '--json']).code, 0, 'the first owner still answers');
});

test('(1b) a second service on a home that has an owner is refused when the built-in authorization server is off', async t => {
  const home = scratch();
  fs.mkdirSync(path.join(home, '.config/dot-bridge'), { recursive: true });
  const env = { ...process.env, HOME: home, DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_AUTH_MODE: '', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1',
    DOT_BRIDGE_BIND_HOST: '127.0.0.1', DALAN_CATALOG_PROFILE: 'stable', NODE_ENV: 'test' };
  for (const key of Object.keys(env)) if (key.startsWith('DALAN_HOST_CHECK_UNIT')) delete env[key];
  // The first owner runs a full garbage collection every 100 ms and says so after the tenth, so a lock handle that nothing
  // keeps reachable has been collected, and its lock dropped, before the second service starts.
  const first = await startSecond({ ...env, NODE_OPTIONS: `${env.NODE_OPTIONS || ''} --expose-gc --import=data:text/javascript,globalThis.w6aGc=0;setInterval(()=>{globalThis.gc();if(++globalThis.w6aGc===10)process.stderr.write('w6a-ten-collections-done')},100).unref()`.trim() });
  t.after(async () => { await kill(first.child); fs.rmSync(home, { recursive: true, force: true }); });
  await until(() => first.listening() || first.child.exitCode !== null, childOutput(first.child), { timeoutMs: 30000, label: 'the awaited output' }).catch(() => {});
  assert.ok(first.listening(), `the first service must start: ${first.text()}`);
  await until(() => /w6a-ten-collections-done/.test(first.text()) || first.child.exitCode !== null, childOutput(first.child), { timeoutMs: 20000, label: 'the awaited output' }).catch(() => {});
  assert.match(first.text(), /w6a-ten-collections-done/, 'the first owner ran its garbage collections');
  const data = path.join(home, '.local/share/dot-bridge');
  const socket = adminSocketPath(data);
  const before = fs.statSync(socket).ino;
  const second = await startSecond(env);
  t.after(() => kill(second.child));
  assert.notEqual(await exited(second.child, 20000), null, `the second service must stop, not serve the same home: ${second.text()}`);
  assert.notEqual(second.child.exitCode, 0);
  assert.equal(second.listening(), false, 'the refused service never listened');
  assert.match(second.text(), /already owns this home/);
  assert.equal(fs.statSync(socket).ino, before, 'the second service did not take over the first one\'s admin socket');
  assert.equal(first.child.exitCode, null, 'the first owner is still running');
});

test('(2) with an owner running, another issuer, a key rotation and a restore are each refused and change nothing', async t => {
  const root = scratch();
  const bridge = new Bridge(root, { lark: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const backup = bridge.cli(['backup', '--out', path.join(root, 'copy.db'), '--json']);
  assert.equal(backup.code, 0, backup.stderr + backup.stdout);
  const config = digests(bridge.config), store = bridge.sql('SELECT COUNT(*) AS n FROM relationships')[0].n;

  const issuer = bridge.cli(['as-init', '--public-url', 'https://second-owner.example.test']);
  assert.notEqual(issuer.code, 0, issuer.stdout);
  assert.match(issuer.stdout + issuer.stderr, /changing the public URL changes the issuer/);
  const rotate = bridge.cli(['as-rotate-keys']);
  assert.notEqual(rotate.code, 0, rotate.stdout);
  assert.match(rotate.stdout + rotate.stderr, /AS ownership unavailable/);
  const restore = bridge.cli(['restore', path.join(root, 'copy.db'), '--yes', '--json']);
  assert.notEqual(restore.code, 0, restore.stdout);
  assert.match(restore.stdout + restore.stderr, /must be stopped before its database is replaced/);

  const after = digests(bridge.config);
  for (const name of Object.keys(config).filter(n => !/^as\.sqlite/.test(n))) assert.equal(after[name], config[name], `${name} was not changed`);
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM relationships')[0].n, store, 'the Store was not changed');
});

test('(3) two homes on one machine share no Store, owner lock, issuer key, operator key, admin socket or log, and one home\'s status names nothing of the other', async t => {
  const rootA = scratch(), rootB = scratch();
  const a = new Bridge(rootA, { alpha: {} }), b = new Bridge(rootB, { beta: {} });
  t.after(async () => { await a.stop(); await b.stop(); fs.rmSync(rootA, { recursive: true, force: true }); fs.rmSync(rootB, { recursive: true, force: true }); });
  await a.start(); await b.start();
  // Work only A has.
  const submitted = a.cli(['submit', '--stdin', '--json', '--worker', 'alpha'], JSON.stringify({ schema_version: 1, request_id: 'req_only_in_home_a', brief: 'Pick a label.', inputs: [], expected_output: 'One label', execution_scope: 'read-only' }));
  assert.equal(submitted.code, 0, submitted.stderr + submitted.stdout);

  const files = bridge => ({
    store: path.join(bridge.data, 'bridge.db'), lock: path.join(bridge.config, 'as-owner.sqlite'), as_store: path.join(bridge.config, 'as.sqlite'),
    jwks: path.join(bridge.config, 'as-jwks.json'), operator: path.join(bridge.config, 'operator.key'), env: path.join(bridge.config, 'env'),
    socket: adminSocketPath(bridge.data), log: path.join(bridge.home, '.local/state/dot-bridge/requests.jsonl'),
  });
  const fa = files(a), fb = files(b);
  for (const name of Object.keys(fa)) {
    assert.notEqual(fa[name], fb[name], `${name} must not be one path for two homes`);
    assert.ok(fs.existsSync(fa[name]) || name === 'jwks', `fixture: ${name} of home A exists`);
  }
  for (const name of ['operator', 'env']) assert.notEqual(fs.readFileSync(fa[name], 'utf8'), fs.readFileSync(fb[name], 'utf8'), `${name} differs between homes`);
  const keyFiles = bridge => fs.readdirSync(bridge.config).filter(n => /jwks|cookies|key/i.test(n) && n !== 'operator.key').map(n => digestOf(path.join(bridge.config, n)));
  const keysA = keyFiles(a), keysB = keyFiles(b);
  assert.ok(keysA.length > 0, 'fixture: home A has issuer key files');
  assert.deepEqual(keysA.filter(d => keysB.includes(d)), [], 'no issuer or cookie key is shared');
  assert.equal(fs.statSync(fa.socket).mode & 0o777, 0o600, 'the admin socket is private to its owner');

  // The Store of one home holds nothing of the other.
  assert.deepEqual(a.sql('SELECT request_id FROM assignments').map(r => r.request_id), ['req_only_in_home_a']);
  assert.deepEqual(b.sql('SELECT request_id FROM assignments'), []);
  assert.deepEqual(b.sql('SELECT worker FROM worker_modes WHERE worker=?', 'alpha'), []);
  // Status and the request log of home B name nothing of home A.
  const statusB = JSON.stringify(b.status());
  for (const mine of ['alpha', 'req_only_in_home_a', rootA, a.pub]) assert.ok(!statusB.includes(mine), `status of home B names ${mine}`);
  const logB = fs.existsSync(fb.log) ? fs.readFileSync(fb.log, 'utf8') : '';
  for (const mine of ['alpha', 'req_only_in_home_a', rootA]) assert.ok(!logB.includes(mine), `the log of home B names ${mine}`);
  const doctorB = b.cli(['doctor', '--json']);
  for (const mine of ['alpha', 'req_only_in_home_a', rootA]) assert.ok(!(doctorB.stdout + doctorB.stderr).includes(mine), `doctor of home B names ${mine}`);
  // And a command aimed at home B reaches B's socket, not A's.
  assert.ok(b.status().by_worker.beta && !b.status().by_worker.alpha);
});
