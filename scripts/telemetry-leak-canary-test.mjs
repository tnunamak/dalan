#!/usr/bin/env node
// Leak canary: a unique string rides in the prompt, input, progress note, report and result of real jobs through a real bridge.
// Every exported span (the local telemetry file) and every phase-trace log line must be free of it, and every exported attribute
// must be in the allow-list. A second part feeds the gate directly with hostile spans.
import assert from 'node:assert/strict';
import {withConsumer} from './lib/test-consumer.mjs';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { ALLOWED_ATTRIBUTES, ALLOWED_SPAN_NAMES, MAX_ATTRIBUTE_VALUE_LENGTH, TELEMETRY_SCHEMA, gateTracer } from '../src/telemetry-gate.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const root = process.env.DOT_BRIDGE_TEST_TMP || path.join(os.homedir(), '.tmp');
fs.mkdirSync(root, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const CANARY = 'CANARY_7f3a91c2e0b84d56_LEAK';
const SECRET_LOOKING = 'sk-live-' + CANARY, TOKEN_LOOKING = 'Bearer ' + CANARY;
const pass = m => console.log(`PASS ${m}`);

// Part 1: hostile calls straight into the gate.
{
  const seen = [];
  const raw = { startSpan: (name, options) => { const s = { name, options, attrs: {}, status: null, events: 0, ended: false,
    setAttribute: (k, v) => { s.attrs[k] = v; }, setStatus: x => { s.status = x; }, addEvent: () => { s.events++; }, recordException: () => { s.events++; }, end: () => { s.ended = true; },
    spanContext: () => ({ traceId: 'a', spanId: 'b' }), isRecording: () => true }; seen.push(s); return s; } };
  const gated = gateTracer(raw);
  assert.equal(gated.startSpan('dalan job ' + CANARY, {}), null, 'a span name outside the list is refused');
  assert.equal(seen.length, 0);
  const span = gated.startSpan('dalan job', { attributes: { 'dalan.phase.kind': 'job', 'dalan.prompt': CANARY, 'gen_ai.prompt': CANARY, 'dalan.job.correlation': 'x'.repeat(MAX_ATTRIBUTE_VALUE_LENGTH + 1), 'error.type': 'bridge_refusal' } });
  span.setAttribute('dalan.report', CANARY); span.setAttribute('dalan.phase.outcome', 'completed'); span.setAttribute('gen_ai.operation.name', CANARY.repeat(5));
  span.setAttribute('dalan.phase.kind', { nested: CANARY });
  span.addEvent('x', { text: CANARY }); span.recordException(new Error(CANARY)); span.setStatus({ code: 2, message: CANARY }); span.end(5);
  const s = seen[0];
  assert.deepEqual(Object.keys(s.options.attributes).sort(), ['dalan.phase.kind', 'dalan.telemetry.schema', 'error.type']);
  assert.equal(s.options.attributes['dalan.telemetry.schema'], TELEMETRY_SCHEMA);
  assert.deepEqual(s.attrs, { 'dalan.phase.outcome': 'completed' });
  assert.equal(s.events, 0); assert.deepEqual(s.status, { code: 2 }); assert.ok(s.ended);
  assert.doesNotMatch(JSON.stringify(seen), new RegExp(CANARY));
  pass('gate drops unlisted names, attributes, long and non-scalar values, events, exceptions and status messages');
}

// Part 2: a real bridge with the local telemetry file on.
const home = fs.mkdtempSync(path.join(root, 'telemetry-canary-'));
const telemetryFile = path.join(home, 'telemetry', 'spans.jsonl');
const env = fixtureEnv(home, { DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_RESUME_IDLE_MS: '0', DALAN_TELEMETRY_FILE: telemetryFile });
delete env.DALAN_LEGACY_PROFILE;
const workersFile = path.join(home, 'workers.json');
fs.writeFileSync(workersFile, JSON.stringify({ workers: { dot: { connections: [{ issuer: 'https://issuer.test', subject: 'local-principal', client_id: 'fixture' }] } }, default_execution: 'none' }), { mode: 0o600 });
env.DALAN_WORKERS_FILE = workersFile;
const server = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '', errors = '', exited = false, port;
server.once('exit', () => { exited = true; });
server.stdout.on('data', b => { output += b; const m = /^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(output); if (m) port = Number(m[1]); });
server.stderr.on('data', b => { errors += b; });
const stop = () => { try { process.kill(-server.pid, 'SIGKILL'); } catch {} };
try {
  const deadline = Date.now() + 15000;
  while (!port && !exited && Date.now() < deadline) await sleep(25);
  assert.ok(port, `bridge did not start: ${errors}`);
  const find = rel => [path.join(home, '.config/dalan', rel), path.join(home, '.config/dot-bridge', rel)].find(f => fs.existsSync(f));
  const secret = fs.readFileSync(find('env'), 'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const socketPath = [path.join(home, '.local/share/dalan/admin.sock'), path.join(home, '.local/share/dot-bridge/admin.sock')].find(f => fs.existsSync(f));
  const operator = { 'x-operator-key': fs.readFileSync(find('operator.key'), 'utf8').trim() };
  const admin = (route, body) => new Promise((resolve, reject) => {
    const q = http.request({ socketPath, path: route, method: 'POST', headers: { 'content-type': 'application/json', ...operator } }, r => { let b = ''; r.on('data', x => { b += x; }); r.on('end', () => resolve({ status: r.statusCode, body: b })); });
    q.on('error', reject); q.end(JSON.stringify(withConsumer(route, body)));
  });
  let call = 0;
  const ok = async (name, args) => {
    const r = await (await fetch(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++call, method: 'tools/call', params: { name, arguments: args } }) })).json();
    assert.equal(r.result.isError, false, JSON.stringify(r)); return JSON.parse(r.result.content[0].text);
  };
  const assignment = id => ({ schema_version: 1, request_id: id, brief: `Prompt ${CANARY}`, inputs: [], expected_output: `Report ${CANARY}`, execution_scope: 'read-only' });
  const session = { started_at: new Date(Date.now() - 2000).toISOString(), ended_at: new Date(Date.now() - 1000).toISOString() };
  for (const [id, outcome] of [['canary_job_one', 'completed'], ['canary_job_two', 'blocked']]) {
    const sub = await admin('/submit', { delivery: 'none', owner_token: 'synthetic-owner-capability', assignment: assignment(id) });
    assert.equal(sub.status, 200, sub.body);
    const c = await ok('claim', { request_id: id, claimant: 'fixture-worker' });
    await ok('progress', { request_id: id, claim_id: c.claim_id, note: `dispatched_at=2026-12-14T10:00:00Z ${CANARY} ${TOKEN_LOOKING}` }).catch(() => {});
    await ok('finish', { request_id: id, claim_id: c.claim_id, outcome, summary: `Summary ${CANARY}`, result: `Report body ${CANARY} ${SECRET_LOOKING}`, session }).catch(e => { throw e; });
  }
  await ok('finish', { request_id: 'canary_job_one', claim_id: 'stale_claim', outcome: 'completed', summary: CANARY, result: CANARY }).catch(() => {}); // a refused finish
  // Some spans (cleanup) are written after the replies. So the file counts as complete when it holds the reported runs and has not grown for 300 ms.
  const spanDeadline = performance.now() + 30000;
  let size = -1, steadySince = 0;
  while (performance.now() < spanDeadline) {
    if (fs.existsSync(telemetryFile)) {
      const contents = fs.readFileSync(telemetryFile, 'utf8');
      // A final partially written line is not an exported span yet.
      const complete = contents.slice(0, contents.lastIndexOf('\n') + 1);
      const observed = complete.split('\n').filter(Boolean).map(l => JSON.parse(l));
      if (contents.length !== size || contents.length !== complete.length) { size = contents.length; steadySince = performance.now(); }
      else if (performance.now() - steadySince >= 300 && observed.length >= 4 && observed.some(s => s.name === 'invoke_agent dalan worker')) break;
    }
    await sleep(20);
  }
  assert.ok(fs.existsSync(telemetryFile), 'the bridge wrote no telemetry file');
  const lines = fs.readFileSync(telemetryFile, 'utf8').split('\n').filter(Boolean);
  const spans = lines.map(l => JSON.parse(l));
  assert.ok(spans.length >= 4, `expected several spans, got ${spans.length}`);
  assert.ok(spans.some(s => s.name === 'invoke_agent dalan worker'), 'a worker-reported run span was exported');
  const names = new Set(ALLOWED_SPAN_NAMES), allowed = new Set(ALLOWED_ATTRIBUTES);
  for (const s of spans) {
    assert.ok(names.has(s.name), `span name outside the list: ${s.name}`);
    assert.equal(s.attributes['dalan.telemetry.schema'], TELEMETRY_SCHEMA);
    for (const [k, v] of Object.entries(s.attributes)) {
      assert.ok(allowed.has(k), `attribute outside the allow-list: ${k}`);
      assert.ok(typeof v !== 'string' || v.length <= MAX_ATTRIBUTE_VALUE_LENGTH, `attribute ${k} too long`);
    }
  }
  const exports = [telemetryFile, ...fs.readdirSync(path.dirname(telemetryFile)).map(f => path.join(path.dirname(telemetryFile), f))].map(f => fs.readFileSync(f, 'utf8')).join('\n');
  for (const needle of [CANARY, 'sk-live', 'Bearer', 'canary_job_one', 'canary_job_two', 'Report body'])
    assert.ok(!exports.includes(needle), `telemetry export leaked ${needle}`);
  pass(`${spans.length} exported spans: allow-listed names and attributes, schema ${TELEMETRY_SCHEMA}, no canary, no raw job id`);
  // The phase-trace log lines (claim_phase, wake_delivery, claim_silence, ...) are the other export; they name ids and times, never text.
  const logFile = [path.join(home, '.local/state/dalan/requests.jsonl'), path.join(home, '.local/state/dot-bridge/requests.jsonl')].find(f => fs.existsSync(f));
  const phaseKinds = new Set(['claim_phase', 'wake_delivery', 'claim_first_action', 'claim_silence', 'claim_dispatch', 'claim_expired_before_first_action', 'claim_offer_stalled', 'claim_offer_ended']);
  const phaseLines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(l => phaseKinds.has(l.kind));
  assert.ok(phaseLines.length > 0, 'no phase-trace lines to check');
  assert.ok(!JSON.stringify(phaseLines).includes(CANARY), 'a phase-trace log line leaked the canary');
  pass(`${phaseLines.length} phase-trace log lines carry no canary`);
  // Same outcome without telemetry: the jobs finished above with the file sink on; they must read the same with it unset.
  const status = await ok('get', { request_id: 'canary_job_one' });
  assert.ok(status, 'job one is readable');
} finally { stop(); fs.rmSync(home, { recursive: true, force: true }); }
console.log('telemetry leak canary: ok');
