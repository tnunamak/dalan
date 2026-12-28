// W4 Gate 3 on the real Store (v3 W4.2 returning poll-only worker, Amendment 2): a worker that held a job, went
// silent and polls again is offered its own held claims only, in deadline order within the K*R scan bound and the
// scan budget P; a renewed credential starts a fresh tuple and cannot resume the old one; a poll never sees another
// credential's held claims; an unattributed poll is refused as principal_unverified.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { AsStore } from '../src/as-store.mjs';
import { parseWorkers } from '../src/workers.mjs';
import { pollGeneration, hintGeneration, grantCredential } from '../src/w4-returning-poll.mjs';
import { approve } from './claim-statechart-fixture.mjs';
process.env.DALAN_W1_LIVE = '1'; // asserts W1 order or caps (the W1 go-live switch, src/w1-chooser.mjs w1Live)

const MIN = 60_000, LEASE = 10, SUBJECT = 'account';
const scratch = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'dalan-w4-poll-'));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const payload = id => ({ schema_version: 1, request_id: id, brief: `returning poll ${id}`, inputs: [], expected_output: 'report', execution_scope: 'read-only' });

function fixture(t, { settlement = {}, returningPoll = {}, builtin = true } = {}) {
  const dir = fs.mkdtempSync(path.join(scratch, 'store-'));
  const auth = new AsStore(path.join(dir, 'as.sqlite'));
  let now = Date.now();
  // builtin: hosted-worker connections (the generation is the connection); otherwise the generation is the subject.
  const profile = parseWorkers({ workers: { dot: { guidance: 'resume', unmediated_effects: false } } }, { builtin: true, builtinConnectionIds: w => auth.liveConnectionIds(w) });
  const store = new Store(path.join(dir, 'bridge.db'), { ...(builtin ? { workers: profile, destinationProfile: () => profile, connectionIsLive: c => auth.connectionIsLive(c) } : {}),
    now: () => now, resumeIdleMs: 1, capacity: 100, settlement: { intervalMs: 0, ...settlement }, returningPoll });
  t.after(() => { store.db.close(); auth.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const f = {
    auth, store, clock: ms => { now += ms; }, now: () => now,
    pair: (name, replace = false) => approve(auth, name, 'dot', replace).connection_id,
    submit: id => store.submit(payload(id), { mode: 'none' }, '', 'owner', false, null, 'normal', null, payload(id), null, 'dot'),
    claim: (id, conn, acq = `acq-${id}`, subject = SUBJECT) => store.claim(id, 'run', subject, 100, null, 'dot', acq, LEASE, null, conn),
    poll: (conn, subject = SUBJECT) => store.listPending('dot', { generation: pollGeneration(conn === null ? { subject } : { builtin: true, connection_id: conn, subject }) }),
    resumes: conn => f.poll(conn).filter(x => x.resume).map(x => x.request_id),
    envelope: id => store.db.prepare("SELECT due_ms,state FROM settlement_envelopes WHERE kind='job' AND request_id=?").get(id),
    findings: id => store.db.prepare('SELECT code,reason FROM returning_poll_findings WHERE request_id=? ORDER BY code,reason').all(id).map(r => ({ ...r })),
    lastClaimReason: id => store.db.prepare("SELECT reason FROM lifecycle_events WHERE request_id=? AND type='claimed' ORDER BY id DESC LIMIT 1").get(id).reason,
  };
  return f;
}

test('RenewedBindingMissesBlockedRow', t => {
  const f = fixture(t);
  const a = f.pair('A');
  f.submit('held');
  const first = f.claim('held', a);
  const due = f.envelope('held').due_ms;
  f.clock(MIN);
  // The same credential (a token refresh keeps the connection) finds its held claim and continues it. The continuation
  // is a new epoch, so it passes the chooser with a new tail sequence (v3 W1.1 lines 191, 193): 'queued' arrives after it.
  assert.deepEqual(f.resumes(a), ['held']);
  const resumed = f.claim('held', a);
  assert.equal(resumed.resumed, true); assert.equal(resumed.epoch, first.epoch + 1);
  f.submit('queued');
  f.clock(MIN);
  // A re-pairing is a new credential (new connection, new grant): no W6 attestation in v1, so no tuple survives it.
  const b = f.pair('B', true);
  assert.equal(f.auth.connectionIsLive(a), false, 'the re-pairing replaced the old connection');
  const view = f.store.returningPoll.requesterView('held').returning_worker;
  assert.equal(view?.code, 'blocked_binding_changed', 'the original requester is told why the held job cannot continue');
  assert.equal(view.reason, 'credential_renewed');
  assert.equal(view.deadline_at, new Date(due).toISOString());
  assert.match(view.advice, /^blocked_binding_changed: .*Send the work as a new job/);
  const listing = f.poll(b);
  assert.deepEqual(listing.filter(x => x.resume), [], 'the renewed credential is not offered the old tuple');
  assert.deepEqual(listing.map(x => x.request_id), ['queued'], 'ordinary queued work is still offered to the current credential');
  // Its claim is never a resume of the old run: at most the ordinary takeover of a stopped run, with a new epoch. That
  // takeover takes a new tail sequence, so the older queued job is granted first (v3 W1.1 line 193).
  assert.equal(JSON.parse((() => { try { f.claim('held', b, 'acq-early'); } catch (error) { return error.message; } return '{}'; })()).error, 'allocation_order');
  f.claim('queued', b, 'acq-queued');
  const taken = f.claim('held', b, 'acq-b');
  assert.notEqual(taken.resumed, true);
  assert.equal(f.lastClaimReason('held'), 'takeover');
  assert.equal(f.envelope('held').due_ms, due, 'the original deadline is never extended');
  assert.deepEqual(f.store.returningPoll.requesterView('held'), {}, 'a live grant under the current credential has no binding hold');
});

test('ExplicitResumeAndRelationshipChangeDoNotContinueTheTuple', t => {
  const f = fixture(t);
  const a = f.pair('A');
  f.store.db.prepare("INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES('rel_old','[\"requester\"]','dot','outbound_only','unknown','none',?)").run(new Date(f.now() - 1000).toISOString());
  f.submit('rel'); f.submit('renew');
  assert.equal(f.store.db.prepare("SELECT relationship FROM settlement_envelopes WHERE request_id='rel'").get().relationship, 'rel_old');
  f.claim('rel', a); f.claim('renew', a); f.clock(MIN);
  assert.deepEqual(f.resumes(a).sort(), ['rel', 'renew']);
  // A newer relationship for the worker is a material audience change: the held claim is not offered, the requester is told.
  f.store.db.prepare("UPDATE settlement_envelopes SET relationship='rel_renewed_away' WHERE request_id='rel'").run();
  assert.deepEqual(f.resumes(a), ['renew']);
  assert.deepEqual(f.findings('rel'), [{ code: 'blocked_binding_changed', reason: 'relationship_changed' }]);
  assert.equal(f.store.returningPoll.requesterView('rel').returning_worker.reason, 'relationship_changed');
  assert.throws(() => f.store.resume('rel', SUBJECT, a), /no active claim for this subject/, 'the same credential cannot resume across the change');
  // The explicit resume call follows the same rule as a claim: a renewed credential cannot resume the old tuple.
  const b = f.pair('B', true);
  assert.throws(() => f.store.resume('renew', SUBJECT, b), /no active claim for this subject/);
  assert.equal(f.store.db.prepare("SELECT epoch FROM claims WHERE request_id='renew'").get().epoch, 1);
});

test('ReturningPollPreservesOriginalDeadlineAndOrder', t => {
  const f = fixture(t, { returningPoll: { tuplesPerPoll: 2, membersPerTuple: 2 } });
  const a = f.pair('A');
  const ids = ['d1', 'd2', 'd3', 'e1', 'h1'];
  for (const id of ids) { f.submit(id); f.clock(1000); }
  // Three logical tuples (classes). Deadlines follow submit order; claim activity order is the reverse.
  assert.equal(f.store.db.prepare("SELECT count(DISTINCT execution) n FROM assignments WHERE execution NOT IN ('worker','none')").get().n, 1);
  f.store.db.prepare("UPDATE assignments SET execution='worker' WHERE request_id IN ('e1')").run();
  f.store.db.prepare("UPDATE assignments SET execution='none' WHERE request_id IN ('h1')").run();
  // The fair queue order grants in submit order; the listing reads claims by last activity, so make that the reverse.
  for (const id of ids) { f.claim(id, a); f.clock(1000); }
  const first = Date.parse(f.store.db.prepare('SELECT min(last_claim_activity_at) t FROM claims').get().t);
  for (const [i, id] of ids.entries()) f.store.db.prepare('UPDATE claims SET last_claim_activity_at=? WHERE request_id=?').run(new Date(first + 1000 * (ids.length - i)).toISOString(), id);
  const due = Object.fromEntries(ids.map(id => [id, f.envelope(id).due_ms]));
  f.clock(MIN);
  const offered = f.resumes(a);
  // K=2 tuples by earliest deadline, R=2 members each in deadline order: d1,d2 (first tuple) and e1 (second).
  assert.deepEqual([...offered].sort(), ['d1', 'd2', 'e1']);
  assert.equal(new Set(offered).size, offered.length, 'no duplicate offer');
  // R-067: a claim not evaluated by the bounded scan receives no stored finding; the owner can still see why it was not offered.
  assert.deepEqual(f.findings('d3'), []);
  assert.deepEqual(f.findings('h1'), []);
  assert.equal(f.store.returningPoll.scan(f.store.idleClaims('dot'), { worker: 'dot', generation: pollGeneration({ builtin: true, connection_id: a, subject: SUBJECT }) }).excess, 2);
  assert.deepEqual(f.store.returningPoll.requesterView('d3').returning_worker.reason, 'scan_bound');
  assert.equal(f.store.returningPoll.requesterView('d3').returning_worker.code, 'eligibility_unverified');
  // A poll is a read: no grant, no seat, no new epoch.
  assert.deepEqual(f.store.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE type='claimed'").get().n, ids.length);
  // Resuming the offered rows lets the next poll reach the rest, still by deadline.
  for (const id of offered) assert.equal(f.claim(id, a).resumed, true);
  assert.deepEqual(f.resumes(a).sort(), ['d3', 'h1']);
  for (const id of ids) assert.equal(f.envelope(id).due_ms, due[id], `the deadline of ${id} is unchanged`);
});

test('ReturningPollHoldsLateRowsInTheDrain', t => {
  const f = fixture(t, { settlement: { horizonMs: 10 * MIN } });
  const a = f.pair('A');
  f.submit('late'); f.claim('late', a);
  f.clock(5 * MIN);
  f.submit('timely'); f.claim('timely', a);
  // 'late' is 1 s from its deadline: within P plus the clock uncertainty, so it is not offered.
  f.clock(5 * MIN - 1000);
  assert.deepEqual(f.resumes(a), ['timely']);
  assert.deepEqual(f.findings('late'), [{ code: 'eligibility_unverified', reason: 'insufficient_lead_time' }]);
  // The claim gate still refuses it (U < d), and the drain ends it at its original deadline.
  f.store.settlement.drain();
  assert.throws(() => f.claim('late', a), /deadline_unverified/);
  f.clock(5000);
  f.store.settlement.drain();
  assert.equal(f.envelope('late').state, 'settled');
  assert.equal(f.store.db.prepare("SELECT outcome FROM settlement_envelopes WHERE request_id='late'").get().outcome, 'execution_unknown');
});

test('ReturningPollOverBudgetOffersNothing', t => {
  let tick = 0;
  const f = fixture(t, { returningPoll: { scanBudgetMs: 50, elapsed: () => (tick += 100) } });
  const a = f.pair('A');
  f.submit('slow'); f.claim('slow', a); f.clock(MIN);
  assert.deepEqual(f.resumes(a), []);
  assert.deepEqual(f.findings('slow'), [{ code: 'eligibility_unverified', reason: 'scan_over_budget' }]);
});

test('ReturningPollRetriesOverBudgetSuppressedOfferBeforeLaterDeadline', t => {
  let reads = 0;
  const f = fixture(t, { returningPoll: { candidatesPerPoll: 1, scanBudgetMs: 50,
    elapsed: () => reads++ === 0 ? 0 : 100 } });
  const a = f.pair('A');
  f.submit('earlier'); f.claim('earlier', a);
  f.clock(1);
  f.submit('later'); f.claim('later', a);
  f.clock(MIN);
  assert.ok(f.envelope('earlier').due_ms < f.envelope('later').due_ms);
  assert.deepEqual(f.resumes(a), []);
  assert.deepEqual(f.findings('earlier'), [{ code: 'eligibility_unverified', reason: 'scan_over_budget' }]);
  assert.deepEqual(f.resumes(a), ['earlier']);
  assert.deepEqual(f.findings('earlier'), []);
  assert.deepEqual(f.resumes(a), ['later']);
});

test('ReturningPollDoesNotDiscloseBlockedMetadata', t => {
  // Without built-in connections the generation is the subject: two principals of one worker, two tuples.
  const f = fixture(t, { builtin: false });
  f.submit('mine'); f.submit('theirs');
  f.claim('mine', null, 'acq-mine', 'subject_c'); f.claim('theirs', null, 'acq-theirs', 'subject_a');
  f.clock(MIN);
  const before = f.store.db.prepare('SELECT request_id,claim_id,epoch,state FROM claims ORDER BY request_id').all().map(r => ({ ...r }));
  const listing = f.poll(null, 'subject_c');
  assert.deepEqual(listing.filter(x => x.resume).map(x => x.request_id), ['mine']);
  assert.ok(!JSON.stringify(listing).includes('theirs'), 'another credential\'s held claim is not named');
  const hint = f.store.nextQueued(5, null, 'dot', { generation: 'subject:subject_c' });
  assert.deepEqual(hint.next_queued.map(x => x.request_id), ['mine']);
  assert.match(hint.next_action, /^1 interrupted and 5 lanes free: claim mine /, 'the hint count does not include another credential\'s held claim');
  assert.deepEqual(f.findings('theirs'), [], 'a foreign tuple is not scanned, so nothing is recorded against it');
  assert.deepEqual(f.store.db.prepare('SELECT request_id,claim_id,epoch,state FROM claims ORDER BY request_id').all().map(r => ({ ...r })), before, 'no claim follows a read');
  // A poll with no stable worker credential is refused, never answered for someone else.
  for (const principal of [{ builtin: true, subject: SUBJECT }, { builtin: true, connection_id: ' ' }, { subject: '' }, null]) {
    assert.equal(pollGeneration(principal), null);
    assert.throws(() => f.store.listPending('dot', { generation: pollGeneration(principal) }), /^Error: principal_unverified: /);
    // A hint after a committed claim or finish never refuses: it offers no held claim instead.
    assert.doesNotThrow(() => f.store.nextQueued(5, null, 'dot', { generation: hintGeneration(principal) }));
    assert.equal(f.store.listPending('dot', { generation: hintGeneration(principal) }).some(x => x.resume), false);
  }
  assert.equal(pollGeneration({ local: true, subject: 'local-principal' }), 'subject:local-principal');
  // Internal callers that do not answer a poll keep the unscoped listing.
  assert.deepEqual(f.store.listPending('dot').filter(x => x.resume).map(x => x.request_id).sort(), ['mine', 'theirs']);
});

test('CredentialKeyedTupleAndFindingsCleared', t => {
  // M-383: same subject, different credential => different tuple; no credential keeps subject-only.
  assert.notEqual(pollGeneration({ subject: 's', client_id: 'c1' }), pollGeneration({ subject: 's', client_id: 'c2' }));
  assert.notEqual(pollGeneration({ subject: 's', client_id: 'c1' }), 'subject:s');
  assert.equal(pollGeneration({ subject: 's' }), 'subject:s');
  const f = fixture(t, { builtin: false });
  f.submit('held'); f.claim('held', null, 'acq-held', 'subject_c'); f.clock(MIN);
  const repaired = f.store.listPending('dot', { generation: pollGeneration({ subject: 'subject_c', client_id: 'new-credential' }) });
  assert.deepEqual(repaired.filter(x => x.resume), [], 'a re-paired credential is not offered the old tuple');
  assert.deepEqual(f.poll(null, 'subject_c').filter(x => x.resume).map(x => x.request_id), ['held']);
  // M-462: a finding recorded by one poll is cleared by a later poll that offers the claim.
  const g = fixture(t);
  const a = g.pair('A');
  g.store.db.prepare("INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES('rel_old','[\"requester\"]','dot','outbound_only','unknown','none',?)").run(new Date(g.now() - 1000).toISOString());
  g.submit('rel'); g.claim('rel', a); g.clock(MIN);
  g.store.db.prepare("UPDATE settlement_envelopes SET relationship='rel_away' WHERE request_id='rel'").run();
  assert.deepEqual(g.resumes(a), []);
  assert.deepEqual(g.findings('rel'), [{ code: 'blocked_binding_changed', reason: 'relationship_changed' }]);
  g.store.db.prepare("UPDATE settlement_envelopes SET relationship='rel_old' WHERE request_id='rel'").run();
  assert.deepEqual(g.resumes(a), ['rel']);
  assert.deepEqual(g.findings('rel'), [], 'stale finding cleared once the claim is offered again');
  assert.deepEqual(g.store.returningPoll.requesterView('rel'), {});
});

test('ExternalCredentialFindsItsOwnHeldClaimOnReturn', t => {
  // R-066: an external OAuth worker (client_id, no built-in connection) is granted under the generation its poll
  // names, so returning with the same credential sees its own held job; another credential or a bare subject does not.
  const f = fixture(t, { builtin: false });
  const principal = { subject: 'subject_c', client_id: 'client-1' };
  f.submit('held');
  grantCredential.run(pollGeneration(principal), () => f.claim('held', null, 'acq-held', 'subject_c'));
  f.clock(MIN);
  const resumes = p => f.store.listPending('dot', { generation: pollGeneration(p) }).filter(x => x.resume).map(x => x.request_id);
  assert.deepEqual(resumes(principal), ['held'], 'the same credential is offered its own held claim');
  assert.deepEqual(resumes({ subject: 'subject_c', client_id: 'client-2' }), [], 'a different credential is not');
  assert.deepEqual(resumes({ subject: 'subject_c' }), [], 'a poll naming no credential is not offered a credentialed grant');
  // The continuation applies the same normalizer: the same credential resumes its run, another one only meets the
  // ordinary takeover rules.
  const claimAs = (who, id, acq) => grantCredential.run(pollGeneration(who), () => f.claim(id, null, acq, 'subject_c'));
  const resumed = claimAs(principal, 'held', 'acq-held-2');
  assert.equal(resumed.resumed, true, 'the same credential continues its own held run');
  f.submit('other'); grantCredential.run(pollGeneration(principal), () => f.claim('other', null, 'acq-other', 'subject_c')); f.clock(MIN);
  const taken = claimAs({ subject: 'subject_c', client_id: 'client-2' }, 'other', 'acq-other-2');
  assert.notEqual(taken.resumed, true, 'another credential is not a resume');
  assert.equal(f.lastClaimReason('other'), 'takeover');
});

test('a generic poll lists only ready work while the owner retains the held row', t => {
  const f = fixture(t, {builtin: false});
  const held = 'held-fixture-item', ready = 'ready-fixture-item';
  const poll = () => f.poll(null);
  f.submit(held);
  // A stand-in for an existing repository or destination hold. No repository,
  // credential change or external action is involved.
  f.store.destinationBlockRecheck = () => id => id === held;
  assert.deepEqual(poll(), [], 'no ready rows');
  assert.equal(f.store.batchClaimRoom(SUBJECT, 'dot', 6, 100).ready_queued, 0);
  assert.deepEqual(f.store.nextQueued(5, null, 'dot', {generation: 'subject:account'}), {});
  f.submit(ready);
  assert.deepEqual(poll().map(row => row.request_id), [ready]);
  assert.match(poll()[0].title, /ready-fixture-item/);
  const pickup = f.store.batchClaimRoom(SUBJECT, 'dot', 6, 100);
  assert.equal(pickup.ready_queued, 1);
  const offered = f.store.listPending('dot', {
    generation: 'subject:account', pickupIds: new Set(pickup.ready.map(row => row.request_id)),
  });
  assert.deepEqual(offered.map(row => row.request_id), [ready]);
  f.store.recordListed(offered, pickup.available, 'dot');
  const seen = id => f.store.db.prepare('SELECT last_seen_listed_at FROM assignments WHERE request_id=?').get(id).last_seen_listed_at;
  assert.equal(seen(held), null);
  assert.equal(seen(ready), new Date(f.now()).toISOString());
  assert.deepEqual(f.store.nextQueued(5, null, 'dot', {generation: 'subject:account'}).next_queued.map(row => row.request_id), [ready]);
  assert.equal(f.store.get(held).assignment.brief, 'returning poll held-fixture-item');
  assert.ok(f.store.listPending('dot').some(row => row.request_id === held && row.blocked));
});

test('a known note remains visible for the worker’s live claim and an offered continuation', t => {
  const f = fixture(t, {builtin: false});
  const id = 'fixture-note-item', generation = 'subject:account';
  f.submit(id);
  const first = f.claim(id, null);
  f.store.db.prepare('INSERT INTO owner_notes(id,request_id,at,text) VALUES(?,?,?,?)')
    .run('fixture-note', id, new Date(f.now()).toISOString(), 'Please include the summary.');
  const expected = [{request_id: id, note_count: 1}];
  assert.deepEqual(f.store.attention(SUBJECT, 'dot', generation), expected);
  f.clock(MIN);
  const makeResumeIds = () => new Set(f.poll(null).filter(item => item.resume).map(item => item.request_id));
  assert.deepEqual([...makeResumeIds()], [id]);
  assert.deepEqual(f.store.attention(SUBJECT, 'dot', generation, makeResumeIds()), expected);
  f.store.destinationBlockRecheck = () => () => true;
  assert.deepEqual([...makeResumeIds()], []);
  assert.deepEqual(f.store.attention(SUBJECT, 'dot', generation, makeResumeIds()), []);
  assert.equal(f.store.get(id).claim.claim_id, first.claim_id);
});

test('ReturningPollScanBoundedOnLargeHeldPopulation', t => {
  // The scan is bounded by an indexed query on the held population before it builds or window-binds IDs:
  // with 3,000 held claims in 6 tuples, an SQL seek limits examined candidates before rejection or sorting.
  // A rejection-heavy prefix uses one budget; a second poll resumes at the exact next deadline.
  const f = fixture(t, { returningPoll: { candidatesPerPoll: 32 } });
  const a = f.pair('A');
  const db = f.store.db;
  f.submit('seed'); f.claim('seed', a);
  const base = f.envelope('seed').due_ms;
  db.prepare("UPDATE assignments SET execution='class0' WHERE request_id='seed'").run();
  const seedRows = Object.fromEntries(['assignments', 'claims', 'settlement_envelopes'].map(table =>
    [table, { ...db.prepare(`SELECT * FROM ${table} WHERE request_id='seed'`).get() }]));
  delete seedRows.settlement_envelopes.seq;
  const inserters = Object.fromEntries(Object.entries(seedRows).map(([table, row]) => {
    const cols = Object.keys(row);
    return [table, [db.prepare(`INSERT INTO ${table}(${cols}) VALUES(${cols.map(() => '?')})`), cols]];
  }));
  const insert = (table, row) => { const [stmt, cols] = inserters[table]; stmt.run(...cols.map(c => row[c])); };
  const TUPLES = 6, PER_TUPLE = 500;
  f.store.transaction(() => {
    for (let tuple = 0; tuple < TUPLES; tuple++) for (let i = tuple === 0 ? 1 : 0; i < PER_TUPLE; i++) {
      const id = `bulk-${tuple}-${i}`;
      insert('assignments', { ...seedRows.assignments, request_id: id, execution: `class${tuple}` });
      insert('claims', { ...seedRows.claims, request_id: id, claim_id: `claim-${id}` });
      insert('settlement_envelopes', { ...seedRows.settlement_envelopes, request_id: id, obligation_id: id, due_ms: base + tuple * 1_000_000 + i * 1000 });
    }
  });
  f.clock(MIN);
  // Foreign rows, earlier by deadline, must not consume any of this generation's budget.
  const foreign = 'foreign-fixture-connection';
  db.prepare("UPDATE claims SET connection_id=? WHERE request_id LIKE 'bulk-5-%'").run(foreign);
  db.prepare("UPDATE settlement_envelopes SET due_ms=due_ms-6000000 WHERE request_id LIKE 'bulk-5-%'").run();
  const realEligible = f.store.isIdleClaim.bind(f.store);
  const examined = [];
  f.store.isIdleClaim = c => {
    examined.push(c.request_id);
    return c.request_id !== 'seed' && !/^bulk-0-(?:[1-9]|[12]\d|3[01])$/.test(c.request_id) && realEligible(c);
  };
  const prepare = db.prepare.bind(db);
  const plans = [], fetched = [];
  db.prepare = (sql, ...opts) => {
    const stmt = prepare(sql, ...opts);
    if (!sql.includes('returning_poll_deadline_seek')) return stmt;
    return new Proxy(stmt, { get: (target, key) => {
      const value = target[key];
      if (key === 'all') return (...args) => {
        plans.push(prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(row => row.detail).join('\n'));
        const rows = value.apply(target, args);
        fetched.push(rows.map(row => row.request_id));
        return rows;
      };
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  };
  const scope = { worker: 'dot', generation: pollGeneration({ builtin: true, connection_id: a, subject: SUBJECT }) };
  let first, second;
  try {
    first = f.store.returningPoll.scan(null, scope);
    assert.equal(examined.length, 32, 'the total reject work must not exceed one budget');
    assert.equal(first.offered.length, 0);
    second = f.store.returningPoll.scan(null, scope);
  } finally { db.prepare = prepare; }
  assert.equal(examined.length, 48, 'the second poll stops decisions at R even when more keys fit');
  assert.deepEqual(fetched.map(rows=>rows.length),[32,32]);
  assert.equal(new Set(fetched.flat()).size, 64, 'the next poll seeks strictly after the last exact deadline key');
  assert.deepEqual(second.offered.map(c => c.request_id), Array.from({length:16}, (_, i) => `bulk-0-${32+i}`));
  assert.equal(plans.length, 2);
  for (const plan of plans) {
    assert.match(plan,/SEARCH .*COVERING INDEX returning_poll_deadline_seek.*worker=\?.*builtin=\?.*generation=\?.*\(has_due,due,settlement_seq,request_id\)>\(\?,\?,\?,\?\)/);
    assert.doesNotMatch(plan,/TEMP B-TREE|SCAN /);
  }
  assert.deepEqual(f.findings('bulk-5-0'), [], 'another credential is never read or written by the poll');
  assert.equal(f.store.returningPoll.requesterView('bulk-4-0').returning_worker.reason, 'scan_bound');
});

test('ReturningPollDeadlineProjectionTracksTransactionalRekey', t => {
  const f=fixture(t);
  const a=f.pair('A');
  f.submit('earlier'); f.clock(20); f.submit('later');
  f.claim('earlier',a); f.claim('later',a);
  const db=f.store.db, initial=f.envelope('earlier').due_ms;
  const lookup=id => db.prepare('SELECT generation,due FROM returning_poll_deadline WHERE request_id=?').get(id);
  assert.equal(lookup('earlier').due,initial);
  assert.throws(()=>f.store.transaction(()=>{
    db.prepare('UPDATE settlement_envelopes SET due_ms=? WHERE request_id=?').run(initial+300,'earlier');
    assert.equal(lookup('earlier').due,initial+300);
    throw new Error('fixture rollback');
  }),/fixture rollback/);
  assert.equal(lookup('earlier').due,initial);
  db.prepare('UPDATE settlement_envelopes SET due_ms=? WHERE request_id=?').run(initial+300,'earlier');
  f.clock(MIN);
  const scope={worker:'dot',generation:pollGeneration({builtin:true,connection_id:a})};
  assert.deepEqual(f.store.returningPoll.scan(null,scope).offered.map(c=>c.request_id),['later','earlier']);
  db.prepare('UPDATE claims SET connection_id=? WHERE request_id=?').run('new-fixture-binding','earlier');
  assert.equal(lookup('earlier').generation,'connection:new-fixture-binding');
  assert.deepEqual(f.store.returningPoll.scan(null,scope).offered.map(c=>c.request_id),['later']);
  db.prepare("UPDATE assignments SET status='finished' WHERE request_id='later'").run();
  assert.equal(lookup('later'),undefined,'terminal history is not in the held search index');
});

test('owner-note attention is scoped to the exact credential even under one subject', t => {
  const f = fixture(t, {builtin:false});
  const generation = client => pollGeneration({subject:SUBJECT, client_id:client});
  for(const client of ['note-client-a','note-client-b']){
    f.submit(client);
    grantCredential.run(generation(client),()=>f.claim(client,null));
    f.store.db.prepare('INSERT INTO owner_notes(id,request_id,at,text) VALUES(?,?,?,?)')
      .run(`fixture-note-${client}`,client,new Date(f.now()).toISOString(),'Fixture private note');
  }
  for(const client of ['note-client-a','note-client-b'])
    assert.deepEqual(f.store.attention(SUBJECT,'dot',generation(client)),[{request_id:client,note_count:1}]);
  assert.deepEqual(f.store.attention(SUBJECT,'dot',generation('wrong')),[]);
  assert.deepEqual(f.store.attention('other-subject','dot',generation('note-client-a')),[]);
  assert.deepEqual(f.store.attention(SUBJECT,'dot',pollGeneration({subject:SUBJECT})),[]);
});

test('unattributed owner-note attention is typed before consulting any claim row', () => {
  const unopened = {db:{prepare:()=>assert.fail('must not read owner-note claims without a generation')}};
  for (const generation of [null,undefined,false,'']) {
    assert.throws(() => Store.prototype.attention.call(unopened,SUBJECT,'dot',generation),
      {code:'principal_unverified',message:/^principal_unverified:/});
  }
});
