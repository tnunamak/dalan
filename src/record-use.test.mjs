// M-244 recordUse replay/non-finished/result_revised; M-281 homeOwnerPresented peek.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { ownerToken } from './owner-capability.mjs';

const handle = 'sg_' + 'A'.repeat(26);
const secret = 'record-use-fixture-secret-0123456789abcdef';

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dalan-record-use-'));
  const secretFile = path.join(root, 'owner-secret');
  writeFileSync(secretFile, secret + '\n', { mode: 0o600 });
  const store = new Store(path.join(root, 'store.db'), { ownerSecretFile: secretFile });
  t.after(() => { store.db.close(); rmSync(root, { recursive: true, force: true }); });
  store.db.prepare('INSERT INTO continuing_subagents VALUES(?,?,?,?)').run(handle, 'fixture-hash', 'dot', null);
  const add = (id, finish = true) => {
    store.submit({ schema_version: 1, request_id: id, brief: 'Fixture.', inputs: [],
      expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner');
    store.db.prepare('INSERT INTO continuing_subagent_jobs(subagent_id,request_id) VALUES(?,?)').run(handle, id);
    if (finish) {
      const claim = store.claim(id, 'fixture-runner');
      store.finish(id, claim.claim_id, 'completed', 'Done', 'Fixture result.');
    }
  };
  const receipts = id => store.db.prepare('SELECT count(*) n FROM requester_use_receipts WHERE request_id=?').get(id).n;
  return { store, add, receipts };
}

test('M-244: A,B,A replay returns the original A receipt and records nothing new', t => {
  const { store, add, receipts } = fixture(t);
  add('use_aba');
  const a = store.recordUse('use_aba', handle, 'useful_no_change', 'checked');
  const b = store.recordUse('use_aba', handle, 'not_useful', 'no');
  assert.equal(a.duplicate, false); assert.equal(b.duplicate, false);
  const again = store.recordUse('use_aba', handle, 'useful_no_change', 'checked');
  assert.equal(again.duplicate, true);
  assert.equal(again.recorded_at, a.recorded_at);
  assert.equal(receipts('use_aba'), 2);
  assert.equal(store.latestDecision('use_aba').decision, 'not_useful');
});

test('M-244: non-finished job gets a clear record-use refusal, nothing recorded', t => {
  const { store, add, receipts } = fixture(t);
  add('use_open', false);
  assert.throws(() => store.recordUse('use_open', handle, 'accepted'),
    /only a finished assignment can record use.*status: queued/);
  assert.equal(receipts('use_open'), 0);
});

test('M-244: result_revised refusal, including on an exact replay after revision', t => {
  const { store, add, receipts } = fixture(t);
  add('use_old'); add('use_new');
  const first = store.recordUse('use_old', handle, 'accepted', 'took it');
  assert.equal(first.duplicate, false);
  store.db.prepare('INSERT INTO job_revisions(request_id,prior_id,input_revision,at) VALUES(?,?,?,?)')
    .run('use_new', 'use_old', null, new Date().toISOString());
  const replay = store.recordUse('use_old', handle, 'accepted', 'took it');
  assert.equal(replay.refused, 'result_revised');
  assert.equal(replay.revised_by, 'use_new');
  const fresh = store.recordUse('use_old', handle, 'applied', 'applying');
  assert.equal(fresh.refused, 'result_revised');
  assert.equal(receipts('use_old'), 1);
});

test('M-281: a handle token alone does not prove an arbitrary request id', t => {
  const { store } = fixture(t);
  const handleToken = ownerToken(secret, 'ordinary-stdio-work:' + handle);
  // Any handle holder probing an arbitrary id must not be told it is absent.
  assert.equal(store.homeOwnerPresented('some_other_job', handleToken, handle), false);
  // Id-bound derivations still prove this exact id (lost-submit recovery).
  assert.equal(store.homeOwnerPresented('some_other_job', ownerToken(secret, 'some_other_job')), true);
});

test('R-134: a submit accepts the explicit handle derivation as the owner asking; the existence peek does not', t => {
  const { store } = fixture(t);
  const handleToken = ownerToken(secret, 'ordinary-stdio-work:' + handle);
  assert.equal(store.homeOwnerSubmitting('fresh_job', handleToken, handle), true);
  assert.equal(store.homeOwnerSubmitting('fresh_job', handleToken, undefined), false, 'no handle named, no handle derivation');
  assert.equal(store.homeOwnerSubmitting('fresh_job', ownerToken(secret, 'ordinary-stdio-work:other'), handle), false);
  assert.equal(store.homeOwnerPresented('fresh_job', handleToken, handle), false);
});
