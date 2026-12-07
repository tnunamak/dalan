import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { adminArtifact } from '../src/acp-bridge.mjs';

async function withServer(t, respond) {
  const dir = await mkdtemp(join(tmpdir(), 'da-'));
  const socket = join(dir, 'fixture.sock');
  const server = http.createServer(respond);
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, 'listening');
  return socket;
}

test('artifact chunks arriving every two seconds can complete after the stall duration', { timeout: 20_000 }, async t => {
  const chunks = Array.from({ length: 7 }, (_, i) => Buffer.from(`fixture-${i}`));
  const data = Buffer.concat(chunks);
  const socket = await withServer(t, (_req, res) => {
    res.writeHead(200, { 'x-artifact-sha256': createHash('sha256').update(data).digest('hex') });
    res.write(chunks[0]);
    let i = 1;
    const writes = setInterval(() => {
      res.write(chunks[i++]);
      if (i === chunks.length) { clearInterval(writes); res.end(); }
    }, 2000);
    res.once('close', () => clearInterval(writes));
  });
  assert.deepEqual(await adminArtifact(socket, 'fixture-artifact', 'fixture-token'), data);
});

test('an artifact response silent for six seconds hits the five-second stall timeout', { timeout: 9_000 }, async t => {
  const socket = await withServer(t, (_req, res) => {
    const lateBody = 'too late';
    res.writeHead(200, { 'x-artifact-sha256': createHash('sha256').update(lateBody).digest('hex') });
    res.flushHeaders();
    const late = setTimeout(() => res.end(lateBody), 6000);
    res.once('close', () => clearTimeout(late));
  });
  const started = performance.now();
  assert.equal(await adminArtifact(socket, 'fixture-artifact', 'fixture-token'), null);
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 4500, `expected the stall bound, got ${elapsed} ms`);
});
