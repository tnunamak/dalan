// A turn in the queue is used up by a grant and by nothing else; a poll moves none. Real Store, invented jobs. `turns` is all that the chooser keeps: pointer, counter and each job's place.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { pollGeneration } from './w4-returning-poll.mjs';

const subject = 'local-principal', worker = 'dot', MIN = 60000;
function fixture(t, count, options = {}, limits = {}) {
  const before = process.env.DALAN_W1_LIVE; process.env.DALAN_W1_LIVE = '1';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-turns-')); let now = Date.parse('2026-12-14T00:00:00Z'), run = 0;
  const store = new Store(path.join(root, 'store.db'), { now: () => now, capacity: 8, resumeIdleMs: 1, limits: { leaseMs: 60 * MIN, laneCapacity: 8, ...limits }, ...options });
  t.after(() => { store.db.close(); fs.rmSync(root, { recursive: true, force: true }); if (before === undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = before; });
  const submit = id => { store.submit({ schema_version: 1, request_id: id, brief: id, inputs: [], expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner'); now += 1000; };
  for (let i = 1; i <= count; i++) submit(`job-${i}`);
  const claim = id => { try { return store.claim(id, 'run', subject, 8, null, worker, `acq-${++run}`, MIN); } catch (error) { let said; try { said = JSON.parse(error.message); } catch {} return { refused: said?.error ?? error.code ?? error.message }; } };
  const blocked = new Set(); store.destinationBlockRecheck = () => id => blocked.has(id);
  return { store, submit, claim, blocked, tick: ms => { now += ms; },
    offers: () => store.listPending(worker, { generation: pollGeneration({ subject }) }).filter(row => row.kind === 'assignment' && !row.blocked),
    turns: () => JSON.stringify([store.db.prepare('SELECT domain,next_index,generation FROM w1_domain_pointer').all(), store.db.prepare('SELECT last FROM w1_service_counter').get(),
      store.db.prepare('SELECT request_id,service_sequence FROM assignments ORDER BY request_id').all()]),
    status: id => store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id).status };
}

for (const older of [false, true]) for (const why of ['destination', 'dropped']) test(`a worker that comes back and gets no claim (${why}) uses up no turn, ${older ? 'with' : 'without'} older work`, t => {
  const f = fixture(t, 3, {}, why === 'dropped' ? { maxFencedClaimDropsPerJob: 1 } : {});
  assert(f.claim('job-1').claim_id); f.tick(2 * MIN);
  if (!older) for (const id of ['job-2', 'job-3']) f.store.cancel(id);
  if (why === 'destination') f.store.destinationAdmissionInTransaction = id => id === 'job-1' ? { destination_refusal: { error: 'destination_changed', request_id: id } } : null;
  const turns = f.turns(), answer = f.claim('job-1');
  if (why === 'destination') assert.equal(answer.destination_refusal?.error ?? answer.refused, 'destination_changed');
  else { assert.equal(answer.refused, 'fenced_claim_drop_limit'); assert.equal(f.status('job-1'), 'finished'); }
  assert.equal(f.turns(), turns);
  if (older) for (const id of ['job-2', 'job-3']) assert(f.claim(id).claim_id, `${id} has its turn`);
});

// Known limit: such a poll starts its search at the front each time, so behind a queue longer than one search it is not offered the job.
// Keeping its place is not simple: there is one saved place for each kind of job, and a poll that wrote there made a claim start again.
test('polls between the claims of a long queue disturb no claim: each job is granted once', t => {
  const f = fixture(t, 12, { w1Discovery: { window: 2, slicesPerCall: 1 } }), granted = [];
  assert(f.claim('job-1').claim_id); f.tick(2 * MIN);
  for (let i = 2; i <= 12; i++) f.blocked.add(`job-${i}`);
  const turns = f.turns();
  for (let polls = 0; polls < 5; polls++) f.offers();
  assert.equal(f.turns(), turns, 'a poll moves no turn');
  // New work comes, and the blocked work opens. Then the worker takes what it is offered.
  f.submit('job-13'); f.blocked.clear();
  for (let step = 0; granted.length < 13; step++) {
    assert(step < 60, `only ${granted}`);
    for (const row of f.offers()) {
      const at = f.turns(), answer = f.claim(row.request_id);
      if (!answer.claim_id) { assert.equal(f.turns(), at, `${row.request_id}: ${JSON.stringify(answer)}`); continue; }
      assert(!granted.includes(row.request_id), 'one grant for each job'); granted.push(row.request_id);
      f.store.finish(row.request_id, answer.claim_id, 'completed', 'Done', 'The result of this job.', subject, null, worker);
      break;
    }
  }
  assert.equal(new Set(granted).size, 13);
});

test('an interrupted job is not handed to a worker as new work', t => {
  const f = fixture(t, 1);
  f.claim('job-1'); f.tick(2 * MIN);
  const { next_queued: [first], next_action } = f.store.nextQueued(2, null, worker, { generation: pollGeneration({ subject }) });
  assert.equal(first.request_id, 'job-1'); assert.equal(first.resume, true); assert.equal(first.previous_epoch, 1); assert.match(first.note, /The prior lease expired/);
  assert.match(next_action, /^1 interrupted and 2 lanes free: claim job-1 \(your interrupted job: read its progress and notes with get first\) now/);
  f.submit('job-2'); const fresh = f.store.nextQueued(2, null, worker, { generation: pollGeneration({ subject }) });
  assert.equal(fresh.next_queued.find(row => row.request_id === 'job-2').resume, undefined);
});

test('when the clean-up of a refused finish fails too, the worker reads why the finish was refused', t => {
  const f = fixture(t, 1), claim = f.claim('job-1'), done = [];
  const evidence = later => { later(() => { throw new Error('clean-up failed'); }); later(() => done.push('second')); throw new Error('the reason'); };
  assert.throws(() => f.store.finish('job-1', claim.claim_id, 'completed', 'Done', 'The result of this job.', subject, null, worker, null, evidence), /^Error: the reason$/);
  assert.deepEqual(done, ['second']);
});

test('a held message says why it is held', t => {
  const f = fixture(t, 3);
  const cases = [['job-1', 'thread held: latest run interrupted', 'parent_stopped'], ['job-2', 'parent run changed since submit', 'parent run changed since submit'], ['job-3', 'thread held: run status unavailable', 'thread held: run status unavailable']];
  for (const [id, given, said] of cases) {
    f.store.db.prepare("INSERT INTO notifications(id,request_id,kind,state,created_at,next_at) VALUES(?,?,'t3','pending','2026-12-14T00:00:00.000Z',0)").run(`evt_${id}`, id);
    f.store.holdDelivery(`evt_${id}`, given);
    assert.equal(f.store.heldWake(id).reason, said); assert.equal(f.store.heldWake(id).detail, given);
    assert.equal(f.store.db.prepare("SELECT reason FROM lifecycle_events WHERE request_id=? AND type='wake_held'").get(id).reason, said);
  }
});
