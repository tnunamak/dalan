#!/usr/bin/env node
// The linked successor (next_job on finish, or a grant on poll) is offered only when the worker's route is qualified for
// the job's caller route. Each caller pairing qualifies on its own receipts: a pairing qualified for one caller gives that
// caller's jobs a successor and another caller of the same worker none. A worker without the successor claims the
// next job the ordinary way. Unit cases run the receipt checks; bridge cases run a real server over HTTP.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { withConsumer } from './lib/test-consumer.mjs';
import { defaultPath } from '../src/paths.mjs';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { writeRouteRecords } from '../src/test-support/route-records-fixture.mjs';
import { loadRouteRecords, pairingQualified } from '../qualification/route-records.mjs';
import { createSuccessorGate } from '../src/successor-gate.mjs';
import { entryRouteHeader } from '../src/requester-route.mjs';
import { readOrCreateSecret } from '../src/owner-capability.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const root = process.env.DOT_BRIDGE_TEST_TMP || path.join(os.homedir(), '.tmp');
fs.mkdirSync(root, { recursive: true });
const assignment = request_id => ({ schema_version: 1, request_id, brief: `Synthetic fixture ${request_id}`, inputs: [], expected_output: 'One line', execution_scope: 'read-only' });
const pass = message => console.log(`PASS ${message}`);
const TERMINAL = 'claude-code-terminal', CODEX = 'codex-lane';
const scratch = fs.mkdtempSync(path.join(root, 'successor-gate-'));
const recordsDir = (name, opts) => writeRouteRecords(path.join(scratch, name), opts);
const dirUrl = dir => new URL(`file://${dir}/`);

// ---- receipt checks, per pairing -----------------------------------------------------------------------------
{
  const committed = loadRouteRecords();
  for (const r of committed.filter(r => r.route.role === 'worker'))
    for (const caller of [TERMINAL, CODEX]) assert.equal(pairingQualified(r, caller).qualified, false, 'committed records qualify no pairing');
  const dots = loadRouteRecords(dirUrl(recordsDir('terminal-only', { callers: [TERMINAL] }))).find(r => r.route.route_id === 'chatgpt-dots');
  assert.equal(pairingQualified(dots, TERMINAL).qualified, true);
  assert.equal(pairingQualified(dots, CODEX).qualified, false, 'the other caller has no receipts');
  assert.equal(pairingQualified(dots, 'no-such-route').qualified, false);
  const without = scenario => ({ ...dots, receipts: dots.receipts.filter(r => r.scenario !== scenario) });
  assert.match(pairingQualified(without('restart_recovery'), TERMINAL).reasons.join(), /no live receipt for restart_recovery paired with claude-code-terminal/);
  const failing = { ...dots, receipts: [...dots.receipts, { ...dots.receipts[0], receipt_id: 'fx-fail', paired_route: CODEX, outcome: 'failed', work_id: 'fx_other' }] };
  assert.equal(pairingQualified(failing, TERMINAL).qualified, true, 'a failing receipt for another caller does not disqualify this pairing');
  assert.equal(pairingQualified({ ...failing, receipts: failing.receipts.map(r => ({ ...r, paired_route: TERMINAL })) }, TERMINAL).qualified, false, 'a failing live receipt for this caller disqualifies it');
  const fixtureIssued = { ...dots, receipts: dots.receipts.map(r => ({ ...r, issuer: 'fixture-writer' })) };
  assert.equal(pairingQualified(fixtureIssued, TERMINAL).qualified, false, 'fixture evidence earns nothing');
  // Dots claims activation: packet receipts alone do not qualify its pairing,; a poll-only worker needs none.
  const packetOnly = { ...dots, receipts: dots.receipts.filter(r => r.scenario !== 'activation') };
  assert.equal(dots.route.activation_claimed, true);
  assert.equal(pairingQualified(packetOnly, TERMINAL).qualified, false, 'packet receipts alone do not qualify a worker that claims activation');
  assert.match(pairingQualified(packetOnly, TERMINAL).reasons.join(), /activation/);
  const muse = loadRouteRecords(dirUrl(recordsDir('terminal-only', { callers: [TERMINAL] }))).find(r => r.route.route_id === 'muse-hosted');
  assert.equal(muse.route.activation_claimed, false);
  assert.equal(pairingQualified({ ...muse, receipts: muse.receipts.filter(r => r.scenario !== 'activation') }, TERMINAL).qualified, true, 'a poll-only worker needs no activation receipt');
  const reused = { ...dots, receipts: dots.receipts.map(r => ({ ...r, work_id: 'one_job' })) };
  assert.equal(pairingQualified(reused, TERMINAL).qualified, false, 'one job cannot stand in for several scenarios');
  pass('pairing qualification: per caller, live receipts for every packet scenario, other callers neither add nor subtract');
}

