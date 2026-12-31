import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { setInterval } from 'node:timers/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { ownerReceiptFile } from './paths.mjs';
import { adminSocketPath } from './admin-socket.mjs';
import { main, handleFrame } from './mcp-stdio.mjs';
import { requesterClientProfile, REQUESTER_CLIENTS } from './requester-client-profile.mjs';

const root = '00000000-0000-7000-8000-000000000001';
const child = '00000000-0000-7000-8000-000000000002';
const mainOf = id => ({ sessionId: id, threadId: id });
const clientProfile = requesterClientProfile('codex-cli');
const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const wait = async profile => (await handleFrame(list, { clientProfile: profile })).result.tools.find(t => t.name === 'dalan_wait');
const handle = 'sg_0123456789012345678901';
const one = { request_id: 'req_first', call_me_back: true };

test('only the Codex requester can ask for a callback', async () => {
  const tool = await wait(clientProfile);
  assert.equal(tool.inputSchema.properties.call_me_back?.type, 'boolean');
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.equal(tool.annotations.destructiveHint, false);
  assert.equal(tool.annotations.openWorldHint, false);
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
  if (check()) return;
  for await (const _ of setInterval(10, null, { signal: AbortSignal.timeout(5000) })) {
    if (check()) return;
  }
}

async function fixture(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cb-'));
  const data = join(home, '.local/share/dalan'), receipts = join(data, 'receipts');
  mkdirSync(receipts, { recursive: true });
  const before = process.env;
  process.env = { ...before, DALAN_HOME: home, DALAN_NO_FOLLOW: '1' };
  delete process.env.DOT_ACP_SOCKET;
  process.env.DOT_ACP_SECRET_FILE = join(home, 'fixture-secret');
  const env = { PATH: home, HOME: home, CODEX_HOME: join(home, 'custom'), ...options };
  const log = join(home, 'calls');
  writeFileSync(log, '');
  symlinkSync('original', join(home, 'codex'));
  writeFileSync(join(home, 'original'), `#!${process.execPath}
    require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.env.CODEX_HOME, ...process.argv.slice(2)])+'\\n');
    console.error('private error message');
    if (process.argv[3] === '--help') {
      console.log(process.env.OLD ? 'codex [PROMPT]' : 'codex queue --thread <THREAD> --message <TEXT>');
    } else if (process.env.FAIL) process.exitCode = 1;
  `, { mode: 0o700 });
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const messages = () => calls().filter(row => row[2] === '--thread');
  const states = new Map(), requests = [], offers = new Map();
  let disconnect = false, afterRead;
  const server = createServer(async (req, res) => {
    if (req.url.startsWith('/subagent?')) {
      const subagent_id = new URL(req.url, 'http://fixture').searchParams.get('id');
      return res.end(JSON.stringify({ subagent_id, work: [] }));
    }
    if (req.url.startsWith('/owner-offer-inspect?')) {
      const query = new URL(req.url, 'http://fixture').searchParams, request_id = query.get('id');
      return res.end(JSON.stringify({ request_id, subagent_id: query.get('subagent_id'), inspection: 'status_only', status: states.get(request_id).status }));
    }
    if (/^\/(get|wait)\?/.test(req.url)) {
      const query = new URL(req.url, 'http://fixture').searchParams, request_id = query.get('id');
      return res.end(JSON.stringify({ request_id, subagent_id: query.get('subagent_id'), status: 'claimed', ...states.get(request_id) }));
    }
    assert.equal(req.method, 'POST');
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/submit') {
      const { assignment: { request_id }, subagent_id, owner_token } = JSON.parse(body);
      offers.set(request_id, owner_token);
      return res.end(JSON.stringify({ request_id, subagent_id, status: 'queued' }));
    }
    assert.equal(req.url, '/owner-states');
    const { items } = JSON.parse(body);
    requests.push(items.map(item => item.id));
    if (disconnect) return res.destroy();
    const rows = items.map(({ id, capability }) => {
      assert.equal(capability, offers.get(id) ?? 'token-' + id);
      return { request_id: id, status: 'claimed', inbox: {}, ...states.get(id) };
    });
    res.end(JSON.stringify({ states: rows }));
    afterRead?.();
  });
  server.listen(adminSocketPath(data));
  await once(server, 'listening');
  const input = new PassThrough(), output = new PassThrough();
  const frames = createInterface({ input: output })[Symbol.asyncIterator]();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  // Node's mock clock starts async callbacks but does not wait for their HTTP replies.
  const schedule = globalThis.setTimeout, pending = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => schedule(() => {
    const result = fn(...args);
    if (result instanceof Promise) pending.push(result);
  }, ms));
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
  const call = async (args = one, meta = mainOf(root), name = 'dalan_wait') => {
    for (const id of args.request_ids ?? [args.request_id]) {
      if (!id || offers.has(id)) continue;
      writeFileSync(ownerReceiptFile(receipts, id), JSON.stringify({ request_id: id, token: 'token-' + id }), { mode: 0o600 });
    }
    send({ method: 'tools/call', id: ++seq, params: { name, arguments: args, _meta: meta } });
    const reply = JSON.parse((await frames.next()).value);
    assert.equal(reply.id, seq);
    assert.ok(reply.result, JSON.stringify(reply));
    return reply.result;
  };
  async function tick(ms) {
    const count = requests.length;
    t.mock.timers.tick(ms);
    await Promise.all(pending.splice(0));
    assert.equal(requests.length, count + 1, 'one owner read per tick');
  }
  return { next: async () => JSON.parse((await frames.next()).value), call, calls, messages, close, states, requests, send, env, tick,
    disconnect(value) { disconnect = value; }, afterRead(fn) { afterRead = fn; } };
}

