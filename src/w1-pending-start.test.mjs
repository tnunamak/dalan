// W1-17 (v3 W1.1, audit ruling 12-15 R3): the pending-start policy is a per-route field, pending_start_ms, on the owner's
// route-width record. With none, today's start_deadlines bound applies and the route reports pending-start unqualified.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { W1_LEGACY_START_POLICY } from './w1-exchange-ledger.mjs';

const subject = 'local-principal', worker = 'dot', start = Date.parse('2026-12-15T00:00:00Z');
const live = process.env.DALAN_W1_LIVE === '1';

function fixture(t) {
  const root = mkdtempSync(path.join(os.homedir(), '.tmp', 'dalan-w1-start-'));
  const now = start;
  const store = new Store(path.join(root, 'store.db'), { now: () => now, capacity: 8, limits: { leaseMs: 3600000, laneCapacity: 8, startBoundMs: 1_200_000 } });
  t.after(() => { store.db.close(); rmSync(root, { recursive: true, force: true }); });
  const submit = id => store.submit({ schema_version: 1, request_id: id, brief: id, inputs: [], expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner');
  const claim = id => { submit(id); store.claim(id, 'run', subject, 8, null, worker, `acq-${id}`, 3600000); return store.db.prepare('SELECT bound_ms,policy FROM start_deadlines WHERE request_id=?').get(id); };
  const refusal = fn => { try { fn(); } catch (error) { return JSON.parse(error.message).error; } return null; };
  return { store, claim, refusal };
}

test('an unqualified route keeps today\'s start bound and reports pending-start unqualified', t => {
  const f = fixture(t);
  const row = f.claim('job-1');
  assert.deepEqual({ ...row }, { bound_ms: 1_200_000, policy: W1_LEGACY_START_POLICY });
  const view = f.store.routePendingStarts().find(r => r.worker === worker);
  assert.equal(view.qualified, false);
  assert.equal(view.policy, W1_LEGACY_START_POLICY);
});

test('a route record with pending_start_ms bounds the start of the next grant on that route (go-live switch on)', t => {
  const f = fixture(t);
  const set = f.store.setRoutePendingStart(worker, 45_000, { evidence: 'measured: this route starts within 20 s on 40 of 40 runs', expectedGeneration: 0, actor: 'operator' });
  assert.deepEqual([set.qualified, set.pending_start_ms, set.generation], [true, 45_000, 1]);
  const row = f.claim('job-2');
  if (live) assert.deepEqual({ ...row }, { bound_ms: 45_000, policy: `qualified:${worker}` });
  else assert.deepEqual({ ...row }, { bound_ms: 1_200_000, policy: W1_LEGACY_START_POLICY }, 'with the switch off the record is ignored');
  // Removing the record returns the route to the bridge-wide bound.
  f.store.setRoutePendingStart(worker, null, { expectedGeneration: 1, actor: 'operator' });
  assert.equal(f.store.routePendingStarts().find(r => r.worker === worker).qualified, false);
  assert.deepEqual({ ...f.claim('job-3') }, { bound_ms: 1_200_000, policy: W1_LEGACY_START_POLICY });
});

test('writes need the owner, evidence, a value within the 90 s ceiling and the current generation; each write is audited', t => {
  const f = fixture(t);
  const write = (ms, over = {}) => f.refusal(() => f.store.setRoutePendingStart(worker, ms, { evidence: 'measured', expectedGeneration: 0, actor: 'operator', ...over }));
  assert.equal(write(30_000, { actor: 'worker' }), 'config_authority_required');
  assert.equal(write(0), 'invalid_pending_start');
  assert.equal(write(30_000, { evidence: '  ' }), 'pending_start_evidence_required');
  assert.equal(write(90_001), 'pending_start_above_ceiling');
  assert.equal(write(30_000, { expectedGeneration: 5 }), 'generation_conflict');
  f.store.setRoutePendingStart(worker, 30_000, { evidence: 'measured', expectedGeneration: 0, actor: 'operator' });
  // The width write shares the generation: the old generation is now stale for both fields.
  assert.equal(f.refusal(() => f.store.setRouteWidth(worker, 2, { evidence: 'm', expectedGeneration: 0, actor: 'operator' })), 'generation_conflict');
  f.store.setRouteWidth(worker, 2, { evidence: 'width evidence', expectedGeneration: 1, actor: 'operator' });
  assert.equal(f.store.routePendingStarts().find(r => r.worker === worker).pending_start_ms, 30_000, 'a width write keeps the pending-start field');
  const audit = f.store.db.prepare('SELECT generation,pending_start_ms,previous_pending_start_ms FROM w1_route_width_audit ORDER BY seq').all().map(r => ({ ...r }));
  assert.deepEqual(audit, [{ generation: 1, pending_start_ms: 30_000, previous_pending_start_ms: null }, { generation: 2, pending_start_ms: 30_000, previous_pending_start_ms: 30_000 }]);
});
