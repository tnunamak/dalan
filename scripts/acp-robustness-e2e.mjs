#!/usr/bin/env node
// Real bridge, fake worker, raw ACP: concurrent children, bridge restart and interrupt/steer.
// The default cap is a queued-count preflight, not an atomic reservation or a claimed-work cap.
// A simultaneous burst may admit 10..20 before submissions become visible to other status reads.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { runInNewContext } from 'node:vm';
import { startAdapter } from './acp-client.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { explicitReadIntent, parseNativeFollow, Refusal, transient } from '../src/acp-bridge.mjs';
import { sendThroughDownload } from '../src/first-download.mjs';
import { safeRequesterAdvice, requesterErrorFields, nativeSelectionDisposition } from '../src/requester-advice.mjs';
import { isRequesterResultChecking } from '../src/requester-result-view.mjs';

// Simulate an uncertain submit without sockets or a live worker. A fresh
// controller gets only the durable pending record, like session/load.
{
  const source = readFileSync(new URL('../bin/dot-acp-agent.mjs', import.meta.url), 'utf8');
  const slice = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  // Use the entire runTurn block, ending at its next top-level declaration.
  const turnStart = source.indexOf('function currentTurn(');
  const next = source.indexOf('\nasync function ', source.indexOf('\n}', source.indexOf('async function runTurn(')) + 2);
  const exact = slice('const abortable =', '\n});') + '\n});\n' + slice('async function flushPatchObservations(', '\n// ---------------------------------------------------------------- the turn') +
    slice('function storedRepositoryContext(', '\nfunction admissionText(') + slice('const attachedAdmission =', '\nasync function resultText(') + source.slice(turnStart, next);
  const parsed = { brief: 'fixture brief', requestRoot: 'fixture_req', priority: 'normal', requirements: [] };
  const row = { status: 'queued', execution: 'none', assignment: { brief: parsed.brief, acp_brief_hash: 'fixture hash' } };
  const repositoryContext = 'Fixture requester repository context.';
  let saved, submits = 0, settleSubmit, committed = false;
  const dispatched = new Promise(resolve => { settleSubmit = resolve; });
  let returnSubmit;
  const response = new Promise(resolve => { returnSubmit = resolve; });
  const runTurn = runInNewContext(exact + '\nrunTurn', {
    Date, Buffer, MAX_ATTEMPTS: 2, MAX_EXPIRIES: 2, VALID_MS: 60000, SUBMIT_RETRIES: 0, SUBMIT_DEADLINE_MS: 100,
    IN_FLIGHT_CAP: 2, WORKER: 'fixture', CONFIGURED_WORKER: 'fixture', CONTINUE_PROMPT: 'continue', isContinuation: text => text.trim().replace(/\s+/g, ' ') === 'continue', parsePrompt: () => parsed,
    AbortSignal, Refusal, transient, sendThroughDownload, delay, sentByHeader: () => ({}), requesterErrorFields, nativeSelectionDisposition,
    explicitReadIntent, parseNativeFollow, sha256: () => 'fixture hash', withoutNote: value => value, attemptId: root => root,
    readRow: async () => committed ? row : null, readRowOrThrow: async () => row,
    bridgeRefusal: () => null, withExpectedWait: ack => ack,
    prepareAssignmentWithContext: async () => ({ assignment: { execution_scope: 'read-only', inputs: [] }, repositoryContext }),
    tokenFor: () => 'fixture', saveSession: session => { saved = JSON.parse(JSON.stringify(session.pending)); },
    call: async (route) => {
      if (route === '/status') return {};
      if (route === '/submit-preview') return { verdict: 'admissible' };
      assert.equal(route, '/submit');
      submits += 1; settleSubmit(); return response;
    },
    cancelPending: async () => null, waitLoop: async (_s, ctl) => ({ text: ctl.pending.rid }),
  });
  const ctl = { generation: 1, abort: new AbortController(), pending: null, observations: [], promptRequestId: 'old', cancelled: false };
  const s = { generation: 1, ctl, pending: null };
  const oldTurn = runTurn(s, ctl, parsed.brief, async () => {});
  await dispatched;
  ctl.cancelled = true; ctl.abort.abort(); s.ctl = null; // bounded cancel returned
  committed = true; returnSubmit({ status: 'queued' });
  await assert.rejects(oldTurn, error => error.requester_advice?.[0]?.code === 'owner_result_unconfirmed' || JSON.stringify(error).includes('owner_result_unconfirmed'), 'a send that the cancel cut off is never taken for a send that did not happen');
  assert.equal(saved?.rid, 'fixture_req', 'pending identity survives without the late response writer');
  assert.equal(saved.repositoryContext, repositoryContext, 'requester context survives the interrupted submit');
  const nextCtl = { generation: 2, abort: new AbortController(), pending: saved, observations: [], promptRequestId: 'new', cancelled: false };
  const nextSession = { generation: 2, ctl: nextCtl, pending: saved };
  const result = await runTurn(nextSession, nextCtl, 'continue', async () => {});
  assert.equal(result.text, 'fixture_req');
  assert.equal(submits, 1, 'resume attaches the same assignment without a second submit');
}

