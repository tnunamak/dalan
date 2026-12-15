#!/usr/bin/env node
// Deploy safety of the one-owner lock (v3 W6.1, row W6a-02). Only the bridge service (src/server.mjs) takes the lock on
// <data dir>/home-owner.sqlite. The update's candidate self-check and catalog guard (src/service-update-runtime.mjs
// probeCandidate) run src/server.mjs with a scratch HOME, so they never meet the live service's lock. `dalan mcp` and the CLI
// never start a server, so they cannot hold the lock and keep the service from starting.
//
//   (1) the real candidate probe passes against a home whose bridge is running, and the running bridge is untouched;
//   (2) with a requester session (`dalan mcp`) open and after a CLI call, a stopped service starts again on its home at once.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { Bridge, repo } from './w6a-bridge-fixture.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { probeCandidate } from '../src/service-update-runtime.mjs';
import { until, childOutput } from '../src/test-support/until.mjs';

const scratch = () => fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-lock-update-'));
const kill = async child => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await new Promise(resolve => child.once('exit', resolve)); } };
const version = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;

test('(1) the update candidate self-check passes while the bridge on the same home runs, and the bridge is untouched', async t => {
  const root = scratch();
  const bridge = new Bridge(root, { lark: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const socket = adminSocketPath(bridge.data);
  const before = fs.statSync(socket).ino;
  // A real home has an https public URL; the fixture's http URL needs a test flag the candidate is never given. The running
  // bridge read as.json at its start, so only the candidate sees this.
  const asFile = path.join(bridge.config, 'as.json');
  fs.writeFileSync(asFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(asFile, 'utf8')), public_url: 'https://bridge.example.test' }), { mode: 0o600 });
  const scratchBase = path.join(root, 'scratch');
  const probe = await probeCandidate(bridge.home, { node: process.execPath, enable_workspace: false, enable_t3: false }, repo,
    { scratchBase, serviceEnvironment: () => ({}) });
  assert.equal(probe.version, version, 'the candidate answered its self-check');
  assert.ok(probe.catalogs.lark, 'the candidate served the configured worker');
  assert.deepEqual(fs.readdirSync(scratchBase), [], 'the candidate home was removed');
  assert.equal(bridge.child.exitCode, null, 'the running bridge was not stopped');
  assert.equal(fs.statSync(socket).ino, before, 'the running bridge kept its admin socket');
  assert.equal(bridge.cli(['status', '--json']).code, 0, 'the running bridge still answers');
});

test('(2) an open requester session and a CLI call never keep a stopped service from starting again on its home', async t => {
  const root = scratch();
  const bridge = new Bridge(root, { lark: {} });
  let next = null;
  t.after(async () => { await bridge.stop(); if (next) await kill(next); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  // A requester session as the plugin runs it: `dalan mcp` with this home, left open across the restart.
  const mcp = spawn(process.execPath, ['bin/dalan.mjs', 'mcp'], { cwd: repo, env: { ...bridge.env, DALAN_HOME: bridge.home }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => kill(mcp));
  let mcpOut = '';
  mcp.stdout.on('data', b => { mcpOut += b; });
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'w6a-fixture', version: '0' } } }) + '\n');
  await until(() => /"id":1/.test(mcpOut), childOutput(mcp), { timeoutMs: 10000, label: 'the awaited output' }).catch(() => {});
  assert.match(mcpOut, /"id":1/, 'the requester session answered');
  assert.equal(bridge.cli(['status', '--json']).code, 0, 'a CLI call against the running service');
  await bridge.stop();
  assert.equal(mcp.exitCode, null, 'the requester session is still open');
  // The updater's `systemctl restart`: the next service starts on the same home and environment.
  next = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env: bridge.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  next.stdout.on('data', b => { out += b; }); next.stderr.on('data', b => { out += b; });
  await until(() => /MCP listening on/.test(out) || next.exitCode !== null, childOutput(next), { timeoutMs: 20000, label: 'the awaited output' }).catch(() => {});
  assert.match(out, /MCP listening on/, `the next service must start: ${out}`);
  assert.doesNotMatch(out, /already owns this home/);
  assert.equal(bridge.cli(['status', '--json']).code, 0, 'the restarted service answers');
});
