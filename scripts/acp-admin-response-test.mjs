import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { adminArtifact, adminRequest, sha256 } from '../src/acp-bridge.mjs';

function response(t, headers = {}) {
  const res = Object.assign(new EventEmitter(), { statusCode: 200, headers });
  const req = Object.assign(new EventEmitter(), {
    end() {},
    setTimeout() { return req; },
    destroy(error) { req.emit('error', error ?? new Error('destroyed')); },
  });
  t.mock.method(http, 'request', (_, callback) => {
    req.end = () => callback(res);
    return req;
  });
  return res;
}

test('admin JSON rejects an oversized response before it ends', async t => {
  const res = response(t);
  const pending = adminRequest('/tmp/dalan-fixture.sock', '/get', { timeoutMs: 1000 });
  const chunk = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 17; i++) res.emit('data', chunk);
  res.emit('end');
  await assert.rejects(pending, /admin response too large/);
});

test('admin JSON does not wrap an out-of-range deadline to one millisecond', async t => {
  const timer = t.mock.method(globalThis, 'setTimeout', () => undefined);
  const res = response(t);
  const pending = adminRequest('/tmp/dalan-fixture.sock', '/get', { timeoutMs: 2 ** 31 });
  res.emit('data', Buffer.from('{"ok":true}'));
  res.emit('end');
  assert.deepEqual(await pending, { ok: true });
  assert.ok(timer.mock.calls[0].arguments[1] <= 2 ** 31 - 1);
});

test('artifact bytes must match the independently recorded digest', async t => {
  const data = Buffer.from('other bytes');
  const res = response(t, { 'x-artifact-sha256': sha256(data) });
  const pending = adminArtifact('/tmp/dalan-fixture.sock', 'fixture', 'token', { sha256: sha256('sealed bytes'), size: data.length });
  res.emit('data', data);
  res.emit('end');
  assert.ok((await pending) === null);
});

test('artifact deadline expires while chunks continue to arrive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const data = Buffer.from('artifact');
  const digest = sha256(data);
  const res = response(t, { 'x-artifact-sha256': digest });
  const pending = adminArtifact('/tmp/dalan-fixture.sock', 'fixture', 'token', { sha256: digest, size: data.length, timeoutMs: 100 });
  t.mock.timers.tick(60);
  res.emit('data', data.subarray(0, 3));
  t.mock.timers.tick(40);
  res.emit('data', data.subarray(3));
  res.emit('end');
  assert.ok((await pending) === null);
});

test('artifact download rejects a body larger than its sealed size', async t => {
  const data = Buffer.from('extra bytes');
  const digest = sha256(data);
  const res = response(t, { 'x-artifact-sha256': digest });
  const pending = adminArtifact('/tmp/dalan-fixture.sock', 'fixture', 'token', { sha256: digest, size: data.length - 1 });
  res.emit('data', data);
  res.emit('end');
  assert.ok((await pending) === null);
});

test('a verified workspace patch above the JSON response cap can be downloaded', async t => {
  const data = Buffer.alloc(24 * 1024 * 1024);
  const digest = sha256(data);
  const res = response(t, { 'x-artifact-sha256': digest });
  const pending = adminArtifact('/tmp/dalan-fixture.sock', 'fixture', 'token', { sha256: digest, size: data.length });
  res.emit('data', data);
  res.emit('end');
  const patch = await pending;
  assert.equal(patch?.length, data.length);
});
