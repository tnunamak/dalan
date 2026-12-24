#!/usr/bin/env node
// v3 W6.1 "Revocation and finish", row W6a-17. "Worker revoke removes future offers, reads, writes and launches ... In-flight
// revoke fences mediated rights ... a W4 terminal receipt, role revoke or retired accounting seat is never by itself physical
// stop or capacity evidence. W5 finish already authoritatively committed before revoke remains the original result."
//
// A real bridge process pairs a worker through the real OAuth path. The worker claims a job. The owner removes the worker.
// From that moment every mediated call on that claim is refused with the typed reason, the job is cancelled
// `worker_authority_revoked`, a result committed before the removal is still the original result, and (Amendment 6) the
// fence is not stop evidence: the job's lane is not handed to other work as if the worker had stopped.
//
// The first test removes the worker the way an owner does (`dalan worker remove`). That also revokes the worker's connection,
// so the second test removes the worker from the roster and tells the service WITHOUT revoking the connection. The worker's
// token still authenticates there (the service holds the roster it started with), so only the fence on the claimed job can
// refuse the calls. It is the test that fails when the fence is removed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { Bridge, repo } from './w6a-bridge-fixture.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { removeWorker, LEGACY_PROFILE } from '../src/workers.mjs';
import { Store } from '../src/store.mjs';
import { until, childOutput } from '../src/test-support/until.mjs';
import { defineProtocolRetentionInTransaction } from '../src/protocol-retention.mjs';

