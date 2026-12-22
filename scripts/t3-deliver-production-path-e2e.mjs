#!/usr/bin/env node
// A T3 delivery runs the production path: the real bridge server, the real `dalan` CLI, and Dalan's own T3 command
// (src/t3-cli.mjs) against a fake T3 server. DALAN_T3CODE_BIN is never set, so t3Bin() returns t3CliPath. Other delivery tests
// replace the whole T3 command with a fake, so they never run this path. Since T3's desktop install, `t3code` is the desktop
// app; the deployed bridge ran `t3code ... threads inspect`, so a result never reached its thread.
//   1. A submit with --deliver t3:<thread> is accepted when the matching `t3` command exists.
//   2. The finished result reaches the fake T3 server as an orchestration.dispatchCommand message.dispatch for that thread.
//   3. With only a desktop-app-like `t3code` on PATH, the same submit is refused and nothing is stored.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { portFromListeningBanner } from '../src/test-support/port.mjs';
import { environmentId, startFakeT3 } from './lib/fake-t3-server.mjs';
import { turnWakeOn } from './lib/wake-on-fixture.mjs';

const repo = resolve(new URL('..', import.meta.url).pathname);
const root = mkdtempSync(join(tmpdir(), 't3prod-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitFor = async (test, label, limit = 15000) => { for (let t = 0; t < limit; t += 50) { if (await test()) return; await sleep(50); } throw new Error(`timed out waiting for ${label}`); };
const assignment = request_id => ({ schema_version: 1, request_id, brief: 'T3 production path test', inputs: [], expected_output: 'result', execution_scope: 'read-only' });

const thread = '00000000-0000-4000-8000-0000000000a1';
const resultText = 'Exact result for the requester via the production path.';
const t3 = await startFakeT3(root, [thread]), { dispatched, log, command: fakeT3, home: t3Home } = t3;
// The desktop app: no output, exit 0, whatever the arguments.
const desktopDir = join(root, 'desktop'), desktopApp = join(desktopDir, 't3code');
mkdirSync(desktopDir); writeFileSync(desktopApp, '#!/bin/sh\nexit 0\n', { mode: 0o755 }); chmodSync(desktopApp, 0o755);

const baseEnv = { ...process.env };
for (const name of ['DALAN_T3CODE_BIN', 'DOT_BRIDGE_T3CODE_BIN', 'DALAN_T3_DRY_RUN', 'DOT_BRIDGE_T3_DRY_RUN', 'DALAN_T3_COMMAND', 'DOT_BRIDGE_T3_COMMAND', 'DALAN_LEGACY_PROFILE', 'DOT_BRIDGE_LEGACY_PROFILE']) delete baseEnv[name];
delete baseEnv.NODE_ENV;

const bridges = [];
async function startBridge(name, extraEnv) {
  const home = join(root, name), config = join(home, '.config', 'dot-bridge');
  mkdirSync(config, { recursive: true });
  // Profile mode (a worker is configured): the T3 availability check at submit applies only there.
  writeFileSync(join(config, 'workers.json'), JSON.stringify({ default_execution: 'host', workers: { dot: { connections: [{ issuer: 'https://fixture.invalid', subject: 'fixture', client_id: 'fixture' }] } } }), { mode: 0o600 });
  const env = { ...baseEnv, HOME: home, T3CODE_HOME: t3Home, DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_PORT: '0', ...extraEnv };
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '', port = null;
  child.stdout.on('data', b => { output += b; port ??= portFromListeningBanner(output); });
  child.stderr.on('data', b => { errors += b; });
  const bridge = { home, env, child, db: join(home, '.local', 'share', 'dot-bridge', 'bridge.db'), get port() { return port; } };
  bridges.push(bridge);
  await waitFor(() => port || child.exitCode !== null, `${name} bridge`);
  assert.equal(child.exitCode, null, `${name} bridge exited: ${errors}`);
  bridge.secret = readFileSync(join(config, 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  return bridge;
}
const run = (bridge, args, input = '') => new Promise(done => {
  const child = spawn(args[0], args.slice(1), { cwd: repo, env: bridge.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
  child.on('close', code => done({ code, stdout, stderr })); child.stdin.end(input);
});
const dalan = (bridge, ...args) => run(bridge, [process.execPath, 'bin/dalan.mjs', ...args]);
const submit = (bridge, id) => run(bridge, [process.execPath, 'bin/dalan.mjs', 'submit', '--deliver', `t3:${thread}`, '--stdin', '--json'], JSON.stringify(assignment(id)));
const rpc = async (bridge, name, args) => {
  const response = await fetch(`http://127.0.0.1:${bridge.port}/${bridge.secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }) });
  const body = await response.json();
  assert(!body.result.isError, body.result.content?.[0]?.text);
  return JSON.parse(body.result.content[0].text);
};
const get = async (bridge, id) => { const r = await dalan(bridge, 'get', id, '--json'); assert.equal(r.code, 0, r.stderr); return JSON.parse(r.stdout); };

try {
  // 1 and 2: the matching `t3` command exists.
  const good = await startBridge('good', { DALAN_T3_COMMAND: fakeT3 });
  assert.equal(good.env.DALAN_T3CODE_BIN, undefined, 'the production path must not use a fixture T3 command');
  // The result send starts a turn in the thread, so it is a wake: the owner turns wake on first. One send: caps of 1 fit it.
  await turnWakeOn({ home: good.home, caps: { chain: 1, binding24h: 1, owner24h: 1 } });
  const id = `req_${randomUUID()}`;
  const accepted = await submit(good, id);
  assert.equal(accepted.code, 0, `submit refused: ${accepted.stderr}`);
  assert.doesNotMatch(accepted.stderr, /needs T3 Code/);
  const submitted = await get(good, id);
  assert.equal(submitted.delivery_mode, `t3:${thread}`);
  assert.equal(submitted.environment_id, environmentId, 'submit recorded the environment from the T3 server');
  assert.ok(log.bounded >= 1, 'submit read the thread from the fake T3 server');
  const claim = await rpc(good, 'claim', { request_id: id, claimant: 'production-path-test' });
  await rpc(good, 'finish', { request_id: id, claim_id: claim.claim_id, outcome: 'completed', summary: resultText, result: resultText });
  let delivery;
  await waitFor(async () => { delivery = (await get(good, id)).result_delivery; return delivery?.delivery_state === 'delivered'; }, 'result delivered to T3');
  assert.equal(dispatched.length, 1, 'exactly one dispatch reached the fake T3 server');
  assert.equal(dispatched[0].tag, 'orchestration.dispatchCommand');
  assert.equal(dispatched[0].command.type, 'message.dispatch');
  assert.equal(dispatched[0].command.threadId, thread);
  assert.ok(dispatched[0].command.text.includes('Result ready for request '+id+'.'), 'dispatched text names the finished request');
  assert.ok(!dispatched[0].command.text.includes(resultText), 'dispatched text carries a reference to the result, not the result');
  assert.ok(dispatched[0].command.text.includes(`[dot-bridge event ${delivery.event_id}]`), 'dispatched text carries the event marker');
  assert.ok(log.tickets >= 1, 'the dispatch used a WebSocket ticket from the fake T3 server');
  assert.equal(delivery.attempt_state, 'attempt_observed');
  const notifications = new DatabaseSync(good.db, { readOnly: true });
  try { assert.ok(notifications.prepare("SELECT 1 FROM notifications WHERE request_id=? AND state='delivered'").get(id), 'notification recorded as delivered'); }
  finally { notifications.close(); }
  console.log('PASS t3:<thread> submit is accepted and the result reaches the T3 thread through Dalan\'s own T3 command');

  // 3: no `t3`, only the desktop app named `t3code`.
  const bad = await startBridge('bad', { PATH: desktopDir });
  const refusedId = `req_${randomUUID()}`;
  const refused = await submit(bad, refusedId);
  assert.notEqual(refused.code, 0, 'submit was accepted without a t3 command');
  assert.match(refused.stderr + refused.stdout, /needs T3 Code/);
  const stored = new DatabaseSync(bad.db, { readOnly: true });
  try { assert.equal(stored.prepare('SELECT count(*) AS n FROM assignments').get().n, 0, 'a refused submit stored nothing'); }
  finally { stored.close(); }
  assert.equal(dispatched.length, 1, 'the refused submit reached no T3 thread');
  console.log('PASS with only a desktop-app t3code on PATH, t3:<thread> submit is refused and nothing is stored');
} finally {
  for (const bridge of bridges) if (bridge.child.exitCode === null) { const exited = once(bridge.child, 'exit'); bridge.child.kill('SIGTERM'); await exited; }
  t3.close();
  rmSync(root, { recursive: true, force: true });
}
