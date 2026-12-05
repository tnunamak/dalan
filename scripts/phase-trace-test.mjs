#!/usr/bin/env node
// The phase trace: where the time between "queued" and "claimed" goes, as log lines. Unit tests with a fake clock, then a real server over HTTP.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const root = process.env.DOT_BRIDGE_TEST_TMP || path.join(os.homedir(), '.tmp');
fs.mkdirSync(root, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const assignment = request_id => ({ schema_version: 1, request_id, brief: `Synthetic fixture ${request_id}`, inputs: [], expected_output: 'One line', execution_scope: 'read-only' });
async function startBridge(label, workerExtra, limits, extraEnv = {}) {
  const home = fs.mkdtempSync(path.join(root, `finish-handoff-${label}-`));
  const env = fixtureEnv(home, { DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_RESUME_IDLE_MS: '0', ...extraEnv });
  delete env.DALAN_LEGACY_PROFILE;
  if (limits) { fs.mkdirSync(path.join(home, '.config/dalan'), { recursive: true }); fs.writeFileSync(path.join(home, '.config/dalan/limits.json'), JSON.stringify(limits), { mode: 0o600 }); }
  const workersFile = path.join(home, 'workers.json');
  fs.writeFileSync(workersFile, JSON.stringify({ workers: { dot: {
    connections: [{ issuer: 'https://issuer.test', subject: 'local-principal', client_id: 'fixture' }], ...workerExtra } }, default_execution: 'none' }), { mode: 0o600 });
  env.DALAN_WORKERS_FILE = workersFile;
  const server = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '', exited = false, port;
  server.once('exit', () => { exited = true; });
  server.stdout.on('data', b => { output += b; const m = /^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(output); if (m) port = Number(m[1]); });
  server.stderr.on('data', b => { errors += b; });
  const deadline = Date.now() + 15000;
  while (!port && !exited && Date.now() < deadline) await sleep(25);
  assert.ok(port, `bridge did not start: ${errors}`);
  const secretFile = [path.join(home, '.config/dalan/env'), path.join(home, '.config/dot-bridge/env')].find(file => fs.existsSync(file));
  const secret = fs.readFileSync(secretFile, 'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const operator = { 'x-operator-key': fs.readFileSync([path.join(home, '.config/dalan/operator.key'), path.join(home, '.config/dot-bridge/operator.key')].find(f => fs.existsSync(f)), 'utf8').trim() };
  const socketPath = [path.join(home, '.local/share/dalan/admin.sock'), path.join(home, '.local/share/dot-bridge/admin.sock')].find(f => fs.existsSync(f));
  const admin = (route, body, headers = {}) => new Promise((resolve, reject) => {
    const q = http.request({ socketPath, path: route, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, r => { let b = ''; r.on('data', x => { b += x; }); r.on('end', () => resolve({ status: r.statusCode, body: b ? JSON.parse(b) : null })); });
    q.on('error', reject); q.end(JSON.stringify(body));
  });
  let call = 0;
  const rpc = async (name, args = {}, signal) => {
    const r = await fetch(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++call, method: 'tools/call', params: { name, arguments: args } }) });
    return (await r.json()).result;
  };
  const ok = async (name, args, signal) => { const r = await rpc(name, args, signal); assert.equal(r.isError, false, JSON.stringify(r)); return JSON.parse(r.content[0].text); };
  const submit = async id => assert.equal((await admin('/submit', { delivery: 'none', owner_token: 'synthetic-owner-capability', assignment: assignment(id) })).status, 200);
  const stop = async () => { try { process.kill(-server.pid, 'SIGKILL'); } catch {} fs.rmSync(home, { recursive: true, force: true }); };
  const claimNew = async id => { await submit(id); const c = await ok('claim', { request_id: id, claimant: 'fixture-worker' }); return c; };
  const finish = (job, extra = {}, signal) => ok('finish', { request_id: job.request_id, claim_id: job.claim_id, outcome: 'completed', summary: 'done', result: 'done', ...extra }, signal);
  const queuedIds = async () => (await ok('list_pending')).assignments.map(x => x.request_id);
  const requestLog = () => {
    const file = [path.join(home, '.local/state/dalan/requests.jsonl'), path.join(home, '.local/state/dot-bridge/requests.jsonl')].find(f => fs.existsSync(f));
    assert.ok(file, 'no request log in the bridge home');
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  };
  return { rpc, ok, submit, admin, operator, stop, claimNew, finish, queuedIds, requestLog };
}

