#!/usr/bin/env node
// A worker that opts in with `finish_handoff` gets its next job inside the reply to `finish`: claimed through the normal
// claim path, or, when the queue is empty, after a bounded wait for work. Everything runs against a real server over HTTP.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { defaultPath } from '../src/paths.mjs';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { parseWorkers } from '../src/workers.mjs';
import { HANDOFF_ACQUISITION_PREFIX, pausedClaimMessage, Store } from '../src/store.mjs';
import { pendingWaitGate } from '../src/pending-wait-gate.mjs';
import { handoffSkipMarks } from '../src/handoff-skip.mjs';
import { Workspace } from '../src/workspace.mjs';
import { w1Live } from '../src/w1-chooser.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const root = process.env.DOT_BRIDGE_TEST_TMP || path.join(os.homedir(), '.tmp');
fs.mkdirSync(root, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const WAIT_MS = 1500;
const assignment = request_id => ({ schema_version: 1, request_id, brief: `Synthetic fixture ${request_id}`, inputs: [], expected_output: 'One line', execution_scope: 'read-only' });

// Test-only loader confines the held clock to runHandoff. A marker proves the
// real empty-queue loop reached its sleep; its deadline cannot satisfy a test
// waiting for cancellation or a new arrival instead.
function handoffWaitFixture(home) {
  const entered=path.join(home,'handoff-wait-entered'),release=path.join(home,'handoff-wait-release');
  const cancelled=path.join(home,'handoff-wait-cancelled'),preload=path.join(home,'handoff-wait-fixture.mjs');
  const original='await nap(Math.min(HANDOFF_POLL_MS,left),signal);';
  const replacement=`if (fs.existsSync(${JSON.stringify(release)})) {
        ${original}
      } else {
        fs.writeFileSync(${JSON.stringify(entered)},requestId);
        while (!signal?.aborted && !fs.existsSync(${JSON.stringify(release)})) await nap(20,signal);
      }
      if (signal?.aborted) fs.writeFileSync(${JSON.stringify(cancelled)},requestId);`;
  fs.writeFileSync(preload,`import {registerHooks} from 'node:module';
registerHooks({load(url,context,next){
  const result=next(url,context);
  if(!url.endsWith('/src/server.mjs'))return result;
  const source=Buffer.from(result.source).toString('utf8');
  const begin=source.indexOf('async function runHandoff('),end=source.indexOf('// W1 finish exchange',begin);
  const body=source.slice(begin,end),anchor=${JSON.stringify(original)};
  if(begin<0||end<0||body.split(anchor).length!==2||body.split('Date.now()').length!==4)
    throw new Error('finish handoff fixture lost its wait or deadline seam');
  return {...result,source:source.slice(0,begin)+body.replaceAll('Date.now()','0').replace(anchor,${JSON.stringify(replacement)})+source.slice(end)};
}});
`);
  const observe=async (file,id)=>{
    const deadline=performance.now()+15_000;
    while(performance.now()<deadline){
      if(fs.existsSync(file)&&fs.readFileSync(file,'utf8')===id)return;
      await sleep(20);
    }
    assert.fail(`handoff waiter did not reach ${path.basename(file)} for ${id}`);
  };
  const reply=async pending=>{
    let timer;
    try {
      return await Promise.race([pending,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error('handoff fixture reply watchdog expired')),15_000);
      })]);
    } finally { clearTimeout(timer); }
  };
  return {preload,entered:id=>observe(entered,id),cancelled:id=>observe(cancelled,id),release:()=>fs.writeFileSync(release,'continue'),reply};
}

