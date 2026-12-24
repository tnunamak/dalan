// W1-46 (v3 Amendment 1 item 3, falsifier: "a lane goes to new work while the stop of the claim that held it is unproved ...
// after a lease expiry or a claim abandon"). An owner abandon of a live claim is a stop request, never stop proof. With no
// release basis its lane stays held, exactly as at a lease expiry, until stop proof or the owner's retirement; with the fence
// as basis the basis is recorded and the job requeues. Either way the owner_abandoned bucket stays empty.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { ownerIssuerFingerprint } from './w1-retirement.mjs';
import { LEGACY_PROFILE } from './workers.mjs';
import { scratchDir } from './test-support/scratch.mjs';

const home = scratchDir('dalan-owner-abandon-hold-'), worker = 'dot';
const MIN = 60000, HOUR = 3600000;
const limits = { intervalMs: 10 * MIN, maxCount: 3, silenceMs: 20 * MIN, leaseMs: HOUR, laneCapacity: 6, rewakeMs: 90000, rewakeWindowMs: 2 * HOUR,
  breakSilenceMs: 20 * MIN, breakProbeMs: 30 * MIN, maxClaimsPerHour: 30, maxToolCallsPerHour: 330, maxResponseBytesPerHour: 2500000 };

// The owner issuer the server derives from the operator key it verified (src/server.mjs /retire/decide).
const ISSUER = ownerIssuerFingerprint('fixture-operator-key');
function fixture(name, extraLimits = {}, record = { unmediatedEffects: false }) {
  const clock = { now: Date.parse('2026-12-15T00:00:00.000Z') };
  const workers = { ...LEGACY_PROFILE, workers: new Map([['dot', { ...LEGACY_PROFILE.workers.get('dot'), ...record }]]) };
  const s = new Store(join(home, `${name}.db`), { now: () => clock.now, capacity: 6, limits: { ...limits, ...extraLimits }, workers, ownerIssuer: ISSUER });
  s.startedMs = clock.now - HOUR;
  const submit = id => s.submit({ schema_version: 1, request_id: id, brief: id, inputs: [], expected_output: 'r', execution_scope: 'read-only' }, { mode: 'none' }, '', 'owner');
  const claim = (id, capacity = 6) => s.claim(id, 'dot', 'local-principal', capacity, null, 'dot', `acq-${id}-${clock.now}`);
  // An outside-effect command tool granted for this one job, so the fence is not a release basis for its claim.
  const expose = id => {
    const tool = `pub-${id}`;
    s.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES(?,'t','{}','write',?,?,1,?)")
      .run(tool, JSON.stringify({ kind: 'command' }), '0'.repeat(64), s.stamp());
    s.db.prepare("INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,NULL,?)")
      .run(tool, '@' + worker, s.stamp(), JSON.stringify({ request_id: id, expires_at: new Date(clock.now + 30 * 86400000).toISOString() }));
    assert.equal(s.markWorkerExposure('dot', 'call_tool_write'), 1);
  };
  const status = id => s.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id).status;
  const claimRow = id => s.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
  return { s, clock, submit, claim, expose, status, claimRow };
}

test('an owner abandon of a live claim with no release basis keeps its lane until stop proof; the seat is not handed to new work', () => {
  const { s, clock, submit, claim, expose, status, claimRow } = fixture('held');
  submit('a');
  const a = claim('a', 1);
  expose('a');
  const result = s.abandon('a', { actor: 'operator', reason: 'operator_abandon' });
  // The owner sees the abandon: the grant ended now and the reply names the held lane and how it is freed.
  assert.equal(result.lane, 'held');
  assert.deepEqual([result.abandoned.claim_id, result.abandoned.epoch, result.abandoned.actor], [a.claim_id, a.epoch, 'operator']);
  assert.equal(result.stop_unproved.reason, 'owner_abandoned: operator: operator_abandon');
  assert.equal(status('a'), 'claimed', 'the job stays bound to its run until its stop is proved');
  assert.ok(s.leaseExpired(claimRow('a')), 'the grant has ended: the run\'s calls are refused');
  assert.equal(s.reviveHeldClaim(claimRow('a')), false, 'the abandoned run cannot come back and take the job again');
  const hold = s.stopUnprovedHold('a', a.claim_id);
  assert.ok(hold && !hold.resolved_at, 'the same held_stop_unproved hold a lease expiry opens');
  assert.ok(s.db.prepare("SELECT 1 FROM w1_debt_reviews WHERE request_id='a' AND state='open'").get(), 'the held charge gets its debt review');
  assert.deepEqual(s.unalertedStopUnprovedHolds().map(h => [h.request_id, h.reason]), [['a', 'owner_abandoned: operator: operator_abandon']],
    'the owner gets the held-job notice');

  // The seat is not handed to new work while the stop is unproved, whatever the lease sweep does.
  submit('b');
  // Refused for capacity, not for its turn: b is the only queued job.
  const full = /capacity|lane|limit|full/i;
  assert.throws(() => claim('b', 1), e => full.test(e.message) && !/allocation_order/.test(e.message), 'a held lane is still charged');
  clock.now += 2 * HOUR;
  s.sweepStaleLeases();
  assert.equal(status('a'), 'claimed');
  assert.throws(() => claim('b', 1), e => full.test(e.message) && !/allocation_order/.test(e.message), 'still charged after the sweep');
  let acct = s.chargeAccounting();
  assert.deepEqual([acct.exposed_fenced, acct.owner_abandoned, acct.unaccounted], [['a@1'], [], []]);

  // Stop proof frees it: the sweep requeues the job and the lane goes to new work.
  s.transaction(() => s.resolveStopUnprovedInTransaction('a', a.claim_id, 'stop_proved', 'observer:fixture'));
  s.sweepStaleLeases();
  assert.equal(status('a'), 'queued');
  claim('b', 1);
  assert.equal(status('b'), 'claimed', 'the freed seat goes to new work');
  acct = s.chargeAccounting();
  assert.deepEqual([acct.owner_abandoned, acct.unaccounted], [[], []]);
  s.db.close();
});

