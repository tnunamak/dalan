// W1-42 (v3 W1.4): "The mark precedes every capability edge. Every charged state is either safely released, actively counted,
// or exposed and fenced." Store.chargeAccounting sorts every claim row into exactly one of those states, and none may be
// unmarked or unaccounted. The mark is read on a SECOND connection to the same file right after each edge returns, which
// proves it was committed before the reply could carry anything.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from './store.mjs';
import { ownerIssuerFingerprint } from './w1-retirement.mjs';
import { LEGACY_PROFILE } from './workers.mjs';
import { scratchDir } from './test-support/scratch.mjs';

const home = scratchDir('dalan-charge-completeness-'), worker = 'dot';
const MIN = 60000, HOUR = 3600000;
const limits = { intervalMs: 10 * MIN, maxCount: 3, silenceMs: 20 * MIN, leaseMs: HOUR, laneCapacity: 6, rewakeMs: 90000, rewakeWindowMs: 2 * HOUR,
  breakSilenceMs: 20 * MIN, breakProbeMs: 30 * MIN, maxClaimsPerHour: 30, maxToolCallsPerHour: 330, maxResponseBytesPerHour: 2500000 };

test('every claim is marked before its reply and sits in exactly one accounted state', () => {
  const clock = { now: Date.parse('2026-12-15T00:00:00.000Z') };
  const file = join(home, 'bridge.db');
  const workers = { ...LEGACY_PROFILE, workers: new Map([['dot', { ...LEGACY_PROFILE.workers.get('dot'), unmediatedEffects: false }]]) };
  const s = new Store(file, { now: () => clock.now, capacity: 6, limits, workers, ownerIssuer: ownerIssuerFingerprint('fixture-operator-key') });
  s.startedMs = clock.now - HOUR;
  const other = new DatabaseSync(file, { readOnly: true });
  const seen = id => other.prepare('SELECT exposed_at,effect_exposed_at FROM claims WHERE request_id=?').get(id);
  const submit = id => s.submit({ schema_version: 1, request_id: id, brief: id, inputs: [], expected_output: 'r', execution_scope: 'read-only' }, { mode: 'none' }, '', 'owner');
  const claim = id => { const granted = s.claim(id, 'dot', 'local-principal', 6, null, 'dot', `acq-${id}`); assert.ok(seen(id)?.exposed_at, `${id}: the mark was committed before the grant returned`); return granted; };
  for (const id of ['returned', 'fenced', 'held', 'live']) submit(id); // FIFO: the chooser grants in submission order

  const returned = claim('returned');
  s.releaseWorkerClaim('returned', returned.claim_id, returned.epoch, 'done', { subject: 'local-principal', worker: 'dot' });
  claim('fenced');
  claim('held');
  // The worker uses an outside-effect tool on 'held' only: the tool edge commits the mark before dispatch.
  s.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES('pub','t','{}','write',?,?,1,?)")
    .run(JSON.stringify({ kind: 'command' }), '0'.repeat(64), s.stamp());
  s.db.prepare("INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES('pub',?,?,NULL,?)")
    .run('@' + worker, s.stamp(), JSON.stringify({ request_id: 'held', expires_at: new Date(clock.now + 30 * 86400000).toISOString() }));
  assert.equal(s.markWorkerExposure('dot', 'call_tool_write'), 1);
  assert.ok(seen('held').effect_exposed_at, 'the effect-capable mark was committed before the dispatch');
  assert.equal(seen('fenced').effect_exposed_at, null);
  // 'fenced' and 'held' lapse; 'live' is claimed later so it is still counted.
  clock.now += HOUR + MIN;
  claim('live');
  s.db.prepare("DELETE FROM tool_grants WHERE tool='pub'").run();
  const swept = s.sweepStaleLeases();
  assert.deepEqual([...swept], ['fenced']);
  assert.deepEqual(swept.held, ['held']);

  const a = s.chargeAccounting();
  assert.deepEqual(a, { unmarked: [], actively_counted: ['live@1'], exposed_fenced: ['held@1'], safely_released: ['fenced@1'],
    job_finished: [], released_by_holder: ['returned@1'], owner_abandoned: [], unaccounted: [] });
  // Stop proof frees the held one, and it moves from exposed_fenced to safely_released; nothing falls out.
  s.transaction(() => s.resolveStopUnprovedInTransaction('held', s.db.prepare('SELECT claim_id FROM claims WHERE request_id=?').get('held').claim_id, 'stop_proved', 'observer:fixture'));
  s.sweepStaleLeases();
  const b = s.chargeAccounting();
  assert.deepEqual([b.exposed_fenced, b.unaccounted, b.unmarked], [[], [], []]);
  assert.deepEqual(b.safely_released.sort(), ['fenced@1', 'held@1']);
  other.close();
  s.db.close();
});

