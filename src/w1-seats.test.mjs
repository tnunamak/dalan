// W1-02 seat binding, W1-03 route reservation width and the chooser-order admission estimate (v3 line 104; Amendment 6 W1-03, route-width record). A batch claim is one poll: it
// is the path the worker `claim` tool with `next` takes (src/server.mjs -> Store.claimBatch), and list_pending's claim
// advice reads the same width (src/server.mjs batchRoom -> Store.reservationWidth). The owner record is written through
// the admin socket (`dalan pool set-width` -> POST /pool op set_width -> Store.setRouteWidth).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { LEGACY_PROFILE, parseWorkers } from './workers.mjs';
import { W1_UNQUALIFIED_RESERVATION_WIDTH, w1Domain } from './w1-chooser.mjs';
import { createHash } from 'node:crypto';
import { pollGeneration } from './w4-returning-poll.mjs';
// The go-live switch is read at call time (w1Live), so each test sets it for itself and restores it after: never at load.
// Every test restores the value the file was started with, so a test that sets the switch twice cannot leave it changed.
const AMBIENT_W1 = process.env.DALAN_W1_LIVE;
function withW1(t, on) {
  if (on) process.env.DALAN_W1_LIVE = '1'; else delete process.env.DALAN_W1_LIVE;
  t.after(() => { if (AMBIENT_W1 === undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = AMBIENT_W1; });
}

const subject = 'local-principal', worker = 'dot';
const start = Date.parse('2026-12-14T00:00:00Z');

function fixture(t, limits = {}, options = {}) {
  const root = mkdtempSync(path.join(os.homedir(), '.tmp', 'dalan-w1-width-'));
  let now = start;
  const store = new Store(path.join(root, 'store.db'), { now: () => now, capacity: 8, limits: { leaseMs: 3600000, laneCapacity: 8, ...limits }, ...options });
  t.after(() => { store.db.close(); rmSync(root, { recursive: true, force: true }); });
  for (let i = 1; i <= 8; i++) {
    store.submit({ schema_version: 1, request_id: `job-${i}`, brief: `width ${i}`, inputs: [], expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner');
    now += 1000;
  }
  let poll = 0;
  // One poll: the same call the worker claim tool makes with next=8, granting through the single-claim path.
  const batch = async (next,connectionId=null) => {
    const { claims, acquisition_receipt } = await store.claimBatch({ next, available: 8, worker, subject, connectionId, claimant: 'pool-a-run', acquisitionId: `poll-${++poll}`, leaseMs: 3600000 },
      (id, acquisitionId, mode) => store.claim(id, 'pool-a-run', subject, 8, null, worker, acquisitionId, 3600000, null, connectionId, mode));
    return { granted: claims.filter(c => c.claim_id).length, slots: acquisition_receipt?.slots ?? [] };
  };
  const refusal = fn => { try { fn(); } catch (error) { return JSON.parse(error.message).error; } return null; };
  return { store, batch, refusal, tick: ms => { now += ms; } };
}

test('a route with no record gets exactly one seat per poll, and the advice width is one', async t => {
  withW1(t, true);
  const f = fixture(t);
  assert.equal(W1_UNQUALIFIED_RESERVATION_WIDTH, 1);
  assert.deepEqual(f.store.routeWidths().find(w => w.worker === worker), { worker, width: 1, source: 'default', declared_max_jobs: null, generation: 0 });
  const first = await f.batch(8);
  assert.equal(first.granted, 1, 'an unqualified route reserves one seat per poll');
  assert.deepEqual(first.slots.slice(1).map(s => s.reason), Array(7).fill('reservation_width'));
  assert.equal((await f.batch(8)).granted, 1, 'the next poll reserves one more');
  assert.equal(f.store.reservationWidth(worker), 1);
});

test('a worker width record stays a ceiling, not a live connection qualification', async t => {
  withW1(t, true);
  const connectionId='seat-test-connection';
  const f = fixture(t,{}, {destinationProfile:()=>LEGACY_PROFILE,connectionIsLive:id=>id===connectionId});
  const set = f.store.setRouteWidth(worker, 3, { evidence: 'measured: pool-a starts 3 jobs from one poll', expectedGeneration: 0, actor: 'operator' });
  assert.deepEqual([set.width, set.source, set.generation], [3, 'record', 1]);
  assert.equal(set.effective_width,1);
  assert.equal(set.installation_qualification,'unqualified');
  assert.equal((await f.batch(8,connectionId)).granted, 1);
  assert.equal((await f.batch(2,connectionId)).granted, 1, 'live connection does not inherit worker ceiling');
  f.store.setRouteWidth(worker, null, { expectedGeneration: 1, actor: 'operator' });
  assert.equal(f.store.routeWidths().find(w => w.worker === worker).source, 'default');
  assert.equal((await f.batch(8,connectionId)).granted, 1);
  const audit = f.store.db.prepare('SELECT generation,width,previous_width FROM w1_route_width_audit ORDER BY seq').all().map(r => ({ ...r }));
  assert.deepEqual(audit, [{ generation: 1, width: 3, previous_width: null }, { generation: 2, width: null, previous_width: 3 }]);
});

test('a record above the job limit, without evidence, with a stale generation or by a worker is refused', t => {
  withW1(t, true);
  const f = fixture(t, { workerMaxClaims: { [worker]: 4 } });
  const write = (width, over = {}) => f.refusal(() => f.store.setRouteWidth(worker, width, { evidence: 'measured', expectedGeneration: 0, actor: 'operator', ...over }));
  assert.equal(write(5), 'route_width_above_limit');
  assert.equal(write(4, { evidence: ' ' }), 'route_width_evidence_required');
  assert.equal(write(4, { actor: 'dot' }), 'config_authority_required');
  assert.equal(write(4, { expectedGeneration: 2 }), 'generation_conflict');
  assert.equal(write(0), 'invalid_route_width');
  assert.equal(write(4), null);
  assert.equal(f.store.routeWidths().find(w=>w.worker===worker).recorded_width,4);
  assert.equal(f.store.reservationWidth(worker),1,'record does not qualify an unpaired caller');
  // The history is append-only and the record is never deleted.
  for (const sql of ['DELETE FROM w1_route_width_audit', "UPDATE w1_route_width_audit SET actor='x'", 'DELETE FROM w1_route_widths', 'UPDATE w1_route_widths SET width=8'])
    assert.throws(() => f.store.db.exec(sql), /append-only|retained|generation/);
});

// M-084 (v3 Amendment 6 W1-03): N must not exceed the worker's declared finish_handoff.max_jobs. Only an explicit
// max_jobs declares; no finish_handoff (or one without max_jobs) keeps today's live-limit bound and shows null.
test('route width is bounded by declared max_jobs: above refused, lowered declaration clamps, undeclared unbound by it', t => {
  withW1(t, true);
  const parsed = finish_handoff => parseWorkers({ workers: { [worker]: { connections: [{ issuer: 'i', subject: 's', client_id: 'c' }], ...(finish_handoff === undefined ? {} : { finish_handoff }) } } }).workers.get(worker);
  assert.equal(parsed({ max_jobs: 2 }).finishHandoff.declaredMaxJobs, 2);
  assert.equal(parsed({}).finishHandoff.declaredMaxJobs, undefined, 'finish_handoff without max_jobs declares nothing');
  assert.equal(parsed(true).finishHandoff.declaredMaxJobs, undefined);
  assert.equal(parsed(undefined).finishHandoff, undefined);
  const f = fixture(t);
  const cfg = f.store.workers.workers.get(worker);
  cfg.finishHandoff = parsed({ max_jobs: 2 }).finishHandoff;
  let refusal = null;
  try { f.store.setRouteWidth(worker, 3, { evidence: 'measured', expectedGeneration: 0, actor: 'operator' }); } catch (error) { refusal = JSON.parse(error.message); }
  assert.deepEqual([refusal.error, refusal.width, refusal.declared_max_jobs], ['route_width_above_limit', 3, 2]);
  assert.match(refusal.message, /3.*declared max_jobs of 2/);
  const set = f.store.setRouteWidth(worker, 2, { evidence: 'measured', expectedGeneration: 0, actor: 'operator' });
  assert.deepEqual([set.width, set.declared_max_jobs], [2, 2]);
  // Declaration later lowered (config reload): the existing record clamps at read time.
  cfg.finishHandoff = { ...cfg.finishHandoff, maxJobs: 1, declaredMaxJobs: 1 };
  const clamped = f.store.routeWidths().find(w => w.worker === worker);
  assert.deepEqual([clamped.width, clamped.recorded_width, clamped.declared_max_jobs], [1, 2, 1]);
  assert.equal(f.store.reservationWidth(worker), 1);
  // Undeclared again: bound is the live job limit only, declared_max_jobs is null, wider writes pass as today.
  delete cfg.finishHandoff;
  const undeclared = f.store.routeWidths().find(w => w.worker === worker);
  assert.deepEqual([undeclared.width, undeclared.declared_max_jobs], [2, null]);
  assert.equal(f.store.setRouteWidth(worker, 4, { evidence: 'measured', expectedGeneration: 1, actor: 'operator' }).width, 4);
});

// W1-02 (v3 line 104, Amendment 1 items 3-4): in v1 a seat is the lane a claim occupies. It is bound before the grant to
// the job's pool (its target worker: no other worker can be granted it, so an unassigned seat is unusable), the one
// tenant, the claim's credential (subject) and the lane key of its epoch, and no Store path changes a claimed job's compatibility profile.
test('a seat is bound to its pool, credential and lane: another worker is refused and the claim binding cannot be rewritten', async t => {
  withW1(t, true);
  const f = fixture(t);
  const other = (() => { try { f.store.claim('job-1', 'pool-b-run', subject, 8, null, 'muse', null, 3600000); } catch (error) { return error; } })();
  assert.ok(other, 'a worker outside the job pool gets no seat');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM claims WHERE request_id='job-1'").get().n, 0);
  assert.equal((await f.batch(1)).granted, 1);
  const seat = f.store.db.prepare("SELECT worker,subject,lane_key,epoch FROM claims WHERE request_id='job-1'").get();
  assert.deepEqual([seat.worker, seat.subject], [worker, subject]);
  assert.ok(seat.lane_key, 'the seat records its lane');
  for (const sql of ["UPDATE claims SET worker='muse' WHERE request_id='job-1'", "UPDATE claims SET lane_key='elsewhere' WHERE request_id='job-1'"])
    assert.throws(() => f.store.db.exec(sql), /immutable|lane key|constraint|ABORT|recorded/i, sql);
});

// Chooser gap: the queue-position estimate a requester sees (submit admission, routing rank) counts the jobs the
// chooser grants first, not the old list order (src/store.mjs admissionAnswer).
test('the admission estimate counts the jobs the chooser serves first', t => {
  withW1(t, true);
  const f = fixture(t);
  const ahead = opts => f.store.admissionAnswer(worker, 'review', opts.priority ?? 'normal', opts).ahead.count;
  // Eight ordinary jobs are queued. A waiting caller's new job still goes behind them all (W1-10).
  assert.equal(ahead({ callerWaiting: true }), 8);
  assert.equal(ahead({}), 8);
  // A new background job is the fourth grant of the H,H,H,L ring, not the ninth.
  assert.equal(ahead({ priority: 'background' }), 3);
  // A queued job counts only the jobs before it in service order.
  assert.equal(ahead({ excludeIds: ['job-3'] }), 2);
});

// Chooser gap, v3 W1.1 (line 193): a takeover after a releasable lease expiry is a new attempt that takes a new tail sequence and passes
// the ordinary chooser; it never jumps older queued work of its domain.
test('a takeover after a lease expiry waits behind older queued work of its domain', t => {
  withW1(t, true);
  const f = fixture(t);
  f.store.claim('job-1', 'first-run', subject, 8, null, worker, 'acq-first', 60000);
  f.tick(3600000 + 60000);
  const code = fn => { try { fn(); return 'granted'; } catch (error) { try { return JSON.parse(error.message).error; } catch { return error.message; } } };
  // The same credential rotating its idle run (the returning poll) is a new epoch too: its lease expired, so its grant
  // position is used up (lines 191, 193; audit ruling).
  assert.equal(code(() => f.store.claim('job-1', 'first-run', subject, 8, null, worker, 'acq-again', 60000)), 'allocation_order');
  // Another credential.
  assert.equal(code(() => f.store.claim('job-1', 'second-run', 'second-principal', 8, null, worker, 'acq-second', 60000)), 'allocation_order',
    'jobs 2..8 queued before the takeover attempt');
  assert.equal(f.store.db.prepare("SELECT status FROM assignments WHERE request_id='job-1'").get().status, 'claimed', 'a refused takeover changes nothing');
  assert.equal(f.store.db.prepare("SELECT service_sequence FROM assignments WHERE request_id='job-1'").get().service_sequence, 1);
  assert.equal(code(() => f.store.claim('job-2', 'second-run', subject, 8, null, worker, 'acq-2', 60000)), 'granted');
});

// Audit ruling (W1-08, list and grant share one predicate): the returning poll offers an idle claim as resume only when the
// chooser would grant its new epoch now (Store.w1MayRotate, the same check the claim makes).
test('an idle claim is offered as resume only when the chooser would grant it now', t => {
  withW1(t, true);
  const f = fixture(t, {}, { resumeIdleMs: 1 });
  const resumes = () => f.store.listPending(worker, { generation: pollGeneration({ subject }) }).filter(x => x.resume).map(x => x.request_id);
  const code = fn => { try { fn(); return 'granted'; } catch (error) { try { return JSON.parse(error.message).error; } catch { return error.message; } } };
  f.store.claim('job-1', 'first-run', subject, 8, null, worker, 'acq-first', 60000);
  f.tick(60000 + 1000);
  // jobs 2..8 are older than job-1's new tail sequence: no resume offer, and the claim agrees.
  assert.deepEqual(resumes(), []);
  assert.equal(code(() => f.store.claim('job-1', 'first-run', subject, 8, null, worker, 'acq-again', 60000)), 'allocation_order');
  for (let i = 2; i <= 8; i++) f.store.cancel(`job-${i}`);
  // Nothing older waits: the offer appears and the claim grants it.
  assert.deepEqual(resumes(), ['job-1']);
  const state = () => ({ seq: f.store.db.prepare("SELECT service_sequence s FROM assignments WHERE request_id='job-1'").get().s,
    counter: f.store.db.prepare('SELECT last FROM w1_service_counter').get().last,
    generation: f.store.db.prepare('SELECT max(generation) g FROM w1_domain_pointer').get().g ?? 0 });
  const before = state();
  const resumed = f.store.claim('job-1', 'first-run', subject, 8, null, worker, 'acq-resume', 60000);
  assert.equal(resumed.resumed, true);
  // The rotation took a new tail service sequence and advanced the domain pointer (lines 191, 193).
  const after = state();
  assert.equal(after.seq, before.counter + 1);
  assert.equal(after.generation, before.generation + 1);
  // The other path: once the rotated run's lease also expires, another credential's takeover is granted the same way.
  f.tick(60000 + 1000);
  const mid = state();
  const taken = f.store.claim('job-1', 'second-run', 'second-principal', 8, null, worker, 'acq-take', 60000);
  assert.ok(taken.claim_id && !taken.resumed);
  const end = state();
  assert.equal(end.seq, mid.counter + 1, 'the takeover took a new tail service sequence');
  assert.equal(end.generation, mid.generation + 1, 'the takeover advanced the pointer');
});

// Audit ruling (W1-08, held-work control, v3 line 195): the held run's own claim under its live or held epoch is not a
// fresh grant. It bypasses the chooser even while older work waits, keeps its epoch and service sequence and leaves the
// pointer as it was. The listing offers no new-epoch resume for it: that route needs stop proof first, so the claim
// refuses it the same way.
test('the holder continues its own live or held epoch without the chooser, and no new epoch is offered for it', t => {
  withW1(t, true);
  const f = fixture(t, {}, { resumeIdleMs: 1 });
  // A workspace-capable run: its lease expiry opens a stop-unproved hold instead of releasing the job.
  f.store.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES(?,?,?,'write',?,?,1,?)")
    .run('fixture_publish', 'fixture', '{}', JSON.stringify({ kind: 'command' }), '0'.repeat(64), f.store.stamp());
  f.store.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,?,?)').run('fixture_publish', worker, f.store.stamp(), null, null);
  const resumes = () => f.store.listPending(worker, { generation: pollGeneration({ subject }) }).filter(x => x.resume).map(x => x.request_id);
  const code = fn => { try { fn(); return 'granted'; } catch (error) { try { return JSON.parse(error.message).error ?? error.message; } catch { return error.message; } } };
  const state = () => ({ seq: f.store.db.prepare("SELECT service_sequence s FROM assignments WHERE request_id='job-1'").get().s,
    counter: f.store.db.prepare('SELECT last FROM w1_service_counter').get()?.last ?? null,
    pointer: f.store.db.prepare('SELECT max(generation) g FROM w1_domain_pointer').get().g ?? 0 });
  // Jobs 2..8 stay queued: every one of them is served before any new epoch of job-1.
  const first = f.store.claim('job-1', 'held-run', subject, 8, null, worker, 'acq-held', 60000);
  const before = state();
  // Live epoch: the exact retry is granted as the same claim while jobs 2..8 are queued.
  const live = f.store.claim('job-1', 'held-run', subject, 8, null, worker, 'acq-held', 60000);
  assert.deepEqual([live.claim_id, live.epoch, live.duplicate], [first.claim_id, first.epoch, true]);
  assert.deepEqual(state(), before);
  // Held epoch: the lease expires with no stop proof, so the job is held for its run.
  f.tick(60000 + 1000);
  f.store.sweepStaleLeases();
  assert.ok(f.store.stopUnprovedHold('job-1', first.claim_id), 'the expired run is held, not released');
  assert.deepEqual(resumes(), [], 'no new epoch is offered while the old run may still be working');
  assert.equal(code(() => f.store.claim('job-1', 'held-run', subject, 8, null, worker, 'acq-new', 60000)), 'stop_unproved', 'a new epoch is refused the same way');
  const held = f.store.claim('job-1', 'held-run', subject, 8, null, worker, 'acq-held', 60000);
  assert.deepEqual([held.claim_id, held.epoch, held.duplicate], [first.claim_id, first.epoch, true], 'the held run continues its own epoch');
  assert.equal(f.store.stopUnprovedHold('job-1', first.claim_id), null, 'the hold resolved as holder_returned');
  assert.deepEqual(state(), before, 'held-work control takes no service sequence and leaves the pointer');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM assignments WHERE status='queued'").get().n, 7, 'the older work still waits');
});

// Audit ruling on the chooser routes (v3 line 191; line 67): a native protocol job passes the chooser in its own profile.
test('an ordinary profile key is unchanged by the protocol profile mark', () => {
  const row = { target_worker: 'pool-a', execution: 'host', required_capabilities: '["identified_questions"]' };
  const old = 'p_' + createHash('sha256').update(JSON.stringify(['pool-a', 'host', '["identified_questions"]'])).digest('hex').slice(0, 16);
  assert.equal(w1Domain(row).key, JSON.stringify(['pool-a', old]));
  assert.equal(w1Domain({ ...row, protocol_job: 0 }).key, JSON.stringify(['pool-a', old]));
  assert.notEqual(w1Domain({ ...row, protocol_job: 1 }).key, w1Domain(row).key);
});

test('protocol jobs are granted in their own FIFO order, apart from ordinary work of the same worker', t => {
  withW1(t, true);
  const f = fixture(t);
  const protocol = id => f.store.submit({ schema_version: 1, request_id: id, brief: `protocol ${id}`, inputs: [], expected_output: 'Result', execution_scope: 'read-only',
    protocol: { profile: 'job-v0', source: 'test', scope: 'test', policy: 'test', destination: 'test', retain_until_ms: start + 86400000 } }, { mode: 'none' }, null, 'owner');
  protocol('proto-1'); f.tick(1000); protocol('proto-2');
  const native = (id, acq) => f.store.claim(id, 'native', subject, 8, null, worker, acq, 3600000, { key: `claim-${acq}`, revision: 1 });
  const code = fn => { try { fn(); return 'granted'; } catch (error) { try { return JSON.parse(error.message).error; } catch { return error.message; } } };
  assert.equal(code(() => native('proto-2', 'a2')), 'allocation_order', 'the newer protocol job waits for the older one');
  // The older protocol job is granted although eight older ordinary jobs wait: they are another profile.
  assert.equal(code(() => native('proto-1', 'a1')), 'granted');
  assert.equal(code(() => native('proto-2', 'a3')), 'granted');
  assert.equal(code(() => f.store.claim('job-2', 'run', subject, 8, null, worker, 'acq-j2', 3600000)), 'allocation_order', 'ordinary FIFO is unchanged');
  assert.equal(code(() => f.store.claim('job-1', 'run', subject, 8, null, worker, 'acq-j1', 3600000)), 'granted');
});

// W1-03 (v3 W1.1: "no fresh valid reservation means no grant"; Amendment 6 default: the authenticated poll's acquisition_id plus its
// declared available is the v1 reservation). The Store enforces it at the grant: the live connection of the poll (assertLiveConnection),
// the poll's slot in its batch plan, the route width, and, when the bridge issued a lane reservation for one request, that request first.
// A reservation that has lapsed (admissionReservation returns null) reserves nothing: the ordinary order applies.
test('a live admission reservation keeps its request first; a lapsed one reserves nothing', t => {
  withW1(t, true);
  const f = fixture(t);
  const code = fn => { try { fn(); return 'granted'; } catch (error) { try { return JSON.parse(error.message).error; } catch { return error.message; } } };
  let reserved = 'job-3';
  f.store.admissionReservation = name => name === worker && reserved ? { request_id: reserved } : null;
  assert.equal(code(() => f.store.claim('job-1', 'run', subject, 8, null, worker, 'acq-1', 3600000)), 'allocation_order', 'the oldest job yields to the request the lane was reserved for');
  assert.equal(code(() => f.store.claim('job-3', 'run', subject, 8, null, worker, 'acq-3', 3600000)), 'granted', 'the reserved request is granted');
  reserved = null; // the reservation lapsed
  assert.equal(code(() => f.store.claim('job-1', 'run', subject, 8, null, worker, 'acq-1', 3600000)), 'granted', 'with no reservation the ordinary order applies');
});

test('a poll whose connection is not live gets no grant (the reservation is bound to the live connection)', async t => {
  withW1(t, true);
  const f = fixture(t);
  f.store.connectionIsLive = () => false; // the connection that made the poll is gone
  const refusalOf = fn => { try { fn(); return 'granted'; } catch (error) { try { return JSON.parse(error.message).error; } catch { return error.message; } } };
  assert.equal(refusalOf(() => f.store.claim('job-1', 'run', subject, 8, null, worker, 'acq-1', 3600000, null, 'conn-gone')), 'connection_not_live');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM claims").get().n, 0);
});

// With the go-live switch off the chooser does not run, so an admission reservation orders nothing and claims keep today's order.
test('W1 off: a live admission reservation does not make the oldest job yield', t => {
  withW1(t, false);
  const f = fixture(t);
  const code = fn => { try { fn(); return 'granted'; } catch (error) { try { return JSON.parse(error.message).error; } catch { return error.message; } } };
  f.store.admissionReservation = name => name === worker ? { request_id: 'job-3' } : null;
  assert.equal(code(() => f.store.claim('job-1', 'run', subject, 8, null, worker, 'acq-1', 3600000)), 'granted', 'no allocation_order while W1 is off');
});