const typed = fn => { try { fn(); } catch (error) { return error.code; } return 'no refusal'; };

// Audit condition (v3 lines 124-126): a second abandon is no shortcut around retirement. It takes the same retirement path, with its
// policy switch, cooling floor, decision cutoff and risk allowance, and the reply names only a route that works on this bridge.
test('abandoning the held claim again is refused while retirement is off; the reply names no retirement route', () => {
  const { s, submit, claim, expose, status } = fixture('again-off');
  submit('a');
  const a = claim('a');
  expose('a');
  const first = s.abandon('a', { actor: 'operator', reason: 'first' });
  assert.match(first.note, /until the host proves the run stopped/);
  assert.match(first.note, new RegExp(`off for ${worker}`));
  assert.doesNotMatch(first.note, /releases the job itself/, 'the abandoned run cannot release the job (M-027)');
  const view = s.stopUnprovedView({ state: 'active', request_id: 'a', claim_id: a.claim_id }).stop_unproved;
  assert.doesNotMatch(view.remedy, /releases the job itself|same decision/);
  assert.match(view.remedy, /does not retire it.*generation_required.*dalan retire decide/);
  assert.doesNotMatch(first.note, /retire decide/, 'no route this bridge would refuse');
  let message = '';
  try { s.abandon('a', { actor: 'operator', reason: 'second' }); } catch (error) { assert.equal(error.code, 'disabled'); message = JSON.parse(error.message).message; }
  assert.match(message, /until its stop is proved/);
  assert.doesNotMatch(message, /comes back/, 'the abandoned run cannot come back, so that is no route');
  assert.equal(status('a'), 'claimed');
  assert.ok(s.stopUnprovedHold('a', a.claim_id));
  s.db.close();
});

// M-348: a plain abandon names no policy generation, so after the cooling floor it is still refused (generation_required);
// the named decision retires the charge. M-087: retirement ends the job instead of requeueing it.
test('with retirement on, a second abandon passes through the same checks: the cooling floor refuses it, then only the named decision frees the lane', () => {
  // With the W1 switch on, retirement also needs the owner's recorded provider ceiling (audit ruling R4).
  const { s, clock, submit, claim, expose, status } = fixture('again-on', { providerPhysicalCeiling: { [worker]: 10 } });
  s.setRetirementPolicy('dot', { generation: s.retirementPolicy('dot').generation, actor: 'operator', enabled: true });
  submit('a');
  const a = claim('a');
  // The run was shown an outside-effect tool and the grant is then revoked: the disclosure mark still refuses the fence,
  // and no live tool blocks retirement.
  expose('a');
  s.db.prepare("DELETE FROM tool_grants WHERE tool='pub-a'").run();
  const first = s.abandon('a', { actor: 'operator', reason: 'first' });
  assert.equal(first.lane, 'held');
  const review = s.db.prepare("SELECT * FROM w1_debt_reviews WHERE request_id='a' AND state='open'").get();
  assert.match(first.note, new RegExp(`dalan retire decide ${review.review_id} --generation ${s.retirementPolicy('dot').generation}`));
  assert.match(first.note, /cooling floor ends at/);
  assert.match(first.note, /ends the job/);
  assert.doesNotMatch(first.note, /abandoning it again does the same/);
  assert.equal(typed(() => s.abandon('a', { actor: 'operator', reason: 'second' })), 'cooling', 'no shortcut around the cooling floor');
  assert.equal(status('a'), 'claimed');
  clock.now = Date.parse(review.cooling_until) + MIN;
  assert.equal(typed(() => s.abandon('a', { actor: 'operator', reason: 'third' })), 'generation_required', 'a plain abandon never retires');
  assert.equal(status('a'), 'claimed');
  const retired = s.retire(review.review_id, { actor: 'operator', generation: s.retirementPolicy('dot').generation, issuer: ISSUER }).released;
  assert.equal(status('a'), 'cancelled', 'retirement ends the job; it is never requeued');
  assert.equal(retired.released.epoch, a.epoch);
  assert.equal(s.db.prepare('SELECT resolution FROM stop_unproved_holds WHERE request_id=? AND claim_id=?').get('a', a.claim_id).resolution, 'owner_released');
  const acct = s.chargeAccounting();
  assert.deepEqual([acct.safely_released, acct.owner_abandoned, acct.unaccounted], [['a@1'], [], []]);
  s.db.close();
});

