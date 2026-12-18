import assert from 'node:assert/strict';
import test from 'node:test';
import * as w1 from '../src/w1-allocation.mjs';

const settings = {
  pool: 'pool-a', cap: 2, retirement: 'off',
  tenants: [{id: 't1', cap: 1}, {id: 't2', cap: 1}],
  seats: [{id: 's1', tenant: 't1', profile: 'p'}, {id: 's2', tenant: 't2', profile: 'p'}],
};
const adapter = options => w1.createW1AllocationFixture({enabled: true, settings, ...options});
const fact = (tenant = 't1', options = {}) => ({
  tenant, profile: 'p', seat: tenant === 't1' ? 's1' : 's2', actor: `actor-${tenant}`,
  configGeneration: 1, authorized: true, qualified: true, held: false, contended: false, ...options,
});
const todo = (id, priority, tenant = 't1', eligible = true) => ({
  id, priority, tenant, profile: 'p', actor: `actor-${tenant}`, eligible,
});
const request = (f, route = 'poll', exact = undefined) => ({fact: f, route, ...(exact === undefined ? {} : {exact})});
const eq = (x, status) => assert.equal(x.status, status);
function acquire(api, f = fact(), route = 'poll', exact) {
  return api.acquire(request(f, route, exact));
}
function take(api, f = fact(), route = 'poll', exact) {
  let x;
  for (let i = 0; i < 25; i++) {
    x = acquire(api, f, route, exact);
    if (x.status !== 'scan-pending') return x;
  }
  return x;
}
const release = (api, f, grant) => api.release({fact: f, id: grant.id, epoch: grant.epoch, disposition: 'fixture-stop-proved'});
const domain = (api, tenant = 't1') => api.observe().domains.find(d => d.tenant === tenant && d.profile === 'p');
const next = (api, tenant) => domain(api, tenant)?.next ?? 0;
const count = (api, tenant) => domain(api, tenant)?.commits ?? 0;
const actor = 'fixture-config-owner';

test('TenantPartitionAndServiceOrder', () => {
  const store = adapter();
  const api = store.open();
  const a = fact(), b = fact('t2');
  api.enqueue(todo('b-held', 'H', 't2'));
  api.enqueue(todo('b-wait', 'H', 't2'));
  const firstB = take(api, b);
  assert.equal(firstB.id, 'b-held');
  assert.equal(count(api, 't2'), 1);
  for (let i = 1; i <= 8; i++) api.enqueue(todo('h' + i, 'H'));
  api.enqueue(todo('l1', 'L'));
  api.enqueue(todo('l2', 'L'));
  assert.equal(api.preview(request(a, 'poll')).effect, 'none');
  eq(take(api, a, 'exact', 'h2'), 'allocation-order');
  assert.equal(count(api, 't1'), 0);
  const seen = [];
  const modes = ['exact', 'batch', 'poll', 'exchange', 'batch', 'poll', 'exchange', 'poll'];
  for (let i = 0; i < modes.length; i++) {
    const f = modes[i] === 'exchange' ? {...a, exchangeEpoch: seen.at(-1)?.epoch, exchangeId: seen.at(-1)?.id} : a;
    const g = take(api, f, modes[i], i === 0 ? 'h1' : undefined);
    eq(g, 'granted');
    assert.equal(g.tenant, 't1');
    seen.push(g);
    eq(release(api, a, g), 'released');
    if (i === 0) {
      const retry = api.retry({fact: a, id: g.id, epoch: g.epoch});
      eq(retry, 'requeued');
      assert.equal(retry.originalAge, g.originalAge);
      assert.ok(retry.serviceSequence > g.serviceSequence);
      eq(api.retry({fact: a, id: g.id, epoch: g.epoch}), 'stale');
    }
  }
  assert.deepEqual(seen.map(g => g.id), ['h1', 'h2', 'h3', 'l1', 'h4', 'h5', 'h6', 'l2']);
  assert.equal(count(api, 't1'), 8);
  assert.equal(count(api, 't2'), 1);
  eq(take(api, b), 'hold'); // b's seat already charges b-held
  eq(take(api, {...a, seat: 's2'}, 'exchange'), 'unauthorized');
  store.close();
});

