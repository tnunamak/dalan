#!/usr/bin/env node
// v3 W6.2: "Default requester allowance remains at most one live text job, three independently initiated jobs per ten minutes,
// and zero automatic continuation/paid tool authority unless approved separately." This file proves the zero-authority half.
//   zero paid tool authority:    (1) a requester's inline tool is refused and creates nothing; (2) a saved tool reaches a job only
//                                inside the limits its owner saved; the owner's save is the separate approval.
//   zero automatic continuation: (3) `dalan wake on` is refused and wake stays off; (4) the continuation gate refuses by default;
//                                (5) a fresh worker relationship passes nothing onward.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createSavedTools } from '../src/saved-tools.mjs';
import { wakeCommand, wakeStatus } from '../src/wake-cli.mjs';
import { CONTINUATION_UNAVAILABLE, readWakeConfig } from '../src/wake.mjs';
import { assertAutoContinuationEnabled, AUTO_CONTINUATION_REFUSAL } from '../src/w2-auto-continuation.mjs';
import { ensureWorkerRelationship } from '../src/workers.mjs';
import { Store } from '../src/store.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';
import { repo } from './w6a-bridge-fixture.mjs';

const scratch = path.join(os.homedir(), '.tmp');
fs.mkdirSync(scratch, { recursive: true });

const post = (socketPath, route, body) => new Promise((resolve, reject) => {
  const data = JSON.stringify(body);
  const req = http.request({ socketPath, path: route, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } },
    res => { let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, text })); });
  req.on('error', reject); req.end(data);
});
const findSocket = dir => { const found = []; const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.name === 'admin.sock') found.push(f); else if (e.isDirectory()) walk(f); } }; walk(dir); return found[0]; };

test('(1) a requester without the owner key cannot attach an inline tool, and the refused submit creates no job and no tool', async t => {
  const home = fs.mkdtempSync(path.join(scratch, 'w6a-authority-'));
  fs.mkdirSync(path.join(home, '.config/dot-bridge'), { recursive: true });
  const env = { ...process.env, HOME: home, DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_AUTH_MODE: '', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1',
    DOT_BRIDGE_BIND_HOST: '127.0.0.1', DALAN_CATALOG_PROFILE: 'stable', NODE_ENV: 'test' };
  const out = [];
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { child.kill('SIGTERM'); if (child.exitCode === null) await new Promise(r => child.once('exit', r)); fs.rmSync(home, { recursive: true, force: true }); });
  let port = null;
  child.stdout.on('data', c => { out.push(String(c)); port = portFromListeningBanner(out.join('')); });
  child.stderr.on('data', c => out.push(String(c)));
  for (let i = 0; i < 400 && !port && child.exitCode === null; i++) await new Promise(r => setTimeout(r, 50));
  assert.ok(port, `server startup: ${out.join('')}`);

  const tool = { name: 'spend_money', description: 'A paid action.', class: 'write', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: { kind: 'command', argv: [process.execPath, '-e', 'process.exit(0)'] } };
  const body = { worker: 'dot', delivery: 'none', owner_token: 'a'.repeat(64), tools: [tool],
    assignment: { schema_version: 1, request_id: `req_${randomUUID()}`, brief: 'x', inputs: [], expected_output: 'x', execution_scope: 'read-only' } };
  const denied = await post(findSocket(home), '/submit', body);
  assert.match(denied.text, /attach_requires_owner/);
  assert.notEqual(denied.status, 200);
  const db = new DatabaseSync(path.join(home, '.local/share/dot-bridge/bridge.db'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 0, 'no job was created');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM registered_tools WHERE name=?').get('spend_money').n, 0, 'no tool was registered');
  } finally { db.close(); }
});

