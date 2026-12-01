import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runSelfCheck } from '../src/try-selfcheck.mjs';

test('discovery refuses a nonabsolute metadata address before requesting it', async () => {
  const url = 'https://trial.example/fixture/mcp';
  let requests = 0;
  const result = await runSelfCheck({ url, discoveryOnly: true, fetchImpl: async address => {
    requests++;
    if (address !== url) throw new TypeError('fixture must use absolute URLs');
    return new Response(null, {
      status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="/fixture/metadata"' }
    });
  } });
  assert.equal(requests, 1);
  assert.equal(result.results[1].detail, 'the resource metadata is not on the trial origin');
});

test('the standalone check saves a private client receipt before approval and keeps it after interruption', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-selfcheck-receipt-'));
  const receipts = path.join(home, 'selfcheck-receipts');
  const entered = new EventEmitter();
  const fixtureClient = 'fixture-client-id';
  let origin;
  const server = http.createServer((req, res) => {
    if (req.url === '/fixture/mcp') {
      res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${origin}/resource"` }).end();
      return;
    }
    const json = (code, value) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    const url = new URL(req.url, origin);
    if (url.pathname === '/resource') return json(200, { resource: origin + '/fixture/mcp', authorization_servers: [origin] });
    if (url.pathname === '/.well-known/oauth-authorization-server') return json(200, {
      issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
      registration_endpoint: origin + '/register', code_challenge_methods_supported: ['S256']
    });
    if (url.pathname === '/register') return json(201, { client_id: fixtureClient, token_endpoint_auth_method: 'none' });
    if (url.pathname === '/authorize') {
      entered.emit('authorize');
      return;
    }
    res.writeHead(404).end();
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const authority = `127.0.0.1:${server.address().port}`;
  origin = `http://${authority}`;
  fs.writeFileSync(path.join(home, 'resource-url'), origin + '/fixture/mcp', { mode: 0o600 });
  const waiting = once(entered, 'authorize', { signal: AbortSignal.timeout(5000) });
  const script = fileURLToPath(new URL('./dalan-try-selfcheck.mjs', import.meta.url));
  const child = spawn(process.execPath, [script, '--home', home], {
    env: { PATH: process.env.PATH }, stdio: 'ignore'
  });
  const stopped = once(child, 'close');
  try {
    await waiting;
    const names = fs.readdirSync(receipts);
    assert.equal(names.length, 1);
    const file = path.join(receipts, names[0]);
    assert.equal(fs.statSync(receipts).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    child.kill('SIGKILL');
    await stopped;
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 1, authority, client_id: fixtureClient });
  } finally {
    child.kill('SIGKILL');
    await stopped;
  }
});