// Exercise the real wait loop with a fake bridge and a deterministic clock.
{
  const source = readFileSync(new URL('../bin/dot-acp-agent.mjs', import.meta.url), 'utf8');
  const from = source.indexOf('async function waitLoop(');
  const to = source.indexOf('// Progress stays on this child transcript.', from);
  for (const mode of ['stuck', 'recovered']) {
    let now = 0, attempts = 0;
    const thoughts = [];
    const conflict = Object.assign(new Error('fixture conflict'), { http_status: 409 });
    const waitLoop = runInNewContext(source.slice(from, to) + '\nwaitLoop', {
      Date: { now: () => now }, HEARTBEAT_MS: 5000, OUTAGE_MS: 1500,
      acp: { RequestError: class extends Error {} }, Refusal: class extends Error {},
      transient: () => false, safeRequesterAdvice, isRequesterResultChecking,
      call: async () => {
        attempts++;
        if (mode === 'recovered' && attempts === 2) return { status: 'finished' };
        if (attempts > 4) throw new Error('exceeded fixture wait budget');
        throw conflict;
      },
      sleep: async ms => { assert.equal(ms, 1000); now += ms; },
      refuse: (msg, data) => Object.assign(new Error(msg), data),
      readRowOrThrow: async () => ({}), relayProgress: async () => {},
      resultText: async () => 'done', trackBuild: () => {}, publishPending: () => {}, takeIn: async () => null,
    });
    const ctl = { cancelled: false, abort: new AbortController(), pending: { rid: 'fixture' } };
    const run = waitLoop({}, ctl, async (_kind, message) => { thoughts.push(message); });
    if (mode === 'stuck') {
      await assert.rejects(run, err => err.failure_type === 'transport_error' && /previous waiter still attached/.test(err.message));
      assert.equal(attempts, 3);
    } else {
      assert.equal((await run).text, 'done');
      assert.equal(attempts, 2);
    }
    assert.equal(thoughts.filter(msg => msg.includes('previous waiter still attached; retrying')).length, 1);
  }
}


// Oversized admin response: deterministic over-cap response is one attempt with a nonretryable
// diagnostic through the restart wrapper; an interrupted GET remains retryable.
{
  const { createServer } = await import('node:http');
  const { adminRequestThroughRestart, transient } = await import('../src/acp-bridge.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'dalan-acp-cap-'));
  const sock = join(dir, 'admin.sock');
  let attempts = 0, mode = 'oversized';
  const server = createServer((req, res) => {
    attempts += 1;
    if (mode === 'oversized') {
      res.writeHead(req.method === 'POST' ? 503 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ blob: 'x'.repeat(4096) }));
    } else if (attempts === 1) {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
      res.write('{"partial":');
      res.socket.destroy();
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    }
  });
  await new Promise(r => server.listen(sock, r));
  const prevStep = process.env.DOT_ACP_RESTART_RETRY_STEP_MS;
  process.env.DOT_ACP_RESTART_RETRY_STEP_MS = '10';
  try {
    await assert.rejects(
      adminRequestThroughRestart(sock, '/status', { maxResponseBytes: 1024 }),
      err => err.code === 'admin_response_too_large' && err.retryable === false && /too large/.test(err.message));
    assert.equal(attempts, 1, 'oversized GET is attempted exactly once');
    attempts = 0;
    await assert.rejects(
      adminRequestThroughRestart(sock, '/status', { method: 'POST', payload: { synthetic: true }, maxResponseBytes: 1024 }),
      err => {
        assert.equal(err.code, 'admin_response_too_large');
        assert.equal(err.http_status, 503);
        assert.equal(err.retryable, false);
        assert.match(err.message, /POST \/status/);
        assert.equal(transient(err), false, 'the requester must not retry an oversized 503');
        return true;
      });
    assert.equal(attempts, 1, 'oversized POST is attempted exactly once');
    mode = 'interrupted'; attempts = 0;
    assert.deepEqual(await adminRequestThroughRestart(sock, '/status', { maxResponseBytes: 1024 }), { ok: true });
    assert.equal(attempts, 2, 'interrupted GET is retried and then succeeds');
  } finally {
    if (prevStep === undefined) delete process.env.DOT_ACP_RESTART_RETRY_STEP_MS;
    else process.env.DOT_ACP_RESTART_RETRY_STEP_MS = prevStep;
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
  console.log('PASS oversized admin GET and POST: one attempt, nonretryable diagnostic; interrupted GET retries');
}

