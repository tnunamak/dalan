import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';

const start = Date.parse('2026-11-27T00:00:00.000Z');
const assignment = request_id => ({ schema_version: 1, request_id, brief: 'Fixture',
  inputs: [], expected_output: 'One line', execution_scope: 'read-only' });
const submit = (store, payload) => store.submit(payload, { mode: 'none' }, null, 'fixture-owner');

for (const action of ['resume', 'claim']) {
  test(`${action} cannot regrant an idle job with an expired requester deadline`, t => {
    let now = start;
    const store = new Store(':memory:', { now: () => now, resumeIdleMs: 1000 });
    t.after(() => store.db.close());
    const id = 'req_expired_idle';
    submit(store, { ...assignment(id), valid_until: new Date(start + 2000).toISOString() });
    const grant = store.claim(id, 'fixture', 'subject', 1, null, 'dot', 'original', 1000);
    now = start + 2000;
    assert.ok(!store.listPending('dot').some(item => item.request_id === id));
    const retry = action === 'resume'
      ? () => store.resume(id, 'subject')
      : () => store.claim(id, 'fixture', 'subject', 1, null, 'dot', 'next');
    assert.throws(retry, /assignment_expired/);
    assert.equal(store.get(id).claim.claim_id, grant.claim_id);
  });
}

test('a learned queue deadline stops applying after first claim', t => {
  let now = start;
  const store = new Store(':memory:', { now: () => now, resumeIdleMs: 1000 });
  t.after(() => store.db.close());
  for (const action of ['resume', 'claim']) {
    const id = 'req_learned_' + action;
    submit(store, { ...assignment(id), valid_until: new Date(now + 2000).toISOString() });
    store.db.prepare("UPDATE assignments SET valid_until_source='queue_p90' WHERE request_id=?").run(id);
    store.claim(id, 'fixture', 'subject', 4, null, 'dot', 'original-' + action, 1000);
    now += 2000;
    assert.ok(store.listPending('dot').some(item => item.request_id === id));
    const next = action === 'resume'
      ? store.resume(id, 'subject')
      : store.claim(id, 'fixture', 'subject', 4, null, 'dot', 'next-' + action);
    assert.equal(next.epoch, 2);
  }
});

test('handoff neither scans the whole queue for an early candidate nor blocks cancellation', async t => {
  const store = new Store(':memory:', { now: () => start });
  t.after(() => store.db.close());
  store.transaction(() => {
    const insert = store.db.prepare("INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,created_at,target_worker) VALUES(?,?,?,'','',?,'dot')");
    for (let n = 0; n < 200; n++) {
      const id = 'req_handoff_' + n;
      insert.run(id, JSON.stringify(assignment(id)), 'fixture', new Date(start).toISOString());
    }
  });
  let looked = 0;
  store.handoffLapsed = () => { looked++; return false; };
  const picked = await store.nextHandoffCandidate('dot', new Set(), { stop: () => false });
  assert.equal(picked.requestId, 'req_handoff_0');
  assert.equal(looked, 1, 'a handoff needs only the first eligible candidate');

  looked = 0;
  store.handoffLapsed = () => ++looked <= 128;
  const behind = await store.nextHandoffCandidate('dot', new Set(), { stop: () => false });
  assert.equal(behind.requestId, 'req_handoff_128', 'seek across tied timestamps preserves insertion order');

  const signal = new AbortController();
  looked = 0;
  store.handoffLapsed = () => { looked++; return true; };
  setImmediate(() => signal.abort());
  const aborted = await store.nextHandoffCandidate('dot', new Set(), { stop: () => signal.signal.aborted });
  assert.equal(aborted.incomplete, true);
  assert.equal(aborted.requestId, undefined);
  assert.equal(looked, 64, 'cancellation can run before handoff reads the second page');
  looked = 0;
  const exhausted = await store.nextHandoffCandidate('dot', new Set(), { stop: () => looked >= 8 });
  assert.equal(exhausted.incomplete, true);
  assert.equal(exhausted.requestId, undefined);
  assert.equal(looked, 8, 'the search respects its deadline within a page');
});
