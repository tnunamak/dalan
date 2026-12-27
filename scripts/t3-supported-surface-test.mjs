#!/usr/bin/env node
// Dalan reaches T3 only through supported surfaces, and every T3 failure reaches the caller.
'dalan-test: reads sources found at run time';
// Since T3's desktop install, `t3code` on PATH is the desktop app: it ignores CLI arguments, may open a window and exits 0
// with no output. Dalan ran `t3code ... threads inspect` for every T3 delivery, so each result send failed and was retried
// quietly for days. This test fails if production code names `t3code` again, if a desktop-app-like `t3` is accepted, or if
// a T3 failure resolves instead of rejecting.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdtemp, mkdir, writeFile, chmod, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = await mkdtemp(path.join(os.tmpdir(), 't3-supported-surface-'));
const home = path.join(temp, 't3home');
let server;
const sockets = new Set();
const dispatched = [];
const token = ['fixture', 'token'].join('-');
const env = 'fixture-env';
const thread = 'thread-fixture';
let threadState = 'finished';
let threadStatusCode = 200;
let dispatchExit = 'Success';

const run = (ordinal, status) => ({ id: `run:${thread}:${ordinal}`, ordinal, status, requestedAt: '2026-12-14T00:00:00.000Z', startedAt: null, completedAt: null });
const projections = {
  finished: { thread: { id: thread, projectId: 'p1', title: 'T', archivedAt: null, deletedAt: null, settledAt: null }, runs: [run(1, 'completed'), run(2, 'completed')], messages: [
    { id: 'm1', role: 'user', runId: run(2).id, text: 'hello [dot-bridge event evt_1]' }, { id: 'm2', role: 'assistant', runId: run(2).id, text: 'answer' }] },
  running: { thread: { id: thread, projectId: 'p1', archivedAt: null, deletedAt: null }, runs: [run(1, 'completed'), run(2, 'running')], messages: [] },
  interrupted: { thread: { id: thread, projectId: 'p1', archivedAt: null, deletedAt: null }, runs: [run(3, 'interrupted')], messages: [] },
  settled: { thread: { id: thread, projectId: 'p1', archivedAt: null, deletedAt: null, settledAt: '2026-12-14T00:00:00.000Z' }, runs: [run(1, 'completed')], messages: [] },
  deleted: { thread: { id: thread, projectId: 'p1', archivedAt: null, deletedAt: '2026-12-14T00:00:00.000Z' }, runs: [run(1, 'completed')], messages: [] },
  archived: { thread: { id: thread, projectId: 'p1', archivedAt: '2026-12-14T00:00:00.000Z', deletedAt: null }, runs: [run(1, 'completed')], messages: [] },
};

function fakeT3(file, version) {
  // A matching `t3`: prints its version and issues/revokes sessions.
  return writeFile(file, `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === '--version') { process.stdout.write(${JSON.stringify(version)}); process.exit(0); }
if (a[0] === 'auth' && a[2] === 'issue') { process.stdout.write(JSON.stringify({ sessionId: 's1', token: ${JSON.stringify(token)} })); process.exit(0); }
if (a[0] === 'auth' && a[2] === 'revoke') process.exit(0);
if (a[0] === 'thread' && a[1] === 'start') {
  // Echo what arrived so the test sees the message came on stdin, not as an argument.
  let input = ''; process.stdin.on('data', d => { input += d; }).on('end', () => { process.stdout.write(JSON.stringify({ threadId: 'new', projectId: JSON.stringify({ last: a.at(-1), input }) })); process.exit(0); });
} else
process.exit(2);
`).then(() => chmod(file, 0o755));
}