const pass = message => console.log(`PASS ${message}`);
const { createPhaseTrace } = await import('../src/phase-trace.mjs');

// 0. Claim silence: log-only, with a fake clock.
{
  const { SILENCE_MS } = await import('../src/phase-trace.mjs');
  assert.equal(SILENCE_MS, 120000);
  let t = Date.parse('2026-11-24T10:00:00.000Z');
  const lines = [];
  const trace = createPhaseTrace({ log: l => lines.push(l), now: () => t, max: 2 });
  const created = '2026-11-24T10:00:00.000Z', silent = () => lines.filter(l => l.kind === 'claim_silence');
  trace.claimed({ requestId: 'q', worker: 'muse', subject: 's1', claimId: 'cq', handoff: false, createdAt: created });
  t += 1500; trace.action({ requestId: 'q', tool: 'get', subject: 's1' });
  assert.equal(silent().length, 0, 'a short gap logs nothing');
  t += 119999; trace.action({ requestId: 'q', tool: 'progress', subject: 's1' });
  assert.equal(silent().length, 0, 'just under the threshold logs nothing');
  t += 5000; trace.action({ requestId: 'q', tool: 'get', subject: 's2' });
  assert.equal(silent().length, 0, 'another subject is not the holder and does not reset the clock');
  t += 120000; trace.action({ requestId: 'q', tool: 'progress', subject: 's1' });
  assert.deepEqual(silent().map(l => [l.tool, l.silence_ms, l.since, l.final, l.calls_before, l.claim_id]), [['progress', 125000, 'previous_call', false, 2, 'cq']]);
  t += 7000; trace.action({ requestId: 'q', tool: 'finish', subject: 's1' });
  assert.deepEqual(silent().slice(1).map(l => [l.tool, l.silence_ms, l.final, l.calls_before]), [['finish', 7000, true, 3]], 'finish always logs its silence');
  assert.equal(silent()[1].claim_age_ms, 1500 + 119999 + 5000 + 120000 + 7000);
  t += 500000; trace.action({ requestId: 'q', tool: 'get', subject: 's1' });
  assert.equal(silent().length, 2, 'nothing is logged for a finished claim');
  // A claim that is never worked: the first call after 3 minutes is silence measured from the claim.
  trace.claimed({ requestId: 'w', worker: 'muse', subject: 's1', claimId: 'cw', handoff: false, createdAt: created });
  t += 180000; trace.action({ requestId: 'w', tool: 'get', subject: 's1' });
  assert.deepEqual(silent().slice(2).map(l => [l.silence_ms, l.since, l.calls_before]), [[180000, 'claim', 0]]);
  // Bounded memory: with max 2, the oldest claim is forgotten and then logs nothing, never a wrong number.
  for (const id of ['x1', 'x2']) trace.claimed({ requestId: id, worker: 'muse', subject: 's1', claimId: `c${id}`, handoff: false, createdAt: created });
  t += 400000; trace.action({ requestId: 'w', tool: 'get', subject: 's1' });
  assert.equal(silent().length, 3, 'a forgotten claim logs nothing');
}