test('with retirement on but the run still holding an outside-effect tool, the reply names that blocker, not a retire command', () => {
  const { s, submit, claim, expose } = fixture('on-blocked', { providerPhysicalCeiling: { [worker]: 10 } });
  s.setRetirementPolicy('dot', { generation: s.retirementPolicy('dot').generation, actor: 'operator', enabled: true });
  submit('a');
  claim('a');
  expose('a');
  const first = s.abandon('a', { actor: 'operator', reason: 'first' });
  assert.match(first.note, /cannot be retired now \(old_epoch_unfenced\)/);
  assert.doesNotMatch(first.note, /retire decide w1rev_/, 'no concrete retire command while retirement would refuse');
  assert.match(first.note, /Revoke that grant first/);
  s.db.close();
});

// A record that says nothing is what a worker removed from workers.json has.
test('a run of a worker no longer in workers.json is held, and the reply offers no setting', () => {
  const { s, submit, claim, status } = fixture('removed', {}, { unmediatedEffects: undefined });
  submit('a');
  claim('a');
  const first = s.abandon('a', { actor: 'operator', reason: 'stuck' });
  assert.equal(first.lane, 'held');
  assert.equal(status('a'), 'claimed');
  assert.doesNotMatch(first.note, /unmediated_effects/);
  s.db.close();
});

test('a working lent run does not keep an owner-abandoned grant alive', () => {
  const { s, submit, claim, expose, status, claimRow } = fixture('lent');
  submit('a');
  const a = claim('a');
  expose('a');
  s.lentRunHoldingClaim = () => true; // the host's lent command for this claim is still running
  const first = s.abandon('a', { actor: 'operator', reason: 'stuck' });
  assert.equal(first.lane, 'held');
  assert.ok(s.leaseExpired(claimRow('a')), 'the grant has ended although the lent command still runs');
  assert.throws(() => s.finish('a', a.claim_id, 'completed', 'done', 'result', 'local-principal', null, 'dot'), 'the abandoned run cannot finish the job');
  assert.equal(status('a'), 'claimed');
  assert.ok(s.stopUnprovedHold('a', a.claim_id), 'still held, so the lane stays charged');
  s.db.close();
});

test('after stop proof the job is requeued under the owner\'s reason, not counted as a lease expiry', () => {
  const { s, submit, claim, expose, status } = fixture('budget', { maxClaimExpiriesPerJob: 1 });
  submit('a');
  const a = claim('a');
  expose('a');
  s.abandon('a', { actor: 'operator', reason: 'stuck' });
  s.transaction(() => s.resolveStopUnprovedInTransaction('a', a.claim_id, 'stop_proved', 'observer:fixture'));
  s.sweepStaleLeases();
  assert.equal(status('a'), 'queued', 'requeued, not failed as lease_expired_repeatedly');
  const event = s.db.prepare("SELECT reason FROM lifecycle_events WHERE request_id='a' AND type='abandoned' ORDER BY rowid DESC").get();
  assert.equal(event.reason, 'owner_abandoned: operator: stuck');
  assert.equal(s.claimExpiries('a'), 0);
  s.db.close();
});

