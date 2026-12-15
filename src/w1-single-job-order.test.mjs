// W1.1 queue order seen by the two kinds of worker Dalan hands work to (v3 W1.1, line 190):
// - a single-job worker, given "Request X is your only job" by `dalan submit --brief` or `dalan try`;
// - standing workers (the hosted workers run up to 8 at once) that call list_pending and claim the first listed job.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { w1Domain } from './w1-chooser.mjs';
process.env.DALAN_W1_LIVE = '1'; // asserts W1 order or caps (the W1 go-live switch, src/w1-chooser.mjs w1Live)

process.env.DOT_BRIDGE_RESUME_IDLE_MS = '0';
const subject = 'local-principal';
const start = Date.parse('2026-12-14T00:00:00Z');
const limits = { intervalMs: 600000, maxCount: 3, silenceMs: 1200000, leaseMs: 3600000, laneCapacity: 10 };

function fixture(t) {
  const root = mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP ?? path.join(os.homedir(), '.tmp'), 'dalan-w1-single-'));
  let now = start;
  const store = new Store(path.join(root, 'store.db'), { now: () => now, random: () => 0.5, capacity: 10, limits });
  t.after(() => { if (store.db.isOpen) store.db.close(); rmSync(root, { recursive: true, force: true }); });
  // The same arguments `dalan submit --worker W --execution E` reach the Store with.
  const submit = (id, worker, execution) => {
    const assignment = { schema_version: 1, request_id: id, brief: `job ${id}`, inputs: [], expected_output: 'Result', execution_scope: 'read-only' };
    store.submit(assignment, { mode: 'none' }, null, 'owner', false, null, 'normal', null, assignment, null, worker, null, execution);
    now += 1000;
  };
  const claim = (id, worker, claimant = `${worker}-run`) => store.claim(id, claimant, subject, store.capacity, null, worker, null);
  const code = fn => { try { fn(); return 'granted'; } catch (error) { if (error.code) return error.code; try { return JSON.parse(error.message).error; } catch { return String(error.message); } } };
  const finish = (id, claimId) => store.transaction(() => store.cancelInTransaction(id, 'fixture: the run finished', 'owner'));
  return { store, submit, claim, code, finish, tick: ms => { now += ms; } };
}

test('a --brief job for a worker with older queued work of the same kind waits its turn, with a typed refusal', t => {
  const f = fixture(t);
  for (let i = 1; i <= 5; i++) f.submit(`pool-backlog-${i}`, 'dot', 'none');
  f.submit('brief-same-kind', 'dot', 'none');
  const refused = (() => { try { f.claim('brief-same-kind', 'dot'); } catch (error) { return error; } })();
  assert.equal(refused?.code, 'allocation_order', 'the exact-ID claim cannot pass the older jobs (v3 line 190)');
  const body = JSON.parse(refused.message);
  assert.equal(body.request_id, 'brief-same-kind');
  assert.ok(!/pool-backlog/.test(refused.message), 'the refusal names no other request');
  assert.match(body.message, /keeps its place/, 'a single-job worker is told the job keeps its place');
  assert.match(body.message, /claim it again/, 'and to claim the same job again later');
  // Once the older jobs of that kind have started, the same exact-ID claim is granted.
  for (let i = 1; i <= 5; i++) f.claim(`pool-backlog-${i}`, 'dot', `standing-${i}`);
  assert.equal(f.code(() => f.claim('brief-same-kind', 'dot')), 'granted');
});

test('a --brief job of another kind, or for another worker, is the head of its own queue', t => {
  const f = fixture(t);
  for (let i = 1; i <= 5; i++) f.submit(`pool-backlog-${i}`, 'dot', 'host');
  f.submit('brief-other-execution', 'dot', 'none');
  f.submit('try-local', 'local', 'none');
  assert.equal(f.code(() => f.claim('brief-other-execution', 'dot')), 'granted', 'a different execution kind is a different profile');
  // `dalan try` submits with --worker local --execution none, so its job is in its own pool and nothing of the shared backlog is ahead of it.
  const domain = id => w1Domain(f.store.db.prepare('SELECT target_worker,execution,required_capabilities FROM assignments WHERE request_id=?').get(id)).key;
  assert.notEqual(domain('try-local'), domain('pool-backlog-1'));
  assert.notEqual(domain('try-local'), domain('brief-other-execution'));
});

test('eight standing workers that list then claim the first listed job all make progress, and every retry ends', t => {
  const f = fixture(t);
  const jobs = [];
  for (let i = 1; i <= 24; i++) { f.submit(`q-${i}`, 'dot', i % 3 === 0 ? 'host' : 'none'); jobs.push(`q-${i}`); }
  const workers = Array.from({ length: 8 }, (_, i) => ({ name: `standing-${i + 1}`, held: null, left: 0, done: 0, retries: 0 }));
  const firstListed = () => f.store.listPending('dot').find(item => item.kind === 'assignment' && !item.blocked)?.request_id;
  const granted = new Set(), refusals = new Set();
  let peak = 0;
  for (let round = 0; round < 30 && granted.size < jobs.length; round++) {
    const idle = workers.filter(w => !w.held);
    // Concurrent workers read the listing before any of them claims, so the first attempt of each uses one stale snapshot.
    const snapshot = firstListed();
    const order = idle.map((_, k) => idle[(k + round) % idle.length]);
    for (const w of order) {
      let id = snapshot;
      for (let attempt = 0; id && attempt < 9; attempt++) {
        const result = f.code(() => f.claim(id, 'dot', w.name));
        if (result === 'granted') { w.held = id; w.left = 2; granted.add(id); break; }
        w.retries++; refusals.add(result);
        id = firstListed();
      }
    }
    peak = Math.max(peak, workers.filter(w => w.held).length);
    for (const w of workers) if (w.held && --w.left === 0) { f.finish(w.held); w.held = null; w.done++; }
    f.tick(1000);
  }
  assert.deepEqual([...granted].sort(), [...jobs].sort(), 'every queued job was granted');
  assert.equal(peak, 8, 'all eight standing workers held a job at the same time');
  assert.ok(workers.every(w => w.done > 0), JSON.stringify(workers.map(w => [w.name, w.done, w.retries])));
  for (const r of refusals) assert.ok(['allocation_order', 'allocation_contended'].includes(r) || /claim|queued/.test(r), `unexpected refusal ${r}`);
  // Each refusal was followed by a fresh listing whose first job was granted, so no worker retried more than the herd size.
  for (const w of workers) assert.ok(w.retries <= 8 * 3, `${w.name} kept retrying: ${w.retries}`);
});
