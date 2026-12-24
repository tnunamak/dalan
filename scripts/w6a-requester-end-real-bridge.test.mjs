#!/usr/bin/env node
// v3 W6.1 "Revocation and finish", row W6a-18: "Requester authority revoked before acceptance cancels its still-queued work and
// fences still-claimed work in the W6 v1 route". scripts/w6a-requester-end-fences.test.mjs proves the Store half;
// scripts/relationship-lifecycle-e2e.mjs proves a finished result and the late finish. This test runs the whole path through a real
// bridge process paired over OAuth: `dalan relationships end`, then every mediated call the worker can make on a claim.
//
// Not covered here, and left to the W6b read-gate build (w6b38-revoked-requester-read-1215): whether a result or read credential
// of the ended requester still opens a read. The test prints what the bridge does today and asserts nothing about it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Bridge } from './w6a-bridge-fixture.mjs';

const job = id => ({ schema_version: 1, request_id: id, brief: 'Pick a label.', inputs: [], expected_output: 'One label', execution_scope: 'read-only' });
async function call(bridge, bearer, name, args) {
  const res = await fetch(bridge.resource, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  const raw = await res.text();
  let body = null; try { body = JSON.parse(raw); } catch { /* an empty refusal */ }
  return { status: res.status, error: res.status >= 400 || body === null || body.error !== undefined || body.result?.isError === true, text: body?.result?.content?.[0]?.text ?? body?.error?.message ?? raw };
}

test('ending the requester relationship cancels its queued job, fences its claimed job, refuses every claim call, and keeps a finished result', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-end-'));
  const bridge = new Bridge(root, { lark: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const { access } = await bridge.pair('lark');
  const submit = id => assert.equal(bridge.cli(['submit', '--stdin', '--json', '--worker', 'lark'], JSON.stringify(job(id))).code, 0);
  const claim = async id => JSON.parse((await bridge.tool(access, 'claim', { request_id: id, claimant: 'lark' })).text).claim_id;
  for (const id of ['req_end_done', 'req_end_held', 'req_end_queued']) submit(id);
  const doneClaim = await claim('req_end_done');
  assert.equal((await bridge.tool(access, 'finish', { request_id: 'req_end_done', claim_id: doneClaim, outcome: 'completed', summary: 'kept', result: 'KEPT-RESULT' })).error, false);
  const heldClaim = await claim('req_end_held');
  assert.equal((await call(bridge, access, 'progress', { request_id: 'req_end_held', claim_id: heldClaim, note: 'before the end' })).error, false, 'fixture: the claim works before the end');
  const progressBefore = bridge.sql('SELECT COUNT(*) AS n FROM progress WHERE request_id=?', 'req_end_held')[0].n;

  const relationship = bridge.sql('SELECT relationship_id FROM relationships WHERE counterpart_ref=?', 'lark')[0].relationship_id;
  const ended = bridge.cli(['relationships', 'end', relationship, '--json']);
  assert.equal(ended.code, 0, ended.stderr + ended.stdout);
  const result = ended.json();
  assert.deepEqual([result.cancelled, result.fenced, result.held], [1, 1, []], 'one queued job cancelled, one claimed job fenced, nothing held');
  assert.ok(result.relationship.ended_at);

  const row = id => bridge.sql('SELECT status,cancelled_reason FROM assignments WHERE request_id=?', id).map(r => ({ ...r }))[0];
  assert.deepEqual(row('req_end_queued'), { status: 'cancelled', cancelled_reason: 'requester_authority_revoked' });
  assert.deepEqual(row('req_end_held'), { status: 'cancelled', cancelled_reason: 'requester_authority_revoked' });
  assert.deepEqual(row('req_end_done'), { status: 'finished', cancelled_reason: null }, 'a finished result is not fenced');
  assert.equal(bridge.sql('SELECT result FROM reports WHERE request_id=?', 'req_end_done')[0].result, 'KEPT-RESULT');

  // The worker's token is still valid (ending a requester does not revoke the worker), so each refusal below comes from the fence.
  for (const [name, args] of [
    ['progress', { request_id: 'req_end_held', claim_id: heldClaim, note: 'after the end' }],
    ['checkpoint', { request_id: 'req_end_held', claim_id: heldClaim, key: 'step1', summary: 'half done' }],
    ['release', { request_id: 'req_end_held', claim_id: heldClaim, epoch: 1 }],
    ['finish', { request_id: 'req_end_held', claim_id: heldClaim, outcome: 'completed', summary: 'late', result: 'LATE' }],
    ['claim', { request_id: 'req_end_queued', claimant: 'lark' }],
  ]) {
    const out = await call(bridge, access, name, args);
    assert.equal(out.status, 200, `${name} reached the tool and was refused there`);
    assert.equal(out.error, true, `${name} must be refused after the end: ${out.text}`);
  }
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM progress WHERE request_id=?', 'req_end_held')[0].n, progressBefore, 'no write after the end');
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM reports WHERE request_id=?', 'req_end_held')[0].n, 0, 'the late finish kept no report');
  assert.equal(row('req_end_queued').status, 'cancelled', 'a cancelled queued job was not claimed by the refused claim');

  // Amendment 6: the fence is not stop evidence. This worker's entry says nothing, so it counts as able to act outside Dalan:
  // the run is released on the fence basis, and the record says it may have acted.
  const holds = bridge.sql('SELECT resolution,residual FROM stop_unproved_holds WHERE request_id=?', 'req_end_held').map(r => ({ ...r }));
  assert.deepEqual(holds, [{ resolution: 'epoch_fenced_no_outside_effect', residual: 'worker_unmediated_effects_possible' }]);

  // A new job on the ended relationship is refused before anything is queued.
  const again = bridge.cli(['submit', '--stdin', '--json', '--worker', 'lark'], JSON.stringify(job('req_end_after')));
  assert.notEqual(again.code, 0, again.stdout);
  assert.match(again.stdout + again.stderr, /relationship_ended/);
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM assignments WHERE request_id=?', 'req_end_after')[0].n, 0);

  // What a read of the finished job does today. Printed for the W6b read-gate build; no assertion, because that build decides it.
  const read = bridge.cli(['get', 'req_end_done', '--json']);
  console.log(`OBSERVED read after the end (owner receipt token, finished job): exit ${read.code}, report ${read.stdout.includes('KEPT-RESULT') ? 'returned' : 'not returned'}`);
});