test('a takeover after stop proof, before the sweep, is also the owner\'s abandon and spends no expiry', () => {
  const { s, submit, claim, expose, status } = fixture('budget-takeover', { maxClaimExpiriesPerJob: 1 });
  submit('a');
  const a = claim('a');
  expose('a');
  s.abandon('a', { actor: 'operator', reason: 'stuck' });
  s.transaction(() => s.resolveStopUnprovedInTransaction('a', a.claim_id, 'stop_proved', 'observer:fixture'));
  const next = claim('a');
  assert.equal(next.epoch, a.epoch + 1, 'a new run takes the job over once its stop is proved');
  assert.equal(status('a'), 'claimed');
  const event = s.db.prepare("SELECT reason FROM lifecycle_events WHERE request_id='a' AND type='abandoned' ORDER BY rowid DESC").get();
  assert.equal(event.reason, 'owner_abandoned: operator: stuck');
  assert.equal(s.claimExpiries('a'), 0);
  s.db.close();
});

test('an owner abandon whose fence is a release basis records that basis and requeues; owner_abandoned stays empty', () => {
  const { s, submit, claim, status } = fixture('fenced');
  submit('a');
  const a = claim('a');
  const result = s.abandon('a', { actor: 'operator', reason: 'operator_abandon' });
  assert.equal(result.status, 'queued');
  assert.equal(status('a'), 'queued');
  const row = s.db.prepare('SELECT resolution,resolved_by FROM stop_unproved_holds WHERE request_id=? AND claim_id=?').get('a', a.claim_id);
  assert.equal(row.resolution, 'epoch_fenced_no_outside_effect');
  const acct = s.chargeAccounting();
  assert.deepEqual([acct.safely_released, acct.owner_abandoned, acct.unaccounted], [['a@1'], [], []]);
  s.db.close();
});

test('an owner abandon with the proof that this run stopped ends its deadline; without the proof, or for another run, nothing is given early', () => {
  const { s, submit, claim, status } = fixture('stopped-run');
  submit('a'); submit('b');
  const a = claim('a'), b = claim('b');
  assert.throws(() => s.abandon('a', { actor: 'operator', stopped: { claim_id: b.claim_id, epoch: a.epoch } }), /claim_superseded/);
  assert.throws(() => s.abandon('a', { actor: 'operator', stopped: { claim_id: a.claim_id, epoch: a.epoch + 1 } }), /claim_superseded/);
  assert.equal(status('a'), 'claimed', 'a proof about another run changes nothing');
  assert.equal(s.abandon('a', { actor: 'operator', stopped: { claim_id: a.claim_id, epoch: a.epoch } }).status, 'queued');
  assert.equal(claim('a').epoch, a.epoch + 1, 'the next run starts at once');
  assert.equal(s.abandon('b', { actor: 'operator' }).status, 'queued');
  assert.throws(() => claim('b'), /claim_busy: prior lease has not expired/);
  s.db.close();
});

test('M-027: the abandoned run\'s own release cannot free an owner-abandoned held lane', () => {
  const { s, submit, claim, expose, status } = fixture('release-refused');
  submit('a');
  const a = claim('a');
  expose('a');
  assert.equal(s.abandon('a', { actor: 'operator', reason: 'stuck' }).lane, 'held');
  assert.throws(() => s.releaseWorkerClaim('a', a.claim_id, a.epoch, 'giving it back'),
    e => e.code === 'stop_unproved' && /release cannot free the held lane/.test(JSON.parse(e.message).message));
  assert.equal(status('a'), 'claimed', 'still held: no requeue on the worker\'s word');
  assert.ok(s.stopUnprovedHold('a', a.claim_id), 'hold unresolved');
  assert.equal(s.db.prepare("SELECT count(*) n FROM voluntary_release_receipts WHERE request_id='a'").get().n, 0, 'no release receipt');
  s.db.close();
});

test('M-097: an owner abandon of an expired, fence-releasable claim records the recovery basis', () => {
  const { s, clock, submit, claim, status } = fixture('expired-fenced');
  submit('a');
  const a = claim('a');
  clock.now += 2 * HOUR; // lease lapsed, sweep has not run: no hold row yet
  const result = s.abandon('a', { actor: 'operator', reason: 'operator_abandon' });
  assert.equal(result.status, 'queued');
  assert.equal(status('a'), 'queued');
  const row = s.db.prepare('SELECT resolution,resolved_by FROM stop_unproved_holds WHERE request_id=? AND claim_id=?').get('a', a.claim_id);
  assert.deepEqual([row?.resolution, row?.resolved_by], ['epoch_fenced_no_outside_effect', 'operator'], 'basis row recorded');
  const acct = s.chargeAccounting();
  assert.deepEqual([acct.safely_released, acct.owner_abandoned, acct.unaccounted], [['a@1'], [], []]);
  s.db.close();
});
