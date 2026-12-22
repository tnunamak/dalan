// A T3 server as far as Dalan uses one: the version route, a thread's full and bounded view, the list of threads, the WebSocket ticket and one
// orchestration.dispatchCommand per socket, with a matching `t3` command that issues and revokes a session. A dispatched message
// joins its thread once per message ID, as in T3, and starts a run when none is running. A test changes a thread through `threads`, can lose an
// answer with `loseAnswer`, and can have messages refused with `refuse`: T3 keeps a refusal and repeats it for the same command.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

export const version = 'fixture-3.0.0', environmentId = 'fixture-env';
const token = 'fixture-session-token', ticket = 'fixture-ws-ticket';

export async function startFakeT3(root, threadIds) {
  const threads = new Map(threadIds.map(id => [id, { fields: {}, status: 'completed', messages: [{ id: 'm0', role: 'user', runId: `run:${id}:1`, text: 'start' }] }]));
  const fake = { threads, dispatched: [], log: { bounded: 0, tickets: 0 }, loseAnswer: false, refuse: false }, refused = new Set();
  const sockets = new Set();
  const projection = id => { const t = threads.get(id); return { projection: {
    thread: { id, projectId: 'p1', title: 'T', providerInstanceId: 'fixture-account', modelSelection: { model: 'fixture-model-1' }, archivedAt: null, deletedAt: null, settledAt: null, ...t.fields },
    runs: [{ id: `run:${id}:1`, ordinal: 1, status: t.status }, ...(t.runs ?? []).map(run => ({ ...run, status: t.status }))], messages: t.messages } }; };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/.well-known/t3/environment') return json(200, { orchestrationProtocolVersion: 2, serverVersion: version, environmentId });
    if (req.headers.authorization !== `Bearer ${token}`) return json(401, {});
    const read = /^\/api\/orchestration\/threads\/([^/]+)(\/bounded)?$/.exec(url.pathname);
    if (read && threads.has(read[1])) { if (read[2]) fake.log.bounded++; return json(200, projection(read[1])); }
    if (url.pathname === '/api/orchestration/shell') return json(200, { projects: [], threads: [...threads.keys()].map(id => projection(id).projection.thread) });
    if (url.pathname === '/api/auth/websocket-ticket' && req.method === 'POST') { fake.log.tickets++; return json(200, { ticket }); }
    json(404, {});
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname !== '/ws' || u.searchParams.get('wsTicket') !== ticket) return socket.destroy();
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 2) return;
      const len = buffer[1] & 0x7f, ext = len === 126 ? 2 : len === 127 ? 8 : 0, head = 2 + ext;
      if (buffer.length < head + 4) return;
      const size = len < 126 ? len : len === 126 ? buffer.readUInt16BE(2) : Number(buffer.readBigUInt64BE(2));
      if (buffer.length < head + 4 + size) return;
      socket.removeAllListeners('data');
      const mask = buffer.subarray(head, head + 4), payload = Buffer.from(buffer.subarray(head + 4, head + 4 + size));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      const rpc = JSON.parse(payload.toString('utf8'));
      fake.dispatched.push({ tag: rpc.tag, command: rpc.payload });
      // The message joins the thread, so the bridge can find it on a later read.
      const { threadId, messageId, commandId, text } = rpc.payload, row = threads.get(threadId), before = refused.has(commandId);
      if (fake.refuse || before) {
        refused.add(commandId); const message = before ? `Command ${commandId} was previously rejected: refused` : 'Failed to dispatch orchestration V2 command';
        return answer({ _tag: 'Failure', cause: [{ _tag: 'Fail', error: { _tag: 'OrchestrationV2DispatchCommandError', commandId, message } }] });
      }
      if (!row.messages.some(m => m.id === messageId)) {
        if (row.status !== 'running') (row.runs ??= []).push({ id: `run:${messageId}`, ordinal: row.runs.length + 2, userMessageId: messageId });
        row.messages.push({ id: messageId, role: 'user', runId: row.runs?.at(-1)?.id ?? `run:${threadId}:1`, text });
      }
      if (fake.loseAnswer) return socket.destroy();
      answer({ _tag: 'Success', value: { sequence: fake.dispatched.length } });
      function answer(exit) {
        const body = Buffer.from(JSON.stringify({ _tag: 'Exit', requestId: rpc.id, exit }));
        const header = body.length < 126 ? Buffer.from([0x82, body.length]) : Buffer.from([0x82, 126, body.length >> 8, body.length & 0xff]);
        socket.write(Buffer.concat([header, body]));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  // A matching `t3`: its version, and session issue/revoke. Nothing else.
  const dir = join(root, 't3bin'), home = join(root, 't3home'), command = join(dir, 't3');
  mkdirSync(dir, { recursive: true }); mkdirSync(join(home, 'userdata'), { recursive: true });
  writeFileSync(command, `#!${process.execPath}
const a = process.argv.slice(2);
if (a[0] === '--version') { process.stdout.write('t3 v${version}\\n'); process.exit(0); }
if (a[0] === 'auth' && a[1] === 'session' && a[2] === 'issue') { process.stdout.write(JSON.stringify({ sessionId: 's1', token: ${JSON.stringify(token)} })); process.exit(0); }
if (a[0] === 'auth' && a[1] === 'session' && a[2] === 'revoke') process.exit(0);
process.exit(2);
`, { mode: 0o755 }); chmodSync(command, 0o755);
  writeFileSync(join(home, 'userdata', 'server-runtime.json'), JSON.stringify({ version: 1, origin: `http://127.0.0.1:${server.address().port}`, serverVersion: version }));
  return Object.assign(fake, { home, command, close() { for (const socket of sockets) socket.destroy(); server.close(); } });
}
