import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { adminRequest, BridgeError } from './acp-bridge.mjs';

test('admin replies reject non-object success and unreadable verdict shapes', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-reply-'));
  const socket = join(root, 's');
  const replies = [
    [200, null],
    [200, { verdict: 'admissible', reasons: [] }],
    [409, { error: 'not admitted', verdict: 'defer', reasons: {} }],
    [409, { error: 'not admitted', verdict: 'defer', reasons: [{ message: 'Busy', fix: 'Try later' }] }],
  ];
  const server = createServer((req, res) => {
    const [status, body] = replies.shift();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  server.listen(socket);
  try {
    await once(server, 'listening');
    const call = () => adminRequest(socket, '/submit-preview', { timeoutMs: 3000 });
    const malformed = error => error instanceof BridgeError && error.kind === 'transport' &&
      error.message === 'invalid admin response';
    await assert.rejects(call(), malformed);
    assert.deepEqual(await call(), { verdict: 'admissible', reasons: [] });
    await assert.rejects(call(), malformed);
    await assert.rejects(call(), error => error.kind === 'http' && error.verdict === 'defer');
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