const finished = { status: 'finished', inbox: { consumed: false, brief: 'PRIVATE $(whoami)' } };
const question = id => ({ inbox: { waiting_on_answers: [{ question_id: id, message: '--thread evil' }] } });

test('only the main session arms, without running a probe or taking a notification in the child', async t => {
  const f = await fixture(t);
  const reply = await f.call(one, { sessionId: root, threadId: child, 'x-codex-turn-metadata': { session_id: root, thread_id: child } });
  assert.equal(reply.isError, true);
  assert.match(reply.content[0].text, /main Codex session.*request IDs.*call_me_back/);
  assert.deepEqual(f.calls(), []);
  assert.deepEqual(f.requests, []);
});

test('one fixed message after cancellation, even if PATH now points to a different program', async t => {
  const f = await fixture(t);
  const reply = await f.call(one, { sessionId: root, threadId: root, 'x-codex-turn-metadata': { session_id: root } });
  assert.match(reply.content[0].text, /You may end your turn/);
  assert.deepEqual(f.calls(), [[f.env.CODEX_HOME, 'queue', '--help']]);
  unlinkSync(join(f.env.HOME, 'codex'));
  f.send({ method: 'notifications/cancelled', params: { requestId: 1 } });
  f.states.set(one.request_id, finished);
  await f.tick(20_000);
  await f.tick(29_999);
  assert.deepEqual(f.messages(), []);
  await f.tick(1);
  await until(() => f.messages().length);
  assert.deepEqual(f.messages(), [[f.env.CODEX_HOME, 'queue', '--thread', root, '--message',
    'Dalan job stopped (finished). Call dalan_result with request_id req_first.']]);
  f.states.set(one.request_id, { status: 'finished', inbox: { consumed: true } });
  assert.match((await f.call()).content[0].text, /stopped.*dalan_result/);
  f.states.delete(one.request_id);
  await f.call();
  f.states.set(one.request_id, finished);
  await f.tick(20_000);
  t.mock.timers.tick(60_000);
  assert.equal(f.messages().length, 1);
});

test('two jobs already finished at arming are returned now and cost no turns', async t => {
  const f = await fixture(t);
  f.states.set('req_first', finished);
  f.states.set('req_other', finished);
  const reply = await f.call({ request_ids: ['req_first', 'req_other'], call_me_back: true });
  assert.match(reply.structuredContent.message, /stopped.*dalan_result.*req_first.*stopped.*dalan_result.*req_other/s);
  assert.doesNotMatch(reply.structuredContent.message, /end your turn|gets a message|PRIVATE/);
  t.mock.timers.tick(60_000);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.messages(), []);
});

test('only jobs still running are armed when the same call finds a question', async t => {
  const f = await fixture(t);
  f.states.set('req_first', question('ask'));
  const reply = await f.call({ request_ids: ['req_first', 'req_other'], call_me_back: true });
  assert.match(reply.structuredContent.message, /dalan_questions with id req_first.*message.*req_other/s);
  f.states.set('req_other', finished);
  await f.tick(20_000);
  await f.tick(30_000);
  await until(() => f.messages().length);
  assert.deepEqual(f.requests.at(-1), ['req_other']);
  assert.doesNotMatch(f.messages()[0][5], /req_first/);
});