try {
  // 1. No production path runs `t3code`.
  const t3 = await import('../src/t3.mjs');
  delete process.env.DALAN_T3CODE_BIN; delete process.env.DOT_BRIDGE_T3CODE_BIN;
  assert.equal(t3.t3Bin(), t3.t3CliPath, 'production uses Dalan\'s own T3 command');
  assert.notEqual(path.basename(t3.t3Bin()), 't3code');
  for (const dir of ['src', 'bin']) {
    for (const file of fs.readdirSync(path.join(root, dir), { recursive: true }).filter(f => /\.(mjs|js)$/.test(f))) {
      const code = fs.readFileSync(path.join(root, dir, file), 'utf8').split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n');
      assert(!/['"`]t3code['"`]/.test(code), `${dir}/${file} names the t3code command; that name is the T3 desktop app`);
    }
  }

  // Fake T3 server: runtime descriptor, bounded thread view, shell snapshot, WebSocket ticket and dispatch.
  await mkdir(path.join(home, 'userdata'), { recursive: true });
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/.well-known/t3/environment') return json(200, { orchestrationProtocolVersion: 2, serverVersion: 'fixture-1.0.0', environmentId: env });
    if (req.headers.authorization !== `Bearer ${token}`) return json(401, {});
    if (url.pathname === `/api/orchestration/threads/${thread}/bounded`) {
      if (threadStatusCode !== 200) return json(threadStatusCode, { reason: 'fixture failure' });
      return json(200, { projection: projections[threadState] });
    }
    if (url.pathname.endsWith('/bounded')) return json(404, { code: 'not_found', reason: 'thread_not_found' });
    if (url.pathname === '/api/orchestration/shell') return json(200, { threads: [{ id: thread, projectId: 'p1', title: 'T', activityRunStatus: 'running', updatedAt: '2026-12-14T00:00:00.000Z' }, { id: 'old', projectId: 'p1', settledAt: '2026-12-01T00:00:00.000Z' }], projects: [{ id: 'p1', title: 'P', workspaceRoot: '/w' }] });
    if (url.pathname === '/api/auth/websocket-ticket' && req.method === 'POST') return json(200, { ticket: 'ticket-1' });
    json(404, {});
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const len = buffer[1] & 0x7f, head = len === 126 ? 4 : 2;
      if (buffer.length < head + 4) return;
      const size = len < 126 ? len : buffer.readUInt16BE(2);
      if (buffer.length < head + 4 + size) return;
      const mask = buffer.subarray(head, head + 4), payload = Buffer.from(buffer.subarray(head + 4, head + 4 + size));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      socket.removeAllListeners('data');
      const rpc = JSON.parse(payload.toString('utf8'));
      dispatched.push(rpc.payload);
      const exit = dispatchExit === 'Success' ? { _tag: 'Success', value: { sequence: 1 } } : { _tag: 'Failure', cause: [{ _tag: 'Fail', error: { message: 'fixture refusal' } }] };
      const body = Buffer.from(JSON.stringify({ _tag: 'Exit', requestId: rpc.id, exit }));
      const header = body.length < 126 ? Buffer.from([0x82, body.length]) : Buffer.from([0x82, 126, body.length >> 8, body.length & 0xff]);
      socket.write(Buffer.concat([header, body]));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  await writeFile(path.join(home, 'userdata', 'server-runtime.json'), JSON.stringify({ version: 1, origin, serverVersion: 'fixture-1.0.0' }));
  const goodT3 = path.join(temp, 't3'), desktopApp = path.join(temp, 'desktop', 't3code');
  await mkdir(path.dirname(desktopApp));
  await fakeT3(goodT3, 't3 v fixture-1.0.0\n');
  // What the desktop app does with CLI arguments: no output, exit 0.
  await writeFile(desktopApp, '#!/bin/sh\nexit 0\n'); await chmod(desktopApp, 0o755);
  process.env.T3CODE_HOME = home;

  // 2. A desktop app in the `t3` slot is refused loudly, not read as an empty answer.
  process.env.DALAN_T3_COMMAND = desktopApp;
  await assert.rejects(t3.callT3(['threads', 'inspect', '--thread', thread]), /matching T3 auth command is unavailable/);
  await assert.rejects(t3.inspectThread(thread, env), /T3 did not answer; the destination was not verified\. Reason: .*matching T3 auth command is unavailable/);
  delete process.env.DALAN_T3_COMMAND;
  assert.equal(t3.t3Available(undefined, path.dirname(desktopApp)), false, 'a PATH with only t3code (the desktop app) means T3 is unavailable');

  process.env.DALAN_T3_COMMAND = goodT3;
  assert.equal(t3.t3Available(), true);

  // 3. Inspect maps the server view to the thread states delivery relies on.
  threadState = 'finished';
  const active = await t3.inspectThread(thread, env);
  assert.deepEqual(active, { state: 'active', generation: { threadId: thread, environmentId: env, runId: run(2).id, ordinal: 2 } });
  threadState = 'interrupted';
  assert.equal((await t3.inspectThread(thread, env)).state, 'held');
  threadState = 'settled';
  assert.equal((await t3.inspectThread(thread, env)).state, 'settled', 'a settled thread holds result delivery');
  threadState = 'archived';
  assert.equal((await t3.inspectThread(thread, env)).state, 'archived');
  assert.deepEqual(await t3.inspectThread('thread-gone', env), { state: 'unavailable' }, 'a missing thread is a definite answer');
  assert.deepEqual(await t3.inspectThread(thread, 'other-env'), { state: 'environment_unavailable' }, 'another T3 environment says nothing about this thread');

  // 4. Server failures reject; nothing resolves as if it worked.
  threadStatusCode = 500;
  await assert.rejects(t3.inspectThread(thread, env), /HTTP 500/);
  threadStatusCode = 200;

  // 5. Marker reconciliation reads the thread's messages.
  threadState = 'finished';
  assert.deepEqual(await t3.reconcileMarker(thread, env, 'evt_1'), { state: 'confirmed' });
  assert.equal((await t3.reconcileMarker(thread, env, 'evt_2')).state, 'ambiguous');

  // 6. Sends dispatch to the server: steer joins the active run, queue waits behind it; a refusal rejects.
  threadState = 'running';
  assert.deepEqual(await t3.deliverT3(thread, env, 'evt_3', 'result body'), { state: 'confirmed' });
  assert.equal(dispatched.at(-1).type, 'message.dispatch');
  assert.equal(dispatched.at(-1).text, 'result body');
  assert.deepEqual(dispatched.at(-1).dispatchMode, { type: 'steer_active', targetRunId: run(2).id });
  await t3.callT3(t3.threadSendArgs({ thread, if_busy: 'queue' }), 'queued note');
  assert.deepEqual(dispatched.at(-1).dispatchMode, { type: 'queue_after_active' });
  dispatchExit = 'Failure';
  await assert.rejects(t3.callT3(t3.sendArgs(thread), 'refused'), /T3 rejected message dispatch/);
  dispatchExit = 'Success';

  // 6b. A settled thread takes a send only with --wake-settled; an archived thread takes none.
  threadState = 'settled';
  const before = dispatched.length;
  await assert.rejects(t3.callT3(t3.threadSendArgs({ thread }), 'note'), /settled/);
  assert.equal(dispatched.length, before, 'nothing is dispatched to a settled thread without --wake-settled');
  await t3.callT3(t3.threadSendArgs({ thread, wake_settled: true }), 'wake');
  assert.equal(dispatched.at(-1).text, 'wake');
  threadState = 'archived';
  await assert.rejects(t3.callT3(t3.threadSendArgs({ thread, wake_settled: true }), 'note'), /archived/);
  threadState = 'deleted';
  await assert.rejects(t3.callT3(t3.threadSendArgs({ thread, wake_settled: true }), 'note'), /deleted/);

  // 6c. Create passes the message on stdin, so text that looks like a flag stays text.
  const created = await t3.callT3(['threads', 'create', '--cwd', '/w'], '--model evil');
  assert.deepEqual(JSON.parse(created.thread.projectId), { last: '-', input: '--model evil' });

  // 7. Lists come from the shell snapshot; an option with no supported equivalent fails instead of being dropped.
  const listed = await t3.callT3(t3.listArgs({ project: 'p1' }));
  assert.deepEqual(listed.threads.map(t => t.id), [thread], 'the default list shows active threads');
  await assert.rejects(t3.callT3(['threads', 'set', '--thread', thread, '--model', 'm']), /no equivalent/);
  await assert.rejects(t3.callT3(t3.threadSendArgs({ thread, permission: 'full' }), 'x'), /--permission has no equivalent/);

  // 8. With no T3 running, calls reject.
  await rm(path.join(home, 'userdata', 'server-runtime.json'));
  await assert.rejects(t3.callT3(['threads', 'inspect', '--thread', thread]), /T3 local orchestrator V2 is unavailable/);

  console.log('PASS t3 supported surface: no t3code, desktop app refused, inspect/read/send/list on the server API, failures reject');
} finally {
  for (const socket of sockets) socket.destroy();
  server?.close();
  await rm(temp, { recursive: true, force: true });
}
