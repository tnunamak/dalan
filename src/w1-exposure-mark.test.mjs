// W1-20 (v3 W1.2): the Store commits the disclosure mark before any effect-capable token, read, dispatch, exchange or partial
// response leaves, and the release decision reads the mark as a THIRD reason to hold, beside a native protocol job and the live
// outside-effect tools (Store.fenceRefusal). Amendment 1 item 3: every grant is exposed from its grant transaction (exposed_at);
// effect-capable authority is stamped at the tool edges (list_tools, call_tool_*) and survives a revoked or expired grant.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { ownerIssuerFingerprint } from './w1-retirement.mjs';
import { LEGACY_PROFILE } from './workers.mjs';
import { scratchDir } from './test-support/scratch.mjs';

const home = scratchDir('dalan-exposure-mark-');
const MIN = 60000, HOUR = 3600000;
const limits = { intervalMs: 10 * MIN, maxCount: 3, silenceMs: 20 * MIN, leaseMs: HOUR, laneCapacity: 2, rewakeMs: 90000, rewakeWindowMs: 2 * HOUR,
  breakSilenceMs: 20 * MIN, breakProbeMs: 30 * MIN, maxClaimsPerHour: 30, maxToolCallsPerHour: 330, maxResponseBytesPerHour: 2500000 };
