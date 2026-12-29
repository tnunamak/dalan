// Dalan's T3 command (src/t3-cli.mjs) against a fake T3 server that, like T3, replays a dispatch whose command id it has seen.
//   1. A notice sent twice (a retry after an unconfirmed send) uses the same command and message ids, so T3 posts it once.
//   2. Another notice, or the same marker with other text, gets other ids.
//   3. A caller's --idempotency-key decides the ids; a send with neither key nor marker draws fresh ids.
//   4. threads wait refuses a timeout that is not a positive whole number instead of polling forever.
//   5. `not_sent` is said only when the command ended before it handed the message over.
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callT3, threadSendArgs } from './t3.mjs';
import { runT3Tool, scopedIdempotencyKey } from './t3-control.mjs';

const cli = new URL('./t3-cli.mjs', import.meta.url).pathname;
const version = 'fixture-ids-1.0.0', token = 'fixture-ids-token', ticket = 'fixture-ids-ticket';
const idle = '00000000-0000-4000-8000-0000000000b1', busy = '00000000-0000-4000-8000-0000000000b2';
const multi = '00000000-0000-4000-8000-0000000000b3';
const root = mkdtempSync(join(tmpdir(), 't3-cli-ids-'));
const commands = [], posted = new Map(), sockets = new Set();
let wsConnections = 0, httpReads = 0;
// The thread view lists the messages T3 has accepted only when a test turns this on; `settled` marks threads as settled.
const view = { exposeMessages: false, settled: new Set(), answer: true };

const projection = id => ({ projection: {
  thread: { id, projectId: 'p1', title: 'T', archivedAt: null, deletedAt: null, settledAt: view.settled.has(id) ? '2026-01-01T00:00:00.000Z' : null },
  runs: id === multi
    ? [1, 2, 3].map(ordinal => ({ id: `run:${id}:${ordinal}`, ordinal, status: 'completed' }))
    : [{ id: `run:${id}:1`, ordinal: 1, status: id === busy ? 'running' : 'completed' }],
  messages: id === multi
    ? [1, 2, 3].map(ordinal => ({ id: `m${ordinal}`, role: 'assistant', runId: `run:${id}:${ordinal}`, text: `turn ${ordinal}` }))
    : view.exposeMessages ? [...posted.values()].filter(entry => entry.threadId === id).map(entry => ({ id: entry.messageId, role: 'user', runId: null, text: entry.text })) : [] } });