test('two completions observed together across separate calls queue one turn after 30 seconds', async t => {
  const f = await fixture(t);
  await f.call();
  await f.call({ ...one, request_id: 'req_other' });
  f.states.set('req_first', finished);
  f.states.set('req_other', finished);
  await f.tick(20_000);
  await f.tick(29_999);
  assert.deepEqual(f.messages(), []);
  await f.tick(1);
  await until(() => f.messages().length);
  assert.equal(f.messages().length, 1);
  assert.match(f.messages()[0][5], /req_first.*req_other/s);
  t.mock.timers.tick(60_000);
  assert.equal(f.requests.length, 5);
});

test('one batch checks separate waits, a question flushes only its own session, empty home uses the default', async t => {
  const f = await fixture(t, { CODEX_HOME: '' });
  await f.call();
  await f.call({ request_ids: ['req_other', 'req_other', 'req_third'], call_me_back: true });
  await f.call({ ...one, request_id: 'req_fourth' }, mainOf(child));
  f.states.set('req_fourth', { worker_break: true });
  f.states.set('req_first', finished);
  await f.tick(20_000);
  assert.deepEqual(f.requests.at(-1), ['req_first', 'req_other', 'req_third', 'req_fourth']);
  f.states.set('req_other', { inbox: { unanswered_blocker: { at: 'time', text: 'BLOCKED: private' } } });
  f.states.set('req_third', question('ask'));
  await f.tick(20_000);
  await f.tick(0);
  await until(() => f.messages().length === 1);
  assert.deepEqual(f.messages()[0], [join(f.env.HOME, '.codex'), 'queue', '--thread', root, '--message',
    'Dalan job stopped (finished). Call dalan_result with request_id req_first.\nDalan job stopped (blocker). Call dalan_result with request_id req_other.\nDalan job stopped (question). Call dalan_questions with id req_third.']);
  await f.tick(10_000);
  await until(() => f.messages().length === 2);
  assert.deepEqual(f.messages()[1].slice(3), [child, '--message', 'Dalan job stopped (worker_break). Call dalan_result with request_id req_fourth.']);
});

test('somebody else reading a result does not cancel the promised message', async t => {
  const f = await fixture(t);
  await f.call({ request_ids: ['req_first', 'req_second'], call_me_back: true });
  f.states.set('req_first', { status: 'finished', inbox: { consumed: true } });
  f.states.set('req_second', { status: 'cancelled', inbox: { read: true } });
  await f.tick(20_000);
  await f.tick(30_000);
  await until(() => f.messages().length);
  assert.equal(f.messages().length, 1);
  assert.match(f.messages()[0][5], /req_first.*req_second/s);
});

test('a busy turn that reads both results itself gets no extra turn', async t => {
  const f = await fixture(t);
  const ids = ['req_first', 'req_other'];
  await f.call({ request_ids: ids, call_me_back: true });
  for (const id of ids) f.states.set(id, finished);
  await f.tick(20_000);
  for (const [name, request_id] of [['dalan_result', ids[0]], ['dalan_wait', ids[1]]]) {
    const reply = await f.call({ request_id }, mainOf(root), name);
    assert.equal(reply.structuredContent?.status, 'finished', JSON.stringify(reply));
  }
  t.mock.timers.tick(60_000);
  assert.deepEqual(f.messages(), []);
});

test('asking again during grouping returns the stop and retires the earlier watch', async t => {
  const f = await fixture(t);
  await f.call();
  f.states.set(one.request_id, finished);
  await f.tick(20_000);
  const reply = await f.call();
  assert.match(reply.structuredContent.message, /stopped.*dalan_result/);
  assert.doesNotMatch(reply.structuredContent.message, /end your turn/);
  t.mock.timers.tick(30_000);
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.messages(), []);
});