// The production wiring deliberately has no environment-based route or record selection.
{
  const source=fs.readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const at=source.indexOf('const successorGate='), until=source.indexOf('successorGate.announce',at);
  assert.ok(at>=0&&until>at);
  const routeWiring=source.slice(at,until);
  assert.doesNotMatch(routeWiring,/readEnv\(|process\.env/);
  assert.match(routeWiring,/createSuccessorGate\(\{log\}\)/);
  assert.match(routeWiring,/callerRouteOfJob\(id=>store\.jobRoute\(id\),requestId\)/);
  assert.match(source,/if\(directEntry\) await main\(\)/);
}

// ---- the gate ------------------------------------------------------------------------------------------------
{
  const gate = createSuccessorGate({ dir: dirUrl(recordsDir('gate', { callers: [TERMINAL] })) });
  for (const worker of ['dot', 'muse']) {
    assert.equal(gate.offered(worker, TERMINAL), true);
    assert.equal(gate.offered(worker, CODEX), false);
    assert.equal(gate.offered(worker, null), false, 'a job with no caller route is unpaired');
  }
  assert.equal(gate.offered('some-local-worker', null), true, 'a worker no route names is not under qualification');
  for (const worker of ['constructor', 'toString', '__proto__'])
    assert.equal(gate.offered(worker, TERMINAL), true, `prototype-named worker ${worker} no route names is not gated`);
  assert.equal(createSuccessorGate({ dir: dirUrl(recordsDir('gate-empty', {})) }).offered('dot', TERMINAL), false, 'committed records qualify nothing');
  assert.equal(createSuccessorGate({ dir: dirUrl(path.join(scratch, 'missing')) }).offered('dot', TERMINAL), false, 'unreadable records qualify nothing');
  assert.equal(createSuccessorGate({ dir: dirUrl(path.join(scratch, 'missing')), enabled: false }).offered('dot', null), true);
  const logged = [];
  createSuccessorGate({ dir: dirUrl(recordsDir('gate', { callers: [TERMINAL] })), log: e => logged.push(e) }).announce(['dot', 'x']);
  assert.deepEqual(logged[0].workers, { dot: [TERMINAL], x: 'ungated' });
  pass('successor gate: offered per worker route and caller route, unpaired and unqualified get none, logged once at start');
}

async function startBridge(label, workerExtra, limits, extraEnv = {}) {
  extraEnv = { ...extraEnv };
  const home = fs.mkdtempSync(path.join(root, `finish-handoff-${label}-`));
  const env = fixtureEnv(home, { DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_RESUME_IDLE_MS: '0', ...extraEnv });
  delete env.DALAN_LEGACY_PROFILE;
  if (limits) { fs.mkdirSync(path.join(home, '.config/dalan'), { recursive: true }); fs.writeFileSync(path.join(home, '.config/dalan/limits.json'), JSON.stringify(limits), { mode: 0o600 }); }
  const workersFile = path.join(home, 'workers.json');
  fs.writeFileSync(workersFile, JSON.stringify({ workers: { dot: {
    connections: [{ issuer: 'https://issuer.test', subject: 'local-principal', client_id: 'fixture' }], ...workerExtra } }, default_execution: 'none' }), { mode: 0o600 });
  env.DALAN_WORKERS_FILE = workersFile;
  const server = spawn(process.execPath, ['src/test-support/successor-fixture-server.mjs'], { cwd: repo, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '', exited = false, port;
  const stopped = new Promise(resolve => server.once('exit', () => { exited = true; resolve(); }));
  let listening; const heard = new Promise(resolve => { listening = resolve; });
  server.stdout.on('data', b => { output += b; const m = /^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(output); if (m) { port = Number(m[1]); listening(); } });
  server.stderr.on('data', b => { errors += b; });
  const startTimer = setTimeout(listening, 15000);
  await Promise.race([heard, stopped]);
  clearTimeout(startTimer);
  assert.ok(port, `bridge did not start: ${errors}`);
  const secretFile = [path.join(home, '.config/dalan/env'), path.join(home, '.config/dot-bridge/env')].find(file => fs.existsSync(file));
  const secret = fs.readFileSync(secretFile, 'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const operator = { 'x-operator-key': fs.readFileSync([path.join(home, '.config/dalan/operator.key'), path.join(home, '.config/dot-bridge/operator.key')].find(f => fs.existsSync(f)), 'utf8').trim() };
  const socketPath = adminSocketPath(defaultPath(home, '.local/share/dot-bridge'));
  const admin = (route, body, headers = {}) => new Promise((resolve, reject) => {
    const q = http.request({ socketPath, path: route, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, r => { let b = ''; r.on('data', x => { b += x; }); r.on('end', () => resolve({ status: r.statusCode, body: b ? JSON.parse(b) : null })); });
    q.on('error', reject); q.end(JSON.stringify(withConsumer(route, body)));
  });
  let call = 0;
  const rpc = async (name, args = {}, signal) => {
    const r = await fetch(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++call, method: 'tools/call', params: { name, arguments: args } }) });
    return (await r.json()).result;
  };
  const ok = async (name, args, signal) => { const r = await rpc(name, args, signal); assert.equal(r.isError, false, JSON.stringify(r)); return JSON.parse(r.content[0].text); };
  const submit = async id => assert.equal((await admin('/submit', { delivery: 'none', owner_token: 'synthetic-owner-capability', assignment: assignment(id) })).status, 200);
  const stop = async () => {
    if (!exited) {
      try { process.kill(-server.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
      await stopped;
    }
    fs.rmSync(socketPath, { force: true });
    fs.rmSync(home, { recursive: true, force: true });
  };
  const claimNew = async id => { await submit(id); const c = await ok('claim', { request_id: id, claimant: 'fixture-worker' }); return c; };
  const finish = (job, extra = {}, signal) => ok('finish', { request_id: job.request_id, claim_id: job.claim_id, outcome: 'completed', summary: 'done', result: 'done', ...extra }, signal);
  const queuedIds = async () => (await ok('list_pending')).assignments.map(x => x.request_id);
  return { rpc, ok, submit, admin, operator, stop, claimNew, finish, queuedIds };
}

const POLL = { finish_handoff: { wait_ms: 0, max_jobs: 8, lease: 'working', on_poll: true } };
const BATCH = { max_claimed_outer_assignments: 8, worker_lane_capacity: 8, worker_claim_lease_ms: { dot: 600000 }, worker_run_cap_ms: { dot: 120000 } };
const cases = [
  // [label, callers with receipts, the job's caller route, gets a successor]
  ['qualified-caller', [TERMINAL], TERMINAL, true],
  ['other-caller-same-worker', [TERMINAL], CODEX, false],
  ['unpaired-job', [TERMINAL], '', false],
  ['no-qualified-pairing', [], TERMINAL, false],
];
for (const [label, callers, caller, offered] of cases) {
  const env = { DALAN_ROUTE_RECORDS_DIR: recordsDir(`bridge-${label}`, { callers }), DALAN_TEST_REQUESTER_ROUTE: caller };
  // finish: next_job in the reply, or the ordinary hint and a queued job the worker claims itself
  {
    const b = await startBridge(`finish-${label}`, { finish_handoff: { wait_ms: 0, max_jobs: 1, idle_lease_ms: 30000 } }, { max_claimed_outer_assignments: 4 }, env);
    try {
      const first = await b.claimNew(`req_${label.replaceAll('-', '_')}_first`);
      const nextId = `req_${label.replaceAll('-', '_')}_next`;
      await b.submit(nextId);
      const done = await b.finish(first);
      if (offered) {
        assert.equal(done.next_job?.request_id, nextId);
        assert.equal(done.next_job.already_claimed, true);
      } else {
        assert.equal(done.next_job, undefined, 'no linked successor');
        assert.equal(done.handoff_claims, undefined);
        assert.deepEqual(await b.queuedIds(), [nextId], 'the next job stays queued for an ordinary claim');
        const claimed = await b.ok('claim', { request_id: nextId, claimant: 'fixture-worker' });
        assert.equal(claimed.request_id, nextId, 'the ordinary claim path still serves the worker');
        assert.ok(claimed.claim_id);
      }
    } finally { await b.stop(); }
  }
  // poll: a grant on list_pending, or none
  {
    const b = await startBridge(`poll-${label}`, POLL, BATCH, { ...env, DALAN_CATALOG_PROFILE: 'batch-claim-v1' });
    try {
      const id = `req_${label.replaceAll('-', '_')}_poll`;
      await b.submit(id);
      const listed = await b.ok('list_pending', { free_slots: 1 });
      if (offered) assert.equal(listed.handoff_claims?.[0]?.request_id, id);
      else {
        assert.equal(listed.handoff_claims, undefined, 'no grant on poll');
        assert.equal(listed.handoff_replays, undefined);
        const claimed = await b.ok('claim', { request_id: id, claimant: 'fixture-worker' });
        assert.equal(claimed.request_id ?? claimed.claims?.[0]?.request_id, id, 'the ordinary claim path still serves the worker');
      }
    } finally { await b.stop(); }
  }
  pass(`bridge, ${label}: ${offered ? 'successor offered on finish and on poll' : 'no successor on finish or poll; the ordinary claim serves the worker'}`);
}

// ---- the server path: the route the bridge recorded at admission decides, with no test variable --------------------------
// A job admitted through a real entry route (a signed entry header, as `dalan submit` sends) is stored with requester_route, and the
// gate reads that stored value on the server path. A body that merely claims a route, another entry route, or no entry proof gets
// no successor. Records qualify Dots for the cli caller only.
{
  const secretFile = path.join(scratch, 'entry-secret');
  const entrySecret = readOrCreateSecret(secretFile);
  const entryCases = [
    // [label, header route (null = none), body fields, gets a successor]
    ['signed-cli-entry', 'cli', {}, true],
    ['signed-mcp-entry', 'mcp_stdio', {}, false],
    ['claim-in-body-only', null, { requester_route: 'cli', route: 'cli' }, false],
    ['no-entry-proof', null, {}, false],
  ];
  for (const [label, route, body, offered] of entryCases) {
    const env = { DALAN_ROUTE_RECORDS_DIR: recordsDir(`bridge-entry-${label}`, { callers: ['cli'] }), DALAN_TEST_REQUESTER_ROUTE: '', DOT_ACP_SECRET_FILE: secretFile,
      DALAN_CATALOG_PROFILE: 'batch-claim-v1' };
    const b = await startBridge(`entry-${label}`, POLL, BATCH, env);
    try {
      const id = `req_entry_${label.replaceAll('-', '_')}`;
      const headers = route ? entryRouteHeader(entrySecret, route, id) : {};
      const admitted = await b.admin('/submit', { delivery: 'none', owner_token: 'synthetic-owner-capability', assignment: assignment(id), ...body }, headers);
      assert.equal(admitted.status, 200, JSON.stringify(admitted));
      const listed = await b.ok('list_pending', { free_slots: 1 });
      if (offered) assert.equal(listed.handoff_claims?.[0]?.request_id, id, 'the stored cli entry route earns the successor on the server path');
      else assert.equal(listed.handoff_claims, undefined, `${label}: no successor`);
    } finally { await b.stop(); }
    pass(`server path, ${label}: ${offered ? 'successor offered from the stored entry route' : 'no successor'}`);
  }
}
fs.rmSync(scratch, { recursive: true, force: true });
console.log('PASS successor-gate');
