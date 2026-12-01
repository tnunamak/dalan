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
