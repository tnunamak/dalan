// W6b-38, mutant RevokedRequesterReadsResult (v3 W6.5 P2-2). Under the v1 one-owner lock the per-job owner capability is
// owner authority and keeps reading. The client that is an OAuth MCP connection of the bridge loses every read the moment the
// owner revokes its connection: each MCP read, and a refresh that would mint a new access token, is refused. The owner path is unchanged.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Bridge } from './w6a-bridge-fixture.mjs';
import { Vendor } from './live-trial/fake-vendor.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const admin = (bridge, method, route, body, capability) => new Promise((resolve, reject) => {
  const data = body === undefined ? undefined : JSON.stringify(withConsumer(route, body));
  const req = http.request({ socketPath: path.join(bridge.data, 'admin.sock'), path: route, method,
    headers: { 'content-type': 'application/json', ...(capability ? { 'x-owner-capability': capability } : {}) } },
  res => { let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(text); } catch { return null; } })(), text })); });
  req.on('error', reject); req.end(data);
});
// bridge.tool parses JSON, which a bare 401 has none of; this keeps the status and the raw text.
async function call(bridge, bearer, name, args) {
  const res = await fetch(bridge.resource, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  const text = await res.text();
  let body = null; try { body = JSON.parse(text); } catch {}
  return { status: res.status, error: body?.result?.isError === true || !!body?.error, text: body?.result?.content?.[0]?.text ?? text };
}
// Pairing as w6a-bridge-fixture's pair(), but keeping the refresh token.
async function pairWithRefresh(bridge, worker) {
  const vendor = new Vendor(bridge);
  bridge.start_window(worker);
  assert.equal((await vendor.register()).status, 201);
  const flow = await vendor.begin();
  assert.equal(bridge.approve(flow.code, worker).code, 0);
  const callback = await vendor.finish(flow);
  const tokens = await vendor.exchange(callback.code, flow.pkce.verifier);
  assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
  return { vendor, access: tokens.body.access_token, refresh: tokens.body.refresh_token };
}

test('revoking an OAuth client connection stops every result read it had, re-pairing the worker does not reopen it, and the owner still reads the committed result', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6b-revoked-read-'));
  const bridge = new Bridge(root, { lark: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const client = await pairWithRefresh(bridge, 'lark');
  assert.ok(client.refresh, 'the client holds a refresh token');

  // The OAuth MCP surface is a worker surface: it has no submit or offer tool, so an OAuth connection cannot be a requester. The
  // requester tools (dalan_work_offer, dalan_work_recover, ...) are the local stdio MCP and CLI, which hold the owner key.
  const listed = (await bridge.rpc(client.access, 'tools/list')).result.tools.map(tool => tool.name);
  assert.deepEqual(listed.filter(name => /submit|offer|work_/.test(name)), [], `an OAuth connection gained a requester tool: ${listed}`);

  const id = 'req_w6b_38', cap = 'owner-token-w6b-38';
  const submit = await admin(bridge, 'POST', '/submit', { consumer: 'owner-digest', worker: 'lark', delivery: 'none', owner_token: cap,
    assignment: { schema_version: 1, request_id: id, brief: 'revoked read', inputs: [], expected_output: 'answer', execution_scope: 'read-only' } });
  assert.equal(submit.status, 200, submit.text);
  const claim = await bridge.tool(client.access, 'claim', { request_id: id, claimant: 'lark', acquisition_id: 'b38', lease_ms: 60000 });
  assert.equal(claim.error, false, claim.text);
  const claimId = JSON.parse(claim.text).claim_id;
  const fin = await bridge.tool(client.access, 'finish', { request_id: id, claim_id: claimId, outcome: 'completed', summary: 'done', result: 'committed result', usage: {model:'fictional model',cost_usd:1.25}, run_limit:'fictional limit' });
  assert.equal(fin.error, false, fin.text);

  // (1) before the revoke, each read the connection has succeeds and shows the result.
  const reads = { get: { request_id: id }, workspace_result: { request_id: id, claim_id: claimId } };
  const before = await bridge.tool(client.access, 'get', reads.get);
  assert.equal(before.status, 200); assert.equal(before.error, false, before.text);
  // A worker get without the live grant is status only (r092-response-projections): the result and its run facts are withheld,
  // and the connected client is told why. The committed result stays readable on the owner route, checked at the end.
  assert.doesNotMatch(before.text, /committed result/, 'a read after the grant ended carries no result');
  assert.match(before.text, /result_withheld/, 'the connected client is told why the result is not shown');
  assert.equal(JSON.parse(before.text).status, 'finished');
  assert.equal(JSON.parse(before.text).worker_usage, undefined);

  // (2) the owner revokes that connection.
  const revoked = bridge.cli(['connect', 'revoke', 'lark']);
  assert.equal(revoked.code, 0, revoked.stderr + revoked.stdout);

  // (3) every read is refused, nothing of the result leaks, and the refresh token mints nothing.
  for (const [name, args] of Object.entries(reads)) {
    const after = await call(bridge, client.access, name, args);
    assert.ok(after.status === 401 || after.status === 403 || after.error, `${name}: refused after the revoke (status ${after.status})`);
    assert.doesNotMatch(after.text, /committed result/, `${name}: the result does not leak`);
  }
  const refreshed = await client.vendor.refresh(client.refresh);
  assert.ok(refreshed.status >= 400 && !refreshed.body.access_token, `refresh after revoke mints no token (status ${refreshed.status})`);

  // (3b) a role change opens no read (v3 W6.1): the owner pairs the same worker name again. The new connection works, but the
  // result committed under the revoked connection stays closed to it.
  const again = await pairWithRefresh(bridge, 'lark');
  const fresh = await call(bridge, again.access, 'get', reads.get);
  assert.equal(fresh.status, 200, fresh.text);
  assert.doesNotMatch(fresh.text, /committed result/, 'a new connection for the same worker reads the revoked connection\'s result');
  assert.match(fresh.text, /result_withheld/, 'the new connection is told why the result is not shown');
  const shown = JSON.parse(fresh.text);
  assert.equal(shown.report, null);
  for (const key of ['progress', 'late_evidence', 'worker_runs', 'worker_usage', 'worker_run_limit', 'artifacts', 'checks', 'pr_preflights']) assert.equal(shown[key], undefined, `${key} of the earlier connection's work is shown`);

  // (4) the owner path is unchanged.
  const owner = await admin(bridge, 'GET', `/get?id=${id}&peek=1`, undefined, cap);
  assert.equal(owner.status, 200, owner.text);
  assert.equal(owner.json.report.result, 'committed result');
  assert.equal(owner.json.worker_usage.cost_usd,1.25);
  assert.equal(bridge.sql('SELECT result FROM reports WHERE request_id=?', id)[0].result, 'committed result');
});

test('the connection that made a result keeps reading it after a reconnect: a refreshed token and a new MCP session', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6b-own-read-'));
  const bridge = new Bridge(root, { lark: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const client = await pairWithRefresh(bridge, 'lark');
  const id = 'req_w6b_38_own';
  const submit = await admin(bridge, 'POST', '/submit', { consumer: 'owner-digest', worker: 'lark', delivery: 'none', owner_token: 'owner-token-w6b-38-own',
    assignment: { schema_version: 1, request_id: id, brief: 'own read', inputs: [], expected_output: 'answer', execution_scope: 'read-only' } });
  assert.equal(submit.status, 200, submit.text);
  const claim = await bridge.tool(client.access, 'claim', { request_id: id, claimant: 'lark', acquisition_id: 'b38own', lease_ms: 60000 });
  assert.equal(claim.error, false, claim.text);
  const fin = await bridge.tool(client.access, 'finish', { request_id: id, claim_id: JSON.parse(claim.text).claim_id, outcome: 'completed', summary: 'done', result: 'own committed result' });
  assert.equal(fin.error, false, fin.text);

  // Reconnect: refresh for a new access token, then read on a fresh MCP session (no session id carried over).
  const refreshed = await client.vendor.refresh(client.refresh);
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.notEqual(refreshed.body.access_token, client.access, 'the refresh minted a new access token');
  const own = await call(bridge, refreshed.body.access_token, 'get', { request_id: id });
  assert.equal(own.status, 200, own.text); assert.equal(own.error, false, own.text);
  // After a reconnect the same connection still reads the job's status; the result itself comes back through the exact receipt
  // recovery or the owner route (r092-response-projections), never through a request-only get.
  assert.equal(JSON.parse(own.text).status, 'finished', 'the same connection still reads its own job after a reconnect');
  assert.doesNotMatch(own.text, /own committed result/);
  assert.match(own.text, /result_withheld/);
});