async function startBridge(label, workerExtra, limits, extraEnv = {}) {
  const home = fs.mkdtempSync(path.join(root, `finish-handoff-${label}-`));
  const env = fixtureEnv(home, { DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_RESUME_IDLE_MS: '0', ...extraEnv });
  delete env.DALAN_LEGACY_PROFILE;
  if (limits) { fs.mkdirSync(path.join(home, '.config/dalan'), { recursive: true }); fs.writeFileSync(path.join(home, '.config/dalan/limits.json'), JSON.stringify(limits), { mode: 0o600 }); }
  const workersFile = path.join(home, 'workers.json');
  fs.writeFileSync(workersFile, JSON.stringify({ workers: { dot: {
    unmediated_effects: false, connections: [{ issuer: 'https://issuer.test', subject: 'local-principal', client_id: 'fixture' }], ...workerExtra } }, default_execution: 'none' }), { mode: 0o600 });
  env.DALAN_WORKERS_FILE = workersFile;
  const handoffWait=['arrives','abort','cancel'].includes(label)?handoffWaitFixture(home):null;
  const server = spawn(process.execPath, [...(handoffWait?['--import',handoffWait.preload]:[]),'src/server.mjs'], { cwd: repo, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '', exited = false, port;
  const stopped = new Promise(resolve => server.once('exit', () => { exited = true; resolve(); }));
  server.stdout.on('data', b => { output += b; const m = /^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(output); if (m) port = Number(m[1]); });
  server.stderr.on('data', b => { errors += b; });
  const deadline = Date.now() + 15000;
  while (!port && !exited && Date.now() < deadline) await sleep(25);
  assert.ok(port, `bridge did not start: ${errors}`);
  const secretFile = [path.join(home, '.config/dalan/env'), path.join(home, '.config/dot-bridge/env')].find(file => fs.existsSync(file));
  const secret = fs.readFileSync(secretFile, 'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const operator = { 'x-operator-key': fs.readFileSync([path.join(home, '.config/dalan/operator.key'), path.join(home, '.config/dot-bridge/operator.key')].find(f => fs.existsSync(f)), 'utf8').trim() };
  const socketPath = adminSocketPath(defaultPath(home, '.local/share/dot-bridge'));
  const admin = (route, body, headers = {}) => new Promise((resolve, reject) => {
    const q = http.request({ socketPath, path: route, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, r => { let b = ''; r.on('data', x => { b += x; }); r.on('end', () => resolve({ status: r.statusCode, body: b ? JSON.parse(b) : null })); });
    q.on('error', reject); q.end(JSON.stringify(withConsumer(route,body)));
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
  const awaitRequeue = async ({request_id,claim_id}) => {
    // Read the disposable fixture's committed state without making an HTTP call
    // that could sweep or renew the claim being tested.
    const db = new DatabaseSync(defaultPath(home,'.local/share/dot-bridge','bridge.db'),{readOnly:true});
    try {
      const settled=db.prepare(`SELECT 1 FROM assignments a JOIN claims c USING(request_id)
        WHERE a.request_id=? AND c.claim_id=? AND a.status='queued'
        AND c.state='abandoned' AND (c.abandon_reason GLOB 'lease_expired:*' OR c.abandon_reason='handoff_start_expired')`);
      const deadline=performance.now()+4500;
      do {
        if(settled.get(request_id,claim_id)) return;
        await sleep(50);
      } while(performance.now()<deadline);
      assert.fail(`claim ${claim_id} for ${request_id} did not requeue after lease expiry`);
    } finally { db.close(); }
  };
  // A raw JSON-RPC POST, for frames the helpers above do not build (an explicit notifications/cancelled, a chosen request id).
  const post = (body, signal) => fetch(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { rpc, ok, post, submit, admin, operator, stop, claimNew, finish, queuedIds, awaitRequeue, home, handoffWait };
}
const pass = message => console.log(`PASS ${message}`);

// Opt-in bulk pickup uses the full working lease and the real MCP finish path.
{
  const b = await startBridge('batch-working-refill', {finish_handoff: {wait_ms: 0, max_jobs: 8, lease: 'working'}},
    {max_claimed_outer_assignments: 8, worker_lane_capacity: 8, worker_claim_lease_ms: {dot: 600000}, worker_run_cap_ms: {dot: 120000}},
    {DALAN_CATALOG_PROFILE: 'batch-claim-v1'});
  try {
    await b.submit('req_capped_batch_left');
    await b.submit('req_capped_batch_right');
    // W1-03: record this route as starting two jobs from one poll (an unrecorded route starts one).
    assert.equal((await b.admin('/pool',{op:'set_width',pool:'dot',width:2,evidence:'fixture: two jobs start from one poll',generation:0},b.operator)).status,200);
    const args={next:2,claimant:'fixture-worker',acquisition_id:'fixture-capped-batch'};
    const batch=await b.ok('claim',args);
    assert.equal(batch.claims.length,2);
    const batchCap=batch.claims[0].run_cap_deadline_at;
    assert.ok(Number.isFinite(Date.parse(batchCap)));
    assert(batch.claims.every(job=>job.run_cap_deadline_at===batchCap));
    assert(batch.acquisition_receipt.slots.every(slot=>slot.run_cap_deadline_at===batchCap));
    const batchReplay=await b.ok('claim',args);
    assert.equal(batchReplay.claims.length,2);
    assert(batchReplay.claims.every(job=>job.run_cap_deadline_at===batchCap));
    for(const job of batch.claims)await b.finish(job);

    const held = await b.claimNew('req_working_initial');
    const heldRow=await b.ok('get',{request_id:held.request_id,claim_id:held.claim_id});
    const originalCap=heldRow.claim.run_cap_deadline_at;
    assert.ok(Number.isFinite(Date.parse(originalCap)));
    assert.equal(held.run_cap_deadline_at,originalCap);
    const queued = Array.from({length: 9}, (_, i) => `req_working_queue_${i}`);
    for (const id of queued) await b.submit(id);
    const before = Date.now();
    const result = await b.finish(held);
    assert.equal(result.handoff_claims?.length, 8);
    assert.deepEqual(result.handoff_claims.map(job => job.request_id), queued.slice(0, 8));
    assert.equal(result.free_lanes, 0);
    assert.equal(result.next_job.claim_id, result.handoff_claims[0].claim_id);
    assert(result.next_jobs.every(job=>job.run_cap_deadline_at===originalCap));
    assert(result.handoff_claims.every(job=>job.run_cap_deadline_at===originalCap));
    assert(result.next_jobs.every(job => job.lease_ms === 600000 && job.assignment.brief === undefined));
    assert(result.handoff_claims.every(job => Date.parse(job.lease_expires_at) >= before + 85000 && Date.parse(job.lease_expires_at)<=Date.now()+90000));
    const handed={request_id:result.next_job.request_id,claim_id:result.next_job.claim_id};
    const handoff=await b.ok('get',handed);
    assert(handoff.assignment.brief);
    assert.equal(handoff.claim.run_cap_deadline_at,originalCap);
    await b.ok('progress',{...handed,note:'Started the handed job.'});
    assert.equal((await b.ok('get',handed)).claim.lease_expires_at,originalCap);
    const replay = await b.finish(held);
    assert.deepEqual(replay.handoff_replays.map(job => job.claim_id), result.handoff_claims.map(job => job.claim_id));
    assert(replay.handoff_replays.every(job=>job.run_cap_deadline_at===originalCap));
    assert.deepEqual(await b.queuedIds(), queued.slice(8));
  } finally {
    await b.stop();
  }
  pass('an opted-in batch worker receives eight compact working-lease grants and exact replay');
}

// Delayed failure exchange continuation: the original failed reply returns before ready_at, so it names the exact
// authorized continuation; retrying that same finish inside the window collects one same-domain successor, and a
// further retry only replays it. (Legacy exchange here: the verified W1 path shares this finishReply wiring and
// additionally requires the exact builtin transport run, which this local fixture cannot present.)
{
  const b = await startBridge('delayed-exchange-continuation', {finish_handoff: {wait_ms: 0, max_jobs: 1, lease: 'working'}},
    {max_claimed_outer_assignments: 8, worker_lane_capacity: 8, worker_claim_lease_ms: {dot: 600000}, worker_run_cap_ms: {dot: 120000}});
  try {
    const held = await b.claimNew('req_delayed_failed');
    const failed = await b.finish(held, { outcome: 'failed', summary: 'could not do it', result: 'blocked: could not do it' });
    assert.equal(failed.finish_exchange?.disposition, 'open', 'the failed finish leaves its exchange open until ready_at');
    assert.match(failed.guidance ?? '', /Retry this exact finish/, 'the original reply names the authorized continuation');
    assert.equal(failed.next_job, undefined);
    await b.submit('req_delayed_same');
    const other = await b.admin('/submit', { delivery: 'none', owner_token: 'synthetic-owner-capability', execution: 'worker', assignment: assignment('req_delayed_other') });
    assert.equal(other.status, 200, JSON.stringify(other));
    const early = await b.finish(held, { outcome: 'failed', summary: 'could not do it', result: 'blocked: could not do it' });
    assert.equal(early.next_job, undefined, 'a retry before ready_at grants nothing');
    assert.equal((await b.ok('get', { request_id: 'req_delayed_same' })).status, 'queued');
    await sleep(31000);
    const collected = await b.finish(held, { outcome: 'failed', summary: 'could not do it', result: 'blocked: could not do it' });
    const grant = collected.next_job ?? collected.handoff_claims?.[0];
    assert.equal(grant?.request_id, 'req_delayed_same', JSON.stringify(collected).slice(0, 500));
    assert.ok(grant.claim_id);
    assert.equal(collected.finish_exchange?.disposition, 'granted');
    assert.equal(collected.finish_exchange?.taken_request_id, 'req_delayed_same');
    assert.equal((await b.ok('get', { request_id: 'req_delayed_other' })).status, 'queued', 'another domain is not granted under the released seat');
    const again = await b.finish(held, { outcome: 'failed', summary: 'could not do it', result: 'blocked: could not do it' });
    assert.equal(again.handoff_replays?.[0]?.claim_id, grant.claim_id, 'a further retry only replays the collected grant');
  } finally { await b.stop(); }
  pass('a delayed failure exchange is collected by retrying the exact failed finish inside its window');
}

// M-086: with W1 live and no route-width record, one finish grants one seat even when max_jobs is 8.
{
  const b = await startBridge('w1-width-cap', {finish_handoff: {wait_ms: 0, max_jobs: 8, lease: 'working'}},
    {max_claimed_outer_assignments: 8, worker_lane_capacity: 8, worker_claim_lease_ms: {dot: 600000}, worker_run_cap_ms: {dot: 120000}},
    {DALAN_W1_LIVE: '1'});
  try {
    const held = await b.claimNew('req_w1_width_initial');
    for (let i=0;i<4;i++) await b.submit(`req_w1_width_queue_${i}`);
    const result = await b.finish(held);
    // With W1 live a finish grants a seat only to the exact verified bridge run (r091-v3-w1-exchange-scope). This local fixture
    // presents no builtin transport run, so the finish grants none; the positive one-seat grant of a verified run with four queued jobs is pinned in
    // src/w1-exchange-scope.test.mjs ('with many queued jobs and no recorded route width...'). What this fixture still pins: width 1 unrecorded, never more than one seat, nothing taken.
    assert.equal(result.handoff_claims?.length ?? (result.next_job?1:0), 0, JSON.stringify(result).slice(0,500));
    assert.deepEqual(result.route_width, { width: 1, source: 'default', generation: 0 });
    assert.equal(result.finish_exchange?.disposition, 'held');
    assert.equal(result.finish_exchange?.hold_reason, 'run_binding_unverified');
    assert.equal((await b.queuedIds()).filter(id => id.startsWith('req_w1_width_queue_')).length, 4, 'no queued job was taken');
  } finally { await b.stop(); }
  pass('M-086 unqualified route: max_jobs 8 finish grants at most one seat, and none without a verified run');
}
if (process.env.DALAN_WORKING_HANDOFF_FIXTURE === '1') process.exit(0);

{
  const b = await startBridge('batch-poll-refill', {finish_handoff: {wait_ms: 0, max_jobs: 8, lease: 'working', on_poll: true}},
    {max_claimed_outer_assignments: 8, worker_lane_capacity: 8, worker_claim_lease_ms: {dot: 600000}, worker_run_cap_ms: {dot: 120000}},
    {DALAN_CATALOG_PROFILE: 'batch-claim-v1'});
  try {
    await b.submit('req_poll_first');
    await b.submit('req_poll_second');
    assert.equal((await b.ok('list_pending', {free_slots: 0})).handoff_claims, undefined);
    const declared = {free_slots: 1};
    const replies=await Promise.all([b.ok('list_pending',declared),b.ok('list_pending',declared)]);
    const first=replies.find(reply=>reply.handoff_claims?.length),replay=replies.find(reply=>reply.handoff_replays?.length);
    assert.ok(first&&replay,'exactly one response carries a fresh grant');
    assert.equal(first.recommended_claims,0,'a fresh grant accounts for its declared slot');
    assert.equal(replay.handoff_claims,undefined);
    assert.equal(replay.recommended_claims,0,'a concurrent replay accounts for its declared slot');
    assert.equal(replay.claim_command,undefined);
    assert.equal(replay.handoff_replays[0].replay,true);
    assert.equal(replay.handoff_replays[0].claim_id,first.handoff_claims[0].claim_id);
    assert.equal(replay.handoff_replays[0].lease_expires_at,first.handoff_claims[0].lease_expires_at);
    const runDeadline=first.handoff_claims[0].run_cap_deadline_at;
    assert.ok(Number.isFinite(Date.parse(runDeadline)), 'the first poll starts a capped run without held work');
    assert.equal(replay.handoff_replays[0].run_cap_deadline_at,first.handoff_claims[0].run_cap_deadline_at);
    const twoSlots=await b.ok('list_pending',{free_slots:2});
    assert.equal(twoSlots.claim_command.arguments.next,1);
    assert.equal(first.handoff_claims[0].request_id,'req_poll_first');
    assert.equal(first.free_lanes, 7);
    const {request_id,claim_id}=first.handoff_claims[0];
    await b.ok('progress', {request_id,claim_id,note: 'Started the handed work.'});
    const second = await b.ok('list_pending');
    assert.equal(second.handoff_claims?.length, 1);
    assert.equal(second.handoff_claims[0].request_id, 'req_poll_second');
    assert.equal(second.free_lanes, 6);
    const secondGrant = second.handoff_claims[0];
    assert.equal(secondGrant.run_cap_deadline_at,runDeadline,'a poll refill cannot start a new run window');
    await b.ok('progress', {request_id:secondGrant.request_id, claim_id:secondGrant.claim_id, note:'Started the next handed job.'});
    await b.submit('req_poll_third');
    await b.submit('req_poll_fourth');
    const finish = await b.finish(secondGrant);
    assert.equal(finish.handoff_claims.length, 1, 'poll refill keeps fresh finish handoffs incremental');
    assert.equal(finish.handoff_claims[0].run_cap_deadline_at,secondGrant.run_cap_deadline_at);
    assert.deepEqual(await b.queuedIds(), ['req_poll_fourth']);
    const nextPoll = await b.ok('list_pending', declared);
    assert.equal(nextPoll.handoff_claims,undefined);
    assert.equal(nextPoll.handoff_replays[0].claim_id,finish.handoff_claims[0].claim_id);
    assert.equal(nextPoll.recommended_claims, 0,'an unstarted finish replay uses the only declared slot');
    assert.equal(nextPoll.claim_command,undefined);
  } finally {
    await b.stop();
  }
  pass('an opted-in poll returns one existing grant until work starts, then refills another lane');
}
if (process.env.DALAN_POLL_HANDOFF_FIXTURE === '1') process.exit(0);

// R-095 (M-168): the poll handoff takes the finish exchange like a finish does, so it offers only the released seat's domain.
// A failed finish in the none-execution domain opens an exchange that may grant after 30 s; a queued worker-execution job is
// another domain and is left to the ordinary pull, and the exchange is not disposed as granted by it.
{
  const b = await startBridge('poll-exchange-domain', {finish_handoff: {wait_ms: 0, max_jobs: 8, lease: 'working', on_poll: true}},
    {max_claimed_outer_assignments: 8, worker_lane_capacity: 8, worker_claim_lease_ms: {dot: 600000}, worker_run_cap_ms: {dot: 120000}},
    {DALAN_CATALOG_PROFILE: 'batch-claim-v1', DALAN_W1_LIVE: '1'});
  try {
    const held = await b.claimNew('req_exchange_domain_failed');
    const failed = await b.finish(held, { outcome: 'failed', summary: 'could not do it', result: 'blocked: could not do it' });
    // With W1 live only the exact verified bridge run may open the exchange window (r091-v3-w1-exchange-scope). This local fixture
    // presents no builtin transport run, so the exchange is held at once; the domain bound itself is pinned in src/w1-exchange.test.mjs.
    assert.equal(failed.finish_exchange?.disposition, 'held', 'a finish without a verified run holds its exchange');
    assert.equal(failed.finish_exchange?.hold_reason, 'run_binding_unverified');
    const other = await b.admin('/submit', { delivery: 'none', owner_token: 'synthetic-owner-capability', execution: 'worker', assignment: assignment('req_exchange_domain_other') });
    assert.equal(other.status, 200, JSON.stringify(other));
    await sleep(31000);
    const poll = await b.ok('list_pending', { free_slots: 1 });
    assert.equal(poll.handoff_claims, undefined, 'another domain is not granted under the released seat\'s exchange: ' + JSON.stringify(poll).slice(0, 400));
    assert.equal((await b.ok('get', { request_id: 'req_exchange_domain_other' })).status, 'queued');
  } finally { await b.stop(); }
  pass('a poll handoff under a finish exchange offers only the released seat\'s domain');
}

// R-33b: the per-slice re-check of a waiting list_pending. Many waiters of one worker share one readiness scan; the scan
// runs again only after a store change or the rescan interval; a worker holds at most maxWaiters waits at once.
{
  let scans = 0, stamp = 0, clock = 0, queued = false;
  const gate = pendingWaitGate({ scan: () => { scans++; return queued; }, stamp: () => stamp, now: () => clock, rescanMs: 5000, maxWaiters: 2 });
  // Twenty waiters, eight quiet slices of 500 ms: one scan, where each waiter used to scan every slice (160 scans).
  for (let slice = 0; slice < 8; slice++, clock += 500) for (let waiter = 0; waiter < 20; waiter++) assert.equal(gate.ready('dot'), false);
  assert.equal(scans, 1, `quiet slices scanned ${scans} times`);
  // With no write, the rescan interval still bounds how stale the shared answer can be (a lease can lapse without a write).
  clock = 5000;
  assert.equal(gate.ready('dot'), false);
  assert.equal(scans, 2, 'the rescan interval forces one scan');
  // A write (a submit or a wake) changes the stamp: the next slice scans and sees the work, so the wait still ends early.
  stamp++; queued = true;
  assert.equal(gate.ready('dot'), true);
  assert.equal(scans, 3);
  for (let waiter = 0; waiter < 20; waiter++) assert.equal(gate.ready('dot'), true);
  assert.equal(scans, 3, 'the other waiters read the shared answer');
  // A fresh check always scans, and each worker has its own answer.
  assert.equal(gate.ready('dot', true), true);
  assert.equal(gate.ready('other'), true);
  assert.equal(scans, 5);
  // A scan that writes does not make the next slice scan again.
  const writing = pendingWaitGate({ scan: () => { scans++; stamp++; return false; }, stamp: () => stamp, now: () => clock });
  scans = 0;
  for (let waiter = 0; waiter < 5; waiter++) writing.ready('dot');
  assert.equal(scans, 1, 'a scan that writes is not repeated');
  // The waiter cap: two waits for a worker, the third refused; a leave frees a place; another worker is not affected.
  assert.equal(gate.enter('dot'), true);
  assert.equal(gate.enter('dot'), true);
  assert.equal(gate.enter('dot'), false, 'the third concurrent waiter is refused');
  assert.equal(gate.enter('other'), true);
  gate.leave('dot');
  assert.equal(gate.waiting('dot'), 1);
  assert.equal(gate.enter('dot'), true);
  gate.leave('dot'); gate.leave('dot'); gate.leave('other');
  assert.equal(gate.waiting('dot'), 0);
  pass('pending_wait: waiters share one readiness scan per store change, rescanned on an interval, and a worker holds at most the capped waits');
}

// R-33c: the mark a waited finish handoff leaves for the next list_pending. A take uses it up once; it lapses after the
// window, and every note or take drops lapsed marks, so the map does not grow with connections that never list again.
{
  let clock = 0;
  const marks = handoffSkipMarks({ windowMs: 60000, now: () => clock });
  assert.equal(marks.take('a'), false, 'no finish, no skip');
  marks.note('a');
  assert.equal(marks.take('b'), false, 'another connection does not use the mark');
  assert.equal(marks.take('a'), true, 'the first list that would wait skips the wait');
  assert.equal(marks.take('a'), false, 'only the first');
  marks.note('a'); clock += 60000;
  assert.equal(marks.take('a'), false, 'a mark as old as the window has lapsed');
  marks.note('a'); marks.note('b'); clock += 60001; marks.note('c');
  assert.equal(marks.size, 1, 'a note drops lapsed marks');
  clock += 60000; marks.take('x');
  assert.equal(marks.size, 0, 'a take drops lapsed marks');
  pass('handoff skip: a waited finish spares only the next list that would wait, and marks lapse after the window');
}

// R-33d: a held list_pending whose connection drops during the wait records nothing (no listing, pickup poll or capacity
// observation), so a worker that is gone is not credited with a fresh poll. A list that completes is recorded, once.
{
  const b = await startBridge('pending-wait-abort', { pending_wait: true }, { max_claimed_outer_assignments: 4 }, { DALAN_CATALOG_PROFILE: 'batch-claim-v1' });
  const listing = id => {
    const db = new DatabaseSync(defaultPath(b.home, '.local/share/dot-bridge', 'bridge.db'), { readOnly: true });
    try { const row = db.prepare('SELECT last_seen_listed_at AS seen, listed_count AS n FROM assignments WHERE request_id=?').get(id); return { seen: row.seen ?? null, n: Number(row.n ?? 0) }; } finally { db.close(); }
  };
  try {
    const id = 'req_pending_wait_abort', ctl = new AbortController();
    const held = b.ok('list_pending', { free_slots: 1, wait_ms: 8000 }, ctl.signal)
      .then(() => 'answered', error => { if (error?.name !== 'AbortError') throw error; return 'aborted'; });
    // A second list on the same connection answers waited_ms 0 at once only while the first one is waiting.
    for (let probe = 0; probe < 200 && (await b.ok('list_pending', { free_slots: 1, wait_ms: 1 })).waited_ms !== 0; probe++);
    await b.submit(id);
    ctl.abort();
    assert.equal(await held, 'aborted', 'the held list answered before the connection dropped');
    // Let the server finish the dropped call before reading the ledger.
    await b.rpc('get', { request_id: id });
    assert.deepEqual(listing(id), { seen: null, n: 0 }, 'a list whose caller left during the wait records no listing');
    const reply = await b.ok('list_pending', { free_slots: 1 });
    assert.ok(reply.assignments.some(x => x.request_id === id), JSON.stringify(reply.assignments));
    const after = listing(id);
    assert.ok(after.seen, 'a list that completes is recorded');
    assert.equal(after.n, 1, 'and counted once');
  } finally { await b.stop(); }
  pass('pending_wait: a list whose connection drops during the wait records no poll; a completed list is recorded once');
}

// Real Store, synthetic jobs and a fake clock: only a recorded start promotes the lease.
for(const [configured,global,expected] of [[900000,1200000,900000],[undefined,1200000,600000],[1200000,750000,750000]]) {
  let now=Date.parse('2026-11-27T00:00:00.000Z');
  const store=new Store(':memory:',{now:()=>now,limits:{leaseMs:global,...(configured===undefined?{}:{workerClaimLeaseMs:{dot:configured}})}});
  try {
    const ids=['req_waiting_handoff','req_started_handoff','req_ordinary_grant'];
    for(const id of ids)store.submit(assignment(id),{mode:'none'},null,'owner');
    const hold=(id,start)=>store.claim(id,'fixture-holder','local-principal',3,null,'dot',HANDOFF_ACQUISITION_PREFIX+id,expected,null,null,null,null,start);
    const untouched=hold(ids[0],90000),started=hold(ids[1],90000),ordinary=hold(ids[2],null);
    const row=id=>store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
    const events=(id,type)=>store.db.prepare('SELECT claim_id,epoch,worker,actor,reason FROM lifecycle_events WHERE request_id=? AND type=? ORDER BY id').all(id,type);
    const deadline=now+90000;
    assert.equal(Date.parse(row(ids[0]).lease_deadline_at),deadline);
    assert.equal(Date.parse(row(ids[2]).lease_deadline_at),now+expected);
    now+=1000;
    store.touchClaim(ids[0],untouched.claim_id,'local-principal');
    store.markNotesSeenByHolder(ids[0],'local-principal');
    store.recordToolActivity(ids[0],'local-principal','dot','read_file',{workspace:true,claimId:untouched.claim_id,error:'synthetic read failed'});
    store.progress(ids[0],untouched.claim_id,'dispatched_at=synthetic-telemetry');
    assert.equal(Date.parse(row(ids[0]).lease_deadline_at),deadline);
    store.recordToolActivity(ids[1],'local-principal','dot','read_file',{workspace:true,claimId:started.claim_id});
    assert.equal(Date.parse(row(ids[1]).lease_deadline_at),now+expected);
    const start=events(ids[1],'working').filter(e=>e.reason==='handoff_started');
    assert.equal(start.length,1);
    assert.equal(start[0].claim_id,started.claim_id);
    assert.equal(start[0].epoch,started.epoch);
    assert.equal(start[0].worker,'dot');
    assert.equal(start[0].actor,'system');
    assert.equal(events(ids[0],'working').some(e=>e.reason==='handoff_started'),false);
    now=deadline;
    assert.deepEqual(store.sweepStaleLeases(20,{handoffsOnly:true,worker:'dot'}),[ids[0]]);
    assert.equal(store.get(ids[0]).status,'queued');
    assert.equal(store.get(ids[1]).claim.claim_id,started.claim_id);
    assert.equal(store.get(ids[2]).claim.claim_id,ordinary.claim_id);
    assert.equal(store.handoffLapsed(ids[0],'dot'),true);
    assert.equal(store.handoffLapsed(ids[0],'other-worker'),false);
    const abandoned=events(ids[0],'abandoned');
    assert.equal(abandoned.length,1);
    assert.equal(abandoned[0].reason,'handoff_start_expired');
    assert.equal(abandoned[0].claim_id,untouched.claim_id);
    assert.equal(abandoned[0].epoch,untouched.epoch);
    assert.equal(abandoned[0].worker,'dot');
    assert.equal(abandoned[0].actor,'system');
    assert.equal(row(ids[0]).abandon_reason,'handoff_start_expired');
    assert.deepEqual(events(ids[0],'claimed').map(e=>e.epoch),[untouched.epoch]);
    const reclaimed=store.claim(ids[0],'next-holder','local-principal',3,null,'dot','explicit-reclaim');
    assert.notEqual(reclaimed.claim_id,untouched.claim_id);
    assert.equal(reclaimed.epoch,untouched.epoch+1);
    assert.deepEqual(events(ids[0],'claimed').map(e=>e.epoch),[untouched.epoch,reclaimed.epoch]);
    assert.equal(events(ids[0],'abandoned').length,1);
    assert.equal(store.handoffLapsed(ids[0],'dot'),false);
    store.abandon(ids[2]);
    assert.deepEqual(events(ids[2],'abandoned').map(e=>e.reason),['abandoned']);
    assert.equal(store.handoffLapsed(ids[2],'dot'),false);
  } finally {store.db.close();}
}

// Keep first-action, duplicate and restart-boundary checks on a fake clock.
{
  const worker='alpha',subject='local-principal';
  const workers=parseWorkers({workers:{[worker]:{unmediated_effects:false,connections:[{issuer:'issuer',subject,client_id:'fixture'}]}}});
  let now=Date.parse('2026-11-27T00:00:00Z');
  const store=new Store(':memory:',{now:()=>now,workers,limits:{leaseMs:600000}});
  try {
    const hold=id=>{
      store.submit(assignment(id),{mode:'none'},null,'owner',false,null,'normal',null,assignment(id),null,worker);
      return store.claim(id,'fixture-holder',subject,8,null,worker,HANDOFF_ACQUISITION_PREFIX+id,600000,null,null,null,null,90000);
    };
    const count=id=>store.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='work_started'").get(id).n;
    const accepted=hold('req_checkpoint_handoff'),peek=hold('req_result_handoff'),admitted=hold('req_admitted_handoff'),
      plain=hold('req_progress_handoff'),idle=hold('req_restart_handoff');
    const progress=(job,note)=>store.progress(job.request_id,job.claim_id,note,subject,false,worker);
    const checkpoint='CHECKPOINT v1: {"key":"first","summary":"Saved notes.","artifact_ids":[]}';
    const result=error=>store.recordToolActivity(peek.request_id,subject,worker,'workspace_result',{workspace:true,error,claimId:peek.claim_id});
    now+=1000;
    result('synthetic read failure');
    assert.equal(count(peek.request_id),0);
    assert.equal(store.startHeldHandoff(admitted.request_id,peek.claim_id,subject,worker),false);
    assert.equal(progress(accepted,checkpoint).duplicate,false);
    assert.equal(progress(accepted,checkpoint).duplicate,true);
    result(null);
    assert.equal(store.startHeldHandoff(admitted.request_id,admitted.claim_id,subject,worker),true);
    assert.equal(store.startHeldHandoff(admitted.request_id,admitted.claim_id,subject,worker),false);
    progress(plain,'Started this task.');
    progress(plain,'A second progress report.');
    for(const job of [accepted,peek,admitted,plain])assert.equal(count(job.request_id),1);

    // Restart close to the old deadline: sweep grace does not revive the expired grant.
    now+=88000;
    store.startedMs=now;
    now+=1000;
    assert.deepEqual(store.sweepStaleLeases(20,{handoffsOnly:true,worker}),[]);
    assert.throws(()=>store.assertClaim(idle.request_id,idle.claim_id,subject,worker),/lease_expired/);
    assert.equal(store.get(admitted.request_id).claim.claim_id,admitted.claim_id);
    now=store.startedMs+90000;
    assert.deepEqual(store.sweepStaleLeases(20,{handoffsOnly:true,worker}),[idle.request_id]);
    assert.equal(count(idle.request_id),0);
  } finally {store.db.close();}
}

// Workspace housekeeping can outlast the start window. Hold it without a timer, then move the store clock.
{
  const worker='alpha',subject='local-principal';
  const workers=parseWorkers({workers:{[worker]:{unmediated_effects:false,connections:[{issuer:'issuer',subject,client_id:'fixture'}]}}});
  let now=Date.parse('2026-11-27T00:00:00Z');
  const store=new Store(':memory:',{now:()=>now,workers,limits:{leaseMs:600000}});
  const workspace=Object.assign(Object.create(Workspace.prototype),{store,activeChecks:new Set()});
  const patch='diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1,2 +1,2 @@\n-before\n+after\n unchanged\n';
  const dir=fs.mkdtempSync(path.join(root,'handoff-preflight-'));
  fs.writeFileSync(path.join(dir,'README.md'),'before\nunchanged\n');
  let warm=true;
  workspace.initializedHandoffWorkspace=(_id,_claim,a)=>warm?{a,dir,input:a.assignment.inputs[0]}:null;
  const hold=(id,scope_paths=['README.md'],extra={})=>{
    const job={...assignment(id),inputs:[{github_repo:'fixture/repo',base_sha:'a'.repeat(40)}],execution_scope:'implementation',scope_paths,...extra};
    store.submit(job,{mode:'none'},null,'owner',false,null,'normal',null,job,null,worker,'host');
    return store.claim(id,'fixture-holder',subject,8,null,worker,HANDOFF_ACQUISITION_PREFIX+id,600000,null,null,null,null,90000);
  };
  const started=id=>store.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='work_started'").get(id).n;
  const original=workspace.handoffMutationAdmitted.bind(workspace);
  // Exercise the same start boundary for a check with an admitted policy decision, without running a host binary or check.
  workspace.handoffMutationAdmitted=(...args)=>args.at(-1).checkId==='fixture-check'||original(...args);
  try {
    for(const [key,operation] of [['patch',{patch}],['check',{checkId:'fixture-check'}]]) {
      const granted=hold('req_preparation_'+key,key==='check'?['.']:['README.md']);
      const entered=Promise.withResolvers(),release=Promise.withResolvers();
      workspace.makeRoom=async id=>{entered.resolve(id);await release.promise;};
      const preparation=workspace.prepareMutation(granted.request_id,granted.claim_id,subject,worker,null,operation);
      try {
        assert.equal(await entered.promise,granted.request_id);
        now+=91000;
        assert.equal(store.assertClaim(granted.request_id,granted.claim_id,subject,worker).claim_id,granted.claim_id);
        assert.equal(started(granted.request_id),1);
      } finally {
        release.resolve();
        await preparation;
      }
    }
    workspace.makeRoom=async()=>{};
    const invalid=hold('req_preparation_invalid');
    for(const [caller,claimId,connection,operation] of [
      [subject,invalid.claim_id,null,{patch:patch.replace('-before','-wrong context')}],
      [subject,invalid.claim_id,null,{patch:'not a patch'}],
      [subject,invalid.claim_id,null,{patch:patch.replace('@@ -1,2 +1,2 @@','@@ broken @@')}],
      [subject,invalid.claim_id,null,{patch:patch.split('@@')[0]}],
      [subject,invalid.claim_id,null,{patch:patch.replaceAll('README.md','elsewhere.md')}],
      [subject,invalid.claim_id,null,{checkId:'not-allowlisted'}],
      ['different-subject',invalid.claim_id,null,{patch}],
      [subject,'claim_different',null,{patch}],
    ]) {
      await workspace.prepareMutation(invalid.request_id,claimId,caller,worker,connection,operation);
      assert.equal(started(invalid.request_id),0);
    }
    await assert.rejects(workspace.prepareMutation(invalid.request_id,invalid.claim_id,subject,worker,'other-connection',{patch}),/connection_not_live/);
    assert.equal(started(invalid.request_id),0);
    now+=91000;
    await workspace.prepareMutation(invalid.request_id,invalid.claim_id,subject,worker,null,{patch});
    assert.equal(started(invalid.request_id),0);
    assert.throws(()=>store.assertClaim(invalid.request_id,invalid.claim_id,subject,worker),/lease_expired/);

    const cold=hold('req_preparation_cold');
    warm=false;
    await workspace.prepareMutation(cold.request_id,cold.claim_id,subject,worker,null,{patch});
    assert.equal(started(cold.request_id),0,'without a proven initialized checkout, wait for actual patch admission');
    warm=true;
    const withheld=hold('req_preparation_withheld',['.'],{scope_excluded:[{path:'excluded.txt',reason:'fixture omission'}]});
    assert.equal(store.get(withheld.request_id).assignment.scope_excluded?.[0]?.path,'excluded.txt');
    fs.writeFileSync(path.join(dir,'excluded.txt'),'ordinary withheld fixture\n');
    await workspace.prepareMutation(withheld.request_id,withheld.claim_id,subject,worker,null,{checkId:'default'});
    assert.equal(started(withheld.request_id),0,'a check needs proof that excluded content is absent');
    assert.equal(fs.readFileSync(path.join(dir,'README.md'),'utf8'), 'before\nunchanged\n', 'preflight never applies the patch');
  } finally {store.db.close();fs.rmSync(dir,{recursive:true,force:true});}
}

// Direct takeover sees the same expiry reason and must not suppress its new epoch.
{
  let now=Date.parse('2026-11-27T00:00:00Z');
  const store=new Store(':memory:', {now:()=>now});
  try {
    const id='req_takeover_unstarted_handoff';
    store.submit(assignment(id),{mode:'none'},null,'owner');
    const first=store.claim(id,'fixture-holder','local-principal',3,null,'dot',HANDOFF_ACQUISITION_PREFIX+id,600000,null,null,null,null,90000);
    now+=90000;
    const reclaimed=store.claim(id,'next-holder','local-principal',3,null,'dot','direct-takeover');
    const events=store.db.prepare("SELECT type,reason,claim_id,epoch FROM lifecycle_events WHERE request_id=? AND type IN ('claimed','abandoned') ORDER BY id").all(id);
    assert.deepEqual(events.map(e=>[e.type,e.reason,e.claim_id,e.epoch]),[
      ['claimed','new',first.claim_id,first.epoch],
      ['abandoned','handoff_start_expired',first.claim_id,first.epoch],
      ['claimed','takeover',reclaimed.claim_id,first.epoch+1],
    ]);
    assert.equal(store.handoffLapsed(id,'dot'),false);
  } finally {store.db.close();}
}

// Public list stays at 50, but a finish must still find fresh work behind the whole page.
{
  const now = Date.parse('2026-11-27T00:00:00.000Z');
  const store = new Store(':memory:', { now: () => now });
  try {
    const excluded = new Set(), lapsed = new Set();
    for (let n = 0; n < 64; n++) {
      const id = `req_skip_${String(n).padStart(3, '0')}`;
      store.submit(assignment(id), { mode: 'none' }, null, 'owner');
      // With W1 live a row this finish already tried stays an older queued head the chooser serves first, so a later row could
      // not be claimed past it (allocation_order); only a lapsed row is outside the handoff's order. Every fixture row lapses.
      (n % 2 && !w1Live() ? excluded : lapsed).add(id);
    }
    store.handoffLapsed = id => lapsed.has(id);
    const tail = 'req_tail_eligible';
    store.submit(assignment(tail), { mode: 'none' }, null, 'owner');
    assert.equal(store.listPending('dot').length, 50);
    assert.equal(store.listPending('dot').some(row => row.request_id === tail), false);
    const picked = store.nextQueued(1, null, 'dot', { applyHint: false, handoffExclusions: excluded });
    assert.equal(picked.next_queued?.[0]?.request_id, tail);
  } finally { store.db.close(); }
}

// W1: a row this finish already tried (handoff exclusion) but did not lapse is still a selectable older head, so the handoff
// offers nothing behind it, as a claim past it would be refused. Once the row lapses, it is outside the handoff's order and
// the fresh tail is offered. This pins the excluded-mix case that the lapsed-only fixture above no longer covers.
if (w1Live()) {
  const now = Date.parse('2026-11-27T00:00:00.000Z');
  const store = new Store(':memory:', { now: () => now });
  try {
    const head = 'req_excluded_head', tail = 'req_excluded_tail', lapsed = new Set();
    store.submit(assignment(head), { mode: 'none' }, null, 'owner');
    store.submit(assignment(tail), { mode: 'none' }, null, 'owner');
    store.handoffLapsed = id => lapsed.has(id);
    const behind = store.nextQueued(1, null, 'dot', { applyHint: false, handoffExclusions: new Set([head]) });
    assert.equal(behind.next_queued?.[0]?.request_id, undefined, 'an excluded but selectable head hides the tail under W1');
    lapsed.add(head);
    const after = store.nextQueued(1, null, 'dot', { applyHint: false, handoffExclusions: new Set([head]) });
    assert.equal(after.next_queued?.[0]?.request_id, tail, 'a lapsed head is outside the handoff order, so the tail is offered');
  } finally { store.db.close(); }
}

// An expired normal claim can be reattached by the handoff. Real Store and clock;
// do not sweep the expired grant into an ordinary queued assignment.
{
  let now = Date.parse('2026-11-27T01:00:00.000Z');
  const store = new Store(':memory:', {now:()=>now,resumeIdleMs:1000});
  try {
    const id='req_fixture_handoff_resume';
    store.submit(assignment(id), {mode:'none'}, null, 'owner');
    store.claim(id,'fixture-worker','local-principal',2,null,'dot','fixture-resume-original',1000);
    now+=2000;
    assert.equal(store.listPending().find(row=>row.request_id===id)?.resume,true);
    const next=store.nextQueued(1,null,'dot',{applyHint:false,handoffExclusions:new Set()});
    assert.equal(next.next_queued?.[0]?.request_id,id);
    const excluded=store.nextQueued(1,null,'dot',{applyHint:false,handoffExclusions:new Set([id])});
    assert.equal(excluded.next_queued?.[0]?.request_id,undefined);
  } finally { store.db.close(); }
}

// A requester deadline outlives the first lease decision: no new epoch after the deadline.
{
  let now = Date.parse('2026-11-27T01:00:00.000Z');
  const store = new Store(':memory:', {now:()=>now,resumeIdleMs:1000});
  try {
    const id='req_fixture_expired_handoff_resume', queued='req_fixture_expired_handoff_fresh';
    store.submit({...assignment(id),valid_until:new Date(now+2000).toISOString()}, {mode:'none'}, null, 'owner');
    store.claim(id,'fixture-worker','local-principal',2,null,'dot','fixture-expired-original',1000);
    store.submit(assignment(queued), {mode:'none'}, null, 'owner');
    now+=2000;
    assert.equal(store.listPending().some(row=>row.request_id===id),false);
    assert.equal(store.nextQueued(1,null,'dot',{applyHint:false,handoffExclusions:new Set()}).next_queued?.[0]?.request_id,queued);
    assert.throws(()=>store.claim(id,'fixture-next','local-principal',2,null,'dot','fixture-expired-next',1000),/expired/);
  } finally {store.db.close();}
}

// An expired unstarted handoff cannot look like resumed work before its release.
{
  let now = Date.parse('2026-11-27T01:00:00.000Z');
  const store = new Store(':memory:', {now:()=>now,resumeIdleMs:1000});
  try {
    const id='req_fixture_unswept_handoff';
    store.submit(assignment(id), {mode:'none'}, null, 'owner');
    store.claim(id,'fixture-worker','local-principal',2,null,'dot',HANDOFF_ACQUISITION_PREFIX+'unswept',600000,null,null,null,null,1000);
    now+=2000;
    assert.equal(store.listPending().some(row=>row.request_id===id),false);
    assert.deepEqual(store.sweepStaleLeases(20,{handoffsOnly:true,worker:'dot'}),[id]);
    assert.equal(store.listPending().find(row=>row.request_id===id)?.resume,undefined);
    assert.equal(store.nextQueued(1,null,'dot',{applyHint:false,handoffExclusions:new Set()}).next_queued?.[0]?.request_id,undefined);
  } finally {store.db.close();}
}

// Config: finish_handoff is off unless set, and rejects anything that is not true, false or {wait_ms: 0..45000}.
{
  const parse = finish_handoff => parseWorkers({ workers: { dot: { connections: [{ issuer: 'i', subject: 's', client_id: 'c' }], ...(finish_handoff === undefined ? {} : { finish_handoff }) } } }).workers.get('dot').finishHandoff;
  assert.equal(parse(undefined), undefined);
  assert.equal(parse(false), undefined);
  assert.deepEqual(parse(true), { waitMs: 20000, maxJobs: 1, idleLeaseMs: 120000 });
  assert.deepEqual(parse({}), { waitMs: 20000, maxJobs: 1, idleLeaseMs: 120000 });
  assert.deepEqual(parse({ wait_ms: 0 }), { waitMs: 0, maxJobs: 1, idleLeaseMs: 120000 });
  assert.deepEqual(parse({ wait_ms: 45000 }), { waitMs: 45000, maxJobs: 1, idleLeaseMs: 120000 });
  assert.deepEqual(parse({ max_jobs: 1 }), { waitMs: 20000, maxJobs: 1, declaredMaxJobs: 1, idleLeaseMs: 120000 });
  assert.deepEqual(parse({ wait_ms: 0, max_jobs: 8 }), { waitMs: 0, maxJobs: 8, declaredMaxJobs: 8, idleLeaseMs: 120000 });
  assert.deepEqual(parse({ idle_lease_ms: 60000 }), { waitMs: 20000, maxJobs: 1, idleLeaseMs: 60000, declaredIdleLeaseMs: 60000 });
  assert.deepEqual(parse({ only_when_empty: true }), { waitMs: 20000, maxJobs: 1, idleLeaseMs: 120000, onlyWhenEmpty: true });
  assert.deepEqual(parse({ only_when_empty: false }), { waitMs: 20000, maxJobs: 1, idleLeaseMs: 120000 });
  assert.deepEqual(parse({ idle_lease_ms: 1000 }), { waitMs: 20000, maxJobs: 1, idleLeaseMs: 1000, declaredIdleLeaseMs: 1000 });
  assert.deepEqual(parse({ lease: 'idle' }), parse({}));
  assert.deepEqual(parse({ lease: 'working' }), { waitMs: 20000, maxJobs: 1, lease: 'working' });
  assert.throws(() => parse({lease:'working',idle_lease_ms:1000}), /idle_lease_ms cannot be used/);
  assert.throws(() => parse({lease:'other'}), /lease must be/);
  for (const bad of ['yes', 1, null, [], { wait_ms: -1 }, { wait_ms: 45001 }, { wait_ms: 1.5 }, { wait_ms: null }, { wait_ms: '20' }, { extra: 1 }, { only_when_empty: 'yes' }, { only_when_empty: 1 }, { only_when_empty: null }, { max_jobs: 0 }, { max_jobs: 9 }, { max_jobs: 1.5 }, { max_jobs: '3' }, { max_jobs: null }, { idle_lease_ms: -1 }, { idle_lease_ms: 999 }, { idle_lease_ms: 120001 }, { idle_lease_ms: 1.5 }, { idle_lease_ms: '60000' }, { idle_lease_ms: null }])
    assert.throws(() => parse(bad), /finish_handoff|expected object|wait_ms|max_jobs|idle_lease_ms/, `rejects ${JSON.stringify(bad)}`);
  pass('finish_handoff config: off by default; true, {} and {wait_ms 0..45000} accepted; everything else refused');
}

// Each scenario finishes using its bridge before starting the next one.
let bridge;
async function start(...args) {
  await bridge?.stop();
  bridge = await startBridge(...args);
  return bridge;
}
try {
  // The live profile omits only_when_empty: queued work is handed off immediately, with an acquisition tied to the
  // finished claim. Retries return the same grant, and an empty queue does not invent a next job.
  {
    const profile = { wait_ms: 0, max_jobs: 1, idle_lease_ms: 30000 };

    const immediate = await start('profile-no-only-when-empty', { finish_handoff: profile });
    const first = await immediate.claimNew('req_profile_first');
    await immediate.submit('req_profile_next');
    const handed = await immediate.finish(first);
    assert.equal(handed.next_job?.request_id, 'req_profile_next', JSON.stringify(handed));
    assert.ok(handed.next_job.claim_id, 'the reply contains a real claim');
    const exactRetry = await immediate.ok('claim', {
      request_id: 'req_profile_next',
      claimant: 'fixture-worker',
      acquisition_id: `handoff-${first.claim_id}`
    });
    assert.equal(exactRetry.claim_id, handed.next_job.claim_id, 'the claim uses handoff-<finished claim_id>');
    assert.equal((await immediate.ok('get', { request_id: 'req_profile_next' })).status, 'claimed');
    pass('profile without only_when_empty hands one queued job with acquisition handoff-<claim_id>');

    const compatible = await start('profile-only-when-empty', { finish_handoff: { ...profile, only_when_empty: true } });
    const compatFirst = await compatible.claimNew('req_compat_first');
    await compatible.submit('req_compat_next');
    const compatReply = await compatible.finish(compatFirst);
    assert.equal(compatReply.next_job, undefined, JSON.stringify(compatReply));
    assert.deepEqual(await compatible.queuedIds(), ['req_compat_next']);
    pass('only_when_empty true preserves queued-work compatibility');

    const retry = await start('profile-retry', { finish_handoff: profile });
    const retryFirst = await retry.claimNew('req_profile_retry_first');
    await retry.submit('req_profile_retry_one');
    await retry.submit('req_profile_retry_two');
    const firstReply = await retry.finish(retryFirst);
    const repeatedReply = await retry.finish(retryFirst);
    assert.equal(repeatedReply.handoff_replays[0].request_id, firstReply.next_job.request_id);
    assert.equal(repeatedReply.handoff_replays[0].claim_id, firstReply.next_job.claim_id);
    assert.deepEqual(await retry.queuedIds(), ['req_profile_retry_two'], 'the repeated finish took no second grant');
    pass('repeated finish returns the same handed job without a second grant');

    const empty = await start('profile-empty', { finish_handoff: profile });
    const emptyFirst = await empty.claimNew('req_profile_empty_first');
    const emptyReply = await empty.finish(emptyFirst);
    assert.equal(emptyReply.next_job, undefined, JSON.stringify(emptyReply));
    pass('empty queue returns no next_job');
  }

  const b = await start('on', { finish_handoff: { wait_ms: WAIT_MS } });

  // 1. Work is queued: the finish reply carries the oldest queued job, already claimed through the normal claim path.
  {
    const first = await b.claimNew('req_handoff_first');
    for (const id of ['req_handoff_q1', 'req_handoff_q2']) await b.submit(id);
    const started = Date.now();
    const done = await b.finish(first);
    assert.ok(Date.now() - started < 1000, 'no wait when a job is queued');
    assert.equal(done.next_job?.request_id, 'req_handoff_q1', JSON.stringify(done));
    assert.ok(done.next_job.claim_id, 'next_job is a real claim result');
    assert.equal(done.next_job.already_claimed, true, 'machine-readable claim status');
    assert.match(done.guidance, /Do not call claim again/);
    assert.match(done.next_job.lease_expires_at, /^\d{4}-\d\d-\d\dT/);
    assert.equal(done.next_job.assignment.request_id, 'req_handoff_q1');
    assert.equal(done.next_queued, undefined, 'a claimed job is no longer advertised as queued');
    const got = await b.ok('get', { request_id: 'req_handoff_q1' });
    assert.equal(got.status, 'claimed', 'the handed-off job is claimed');
    assert.deepEqual(await b.queuedIds(), ['req_handoff_q2'], 'the handed-off job left the queue; the other stays queued');
    // The worker uses one claimant name for all its lanes. A rival finish by that name, which would otherwise count as an
    // exact retry of this claim, must be refused the same job: the handoff claim is keyed to the finish that made it.
    for (const extra of [{}, { acquisition_id: 'handoff-claim_rival' }]) {
      const rival = await b.rpc('claim', { request_id: 'req_handoff_q1', claimant: 'fixture-worker', ...extra });
      assert.equal(rival.isError, true, `a rival claim ${JSON.stringify(extra)} must be refused: ${JSON.stringify(rival)}`);
    }
    // The worker can finish it with the claim_id it was handed, the proof the claim is the real thing.
    const second = await b.finish(done.next_job);
    assert.equal(second.next_job?.request_id, 'req_handoff_q2');
    const last = await b.finish(second.next_job);
    assert.equal(last.queue_empty, true, JSON.stringify(last));
    pass('finish hands the oldest queued job as a normal claim; the handed claim_id finishes it; the queue drains in order');
  }

  // 2. Nothing queued: finish waits for the bound, then answers queue_empty.
  {
    const job = await b.claimNew('req_handoff_empty');
    const started = Date.now();
    const done = await b.finish(job);
    const waited = Date.now() - started;
    assert.equal(done.queue_empty, true, JSON.stringify(done));
    assert.equal(done.next_job, undefined);
    assert.ok(waited >= WAIT_MS - 100, `waited the bound, not less: ${waited} ms`);
    assert.ok(waited < WAIT_MS + 6000, `returned at the bound, not long after: ${waited} ms`);
    assert.ok(done.receipt_id, 'the report is stored whatever the wait does');
    pass(`empty queue: finish waited ${waited} ms (bound ${WAIT_MS} ms), then queue_empty`);
  }

  // 3. A job that arrives at the observed wait is handed out before the held deadline.
  {
    const b = await start('arrives', { finish_handoff: { wait_ms: 20000 } });
    const job = await b.claimNew('req_handoff_arrives');
    const pending = b.finish(job);
    await b.handoffWait.entered(job.request_id);
    await b.submit('req_handoff_late');
    b.handoffWait.release();
    const done = await b.handoffWait.reply(pending);
    assert.equal(done.next_job?.request_id, 'req_handoff_late', JSON.stringify(done));
    assert.ok(done.next_job?.claim_id,'arrival grants a real claim before deadline');
    pass('a job submitted mid-wait is handed out before the held deadline');
  }

  // 4. Concurrent finishes receive different jobs. (The fixture serializes requests, so the race itself is fenced by the
  // rival-claim check in scenario 1; this scenario pins the visible outcome.)
  {
    const b = await start('concurrent', { finish_handoff: { wait_ms: WAIT_MS } }, { max_claimed_outer_assignments: 4 });
    const held = [];
    for (let i = 0; i < 3; i++) held.push(await b.claimNew(`req_handoff_c${i}`));
    for (let i = 0; i < 4; i++) await b.submit(`req_handoff_p${i}`);
    const results = await Promise.all(held.map(job => b.finish(job)));
    const handed = results.map(r => r.next_job?.request_id);
    assert.ok(handed.every(Boolean), `every finish got a job: ${JSON.stringify(handed)}`);
    assert.equal(new Set(handed).size, 3, `three different jobs: ${JSON.stringify(handed)}`);
    assert.equal(new Set(results.map(r => r.next_job.claim_id)).size, 3, 'three different claims');
    assert.equal((await b.queuedIds()).length, 1, 'the fourth stays queued');
    for (const r of results) await b.finish(r.next_job);
    await b.ok('list_pending');
    pass('three concurrent finishes over four queued jobs: three distinct jobs, one left queued');
  }

  // 5. A repeated finish returns the job it already handed out; it does not take a second one.
  {
    const b = await start('retry', { finish_handoff: { wait_ms: WAIT_MS } });
    const job = await b.claimNew('req_handoff_idem');
    for (const id of ['req_handoff_i1', 'req_handoff_i2']) await b.submit(id);
    const one = await b.finish(job);
    const two = await b.finish(job);
    assert.equal(two.duplicate, true);
    assert.equal(two.handoff_replays[0].request_id, one.next_job.request_id, 'same job on retry');
    assert.equal(two.handoff_replays[0].claim_id, one.next_job.claim_id, 'same claim on retry');
    assert.equal((await b.queuedIds()).length, 1, 'the retry took no extra job');
    // Once the handed job is finished, a late retry of the first finish must not take another queued job.
    const chained = await b.finish(one.next_job);
    assert.equal(chained.next_job?.request_id, 'req_handoff_i2', 'finishing the handed job hands out the next one');
    await b.submit('req_handoff_i3');
    const late = await b.finish(job);
    assert.equal(late.next_job, undefined, `a late retry took a second job: ${JSON.stringify(late)}`);
    assert.deepEqual(await b.queuedIds(), ['req_handoff_i3'], 'the late retry took no job');
    pass('a repeated finish returns the same next_job and takes no second job, even after the first one finished');
  }

  // 5b. A retry that arrives while the first finish is still waiting gets the first one's job, not a second job.
  {
    const b = await start('retry-wait', { finish_handoff: { wait_ms: 20000 } });
    const job = await b.claimNew('req_handoff_rw');
    const first = b.finish(job);
    await sleep(300);
    const retry = b.finish(job);
    await sleep(300);
    for (const id of ['req_handoff_rw1', 'req_handoff_rw2']) await b.submit(id);
    const [one, two] = await Promise.all([first, retry]);
    assert.ok(one.next_job && two.handoff_replays?.length, `both replies carry a job: ${JSON.stringify([one, two])}`);
    assert.equal(two.handoff_replays[0].claim_id, one.next_job.claim_id, 'the retry got the first finish\'s claim');
    assert.equal((await b.queuedIds()).length, 1, 'only one job was taken');
    pass('a finish retried during the wait gets the same job; no second job is taken');
  }

  // 6. Paused bridge: nothing is handed out, and finish does not wait, with or without queued work.
  {
    const b = await start('paused', { finish_handoff: { wait_ms: WAIT_MS } }, { max_claimed_outer_assignments: 2 });
    const [one, two] = [await b.claimNew('req_handoff_paused_1'), await b.claimNew('req_handoff_paused_2')];
    assert.equal((await b.admin('/pause', { reason: 'synthetic maintenance' }, b.operator)).status, 200);
    let started = Date.now();
    const empty = await b.finish(one);
    assert.ok(Date.now() - started < 1000, 'no wait while paused with an empty queue');
    assert.equal(empty.queue_empty, undefined);
    await b.submit('req_handoff_paused_q');
    started = Date.now();
    const queued = await b.finish(two);
    assert.ok(queued.receipt_id, 'finish receipt is preserved');
    assert.equal(queued.next_queued, undefined);
    assert.equal(queued.next_action, undefined);
    assert.equal(queued.guidance, pausedClaimMessage);
    assert.equal(queued.next_job, undefined, JSON.stringify(queued));
    assert.ok(Date.now() - started < 1000, 'no wait while paused with queued work');
    assert.equal((await b.admin('/resume', {}, b.operator)).status, 200);
    assert.deepEqual(await b.queuedIds(), ['req_handoff_paused_q'], 'the queued job was not claimed');
    pass('paused: no handoff, no wait');
  }

  // 7. A client that leaves during the wait gets no claim: a job that arrives later stays queued.
  {
    const b = await start('abort', { finish_handoff: { wait_ms: WAIT_MS } });
    const job = await b.claimNew('req_handoff_abort');
    const abort = new AbortController();
    const pending = b.finish(job, {}, abort.signal).catch(error => error);
    await b.handoffWait.entered(job.request_id);
    abort.abort();
    assert.ok((await b.handoffWait.reply(pending)) instanceof Error, 'the client call was aborted');
    await b.handoffWait.cancelled(job.request_id);
    await b.submit('req_handoff_after_abort');
    assert.ok((await b.queuedIds()).includes('req_handoff_after_abort'), 'the job that arrived after the client left is still queued');
    pass('an aborted wait claims nothing');
  }

  // 7b. An explicit notifications/cancelled for the waiting finish (the client stays connected) ends the wait too (R-170).
  {
    const b = await start('cancel', { finish_handoff: { wait_ms: WAIT_MS } });
    const job = await b.claimNew('req_handoff_cancel');
    const pending = b.post({ jsonrpc: '2.0', id: 9001, method: 'tools/call', params: { name: 'finish', arguments: { request_id: job.request_id, claim_id: job.claim_id, outcome: 'completed', summary: 'done', result: 'done' } } });
    await b.handoffWait.entered(job.request_id);
    assert.equal((await b.post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9001 } })).status, 202);
    await b.handoffWait.cancelled(job.request_id);
    const reply = await b.handoffWait.reply(pending);
    assert.equal(reply.status, 202, 'the cancelled call ends without a result frame');
    await b.submit('req_handoff_after_cancel');
    assert.ok((await b.queuedIds()).includes('req_handoff_after_cancel'), 'the job that arrived after the cancel is still queued');
    pass('an explicit cancel ends the wait and claims nothing');
  }

  // 8. Opt-in: a worker without the flag gets today's hint and no claim.
  {
    const off = await start('off', {});
    const job = await off.claimNew('req_off_first');
    await off.submit('req_off_q1');
    const done = await off.finish(job);
    assert.equal(done.next_job, undefined);
    assert.equal(done.next_queued?.[0]?.request_id, 'req_off_q1', JSON.stringify(done));
    assert.match(done.guidance, /Claim the oldest listed assignment you can start now \(req_off_q1\)/);
    assert.deepEqual(await off.queuedIds(), ['req_off_q1'], 'the job is still queued');
    pass('without finish_handoff the reply is the old hint and nothing is claimed');
  }
  {
    const b=await start('working-lease',{finish_handoff:{wait_ms:WAIT_MS,lease:'working'}},{worker_claim_lease_ms:{dot:480000}});
    const first=await b.claimNew('req_working_first');
    await b.submit('req_working_next');
    const handed=(await b.finish(first)).next_job;
    assert.equal(handed.request_id,'req_working_next');
    const left=Date.parse(handed.lease_expires_at)-Date.now();
    assert(left>85000&&left<=90000,'working-profile handoff waits on a short start deadline: '+left);
    await b.ok('progress',{request_id:handed.request_id,claim_id:handed.claim_id,note:'first call on working lease'});
    await b.finish(handed);
  }

  // 9. A handed job nobody touches goes back to the queue after a short idle lease; the first sign of life from the holder
  // (successful scoped work or explicit progress, not `get`) moves it to the working lease, so a started job is not requeued mid-run.
  {
    const leaseLeft = job => Date.parse(job.lease_expires_at) - Date.now();
    const b = await start('idle', { finish_handoff: { wait_ms: WAIT_MS } }, { max_claimed_outer_assignments: 2 });
    const first = await b.claimNew('req_idle_first');
    for (const id of ['req_idle_a', 'req_idle_b']) await b.submit(id);
    const one = await b.finish(first);
    assert.ok(leaseLeft(one.next_job) > 85000 && leaseLeft(one.next_job) <= 90000, `start deadline is about 90 s, not 600 s: ${leaseLeft(one.next_job)} ms`);
    await b.ok('get', { request_id: 'req_idle_a' });
    const worked = await b.ok('progress', { request_id: 'req_idle_a', claim_id: one.next_job.claim_id, note: 'started' });
    assert.ok(worked, 'the holder can use the claim');
    const two = await b.finish(await b.ok('claim', { request_id: 'req_idle_b', claimant: 'fixture-worker' }));
    assert.equal(two.queue_empty, true);
    // Short idle lease: an untouched handoff returns to the queue; a touched one stays claimed.
    const s = await start('idle-short', { finish_handoff: { wait_ms: WAIT_MS, idle_lease_ms: 2000 } }, { max_claimed_outer_assignments: 3 });
    // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order, so the
    // second held job is claimed before the two handoff rows are queued (it used to be claimed after them).
    const f = await s.claimNew('req_short_first');
    const f2 = await s.claimNew('req_short_second');
    for (const id of ['req_short_stranded', 'req_short_started']) await s.submit(id);
    const h1 = await s.finish(f);
    assert.equal(h1.next_job.request_id, 'req_short_stranded');
    const h2 = await s.finish(f2);
    assert.equal(h2.next_job.request_id, 'req_short_started');
    const idleRemaining = leaseLeft(h2.next_job);
    assert.ok(idleRemaining > 0 && idleRemaining <= 2000, `the offered lease reflects the 2s setting: ${idleRemaining}`);
    // Use progress as the *first* holder call. A get here could itself extend the lease and mask a regression.
    await s.ok('progress', {request_id: h2.next_job.request_id, claim_id: h2.next_job.claim_id, note: 'Started handed work'});
    await s.awaitRequeue(h1.next_job);
    assert.equal((await s.ok('get', { request_id: 'req_short_stranded' })).status, 'queued', 'the untouched handoff went back to the queue');
    assert.equal((await s.ok('get', { request_id: 'req_short_started' })).status, 'claimed', 'the started handoff stays claimed');
    await s.finish(h2.next_job);
    pass('handoff lease: about 90 s while unstarted; an untouched handoff requeues; a started one keeps its claim');
  }

  // 10. A row whose handoff lapsed untouched is not pushed again. In production the same rows were handed ten times and
  // never started (62 of 117 handed claims were repeats). The worker still claims such a row from its own list.
  {
    const b = await start('lapsed', { finish_handoff: { wait_ms: WAIT_MS, idle_lease_ms: 2000 } }, { max_claimed_outer_assignments: 4 });
    // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order, and the lapsed
    // row stays queued ahead of any later job, so every held job is claimed before the lapsed row is first queued.
    const f1 = await b.claimNew('req_lapse_first');
    const f2 = await b.claimNew('req_lapse_second');
    const f3 = await b.claimNew('req_lapse_third');
    const f4 = await b.claimNew('req_lapse_fourth');
    await b.submit('req_lapse_a');
    const lapsed=(await b.finish(f1)).next_job;
    assert.equal(lapsed.request_id, 'req_lapse_a');
    await b.awaitRequeue(lapsed);
    assert.equal((await b.ok('get', { request_id: 'req_lapse_a' })).status, 'queued', 'the untouched handoff lapsed');
    // Only the lapsed row is queued: nothing is handed, the finish does not wait, and the old hint lists the row.
    const started = Date.now();
    const bare = await b.finish(f2);
    assert.ok(Date.now() - started < 1000, 'no wait when only a lapsed row is queued');
    assert.equal(bare.next_job, undefined, JSON.stringify(bare));
    assert.equal(bare.next_queued?.[0]?.request_id, 'req_lapse_a', JSON.stringify(bare));
    // A fresh row behind it is handed; the lapsed one is skipped.
    await b.submit('req_lapse_fresh');
    assert.equal((await b.finish(f3)).next_job?.request_id, 'req_lapse_fresh');
    // The worker claims the lapsed row itself, works on it, and its short lease runs out: that abandon says it was worked, so a finish may hand it again.
    const own = await b.ok('claim', { request_id: 'req_lapse_a', claimant: 'fixture-worker', lease_ms: 2000 });
    assert.ok(own.claim_id, 'the worker claims the lapsed row itself');
    await b.ok('progress', { request_id: 'req_lapse_a', claim_id: own.claim_id, note: 'started' });
    await b.awaitRequeue(own);
    assert.equal((await b.ok('get', { request_id: 'req_lapse_a' })).status, 'queued', 'the worked claim lapsed too');
    const r4 = await b.finish(f4);
    assert.equal(r4.next_job?.request_id, 'req_lapse_a', `only the latest abandon counts: ${JSON.stringify(r4).slice(0, 300)}`);
    pass('a handoff that lapsed untouched is not pushed again; a fresh row is handed instead; the worker can still claim it; a later abandon of a worked claim clears it');
  }

  // 6. max_jobs refills every lane the finish frees, not one: the reply carries up to max_jobs claimed jobs (next_job is the
  // first, next_jobs lists all), never more than the free lanes or the queued jobs, and a repeated finish gets the same jobs.
  {
    const b = await start('fan', { finish_handoff: { wait_ms: WAIT_MS, max_jobs: 3 } },
      { max_claimed_outer_assignments: 8 });
    const first = await b.claimNew('req_fan_first');
    for (let i = 1; i <= 5; i++) await b.submit(`req_fan_q${i}`);
    const done = await b.finish(first);
    const ids = (done.next_jobs ?? []).map(j => j.request_id);
    assert.deepEqual(ids, ['req_fan_q1', 'req_fan_q2', 'req_fan_q3'], JSON.stringify(done));
    assert.equal(done.next_job.request_id, 'req_fan_q1', 'next_job is the first of next_jobs');
    assert.equal(new Set(done.next_jobs.map(j => j.claim_id)).size, 3, 'three real claims');
    assert.deepEqual(done.handoff_claims,done.next_jobs.map(({request_id,claim_id,lease_expires_at})=>
      ({request_id,claim_id,lease_expires_at})));
    assert.ok(Object.keys(done).indexOf('handoff_claims')<Object.keys(done).indexOf('next_job'));
    assert.match(done.guidance,/every handed job.*before a long check/);
    assert.deepEqual(await b.queuedIds(), ['req_fan_q4', 'req_fan_q5'], 'only three left the queue');
    for (const id of ids) assert.equal((await b.ok('get', { request_id: id })).status, 'claimed');
    const again = await b.finish(first);
    assert.deepEqual((again.handoff_replays ?? []).map(j => j.request_id), ids, 'a repeated finish returns the same jobs and takes no more');
    assert.deepEqual(await b.queuedIds(), ['req_fan_q4', 'req_fan_q5']);
    assert.match(done.guidance, /req_fan_q1/); assert.match(done.guidance, /req_fan_q3/);
    // Fewer queued than max_jobs: hand what exists.
    const second = await b.finish(done.next_jobs[0]);
    assert.deepEqual(second.next_jobs.map(j => j.request_id), ['req_fan_q4', 'req_fan_q5']);
    for (const j of [...done.next_jobs.slice(1), ...second.next_jobs]) await b.finish(j);
    pass('max_jobs 3: one finish hands up to three claimed jobs, a repeat gets the same ones, a short queue hands fewer');
  }

  // An explicit serial handoff keeps a batch-profile worker running when more work is ready.
  {
    const b = await startBridge('batch-serial-refill', {finish_handoff: {wait_ms: 0, max_jobs: 1, idle_lease_ms: 30000}},
      {max_claimed_outer_assignments: 8, worker_lane_capacity: 8}, {DALAN_CATALOG_PROFILE: 'batch-claim-v1'});
    try {
      const held = await b.claimNew('req_serial_first');
      await b.submit('req_serial_second');
      await b.submit('req_serial_third');
      const first = await b.finish(held);
      assert.equal(first.next_job?.request_id,'req_serial_second');
      assert.ok(first.next_job.claim_id);
      assert.deepEqual(first.handoff_claims?.map(job=>job.claim_id),[first.next_job.claim_id]);
      assert.match(first.next_action,/^Start all jobs already granted/);
      const replay = await b.finish(held);
      assert.equal(replay.handoff_replays[0].claim_id,first.next_job.claim_id);
      assert.deepEqual(await b.queuedIds(),['req_serial_third']);
      const second = await b.finish(first.next_job);
      assert.equal(second.next_job?.request_id,'req_serial_third');
      assert.ok(second.next_job.claim_id);
      const empty = await b.finish(second.next_job);
      assert.equal(empty.next_job,undefined);
      await b.submit('req_serial_after_empty');
      assert.equal((await b.finish(second.next_job)).next_job,undefined);
      assert.deepEqual(await b.queuedIds(),['req_serial_after_empty']);
    } finally { await b.stop(); }
    pass('a batch-profile serial worker refills one job per finish and replay never grants fresh work');
  }

  // An expired automatic offer pauses handoffs, never an explicit batch claim by a ready worker.
  {
    const b = await startBridge('batch-after-missed-handoff', {finish_handoff: {wait_ms: 0, max_jobs: 1, idle_lease_ms: 1500}},
      {max_claimed_outer_assignments: 8, worker_lane_capacity: 8}, {DALAN_CATALOG_PROFILE: 'batch-claim-v1'});
    try {
      const held = await b.claimNew('req_pause_first');
      const second = await b.claimNew('req_pause_other');
      await b.submit('req_pause_missed');
      const done = await b.finish(held);
      assert.equal(done.next_job?.request_id,'req_pause_missed');
      await b.awaitRequeue(done.next_job);
      await b.submit('req_pause_ready1');
      await b.submit('req_pause_ready2');
      const paused = await b.finish(second);
      assert.equal(paused.next_job,undefined,'the automatic handoff is paused');
      // M-084 (a6c59139a): a route width can never exceed the declared max_jobs. This worker declares 1, so recording a width of 3
      // is refused. This fixture does not run the W1 chooser, so the poll below is not width-limited and still offers all three.
      const wide = await b.admin('/pool',{op:'set_width',pool:'dot',width:3,evidence:'fixture: three jobs start from one poll',generation:0},b.operator);
      assert.equal(wide.status,400);
      assert.equal(JSON.parse(wide.body.error).error,'route_width_above_limit');
      const offer = await b.ok('list_pending',{free_slots:3});
      assert.equal(offer.claim_command.arguments.next,3);
      assert.equal(offer.claim_command.arguments.request_id,undefined);
      const claim = await b.ok('claim',offer.claim_command.arguments);
      assert.deepEqual(claim.claims.map(job=>job.request_id),['req_pause_missed','req_pause_ready1','req_pause_ready2']);
      const replay = await b.ok('claim',offer.claim_command.arguments);
      assert.deepEqual(replay.acquisition_receipt,claim.acquisition_receipt);
    } finally { await b.stop(); }
    pass('a missed automatic handoff leaves explicit batch acquisition available');
  }

  // Batch clients declare their own capacity. A finish may return queued work to take,
  // while only a worker claim creates the next grant.
  {
    const b = await start('batch-credit', {finish_handoff: {wait_ms: 0, max_jobs: 3}},
      {max_claimed_outer_assignments: 8}, {DALAN_CATALOG_PROFILE: 'batch-claim-v1'});
    const held = await b.claimNew('req_batch_first');
    await b.submit('req_batch_after');
    const finished = await b.finish(held);
    assert.equal(finished.next_job,undefined);
    assert.deepEqual(await b.queuedIds(),['req_batch_after']);
    assert.equal(finished.claim_command.arguments.next,1);
    const claimed = await b.ok('claim',{next:1,claimant:'fixture',acquisition_id:'batch-credit-fixture'});
    assert.deepEqual(claimed.claims.map(job=>job.request_id),['req_batch_after']);
    assert.equal((await b.finish(held)).next_job,undefined,'finish replay must not create a new grant');
  }

  // 7. Free lanes bound the refill: with a cap of 3 claimed jobs and two still held, a finish frees one lane and gets one job.
  {
    const b = await start('fancap', { finish_handoff: { wait_ms: WAIT_MS, max_jobs: 8 } }, { max_claimed_outer_assignments: 3 });
    const held = [];
    for (let i = 0; i < 3; i++) held.push(await b.claimNew(`req_fancap_h${i}`));
    for (let i = 0; i < 4; i++) await b.submit(`req_fancap_q${i}`);
    const done = await b.finish(held[0]);
    assert.deepEqual((done.next_jobs ?? []).map(j => j.request_id), ['req_fancap_q0'], JSON.stringify(done));
    assert.equal((await b.queuedIds()).length, 3);
    pass('the refill never exceeds the free lanes: one lane freed, one job handed');
  }

  // 8. max_jobs left at 1 keeps today's reply: next_job only, no next_jobs.
  {
    const b = await start('one', { finish_handoff: { wait_ms: WAIT_MS } });
    const first = await b.claimNew('req_one_first');
    for (const id of ['req_one_q1', 'req_one_q2']) await b.submit(id);
    const done = await b.finish(first);
    assert.equal(done.next_job.request_id, 'req_one_q1');
    assert.equal(done.next_jobs, undefined, JSON.stringify(done));
    pass('max_jobs 1 (default) keeps the single next_job reply');
  }

  // only_when_empty: with work queued the finish hands nothing and does not wait; the job stays queued for the worker's own claim.
  // Only an empty queue is handed, the job that arrives during the wait.
  {
    const e = await start('empty-only', { finish_handoff: { wait_ms: WAIT_MS, only_when_empty: true } });
    const first = await e.claimNew('req_eo_first');
    await e.submit('req_eo_q1');
    const started = Date.now();
    const done = await e.finish(first);
    assert.ok(Date.now() - started < 1000, 'no wait when a job is queued');
    assert.equal(done.next_job, undefined, `work is queued, so nothing is handed: ${JSON.stringify(done)}`);
    assert.equal(done.queue_empty, undefined);
    assert.deepEqual(done.next_queued?.map(x => x.request_id), ['req_eo_q1'], 'the reply lists the queued job for the worker to claim');
    assert.deepEqual(await e.queuedIds(), ['req_eo_q1'], 'the job stays queued and visible: no handed claim hides it');
    const mine = await e.ok('claim', { request_id: 'req_eo_q1', claimant: 'fixture-worker' });
    // Queue now empty: a job submitted during the wait is handed.
    const pending = e.finish(mine);
    await sleep(400);
    await e.submit('req_eo_q2');
    const handed = await pending;
    assert.equal(handed.next_job?.request_id, 'req_eo_q2', JSON.stringify(handed));
    const last = await e.finish(handed.next_job);
    assert.equal(last.queue_empty, true, JSON.stringify(last));
    pass('only_when_empty: queued work is listed, not handed, and not waited for; an empty queue hands the job that arrives in the wait');
  }

  // The live profile is { wait_ms: 0, max_jobs: 1, idle_lease_ms: 30000 } with no only_when_empty. These cases
  // pin that profile: (1) queued work is handed at once, (2) only_when_empty keeps the old behaviour,
  // (3) a repeated finish returns the same handed job, (4) an empty queue hands nothing.
  {
    const live = { wait_ms: 0, max_jobs: 1, idle_lease_ms: 30000 };
    const b = await start('live', { finish_handoff: live });
    const first = await b.claimNew('req_live_first');
    await b.submit('req_live_q1');
    const started = Date.now();
    const done = await b.finish(first);
    assert.ok(Date.now() - started < 1000, 'no wait when a job is queued');
    assert.equal(done.next_job?.request_id, 'req_live_q1', JSON.stringify(done));
    assert.equal(done.next_job.already_claimed, true, 'machine-readable claim status');
    assert.match(done.guidance, /Do not call claim again/);
    assert.equal(done.next_queued, undefined, 'a claimed job is no longer advertised as queued');
    const left = Date.parse(done.next_job.lease_expires_at) - Date.now();
    assert.ok(left > 20000 && left <= 30500, `idle lease is about 30 s, not 120 s: ${left} ms`);
    // The handed claim carries acquisition handoff-<finished claim_id>: an exact retry with that acquisition
    // returns the same claim, and a rival acquisition is refused the job.
    assert.equal(HANDOFF_ACQUISITION_PREFIX, 'handoff-');
    const retry = await b.ok('claim', { request_id: 'req_live_q1', claimant: 'fixture-worker', acquisition_id: `${HANDOFF_ACQUISITION_PREFIX}${first.claim_id}` });
    assert.equal(retry.claim_id, done.next_job.claim_id, 'the exact retry of the handoff claim returns the same claim');
    const rival = await b.rpc('claim', { request_id: 'req_live_q1', claimant: 'fixture-worker', acquisition_id: 'handoff-rival' });
    assert.equal(rival.isError, true, `a rival claim must be refused: ${JSON.stringify(rival)}`);
    const last = await b.finish(done.next_job);
    assert.equal(last.queue_empty, true, JSON.stringify(last));
    pass('live profile, no only_when_empty: queued work is handed at once with a handoff-<claim_id> claim on a ~30 s idle lease');
  }

  // Same live profile with only_when_empty: queued work is listed, not handed, and the finish does not wait.
  {
    const e = await start('live-only', { finish_handoff: { wait_ms: 0, max_jobs: 1, idle_lease_ms: 30000, only_when_empty: true } });
    const first = await e.claimNew('req_live_eo_first');
    await e.submit('req_live_eo_q1');
    const started = Date.now();
    const done = await e.finish(first);
    assert.ok(Date.now() - started < 1000, 'no wait when a job is queued');
    assert.equal(done.next_job, undefined, `work is queued, so nothing is handed: ${JSON.stringify(done)}`);
    assert.equal(done.queue_empty, undefined);
    assert.deepEqual(done.next_queued?.map(x => x.request_id), ['req_live_eo_q1'], 'the reply lists the queued job for the worker to claim');
    assert.deepEqual(await e.queuedIds(), ['req_live_eo_q1'], 'the job stays queued and visible: no handed claim hides it');
    pass('live profile with only_when_empty: queued work is listed, not handed, and not waited for');
  }

  // A repeated finish of the same claim under the live profile returns the same handed job and takes no second grant.
  {
    const b = await start('live-retry', { finish_handoff: { wait_ms: 0, max_jobs: 1, idle_lease_ms: 30000 } });
    const job = await b.claimNew('req_live_r_first');
    for (const id of ['req_live_r1', 'req_live_r2']) await b.submit(id);
    const one = await b.finish(job);
    assert.equal(one.next_job?.request_id, 'req_live_r1', JSON.stringify(one));
    const two = await b.finish(job);
    assert.equal(two.duplicate, true);
    assert.equal(two.handoff_replays[0].request_id, one.next_job.request_id, 'same job on retry');
    assert.equal(two.handoff_replays[0].claim_id, one.next_job.claim_id, 'same claim on retry');
    assert.deepEqual(await b.queuedIds(), ['req_live_r2'], 'the retry took no extra job');
    // Once the handed job is finished, a late retry of the first finish must not take another queued job.
    const chained = await b.finish(one.next_job);
    assert.equal(chained.next_job?.request_id, 'req_live_r2', 'finishing the handed job hands out the next one');
    assert.equal(one.finish_exchange?.disposition, 'granted', JSON.stringify(one));
    assert.equal(one.finish_exchange?.taken_request_id, one.next_job.request_id);
    await b.submit('req_live_r3');
    const late = await b.finish(job);
    assert.equal(late.next_job, undefined, `a late retry took a second job: ${JSON.stringify(late)}`);
    assert.deepEqual(await b.queuedIds(), ['req_live_r3'], 'the late retry took no job');
    pass('live profile: a repeated finish returns the same next_job and takes no second job, even after the first one finished');
  }

  // Empty queue under the live profile: no wait, no next_job, queue_empty.
  {
    const b = await start('live-empty', { finish_handoff: { wait_ms: 0, max_jobs: 1, idle_lease_ms: 30000 } });
    const job = await b.claimNew('req_live_e_first');
    const started = Date.now();
    const done = await b.finish(job);
    const waited = Date.now() - started;
    assert.equal(done.queue_empty, true, JSON.stringify(done));
    assert.equal(done.next_job, undefined);
    // W1 finish exchange: the empty finish recorded one typed zero, and a replay reads it back and grants nothing.
    assert.equal(done.finish_exchange?.disposition, 'no_matching_work', JSON.stringify(done));
    await b.submit('req_live_e_late');
    const replayed = await b.finish(job);
    assert.equal(replayed.next_job, undefined, 'a replayed finish never reallocates');
    assert.equal(replayed.finish_exchange?.disposition, 'no_matching_work');
    assert.deepEqual(await b.queuedIds(), ['req_live_e_late']);
    assert.ok(waited < 1000, `no wait on an empty queue: ${waited} ms`);
    assert.ok(done.receipt_id, 'the report is stored whatever the wait does');
    pass('live profile, empty queue: finish answers queue_empty at once with no next_job');
  }

  // At the hint after a finish: don't ask a worker to take more work.
  // Below it after the next finish: point to the oldest queued job.
  {
    const b=await start('finish-guidance', { finish_handoff: { wait_ms: 0, only_when_empty: true } },
      { max_claimed_outer_assignments: 4, worker_claim_hint: { dot: 1 } });
    const first=await b.claimNew('req_guidance_first');
    const second=await b.claimNew('req_guidance_second');
    await b.submit('req_guidance_oldest');
    await b.submit('req_guidance_next');
    const capped=await b.finish(first);
    assert.ok(capped.receipt_id);
    assert.match(capped.guidance,/finish one in-flight assignment before claiming more/i);
    assert.equal(capped.next_queued,undefined);
    const ready=await b.finish(second);
    assert.equal(ready.next_queued?.[0]?.request_id,'req_guidance_oldest');
    assert.match(ready.guidance,/claim the oldest listed assignment you can start now/i);
    assert.match(ready.guidance,/req_guidance_oldest/);
  }

  // A batch client can recover a live handoff after another handoff expires.
  // A replay must leave the expired and fresh jobs available for explicit acquisition.
  {
    const b=await start('batch-replay', {finish_handoff:{wait_ms:0,max_jobs:2}},
      {max_claimed_outer_assignments:4}, {DALAN_CATALOG_PROFILE:'batch-claim-v1'});
    const first=await b.claimNew('req_replayed_finish');
    await b.submit('req_replay_held');
    const done=await b.finish(first);
    assert.equal(done.next_job,undefined);
    const existing=await b.ok('claim',{request_id:'req_replay_held',claimant:'fixture-worker',
      acquisition_id:`handoff-${first.claim_id}`});
    await b.submit('req_replay_expired');
    const expiring=await b.ok('claim',{request_id:'req_replay_expired',claimant:'fixture-worker',
      acquisition_id:`handoff-${first.claim_id}-n1`,lease_ms:1000});
    await b.submit('req_replay_fresh');
    await b.awaitRequeue(expiring);
    const replay=await b.finish(first);
    assert.equal(replay.receipt_id,done.receipt_id);
    assert.deepEqual(replay.handoff_replays?.map(job=>job.claim_id),[existing.claim_id]);
    // Both jobs stay queued for explicit acquisition. Their order is the chooser's business: with W1 on, the expired job's
    // requeue takes a new tail sequence (v3 W1.1, target-architecture-v3.md line 104; src/w1-chooser.test.mjs checks it).
    assert.deepEqual((await b.queuedIds()).sort(),['req_replay_expired','req_replay_fresh']);
    pass('batch finish replay recovers only a live handoff and leaves expired and fresh work queued');
  }

  // The claim hint only shapes what a worker is told. The handoff picks from every eligible row: with hint 1 and a lapsed row at the head,
  // the pick must reach the fresh row behind it, not stop at a one-row window that the lapsed filter empties.
  {
    const b = await start('hint-lapsed', { finish_handoff: { wait_ms: WAIT_MS, idle_lease_ms: 2000 } }, { max_claimed_outer_assignments: 4, worker_claim_hint: { dot: 1 } });
    // v3 W1.1 (target-architecture-v3.md line 104): the lapsed row stays queued ahead of later jobs, so the second held job is claimed first.
    const f1 = await b.claimNew('req_hl_first');
    const f2 = await b.claimNew('req_hl_second');
    await b.submit('req_hl_a');
    const lapsed=(await b.finish(f1)).next_job;
    assert.equal(lapsed.request_id, 'req_hl_a');
    await b.awaitRequeue(lapsed);
    assert.equal((await b.ok('get', { request_id: 'req_hl_a' })).status, 'queued', 'the untouched handoff lapsed');
    await b.submit('req_hl_fresh');
    assert.equal((await b.finish(f2)).next_job?.request_id, 'req_hl_fresh', 'the fresh row behind the lapsed one is handed, hint or not');
    pass('claim hint + finish handoff: the handoff pick ignores the hint and reaches the fresh row behind a lapsed one');
  }

  // R-33: list_pending can wait a bounded time for work, so a chat worker is not ended by the first empty listing.
  // Only a worker that opts in with pending_wait waits, and only when it declares free slots and claims are accepted.
  {
    const b = await startBridge('pending-wait', { pending_wait: { max_wait_ms: 8000 } }, { max_claimed_outer_assignments: 4 }, { DALAN_CATALOG_PROFILE: 'batch-claim-v1' });
    try {
      const timed = async args => { const t0 = performance.now(); const reply = await b.ok('list_pending', args); return { reply, ms: performance.now() - t0 }; };
      // (b) Nothing arrives: the wait runs to the cap and returns the ordinary reply plus waited_ms.
      const plain = await b.ok('list_pending', { free_slots: 1 });
      const empty = await timed({ free_slots: 1, wait_ms: 1500 });
      assert.ok(empty.ms >= 1400, `empty wait returned after ${empty.ms} ms`);
      assert.ok(empty.reply.waited_ms >= 1400 && empty.reply.waited_ms <= 3000, JSON.stringify(empty.reply.waited_ms));
      assert.deepEqual(empty.reply.assignments, []);
      assert.deepEqual(Object.keys(empty.reply).filter(key => key !== 'waited_ms').sort(), Object.keys(plain).sort());
      pass('pending_wait: an empty wait returns at the cap with the ordinary reply and waited_ms');

      // (a) Work queued 1 s into the wait ends it early, and the reply lists that job.
      const early = timed({ free_slots: 1, wait_ms: 8000 });
      await sleep(1000);
      // (d) During the wait no claim, lane or slot is held for the waiter.
      const during = await b.ok('list_pending', { free_slots: 1 });
      assert.equal(during.free_lanes, plain.free_lanes, 'the wait holds no lane');
      assert.equal(during.handoff_claims, undefined, 'the wait holds no claim');
      await b.submit('req_pw_late');
      const late = await early;
      assert.ok(late.ms >= 900 && late.ms < 6000, `the wait returned after ${late.ms} ms`);
      assert.deepEqual(late.reply.assignments.map(x => x.request_id), ['req_pw_late']);
      assert.ok(late.reply.waited_ms >= 900 && late.reply.waited_ms < 6000, JSON.stringify(late.reply.waited_ms));
      assert.equal((await b.ok('get', { request_id: 'req_pw_late' })).status, 'queued', 'the wait claimed nothing');
      pass('pending_wait: work queued during the wait ends it early and is listed, with no claim or lane held');

      // (e) A second waiter on the same connection answers at once instead of waiting a second time.
      const claimed = await b.ok('claim', { request_id: 'req_pw_late', claimant: 'fixture-worker' });
      const first = timed({ free_slots: 1, wait_ms: 3000 });
      await sleep(300);
      const second = await timed({ free_slots: 1, wait_ms: 3000 });
      assert.ok(second.ms < 1000, `the second waiter took ${second.ms} ms`);
      assert.equal(second.reply.waited_ms, 0);
      const firstDone = await first;
      assert.ok(firstDone.ms >= 2500, `the first waiter returned after ${firstDone.ms} ms`);
      pass('pending_wait: one waiter per connection; a concurrent second waiter does not wait again');

      // A worker that declares no free slot is answered at once.
      const full = await timed({ free_slots: 0, wait_ms: 3000 });
      assert.ok(full.ms < 1000, `free_slots 0 waited ${full.ms} ms`);
      assert.equal(full.reply.waited_ms, 0);
      await b.finish(claimed);
    } finally { await b.stop(); }
  }

  // (c) A worker that has not opted in is answered at once, whatever wait_ms it sends.
  {
    const b = await startBridge('pending-wait-off', {}, { max_claimed_outer_assignments: 4 }, { DALAN_CATALOG_PROFILE: 'batch-claim-v1' });
    try {
      const t0 = performance.now();
      const reply = await b.ok('list_pending', { free_slots: 1, wait_ms: 3000 });
      assert.ok(performance.now() - t0 < 1000, 'a worker without pending_wait does not wait');
      assert.equal(reply.waited_ms, 0);
      pass('pending_wait: a worker that has not opted in is answered at once');
    } finally { await b.stop(); }
  }

  // R-33c: right after a finish whose handoff waited for work and found none, the next list_pending that would wait answers at
  // once. A list answered at once for another reason (no free slot) does not use up that skip, and only the first list is spared.
  {
    const b = await startBridge('pending-wait-after-handoff', { finish_handoff: { wait_ms: 300 }, pending_wait: true }, { max_claimed_outer_assignments: 4 }, { DALAN_CATALOG_PROFILE: 'batch-claim-v1' });
    try {
      await b.finish(await b.claimNew('req_pw_handoff'));
      const full = await b.ok('list_pending', { free_slots: 0, wait_ms: 3000 });
      assert.equal(full.waited_ms, 0);
      const t0 = performance.now();
      const reply = await b.ok('list_pending', { free_slots: 1, wait_ms: 3000 });
      assert.ok(performance.now() - t0 < 1000, 'the list after a waited handoff finish does not wait, even after a refused list');
      assert.equal(reply.waited_ms, 0);
      const t1 = performance.now();
      await b.ok('list_pending', { free_slots: 1, wait_ms: 1000 });
      assert.ok(performance.now() - t1 >= 900, 'the skip covers only the first list after the finish');
      pass('pending_wait: the list right after a waited handoff finish does not wait a second time, and a refused list leaves the skip');
    } finally { await b.stop(); }
  }

  // R-33c: a finish whose handoff did not wait (wait_ms 0) leaves no skip, so the next list waits as usual.
  {
    const b = await startBridge('pending-wait-after-instant-handoff', { finish_handoff: { wait_ms: 0 }, pending_wait: true }, { max_claimed_outer_assignments: 4 }, { DALAN_CATALOG_PROFILE: 'batch-claim-v1' });
    try {
      await b.finish(await b.claimNew('req_pw_instant'));
      const t0 = performance.now();
      const reply = await b.ok('list_pending', { free_slots: 1, wait_ms: 1000 });
      assert.ok(performance.now() - t0 >= 900, 'a finish that did not wait leaves no skip');
      assert.ok(reply.waited_ms >= 900, JSON.stringify(reply.waited_ms));
      pass('pending_wait: a finish whose handoff did not wait leaves the next list free to wait');
    } finally { await b.stop(); }
  }

} finally {
  await bridge?.stop();
}
console.log('PASS finish-handoff');
