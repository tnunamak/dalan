#!/usr/bin/env node
// A client built for another job format version learns which versions this bridge accepts, and is refused with a typed code.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { main, createRequesterWorkRoute } from '../src/mcp-stdio.mjs';
import { SUPPORTED_ASSIGNMENT_VERSIONS, DALAN_VERSION, assignmentVersionRefusal } from '../src/contract-versions.mjs';
import { stopChild } from '../src/test-support/process.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
assert.deepEqual([...SUPPORTED_ASSIGNMENT_VERSIONS], [1, 2]);
assert.equal(DALAN_VERSION, pkg.version);
const newer = assignmentVersionRefusal(3), older = assignmentVersionRefusal(0), odd = assignmentVersionRefusal('<script>');
assert.match(newer.fix, /dalan service update/);
assert.match(older.fix, /^Send schema_version 2\./);
assert.equal(odd.sent_version, null, 'a hostile value is never echoed');
assert(!JSON.stringify(odd).includes('script'));

const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'dalan-version-'));
const env = { ...process.env, HOME: home, DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_T3_DRY_RUN: '1', DALAN_HOST_CHECKS: '0' };
const socket = path.join(home, '.local/share/dalan/admin.sock');
const job = (schema_version, id = `req_${randomUUID()}`) => ({ schema_version, request_id: id, brief: 'Format version fixture', inputs: [], expected_output: 'one result', execution_scope: 'read-only' });
function admin(route, method, payload) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socket, path: route, method, headers: { 'content-type': 'application/json' } }, res => {
      let text = ''; res.on('data', b => text += b); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    }); req.on('error', reject); req.end(payload === undefined ? undefined : JSON.stringify(withConsumer(route, payload)));
  });
}
const submit = assignment => admin('/submit', 'POST', { assignment, owner_token: 'fixture-version-owner', delivery: 'none', execution: 'none' });
let service;
try {
  service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  await new Promise((resolve, reject) => {
    service.stdout.on('data', b => { output += b; if (output.includes('admin socket')) resolve(); });
    service.stderr.on('data', b => errors += b);
    service.on('exit', () => reject(new Error(`server exited early: ${errors}`)));
  });

  // Discovery before submitting.
  const status = await admin('/status', 'GET');
  assert.equal(status.status, 200);
  assert.deepEqual(status.body.supported_assignment_versions, [1, 2]);
  assert.equal(status.body.version, pkg.version);

  // The submit route: unsupported versions get one typed refusal and nothing is stored.
  for (const [sent, expected] of [[3, 3], [0, 0], [99, 99], ['1', null], [undefined, null]]) {
    const reply = await submit(job(sent));
    assert.equal(reply.status, 400, JSON.stringify(reply.body));
    assert.equal(reply.body.code, 'assignment_version_unsupported');
    assert.deepEqual(reply.body.supported_versions, [1, 2]);
    assert.equal(reply.body.sent_version, expected);
    assert.equal(reply.body.dalan_version, pkg.version);
    assert.equal(reply.body.request_certainty, 'declined');
    assert.match(reply.body.fix, expected > 2 ? /dalan service update/ : /^Send schema_version 2\./);
  }
  const ok = await submit(job(1));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.status, 'queued');

  // Other field mistakes keep the generic message.
  const missing = await submit({ ...job(1), brief: '' });
  assert.equal(missing.status, 400);
  assert.notEqual(missing.body.code, 'assignment_version_unsupported');

  // The requester MCP tool refuses before anything leaves the client.
  let sent = 0;
  const route = createRequesterWorkRoute({ credential: () => { sent++; return 'inert owner'; }, capture: () => { sent++; }, call: async () => { sent++; return {}; } });
  const stdio = async messages => {
    const out = [];
    await main({ input: Readable.from(messages.map(x => Buffer.from(JSON.stringify(x) + '\n'))), output: { write(text) { out.push(JSON.parse(text)); } }, requesterWork: route, env: { DALAN_TOOLS: 'full' } });
    return out.sort((a, b) => a.id - b.id); // two calls run side by side
  };
  const offer = (id, version) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'dalan_work_offer', arguments: { assignment: job(version, 'fixture-version-offer') } } });
  const replies = await stdio([offer(1, 3), offer(2, 0)]);
  for (const [reply, expected] of [[replies[0], 3], [replies[1], 0]]) {
    const body = reply.result.structuredContent;
    assert.equal(reply.result.isError, true);
    assert.equal(body.code, 'assignment_version_unsupported');
    assert.deepEqual(body.supported_versions, [1, 2]);
    assert.equal(body.sent_version, expected);
    assert.equal(body.dalan_version, pkg.version);
    assert.equal(body.request_certainty, 'not_sent');
    assert.match(`${body.error} ${body.fix}`, expected > 2 ? /dalan service update/ : /Send schema_version 2/);
  }
  assert.equal(sent, 0, 'no credential read and no request sent');
  const accepted = await stdio([offer(3, 1)]);
  assert.notEqual(accepted[0].result.structuredContent?.code, 'assignment_version_unsupported');

  const tools = (await stdio([{ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }]))[0].result.tools;
  const offerTool = tools.find(tool => tool.name === 'dalan_work_offer');
  assert.deepEqual(offerTool.inputSchema.properties.assignment.properties.schema_version.enum, [1, 2]);
  console.log('assignment-version-test ok');
} finally {
  if (service) await stopChild(service, { signal: 'SIGTERM' });
  fs.rmSync(home, { recursive: true, force: true });
}
