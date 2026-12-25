// W2a: a result belongs to the session that asked for it. The default return binding of a submit is the calling session
// (resume:<harness>:<session>), recorded whether or not wake is on. The wake gates still decide whether Dalan starts a turn.
// Real CLI against a stand-in bridge, real MCP tools, a real bridge for the receipt, and the real resume destination with the
// real wake gate and W2 gates for the "no process starts" proof.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import * as wake from '../src/wake.mjs';
import { createDestinations, parseDelivery } from '../src/destinations/index.mjs';
import { createW2Effects, migrateW2Effects, w2Gates } from '../src/w2-effects.mjs';
import { migrateW2Installation } from '../src/w2-installation.mjs';
import { migrateW2OwnerPolicy } from '../src/w2-owner-policy.mjs';
import { callTool, createRequesterWorkRoute, handleFrame } from '../src/mcp-stdio.mjs';
import { defaultPath, ownerReceiptFile } from '../src/paths.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'dalan-binding-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const fresh = name => { const dir = path.join(tmp, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
const claudeId = 'cde64b12-4828-4ac5-8b25-3464a8f9ae50';
const claudeRoute = `resume:claude:${claudeId}`;
// A session started at the Claude terminal: its transcript's first entrypoint is `cli`. Only such a session can be woken
// (W2cont-R2), so the default-binding fixtures name one; host-driven and unverifiable sessions are covered in wake-on-result-test.
const terminalConfig = (name, dir = fresh(name), entrypoint = 'cli', sessionId = claudeId) => {
  const proj = path.join(dir, 'projects', 'p'); fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, `${sessionId}.jsonl`), JSON.stringify({ type: 'user', entrypoint, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi' } }) + '\n');
  return dir;
};
// Record the calling session where the stand-in bridge's inspector reads, with a terminal transcript. In CI no claude
// process is an ancestor, so without this record currentSession() finds nothing and the route cannot stand (R8).
const recordCallingSession = (home, pid, name) =>
  wake.recordSession(defaultPath(home, '.local/share/dot-bridge'), { pid, sessionId: claudeId, configDir: terminalConfig(name) });
const terminalHome = name => { const home = fresh(name); terminalConfig(null, path.join(home, '.claude')); return home; };
// Hermetic: this test must pass inside a real agent session, so no session variable the code under test reads may leak
// in from the caller. That is every CLAUDE_*/CODEX_* variable (CLAUDE_CODE_SESSION_ID, CLAUDE_CONFIG_DIR, CODEX_THREAD_ID,
// CODEX_HOME), every DALAN_*/DOT_BRIDGE_* setting (DALAN_CONSUMER, DALAN_CALLER_HOME, DALAN_HOME, DALAN_WORKERS_FILE and
// their legacy aliases, read through src/env.mjs) and the other harness homes (T3CODE_HOME, COPILOT_HOME, XDG_*). Only the
// test-runner variables below pass through, and a variable a case sets explicitly in `extra` always wins.
const SESSION_VARS = ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONFIG_DIR', 'CODEX_THREAD_ID', 'CODEX_HOME', 'DALAN_CONSUMER',
  'DALAN_CALLER_HOME', 'DALAN_HOME', 'DALAN_WORKERS_FILE', 'T3CODE_HOME', 'COPILOT_HOME',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'npm_command'];
const SESSION_PREFIXES = ['CLAUDE_', 'CODEX_', 'DALAN_', 'DOT_BRIDGE_', 'DOT_ACP_', 'DOT_DEADMAN_'];
const TEST_VARS = new Set(['DALAN_TEST_UNIT_SUFFIX', 'DALAN_HOST_CHECK_UNIT_SUFFIX', 'DALAN_TEST_ROUTE_RECORDS_DIR']);
const isSessionVar = k => !TEST_VARS.has(k) && (SESSION_VARS.includes(k) || SESSION_PREFIXES.some(prefix => k.startsWith(prefix)));
// The in-process MCP cases read process.env directly, so clear the caller's session there too; each case then sets
// exactly the session it means to exercise.
for (const k of Object.keys(process.env)) if (isSessionVar(k)) delete process.env[k];
const scrub = (home, extra = {}) => {
  const e = { ...process.env, HOME: home, NO_COLOR: '1' };
  for (const k of Object.keys(e)) if (isSessionVar(k) && !(k in extra)) delete e[k];
  return Object.assign(e, extra);
};
const run = (args, home, extra = {}) => new Promise(resolve => {
  const child = spawn(process.execPath, ['bin/dalan.mjs', ...args], { cwd: repo, env: scrub(home, extra) });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
  child.on('close', code => resolve({ code, stdout, stderr })); child.stdin.end('');
});
const job = (id = `req_${randomUUID()}`) => ({ schema_version: 1, request_id: id, brief: 'binding fixture', inputs: [], expected_output: 'one result', execution_scope: 'read-only' });

test('hermetic: a poisoned agent-session environment reaches neither child processes nor this process', () => {
  const poison = { CLAUDE_CODE_SESSION_ID: '11111111-2222-4333-8444-555555555555', CLAUDE_CONFIG_DIR: '/poison/claude',
    CODEX_THREAD_ID: 'thr-poison', CODEX_HOME: '/poison/codex', DALAN_CONSUMER: 'owner-digest',
    DALAN_CALLER_HOME: '/poison/home', DALAN_HOME: '/poison/dalan', DOT_BRIDGE_HOME: '/poison/legacy',
    T3CODE_HOME: '/poison/t3', XDG_CONFIG_HOME: '/poison/xdg' };
  // A real agent session may have session variables set when this case runs, and restoring them after the poison
  // must not be read as a leak: the assertion below is that each variable is back to the caller's value (or still
  // absent), never that a restored caller variable is undefined. Simulate that caller here so the case covers it
  // everywhere, and put this process back exactly as found afterwards.
  const caller = { CLAUDE_CODE_SESSION_ID: 'caller-session', CODEX_THREAD_ID: 'caller-thread', DALAN_CONSUMER: 'caller-consumer' };
  const prior = Object.fromEntries([...SESSION_VARS, ...Object.keys(poison)].map(k => [k, process.env[k]]));
  const restore = saved => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  };
  try {
    Object.assign(process.env, caller);
    const saved = Object.fromEntries(Object.keys(poison).map(k => [k, process.env[k]]));
    try {
      Object.assign(process.env, poison);
      const child = scrub(fresh('hermetic'));
      for (const k of Object.keys(poison)) assert.equal(child[k], undefined, `${k} must not leak into a child`);
      assert.equal(scrub(fresh('hermetic-explicit'), { CLAUDE_CODE_SESSION_ID: claudeId }).CLAUDE_CODE_SESSION_ID, claudeId,
        'a session a case sets explicitly still stands');
    } finally {
      restore(saved);
    }
    for (const k of SESSION_VARS)
      assert.equal(process.env[k], k in caller ? caller[k] : prior[k], `${k} restored to the caller's value, not left poisoned`);
  } finally {
    restore(prior);
  }
});

// A stand-in bridge on the admin socket that keeps exactly what the CLI sends.
async function standIn(home) {
  const init = spawnSync(process.execPath, ['bin/dalan.mjs', 'init', '--worker', 'local', '--public-url', 'http://127.0.0.1:8799'], { cwd: repo, env: scrub(fresh('init'), { DALAN_HOME: home, DALAN_LOOPBACK: '1' }), encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const root = spawnSync(process.execPath, ['bin/dalan.mjs', 'paths', '--data-root'], { cwd: repo, env: scrub(fresh('paths'), { DALAN_HOME: home }), encoding: 'utf8' }).stdout.trim();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const seen = [], urls = [];
  const server = http.createServer((req, res) => {
    urls.push(req.url);
    let body = ''; req.on('data', b => { body += b; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/submit' || req.url === '/submit-preview') {
        const sent = JSON.parse(body); seen.push({ url: req.url, sent });
        return res.end(JSON.stringify(req.url === '/submit' ? { request_id: sent.assignment.request_id, status: 'queued', duplicate: false, execution: 'none' } : { verdict: 'accept', reasons: [], warnings: [] }));
      }
      res.statusCode = 404; res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise(resolve => server.listen(path.join(root, 'admin.sock'), resolve));
  return { root, seen, urls, close: () => new Promise(resolve => server.close(resolve)) };
}
const submitArgs = (...more) => ['submit', '--brief', 'Say hi.', '--worker', 'local', '--execution', 'none', ...more];

// ---- the rule, alone ----

test('the default binding is the session the consumer names, and every other case says why there is none', () => {
  const pick = wake.defaultReturnBinding;
  assert.deepEqual(pick({ consumer: `session:claude:${claudeId}` }), { route: claudeRoute });
  assert.deepEqual(pick({ consumer: 'session:codex:thr-xyz-9' }), { route: 'resume:codex:thr-xyz-9' });
  assert.deepEqual(pick({ consumer: 'session:claude:sess-abc-1' }), { route: null, reason: 'session_not_resumable' }, 'a Claude id must be a UUID');
  assert.deepEqual(pick({ consumer: 'owner-digest' }), { route: null, reason: 'consumer_not_a_session' });
  assert.deepEqual(pick({ consumer: 'steward' }), { route: null, reason: 'consumer_not_a_session' });
  assert.deepEqual(pick({ consumer: null }), { route: null, reason: 'no_calling_session' });
  assert.deepEqual(pick({ consumer: `session:claude:${claudeId}`, callerWaiting: true }), { route: null, reason: 'caller_is_waiting' });
  assert.deepEqual(pick({ consumer: `session:claude:${claudeId}`, w2Return: true }), { route: null, reason: 'w2_inbox_return' });
});

test('a resume route is quiet for admission when wake is off, or on and the session was recorded', () => {
  const dataDir = fresh('quiet-data');
  // The owner's switch as the bridge Store answers it (v3:463).
  let on = false;
  const quiet = (harness = 'claude', sessionId = claudeId) => wake.returnRouteIsQuiet({ wakeOn: h => on && h === 'claude', dataDir, harness, sessionId });
  assert.equal(quiet(), true, 'wake off: nothing can start a turn, so the route is inbox-only');
  on = true;
  assert.equal(quiet(), false, 'wake on and the session was never recorded here');
  wake.recordSession(dataDir, { pid: process.pid, sessionId: claudeId, configDir: terminalConfig('quiet-claude') });
  assert.equal(quiet(), true, 'wake on and recorded');
  assert.equal(quiet('codex', 'thr-1'), true, 'wake off for that harness');
});

// ---- bundled caller 1: the CLI ----

test('CLI submit: the calling session is the return binding unless the caller chose otherwise, and the bridge is told why when there is none', async () => {
  const home = fresh('cli'), b = await standIn(home);
  recordCallingSession(home, process.pid, 'cli-claude');
  try {
    const sent = async (more, extra) => {
      const before = b.seen.length;
      const out = await run(submitArgs(...more), terminalHome('real'), { DALAN_HOME: home, ...extra });
      assert.equal(out.code, 0, out.stderr);
      const { sent } = b.seen[before];
      return { delivery: sent.delivery, consumer: sent.consumer, reason: sent.return_binding_reason };
    };
    assert.deepEqual(await sent([], { CLAUDE_CODE_SESSION_ID: claudeId }), { delivery: claudeRoute, consumer: `session:claude:${claudeId}`, reason: undefined });
    // Changed expectation (W2cont R8): a Codex session has no inspector, so its route is inbox-only, not kept.
    assert.deepEqual(await sent([], { CODEX_THREAD_ID: 'thr-xyz-9' }), { delivery: 'none', consumer: 'session:codex:thr-xyz-9', reason: 'session_not_resumable' });
    assert.equal((await sent([], { CLAUDE_CODE_SESSION_ID: 'sess-abc-1' })).reason, 'session_not_resumable');
    assert.deepEqual(await sent(['--deliver', 'none'], { CLAUDE_CODE_SESSION_ID: claudeId }), { delivery: 'none', consumer: `session:claude:${claudeId}`, reason: 'caller_opted_out' });
    assert.deepEqual(await sent(['--deliver', 'none', '--caller-waiting'], { CLAUDE_CODE_SESSION_ID: claudeId }), { delivery: 'none', consumer: `session:claude:${claudeId}`, reason: 'caller_is_waiting' }, 'M-257: a waiting caller is not an opt-out');
    assert.deepEqual(await sent(['--consumer', 'owner-digest'], { CLAUDE_CODE_SESSION_ID: claudeId }), { delivery: 'none', consumer: 'owner-digest', reason: 'consumer_not_a_session' });
    assert.deepEqual(await sent(['--thread', 'thread-1234567890'], { CLAUDE_CODE_SESSION_ID: claudeId }), { delivery: 't3:thread-1234567890', consumer: 't3:thread-1234567890', reason: undefined }, 'a thread is an explicit destination');
    // Changed expectation (W2cont R8): an explicit route to an unrecorded/unverifiable session stays inbox-only.
    assert.deepEqual(await sent(['--deliver', 'resume:claude:6c936625-78c8-4f4a-885d-0691534db2e4'], { CLAUDE_CODE_SESSION_ID: claudeId }),
      { delivery: 'none', consumer: `session:claude:${claudeId}`, reason: 'session_not_resumable' }, 'an explicit unverifiable route is not kept');
    assert.equal((await sent(['--deliver', claudeRoute], { CLAUDE_CODE_SESSION_ID: claudeId })).delivery, claudeRoute, 'an explicit recorded terminal route is kept');
    assert.equal((await sent(['--caller-waiting'], { CLAUDE_CODE_SESSION_ID: claudeId })).reason, 'caller_is_waiting', 'a caller that reads the result in the same call is not woken for it later');
    assert.equal((await sent(['--caller-waiting'], { CLAUDE_CODE_SESSION_ID: claudeId })).delivery, 'none');
    // W2cont-R15: a dry-run retry previews the sealed disposition (native-followed none), not a fresh decision.
    const keptFile = path.join(fresh('kept'), 'job.json');
    fs.writeFileSync(keptFile, JSON.stringify(job('req_kept_dry_run_1')));
    const keptArgs = ['submit', '--file', keptFile, '--worker', 'local', '--execution', 'none', '--deliver', claudeRoute];
    let before = b.seen.length;
    const first = await run([...keptArgs, '--native-tasks'], terminalHome('kept-real'), { DALAN_HOME: home, CLAUDE_CODE_SESSION_ID: claudeId });
    assert.equal(first.code, 0, first.stderr);
    assert.equal(b.seen[before].sent.delivery, 'none');
    before = b.seen.length;
    const preview = await run([...keptArgs, '--dry-run'], terminalHome('kept-preview'), { DALAN_HOME: home, CLAUDE_CODE_SESSION_ID: claudeId });
    assert.equal(preview.code, 0, preview.stderr);
    assert.equal(b.seen[before].url, '/submit-preview');
    assert.equal(b.seen[before].sent.delivery, 'none', 'dry-run keeps the sealed none instead of previewing the terminal route');
    assert.equal(b.seen[before].sent.return_mode, 'native_followed');
    // No session and no --consumer: the sender reads it (owner-digest), and the return says why nothing is bound.
    assert.deepEqual(await sent([], {}), { delivery: 'none', consumer: 'owner-digest', reason: 'no_calling_session' });
  } finally { await b.close(); }
});

// ---- a helper outside T3 that offers continuing work ----

const offered = async (id, { decided = { route: 'none', mode: 'native_followed', reason: 'native_follower_exclusive' }, session = claudeId, work = [], ...args } = {}) => {
  let sent; const prior = process.env.CLAUDE_CODE_SESSION_ID;
  if (session) process.env.CLAUDE_CODE_SESSION_ID = session;
  try {
    const route = createRequesterWorkRoute({ credential: () => 'fixture owner', returnRoute: () => decided, call: async (url, { payload } = {}) => {
      if (url.startsWith('/subagent?')) return { subagent_id: new URL(url, 'http://fixture.invalid').searchParams.get('id'), work };
      if (url === '/submit') { sent = payload; return { request_id: payload.assignment.request_id, subagent_id: payload.subagent_id, status: 'queued', duplicate: false }; }
      return {};
    } });
    const out = await route('dalan_work_offer', { assignment: job(id), ...args });
    assert.equal(out.isError, undefined, JSON.stringify(out)); return sent;
  } finally { if (prior === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = prior; }
};

test('a helper\'s job that only the transcript follows names the session, which hears of it when it is resumed; every other one names the helper', async () => {
  const own = sent => `subagent:${sent.subagent_id}`, session = `session:claude:${claudeId}`;
  let sent = await offered('req_helper_followed_1'); assert.equal(sent.consumer, session); assert.equal(sent.return_mode, 'native_followed');
  sent = await offered('req_helper_inbox_1', { decided: { route: 'none', mode: 'inbox_only', reason: 'session_not_resumable' } }); assert.equal(sent.consumer, own(sent));
  sent = await offered('req_helper_opted_out', { decided: 'none', return_to: 'none' }); assert.equal(sent.consumer, own(sent));
  sent = await offered('req_helper_no_session', { session: null }); assert.equal(sent.consumer, own(sent));
  sent = await offered('req_helper_named', { consumer: 'steward' }); assert.equal(sent.consumer, 'steward');
  // The name is part of what a repeated offer is compared by, so one that was sent before this change keeps the helper's name.
  const id = 'req_helper_again_1', kept = extra => ({ work: [{ request_id: id, delivery_mode: 'none', return_mode: 'native_followed', ...extra }] });
  sent = await offered(id, kept({})); assert.equal(sent.consumer, own(sent), 'a bridge that does not say the name');
  sent = await offered(id, kept({ consumer: own(sent) })); assert.equal(sent.consumer, own(sent));
  sent = await offered(id, kept({ consumer: session })); assert.equal(sent.consumer, session);
});

test('the program that sent a helper\'s job reads its result as that helper; a terminal does not', async () => {
  const home = terminalHome('helper-reads'), b = await standIn(home), saved = { HOME: process.env.HOME, DALAN_HOME: process.env.DALAN_HOME };
  try {
    const mine = 'req_helper_reads_1', other = 'req_helper_reads_2', sent = await offered(mine);
    fs.mkdirSync(path.join(b.root, 'receipts'), { recursive: true, mode: 0o700 });
    for (const id of [mine, other]) fs.writeFileSync(ownerReceiptFile(path.join(b.root, 'receipts'), id), JSON.stringify({ request_id: id, token: 'fixture owner', body: '{}', delivery: 'none' }), { mode: 0o600 });
    process.env.HOME = home; process.env.DALAN_HOME = home;
    for (const id of [mine, other]) { await callTool('dalan_wait', { request_id: id, timeout_seconds: 1 }); await callTool('dalan_result', { request_id: id }); }
    await run(['get', mine], home, { DALAN_HOME: home });
    const readers = id => b.urls.filter(url => url.includes(id) && url.includes('reader=')).map(url => new URL(url, 'http://fixture.invalid').searchParams.get('reader').split(','));
    const helper = `subagent:${sent.subagent_id}`, [last, ...tools] = readers(mine).reverse();
    assert.ok(tools.length >= 2, JSON.stringify(b.urls)); assert.ok(tools.every(names => names.includes(helper)), JSON.stringify(tools));
    assert.ok(!last.includes(helper), 'dalan get in a terminal'); assert.ok(readers(other).length > 0 && readers(other).every(names => !names.some(name => name.startsWith('subagent:'))));
  } finally { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; await b.close(); }
});

// ---- bundled caller 2: MCP dalan_submit ----

test('MCP dalan_submit: the session is the default binding; return_to none stays an opt-out', async () => {
  const home = terminalHome('mcp'), b = await standIn(home);
  recordCallingSession(home, process.ppid, 'mcp-claude');
  const saved = Object.fromEntries(['HOME', 'DALAN_HOME', ...SESSION_VARS].map(k => [k, process.env[k]]));
  try {
    Object.assign(process.env, { HOME: home, DALAN_HOME: home, CLAUDE_CODE_SESSION_ID: claudeId });
    for (const k of SESSION_VARS) if (!['DALAN_HOME', 'CLAUDE_CODE_SESSION_ID'].includes(k)) delete process.env[k];
    const call = async args => {
      const before = b.seen.length;
      const out = await callTool('dalan_submit', { assignment: job(), worker: 'local', execution: 'none', ...args });
      assert.notEqual(out.isError, true, JSON.stringify(out).slice(0, 400));
      return b.seen[before].sent;
    };
    const plain = await call({});
    assert.equal(plain.delivery, claudeRoute);
    assert.equal(plain.consumer, `session:claude:${claudeId}`);
    const optOut = await call({ return_to: 'none' });
    assert.equal(optOut.delivery, 'none', 'an explicit opt-out stays none');
    assert.equal(optOut.return_binding_reason, 'caller_opted_out');
    // Changed expectation (W2cont R8): an explicit return_to to an unrecorded session stays inbox-only.
    const ghost = await call({ return_to: 'resume:claude:6c936625-78c8-4f4a-885d-0691534db2e4' });
    assert.equal(ghost.delivery, 'none'); assert.equal(ghost.return_binding_reason, 'session_not_resumable');
    assert.equal((await call({ return_to: claudeRoute })).delivery, claudeRoute, 'a recorded terminal return_to is kept');
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await b.close();
  }
});

// ---- bundled caller 3: MCP dalan_work_offer ----

test('MCP dalan_work_offer: the recorded session is bound with wake off; return_to none is an opt-out the bridge is told about', async t => {
  const home = fresh('offer-home'), saved = Object.fromEntries(['HOME', 'DALAN_HOME', ...SESSION_VARS].map(k => [k, process.env[k]]));
  Object.assign(process.env, { HOME: home, DALAN_HOME: home, CLAUDE_CODE_SESSION_ID: claudeId });
  for (const k of SESSION_VARS) if (!['DALAN_HOME', 'CLAUDE_CODE_SESSION_ID'].includes(k)) delete process.env[k];
  const mcp = await import('../src/mcp-stdio.mjs');
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const dataDir = defaultPath(home, '.local/share/dot-bridge');
  // The session lookup walks up from this process's parent (claudeAncestor), as a hook-recorded Claude process is. Record it
  // there, so the test does not depend on running under a real Claude Code process.
  wake.recordSession(dataDir, { pid: process.ppid, sessionId: claudeId, configDir: terminalConfig('offer-claude') });
  // Wake is off here: no bridge Store has the owner's switch on.
  const handle = 'sg_' + 'b'.repeat(43), second = 'sg_' + 'c'.repeat(43), owner = 'fixture-owner-token';
  const store = new Store(':memory:'); t.after(() => store.db.close());
  const bodies = [];
  const work = createRequesterWorkRoute({ credential: () => owner, returnRoute: returnTo => wake.callerWakeDecision({ returnTo, dataDir }), remember: () => {},
    call: async (route, o) => {
      if (route === '/status') return { owner_features: { continuing_subagents: 1, active_correction: 1 } };
      if (route.startsWith('/subagent?')) return store.subagentHistory(new URL('http://x' + route).searchParams.get('id'), o.token, 0);
      const p = o.payload; bodies.push(p);
      const scope = { id: p.subagent_id };
      const grant = store.checkSubagentSubmission(p.assignment.request_id, p.owner_token, scope, []);
      const r = store.submit(p.assignment, parseDelivery(p.delivery), null, p.owner_token, false, null, 'normal', null, p.assignment, null,
        grant?.binding?.target_worker ?? 'dot', null, 'none', null, null, p.command_key, null, null, null, null, null, null, null, undefined, scope, false, undefined, null, p.consumer ?? null, p.action ?? null, null, p.return_mode ? { mode: p.return_mode, route: p.return_route } : null);
      return { ...r, ...store.continuingAttribution(p.assignment.request_id) };
    } });
  const offer = (id, extra = {}, who = handle) => handleFrame({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dalan_work_offer', arguments: { subagent_id: who, worker: 'dot', assignment: { ...job(id), brief: 'Choose Cedar.' }, ...extra } } }, { requesterWork: work });
  const bound = (await offer('binding-offer-1')).result;
  assert.equal(bound.isError, undefined, JSON.stringify(bound).slice(0, 400));
  assert.equal(bodies[0].delivery, claudeRoute);
  assert.equal(store.get('binding-offer-1').delivery_mode, claudeRoute);
  const opted = (await offer('binding-offer-2', { return_to: 'none' }, second)).result;
  assert.equal(opted.isError, undefined, JSON.stringify(opted).slice(0, 400));
  assert.equal(bodies[1].delivery, 'none');
  assert.equal(bodies[1].return_binding_reason, 'caller_opted_out');
  // Retry-sealed (P2-4): even if the session now reads as host-followed, the same request keeps its sealed route.
  wake.recordSession(dataDir, { pid: process.ppid, sessionId: claudeId, configDir: terminalConfig('offer-sdk', undefined, 'sdk-cli') });
  const retry = (await offer('binding-offer-1')).result;
  assert.equal(retry.isError, undefined, JSON.stringify(bodies[2]));
  assert.equal(bodies[2].delivery, claudeRoute, 'a retry is not decided again');
  assert.equal(bodies[2].return_mode, undefined);
  // W2cont-R16b: a sealed inbox_only none retried with no return_to still says session_not_resumable.
  const third = 'sg_' + 'd'.repeat(43);
  const ghostOffer = (await offer('binding-offer-3', { return_to: 'resume:codex:thr-xyz-9' }, third)).result;
  assert.equal(ghostOffer.isError, undefined, JSON.stringify(bodies[3]));
  assert.equal(bodies[3].delivery, 'none');
  assert.equal(bodies[3].return_binding_reason, 'session_not_resumable');
  const ghostRetry = (await offer('binding-offer-3', {}, third)).result;
  assert.equal(ghostRetry.isError, undefined, JSON.stringify(bodies[4]));
  assert.equal(bodies[4].delivery, 'none', 'the sealed none stands');
  assert.equal(bodies[4].return_binding_reason, 'session_not_resumable', 'derived from the sealed inbox_only mode, not an opt-out');
});

// ---- the bridge's receipt ----

async function bridgeUp(name) {
  const home = fresh(name);
  const env = { ...scrub(home), DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_T3_DRY_RUN: '1', DALAN_HOST_CHECKS: '0' };
  const socket = path.join(home, '.local/share/dalan/admin.sock');
  const service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  await new Promise((resolve, reject) => {
    service.stdout.on('data', b => { output += b; if (output.includes('admin socket')) resolve(); });
    service.stderr.on('data', b => { errors += b; });
    service.on('exit', () => reject(new Error(`server exited early: ${errors}`)));
  });
  const call = (route, method = 'GET', payload) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socket, path: route, method, headers: { 'content-type': 'application/json' } }, res => {
      let text = ''; res.on('data', b => { text += b; }); res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject); req.end(payload === undefined ? undefined : JSON.stringify(payload));
  });
  const stop = () => new Promise(resolve => { service.once('exit', resolve); service.kill('SIGTERM'); setTimeout(() => service.kill('SIGKILL'), 3000).unref(); });
  return { home, call, stop, db: () => new Store(path.join(home, '.local/share/dalan/bridge.db')) };
}
const body = (assignment, extra = {}) => ({ assignment, owner_token: 'owner-x', delivery: 'none', execution: 'none', consumer: `session:claude:${claudeId}`, ...extra });

test('the bridge records the binding, answers where the result waits, and never answers a silent none', async () => {
  const bridge = await bridgeUp('receipt');
  try {
    const stored = id => { const s = bridge.db(); try { const r = s.get(id); return { delivery: r.delivery_mode, consumer: r.consumer }; } finally { s.db.close(); } };
    // The bound session is recorded where the bridge's resume inspector reads; the ghost below is not.
    wake.recordSession(path.join(bridge.home, '.local/share/dalan'), { pid: process.pid, sessionId: claudeId, configDir: terminalConfig('receipt-claude') });
    const bound = job();
    const a = await bridge.call('/submit', 'POST', body(bound, { delivery: claudeRoute }));
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.deepEqual(stored(bound.request_id), { delivery: claudeRoute, consumer: `session:claude:${claudeId}` }, 'recorded with wake off');
    assert.deepEqual(a.body.return_binding, { route: claudeRoute, result_waits: { inbox: true, consumer: `session:claude:${claudeId}` } });

    // W2cont-R8: a resume route for a session with no record here is not kept; the receipt says why at submit time.
    const ghost = '6c936625-78c8-4f4a-885d-0691534db2e4', unrecorded = job();
    // M-062: the downgraded route reaches nobody, so the session must wait to be admitted (reachability is on for sessions).
    const u = await bridge.call('/submit', 'POST', body(unrecorded, { delivery: `resume:claude:${ghost}`, consumer: `session:claude:${ghost}`, consumer_waits: true }));
    assert.equal(u.status, 200, JSON.stringify(u.body));
    assert.deepEqual(stored(unrecorded.request_id), { delivery: 'none', consumer: `session:claude:${ghost}` }, 'uninspectable route is not stored');
    assert.deepEqual(u.body.return_binding, { route: null, reason: 'session_not_resumable', result_waits: { inbox: true, consumer: `session:claude:${ghost}` } });
    const uDup = await bridge.call('/submit', 'POST', body(unrecorded, { delivery: `resume:claude:${ghost}`, consumer: `session:claude:${ghost}` }));
    assert.equal(uDup.body.duplicate, true, JSON.stringify(uDup.body));
    assert.equal(uDup.body.return_binding.reason, 'session_not_resumable', 'a retry of the downgraded submit agrees');

    // Server admission applies wakeRouteDecision to every resume route (P2-1): a recorded sdk-cli session is
    // native_followed, and a non-Claude route (no inspector) is inbox_only/session_not_resumable.
    const sdkId = '6c936625-78c8-4f4a-885d-0691534db2e4';
    wake.recordSession(path.join(bridge.home, '.local/share/dalan'), { pid: process.pid + 1, sessionId: sdkId, configDir: terminalConfig('receipt-sdk', undefined, 'sdk-cli', sdkId) });
    const sdk = job();
    const s = await bridge.call('/submit', 'POST', body(sdk, { delivery: `resume:claude:${sdkId}`, consumer: `session:claude:${sdkId}` }));
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(stored(sdk.request_id).delivery, 'none', 'a host-followed session is not stored as a wake route');
    assert.deepEqual(s.body.return_binding, { route: null, reason: 'native_follower_exclusive', result_waits: { inbox: true, consumer: `session:claude:${sdkId}` } });
    assert.equal(s.body.return_record?.mode, 'native_followed', 'the sealed disposition matches the clients');
    const codex = job();
    const cx = await bridge.call('/submit', 'POST', body(codex, { delivery: 'resume:codex:thr-xyz-9', consumer: 'session:codex:thr-xyz-9', consumer_waits: true }));
    assert.equal(cx.status, 200, JSON.stringify(cx.body));
    assert.equal(stored(codex.request_id).delivery, 'none', 'a harness with no inspector is inbox-only');
    assert.equal(cx.body.return_binding.reason, 'session_not_resumable');
    assert.equal(cx.body.return_record?.mode, 'inbox_only');
    // Retry-sealed (P2-4): recording the ghost as terminal afterwards does not flip the admitted job on retry.
    wake.recordSession(path.join(bridge.home, '.local/share/dalan'), { pid: process.pid + 2, sessionId: ghost, configDir: terminalConfig('receipt-ghost', undefined, 'cli', ghost) });
    const uRetry = await bridge.call('/submit', 'POST', body(unrecorded, { delivery: `resume:claude:${ghost}`, consumer: `session:claude:${ghost}` }));
    assert.equal(uRetry.body.duplicate, true, JSON.stringify(uRetry.body));
    assert.equal(stored(unrecorded.request_id).delivery, 'none', 'the sealed disposition stands on retry');
    assert.equal(uRetry.body.return_binding.reason, 'session_not_resumable');

    const absent = job();
    const b = await bridge.call('/submit', 'POST', body(absent, { return_binding_reason: 'no_calling_session', consumer: 'owner-digest' }));
    assert.equal(b.status, 200, JSON.stringify(b.body));
    assert.deepEqual(b.body.return_binding, { route: null, reason: 'no_calling_session', result_waits: { inbox: true, consumer: 'owner-digest' } });

    const opted = job();
    const c = await bridge.call('/submit', 'POST', body(opted, { caller_waiting: true }));
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.return_binding.route, null);
    assert.equal(c.body.return_binding.reason, 'caller_opted_out', 'a none that names no reason is the caller\'s own choice');

    const bad = await bridge.call('/submit', 'POST', body(job(), { return_binding_reason: 'because' }));
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    const dup = await bridge.call('/submit', 'POST', body(bound, { delivery: claudeRoute }));
    assert.equal(dup.body.duplicate, true);
    assert.equal(dup.body.return_binding.route, claudeRoute, 'a retry shows the stored binding');
  } finally { await bridge.stop(); }
});

// ---- binding with wake off or no policy is harmless ----

function effectLedger(gates) {
  const db = new DatabaseSync(':memory:');
  migrateW2Effects(db); migrateW2OwnerPolicy(db); migrateW2Installation(db);
  db.exec('CREATE TABLE continuing_subagent_jobs(subagent_id TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE)');
  const w2Effects = createW2Effects({ db, clock: () => 1000, wallClock: () => 1000, rootOf: id => id, readyOf: () => 1000, gates });
  const transaction = fn => { db.exec('BEGIN IMMEDIATE'); try { const out = fn(); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  return { db, w2Effects, transaction };
}
// The owner's switch is the master binding in the Store (v3:463); the per-binding parts are all live in this fixture.
const storeSwitchOn = db => db.prepare("SELECT enabled FROM w2_bindings WHERE owner_ref='owner' AND kind='continue' AND route='harness:claude'").get()?.enabled === 1;
const ALL_LIVE = Object.freeze({ host_receipt: () => ({ ok: true }), installation: () => ({ ok: true }), quiet_hours: () => ({ ok: true }), presence: () => ({ ok: true }), w24_receipt: () => ({ ok: true }) });
async function boundJob({ wakeOn, gates, kind = 't3', stored = { delivery_mode: claudeRoute, thread_id: null }, inspector = null }) {
  const home = '/fixture/bridge-home', effects = effectLedger(gates), calls = [], held = new Map();
  // Wake on binds the master route; the job below is submitted after it (v3:434).
  if (wakeOn) effects.w2Effects.bind({ owner: 'owner', kind: 'continue', route: 'harness:claude', enabled: true, maxUnitCost: 1 });
  const row = { request_id: 'request-bind', status: 'finished', created_at: new Date(1001).toISOString(), ...stored, environment_id: null, target_worker: 'w',
    parent_generation: JSON.stringify({ harness: 'claude', session_id: claudeId, bridge_home: home, offered_at: 1000 }), report: { outcome: 'completed', summary: 'done' } };
  const store = { get: () => row, paused: () => false, deliveryAttemptIsCurrent: () => true, db: effects.db, w2Effects: effects.w2Effects, transaction: effects.transaction,
    holdDelivery: (id, reason) => held.set(id, reason), quietDelivery: () => {}, heldDeliveries: () => [], retireHeld: () => {}, releaseHeld: () => false };
  const entries = new Set();
  const dest = await createDestinations({ store, ackLedger: { key: (...p) => JSON.stringify(p), has: k => entries.has(k), record: k => entries.add(k) },
    resumeBridgeHome: home, now: () => 1000, wakeGate: wake.createWakeGate({ wakeOn: harness => harness === 'claude' && storeSwitchOn(effects.db), parts: ALL_LIVE }),
    resumeCommands: { claude: ['/fixture/never-start', '{session_id}', '{prompt}', '{effect_id}'] },
    inspectResumeSession: async () => inspector ?? ({ state: 'active', harness: 'claude', sessionId: claudeId, bridgeHome: home, createdAt: 900, sessionClass: 'terminal', nativeFollower: false }),
    runResume: async args => { calls.push(args); return { state: 'delivered' }; } }).for(parseDelivery(`resume:claude:${claudeId}`));
  const out = await dest.send({ id: 'n-bind', request_id: 'request-bind', kind }, { started: { attempt_id: 'a' } });
  const effectRows = effects.db.prepare('SELECT state,reason FROM w2_effects').all().map(r => ({ ...r }));
  return { out, calls, held, effectRows };
}

test('a result bound to a session with wake off starts no process, raises no error and stays held for the inbox', async () => {
  const r = await boundJob({ wakeOn: false, gates: w2Gates });
  assert.equal(r.calls.length, 0, 'no harness process');
  assert.equal(r.out.state, 'pending');
  assert.match(r.held.get('n-bind'), /wake on result is off/);
  assert.deepEqual(r.effectRows, [], 'wake off is refused before any effect is reserved');
});

test('an inspector result with no session class never dispatches (W2cont-R13)', async () => {
  const home = '/fixture/bridge-home';
  const noClass = { state: 'active', harness: 'claude', sessionId: claudeId, bridgeHome: home, createdAt: 900 };
  const r = await boundJob({ wakeOn: true, gates: { check: () => null }, inspector: noClass });
  assert.equal(r.calls.length, 0, 'no class proof, no dispatch');
  const ok = await boundJob({ wakeOn: true, gates: { check: () => null } });
  assert.equal(ok.calls.length, 1, 'the terminal fixture does dispatch, so the harness can reach the runner');
});

test('a result bound to a session with wake on but no sealed owner policy ends as a typed inbox_only effect and starts no process', async () => {
  const r = await boundJob({ wakeOn: true, gates: w2Gates });
  assert.equal(r.calls.length, 0, 'no harness process');
  assert.deepEqual([r.out.state, r.out.reason], ['suppressed', 'inbox_only:policy_missing']);
  assert.equal(r.effectRows.length, 1);
  assert.match(`${r.effectRows[0].state} ${r.effectRows[0].reason}`, /inbox_only|suppressed|refused/);
});

test('the notification kind and row shape the Store writes for a session-bound job reach the wake gate, not a silent hold or suppression', async () => {
  const store = new Store(':memory:');
  let kind, stored;
  try {
    const id = 'req_bound_kind_1';
    store.submit(job(id), parseDelivery(claudeRoute), null, 'owner-x', false, null, 'normal', null, undefined, null, 'dot', null, 'none', null, null, null, null, null, null, null, null, null, null, undefined, undefined, false, undefined, null, `session:claude:${claudeId}`);
    kind = store.deliveryKind(id, 't3'); // the exact call both finish paths make for the result notification
    const got = store.get(id); // the row shape the destination reads: the route stays whole in delivery_mode
    stored = { delivery_mode: got.delivery_mode, thread_id: got.thread_id };
  } finally { store.db.close(); }
  const off = await boundJob({ wakeOn: false, gates: w2Gates, kind, stored });
  assert.equal(off.out.state, 'pending', JSON.stringify(off.out));
  assert.match(off.held.get('n-bind'), /wake on result is off/);
  const on = await boundJob({ wakeOn: true, gates: w2Gates, kind, stored });
  assert.deepEqual([on.out.state, on.out.reason], ['suppressed', 'inbox_only:policy_missing']);
  assert.equal(on.effectRows.length, 1, 'the typed refusal is recorded on the action ledger');
});

test('a finished result bound to a session is in the inbox for its consumer', () => {
  const store = new Store(':memory:');
  try {
    const id = 'req_bound_inbox_1', consumer = `session:claude:${claudeId}`;
    store.submit(job(id), parseDelivery(claudeRoute), null, 'owner-x', false, null, 'normal', null, undefined, null, 'dot', null, 'none', null, null, null, null, null, null, null, null, null, null, undefined, undefined, false, undefined, null, consumer);
    const t = new Date().toISOString();
    store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
    store.db.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at) VALUES(?,?,?,?)').run(id, 'dot', 'claim_b', t);
    store.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,'completed','s','r','report_b',?)").run(id, 'claim_b', t);
    assert.equal(store.get(id).delivery_mode, claudeRoute);
    const waiting = store.unreceiptedResults();
    assert.equal(waiting.session?.count, 1, JSON.stringify(waiting));
  } finally { store.db.close(); }
});
