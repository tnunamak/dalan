import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { ownerReceiptFile } from './paths.mjs';
import { adminSocketPath } from './admin-socket.mjs';
import { main, handleFrame } from './mcp-stdio.mjs';
import { requesterClientProfile, REQUESTER_CLIENTS } from './requester-client-profile.mjs';

const root = '00000000-0000-7000-8000-000000000001';
const child = '00000000-0000-7000-8000-000000000002';
const clientProfile = requesterClientProfile('codex-cli');
const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const wait = async profile => (await handleFrame(list, { clientProfile: profile })).result.tools.find(t => t.name === 'dalan_wait');
const one = { request_id: 'req_first', call_me_back: true };

test('only the Codex requester can ask for a callback', async () => {
  const tool = await wait(clientProfile);
  assert.equal(tool.inputSchema.properties.call_me_back?.type, 'boolean');
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.match(tool.description, /turn.*plan/);
  for (const profile of [undefined, ...REQUESTER_CLIENTS.filter(row => row.id !== 'codex-cli')]) {
    assert.equal((await wait(profile)).inputSchema.properties.call_me_back, undefined);
    const reply = await handleFrame({ ...list, method: 'tools/call', params: {
      name: 'dalan_wait', arguments: one, _meta: { sessionId: root },
    } }, { clientProfile: profile });
    assert.equal(reply.result.isError, true);
  }
});

async function until(check) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('Did not see ' + check);
}

async function fixture(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cb-'));
  const data = join(home, '.local/share/dalan'), receipts = join(data, 'receipts');
  mkdirSync(receipts, { recursive: true });
  const before = process.env;
  process.env = { ...before, DALAN_HOME: home, DALAN_NO_FOLLOW: '1' };
  delete process.env.DOT_ACP_SOCKET;
  const env = { PATH: home, HOME: home, CODEX_HOME: join(home, 'custom'), ...options };
  const log = join(home, 'calls');
  writeFileSync(log, '');
  writeFileSync(join(home, 'codex'), `#!${process.execPath}
    require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.env.CODEX_HOME, ...process.argv.slice(2)])+'\\n');
    console.error('private error message');
    if (process.argv[3] === '--help') {
      console.log(process.env.OLD ? 'codex [PROMPT]' : 'codex queue --thread <THREAD> --message <TEXT>');
    } else if (process.env.FAIL) process.exitCode = 1;
  `, { mode: 0o700 });
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const messages = () => calls().filter(row => row[2] === '--thread');
  const waiting = new Map(), reads = [], requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost'), id = url.searchParams.get('id');
    requests.push(url.pathname);
    assert.equal(req.headers['x-owner-capability'], 'token-' + id);
    if (url.pathname === '/get') {
      reads.push(id);
      res.end(JSON.stringify({ request_id: id, status: 'finished', report: { outcome: 'completed', result: 'PRIVATE' } }));
      return;
    }
    assert.equal(url.pathname, '/wait');
    assert.equal(url.searchParams.get('peek'), '1');
    waiting.set(id, res);
    res.on('close', () => { if (waiting.get(id) === res) waiting.delete(id); });
  });
  server.listen(adminSocketPath(data));
  await once(server, 'listening');
  const input = new PassThrough(), output = new PassThrough();
  const frames = createInterface({ input: output })[Symbol.asyncIterator]();
  const running = main({ input, output, clientProfile, env });
  const close = async () => { input.end(); await running; };
  t.after(async () => {
    await close();
    server.closeAllConnections();
    server.close();
    process.env = before;
    rmSync(home, { recursive: true, force: true });
  });
  let seq = 0;
  const send = frame => input.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  const call = async (args = one, meta = { sessionId: root }, name = 'dalan_wait') => {
    for (const id of args.request_ids ?? [args.request_id])
      writeFileSync(ownerReceiptFile(receipts, id), JSON.stringify({ request_id: id, token: 'token-' + id }), { mode: 0o600 });
    send({ method: 'tools/call', id: ++seq, params: { name, arguments: args, _meta: meta } });
    const reply = JSON.parse((await frames.next()).value);
    assert.equal(reply.id, seq);
    assert.ok(reply.result, JSON.stringify(reply));
    return reply.result;
  };
  async function stop(id, status, returnedId = id) {
    await until(() => waiting.has(id));
    waiting.get(id).end(JSON.stringify({ request_id: returnedId, status, report_result: 'PRIVATE $(whoami)', blocker_text: '--thread evil' }));
    await until(() => !waiting.has(id));
    await delay(10);
  }
  return { call, calls, messages, stop, close, reads, waiting, requests, send, env };
}

