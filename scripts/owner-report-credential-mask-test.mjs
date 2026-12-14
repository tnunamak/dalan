// Exact replay is private to the original owner; the worker view is still masked. Fixture values are synthetic.
import assert from 'node:assert/strict';
import { DotBridgeAdapter } from './conformance/adapter-dot-bridge.mjs';

const TOKEN = 'ghp_' + 'Q'.repeat(36);
const adapter = new DotBridgeAdapter({});
const ok = r => { assert.equal(r.error, undefined, JSON.stringify(r)); assert.ok(r.value); return r.value; };
try {
  await adapter.init(); await adapter.reset();
  const job = 'mask', id = adapter.requestId(job), owner = adapter.ownerToken(job);
  const assignment = { schema_version: 1, request_id: id, brief: 'Read a file', inputs: [], execution_scope: 'read-only', expected_output: 'text' };
  ok(await adapter.admin('POST', '/submit', {consumer:'owner-digest', assignment, delivery: 'none', owner_token: owner }));
  const grant = ok(await adapter.mcp('W1', 'claim', { request_id: id, claimant: 'W1', acquisition_id: 'mask-acq', lease_ms: 60000 }));
  const finish = { request_id: id, claim_id: grant.claim_id, outcome: 'completed', summary: `found ${TOKEN}`, result: `the key is ${TOKEN}` };
  ok(await adapter.mcp('W1', 'finish', finish));
  const stored = adapter.q('SELECT summary,result FROM reports WHERE request_id=?', id)[0];
  assert.ok(stored.result.includes(TOKEN), 'the database keeps the exact text');
  const got = ok(await adapter.admin('GET', `/get?id=${id}&peek=1`, undefined, owner));
  assert.equal(got.report.result,finish.result);
  assert.equal(got.report.summary,finish.summary);
  assert.equal(got.owner_report_exact,true);
  const worker=ok(await adapter.mcp('W1','get',{request_id:id}));
  assert.ok(!JSON.stringify(worker).includes(TOKEN),'worker get must not expose exact owner report');
  const waited = ok(await adapter.admin('GET', `/wait?id=${id}&timeout=1&peek=1`, undefined, owner));
  assert.equal(waited.report_summary,finish.summary);
  assert.equal(waited.report_result,finish.result);
  const wrong=await adapter.admin('GET', `/get?id=${id}&peek=1`,undefined,'wrong-owner-token');
  assert.ok(!JSON.stringify(wrong).includes(TOKEN),'wrong owner cannot read exact report');
  const again = await adapter.mcp('W1', 'finish', finish);
  assert.equal(again.error, undefined, 'a retried finish with the same body is still recognised');
  console.log('owner report exact replay and worker masking: ok');
} finally { await adapter.close(); }