// Review P2-1 (W1-42): the first test above uses only four happy-path jobs. Every real way a claim row ends must land in a named
// bucket: finished, cancelled (fence frees it, or held and still charged), owner-abandoned, lapsed and exposed. None may be unaccounted.
function fixture(name) {
  const clock = { now: Date.parse('2026-12-15T00:00:00.000Z') };
  const workers = { ...LEGACY_PROFILE, workers: new Map([['dot', { ...LEGACY_PROFILE.workers.get('dot'), unmediatedEffects: false }]]) };
  const s = new Store(join(home, `${name}.db`), { now: () => clock.now, capacity: 6, limits, workers, ownerIssuer: ownerIssuerFingerprint('fixture-operator-key') });
  s.startedMs = clock.now - HOUR;
  const submit = id => s.submit({ schema_version: 1, request_id: id, brief: id, inputs: [], expected_output: 'r', execution_scope: 'read-only' }, { mode: 'none' }, '', 'owner');
  const claim = id => { submit(id); return s.claim(id, 'dot', 'local-principal', 6, null, 'dot', `acq-${id}`); };
  // An outside-effect command tool granted for this one job, so markWorkerExposure marks that claim (and no other).
  const expose = id => {
    const tool = `pub-${id}`;
    s.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES(?,'t','{}','write',?,?,1,?)")
      .run(tool, JSON.stringify({ kind: 'command' }), '0'.repeat(64), s.stamp());
    s.db.prepare("INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,NULL,?)")
      .run(tool, '@' + worker, s.stamp(), JSON.stringify({ request_id: id, expires_at: new Date(clock.now + 30 * 86400000).toISOString() }));
    assert.equal(s.markWorkerExposure('dot', 'call_tool_write'), 1);
  };
  return { s, clock, claim, expose };
}

test('a finished job, a cancelled job, an owner abandon and a lapsed exposed job each land in a named bucket; none is unaccounted', () => {
  const { s, clock, claim, expose } = fixture('buckets');
  // Grant all five first (the chooser grants in submission order, and an abandon requeues its job), then end each its own way.
  const fin = claim('fin');
  for (const id of ['cancel-free', 'cancel-held', 'owner-abandon', 'lapsed']) claim(id);
  expose('cancel-held'); expose('lapsed');
  s.finish('fin', fin.claim_id, 'completed', 'done', 'result', 'local-principal', null, 'dot');
  s.cancel('cancel-free', 'owner stop');            // no outside effect: the fence frees the seat on its recorded basis
  s.cancel('cancel-held', 'owner stop');            // outside effect: the cancel is a stop request only; the seat stays charged
  s.abandon('owner-abandon', { actor: 'operator', reason: 'operator_abandon' });
  clock.now += HOUR + MIN;                           // every lease above has lapsed; only the lapsed job is still an active claim row
  const a = s.chargeAccounting();
  assert.deepEqual(a.unaccounted, [], 'unaccounted must be empty for every legitimate path');
  assert.deepEqual(a.unmarked, []);
  assert.deepEqual(a.job_finished, ['fin@1']);
  // W1-46: an owner abandon of a live claim whose fence is a release basis records that basis, like a cancel.
  assert.deepEqual(a.safely_released.sort(), ['cancel-free@1', 'owner-abandon@1']);
  assert.deepEqual(a.exposed_fenced.sort(), ['cancel-held@1', 'lapsed@1']);
  assert.deepEqual(a.owner_abandoned, []);
  assert.deepEqual(a.actively_counted, []);
  // A finished job is no longer a seat, even after its (never rewritten) claim row's lease has run out.
  clock.now += 2 * HOUR;
  assert.deepEqual(s.chargeAccounting().job_finished, ['fin@1']);
  assert.deepEqual(s.chargeAccounting().exposed_fenced.sort(), ['cancel-held@1', 'lapsed@1']);
  s.db.close();
});

