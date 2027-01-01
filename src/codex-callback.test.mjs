import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { main, handleFrame } from './mcp-stdio.mjs';
import { requesterClientProfile, REQUESTER_CLIENTS } from './requester-client-profile.mjs';

const root = '00000000-0000-7000-8000-000000000001';
const child = '00000000-0000-7000-8000-000000000002';
const mainOf = id => ({ sessionId: id, threadId: id });
const clientProfile = requesterClientProfile('codex-cli');
const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const wait = async profile => (await handleFrame(list, { clientProfile: profile })).result.tools.find(t => t.name === 'dalan_wait');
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

test('missing, contradictory and helper thread identities cannot speak for the main session', async () => {
  const { codexSession } = await import('./codex-callback.mjs');
  assert.deepEqual(codexSession(mainOf(root)), { root, child: false });
  assert.equal(codexSession({ ...mainOf(root), threadId: child }).child, true);
  assert.equal(codexSession({ ...mainOf(root), 'x-codex-turn-metadata': { thread_id: child } }).child, true);
  for (const meta of [null, {}, { sessionId: root }, mainOf('malformed'),
    { ...mainOf(root), 'x-codex-turn-metadata': { session_id: child } }]) assert.equal(codexSession(meta), null);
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

test('ordinary first main-session submit waits for the existing identity registration, not the door probe',async ()=>{
  const {codexCallbacks}=await import('./codex-callback.mjs');
  let registered,done=false,called=0;const env={};
  const c=codexCallbacks(env,{start:()=>({address:'session:codex:'+root,close(){}}),seen:async (actual,typed)=>{
    assert.equal(actual.CODEX_THREAD_ID,root);assert.equal(typed,false);called++;await new Promise(resolve=>{registered=resolve;});
  }});
  c.observe({...mainOf(root),threadId:child});await c.beforeSubmit(root);assert.equal(called,0);
  c.observe(mainOf(root));await c.beforeSubmit(child);assert.equal(called,0);
  const first=c.beforeSubmit(root).then(()=>{done=true;});
  await Promise.resolve();assert.equal(called,1);assert.equal(done,false);registered();await first;assert.equal(done,true);c.close();
});
