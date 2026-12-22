#!/usr/bin/env node
// An agent session keeps its `dalan mcp` program open while the owner updates Dalan several times. A later update removes the folder that the
// program came from. Its tools must go on working, with the version that the service runs now.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { programFile } from '../src/follow-current.mjs';
import { stopChild } from '../src/test-support/process.mjs';

const repo = path.resolve(import.meta.dirname, '..'), home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-after-update-')));
let child;
try {
  const old = path.join(home, 'versions/old'); fs.mkdirSync(old, { recursive: true });
  for (const name of ['bin', 'src', 'packages', 'qualification', 'integrations', 'contracts', 'package.json']) fs.cpSync(path.join(repo, name), path.join(old, name), { recursive: true });
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(old, 'node_modules'));
  const current = path.join(home, 'current'); fs.symlinkSync(old, current);
  const env = { ...process.env, HOME: home, DALAN_HOME: home }; delete env.DALAN_FOLLOWED; delete env.DALAN_NO_FOLLOW;
  child = spawn(process.execPath, [path.join(old, 'bin/dalan.mjs'), 'mcp'], { cwd: home, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map(); let out = '', next = 0;
  child.stdout.on('data', data => { out += data; const lines = out.split('\n'); out = lines.pop(); for (const line of lines) { const m = JSON.parse(line); waiting.get(m.id)?.(m.result); } });
  const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const ask = (method, params) => new Promise((resolve, reject) => { const id = ++next; waiting.set(id, resolve); child.once('exit', () => reject(new Error('dalan mcp ended'))); send({ id, method, params }); });
  await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }); send({ method: 'notifications/initialized' });
  const wait = () => ask('tools/call', { name: 'dalan_jobs', arguments: {} });
  const before = await wait();

  fs.unlinkSync(current); fs.symlinkSync(repo, current); fs.rmSync(old, { recursive: true });
  const after = await wait();
  assert.notEqual(after.structuredContent?.code, 'owner_response_unavailable');
  assert.deepEqual(after.structuredContent, before.structuredContent, 'the same answer as before the update');

  // Its own package first; the current one only when that is gone; with neither, its own path, so the error names it.
  const own = path.join(repo, 'bin/dalan.mjs'), gone = path.join(old, 'bin/dalan.mjs');
  assert.equal(programFile(own, { env: { DALAN_HOME: home } }), own);
  assert.equal(programFile(gone, { env: { DALAN_HOME: home } }), own);
  assert.equal(programFile(gone, { env: {}, readHome: () => home }), own);
  assert.equal(programFile(gone, { env: {}, readHome: () => null }), gone);
} finally {
  if (child) await stopChild(child);
  fs.rmSync(home, { recursive: true, force: true });
}
console.log('mcp-after-update-test: PASS');