const job = id => ({ schema_version: 1, request_id: id, brief: 'Pick a label.', inputs: [], expected_output: 'One label', execution_scope: 'read-only' });
const submit = (bridge, id, worker) => {
  const out = bridge.cli(['submit', '--stdin', '--json', '--worker', worker], JSON.stringify(job(id)));
  assert.equal(out.code, 0, out.stderr + out.stdout);
};
const claim = async (bridge, access, id, worker) => {
  const out = await bridge.tool(access, 'claim', { request_id: id, claimant: worker });
  assert.equal(out.error, false, out.text);
  return JSON.parse(out.text).claim_id;
};
const assignment = (bridge, id) => bridge.sql('SELECT status,cancelled_reason FROM assignments WHERE request_id=?', id).map(r => ({ ...r }))[0];
// The owner's admin socket, as `dalan worker remove` reaches it.
const adminPost = (bridge, route, body) => new Promise((resolve, reject) => {
  const data = JSON.stringify(body);
  const key = fs.readFileSync(path.join(bridge.config, 'operator.key'), 'utf8').trim();
  const req = http.request({ socketPath: adminSocketPath(bridge.data), path: route, method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-operator-key': key } },
  res => { let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || '{}') })); });
  req.on('error', reject); req.end(data);
});
// A call made with the worker's own token. A revoked connection answers 401 with no body, which is also a refusal.
async function call(bridge, bearer, name, args) {
  const res = await fetch(bridge.resource, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  const raw = await res.text();
  let body = null; try { body = JSON.parse(raw); } catch { /* an empty refusal */ }
  return { status: res.status, error: res.status >= 400 || body === null || body.error !== undefined || body.result?.isError === true, text: body?.result?.content?.[0]?.text ?? body?.error?.message ?? raw };
}
// Every mediated call a claim can make, each with the claim's own credential.
const CALLS = (id, claim_id) => [
  ['progress', { request_id: id, claim_id, note: 'still working' }],
  ['checkpoint', { request_id: id, claim_id, key: 'step1', summary: 'half done' }],
  ['release', { request_id: id, claim_id, epoch: 1, note: 'giving it back' }],
  ['finish', { request_id: id, claim_id, outcome: 'completed', summary: 'done', result: 'Late result.' }],
];
async function assertEveryCallRefused(bridge, access, id, claim_id) {
  for (const [name, args] of CALLS(id, claim_id)) {
    const out = await call(bridge, access, name, args);
    assert.equal(out.error, true, `${name} must be refused after the worker was removed: ${out.status} ${out.text}`);
  }
}
function assertNothingWritten(bridge, id) {
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM reports WHERE request_id=?', id)[0].n, 0, 'no report was kept for the fenced claim');
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM job_questions WHERE request_id=?', id)[0].n, 0, 'no question was recorded for the fenced claim');
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM progress WHERE request_id=?', id)[0].n, 0, 'no progress was recorded for the fenced claim');
}
// Amendment 6: the fence is never stop evidence. A run is released on the fence basis, recorded as that basis and never as
// `stop_proved`, with a residual when the worker may act outside Dalan (a workers.json entry that says nothing counts as
// that). The run of a worker the service no longer has is held until stop proof or retirement. Either way the job is not
// offered again.
function assertFenceIsNotStopEvidence(bridge, id, { held, residual = null }) {
  const holds = bridge.sql('SELECT resolution,resolved_at,reason,residual FROM stop_unproved_holds WHERE request_id=?', id).map(r => ({ ...r }));
  assert.equal(holds.length, 1, 'the fence recorded one decision about the run');
  assert.notEqual(holds[0].resolution, 'stop_proved', 'a fence is not stop evidence');
  assert.match(holds[0].reason, /worker_authority_revoked/);
  if (held) assert.equal(holds[0].resolved_at, null, 'the run stays held, so its lane is not freed');
  else assert.deepEqual([holds[0].resolution, holds[0].residual], ['epoch_fenced_no_outside_effect', residual], 'released only on the recorded fence basis');
  assert.equal(assignment(bridge, id).status, 'cancelled', 'a cancelled job is not offered to another worker');
  assert.doesNotMatch(JSON.stringify(bridge.cli(['get', id, '--json']).json()), /"compute_stopped":true/);
}

test('owner removes a worker: its queued job settles, its claimed job is fenced, an earlier finished result stays', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-rm-'));
  const bridge = new Bridge(root, { lark: {}, duet: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const { access } = await bridge.pair('lark');

  submit(bridge, 'req_done', 'lark'); const doneClaim = await claim(bridge, access, 'req_done', 'lark');
  const finished = await bridge.tool(access, 'finish', { request_id: 'req_done', claim_id: doneClaim, outcome: 'completed', summary: 'kept', result: 'Original result.' });
  assert.equal(finished.error, false, finished.text);
  submit(bridge, 'req_held', 'lark'); const heldClaim = await claim(bridge, access, 'req_held', 'lark');
  submit(bridge, 'req_queued', 'lark');
  submit(bridge, 'req_other', 'duet');

  const removed = bridge.cli(['worker', 'remove', 'lark', '--json']);
  assert.equal(removed.code, 0, removed.stderr + removed.stdout);

  assert.deepEqual(assignment(bridge, 'req_queued'), { status: 'cancelled', cancelled_reason: 'worker_authority_revoked' });
  assert.deepEqual(assignment(bridge, 'req_held'), { status: 'cancelled', cancelled_reason: 'worker_authority_revoked' }, 'the claimed job is fenced with the typed reason');
  assert.equal(assignment(bridge, 'req_done').status, 'finished', 'a finish committed before the removal stays');
  assert.equal(bridge.sql('SELECT result FROM reports WHERE request_id=?', 'req_done')[0].result, 'Original result.');
  assert.equal(assignment(bridge, 'req_other').status, 'queued', 'another worker\'s job is untouched');
  await assertEveryCallRefused(bridge, access, 'req_held', heldClaim);
  assertNothingWritten(bridge, 'req_held');
  assertFenceIsNotStopEvidence(bridge, 'req_held', { held: false, residual: 'worker_unmediated_effects_possible' });
});

test('the fence alone refuses the claim: removed from the roster, connection left live', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-rm-'));
  const bridge = new Bridge(root, { lark: {}, duet: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const { access } = await bridge.pair('lark');
  submit(bridge, 'req_held', 'lark'); const heldClaim = await claim(bridge, access, 'req_held', 'lark');
  // Before the removal the claim works: the refusals below are caused by the removal alone.
  const before = await bridge.tool(access, 'progress', { request_id: 'req_held', claim_id: heldClaim, note: 'before removal' });
  assert.equal(before.error, false, before.text);
  const progressBefore = bridge.sql('SELECT COUNT(*) AS n FROM progress WHERE request_id=?', 'req_held')[0].n;

  removeWorker(path.join(bridge.config, 'workers.json'), 'lark');
  const told = await adminPost(bridge, '/worker/removed', { worker: 'lark' });
  assert.equal(told.status, 200, JSON.stringify(told.body));
  assert.deepEqual(told.body.fenced, ['req_held'], 'the reply names the claimed job it fenced');
  const live = bridge.cli(['connect', 'list', '--json']).json();
  assert.deepEqual(live.connections.filter(c => c.worker === 'lark').map(c => c.revoked_at), [null], 'fixture: the connection is still live');

  assert.deepEqual(assignment(bridge, 'req_held'), { status: 'cancelled', cancelled_reason: 'worker_authority_revoked' });
  for (const [name, args] of CALLS('req_held', heldClaim)) {
    const out = await call(bridge, access, name, args);
    assert.equal(out.error, true, `${name} must be refused: ${out.status} ${out.text}`);
    assert.equal(out.status, 200, `${name} reached the tool and was refused there, not at the door`);
    console.log(`REFUSAL ${name}: ${out.text.replace(/\s+/g, ' ').slice(0, 220)}`);
    // The late finish says why; the job's own status and lifecycle say it for every call (checked below).
    if (name === 'finish') assert.match(out.text, /worker_authority_revoked/, `finish names the typed reason: ${out.text}`);
  }
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM progress WHERE request_id=?', 'req_held')[0].n, progressBefore, 'no write after the removal');
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM reports WHERE request_id=?', 'req_held')[0].n, 0);
  assertFenceIsNotStopEvidence(bridge, 'req_held', { held: false, residual: 'worker_unmediated_effects_possible' });
  assert.ok(bridge.sql("SELECT 1 FROM lifecycle_events WHERE request_id=? AND type='cancelled' AND reason=? AND actor='system'", 'req_held', 'worker_authority_revoked').length, 'the lifecycle records the typed reason');
  // Telling the service again changes nothing and does not fence the job a second time.
  const again = await adminPost(bridge, '/worker/removed', { worker: 'lark' });
  assert.deepEqual(again.body.fenced, []);
});

test('a worker that declared it cannot act outside Dalan is released on the recorded fence basis, still not as stopped', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-rm-'));
  const bridge = new Bridge(root, { lark: { unmediated_effects: false }, duet: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const { access } = await bridge.pair('lark');
  submit(bridge, 'req_held', 'lark'); await claim(bridge, access, 'req_held', 'lark');
  removeWorker(path.join(bridge.config, 'workers.json'), 'lark');
  const told = await adminPost(bridge, '/worker/removed', { worker: 'lark' });
  assert.deepEqual(told.body.fenced, ['req_held']);
  assert.deepEqual(told.body.held, []);
  assertFenceIsNotStopEvidence(bridge, 'req_held', { held: false });
});

test('removed while the service was stopped: the next start fences the claimed job and settles the queued one', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-rm-'));
  const bridge = new Bridge(root, { lark: {}, duet: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const { access } = await bridge.pair('lark');
  submit(bridge, 'req_held', 'lark'); await claim(bridge, access, 'req_held', 'lark');
  submit(bridge, 'req_queued', 'lark'); submit(bridge, 'req_other', 'duet');
  await bridge.stop();
  // `dalan worker remove` with no running service edits workers.json and nothing else.
  removeWorker(path.join(bridge.config, 'workers.json'), 'lark');
  assert.equal(assignment(bridge, 'req_held').status, 'claimed', 'fixture: nothing is fenced while the service is stopped');
  bridge.child = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env: bridge.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let ready = false;
  bridge.child.stdout.on('data', b => { if (/MCP listening on/.test(String(b))) ready = true; });
  bridge.child.stderr.on('data', b => { bridge.stderr += b; });
  await until(() => ready || bridge.child.exitCode !== null, childOutput(bridge.child), { timeoutMs: 20000, label: 'the awaited output' }).catch(() => {});
  assert.ok(ready, `bridge did not restart: ${bridge.stderr}`);
  assert.deepEqual(assignment(bridge, 'req_held'), { status: 'cancelled', cancelled_reason: 'worker_authority_revoked' });
  assert.deepEqual(assignment(bridge, 'req_queued'), { status: 'cancelled', cancelled_reason: 'worker_authority_revoked' });
  assert.equal(assignment(bridge, 'req_other').status, 'queued');
  assertFenceIsNotStopEvidence(bridge, 'req_held', { held: true });
});

test('a claimed job that cannot be fenced now is held and listed, the others settle, and a later sweep fences it', t => {
  const store = new Store(':memory:', { destinationProfile: () => LEGACY_PROFILE });
  t.after(() => store.db.close());
  const make = id => {
    store.submit({ schema_version: 1, request_id: id, brief: 'Fixture work.', inputs: [], expected_output: 'One result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'fixture owner');
  };
  make('job_ok'); make('job_uncertain');
  for (const id of ['job_ok', 'job_uncertain']) {
    store.claim(id, 'native run', 'local-principal', 4);
  }
  // A result notice whose delivery is uncertain must be reconciled before the job can be cancelled.
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,state,created_at) VALUES('n_uncertain','result','job_uncertain','uncertain',?)").run(store.stamp());
  const first = store.settleRevokedWorkerJobsReport({ worker: 'dot' });
  assert.deepEqual([first.settled, first.fenced], [[], ['job_ok']]);
  assert.deepEqual(first.held.map(h => [h.request_id, h.status, h.worker]), [['job_uncertain', 'claimed', 'dot']]);
  assert.match(first.held[0].error, /uncertain_delivery/);
  assert.equal(store.get('job_uncertain').status, 'claimed', 'the held job is left as it was');
  assert.equal(store.get('job_ok').cancelled_reason, 'worker_authority_revoked');
  store.db.prepare("UPDATE notifications SET state='delivered' WHERE id='n_uncertain'").run();
  const again = store.settleRevokedWorkerJobsReport({ worker: 'dot' });
  assert.deepEqual([again.fenced, again.held], [['job_uncertain'], []], 'the next sweep fences it once its delivery is reconciled');
});

test('a removed worker\'s queued and claimed protocol jobs each record a cancelled event, so a requester waiting on the job sees the end', t => {
  const store = new Store(':memory:', { destinationProfile: () => LEGACY_PROFILE });
  t.after(() => store.db.close());
  for (const id of ['proto_queued', 'proto_claimed']) {
    store.submit({ schema_version: 1, request_id: id, brief: 'Fixture work.', inputs: [], expected_output: 'One result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'fixture owner');
    // Claimed first, then given the rows a protocol submission writes in its transaction (a protocol claim needs a keyed
    // command, which this store-level fixture does not model).
    if (id === 'proto_claimed') store.claim(id, 'native run', 'local-principal', 4);
    store.transaction(() => {
      store.db.prepare('INSERT INTO protocol_jobs VALUES(?,?)').run(id, JSON.stringify({ destination: 'none', retain_until_ms: store.nowMs() + 86400000 }));
      defineProtocolRetentionInTransaction(store, id);
      store.protocolCommands().initialize(id, 1);
      store.protocolEventInTransaction(id, 'submitted', {}, 0);
    });
  }
  const report = store.settleRevokedWorkerJobsReport({ worker: 'dot' });
  assert.deepEqual([report.settled, report.fenced, report.held], [['proto_queued'], ['proto_claimed'], []]);
  for (const id of ['proto_queued', 'proto_claimed']) {
    const events = store.db.prepare("SELECT event_type,details FROM protocol_events WHERE request_id=? AND event_type='cancelled'").all(id);
    assert.equal(events.length, 1, `${id} has one cancelled event`);
    assert.equal(JSON.parse(events[0].details).reason, 'worker_authority_revoked');
  }
});