test('an answer before dispatch cancels the question, and a new question has its own identity', async t => {
  const f = await fixture(t);
  await f.call();
  f.states.set('req_first', question('first'));
  f.afterRead(() => f.states.delete('req_first'));
  await f.tick(20_000);
  await f.tick(0);
  assert.deepEqual(f.messages(), []);
  f.afterRead(null);
  f.states.set('req_first', question('second'));
  await f.tick(20_000);
  await f.tick(0);
  await until(() => f.messages().length);
  assert.match((await f.call()).content[0].text, /stopped.*dalan_questions/);
  f.states.delete('req_first');
  assert.match((await f.call()).content[0].text, /end your turn/);
  f.states.set('req_first', question('third'));
  await f.tick(20_000);
  await f.tick(0);
  await until(() => f.messages().length === 2);
});

test('the generated plugin uses the two continuing-work tools and both IDs', async t => {
  const { codexFiles } = await import('../integrations/harnesses/codex/generate.mjs');
  const { env, enabled_tools } = JSON.parse(codexFiles()['.mcp.json']).mcpServers.dalan;
  const f = await fixture(t, env);
  for (const request_id of ['req_first', 'req_other']) {
    const reply = await f.call({ subagent_id: handle, execution: 'none', assignment: {
      schema_version: 1, request_id, brief: 'Read the note.', inputs: [], expected_output: 'A note.', execution_scope: 'read-only',
    } }, { sessionId: root, threadId: child }, 'dalan_work_offer');
    assert.equal(reply.structuredContent?.cli_receipt, 'saved', JSON.stringify(reply));
  }
  await f.call({ request_ids: ['req_first', 'req_other'], call_me_back: true });
  f.states.set('req_first', question('ask'));
  f.states.set('req_other', finished);
  await f.tick(20_000);
  await f.tick(0);
  await until(() => f.messages().length);
  for (const name of ['dalan_work_questions', 'dalan_work_recover']) assert.ok(enabled_tools.includes(name));
  assert.equal(f.messages()[0][5], `Dalan job stopped (question). Call dalan_work_questions with request_id req_first and subagent_id ${handle}.\nDalan job stopped (finished). Call dalan_work_recover with request_id req_other and subagent_id ${handle}.`);
});

test('a result read through the plugin while its stop is waiting costs no extra turn', async t => {
  const { codexFiles } = await import('../integrations/harnesses/codex/generate.mjs');
  const f = await fixture(t, JSON.parse(codexFiles()['.mcp.json']).mcpServers.dalan.env);
  const ids = ['req_first', 'req_other'];
  for (const request_id of ids) await f.call({ subagent_id: handle, execution: 'none', assignment: {
    schema_version: 1, request_id, brief: 'Read the note.', inputs: [], expected_output: 'A note.', execution_scope: 'read-only',
  } }, mainOf(root), 'dalan_work_offer');
  await f.call({ request_ids: ids, call_me_back: true });
  const recover = (request_id, meta) => f.call({ request_id, subagent_id: handle }, meta, 'dalan_work_recover');
  assert.equal((await recover('req_first')).structuredContent.status, 'claimed'); // Reading an open job keeps its watch.
  for (const id of ids) f.states.set(id, finished);
  await f.tick(20_000);
  // A look at the state alone brings no report, so the message is still needed.
  const glance = await f.call({ request_id: 'req_other', subagent_id: handle, inspect_only: true }, mainOf(root), 'dalan_work_recover');
  assert.equal(glance.structuredContent.status, 'finished', JSON.stringify(glance));
  assert.equal((await recover('req_first')).structuredContent.status, 'finished');
  await recover('req_other', { sessionId: root, threadId: child }); // A sub-agent's reading is not the main session's.
  await f.tick(30_000);
  await until(() => f.messages().length);
  assert.equal(f.messages().length, 1);
  assert.match(f.messages()[0][5], /^Dalan job stopped \(finished\)\. Call dalan_work_recover with request_id req_other [^\n]*$/);
});

test('a second worker break after the first is over is told, and the end of the job after it too', async t => {
  const f = await fixture(t);
  const pause = { worker_break: true };
  await f.call();
  f.states.set('req_first', pause);
  await f.tick(20_000);
  await f.tick(30_000);
  await until(() => f.messages().length === 1);
  f.states.delete('req_first');
  assert.match((await f.call()).content[0].text, /end your turn/);
  f.states.set('req_first', pause);
  await f.tick(20_000);
  await f.tick(30_000);
  await until(() => f.messages().length === 2);
  f.states.delete('req_first');
  await f.call();
  f.states.set('req_first', finished);
  await f.tick(20_000);
  await f.tick(30_000);
  await until(() => f.messages().length === 3);
  assert.match(f.messages()[2][5], /finished/);
});