test('the owner reads the accounting through the pool view: counts for every bucket and the names of any violation', () => {
  const { s, claim } = fixture('owner-read');
  claim('live');
  const view = s.pools().pools.find(p => p.pool === 'dot');
  assert.ok(view.charge_accounting, 'dalan pool show carries the accounting');
  assert.equal(view.charge_accounting.counts.actively_counted, 1);
  assert.equal(view.charge_accounting.counts.unaccounted, 0);
  assert.deepEqual(view.charge_accounting.unaccounted, []);
  assert.deepEqual(view.charge_accounting.unmarked, []);
  // The view never claims more than the check itself.
  const raw = s.chargeAccounting('dot');
  assert.deepEqual(Object.fromEntries(Object.entries(view.charge_accounting.counts)), Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v.length])));
  s.db.close();
});

test('the pool view counts a long history without reading each finished job, and gives the same answer as the full list', () => {
  const { s, clock, claim, expose } = fixture('long-history');
  const fin = claim('fin');
  for (const id of ['cancel-held', 'lapsed', 'unexposed-lapsed']) claim(id);
  expose('cancel-held'); expose('lapsed');
  s.finish('fin', fin.claim_id, 'completed', 'done', 'result', 'local-principal', null, 'dot');
  s.cancel('cancel-held', 'owner stop');
  clock.now += HOUR + MIN;
  claim('live');
  // Copies of the finished job in each combination of facts that the rule reads, also those that only an old row can have.
  const columns = table => s.db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  const copy = (table, set) => {
    const names = columns(table).filter(name => name !== 'seq');
    return s.db.prepare(`INSERT INTO ${table}(${names.join(',')}) SELECT ${names.map(name => name in set ? '?' : name).join(',')} FROM ${table} WHERE request_id='fin'`)
      .run(...names.filter(name => name in set).map(name => set[name]));
  };
  const hold = s.db.prepare(`INSERT INTO stop_unproved_holds(request_id,claim_id,epoch,worker,subject,reason,held_at,resolved_at,resolution) VALUES(?,?,1,'dot','local-principal','old','x',?,?)`);
  let n = 0;
  const add = (state, reason, exposed, resolution, status = state === 'active' ? 'finished' : 'cancelled') => {
    const id = `old-${String(n++).padStart(5, '0')}`;
    copy('assignments', { request_id: id, status });
    copy('claims', { request_id: id, claim_id: `claim-${id}`, state, abandon_reason: reason, exposed_at: exposed });
    if (resolution !== undefined) hold.run(id, `claim-${id}`, resolution && 'x', resolution);
  };
  s.transaction(() => {
    for (const state of ['active', 'abandoned']) for (const reason of [null, 'worker_released', 'operator_abandon']) for (const exposed of ['x', null])
      for (const resolution of [undefined, null, 'worker_released', 'holder_returned', 'owner_released', 'epoch_fenced_no_outside_effect', 'stop_proved'])
        add(state, reason, exposed, resolution);
    for (let i = 0; i < 3000; i++) add('active', null, 'x');
  });
  let sorted = 0;
  const bucket = s.chargeBucket.bind(s);
  s.chargeBucket = c => { sorted++; return bucket(c); };
  const same = () => {
    const all = s.chargeAccounting('dot');
    sorted = 0;
    const view = s.pools().pools.find(p => p.pool === 'dot').charge_accounting;
    assert.deepEqual(view, { counts: Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v.length])), unmarked: all.unmarked, unaccounted: all.unaccounted });
    return Object.keys(all).filter(name => !all[name].length);
  };
  assert.deepEqual(same(), ['unaccounted'], 'every state that can occur has a row');
  assert.ok(sorted > 0 && sorted < 200, `${sorted} rows were read one by one`);
  // A row that no rule covers is named, too.
  add('active', null, 'x', undefined, 'cancelled');
  assert.deepEqual(same(), []);
  s.db.close();
});