// A wholly different offered set is a new episode: the first offer expiring
// while another item remains visible must not alert on the old call, and the
// replacement gets its own full five-minute window. An overlapping repeat,
// by contrast, keeps the original call and clock.
{
  const { OFFER_STALL_MS } = await import('../src/phase-trace.mjs');
  let now = 0;
  const trace = createPhaseTrace({log: () => {}, now: () => now});
  trace.offered({worker:'dot',subject:'holder',callId:'C31',readyIds:['first']});
  now += OFFER_STALL_MS-1;
  trace.offered({worker:'dot',subject:'holder',callId:'replacement',readyIds:['other']});
  now++;
  assert.deepEqual(trace.dueOfferStalls(()=>true),[],'expired first offer does not alert once replaced');
  now += OFFER_STALL_MS-2;
  assert.deepEqual(trace.dueOfferStalls(()=>true),[],'replacement window is a full five minutes');
  now++;
  assert.deepEqual(trace.dueOfferStalls(()=>true),[{worker:'dot',call_id:'replacement',stall_ms:OFFER_STALL_MS,claim_requests:0,granted:0,offered_unclaimed:1}],'replacement alerts on its own call, never the old C31 call');
  // Overlapping control: a repeated list sharing an ID keeps the first call.
  trace.offered({worker:'muse',subject:'holder',callId:'overlap-first',readyIds:['a']});
  now += OFFER_STALL_MS-1;
  trace.offered({worker:'muse',subject:'holder',callId:'overlap-again',readyIds:['a','b']});
  now++;
  assert.deepEqual(trace.dueOfferStalls(()=>true),[{worker:'muse',call_id:'overlap-first',stall_ms:OFFER_STALL_MS,claim_requests:0,granted:0,offered_unclaimed:2}],'overlapping repeat preserves the original offer');
}

// A repeated listing preserves the first unresolved offer. A fresh attempt
// ends the interval regardless of admission, and ineligible work cannot alert.
{
  const { OFFER_STALL_MS } = await import('../src/phase-trace.mjs');
  let now = 10;
  const events = [];
  const trace = createPhaseTrace({log: event => events.push(event), now: () => now});
  const offer = (worker, readyIds=['fixture'], callId='first') => trace.offered({worker,subject:'holder',callId,readyIds});
  offer('dot');
  now += OFFER_STALL_MS-1;
  offer('dot',['fixture','next'],'again');
  assert.deepEqual(trace.dueOfferStalls(()=>true),[]);
  now++;
  assert.deepEqual(trace.dueOfferStalls(()=>null),[],'temporary ineligibility defers the original offer');
  const [stall]=trace.dueOfferStalls(()=>true);
  assert.deepEqual(stall,{worker:'dot',call_id:'first',stall_ms:OFFER_STALL_MS,claim_requests:0,granted:0,offered_unclaimed:2});
  assert.deepEqual(trace.dueOfferStalls(()=>true),[],'only one in-flight alert per episode');
  trace.offerAlertResult(stall,false);
  const [retry]=trace.dueOfferStalls(()=>true);
  assert.deepEqual(retry,stall,'delivery failure leaves the offer eligible for retry');
  trace.offerAlertResult(retry,true);
  assert.deepEqual(trace.dueOfferStalls(()=>true),[],'a delivered alert closes the episode for alerting');
  now += 1000;
  trace.claimAttempt('dot','holder');
  trace.claimed({requestId:'fixture',claimId:'grant-one',worker:'dot',subject:'holder',createdAt:new Date(0).toISOString()});
  assert.deepEqual(trace.dueOfferStalls(()=>true),[],'one grant leaves the alerted offer open');
  trace.claimed({requestId:'next',claimId:'grant-two',worker:'dot',subject:'holder',createdAt:new Date(0).toISOString()});
  assert.deepEqual(events.findLast(e=>e.kind==='claim_offer_ended'),{kind:'claim_offer_ended',worker:'dot',call_id:'first',reason:'offer_granted',stall_ms:OFFER_STALL_MS+1000});
  offer('dot'); offer('muse'); offer('other'); offer('other',[]);
  now += OFFER_STALL_MS;
  assert.deepEqual(trace.dueOfferStalls(worker=>worker==='dot'),[],'no alert under cooldown or when work is no longer eligible');
  offer('dot',[]); offer('dot');
  now += 31*60_000;
  assert.equal(trace.dueOfferStalls(()=>true).length,1,'fresh episode alerts after cooldown');
  const partial=createPhaseTrace({log:()=>{},now:()=>now});
  partial.offered({worker:'dot',subject:'holder',callId:'partial',readyIds:['one','two']});
  partial.claimAttempt('dot','holder');
  partial.claimed({requestId:'one',claimId:'owned',worker:'dot',subject:'holder',createdAt:new Date(0).toISOString()});
  now += OFFER_STALL_MS;
  assert.deepEqual(partial.dueOfferStalls((_worker,_subject,ids)=>ids.length===1&&ids[0]==='two'),
    [{worker:'dot',call_id:'partial',stall_ms:OFFER_STALL_MS,claim_requests:1,granted:1,offered_unclaimed:1}]);

}