const repo = resolve(new URL('..', import.meta.url).pathname);
const home = await mkdtemp(join(tmpdir(), 'dalan-acp-robustness-'));
const socket = join(home, '.local/share/dot-bridge/admin.sock');
const stateDir = join(home, '.local/state/dot-bridge/acp');
const secretFile = join(home, '.config/dot-bridge/acp-secret');
const noGit = join(home, 'plain');
// Blank inherited adapter/bridge settings, including any live socket or state directory override.
const cleanEnv = Object.fromEntries(Object.keys(process.env).filter(k => /^(DOT_|OAUTH_)/.test(k)).map(k => [k, '']));
const env = { ...process.env, ...cleanEnv, HOME: home, DALAN_LEGACY_PROFILE: '1', XDG_CONFIG_HOME: join(home, '.config'),
  XDG_STATE_HOME: join(home, '.local/state'), DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1',
  DOT_BRIDGE_AUTH_MODE: '', DOT_BRIDGE_PORT: '0', PATH: `${join(home, 'bin')}:${process.env.PATH}`,
  NODE_ENV: 'test', DALAN_T3CODE_BIN: join(home, 'bin/t3code'), T3CODE_HOME: join(home, '.t3-unused') };
const adapters = [];
let service, serviceExited, serviceOutput = '', port, bridgeSecret;
const started = Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function within(promise, label, ms = 10000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out: ${label}\n${serviceOutput.slice(-2000)}`)), ms);
  })]); } finally { clearTimeout(timer); }
}
async function waitFor(test, label, ms = 10000) {
  const deadline = Date.now() + ms;
  do { if (await test()) return; await sleep(25); } while (Date.now() < deadline);
  throw new Error(`timed out: ${label}\n${serviceOutput.slice(-2000)}`);
}
function emergencyCleanup() {
  for (const a of adapters) a.kill('SIGKILL');
  service?.kill('SIGKILL');
}
process.once('exit', emergencyCleanup);
// Even a broken adapter or cleanup cannot leave this suite hanging indefinitely.
const watchdog = setTimeout(() => {
  console.error('FAIL ACP robustness exceeded 85 seconds');
  emergencyCleanup(); rmSync(home, { recursive: true, force: true }); process.exit(1);
}, 85000);

async function startBridge() {
  let ready = false;
  serviceOutput = '';
  service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  serviceExited = new Promise(r => service.once('exit', (code, signal) => r({ code, signal })));
  service.stdout.on('data', b => {
    serviceOutput += b;
    const match = /MCP listening on 127\.0\.0\.1:(\d+)/.exec(serviceOutput);
    if (match) { port = Number(match[1]); ready = true; }
  });
  service.stderr.on('data', b => { serviceOutput += b; });
  await waitFor(() => {
    assert.equal(service.exitCode, null, serviceOutput);
    return ready && existsSync(socket);
  }, 'bridge startup');
  bridgeSecret = (await readFile(join(home, '.config/dot-bridge/env'), 'utf8')).match(/BRIDGE_PATH_SECRET=(.+)/)[1];
}
async function stopBridge() {
  service.kill('SIGKILL');
  await within(serviceExited, 'bridge exit');
  service = null;
}
async function rpc(name, args) {
  const response = await fetch(`http://127.0.0.1:${port}/${bridgeSecret}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }),
  });
  assert.equal(response.status, 200, `${name}: HTTP error`);
  const body = await response.json();
  assert.ok(!body.error && !body.result?.isError, `${name}: ${JSON.stringify(body)}`);
  return JSON.parse(body.result.content[0].text);
}
function queueSequence(rid) {
  const db = new DatabaseSync(join(home, '.local/share/dot-bridge/bridge.db'), { readOnly: true });
  try { return db.prepare('SELECT service_sequence FROM assignments WHERE request_id=?').get(rid).service_sequence; } finally { db.close(); }
}
function rows(prefix = '') {
  const db = new DatabaseSync(join(home, '.local/share/dot-bridge/bridge.db'), { readOnly: true });
  try {
    return db.prepare('SELECT request_id,status,payload FROM assignments ORDER BY request_id').all()
      .filter(r => r.request_id.startsWith(prefix));
  } finally { db.close(); }
}
// Count active sessions separately from retained terminal receipts and ownership locks.
const stateFiles = async () => (await readdir(stateDir)).filter(f => f.endsWith('.json') && JSON.parse(readFileSync(join(stateDir,f),'utf8')).pending);
const stateFile = id => join(stateDir, `${id}.json`);
const frames = (a, id, type) => a.notifications.filter(n => n.sessionId === id && n.update.sessionUpdate === type);
// The closing 'decide:' line (asserted in acp-e2e) is stripped so these checks compare the worker's result.
const messages = (a, id) => frames(a, id, 'agent_message_chunk').filter(n => !/^(?:Work |requester_interrupted:)/.test(n.update.content.text)).map(n => n.update.content.text.replace(/\n\ndecide: (?:dalan|dot-worker) decide \S+ WORD  # WORD: accepted, applied, useful_no_change, useful_negative or not_useful/, ''));
const thoughts = (a, id) => frames(a, id, 'agent_thought_chunk').map(n => n.update.content.text).join('');
async function adapter(cap) {
  const a = startAdapter({ ...env, DOT_ACP_SOCKET: socket, DOT_ACP_SECRET_FILE: secretFile,
    DOT_ACP_STATE_DIR: stateDir, DOT_ACP_INFLIGHT_CAP: cap === undefined ? '' : String(cap),
    DOT_ACP_HEARTBEAT_MS: '250', DOT_ACP_RESTART_RETRY_MS: '0' }, noGit);
  adapters.push(a);
  // Keep session IDs for cross-talk assertions; the shared raw client's updates array drops them.
  a.notifications = [];
  createInterface({ input: a.child.stdout }).on('line', line => {
    try { const frame = JSON.parse(line); if (frame.method === 'session/update') a.notifications.push(frame.params); } catch {}
  });
  assert.equal((await within(a.init(), 'ACP initialize')).protocolVersion, 1);
  return a;
}
async function newSession(a) { return (await within(a.newSession(noGit), 'ACP session/new')).sessionId; }
function prompt(a, id, rid, brief) {
  const turn = { reply: null };
  turn.done = a.prompt(id, `[dot-decision:${rid}]\n${brief}`).then(reply => { turn.reply = reply; return reply; });
  return turn;
}
async function claim(rid) {
  const result = await rpc('claim', { request_id: rid, claimant: 'fake-worker-robustness' });
  assert.ok(result.claim_id, JSON.stringify(result)); return result.claim_id;
}
async function finish(rid, claimId, result) {
  await rpc('finish', { request_id: rid, claim_id: claimId, outcome: 'completed', summary: 'done', result });
}
async function closeAdapters(list) {
  for (const a of list) a.child.stdin.end();
  for (const a of list) {
    assert.deepEqual(await within(a.exited, 'adapter EOF exit'), { code: 0, signal: null });
    assert.deepEqual(a.errors, [], 'stdout contains only protocol frames');
  }
}

async function concurrency(processCount, cap) {
  const prefix = `dec_load_${processCount}_${cap ?? 'default'}_`;
  // Start all processes before any prompt; no sleeps between the 20 prompt writes.
  const pool = await Promise.all(Array.from({ length: processCount }, () => adapter(cap)));
  const children = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
    const a = pool[i % pool.length], id = await newSession(a);
    return { a, id, rid: `${prefix}${i}`, brief: `Distinct brief ${prefix}${i}`, result: `RESULT ${prefix}${i}` };
  }));
  assert.equal(new Set(children.map(c => c.id)).size, 20, 'unique ACP session IDs');
  for (const c of children) c.turn = prompt(c.a, c.id, c.rid, c.brief);
  await waitFor(() => {
    const queued = new Set(rows(prefix).map(r => r.request_id));
    return children.every(c => queued.has(c.rid) ? existsSync(stateFile(c.id)) : c.turn.reply !== null);
  }, 'all burst prompts admitted or refused');
  const queued = rows(prefix), admittedIds = new Set(queued.map(r => r.request_id));
  const admitted = children.filter(c => admittedIds.has(c.rid));
  const refused = children.filter(c => !admittedIds.has(c.rid));
  if (cap === 25) assert.equal(admitted.length, 20, 'cap 25 admits the entire burst');
  else {
    assert.equal(admitted.length, 10, `atomic admission cap (finding 7) admits exactly 10, got ${admitted.length}`);
    // Once the burst has settled, the default cap must reject further work, without queuing it.
    const extra = await newSession(pool[0]);
    const reply = await within(pool[0].prompt(extra, `[dot-decision:${prefix}overflow]\nAfter the burst`), 'queue refusal');
    assert.equal(reply.error?.code, -32000);
    assert.match(reply.error.message, /worker refused: worker (?:\S+ )?queue is full.*in-flight cap 10/);
    assert.equal(rows(prefix).length, admitted.length);
    assert.ok(!existsSync(stateFile(extra)));
  }
  const uncertain = [];
  for (const c of refused) {
    const error=c.turn.reply.error;
    assert.equal(error?.code, -32000);
    assert.deepEqual(messages(c.a, c.id), []);
    if(error.data?.request_certainty==='unconfirmed') {
      assert.equal(error.data.code,'owner_result_unconfirmed');
      assert.equal(error.data.action,'submit');
      const intent=JSON.parse(readFileSync(stateFile(c.id),'utf8')).pending;
      assert.equal(intent?.rid,c.rid,'uncertain submit retains the original request');
      assert.equal(intent.submission_pending,true);
      uncertain.push(c);
    } else {
      assert.match(error.message, /worker refused: worker (?:\S+ )?queue is full.*in-flight cap 10/);
      assert.ok(!existsSync(stateFile(c.id)));
    }
  }
  const activeForBatch=async()=> (await stateFiles()).filter(file=>children.some(c=>file===c.id+'.json')).sort();
  assert.deepEqual(await activeForBatch(),[...admitted,...uncertain].map(c=>c.id+'.json').sort(),
    'only queued work and unconfirmed original submits retain pending state');
  for (const c of admitted) {
    const row = queued.find(r => r.request_id === c.rid);
    assert.equal(row.status, 'queued');
    assert.equal(JSON.parse(row.payload).brief, c.brief);
    const saved = JSON.parse(readFileSync(stateFile(c.id), 'utf8'));
    assert.equal(saved.id, c.id); assert.equal(saved.pending.rid, c.rid);
    assert.equal(statSync(stateFile(c.id)).mode & 0o777, 0o600);
    assert.equal(c.turn.reply, null, 'admitted prompt still waiting');
  }
  // Finish out of order so result isolation cannot pass by depending on FIFO ordering. v3 W1.1 (line 104) grants the
  // oldest job of a kind first, so the worker claims in queue order, two at a time (its claim cap), and finishes each
  // pair newer first.
  const byQueue = admitted.toSorted((x, y) => queueSequence(x.rid) - queueSequence(y.rid));
  for (let i = 0; i < byQueue.length; i += 2) {
    const pair = byQueue.slice(i, i + 2), claimIds = [];
    for (const c of pair) claimIds.push(await claim(c.rid));
    for (let j = pair.length - 1; j >= 0; j--) await finish(pair[j].rid, claimIds[j], pair[j].result);
  }
  await within(Promise.all(children.map(c => c.turn.done)), 'burst results');
  for (const c of admitted) {
    assert.equal(c.turn.reply.result?.stopReason, 'end_turn');
    assert.deepEqual(messages(c.a, c.id), [c.result], 'one correct result for this session, no cross-talk');
  }
  assert.equal(rows(prefix).length, admitted.length, 'no duplicate assignments');
  assert.ok(rows(prefix).every(r => r.status === 'finished'));
  assert.deepEqual(await activeForBatch(), uncertain.map(c=>c.id+'.json').sort(), 'no admitted work remains pending after delivery');
  await closeAdapters(pool);
  console.log(`PASS concurrency: 20 sessions / ${processCount} processes, cap ${cap ?? 'default 10'}: ${admitted.length} admitted, ${refused.length} refused; isolated results and terminal retention`);
}

