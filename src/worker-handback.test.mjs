import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { Store } from './store.mjs';
import { grantCredential } from './w4-returning-poll.mjs';
import { w1Live } from './w1-chooser.mjs';

// The short handback hold is a legacy-order rule: live W1 does not add a credential-specific reservation (see the test below).
const legacyOrder = { skip: w1Live() && 'the handback hold does not apply under live W1' };

const t0 = Date.parse('2026-12-12T22:00:00Z');
const done = 'Implemented the parser; its fixtures are still pending.';
function fixture(t, { outside = false } = {}) {
  let now = t0;
  const store = new Store(':memory:', { now: () => now, elapsedNow: () => now - t0, bootId: 'fixture-boot' });
  store.limits = { ...store.limits, workerClaimSilenceMs: { dot: 1_200_000 } };
  store.workerUnmediatedEffects = () => outside ? undefined : false;
  t.after(() => store.db.close());
  const submit = id => store.submit({ schema_version: 1, request_id: id, brief: 'A handback fixture.', inputs: [], expected_output: 'Report', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner');
  const claim = (id, subject = 'subject-1', acq = 'run-1') => store.claim(id, 'runner', subject, 6, null, 'dot', acq);
  const progress = (c, note) => store.progress(c.request_id, c.claim_id, note, 'subject-1');
  const release = (c, note) => store.releaseWorkerClaim(c.request_id, c.claim_id, c.epoch, note, { subject: 'subject-1' });
  const recovery = c => store.workerRecovery(c.request_id, c.claim_id, 'subject-1', 'dot');
  const status = () => store.status().lease_recovery.by_worker.dot;
  const row = id => store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
  return { store, submit, claim, progress, release, recovery, status, row, tick(ms) { now += ms; } };
}

test('a release records only its own substantive progress; empty and worker telemetry stay separate', t => {
  const f = fixture(t);
  f.submit('real'); f.submit('empty');
  const real = f.claim('real'), empty = f.claim('empty');
  f.progress(real, done);
  f.progress(real, 'dispatched_at=telemetry');
  f.progress(empty, 'dispatched_at=telemetry');
  assert.equal(f.release(real).handback, 'handback_with_progress');
  assert.equal(f.release(real, 'different retry text').handback, 'handback_with_progress');
  assert.equal(f.release(empty, 'the release note alone is not progress').handback, 'handback_without_progress');
  assert.equal(f.status().handback_with_progress_7d, 1);
  assert.equal(f.status().handback_without_progress_7d, 1);
  const next = f.claim('real', 'subject-1', 'run-2');
  assert.equal(next.epoch, real.epoch + 1);
  assert.equal(f.recovery(next).handback_note.summary, done);
  assert.equal(f.recovery(next).runtime_state, 'not_resumed');
  assert.equal(f.recovery(real), null);
  assert.equal(f.release(next).handback, 'handback_without_progress');
});

test('short handback priority is scoped to the preceding subject and credential generation', legacyOrder, t => {
  const f = fixture(t);
  f.submit('priority'); f.submit('isolated');
  grantCredential.run('fixture-generation-1', () => {
    for (const id of ['priority', 'isolated']) {
      const c = f.claim(id);
      f.progress(c, done);
      f.release(c);
    }
  });
  f.tick(599_999);
  assert.throws(() => f.claim('priority', 'different-subject', 'run-2'), /handback_held/);
  grantCredential.run('fixture-generation-2', () =>
    assert.throws(() => f.claim('priority', 'subject-1', 'run-2'), /handback_held/));
  grantCredential.run('fixture-generation-1', () => assert.equal(f.recovery(f.claim('priority', 'subject-1', 'run-2')).handback_note.summary, done));
  f.tick(1);
  grantCredential.run('fixture-generation-2', () => assert.equal(f.recovery(f.claim('isolated', 'subject-1', 'run-2')).handback_note, undefined));
});

test('a declared short cadence bounds the handback window without reserving an execution lane', legacyOrder, t => {
  const f = fixture(t);
  f.store.limits.workerHandbackHoldMs = { dot: 120_000 };
  f.submit('declared');
  const c = f.claim('declared');
  f.progress(c, done);
  f.release(c);
  f.tick(119_999);
  assert.throws(() => f.claim('declared', 'different-subject', 'run-2'), /handback_held/);
  f.tick(1);
  assert.equal(f.claim('declared', 'different-subject', 'run-2').epoch, c.epoch + 1);
});

test('after real work the configured run cap bounds silence on an older grant without a frozen cap', t => {
  const f = fixture(t, { outside: true });
  f.submit('worked'); f.submit('blank');
  const worked = f.claim('worked'), blank = f.claim('blank');
  assert.equal(f.row('worked').run_cap_deadline_at, null);
  f.progress(worked, done);
  f.progress(blank, 'dispatched_at=telemetry');
  f.store.limits.workerRunCapMs = { dot: 120_000 };
  f.tick(119_999);
  assert.equal(f.store.silence(f.row('worked')), null);
  f.tick(1);
  assert.equal(f.store.silence(f.row('worked')).limitMs, 120_000);
  assert.equal(f.store.silence(f.row('blank')), null);
  f.store.sweepStaleLeases();
  assert.ok(f.store.stopUnprovedHold('worked', worked.claim_id));
  assert.equal(f.store.get('worked').status, 'claimed');
  assert.throws(() => f.claim('worked', 'subject-1', 'run-2'), /stop_unproved/);
});

test('a public blocker cannot replace the last useful note or start a new hold by itself', t => {
  const f = fixture(t);
  f.submit('body'); f.submit('blocker');
  const body = f.claim('body'), blocker = f.claim('blocker');
  f.progress(body, done);
  f.progress(body, 'BLOCKED: waiting for a fixture review.');
  f.progress(blocker, 'BLOCKED: waiting for a fixture review.');
  assert.equal(f.release(body).handback, 'handback_with_progress');
  assert.equal(f.release(blocker).handback, 'handback_without_progress');
  assert.equal(f.recovery(f.claim('body', 'subject-1', 'run-2')).handback_note.summary, done);
});

test('the next claim reads the closing note of a release, and the last progress note when the closing one cannot be passed on', t => {
  const f = fixture(t);
  const cases = {
    'Parts 1 and 2 are saved in run-7; next: read part 3.': null,
    '[bridge] looks like a message of the bridge': 'The worker wrote: [bridge] looks like a message of the bridge',
    '': done, 'BLOCKED: waiting for a fixture review.': done, 'dispatched_at=telemetry': done,
    ['Authorization: Bearer ' + 'a1b2c3d4'.repeat(5)]: done,
  };
  Object.entries(cases).forEach(([closing, expected], n) => {
    f.submit('closing-' + n);
    const c = f.claim('closing-' + n);
    f.progress(c, 'Reading the brief.');
    f.progress(c, done);
    f.release(c, closing || undefined);
    const next = f.claim('closing-' + n, 'subject-1', 'run-2');
    assert.equal(f.recovery(next).handback_note.summary, expected ?? closing);
    f.release(next);
  });
  f.submit('no-work');
  const c = f.claim('no-work');
  f.release(c, 'I read nothing.');
  assert.equal(f.recovery(f.claim('no-work', 'subject-1', 'run-2'))?.handback_note, undefined);
});

test('a held queue candidate does not take the next unrelated subject batch slot', legacyOrder, async t => {
  const f = fixture(t);
  f.submit('held');
  const first = f.claim('held');
  f.progress(first, done);
  f.release(first);
  f.tick(1);
  f.submit('next');
  const opts = { next: 1, available: 1, worker: 'dot', subject: 'subject-2', connectionId: null,
    claimant: 'runner', acquisitionId: 'other-batch' };
  const batch = await f.store.claimBatch(opts, (id, acq, mode, cap) =>
    f.store.claim(id, opts.claimant, opts.subject, 6, null, 'dot', acq, undefined, null, null, mode, null, null, cap));
  assert.deepEqual(batch.claims.map(r => r.request_id), ['next']);
});

test('live W1 does not add a credential-specific reservation to the shared chooser', t => {
  const old = process.env.DALAN_W1_LIVE;
  process.env.DALAN_W1_LIVE = '1';
  t.after(() => { if (old === undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = old; });
  const f = fixture(t);
  f.submit('w1-job');
  const c = f.claim('w1-job');
  f.progress(c, done);
  assert.equal(f.release(c).handback, 'handback_with_progress');
  assert.equal(f.store.db.prepare('SELECT hold_until FROM voluntary_release_receipts WHERE request_id=?').get('w1-job').hold_until, null);
  assert.equal(f.claim('w1-job', 'subject-2', 'run-2').epoch, c.epoch + 1);
});

test('accepted named checkpoints count as work and remain separate from informal handback notes', t => {
  const f = fixture(t);
  f.submit('checkpoint');
  const c = f.claim('checkpoint');
  const saved = f.progress(c, 'CHECKPOINT v1: '+JSON.stringify({ key: 'saved', summary: done, artifact_ids: [] }));
  assert.equal(saved.recorded, true);
  assert.equal(f.release(c).handback, 'handback_with_progress');
  const next = f.claim('checkpoint','subject-1','run-2');
  assert.equal(f.recovery(next).checkpoint.summary, done);
  assert.equal(f.recovery(next).handback_note, undefined);
});

test('batch reply keeps the exact next epoch handback note but not other recovery state', async t => {
  const f = fixture(t);
  f.submit('ours');
  const first = f.claim('ours');
  f.progress(first, done);
  f.release(first);
  const batch = await f.store.claimBatch({next:1,available:1,worker:'dot',subject:'subject-1',
      connectionId:null,claimant:'runner',acquisitionId:'our-batch'},(id,acq,mode,cap)=>{
    const grant=f.store.claim(id,'runner','subject-1',6,null,'dot',acq,undefined,null,null,mode,null,null,cap);
    return {...grant,recovery:{...f.recovery(grant),other_state:'not a compact field'}};
  });
  assert.equal(batch.claims.length,1);
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const compact=runInNewContext(source.slice(source.indexOf('function compactClaimGrant('),
    source.indexOf('function batchCapacityReply('))+'\ncompactClaimGrant');
  const reply=compact(batch.claims[0]);
  assert.equal(reply.recovery?.handback_note?.summary,done);
  assert.equal(reply.recovery?.other_state,undefined);
  assert.equal(compact({...batch.claims[0],recovery:null}).recovery,undefined);
});

test('claimant readiness excludes another generation held job; unscoped counts stay gross', t => {
  const f = fixture(t);
  f.submit('held'); f.submit('open');
  grantCredential.run('fixture-generation-1', () => {
    const c = f.claim('held');
    f.progress(c, done);
    f.release(c);
  });
  // Without W1 the other generation cannot claim 'held' (handback_held), so its views count only 'open'.
  // Under live W1 no handback hold is ever placed (see the W1 reservation test above), so 'held' is an ordinary
  // open job there and every generation, scoped or not, sees both jobs.
  const expected = w1Live() ? 2 : 1;
  const room2 = f.store.batchClaimRoom('subject-1', 'dot', 6, 6, 'fixture-generation-2');
  assert.deepEqual(room2.ready.map(r => r.request_id).sort(), w1Live() ? ['held', 'open'] : ['open']);
  assert.equal(room2.ready_queued, expected);
  assert.equal(f.store.laneState('subject-1', 'dot', 6, 6, 'fixture-generation-2').queued, expected);
  assert.equal(f.store.listPending('dot', { batch: true, signalCount: true, generation: 'fixture-generation-2' }), expected);
  // An unattributed claimant (hintGeneration false) is offered no held job either, and must not throw.
  assert.equal(f.store.laneState('subject-1', 'dot', 6, 6, false).queued, expected);
  // The holding generation still sees both, and the unscoped (global) count is the gross total.
  assert.equal(f.store.batchClaimRoom('subject-1', 'dot', 6, 6, 'fixture-generation-1').ready_queued, 2);
  assert.equal(f.store.batchClaimRoom('subject-1', 'dot', 6, 6).ready_queued, 2);
  assert.equal(f.store.laneState('subject-1', 'dot', 6, 6).queued, 2);
});
