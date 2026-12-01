import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { callTool, main } from '../src/mcp-stdio.mjs';

function childrenFor(t) {
  const children = [];
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new EventEmitter(), stdout: new EventEmitter(), stderr: new EventEmitter(),
      kills: [],
      kill(signal) { this.kills.push(signal); },
    });
    child.stdin.end = () => {};
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  return children;
}

test('timeout takes precedence over earlier output and waits for child close', async t => {
  const children = childrenFor(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const result = callTool('dalan_submit', {assignment: {request_id: 'job_fixture'}}).finally(() => { settled = true; });
  const [child] = children;
  child.stdout.emit('data', Buffer.from('{"verdict":"admissible"}'));
  child.stderr.emit('data', Buffer.from('{"error":"earlier diagnostic"}\n'));
  t.mock.timers.tick(60_000);
  assert.deepEqual(child.kills, ['SIGKILL']);
  await new Promise(resolve => setImmediate(resolve));
  const beforeClose = settled;
  child.emit('close', null, 'SIGKILL');
  const response = await result;
  assert.equal(beforeClose, false);
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /timed out.*outcome unknown/);
});

test('bounds child response bytes while reading', async t => {
  const children = childrenFor(t);
  const result = callTool('dalan_status', {});
  const [child] = children;
  child.stdout.emit('data', Buffer.alloc(5 * 1024 * 1024, 32));
  child.emit('close', 0);
  assert.match((await result).content[0].text, /output exceeded.*byte limit/);
});

test('rejects inherited property names as unknown arguments', async () => {
  const result = await callTool('dalan_status', {constructor: 'fixture'});
  assert.match(result.content[0].text, /unknown argument "constructor"/);
});

const frame = (id, method, params) => JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n';

test('limits pending tools and keeps ping available at capacity', async t => {
  const children = childrenFor(t);
  const input = new PassThrough();
  const frames = new Map();
  let gotPing;
  const ping = new Promise(resolve => { gotPing = resolve; });
  const output = new Writable({write(chunk, encoding, done) {
    const reply = JSON.parse(chunk);
    frames.set(reply.id, reply);
    if (reply.id === 'ping') gotPing();
    done();
  }});
  const running = main({input, output});
  for (let i = 0; i < 9; i++) input.write(frame(i, 'tools/call', {name: 'dalan_status'}));
  input.end(frame('ping', 'ping'));
  await ping;
  const active = children.length;
  for (const child of children) {
    child.stdout.emit('data', Buffer.from('{}'));
    child.emit('close', 0);
  }
  await running;
  assert.equal(active, 8);
  assert.equal(frames.get(8).result.isError, true);
  assert.match(frames.get(8).result.content[0].text, /busy/);
  assert.deepEqual(frames.get('ping').result, {});
});

test('waits for downstream drain before processing more frames', async () => {
  const input = new PassThrough();
  const responses = [];
  const output = new EventEmitter();
  output.write = raw => { responses.push(JSON.parse(raw)); return responses.length > 1; };
  const running = main({input, output});
  input.end(frame(1, 'ping') + frame(2, 'ping'));
  await new Promise(resolve => setImmediate(resolve));
  const beforeDrain = responses.length;
  output.emit('drain');
  await running;
  assert.equal(beforeDrain, 1);
  assert.deepEqual(responses.map(response => response.id), [1, 2]);
});
