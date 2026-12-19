// A caller that asks the bridge for something while it restarts gets its answer once the bridge is back, not an error.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { adminRequestThroughRestart } from '../src/acp-bridge.mjs';

const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rr-'));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
process.env.DOT_ACP_RESTART_RETRY_STEP_MS = '40';

const listen = (socket, handler) => new Promise(resolve => { const server = http.createServer(handler); server.listen(socket, () => resolve(server)); });
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const closeServer = server => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); });

test('a restart in the middle of a call (socket gone, then quiescing, then open) ends with the answer', async () => {
  process.env.DOT_ACP_RESTART_RETRY_MS = '5000';
  const socket = path.join(scratch, 'a.sock');
  let quiescingAnswers = 0, writes = 0;
  const call = adminRequestThroughRestart(socket, '/submit', { method: 'POST', payload: { id: 'x' } });
  await new Promise(resolve => setTimeout(resolve, 250)); // the socket does not exist yet: the bridge is down
  const server = await listen(socket, (req, res) => {
    req.resume();
    if (quiescingAnswers < 2) { quiescingAnswers++; return json(res, 503, { error: 'bridge_quiescing: bridge paused for a restart; retry after it reopens.' }); }
    writes++; json(res, 200, { ok: true });
  });
  try {
    assert.deepEqual(await call, { ok: true });
    assert.equal(quiescingAnswers, 2);
    assert.equal(writes, 1, 'the write reached the bridge once, after it reopened');
  } finally { await closeServer(server); }
});

test('a write that was sent and then timed out is not repeated', async () => {
  process.env.DOT_ACP_RESTART_RETRY_MS = '5000';
  const socket = path.join(scratch, 'b.sock');
  let seen = 0;
  const server = await listen(socket, req => { req.resume(); seen++; /* never answers */ });
  try {
    await assert.rejects(adminRequestThroughRestart(socket, '/submit', { method: 'POST', payload: { id: 'y' }, timeoutMs: 150 }), e => e.kind === 'transport');
    assert.equal(seen, 1);
  } finally { await closeServer(server); }
});

test('a read that timed out is repeated, and the budget ends the retrying', async () => {
  process.env.DOT_ACP_RESTART_RETRY_MS = '5000';
  const socket = path.join(scratch, 'c.sock');
  let seen = 0;
  const server = await listen(socket, (req, res) => { req.resume(); seen++; if (seen >= 2) json(res, 200, { counts: [] }); });
  try {
    assert.deepEqual(await adminRequestThroughRestart(socket, '/status', { timeoutMs: 150 }), { counts: [] });
    assert.equal(seen, 2);
  } finally { await closeServer(server); }
});

test('restart retry spends the configured budget without scheduling a retry beyond it', async () => {
  process.env.DOT_ACP_RESTART_RETRY_MS = '300';
  let time = 0;
  const attempts = [], sleeps = [];
  const absent = Object.assign(new Error('fixture socket absent'), {code: 'ENOENT'});
  await assert.rejects(adminRequestThroughRestart(path.join(scratch, 'nobody.sock'), '/status', {}, {
    now: () => time,
    sleep: async ms => { sleeps.push(ms); time += ms; },
    request: async () => { attempts.push(time); if (time > 300) assert.fail('attempt beyond restart budget'); throw absent; },
  }), error => error === absent);
  assert.deepEqual(attempts, [0, 40, 80, 120, 160, 200, 240, 280]);
  assert.deepEqual(sleeps, Array(7).fill(40));
});

test('the default admin deadline allows a busy host: a 6 s answer is not a deadline error', async () => {
  delete process.env.DOT_ACP_HTTP_TIMEOUT_MS;
  process.env.DOT_ACP_RESTART_RETRY_MS = '0';
  const socket = path.join(scratch, 'd.sock');
  const server = await listen(socket, (req, res) => { req.resume(); setTimeout(() => json(res, 200, { ok: 1 }), 5500); });
  try { assert.deepEqual(await adminRequestThroughRestart(socket, '/status'), { ok: 1 }); }
  finally { await closeServer(server); }
});
