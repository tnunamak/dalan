import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { adminRequest, BridgeError, transient, verdictRefusal } from './acp-bridge.mjs';

test('admin replies reject non-object success and unreadable verdict shapes', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-reply-'));
  const socket = join(root, 's');
  const defer = { verdict: 'defer', reasons: [{ message: 'Busy', fix: 'Try later' }], retry_after_seconds: 120 };
  const replies = [
    ['/submit-preview', 200, null],
    ['/submit-preview', 200, {}],
    ['/submit-preview', 200, { verdict: 'defer', reasons: [{ message: 'Busy' }] }],
    ['/submit', 409, { error: 'not admitted', verdict: 'defer', reasons: [{ message: 'Busy' }] }],
    ['/submit-preview', 409, { error: 'not admitted', verdict: 'defer', reasons: {} }],
    ['/submit-preview', 200, { verdict: 'admissible', reasons: [] }],
    ['/submit-preview', 200, defer],
    ['/submit', 200, { status: 'queued' }],
    ['/submit', 409, { error: 'not admitted', ...defer }],
    ['/submit', 400, { error: 'bad request' }],
    ['/submit-preview', 404, { error: 'unknown route' }],
    ['/submit', 503, { error: 'bridge restarting' }],
    ['/submit', 200, { status: 'queued' }],
  ];
  const seen = [];
  const server = createServer((req, res) => {
    let bytes = '';
    req.on('data', chunk => { bytes += chunk; });
    req.on('end', () => {
      const [route, status, body] = replies.shift();
      seen.push({ route: req.url, bytes });
      assert.equal(req.url, route);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  server.listen(socket);
  try {
    await once(server, 'listening');
    const call = route => adminRequest(socket, route, { method: 'POST', payload: { request_id: 'same-request' }, timeoutMs: 3000 });
    const malformed = error => error instanceof BridgeError && error.kind === 'transport' &&
      error.message === 'invalid admin response';
    await assert.rejects(call('/submit-preview'), malformed);
    await assert.rejects(call('/submit-preview'), malformed);
    await assert.rejects(call('/submit-preview'), malformed);
    await assert.rejects(call('/submit'), malformed);
    await assert.rejects(call('/submit-preview'), malformed);
    assert.deepEqual(await call('/submit-preview'), { verdict: 'admissible', reasons: [] });
    const previewDefer = await call('/submit-preview');
    assert.deepEqual(previewDefer, defer);
    assert.equal(verdictRefusal(previewDefer).message, 'Busy. Fix: Try later Retry in about 2 min.');
    // A verdict refusal is a definite decline, never an unconfirmed send:
    // consumers clear their pending submission only on this certainty.
    assert.equal(verdictRefusal(previewDefer).request_certainty, 'declined');
    assert.deepEqual(await call('/submit'), { status: 'queued' });
    await assert.rejects(call('/submit'), error => error.kind === 'http' && error.http_status === 409 &&
      error.message === 'not admitted' && error.verdict === 'defer' &&
      JSON.stringify(error.reasons) === JSON.stringify(defer.reasons));
    await assert.rejects(call('/submit'), error => error.kind === 'http' && error.http_status === 400 &&
      error.message === 'bad request' && error.verdict === undefined);
    await assert.rejects(call('/submit-preview'), error => error.kind === 'http' && error.http_status === 404 &&
      error.message === 'unknown route');
    // An ambiguous submit failure stays transient, so the same request can be retried unchanged.
    await assert.rejects(call('/submit'), error => error.kind === 'http' && error.http_status === 503 && transient(error));
    assert.deepEqual(await call('/submit'), { status: 'queued' });
    assert.equal(seen.at(-1).bytes, seen.at(-2).bytes);
    assert.equal(replies.length, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