try {
  await mkdir(join(home, '.config/dot-bridge'), { recursive: true });
  await mkdir(join(home, 'bin')); await mkdir(noGit);
  await writeFile(join(home, '.config/dot-bridge/limits.json'), JSON.stringify({ main_thread_ids: ['00000000-0000-4000-8000-000000000001'], max_claimed_outer_assignments: 2 }), { mode: 0o600 });
  // Delivery is none; any accidental T3 invocation stays inside the fixture PATH.
  await writeFile(join(home, 'bin/t3code'), '#!/bin/sh\necho "unexpected T3 invocation" >&2\nexit 1\n', { mode: 0o755 });
  await startBridge();
  for (const cap of [undefined, 25]) for (const processes of [1, 20]) await concurrency(processes, cap);

  const a = await adapter(), id = await newSession(a), rid = 'dec_outage_queued_01';
  const turn = prompt(a, id, rid, 'Survive a bridge restart');
  await waitFor(() => thoughts(a, id).includes('worker queued'), 'queued heartbeat before outage');
  const before = rows(), savedState = readFileSync(stateFile(id), 'utf8');
  await stopBridge();
  const downAt = Date.now();
  await waitFor(() => thoughts(a, id).includes('bridge unreachable'), 'outage heartbeat');
  await sleep(Math.max(0, 5100 - (Date.now() - downAt)));
  assert.equal(turn.reply, null, 'prompt must keep waiting throughout the five-second outage');
  assert.deepEqual(messages(a, id), []);
  assert.equal(readFileSync(stateFile(id), 'utf8'), savedState, 'outage preserves pending assignment');
  await startBridge();
  assert.deepEqual(rows(), before, 'restart preserves the same database rows');
  await finish(rid, await claim(rid), 'RECOVERED RESULT');
  assert.equal((await within(turn.done, 'result after bridge restart')).result?.stopReason, 'end_turn');
  assert.deepEqual(messages(a, id), ['RECOVERED RESULT']);
  assert.equal(rows().length, before.length, 'outage never resubmits');
  assert.equal(JSON.parse(readFileSync(stateFile(id),'utf8')).pending,null,'completed work keeps its terminal receipt');
  console.log('PASS outage: queued prompt waits through 5 seconds down, then delivers once from the same assignment');

  const offlineId = await newSession(a), offlineRid = 'dec_outage_submit_01';
  const beforeOffline = rows();
  await stopBridge();
  const offlineAt = Date.now();
  const offline = await within(a.prompt(offlineId, `[dot-decision:${offlineRid}]\nSubmit while bridge is down`), 'offline submit error', 5000);
  assert.equal(offline.error?.code, -32000);
  assert.match(offline.error.message, /worker adapter error:.*(?:ECONNREFUSED|ENOENT)/);
  assert.ok(Date.now() - offlineAt < 5000, 'offline submit fails promptly');
  assert.deepEqual(messages(a, offlineId), []);
  assert.ok(!existsSync(stateFile(offlineId)));
  await startBridge();
  assert.deepEqual(rows(), beforeOffline, 'failed submit leaves no queued assignment');
  console.log('PASS outage at submit: clear error within 5 seconds, no assignment or session state left behind');

  const steerId = await newSession(a), steerRid = 'dec_steer_claimed_01';
  const first = prompt(a, steerId, steerRid, 'Original immutable brief');
  await waitFor(() => rows(steerRid)[0]?.status === 'queued' && existsSync(stateFile(steerId)), 'steer assignment queued');
  await claim(steerRid);
  const beforeSteer = rows().length;
  a.cancel(steerId);
  assert.equal((await within(first.done, 'cancel claimed turn', 9000)).result?.stopReason, 'cancelled');
  await waitFor(() => rows(steerRid)[0].status === 'cancelled', 'bridge applies the scheduled withdrawal');
  assert.deepEqual(messages(a, steerId), [], 'cancelled turn delivers no result');
  assert.match(frames(a,steerId,'agent_message_chunk').map(n=>n.update.content.text).join(''),/requester_interrupted: true; worker_state: withdrawal_scheduled/);
  assert.equal(rows().length,beforeSteer,'cancel creates no second assignment');
  await waitFor(() => {
    const state=JSON.parse(readFileSync(stateFile(steerId),'utf8'));
    return state.pending===null&&state.cancelledRid===steerRid;
  },'the adapter retains a terminal withdrawal receipt');
  await closeAdapters([a]);
  console.log('PASS claimed cancel revokes authority and reports requester and compute separately');
  console.log(`ACP robustness completed in ${((Date.now() - started) / 1000).toFixed(1)} s`);
} finally {
  emergencyCleanup();
  await Promise.all(adapters.map(a => a.exited));
  if (service) await serviceExited;
  await rm(home, { recursive: true, force: true });
  clearTimeout(watchdog); process.removeListener('exit', emergencyCleanup);
}