test('an open session gets a single fixed message, even after MCP cancellation and a second wait', async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const meta = { sessionId: root, threadId: child, 'x-codex-turn-metadata': { session_id: root, thread_id: child } };
  const reply = await f.call(one, meta);
  assert.match(reply.content[0].text, /You may end your turn/);
  assert.deepEqual(f.calls(), [[f.env.CODEX_HOME, 'queue', '--help']]);
  f.send({ method: 'notifications/cancelled', params: { requestId: 1 } });
  await f.stop(one.request_id, 'finished');
  t.mock.timers.tick(29_999);
  assert.deepEqual(f.messages(), []);
  t.mock.timers.tick(1);
  await until(() => f.messages().length);
  await f.call();
  t.mock.timers.tick(30_000);
  assert.deepEqual(f.requests, ['/wait']);
  assert.deepEqual(f.messages(), [[f.env.CODEX_HOME, 'queue', '--thread', root, '--message', 'Dalan job req_first stopped (finished). Call dalan_result.']]);
  assert.deepEqual(f.reads, []);
});

test('separate calls and a batch share a fixed window, a question flushes only its own session', async t => {
  const f = await fixture(t, { CODEX_HOME: undefined });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.call();
  await f.call({ request_ids: ['req_other', 'req_other', 'req_third'], call_me_back: true });
  await f.call({ ...one, request_id: 'req_fourth' }, { sessionId: child });
  await f.stop('req_fourth', 'worker_break');
  await f.stop('req_first', 'finished');
  t.mock.timers.tick(20_000);
  await f.stop('req_other', 'blocker');
  await f.stop('req_third', 'question');
  await until(() => f.messages().length === 1);
  assert.deepEqual(f.messages()[0], [join(f.env.HOME, '.codex'), 'queue', '--thread', root, '--message',
    'Dalan job req_first stopped (finished). Call dalan_result.\nDalan job req_other stopped (blocker). Call dalan_result.\nDalan job req_third stopped (question). Call dalan_questions.']);
  t.mock.timers.tick(10_000);
  await until(() => f.messages().length === 2);
  assert.deepEqual(f.messages()[1].slice(3), [child, '--message', 'Dalan job req_fourth stopped (worker_break). Call dalan_result.']);
  assert.equal(f.requests.length, 4);
});

test('a read during the window removes only the result the session took', async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.call({ request_ids: ['req_first', 'req_second'], call_me_back: true });
  await f.stop('req_first', 'finished');
  t.mock.timers.tick(10_000);
  await f.stop('req_second', 'cancelled');
  const read = await f.call({ request_id: 'req_first' }, { sessionId: root }, 'dalan_result');
  assert.equal(read.structuredContent?.status, 'finished', JSON.stringify(read));
  t.mock.timers.tick(20_000);
  await until(() => f.messages().length);
  assert.deepEqual(f.messages().map(row => row[5]), ['Dalan job req_second stopped (cancelled). Call dalan_result.']);
  assert.deepEqual(f.reads, ['req_first']);
});

test('missing, malformed, contradictory and model-supplied session IDs never launch a program', async t => {
  const f = await fixture(t);
  for (const meta of [{}, { threadId: child }, { sessionId: '--help' }, { sessionId: [root] },
    { sessionId: root, 'x-codex-turn-metadata': { session_id: child } }]) {
    const reply = await f.call(one, meta);
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /without call_me_back/);
  }
  assert.equal((await f.call({ ...one, sessionId: child })).isError, true);
  assert.equal((await f.call({ ...one, call_me_back: 'true' })).isError, true);
  assert.deepEqual(f.calls(), []);
});

test('an old Codex refuses before starting a wait', async t => {
  const f = await fixture(t, { OLD: 'yes' });
  const reply = await f.call();
  assert.equal(reply.isError, true);
  assert.match(reply.content[0].text, /cannot be called back.*without call_me_back/);
  assert.deepEqual(f.calls(), [[f.env.CODEX_HOME, 'queue', '--help']]);
  assert.deepEqual(f.requests, []);
});

