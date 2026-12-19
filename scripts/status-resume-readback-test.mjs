#!/usr/bin/env node
// /status reports the resume route as a notification until the bridge db holds a verified turn_started host receipt,
// and as turn readback after one lands (v3:455,486; R-159). Runs against a real server over its admin socket.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { defaultPath } from '../src/paths.mjs';
import { fixtureEnv, FIXTURE_PRELOAD_NODE_OPTIONS } from '../src/test-support/fixture-env.mjs';
import { qualifyResumeReadbackFixture, recordedResumeFixture } from '../src/test-support/resume-readback-fixture.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const root = process.env.DOT_BRIDGE_TEST_TMP || path.join(os.homedir(), '.tmp');
fs.mkdirSync(root, { recursive: true });
const home = fs.mkdtempSync(path.join(root, 'status-resume-readback-'));
// The bridge needs the fixture supervisor edition (the fixture preload) for the current turn receipt to qualify.
const env = fixtureEnv(home, { DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', NODE_OPTIONS: FIXTURE_PRELOAD_NODE_OPTIONS });
const server = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '', errors = '', exited = false, port;
const stopped = new Promise(resolve => server.once('exit', () => { exited = true; resolve(); }));
server.stdout.on('data', b => { output += b; const m = /^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(output); if (m) port = Number(m[1]); });
server.stderr.on('data', b => { errors += b; });
const socketPath = adminSocketPath(defaultPath(home, '.local/share/dot-bridge'));
try {
  for (const deadline = Date.now() + 15000; !port && !exited && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(port, `bridge did not start: ${errors}`);
  const status = () => new Promise((resolve, reject) => {
    http.get({ socketPath, path: '/status' }, res => { let body = ''; res.on('data', x => { body += x; }); res.on('end', () => resolve(JSON.parse(body))); }).on('error', reject);
  });
  const readback = async () => (await status()).routes.find(route => route.name === 'resume').readback;
  assert.equal(await readback(), 'transport', 'no verified turn_started receipt: notification only');
  const db = new DatabaseSync(defaultPath(home, '.local/share/dot-bridge', 'bridge.db'));
  try {
    // The fixture's certificate starts well before the server clock's uncertainty interval.
    const now = Date.now() - 600_000;
    recordedResumeFixture(db,{now,qualified:false});
    assert.equal(await readback(),'transport','a stored receipt without current qualification remains notification only');
    assert.equal(db.prepare('SELECT count(*) AS n FROM w2_route_certificates').get().n,0);
    const servingReleaseId=(await status()).worker_instruction_release.release_id;
    assert.equal(typeof servingReleaseId,'string');
    assert.notEqual(servingReleaseId,'unknown');
    qualifyResumeReadbackFixture(db,now,{servingReleaseId});
  } finally { db.close(); }
  assert.equal(await readback(),'turn','the current qualified, scoped turn receipt makes /status show turn readback');
  console.log('PASS /status shows resume as turn readback once a turn_started receipt exists');
} finally {
  if (!exited) { try { process.kill(-server.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } await stopped; }
  fs.rmSync(socketPath, { force: true });
  fs.rmSync(home, { recursive: true, force: true });
}