test('PointerAdvancesOnlyAfterServedIndex', () => {
  const store = adapter(); const api = store.open(); const a = fact();
  api.enqueue(todo('only-low', 'L'));
  eq(acquire(api, {...a, authorized: false}), 'unauthorized');
  assert.equal(next(api), 0); assert.equal(count(api), 0);
  const low = take(api);
  assert.deepEqual([low.id, low.servedIndex, next(api)], ['only-low', 3, 0]);
  release(api, a, low);
  for (const id of ['h1', 'h2', 'h3', 'h4']) api.enqueue(todo(id, 'H'));
  for (const i of [0, 1, 2, 0]) {
    const g = take(api);
    assert.equal(g.servedIndex, i);
    assert.equal(next(api), (i + 1) % 4);
    release(api, a, g);
  }
  eq(take(api), 'no-work');
  assert.equal(next(api), 1); assert.equal(count(api), 5);
  api.enqueue(todo('h-after', 'H'));
  api.enqueue(todo('l-after', 'L'));
  const countAtReturn = count(api);
  const grants = [];
  while (grants.length < 2) {
    const g = take(api); eq(g, 'granted'); grants.push(g);
    release(api, a, g);
  }
  assert.deepEqual(grants.map(g => g.id), ['h-after','l-after']);
  assert.ok(count(api) - countAtReturn <= 4);
  store.close();
});

test('ScanPassIncludesTargetBeyondFirstWindow', () => {
  const store = adapter({pageSize: 2, queueLimit: 12}); let api = store.open();
  for (let i = 1; i <= 6; i++) api.enqueue(todo('ineligible-' + i, 'H', 't1', false));
  api.enqueue(todo('b-first', 'H', 't2'));
  eq(acquire(api), 'scan-pending');
  const before = domain(api).scan;
  assert.equal(before.after, 2); assert.equal(before.high, 6);
  api.enqueue(todo('target-after-frozen-high', 'L'));
  api = store.open();
  assert.deepEqual(domain(api).scan, before);
  eq(acquire(api), 'scan-pending'); assert.equal(domain(api).scan.after, 4);
  eq(acquire(api), 'scan-pending');
  assert.equal(domain(api).scan, null);
  api.enqueue(todo('churn-later', 'H', 't1', false));
  assert.equal(acquire(api).status, 'scan-pending');
  assert.equal(domain(api).scan.high, 9);
  assert.equal(acquire(api).status, 'scan-pending');
  assert.equal(acquire(api).status, 'scan-pending');
  const picked = acquire(api);
  assert.equal(picked.id, 'target-after-frozen-high');
  assert.equal(picked.status, 'granted');
  assert.equal(count(api), 1);
  store.close();
});

test('ConfigWritesRequireScopedWitness', () => {
  assert.equal(w1.createW1AllocationFixture().status, 'disabled');
  const store = adapter(); const api = store.open(); const a = fact();
  api.enqueue(todo('h1', 'H')); const held = take(api);
  const original = api.observe();
  const cut = {...settings, tenants: [{id: 't1', cap: 0}, settings.tenants[1]]};
  const unauthorized = {...settings, cap: 4, retirement: 'review-only', seats: [
    {id: 's1', tenant: 't2', profile: 'other'}, settings.seats[1],
  ]};
  assert.equal(api.makeConfigWitness({actor: 'other-fixture', generation: 1, next: unauthorized}), null);
  eq(api.reconfigure({next: unauthorized, witness: {generation: 1}}), 'config-witness-required');
  eq(api.reconfigure({next: {...settings, retirement: 'review-only'}}), 'config-witness-required');
  for (const kind of ['insert', 'update', 'delete', 'backdate', 'audit-insert', 'audit-update', 'audit-delete']) {
    assert.throws(() => api.rejectFixtureWrite(kind), /fixture witness/);
  }
  assert.deepEqual(api.observe(), original);
  const theftWitness = api.makeConfigWitness({actor, generation: 1, next: unauthorized});
  eq(api.reconfigure({next: unauthorized, witness: theftWitness}), 'occupied-seat');
  const witness = api.makeConfigWitness({actor, generation: 1, next: cut});
  eq(api.reconfigure({next: {...cut, retirement: 'review-only'}, witness}), 'config-witness-required');
  eq(api.reconfigure({next: cut, witness}), 'configured');
  eq(api.reconfigure({next: cut, witness}), 'config-witness-required');
  const now = fact('t1', {configGeneration: 2});
  eq(take(api, now), 'hold'); // own charge survives the cap cut
  assert.equal(api.observe().charges[0].id, held.id);
  assert.equal(api.observe().audit.at(-1).kind, 'configure');
  assert.equal(api.observe().audit.at(-1).actor, actor);
  assert.equal(api.observe().audit.at(-1).expectedConfigGeneration, 1);
  assert.equal(api.observe().configGeneration, 2);
  store.close();
});