// A wholly different offered set is a new episode: the first offer expiring
// while another item remains visible must not alert on the old call, and the
// replacement gets its own full five-minute window. An overlapping repeat,
// by contrast, keeps the original call and clock.
{
  const { OFFER_STALL_MS } = await import('../src/phase-trace.mjs');
  let now = 0;
  const events = [];
  const trace = createPhaseTrace({log: event => events.push(event), now: () => now});
  trace.offered({worker:'dot',subject:'holder',callId:'C31',readyIds:['first']});
  now += OFFER_STALL_MS-1;
  trace.offered({worker:'dot',subject:'holder',callId:'replacement',readyIds:['other']});
  now++;
  assert.deepEqual(trace.dueOfferStalls(()=>true),[],'expired first offer does not alert once replaced');
  now += OFFER_STALL_MS-2;
  assert.deepEqual(trace.dueOfferStalls(()=>true),[],'replacement window is a full five minutes');
  now++;
  assert.deepEqual(trace.dueOfferStalls(()=>true),[{worker:'dot',call_id:'replacement',stall_ms:OFFER_STALL_MS}],'replacement alerts on its own call, never the old C31 call');
  assert(!events.some(event=>event.call_id==='C31'),'old C31 call is not retained');
  // Overlapping control: a repeated list sharing an ID keeps the first call.
  trace.offered({worker:'muse',subject:'holder',callId:'overlap-first',readyIds:['a']});
  now += OFFER_STALL_MS-1;
  trace.offered({worker:'muse',subject:'holder',callId:'overlap-again',readyIds:['a','b']});
  now++;
  assert.deepEqual(trace.dueOfferStalls(()=>true),[{worker:'muse',call_id:'overlap-first',stall_ms:OFFER_STALL_MS}],'overlapping repeat preserves the original offer');
}

// A claim replay cannot make an automatically handed, unstarted job look busy.
{
  let now=1000;
  const events=[];
  const trace=createPhaseTrace({log: event=>events.push(event),now:()=>now});
  trace.claimed({requestId:'idle',claimId:'owned',worker:'dot',subject:'holder',handoff:true});
  trace.action({requestId:'idle',tool:'claim',subject:'holder'});
  now+=30000; trace.expired('idle');
  assert.equal(events.at(-1).kind,'claim_expired_before_first_action');
  assert.equal(events.at(-1).claim_age_ms,30000);
  assert.equal(trace.handoffBackingOff('dot'),true);
  assert.equal(trace.handoffBackingOff('muse'),false);
  now+=5*60000;
  assert.equal(trace.handoffBackingOff('dot'),false);
  trace.claimed({requestId:'started',claimId:'next',worker:'dot',subject:'holder',handoff:true});
  trace.action({requestId:'started',tool:'get',subject:'holder'});
  trace.expired('started');
  assert.equal(trace.handoffBackingOff('dot'),false,'a worked lease does not suppress future handoffs');
}