let n = 0;
function fixture() {
  const clock = { now: Date.parse('2026-12-15T00:00:00.000Z') };
  // The worker declares it cannot act outside Dalan, so only the mark can hold a quiet job here.
  const workers = { ...LEGACY_PROFILE, workers: new Map([['dot', { ...LEGACY_PROFILE.workers.get('dot'), unmediatedEffects: false }]]) };
  const s = new Store(join(home, `s${n++}.db`), { now: () => clock.now, capacity: 2, limits, workers, ownerIssuer: ownerIssuerFingerprint('fixture-operator-key') });
  s.startedMs = clock.now - HOUR;
  return { s, clock };
}
const submit = (s, id) => s.submit({ schema_version: 1, request_id: id, brief: `mark ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only' }, { mode: 'none' }, '', 'owner');
const claim = (s, id, acq) => s.claim(id, 'dot', 'local-principal', 2, null, 'dot', acq);
const hold = (s, id) => s.db.prepare('SELECT * FROM stop_unproved_holds WHERE request_id=? ORDER BY epoch DESC LIMIT 1').get(id);
const row = (s, id) => s.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
const status = (s, id) => s.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id).status;
function grantTool(s, name, expiresAt = null) {
  s.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES(?,?,?,'write',?,?,1,?)")
    .run(name, 'fixture tool', '{}', JSON.stringify({ kind: 'command' }), '0'.repeat(64), s.stamp());
  s.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,?,NULL)').run(name, 'dot', s.stamp(), expiresAt);
}
const revoke = (s, name) => s.db.prepare('DELETE FROM tool_grants WHERE tool=?').run(name);

test('every grant is exposed from its grant transaction; with no effect-capable disclosure the fence still releases (control)', () => {
  const { s, clock } = fixture();
  submit(s, 'plain');
  const granted = claim(s, 'plain', 'acq-1');
  const c = row(s, 'plain');
  assert.equal(c.claim_id, granted.claim_id);
  assert.equal(c.exposed_at, s.stamp(), 'the grant transaction stamped exposed_at');
  assert.equal(c.exposed_edge, 'claim_grant');
  assert.equal(c.effect_exposed_at, null, 'no effect-capable authority was disclosed');
  clock.now += HOUR + MIN;
  assert.deepEqual([...s.sweepStaleLeases()], ['plain'], 'requeued by the fence');
  assert.equal(hold(s, 'plain').resolution, 'epoch_fenced_no_outside_effect');
  assert.equal(status(s, 'plain'), 'queued');
});

test('a grant revoked after a tool call still holds the lapsed epoch (fails without the mark)', () => {
  const { s, clock } = fixture();
  submit(s, 'revoked');
  grantTool(s, 'fixture_publish');
  const granted = claim(s, 'revoked', 'acq-1');
  assert.equal(s.markWorkerExposure('dot', 'call_tool_write'), 1, 'the tool edge committed the mark before dispatch');
  const marked = row(s, 'revoked');
  assert.ok(marked.effect_exposed_at);
  assert.deepEqual(JSON.parse(marked.effect_exposed_basis), { edge: 'call_tool_write', tools: ['fixture_publish'], kinds: { fixture_publish: 'command' } });
  revoke(s, 'fixture_publish');
  assert.equal(s.outsideEffectTools(marked).length, 0, 'the live check no longer sees any tool');
  clock.now += HOUR + MIN;
  const swept = s.sweepStaleLeases();
  assert.deepEqual([...swept], [], 'not requeued');
  assert.deepEqual(swept.held, ['revoked']);
  assert.equal(status(s, 'revoked'), 'claimed');
  assert.equal(row(s, 'revoked').claim_id, granted.claim_id, 'the lane stays charged to the exposed epoch');
  assert.match(hold(s, 'revoked').fence_refused, /^exposed_unproven: call_tool_write at .* \(fixture_publish\)$/);
  assert.equal(hold(s, 'revoked').resolved_at, null);
});

test('a grant that expires mid-run after list_tools holds as well; a tool the worker never listed or called does not', () => {
  const { s, clock } = fixture();
  submit(s, 'listed'); submit(s, 'never');
  grantTool(s, 'fixture_short', new Date(clock.now + 30 * MIN).toISOString());
  claim(s, 'listed', 'acq-l');
  s.markWorkerExposure('dot', 'list_tools');
  // A second worker row of the same name cannot exist; run the never-listed job in its own store.
  clock.now += HOUR + MIN;
  assert.deepEqual(s.sweepStaleLeases().held, ['listed']);
  assert.match(hold(s, 'listed').fence_refused, /^exposed_unproven: list_tools/);
  const other = fixture();
  submit(other.s, 'never');
  grantTool(other.s, 'fixture_short', new Date(other.clock.now + 30 * MIN).toISOString());
  claim(other.s, 'never', 'acq-n');
  other.clock.now += HOUR + MIN;
  assert.deepEqual([...other.s.sweepStaleLeases()], ['never'], 'nothing was disclosed, and the short grant expired');
  assert.equal(hold(other.s, 'never').resolution, 'epoch_fenced_no_outside_effect');
});

test('a tool granted after the claim joins the mark; the next epoch starts clean', () => {
  const { s, clock } = fixture();
  submit(s, 'late');
  claim(s, 'late', 'acq-1');
  assert.equal(s.markWorkerExposure('dot', 'list_tools'), 0, 'no effect-capable tool yet: no mark, and no write lock taken');
  assert.equal(row(s, 'late').effect_exposed_at, null);
  grantTool(s, 'fixture_late');
  assert.equal(s.markWorkerExposure('dot', 'call_tool_write'), 1);
  assert.equal(s.markWorkerExposure('dot', 'call_tool_write'), 0, 'the same tool set is not stamped twice');
  s.db.prepare('UPDATE claims SET lease_deadline_at=? WHERE request_id=?').run(new Date(clock.now - 1).toISOString(), 'late');
  revoke(s, 'fixture_late');
  assert.deepEqual(s.sweepStaleLeases().held, ['late']);
  // The owner ends the held epoch; a new epoch is a new disclosure and carries no old mark.
  s.transaction(() => s.resolveStopUnprovedInTransaction('late', row(s, 'late').claim_id, 'stop_proved', 'observer:fixture'));
  assert.deepEqual([...s.sweepStaleLeases()], ['late']);
  const next = claim(s, 'late', 'acq-2');
  assert.equal(next.epoch, 2);
  assert.equal(row(s, 'late').effect_exposed_at, null, 'a new epoch resets the effect-capable mark');
  assert.ok(row(s, 'late').exposed_at);
});

test('M-254: cancelling after stop proof writes no false stop_unproved event and frees the lane', () => {
  const { s, clock } = fixture();
  submit(s, 'proved-then-cancelled');
  grantTool(s, 'fixture_publish');
  claim(s, 'proved-then-cancelled', 'acq-1');
  s.markWorkerExposure('dot', 'call_tool_write');
  revoke(s, 'fixture_publish');
  clock.now += HOUR + MIN;
  assert.deepEqual(s.sweepStaleLeases().held, ['proved-then-cancelled']);
  // Stop proof lands, but the sweep has not requeued the job yet when the owner cancels.
  s.transaction(() => s.resolveStopUnprovedInTransaction('proved-then-cancelled', row(s, 'proved-then-cancelled').claim_id, 'stop_proved', 'observer:fixture'));
  const events = () => s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='revoke_grant'").get('proved-then-cancelled').n;
  const before = events();
  s.dispatchWake = false;
  s.cancel('proved-then-cancelled', 'no longer needed');
  assert.equal(status(s, 'proved-then-cancelled'), 'cancelled');
  assert.equal(hold(s, 'proved-then-cancelled').resolution, 'stop_proved', 'the stop proof basis is kept');
  assert.equal(events(), before, 'no false revoke_grant stop_unproved event');
  assert.equal(s.dispatchWake, true, 'laneFreed fired: nothing charges the lane');
});

test('M-319: the hold remedy says revocation frees the lane only when the epoch was never exposed', () => {
  const { s, clock } = fixture();
  submit(s, 'remedy');
  grantTool(s, 'fixture_publish');
  claim(s, 'remedy', 'acq-1');
  s.markWorkerExposure('dot', 'call_tool_write');
  revoke(s, 'fixture_publish');
  clock.now += HOUR + MIN;
  assert.deepEqual(s.sweepStaleLeases().held, ['remedy'], 'revocation alone did not free the exposed epoch');
  const remedy = s.get('remedy').claim.stop_unproved.remedy;
  assert.match(remedy, /only when the epoch was never exposed/);
});

test('a granted tool named in a claim reply is remembered on that epoch only', () => {
  const { s, clock } = fixture();
  submit(s, 'named-tool'); submit(s, 'ordinary');
  const grant=claim(s, 'named-tool', 'acq-1');
  claim(s, 'ordinary', 'acq-2');
  grantTool(s, 'fixture_named_tool');
  assert.equal(s.markClaimToolExposure({requestId:'named-tool',claimId:grant.claim_id,epoch:grant.epoch,
    worker:'dot',subject:'local-principal'},'attached_tools_grant',['fixture_named_tool']),true);
  assert.equal(row(s, 'ordinary').effect_exposed_at, null);
  revoke(s, 'fixture_named_tool');
  clock.now += HOUR + MIN;
  const sweep=s.sweepStaleLeases();
  assert.deepEqual([...sweep],['ordinary']);
  assert.deepEqual(sweep.held,['named-tool']);
  assert.match(hold(s,'named-tool').fence_refused,/^exposed_unproven: attached_tools_grant/);
  s.db.close();
});