test('HeldResumeDoesNotReenterFullChooser', () => {
  const store = adapter(); const api = store.open();
  const a = fact(), b = fact('t2');
  api.enqueue(todo('already-held', 'H'));
  api.enqueue(todo('other-held', 'H', 't2'));
  const old = take(api, a); take(api, b);
  api.enqueue(todo('h-wait', 'H')); api.enqueue(todo('l-wait', 'L'));
  const before = api.observe();
  const ask = {id: old.id, epoch: old.epoch, fact: {...a, held: true}};
  const first = api.resume(ask);
  const replay = api.resume(ask);
  eq(first, 'resumed'); assert.deepEqual(first, replay);
  assert.deepEqual([first.id, first.seat, first.epoch], [old.id, old.seat, old.epoch]);
  eq(api.resume({...ask, epoch: old.epoch + 1}), 'stale');
  eq(api.resume({...ask, fact: {...a, authorized: false}}), 'unauthorized');
  eq(api.release({...ask, disposition: 'fixture-stop-unknown'}), 'uncertain');
  assert.deepEqual(api.observe(), before);
  eq(release(api, a, old), 'released');
  eq(api.resume(ask), 'stale');
  const r = api.retry({fact: a, id: old.id, epoch: old.epoch});
  assert.equal(r.epoch, old.epoch + 1);
  assert.equal(r.originalAge, old.originalAge);
  const firstNew = take(api, a); assert.equal(firstNew.id, 'h-wait');
  assert.notDeepEqual(firstNew, old);
  assert.equal(count(api), 2);
  store.close();
});

test('StaleScanHeadRewalksToNextCandidate', () => {
  // Multi-page scan: the recorded H head is taken by a second seat for the
  // same domain while the scan is retained (exact-route refusal), leaving a
  // later eligible H row inside the frozen high-water. The next pass must
  // grant that row, not report no-work.
  const twoSeats = {...settings, cap: 4, tenants: [{id: 't1', cap: 2}, settings.tenants[1]],
    seats: [...settings.seats, {id: 's3', tenant: 't1', profile: 'p'}]};
  const store = w1.createW1AllocationFixture({enabled: true, settings: twoSeats, pageSize: 1, queueLimit: 12});
  const api = store.open(); const a = fact();
  api.enqueue(todo('h-head', 'H'));
  api.enqueue(todo('h-next', 'H'));
  eq(acquire(api), 'scan-pending');
  assert.equal(domain(api).scan.H, 'h-head');
  const head = take(api, {...a, seat: 's3'});
  assert.equal(head.id, 'h-head');
  release(api, {...a, seat: 's3'}, head);
  const nextGrant = take(api);
  eq(nextGrant, 'granted');
  assert.equal(nextGrant.id, 'h-next');
  store.close();
});