// 1. The trace itself, with a fake clock and log.
{
  let t = Date.parse('2026-11-24T10:00:00.000Z');
  const lines = [];
  const trace = createPhaseTrace({ log: l => lines.push(l), now: () => t, max: 3 });
  const created = '2026-11-24T10:00:00.000Z';
  const item = id => ({ id: `evt_${id}`, request_id: id, wake_kind: 'submit', created_at: created });
  // Fresh claim: wake attempted at +200 ms, receiver answered in 50 ms, worker listed at +4 s, claimed at +6 s, first action at +9 s.
  t += 200; trace.wake({ item: item('a'), worker: 'dot', attemptAt: t, ackMs: 50, status: 204, state: 'delivered' });
  t += 3800; trace.listed(['a']);
  t += 2000; trace.claimed({ requestId: 'a', worker: 'dot', subject: 's1', claimId: 'c1', handoff: false, createdAt: created });
  const claim = lines.find(l => l.kind === 'claim_phase');
  assert.deepEqual([claim.submit_to_wake_ms, claim.wake_ack_ms, claim.wake_to_listed_ms, claim.listed_to_claim_ms, claim.submit_to_claim_ms], [200, 50, 3750, 2000, 6000]);
  assert.equal(claim.handoff, false);
  trace.action({ requestId: 'a', tool: 'get', subject: 's2' });
  assert.equal(lines.filter(l => l.kind === 'claim_first_action').length, 0, 'another subject is not the holder');
  t += 3000; trace.action({ requestId: 'a', tool: 'get', subject: 's1' }); trace.action({ requestId: 'a', tool: 'progress', subject: 's1' });
  const acts = lines.filter(l => l.kind === 'claim_first_action');
  assert.equal(acts.length, 1, 'only the first action is logged');
  assert.deepEqual([acts[0].tool, acts[0].after_claim_ms, acts[0].claim_id], ['get', 3000, 'c1']);
  // Handoff claim: no wake and no listing of its own, so those fields are null, never a made-up number.
  t += 1000; trace.claimed({ requestId: 'h', worker: 'dot', subject: 's1', claimId: 'c2', handoff: true, createdAt: created });
  const ho = lines.filter(l => l.kind === 'claim_phase').at(-1);
  assert.deepEqual([ho.handoff, ho.submit_to_wake_ms, ho.wake_ack_ms, ho.wake_to_listed_ms, ho.listed_to_claim_ms], [true, null, null, null, null]);
  assert.ok(ho.submit_to_claim_ms > 0);
  // A failed attempt leaves its wake and listing behind; the next claim is a finish handoff and must not log them.
  t += 100; trace.wake({ item: item('s'), worker: 'dot', attemptAt: t, ackMs: 10, status: 204, state: 'delivered' });
  trace.listed(['s']);
  t += 1000; trace.claimed({ requestId: 's', worker: 'dot', subject: 's1', claimId: 'c5', handoff: true, createdAt: created });
  const stale = lines.filter(l => l.kind === 'claim_phase').at(-1);
  assert.deepEqual([stale.first_listed_at, stale.wake_attempt_at, stale.wake_to_listed_ms, stale.listed_to_claim_ms], [null, null, null, null], 'a handoff claim ignores timings left by an earlier attempt');
  // Listed before the receiver's answer came back: the order of answer and listing is unknown, so the gap is null, never negative.
  t += 100; const sendAt = t; trace.listed(['o']); t += 25; trace.wake({ item: item('o'), worker: 'dot', attemptAt: sendAt, ackMs: 60, status: 204, state: 'delivered' });
  t += 500; trace.claimed({ requestId: 'o', worker: 'dot', subject: 's1', claimId: 'c6', handoff: false, createdAt: created });
  const early = lines.filter(l => l.kind === 'claim_phase').at(-1);
  assert.equal(early.wake_to_listed_ms, null, 'a listing before the answer has no known gap');
  assert.equal(early.wake_ack_ms, 60);
  // A delivered wake with no recorded answer time keeps the gap unknown instead of counting the answer as instant.
  t += 100; trace.wake({ item: item('n'), worker: 'dot', attemptAt: t, ackMs: null, status: 204, state: 'delivered' });
  t += 400; trace.listed(['n']); t += 100;
  trace.claimed({ requestId: 'n', worker: 'dot', subject: 's1', claimId: 'c7', handoff: false, createdAt: created });
  const noAck = lines.filter(l => l.kind === 'claim_phase').at(-1);
  assert.deepEqual([noAck.wake_ack_ms, noAck.wake_to_listed_ms], [null, null]);
  const firstProgress = { requestId: 'dispatched', claimId: 'fixture-claim', claimedAt: '2026-11-24T10:00:06.125Z', first: true };
  const prefix = 'dispatched_at=2026-11-24T10:00:02Z fixture';
  trace.progress({ ...firstProgress, note: prefix });
  trace.progress({ ...firstProgress, first: false, note: prefix });
  trace.progress({ ...firstProgress, requestId: 'unprefixed', note: 'working' });
  trace.progress({ ...firstProgress, requestId: 'bad-date', note: 'dispatched_at=2026-02-30T10:00:02Z fixture' });
  trace.progress({ ...firstProgress, requestId: 'future', note: 'dispatched_at=2026-11-24T11:00:02Z fixture' });
  trace.progress({ ...firstProgress, requestId: 'missing', claimedAt: null, note: prefix });
  const dispatch = lines.filter(l => l.kind === 'claim_dispatch');
  assert.deepEqual(dispatch[0], { kind: 'claim_dispatch', source: 'worker_note', request_id: 'dispatched', claim_id: 'fixture-claim',
    dispatched_at: '2026-11-24T10:00:02Z', claimed_at: '2026-11-24T10:00:06.125Z', gap_ms: 4125 });
  assert.deepEqual(dispatch.map(l => [l.request_id, l.gap_ms]), [['dispatched', 4125], ['future', null], ['missing', null]]);
  // A failed wake logs a null answer time and is not remembered as a delivery.
  trace.wake({ item: item('f'), worker: 'dot', attemptAt: t, ackMs: null, status: null, state: 'failed' });
  const failed = lines.at(-1);
  assert.deepEqual([failed.kind, failed.ack_ms, failed.state], ['wake_delivery', null, 'failed']);
  trace.claimed({ requestId: 'f', worker: 'dot', subject: 's1', claimId: 'c3', handoff: false, createdAt: created });
  assert.equal(lines.filter(l => l.kind === 'claim_phase').at(-1).submit_to_wake_ms, null);
  // The memory is bounded: with max 3, the oldest listing is dropped.
  trace.listed(['l1', 'l2', 'l3', 'l4']);
  trace.claimed({ requestId: 'l1', worker: 'dot', subject: 's1', claimId: 'c4', handoff: false, createdAt: created });
  assert.equal(lines.filter(l => l.kind === 'claim_phase').at(-1).first_listed_at, null, 'an evicted listing reads as unknown');
  pass('phase trace: gaps are exact, handoff and unknown steps are null, first action is logged once for the holder, memory is bounded');
}