const frame = value => {
  const body = Buffer.from(JSON.stringify(value));
  return Buffer.concat([body.length < 126 ? Buffer.from([0x82, body.length]) : Buffer.from([0x82, 126, body.length >> 8, body.length & 0xff]), body]);
};

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (url.pathname === '/.well-known/t3/environment') return json(200, { orchestrationProtocolVersion: 2, serverVersion: version, environmentId: 'fixture-env' });
  if (req.headers.authorization !== `Bearer ${token}`) return json(401, {});
  httpReads++;
  for (const id of [idle, busy, multi]) if (url.pathname === `/api/orchestration/threads/${id}/bounded`) return json(200, projection(id));
  if (url.pathname === '/api/projects') return json(200, { projects: [{ id: 'p1', title: 'P', workspaceRoot: '/w', archivedAt: null, deletedAt: null }] });
  if (url.pathname === '/api/orchestration/shell') return json(200, {
    projects: [{ id: 'p1', title: 'P', workspaceRoot: '/w', archivedAt: null, deletedAt: null }],
    threads: [
      { id: idle, projectId: 'p1', title: 'local', worktreePath: null, branch: null, updatedAt: '2026-01-02T00:00:00.000Z' },
      { id: busy, projectId: 'p1', title: 'tree', worktreePath: '/w-tree', branch: 'b', updatedAt: '2026-01-01T00:00:00.000Z' },
    ],
    archivedThreads: [] });
  if (url.pathname === '/api/auth/websocket-ticket' && req.method === 'POST') return json(200, { ticket });
  json(404, {});
});
server.on('upgrade', (req, socket) => {
  wsConnections++;
  sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
  if (new URL(req.url, 'http://127.0.0.1').searchParams.get('wsTicket') !== ticket) return socket.destroy();
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  let buffer = Buffer.alloc(0);
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length < 2) return;
    const len = buffer[1] & 0x7f, head = 2 + (len === 126 ? 2 : len === 127 ? 8 : 0);
    if (buffer.length < head + 4) return;
    const size = len < 126 ? len : len === 126 ? buffer.readUInt16BE(2) : Number(buffer.readBigUInt64BE(2));
    if (buffer.length < head + 4 + size) return;
    socket.removeAllListeners('data');
    const mask = buffer.subarray(head, head + 4), payload = Buffer.from(buffer.subarray(head + 4, head + 4 + size));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    const rpc = JSON.parse(payload.toString('utf8'));
    commands.push(rpc.payload);
    // T3's own rule (docs/t3-wake-fence-r4.md finding 3): a seen command id returns the first receipt and posts nothing.
    if (!posted.has(rpc.payload.commandId)) posted.set(rpc.payload.commandId, { sequence: posted.size + 1, text: rpc.payload.text, threadId: rpc.payload.threadId, messageId: rpc.payload.messageId });
    if (view.answer === 'lost') return socket.destroy();
    if (view.answer === 'never') return;
    socket.write(frame({ _tag: 'Exit', requestId: rpc.id, exit: { _tag: 'Success', value: { sequence: posted.get(rpc.payload.commandId).sequence } } }));
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

const t3Home = join(root, 't3home'), authCommand = join(root, 't3');
mkdirSync(join(t3Home, 'userdata'), { recursive: true });
writeFileSync(authCommand, `#!${process.execPath}
const a = process.argv.slice(2);
if (a[0] === '--version') { process.stdout.write('t3 v${version}\\n'); process.exit(0); }
if (a[0] === 'auth' && a[1] === 'session' && a[2] === 'issue') { process.stdout.write(JSON.stringify({ sessionId: 's1', token: ${JSON.stringify(token)} })); process.exit(0); }
if (a[0] === 'auth' && a[1] === 'session' && a[2] === 'revoke') process.exit(0);
process.exit(2);
`, { mode: 0o755 });
chmodSync(authCommand, 0o755);
writeFileSync(join(t3Home, 'userdata', 'server-runtime.json'), JSON.stringify({ version: 1, origin: `http://127.0.0.1:${server.address().port}`, serverVersion: version }));

const env = { ...process.env, T3CODE_HOME: t3Home, DALAN_T3_COMMAND: authCommand };
for (const name of ['DOT_BRIDGE_T3_COMMAND', 'DALAN_T3CODE_BIN', 'DOT_BRIDGE_T3CODE_BIN']) delete env[name];

// One run of the command. A child still running after limitMs is killed by its own PID and reported as killed.
function t3cli(args, input = '', limitMs = 15000) {
  return new Promise(done => {
    const child = spawn(process.execPath, [cli, '--json', ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', killed = false;
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, limitMs);
    child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
    child.on('close', code => {
      clearTimeout(timer);
      let body = null; try { body = JSON.parse(stdout); } catch {}
      done({ code, body, stderr, killed });
    });
    child.stdin.end(input);
  });
}
const send = async (thread, text, extra = []) => {
  const before = commands.length;
  const result = await t3cli(['threads', 'send', '--thread', thread, '--stdin', '--if-busy', 'steer', ...extra], text);
  assert.equal(result.code, 0, `send failed: ${JSON.stringify(result.body)} ${result.stderr}`);
  assert.equal(commands.length, before + 1, 'one dispatch per send');
  const command = commands.at(-1);
  assert.equal(result.body.data.message.messageId, command.messageId, 'the reported message id is the dispatched one');
  return command;
};

after(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

test('a notice sent again uses the same command and message ids, so T3 posts it once', async () => {
  const notice = '[dot-bridge event event_aaa111] Attention: request req_1 remains running. Inspect with dalan get req_1 --json.';
  const first = await send(idle, notice);
  const retry = await send(idle, notice);
  assert.equal(retry.commandId, first.commandId);
  assert.equal(retry.messageId, first.messageId);
  assert.match(first.commandId, /^dalan:[0-9a-f]{64}$/);
  assert.equal([...posted.values()].filter(entry => entry.text === notice).length, 1, 'the retry posted nothing new');
});

test('another notice, the same marker with other text, or another thread gets other ids', async () => {
  const one = await send(idle, '[dot-bridge event event_bbb222] Break notice one');
  const other = await send(idle, '[dot-bridge event event_ccc333] Break notice one');
  const copied = await send(idle, '[dot-bridge event event_bbb222] A different text under a copied marker');
  const elsewhere = await send(busy, '[dot-bridge event event_bbb222] Break notice one');
  assert.equal(new Set([one, other, copied, elsewhere].map(command => command.commandId)).size, 4);
  assert.equal(new Set([one, other, copied, elsewhere].map(command => command.messageId)).size, 4);
});

test('a caller key decides the ids; with neither key nor marker each send draws fresh ids', async () => {
  const keyed = await send(idle, 'first text', ['--idempotency-key', 'caller-key-1']);
  const keyedAgain = await send(idle, 'first text', ['--idempotency-key', 'caller-key-1']);
  const otherKey = await send(idle, 'first text', ['--idempotency-key', 'caller-key-2']);
  assert.equal(keyedAgain.commandId, keyed.commandId);
  assert.equal(keyedAgain.messageId, keyed.messageId);
  assert.notEqual(otherKey.commandId, keyed.commandId);
  const plainA = await send(idle, 'plain message');
  const plainB = await send(idle, 'plain message');
  assert.notEqual(plainA.commandId, plainB.commandId);
  const empty = await t3cli(['threads', 'send', '--thread', idle, '--stdin', '--idempotency-key'], 'text');
  assert.equal(empty.code, 1);
  assert.equal(empty.body?.error?.code, 'T3_USAGE');
});

test('threads wait refuses a timeout that is not a positive whole number', async () => {
  for (const value of ['abc', '0', '-5', '1.5', '']) {
    const reads = httpReads, connections = wsConnections;
    const result = await t3cli(['threads', 'wait', '--thread', busy, '--timeout', value], '', 5000);
    assert.equal(result.killed, false, `--timeout ${JSON.stringify(value)} kept polling until killed`);
    assert.equal(result.code, 1, `--timeout ${JSON.stringify(value)}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body?.error?.code, 'T3_USAGE', `--timeout ${JSON.stringify(value)}: ${JSON.stringify(result.body)}`);
    assert.equal(httpReads, reads, 'a refused timeout reads nothing from T3');
    assert.equal(wsConnections, connections);
  }
  const bare = await t3cli(['threads', 'wait', '--thread', busy, '--timeout'], '', 5000);
  assert.equal(bare.killed, false);
  assert.equal(bare.body?.error?.code, 'T3_USAGE');
  // A valid timeout still bounds the wait on a busy thread.
  const bounded = await t3cli(['threads', 'wait', '--thread', busy, '--timeout', '1'], '', 10000);
  assert.equal(bounded.body?.error?.code, 'THREAD_WAIT_TIMEOUT');
});

test('worker-tool idempotency_key: same scoped key gives same ids, different key or worker differs', async () => {
  const flag = (key, worker) => {
    const args = threadSendArgs({ thread: idle, idempotency_key: scopedIdempotencyKey(key, { worker, subject: 'owner' }) });
    const i = args.indexOf('--idempotency-key');
    assert.notEqual(i, -1, 'threadSendArgs forwards the scoped key');
    return ['--idempotency-key', args[i + 1]];
  };
  const first = await send(idle, 'worker retry text', flag('retry-1', 'muse'));
  const again = await send(idle, 'worker retry text', flag('retry-1', 'muse'));
  const otherKey = await send(idle, 'worker retry text', flag('retry-2', 'muse'));
  const otherWorker = await send(idle, 'worker retry text', flag('retry-1', 'dot'));
  assert.equal(again.commandId, first.commandId);
  assert.equal(again.messageId, first.messageId);
  assert.notEqual(otherKey.commandId, first.commandId);
  assert.notEqual(otherWorker.commandId, first.commandId);
  assert.equal(threadSendArgs({ thread: idle }).includes('--idempotency-key'), false, 'no key keeps prior behaviour');
});

test('R-076: a keyed send accepted before the thread settled is answered from the thread, not refused as settled', async () => {
  const first = await send(idle, 'settle me', ['--idempotency-key', 'settle-key-1']);
  view.exposeMessages = true; view.settled.add(idle);
  try {
    const before = commands.length;
    const retry = await t3cli(['threads', 'send', '--thread', idle, '--stdin', '--if-busy', 'steer', '--idempotency-key', 'settle-key-1'], 'settle me');
    assert.equal(retry.code, 0, JSON.stringify(retry.body));
    assert.equal(retry.body.data.message.messageId, first.messageId, 'the accepted message is reported');
    assert.equal(retry.body.data.receipt.replayed, true);
    assert.equal(commands.length, before, 'nothing was dispatched, so no wake authorization was needed');
    // New work on the settled thread is still gated.
    const fresh = await t3cli(['threads', 'send', '--thread', idle, '--stdin', '--idempotency-key', 'settle-key-2'], 'something new');
    assert.equal(fresh.body?.error?.code, 'THREAD_SETTLED');
    assert.equal(commands.length, before);
  } finally { view.exposeMessages = false; view.settled.clear(); }
});

test('R-077: the same key with another message or model selection is refused; the exact request still replays', async () => {
  const first = await send(idle, 'original body', ['--idempotency-key', 'bind-key-1', '--provider', 'codex', '--model', 'm1']);
  view.exposeMessages = true;
  try {
    const before = commands.length;
    const changedText = await t3cli(['threads', 'send', '--thread', idle, '--stdin', '--idempotency-key', 'bind-key-1', '--provider', 'codex', '--model', 'm1'], 'a different body');
    assert.equal(changedText.body?.error?.code, 'T3_IDEMPOTENCY_CONFLICT', JSON.stringify(changedText.body));
    const changedModel = await t3cli(['threads', 'send', '--thread', idle, '--stdin', '--idempotency-key', 'bind-key-1', '--provider', 'codex', '--model', 'm2'], 'original body');
    assert.equal(changedModel.body?.error?.code, 'T3_IDEMPOTENCY_CONFLICT', JSON.stringify(changedModel.body));
    assert.equal(commands.length, before, 'a refused reuse dispatches nothing');
    const exact = await t3cli(['threads', 'send', '--thread', idle, '--stdin', '--idempotency-key', 'bind-key-1', '--provider', 'codex', '--model', 'm1'], 'original body');
    assert.equal(exact.code, 0); assert.equal(exact.body.data.message.messageId, first.messageId);
    assert.equal(commands.length, before);
  } finally { view.exposeMessages = false; }
  // The accepting CLI process has exited; the bounded view is no longer carrying the message.
  // Check the stable digest without submitting new content under the same key.
  const [, keyDigest, paramsPrefix] = first.messageId.split(':');
  const record = JSON.parse(readFileSync(join(t3Home, '.dalan-keyed-sends', `${keyDigest}.json`), 'utf8'));
  assert.match(record.params, /^[0-9a-f]{64}$/);
  assert.equal(record.params.slice(0, 32), paramsPrefix);
});

test('an exact readback restores a missing historical key binding without another dispatch',async()=>{
  const args=['--idempotency-key','legacy-binding-fixture'];
  const first=await send(idle,'historical fixture message',args);
  const [,keyDigest,paramsPrefix]=first.messageId.split(':');
  const file=join(t3Home,'.dalan-keyed-sends',`${keyDigest}.json`);
  rmSync(file); // Historical accepted sends had no saved binding.
  view.exposeMessages=true;
  try{
    const before=commands.length;
    const retry=await t3cli(['threads','send','--thread',idle,'--stdin',...args],'historical fixture message');
    assert.equal(retry.code,0,JSON.stringify(retry.body));
    assert.equal(retry.body.data.receipt.replayed,true);
    assert.equal(commands.length,before);
    assert.equal(JSON.parse(readFileSync(file,'utf8')).params.slice(0,32),paramsPrefix);
    writeFileSync(file,''); // A legacy interrupted write is not proof of a different message.
    const acceptedButUnreadable=await t3cli(['threads','send','--thread',idle,'--stdin',...args],'historical fixture message');
    assert.equal(acceptedButUnreadable.body.data.receipt.replayed,true);
    assert.equal(acceptedButUnreadable.body.data.receipt.binding_warning,'T3_IDEMPOTENCY_BINDING_UNREADABLE');
    view.exposeMessages=false;
    const unreadable=await t3cli(['threads','send','--thread',idle,'--stdin',...args],'historical fixture message');
    assert.equal(unreadable.body.error.code,'T3_IDEMPOTENCY_BINDING_UNREADABLE');
    assert.equal(commands.length,before);
  }finally{view.exposeMessages=false;}
});

test('R-078: a --timeout beyond the documented bound, or too long to be a safe integer, is refused', async () => {
  for (const value of ['9'.repeat(400), '99999999999999999999', String(24 * 60 * 60 + 1)]) {
    const reads = httpReads;
    const result = await t3cli(['threads', 'wait', '--thread', busy, '--timeout', value], '', 5000);
    assert.equal(result.killed, false, `--timeout ${value.slice(0, 12)}… kept polling until killed`);
    assert.equal(result.body?.error?.code, 'T3_USAGE');
    assert.equal(httpReads, reads);
  }
});

test('a send is "not sent" only when it ended before the hand-over; after it, or when it was killed, nobody knows', async () => {
  const saved = Object.fromEntries(['T3CODE_HOME', 'DALAN_T3_COMMAND', 'DALAN_T3CODE_BIN', 'DOT_BRIDGE_T3CODE_BIN'].map(name => [name, process.env[name]]));
  for (const name of Object.keys(saved)) delete process.env[name];
  Object.assign(process.env, { T3CODE_HOME: t3Home, DALAN_T3_COMMAND: authCommand });
  const failed = async (text, options) => {
    const before = commands.length;
    const error = await callT3(threadSendArgs({ thread: idle, if_busy: 'queue' }), text, options).then(() => assert.fail('the send succeeded'), error => error);
    return { notSent: error.notSent, handedOver: commands.length - before };
  };
  try {
    view.settled.add(idle);
    assert.deepEqual(await failed('for a settled thread'), { notSent: true, handedOver: 0 });
    view.settled.clear();
    process.env.T3CODE_HOME = join(root, 'no-t3-here');
    assert.deepEqual(await failed('while T3 is not running'), { notSent: true, handedOver: 0 });
    process.env.T3CODE_HOME = t3Home;
    view.answer = 'lost';
    assert.deepEqual(await failed('the connection ends after the hand-over'), { notSent: undefined, handedOver: 1 });
    view.answer = 'never';
    assert.deepEqual(await failed('killed while it waits for the answer', { timeoutMs: 4000 }), { notSent: undefined, handedOver: 1 });
  } finally {
    view.settled.clear(); view.answer = true;
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

test('the development T3, which answers while the main one is down, cannot say that a thread is gone', async () => {
  const main = join(t3Home, 'userdata', 'server-runtime.json'), dev = join(t3Home, 'dev');
  const inspect = thread => t3cli(['threads', 'inspect', '--thread', thread]);
  assert.equal((await inspect('no-such-thread')).body.data.thread, null, 'the main T3 can');
  mkdirSync(dev); renameSync(main, join(dev, 'server-runtime.json'));
  try {
    const unknown = await inspect('no-such-thread');
    assert.notEqual(unknown.code, 0);
    assert.equal(unknown.body.error.code, 'T3_PRE_DISPATCH');
    assert.equal((await inspect(idle)).body.data.thread.id, idle, 'a thread that it knows is read as before');
  } finally { renameSync(join(dev, 'server-runtime.json'), main); rmSync(dev, { recursive: true }); }
});

test('an option a verb does not take is refused by name, before T3 is read or written', async () => {
  const cases = [
    [['projects', 'list', '--bogus'], ''],
    [['threads', 'inspect', '--thread', idle, '--bogus'], ''],
    [['threads', 'read', '--thread', idle, '--bogus'], ''],
    [['threads', 'list', '--bogus'], ''],
    [['threads', 'send', '--thread', idle, '--stdin', '--bogus'], 'never sent'],
    [['threads', 'create', '--cwd', '/w', '--bogus'], 'never created'],
    [['threads', 'wait', '--thread', busy, '--timeout', '1', '--bogus'], ''],
    [['threads', 'set', '--thread', idle, '--bogus'], ''],
  ];
  for (const [args, input] of cases) {
    const reads = httpReads, before = commands.length;
    const result = await t3cli(args, input, 5000);
    assert.equal(result.killed, false, `${args.join(' ')} hung`);
    assert.equal(result.body?.error?.code, 'T3_UNSUPPORTED', `${args.join(' ')}: ${JSON.stringify(result.body)}`);
    assert.match(result.body.error.message, /--bogus/, `${args.join(' ')} names the option`);
    assert.equal(httpReads, reads, `${args.join(' ')} read nothing from T3`);
    assert.equal(commands.length, before, `${args.join(' ')} dispatched nothing`);
  }
});

test('threads list --workspace-mode filters, and a mode it does not know is refused by name', async () => {
  const ids = async extra => {
    const result = await t3cli(['threads', 'list', ...extra]);
    assert.equal(result.code, 0, JSON.stringify(result.body));
    return result.body.data.threads.map(thread => thread.id);
  };
  assert.deepEqual(await ids(['--workspace-mode', 'worktree']), [busy]);
  assert.deepEqual(await ids(['--workspace-mode', 'local']), [idle]);
  const refused = await t3cli(['threads', 'list', '--workspace-mode', 'elsewhere']);
  assert.equal(refused.body?.error?.code, 'T3_UNSUPPORTED');
  assert.match(refused.body.error.message, /--workspace-mode/);
});

test('threads read --first-turn reads the first turn and --last-turn the last; both together are refused', async () => {
  const texts = async extra => {
    const result = await t3cli(['threads', 'read', '--thread', multi, '--turns', '1', ...extra]);
    assert.equal(result.code, 0, JSON.stringify(result.body));
    return result.body.data.thread.messages.map(message => message.text);
  };
  assert.deepEqual(await texts(['--first-turn']), ['turn 1']);
  assert.deepEqual(await texts(['--last-turn']), ['turn 3']);
  assert.deepEqual(await texts([]), ['turn 3']);
  for (const turns of ['0', '-1', '1.5', 'many']) {
    const refused = await t3cli(['threads', 'read', '--thread', multi, '--first-turn', '--turns', turns]);
    assert.match(refused.body.error.message, /--turns must be a whole number of 1 or more/, turns);
  }
  const both = await t3cli(['threads', 'read', '--thread', multi, '--first-turn', '--last-turn']);
  assert.equal(both.body?.error?.code, 'T3_USAGE');
  assert.match(both.body.error.message, /--first-turn.*--last-turn|--last-turn.*--first-turn/);
});

test('--detail/--max-chars on create and send are refused by name, and Dalan itself no longer sends them', async () => {
  const before = commands.length;
  const sent = await t3cli(['threads', 'send', '--thread', idle, '--stdin', '--detail', 'answers', '--max-chars', '4000'], 'never sent');
  assert.equal(sent.body?.error?.code, 'T3_UNSUPPORTED', JSON.stringify(sent.body));
  assert.match(sent.body.error.message, /--detail/);
  assert.match(sent.body.error.message, /--max-chars/);
  assert.equal(commands.length, before, 'a refused send dispatched nothing');
  const created = await t3cli(['threads', 'create', '--cwd', '/w', '--detail', 'answers', '--max-chars', '4000'], 'never created');
  assert.equal(created.body?.error?.code, 'T3_UNSUPPORTED', JSON.stringify(created.body));
  assert.match(created.body.error.message, /--detail/);
  assert.match(created.body.error.message, /--max-chars/);
  const argvs = [];
  const call = async argv => { argvs.push(argv); return {}; };
  await runT3Tool('t3_thread_create', { cwd: '/w', prompt: 'hi' }, {}, { callT3: call });
  await runT3Tool('t3_thread_send', { threadId: idle, message: 'hi' }, {}, { callT3: call });
  for (const argv of argvs) {
    assert.equal(argv.includes('--detail'), false, `${argv.join(' ')} sends no --detail`);
    assert.equal(argv.includes('--max-chars'), false, `${argv.join(' ')} sends no --max-chars`);
  }
});