test('a stop that Codex already knows does not end the watch: the finish still calls back', async t => {
  const f = await fixture(t);
  await f.call();
  f.states.set('req_first', question('first'));
  await f.tick(20_000);
  await f.tick(0);
  await until(() => f.messages().length === 1);
  f.disconnect(true); // Asked again while Dalan restarts, so the open question is not seen then.
  await f.call();
  f.disconnect(false);
  await f.tick(20_000);
  assert.equal(f.messages().length, 1);
  f.states.set('req_first', finished);
  await f.tick(20_000);
  await f.tick(30_000);
  await until(() => f.messages().length === 2);
  assert.match(f.messages()[1][5], /finished/);
});

test('one lasting worker break costs one turn, even when a note covers it for a while', async t => {
  const f = await fixture(t);
  await f.call();
  f.states.set('req_first', { worker_break: true });
  await f.tick(20_000);
  await f.tick(30_000);
  await until(() => f.messages().length === 1);
  f.disconnect(true);
  await f.call();
  f.disconnect(false);
  f.states.set('req_first', { worker_break: true, inbox: { unanswered_blocker: { at: 'time', text: 'BLOCKED: private' } } });
  await f.tick(20_000);
  f.states.set('req_first', { worker_break: true });
  await f.tick(20_000);
  await f.tick(20_000);
  await f.tick(20_000);
  assert.equal(f.messages().length, 1);
});

test('a break that ends behind a known blocker is over, and the next break is told', async t => {
  const f = await fixture(t);
  const note = { unanswered_blocker: { at: 'time', text: 'BLOCKED: private' } };
  const again = async () => { f.disconnect(true); await f.call(); f.disconnect(false); };
  const told = async (state, count) => {
    f.states.set('req_first', state);
    await f.tick(20_000);
    await f.tick(30_000);
    await until(() => f.messages().length === count);
    assert.equal(f.messages().length, count);
  };
  await f.call();
  await told({ worker_break: true }, 1);
  await again();
  await told({ worker_break: true, inbox: note }, 2);
  await again();
  f.states.set('req_first', { inbox: note });
  await f.tick(20_000);
  assert.equal(f.messages().length, 2);
  await told({ worker_break: true }, 3);
});

test('a wait for several jobs and a call without arguments leave every watch alone', async t => {
  const f = await fixture(t);
  await f.call({ request_id: 'undefined', call_me_back: true });
  for (const id of ['req_first', 'req_other']) f.states.set(id, finished);
  const several = await f.call({ request_ids: ['req_first', 'req_other'] });
  assert.equal(several.structuredContent?.status, 'finished', JSON.stringify(several));
  f.send({ method: 'tools/call', id: 900, params: { name: 'dalan_work_recover', _meta: mainOf(root) } });
  assert.equal((await f.next()).result.isError, true);
  f.states.set('undefined', finished);
  await f.tick(20_000);
  await f.tick(30_000);
  await until(() => f.messages().length === 1);
  assert.match(f.messages()[0][5], /request_id undefined\.$/);
});

test('a question written as a note points to the job, which shows it, not to the empty question list', async t => {
  const f = await fixture(t);
  await f.call();
  f.states.set('req_first', { inbox: { unanswered_blocker: { at: 'time', text: 'QUESTION: private' } } });
  await f.tick(20_000);
  await f.tick(0);
  await until(() => f.messages().length);
  assert.equal(f.messages()[0][5], 'Dalan job stopped (question). Call dalan_result with request_id req_first.');
});