test('end of input drops pending messages and closes live waits without taking the results', async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.call({ request_ids: ['req_first', 'req_second'], call_me_back: true });
  await f.stop('req_first', 'finished');
  await until(() => f.waiting.has('req_second'));
  await f.close();
  await until(() => !f.waiting.size);
  t.mock.timers.tick(30_000);
  assert.deepEqual(f.messages(), []);
  assert.deepEqual(f.reads, []);
});

test('queue failure and unexpected wait replies leave the report unread and log no private text', async t => {
  const f = await fixture(t, { FAIL: 'yes' });
  let log = '';
  t.mock.method(process.stderr, 'write', text => { log += text; return true; });
  await f.call({ request_ids: ['req_first', 'req_second', 'req_third'], call_me_back: true });
  await f.stop('req_first', 'PRIVATE');
  await f.stop('req_second', 'question', 'req_different');
  await f.stop('req_third', 'question');
  await until(() => log.includes('codex queue failed'));
  assert.doesNotMatch(log, /private|req_|token-|--thread/i);
  assert.equal((await f.call({ ...one, request_id: 'req_third' })).isError, true);
  assert.equal(f.messages().length, 1);
  assert.deepEqual(f.reads, []);
});

test('a relative Codex home cannot select a different session store', async t => {
  const f = await fixture(t, { CODEX_HOME: 'elsewhere' });
  assert.equal((await f.call()).isError, true);
  assert.deepEqual(f.calls(), []);
});

test('an ordinary timeout keeps waiting, and the 24-hour limit ends the wait', async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.call();
  await until(() => f.waiting.has('req_first'));
  const first = f.waiting.get('req_first');
  first.end(JSON.stringify({ request_id: 'req_first', status: 'timeout' }));
  await until(() => f.waiting.has('req_first') && f.waiting.get('req_first') !== first);
  t.mock.timers.tick(24 * 60 * 60_000);
  await until(() => !f.waiting.size);
  assert.deepEqual(f.messages(), []);
  assert.deepEqual(f.reads, []);
});

test('the generated plugin can still request a 30-minute ordinary wait', async () => {
  const { codexFiles } = await import('../integrations/harnesses/codex/generate.mjs');
  const { env } = JSON.parse(codexFiles({ toolTimeoutSec: 1831 })['.mcp.json']).mcpServers.dalan;
  const input = new PassThrough(), output = new PassThrough();
  const frames = createInterface({ input: output })[Symbol.asyncIterator]();
  input.end(JSON.stringify(list) + '\n');
  await main({ input, output, clientProfile, env });
  const tool = JSON.parse((await frames.next()).value).result.tools.find(tool => tool.name === 'dalan_wait');
  assert.equal(tool.inputSchema.properties.timeout_seconds.maximum, 1800);
  assert.equal(tool.inputSchema.properties.call_me_back.type, 'boolean');
});

test('a job running as a worker cannot ask for a turn', async t => {
  const before = process.env;
  process.env = { ...before, DALAN_WORKER_RUN: 'test' };
  t.after(() => { process.env = before; });
  assert.equal((await wait(clientProfile)).inputSchema.properties.call_me_back, undefined);
  const reply = await handleFrame({ ...list, method: 'tools/call', params: {
    name: 'dalan_wait', arguments: one, _meta: { sessionId: root },
  } }, { clientProfile });
  assert.equal(reply.result.isError, true);
});

test('the process refuses a batch that would put it over 64 jobs and can reuse a slot after a read', async t => {
  const { codexCallbacks } = await import('./codex-callback.mjs');
  const { env } = await fixture(t);
  let started = 0;
  const callbacks = codexCallbacks(env, () => ({
    savedOwnerCredential: () => 'token',
    call: (_route, { signal }) => new Promise((_, reject) => {
      started++;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  }));
  t.after(() => callbacks.close());
  const ids = Array.from({ length: 65 }, (_, i) => 'req_bound_' + i);
  for (let i = 0; i < 64; i += 16) assert.equal(await callbacks.arm(root, ids.slice(i, i + 16)), null);
  assert.match(await callbacks.arm(root, ids.slice(63)), /Too many/);
  assert.equal(started, 64);
  callbacks.read(child, ids[0], 'finished');
  assert.match(await callbacks.arm(root, ids.slice(63)), /Too many/);
  callbacks.read(root, ids[0], 'finished');
  assert.equal(await callbacks.arm(root, ids.slice(63)), null);
  assert.equal(started, 65);
});