test('HeldAndContendedDerivedFromAllocationState', () => {
  // Caller flags alone prove nothing: with no charge in state they are
  // ignored and the queued row is granted.
  {
    const store = adapter(); const api = store.open(); const a = fact();
    api.enqueue(todo('flag-only', 'H'));
    eq(take(api, {...a, held: true, contended: true}), 'granted');
    // Now the seat really charges flag-only, so a re-acquire is a hold
    // even when the caller claims held:false.
    eq(acquire(api, a), 'hold');
    store.close();
  }
  // Exact target already charged by another seat: the racing loser is
  // contended (allocation_contended), flags notwithstanding.
  {
    const twoSeats = {...settings, cap: 4, tenants: [{id: 't1', cap: 2}, settings.tenants[1]],
      seats: [...settings.seats, {id: 's3', tenant: 't1', profile: 'p'}]};
    const store = w1.createW1AllocationFixture({enabled: true, settings: twoSeats});
    const api = store.open(); const a = fact();
    api.enqueue(todo('raced', 'H')); api.enqueue(todo('next-row', 'H'));
    eq(take(api, a, 'exact', 'raced'), 'granted');
    eq(acquire(api, {...a, seat: 's3'}, 'exact', 'raced'), 'contended');
    eq(take(api, {...a, seat: 's3'}), 'granted');
    store.close();
  }
  // Tenant credit exhausted by another seat's charge is contended, while
  // a zero cap with no charge taking the credit stays capacity.
  {
    const tight = {...settings, cap: 4, tenants: [{id: 't1', cap: 1}, settings.tenants[1]],
      seats: [...settings.seats, {id: 's3', tenant: 't1', profile: 'p'}]};
    const store = w1.createW1AllocationFixture({enabled: true, settings: tight});
    const api = store.open(); const a = fact();
    api.enqueue(todo('first', 'H')); api.enqueue(todo('waiting', 'H'));
    eq(take(api, a), 'granted');
    eq(acquire(api, {...a, seat: 's3'}), 'contended');
    store.close();
    const zero = {...settings, tenants: [{id: 't1', cap: 0}, settings.tenants[1]]};
    const store2 = w1.createW1AllocationFixture({enabled: true, settings: zero});
    const api2 = store2.open();
    api2.enqueue(todo('no-credit', 'H'));
    eq(acquire(api2, a), 'capacity');
    store2.close();
  }
});

test('ExactRouteDoesNotDiscloseAnotherScopesCharge', () => {
  // R-035 (v3:210): t2's seat charges 'b-job'. t1 naming that id gets the same
  // answer as naming an id that does not exist at all, never 'contended'.
  const store = adapter(); const api = store.open(); const a = fact(), b = fact('t2');
  api.enqueue(todo('b-job', 'H', 't2')); api.enqueue(todo('a-job', 'H'));
  eq(take(api, b), 'granted');
  const named = take(api, a, 'exact', 'b-job'), missing = take(api, a, 'exact', 'no-such-job');
  eq(named, 'allocation-order');
  assert.deepEqual(named, missing);
  assert.equal(count(api, 't1'), 0);
  store.close();
});

test('CallerHeldAndContendedFlagsAreOptional', () => {
  // R-037: the derived flags need not be sent; a caller that stops sending them is still authorized.
  const store = adapter(); const api = store.open();
  const {held, contended, ...bare} = fact();
  api.enqueue(todo('only', 'H'));
  eq(take(api, bare), 'granted');
  store.close();
});

test('ChargedSeatCannotChangeScope', () => {
  // R-036: a seat's charge always carries that seat's tenant and profile, because reconfiguration
  // refuses to rebind an occupied seat. So any charge on the caller's seat is a hold, never a capacity report.
  const store = adapter(); const api = store.open(); const a = fact();
  api.enqueue(todo('h1', 'H')); api.enqueue(todo('h2', 'H'));
  eq(take(api, a), 'granted');
  const rebound = {...settings, seats: [{id: 's1', tenant: 't2', profile: 'p'}, settings.seats[1]]};
  const witness = api.makeConfigWitness({actor, generation: 1, next: rebound});
  eq(api.reconfigure({next: rebound, witness}), 'occupied-seat');
  eq(acquire(api, a), 'hold');
  store.close();
});