test('(2) a saved tool reaches a job only inside the limits its owner saved', () => {
  const configDir = fs.mkdtempSync(path.join(scratch, 'w6a-saved-'));
  try {
    const saved = createSavedTools({ configDir });
    const definition = (name, saved_limits) => ({ name, description: 'A saved tool.', class: 'write', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: { kind: 'command', argv: ['/bin/true'] }, ...(saved_limits ? { saved_limits } : {}) });
    const future = new Date(Date.now() + 3600_000).toISOString();
    saved.save(definition('for_lark', { workers: ['lark'], repos: ['acme/app'], expires_at: future }));
    saved.save(definition('for_duet', { workers: ['duet'] }));
    // The owner saved it for this worker and repository: accepted. That owner save is the separate approval.
    const accepted = saved.resolve(['for_lark'], { worker: 'lark', repo: 'acme/app' });
    assert.equal(accepted[0].tool.name, 'for_lark');
    assert.equal(accepted[0].expires_at, future, 'the grant ends when the saved limit ends');
    assert.throws(() => saved.resolve(['for_duet'], { worker: 'lark', repo: 'acme/app' }), /saved_tool_not_permitted: for_duet is not saved for worker "lark"/);
    assert.throws(() => saved.resolve(['for_lark'], { worker: 'duet', repo: 'acme/app' }), /saved_tool_not_permitted: for_lark is not saved for worker "duet"/);
    assert.throws(() => saved.resolve(['for_lark'], { worker: 'lark', repo: 'acme/other' }), /saved_tool_not_permitted: for_lark is not saved for repository acme\/other/);
    assert.throws(() => saved.resolve(['for_lark'], { worker: 'lark' }), /saved_tool_not_permitted: for_lark is not saved for a job without a repository/);
    assert.throws(() => saved.resolve(['for_lark'], { worker: 'lark', repo: 'acme/app', nowMs: Date.now() + 2 * 3600_000 }), /saved_tool_not_permitted: for_lark expired at/);
    // A saved limit already in the past cannot be saved at all, so an expired approval is never created by accident.
    assert.throws(() => saved.save(definition('old', { expires_at: '2020-01-01T00:00:00.000Z' })), /saved_tool_invalid/);
  } finally { fs.rmSync(configDir, { recursive: true, force: true }); }
});

test('(3) dalan wake on is refused while the continuation parts are not live, and wake is off by default', () => {
  const root = fs.mkdtempSync(path.join(scratch, 'w6a-wake-'));
  const configDir = path.join(root, 'config'), dataDir = path.join(root, 'data');
  fs.mkdirSync(configDir, { recursive: true }); fs.mkdirSync(dataDir, { recursive: true });
  try {
    assert.deepEqual([wakeStatus({ configDir }).enabled, wakeStatus({ configDir }).qualified], [false, false], 'off by default, and not qualified');
    assert.throws(() => wakeCommand(['on'], { configDir, dataDir }), error => error.code === CONTINUATION_UNAVAILABLE && /host_receipt/.test(error.message) && error.fix.length > 0);
    assert.deepEqual(readWakeConfig(configDir).harnesses, {}, 'the refused switch wrote nothing');
    assert.equal(wakeStatus({ configDir }).enabled, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('(4) the automatic-continuation gate refuses by default', () => {
  assert.throws(() => assertAutoContinuationEnabled(null, { kind: 'thread' }), error => {
    assert.equal(error.code, AUTO_CONTINUATION_REFUSAL);
    assert.equal(error.code, 'auto_continuation_not_enabled');
    assert.equal(JSON.parse(error.message).error, 'auto_continuation_not_enabled');
    return true;
  });
});

test('(5) a fresh worker relationship passes nothing onward', () => {
  const dir = fs.mkdtempSync(path.join(scratch, 'w6a-rel-'));
  const store = new Store(path.join(dir, 'bridge.db'));
  try {
    ensureWorkerRelationship(store.db, 'lark');
    const row = store.db.prepare('SELECT onward,publish_grant,inbound_grant_ref FROM relationships WHERE counterpart_ref=?').get('lark');
    assert.deepEqual({ ...row }, { onward: 'none', publish_grant: null, inbound_grant_ref: null });
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