test('missing, malformed, contradictory and model-supplied session IDs never launch a program', async t => {
  const f = await fixture(t);
  for (const meta of [{}, { threadId: child }, mainOf('--help'), mainOf([root]), { sessionId: root },
    { sessionId: root, 'x-codex-turn-metadata': { session_id: root, thread_id: child } },
    { ...mainOf(root), 'x-codex-turn-metadata': { session_id: child } }]) {
    const reply = await f.call(one, meta);
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /without call_me_back/);
  }
  assert.equal((await f.call({ ...one, sessionId: child })).isError, true);
  assert.equal((await f.call({ ...one, call_me_back: 'true' })).isError, true);
  const nested = await f.call(one, { ...mainOf(root), 'x-codex-turn-metadata': { session_id: root, thread_id: child } });
  assert.match(nested.content[0].text, /main Codex session/);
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

test('end of input drops all pending messages without taking results', async t => {
  const f = await fixture(t);
  f.states.set('req_first', finished);
  await f.call({ request_ids: ['req_first', 'req_second'], call_me_back: true });
  await f.close();
  t.mock.timers.tick(60_000);
  assert.deepEqual(f.messages(), []);
  assert.equal(f.requests.length, 1);
});

test('a permanent refusal or wrong ID fails the whole call before arming', async t => {
  const f = await fixture(t);
  f.states.set('req_first', finished);
  for (const row of [{ error: 'not_owned' }, { request_id: 'req_wrong' }]) {
    f.states.set('req_other', row);
    const reply = await f.call({ request_ids: ['req_first', 'req_other'], call_me_back: true });
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /could not check.*without call_me_back/);
  }
  t.mock.timers.tick(60_000);
  assert.equal(f.requests.length, 2);
});

test('connection failures at the start and before sending retry on the same slow timer', async t => {
  const f = await fixture(t);
  f.disconnect(true);
  assert.match((await f.call()).content[0].text, /end your turn/);
  await f.tick(20_000);
  f.disconnect(false);
  f.states.set('req_first', { error: 'temporarily_unavailable' });
  await f.tick(20_000);
  f.states.set('req_first', finished);
  await f.tick(20_000);
  f.disconnect(true);
  await f.tick(30_000);
  assert.deepEqual(f.messages(), []);
  f.disconnect(false);
  await f.tick(20_000);
  await until(() => f.messages().length === 1);
});

test('queue failure leaves the report unread, logs no private text and does not retry', async t => {
  const f = await fixture(t, { FAIL: 'yes' });
  let log = '';
  t.mock.method(process.stderr, 'write', text => { log += text; return true; });
  await f.call();
  f.states.set('req_first', finished);
  await f.tick(20_000);
  await f.tick(30_000);
  await until(() => log.includes('codex queue failed'));
  assert.doesNotMatch(log, /private|req_|token-|--thread/i);
  assert.match((await f.call()).content[0].text, /stopped.*dalan_result/);
  t.mock.timers.tick(60_000);
  assert.equal(f.messages().length, 1);
});

test('a relative Codex home cannot select a different session store', async t => {
  const f = await fixture(t, { CODEX_HOME: 'elsewhere' });
  assert.equal((await f.call()).isError, true);
  assert.deepEqual(f.calls(), []);
});

test('the 24-hour limit ends the watch even during an outage', async t => {
  const f = await fixture(t);
  f.disconnect(true);
  await f.call();
  t.mock.timers.tick(24 * 60 * 60_000);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.messages(), []);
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
  assert.match(tool.description, /dalan_work_questions.*dalan_work_answer/);
  assert.doesNotMatch(tool.description, /dalan_questions|dalan_answer/);
  assert.equal(tool.inputSchema.properties.call_me_back.type, 'boolean');
});

test('a job running as a worker cannot ask for a turn', async t => {
  const before = process.env;
  process.env = { ...before, DALAN_WORKER_RUN: 'test' };
  t.after(() => { process.env = before; });
  const worker = requesterClientProfile('codex-cli');
  assert.doesNotMatch(worker.instructions, /call_me_back/);
  assert.equal((await wait(worker)).inputSchema.properties.call_me_back, undefined);
  const reply = await handleFrame({ ...list, method: 'tools/call', params: {
    name: 'dalan_wait', arguments: one, _meta: { sessionId: root },
  } }, { clientProfile });
  assert.equal(reply.result.isError, true);
});

test('the process refuses a batch that would put it over 64 jobs and can reuse a slot after a read', async t => {
  const f = await fixture(t);
  const ids = Array.from({ length: 65 }, (_, i) => 'req_bound_' + i);
  const arm = request_ids => f.call({ request_ids, call_me_back: true });
  for (let i = 0; i < 64; i += 16) assert.match((await arm(ids.slice(i, i + 16))).content[0].text, /end your turn/);
  assert.match((await arm(ids.slice(63))).content[0].text, /Too many/);
  f.states.set(ids[0], finished);
  assert.equal((await f.call({ request_id: ids[0] }, mainOf(root), 'dalan_result')).structuredContent.status, 'finished');
  assert.match((await arm(ids.slice(63))).content[0].text, /end your turn/);
});