// 2. Against a real server: list_pending, claim and the first call after it each leave their line in the request log.
const bridges = [];
try {
  const b = await startBridge('trace', { }, null);
  bridges.push(b);
  await b.submit('req_trace_a');
  await b.ok('list_pending');
  const claimWindowStart = Date.now();
  const job = await b.ok('claim', { request_id: 'req_trace_a', claimant: 'fixture-worker' });
  const claimWindowEnd = Date.now();
  await sleep(300);
  await b.ok('get', { request_id: 'req_trace_a' });
  // A retried claim is not a new claim.
  await b.ok('claim', { request_id: 'req_trace_a', claimant: 'fixture-worker' });
  const prefix = 'dispatched_at=2026-11-24T10:00:02Z';
  await b.ok('progress', { request_id: job.request_id, claim_id: job.claim_id, note: prefix + ' first' });
  await b.ok('progress', { request_id: job.request_id, claim_id: job.claim_id, note: prefix + ' second' });
  await b.finish(job); // the fixture bridge admits one claim at a time
  const plain = await b.claimNew('req_trace_plain');
  await b.ok('progress', { request_id: plain.request_id, claim_id: plain.claim_id, note: 'no timestamp' });
  await b.ok('progress', { request_id: plain.request_id, claim_id: plain.claim_id, note: prefix + ' too late' });
  const lines = b.requestLog();
  const dispatch = lines.filter(l => l.kind === 'claim_dispatch');
  assert.deepEqual(dispatch.map(l => [l.request_id, l.claim_id, l.dispatched_at]), [
    [job.request_id, job.claim_id, '2026-11-24T10:00:02Z'],
  ]);
  // The stamp is fixed in the past and the claim just happened, so the gap must be a known positive number; a missing claim time would give null here.
  const claimedMs = Date.parse(dispatch[0].claimed_at);
  assert.ok(claimedMs >= claimWindowStart - 1000 && claimedMs <= claimWindowEnd + 1000, 'claimed_at falls inside the window around the claim call (1 s clock slack)');
  assert.ok(Number.isInteger(dispatch[0].gap_ms) && dispatch[0].gap_ms > 0, `gap_ms must be a positive integer, got ${dispatch[0].gap_ms}`);
  assert.equal(dispatch[0].source, 'worker_note');
  const phase = lines.filter(l => l.kind === 'claim_phase' && l.request_id === 'req_trace_a');
  assert.equal(phase.length, 1, JSON.stringify(phase));
  assert.equal(phase[0].claim_id, job.claim_id);
  assert.equal(phase[0].handoff, false);
  assert.ok(phase[0].first_listed_at && phase[0].listed_to_claim_ms >= 0, JSON.stringify(phase[0]));
  assert.ok(phase[0].submit_to_claim_ms >= phase[0].listed_to_claim_ms);
  const first = lines.filter(l => l.kind === 'claim_first_action' && l.request_id === 'req_trace_a');
  assert.equal(first.length, 1, JSON.stringify(first));
  assert.equal(first[0].tool, 'get');
  assert.ok(first[0].after_claim_ms >= 250, JSON.stringify(first[0]));
  pass('server: list_pending, claim and the first call after it write claim_phase and claim_first_action once; a claim retry writes none');
} finally {
  await Promise.all(bridges.map(b => b.stop()));
}
// 9. A failing log write is contained: no throw from any trace call, and the state still advances.
{
  const { createPhaseTrace: make, SILENCE_MS: quiet } = await import('../src/phase-trace.mjs');
  let t = 1000, fail = true;
  const lines = [];
  const trace = make({ log: l => { if (fail) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); lines.push(l); }, now: () => t });
  const item = { id: 'e1', request_id: 'rq', created_at: '2026-11-24T10:00:00.000Z' };
  trace.wake({ item, worker: 'w', attemptAt: t, ackMs: 5, status: 200, state: 'delivered' });
  trace.claimed({ requestId: 'rq', worker: 'w', subject: 's', claimId: 'c', handoff: false, createdAt: item.created_at });
  t += quiet + 1;
  trace.action({ requestId: 'rq', tool: 'get', subject: 's' });
  t += 10;
  trace.action({ requestId: 'rq', tool: 'finish', subject: 's' });
  fail = false;
  trace.claimed({ requestId: 'rq2', worker: 'w', subject: 's', claimId: 'c2', handoff: false, createdAt: item.created_at });
  assert.deepEqual(lines.map(l => l.kind), ['claim_phase'], 'logging resumes after the failure and the finished claim is gone');
  console.log('PASS phase-trace log failure contained');
}
console.log('PASS phase-trace');
