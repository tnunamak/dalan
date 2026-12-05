import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {EventEmitter} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {test} from 'node:test';
import {handleFrame} from './mcp-stdio.mjs';

function startWait(t) {
  const child = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = () => {};
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const kills = [];
  child.kill = signal => {
    kills.push(signal);
    child.emit('close', null, signal);
    return true;
  };
  const spawn = childProcess.spawn;
  childProcess.spawn = (_file, args) => {
    assert.deepEqual(args.slice(1), ['wait', 'req_transport_fixture', '--timeout', '1', '--json']);
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  });
  const pending = handleFrame({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: {name: 'dalan_wait', arguments: {request_id: 'req_transport_fixture', timeout_seconds: 1}},
  });
  return {child, pending, kills};
}

test('a child deadline wins over parseable output already received', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {child,pending,kills} = startWait(t);
  child.stdout.emit('data', '{"status":"timeout"}\n');
  child.stderr.emit('data', '{"error":"partial diagnostic"}\n');
  t.mock.timers.tick(31_000);
  const {result} = await pending;
  assert.deepEqual(kills, ['SIGKILL']);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.code, 'cli_deadline');
  assert.equal(result.structuredContent?.retryable, true);
  assert.match(result.structuredContent?.error ?? '', /did not answer within 31s/);
});

test('a child exec failure is a distinct non-retryable tool error', async t => {
  const {child,pending,kills} = startWait(t);
  child.emit('error', Object.assign(new Error('fixture executable missing'), {code:'ENOENT'}));
  const {result} = await pending;
  assert.deepEqual(kills, []);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.code, 'cli_exec_failed');
  assert.equal(result.structuredContent?.retryable, false);
});

test('a completed wait returning timeout is a normal tool result', async t => {
  const {child,pending,kills} = startWait(t);
  child.stdout.emit('data', '{"status":"timeout","request_id":"req_transport_fixture"}\n');
  child.emit('close', 124, null);
  const {result} = await pending;
  assert.deepEqual(kills, []);
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {status:'timeout',request_id:'req_transport_fixture'});
});

// Record every CLI child the transport tries to start. The CLI is the only path from this
// process to queue or result state, so zero recorded spawns proves a refusal submitted nothing;
// the positive control below proves the recording would have caught a submission.
function recordSpawn(t, reply) {
  const calls = [];
  const spawn = childProcess.spawn;
  childProcess.spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    const call = {file, args, input: undefined};
    calls.push(call);
    child.stdin.end = input => {
      call.input = input;
      if (reply !== undefined) queueMicrotask(() => {
        child.stdout.emit('data', JSON.stringify(reply) + '\n');
        child.emit('close', 0, null);
      });
    };
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  });
  return calls;
}

const modernMeta = capabilities => ({
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': capabilities,
});
const delegateParams = meta => ({
  name: 'dalan_delegate',
  arguments: {assignment: {request_id: 'req_tasks_refusal', brief: 'bounded work', inputs: []}},
  ...(meta ? {_meta: meta} : {}),
});

test('dalan_delegate without the Tasks extension is refused before any submission', async t => {
  const calls = recordSpawn(t);
  const frames = [
    // Modern client that negotiated no Tasks extension.
    {jsonrpc: '2.0', id: 1, method: 'tools/call', params: delegateParams(modernMeta({}))},
    // Modern client with other extensions but not Tasks.
    {jsonrpc: '2.0', id: 2, method: 'tools/call', params: delegateParams(modernMeta({extensions: {}}))},
    // Plain (legacy) MCP: no negotiated capabilities at all. Explicitly asking for the
    // native Tasks tool must not silently downgrade to an ordinary submission.
    {jsonrpc: '2.0', id: 3, method: 'tools/call', params: delegateParams()},
    // The native Tasks method itself, without the extension.
    {jsonrpc: '2.0', id: 4, method: 'tasks/get',
      params: {taskId: 'req_tasks_refusal.' + '0'.repeat(32), _meta: modernMeta({})}},
  ];
  for (const frame of frames) {
    const reply = await handleFrame(frame);
    assert.equal(reply.result, undefined, JSON.stringify(frame));
    assert.equal(reply.error?.code, -32021, JSON.stringify(frame));
    assert.match(reply.error?.message ?? '', /requires the MCP Tasks extension/);
    assert.deepEqual(reply.error?.data?.requiredCapabilities,
      {extensions: {'io.modelcontextprotocol/tasks': {}}});
  }
  assert.deepEqual(calls, []);   // zero new queue or result state: the CLI never ran
});

test('plain dalan_submit is the explicit ordinary call that submits (positive control)', async t => {
  const calls = recordSpawn(t, {request_id: 'req_tasks_refusal', verdict: 'admissible'});
  const {result, error} = await handleFrame({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: {name: 'dalan_submit',
      arguments: {assignment: {request_id: 'req_tasks_refusal', brief: 'bounded work', inputs: []}}},
  });
  assert.equal(error, undefined);
  assert.equal(result.structuredContent?.verdict, 'admissible');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(1), ['submit', '--stdin', '--json']);
  assert.equal(JSON.parse(calls[0].input).request_id, 'req_tasks_refusal');
});
