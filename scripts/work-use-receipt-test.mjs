// CS-20 record use and CS-24 separately observed facts. A requester's use of a result is its own receipt and its own
// continuing event, apart from the consumption receipt (the consumer read it) and from verification.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { harness } from './fault-cancel-finish-e2e.mjs';
import { handleFrame } from '../src/mcp-stdio.mjs';
import { WORK_CONTRACT_VERSION } from '../src/contract-versions.mjs';
import { createA2aWorkerAdapter } from '../src/a2a-worker-adapter.mjs';

test('dalan_work_use is advertised with the closed decision set', async () => {
  const list = await handleFrame({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tool = list.result.tools.find(t => t.name === 'dalan_work_use');
  assert.ok(tool, 'dalan_work_use is advertised');
  assert.deepEqual(tool.inputSchema.properties.use.enum, ['accepted', 'applied', 'useful_no_change', 'useful_negative', 'not_useful']);
  assert.deepEqual(tool.inputSchema.required, ['subagent_id', 'request_id', 'use']);
});

test('record use: typed receipt, exact retry returns the original, wrong owner refused, event distinct', { timeout: 55_000 }, async () => {
  const h = await harness('work-use', { legacyHome: true, isolatedServiceHome: true });
  const ownerFile = join(h.home, 'owner-fixture');
  const env = { PATH: process.env.PATH, HOME: h.home, DALAN_HOME: h.home, DOT_ACP_SECRET_FILE: ownerFile };
  async function rpc(name, args) {
    const cp = spawn(process.execPath, ['bin/dalan.mjs', 'mcp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => cp.kill('SIGKILL'), 12_000);
    try {
      let stdout = '';
      cp.stdout.setEncoding('utf8').on('data', v => stdout += v);
      cp.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n');
      await once(cp, 'close');
      return JSON.parse(stdout).result;
    } finally { clearTimeout(timer); }
  }
  const first = 'fixture_use_receipt';
  try {
    await h.start();
    const offered = await rpc('dalan_work_offer', { assignment: { request_id: first, schema_version: 1, brief: 'Say hello.', inputs: [],
      execution_scope: 'read-only', expected_output: 'One result' } });
    assert.equal(offered.isError, undefined, JSON.stringify(offered));
    const handle = offered.structuredContent.subagent_id;
    const claim = await h.tool('claim', { request_id: first, claimant: 'fixture runner' });
    assert.ok(claim.claim_id, claim.error);
    h.inspect(s => s.finish(first, claim.claim_id, 'completed', 'Done', 'Fixture result.', 'local-principal', {}));

    // Before any use: no receipt, no event, nothing consumed.
    assert.equal(h.inspect(s => s.db.prepare('SELECT count(*) n FROM requester_use_receipts').get().n), 0);

    const used = await rpc('dalan_work_use', { subagent_id: handle, request_id: first, use: 'useful_no_change', reason: 'confirmed nothing to change' });
    assert.equal(used.isError, undefined, JSON.stringify(used));
    const receipt = used.structuredContent;
    assert.equal(receipt.request_id, first);
    assert.equal(receipt.subagent_id, handle);
    assert.equal(receipt.use, 'useful_no_change');
    assert.equal(receipt.reason, 'confirmed nothing to change');
    assert.equal(receipt.contract_version, WORK_CONTRACT_VERSION);
    assert.equal(receipt.duplicate, false);
    assert.match(receipt.recorded_at, /^\d{4}-\d\d-\d\dT/);
    // It went through the one decision path.
    assert.equal(h.inspect(s => s.latestDecision(first).decision), 'useful_no_change');

    // Exact retry: the original receipt, nothing new recorded.
    const retry = (await rpc('dalan_work_use', { subagent_id: handle, request_id: first, use: 'useful_no_change', reason: 'confirmed nothing to change' })).structuredContent;
    assert.equal(retry.duplicate, true);
    assert.equal(retry.recorded_at, receipt.recorded_at);
    assert.equal(h.inspect(s => s.db.prepare('SELECT count(*) n FROM requester_use_receipts').get().n), 1);
    assert.equal(h.inspect(s => s.db.prepare("SELECT count(*) n FROM continuing_events WHERE kind='requester_use'").get().n), 1);

    // A different use is a new receipt; the latest decision wins.
    const changed = (await rpc('dalan_work_use', { subagent_id: handle, request_id: first, use: 'applied' })).structuredContent;
    assert.equal(changed.use, 'applied');
    assert.equal(changed.duplicate, false);
    assert.equal(h.inspect(s => s.db.prepare('SELECT count(*) n FROM requester_use_receipts').get().n), 2);

    // Use is its own event: not consumption (no receipt row), not a lifecycle kind of delivery or verification.
    assert.deepEqual(h.inspect(s => s.consumptionFor(first)), []);
    const kinds = h.inspect(s => s.db.prepare('SELECT kind,reason FROM continuing_events WHERE request_id=? ORDER BY seq').all(first));
    assert.deepEqual(kinds.filter(k => k.kind === 'requester_use').map(k => k.reason), ['use:useful_no_change', 'use:applied']);

    // A word outside the closed set is refused before anything is recorded.
    const bad = await rpc('dalan_work_use', { subagent_id: handle, request_id: first, use: 'loved_it' });
    assert.equal(bad.isError, true);
    assert.equal(h.inspect(s => s.db.prepare('SELECT count(*) n FROM requester_use_receipts').get().n), 2);

    // Wrong owner: another handle's credential, and a bad capability over the owner route.
    const foreign = await rpc('dalan_work_use', { subagent_id: 'sg_' + 'B'.repeat(26), request_id: first, use: 'accepted' });
    assert.equal(foreign.isError, true);
    assert.equal(foreign.structuredContent.report, undefined);
    const denied = await h.admin('/use', { id: first, subagent_id: handle, use: 'accepted' }, { 'x-owner-capability': 'inert incorrect owner' });
    assert.notEqual(denied.status, 200);
    assert.equal(h.inspect(s => s.db.prepare('SELECT count(*) n FROM requester_use_receipts').get().n), 2);
    assert.equal(h.inspect(s => s.latestDecision(first).decision), 'applied');
    h.beginPassedTeardown();
  } finally { await h.close(); }
});

test('CS-24: a claim holder whose connection was revoked is recorded once, and the refusal is unchanged', { timeout: 55_000 }, async () => {
  const h = await harness('work-use-revoked', { legacyHome: true, isolatedServiceHome: true });
  try {
    await h.start();
    const f0 = h.fixture(), id = f0.id;
    await h.submit(f0);
    const claim = await h.tool('claim', { request_id: id, claimant: 'fixture runner' });
    assert.ok(claim.claim_id, claim.error);
    const outcome = h.inspect(s => {
      const row = s.db.prepare("SELECT * FROM claims WHERE request_id=? AND state='active'").get(id);
      const held = { ...row, connection_id: 'conn-held' };
      s.connectionIsLive = () => false;
      const attempt = () => { try { s.transaction(() => s.assertMutationConnection(id, held, 'conn-held')); return null; } catch (e) { return e.destination?.error ?? e.message; } };
      const refusals = [attempt(), attempt()];
      // A different connection id is a mismatch, not a revocation of the holder's own credential.
      try { s.transaction(() => s.assertMutationConnection(id, held, 'conn-other')); } catch { /* refused */ }
      return { refusals, events: s.db.prepare("SELECT kind,reason,claim_id FROM continuing_events WHERE request_id=? AND kind='credential_revoked'").all(id), claim_id: row.claim_id };
    });
    assert.deepEqual(outcome.refusals, ['connection_not_live', 'connection_not_live']);
    assert.equal(outcome.events.length, 1);
    assert.equal(outcome.events[0].claim_id, outcome.claim_id);
    assert.equal(outcome.events[0].reason, 'connection_not_live');
    h.beginPassedTeardown();
  } finally { await h.close(); }
});

test('CS-24: a provider call that times out is recorded as its own fact beside the unresolved acceptance', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE continuing_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, claim_id TEXT, epoch INTEGER, kind TEXT NOT NULL, at TEXT NOT NULL, source TEXT NOT NULL, reason TEXT, lifecycle_id INTEGER UNIQUE)');
  const ctx = { request_id: 'job-fixture', claim_id: 'claim-fixture', epoch: 1, destination_id: 'approved', deadline_ms: 2000 };
  const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  let fail = timeout;
  const adapter = createA2aWorkerAdapter({ db, route: { id: 'approved', qualified: true }, now: () => 1000, authorize: () => true,
    client: { async sendMessage() { throw fail; } }, finish() {}, question() {} });
  try {
    assert.equal((await adapter.offer(ctx, 'key-a', 'inert work')).state, 'acceptance_unresolved');
    assert.equal((await adapter.offer(ctx, 'key-a', 'inert work')).state, 'acceptance_unresolved');
    const rows = db.prepare("SELECT kind,reason,claim_id,epoch FROM continuing_events").all();
    assert.equal(rows.length, 1);
    assert.deepEqual({ ...rows[0] }, { kind: 'provider_timeout', reason: 'send:offer', claim_id: 'claim-fixture', epoch: 1 });
    // A refusal that is not a timeout records no timeout.
    fail = new Error('connection reset');
    assert.equal((await adapter.offer({ ...ctx, request_id: 'job-other' }, 'key-b', 'inert work')).state, 'acceptance_unresolved');
    assert.equal(db.prepare("SELECT count(*) n FROM continuing_events").get().n, 1);
  } finally { db.close(); }
});
