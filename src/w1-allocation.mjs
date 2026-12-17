import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

// Slice 1 is an opt-in, private reference fixture. No runtime route imports it.
// It makes no claims about real authorization, effects, cancellation, or seats.
const order = ['H', 'H', 'H', 'L'];
const configOperator = 'fixture-config-owner';
const digest = s => createHash('sha256').update(s).digest('hex');
const key = (pool, tenant, profile) => JSON.stringify([pool, tenant, profile]);
const label = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value) && value === value.trim();
const int = (value, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= min && value <= max;
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const only = (x, keys) => object(x) && Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x, k));
const hasOnly = (x, keys) => object(x) && Object.keys(x).every(k => keys.includes(k));
const sortById = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const result = (status, details) => ({status, ...details});

function parseSettings(x) {
  if (!only(x, ['pool', 'cap', 'retirement', 'tenants', 'seats']) || !label(x.pool) || !int(x.cap, 0, 128) ||
      !['off', 'review-only'].includes(x.retirement) ||
      !Array.isArray(x.tenants) || x.tenants.length > 128 || !Array.isArray(x.seats) || x.seats.length > 128) return null;
  const tenants = [], seats = [], tenantIds = new Set(), seatIds = new Set();
  for (const t of x.tenants) {
    if (!only(t, ['id', 'cap']) || !label(t.id) || !int(t.cap, 0, 128) || tenantIds.has(t.id)) return null;
    tenantIds.add(t.id); tenants.push({id: t.id, cap: t.cap});
  }
  if (tenants.reduce((s, t) => s + t.cap, 0) > x.cap) return null;
  for (const s of x.seats) {
    if (!only(s, ['id', 'tenant', 'profile']) || !label(s.id) || !label(s.profile) ||
        !tenantIds.has(s.tenant) || seatIds.has(s.id)) return null;
    seatIds.add(s.id); seats.push({id: s.id, tenant: s.tenant, profile: s.profile});
  }
  return {pool: x.pool, cap: x.cap, retirement: x.retirement, tenants: tenants.sort(sortById), seats: seats.sort(sortById)};
}

function boundFact(s, f) {
  if (!hasOnly(f, ['tenant', 'profile', 'seat', 'actor', 'configGeneration', 'authorized', 'qualified',
    'held', 'contended', 'exchangeId', 'exchangeEpoch']) ||
    !label(f.tenant) || !label(f.profile) || !label(f.seat) ||
    f.actor !== `actor-${f.tenant}` ||
    f.configGeneration !== s.configGeneration || f.authorized !== true || f.qualified !== true) return null;
  // held/contended are accepted for older callers but never read: acquireIn derives both from allocation state.
  const seat = s.config.seats.find(x => x.id === f.seat && x.tenant === f.tenant && x.profile === f.profile);
  return seat && {seat, domain: key(s.config.pool, f.tenant, f.profile)};
}

const forScope = (r, f) => r.tenant === f.tenant && r.profile === f.profile && r.actor === f.actor;
const sameHeld = (row, f, id, epoch) => row.seat === f.seat && forScope(row, f) && row.id === id && row.epoch === epoch;

function openDomain(s, f, id) {
  let d = s.domains.find(x => x.id === id);
  if (!d) {
    d = {id, tenant: f.tenant, profile: f.profile, next: 0, commits: 0, scan: null};
    s.domains.push(d);
  }
  return d;
}
function nextAvailable(s, f) {
  const cap = s.config.tenants.find(x => x.id === f.tenant)?.cap ?? 0;
  return !s.charges.some(x => x.seat === f.seat) &&
    s.charges.length < s.config.cap && s.charges.filter(x => x.tenant === f.tenant).length < cap;
}

// One snapshot sees only this authorized domain. Append/retry receives a new
// sequence, so no new row can enter ahead of a frozen high-water or raced page.
function discover(s, f, d, pageSize) {
  const rows = s.jobs.filter(x => x.state === 'queued' && forScope(x, f));
  const high = rows.reduce((max, x) => Math.max(max, x.serviceSequence), 0);
  if (!d.scan && rows.length === 0) return result('no-work');
  if (!d.scan) d.scan = {high, after: 0, H: null, L: null};
  const cursor = d.scan;
  const candidates = rows
    .filter(x => x.serviceSequence > cursor.after && x.serviceSequence <= cursor.high)
    .sort((a, b) => a.serviceSequence - b.serviceSequence);
  const page = candidates.slice(0, pageSize);
  for (const row of page) {
    if (row.eligible && cursor[row.priority] === null) cursor[row.priority] = row.id;
  }
  cursor.after = candidates.length > pageSize ? page.at(-1).serviceSequence : cursor.high;
  if (candidates.length > pageSize) return result('scan-pending');
  for (let k = 0; k < order.length; k++) {
    const index = (d.next + k) % order.length;
    // Re-walk the class if the recorded head went stale during the scan:
    // a later eligible row inside the frozen high-water is still work, so
    // do not report no-work on partial discovery.
    const row = rows.find(x => x.id === cursor[order[index]] && x.eligible) ??
      rows.filter(x => x.priority === order[index] && x.eligible && x.serviceSequence <= cursor.high)
        .sort((a, b) => a.serviceSequence - b.serviceSequence)[0];
    if (row) return {status: 'candidate', row, index};
  }
  d.scan = null;
  return result(high > cursor.high ? 'scan-pending' : 'no-work');
}

function acquireIn(s, command, pageSize) {
  if (!hasOnly(command, ['fact', 'route', 'exact']) || !['exact', 'batch', 'poll', 'exchange'].includes(command.route) ||
      (command.route === 'exact') !== Object.hasOwn(command, 'exact') ||
      (command.route === 'exact' && !label(command.exact))) return result('invalid');
  const f = command.fact;
  const matchedWitness = boundFact(s, f);
  if (!matchedWitness) return result('unauthorized');
  // held/contended are derived from allocation state, never caller flags:
  // hold = this seat/scope already charges a row; contended = the exact
  // target is already charged by another seat (allocation_contended).
  if (s.charges.some(x => x.seat === f.seat && forScope(x, f))) return result('hold');
  // Only a charge inside the caller's own scope can contend: naming another tenant's charged job must look the same as
  // naming any other job outside this domain (v3:210: no disclosure of another request), so it falls through to the order.
  if (command.route === 'exact' &&
      s.charges.some(x => x.id === command.exact && x.seat !== f.seat && forScope(x, f))) return result('contended');
  let exchange;
  if (command.route === 'exchange') {
    exchange = s.releases.find(x => sameHeld(x, f, f.exchangeId, f.exchangeEpoch) && !x.exchanged &&
      s.jobs.some(job => job.id === x.id && job.epoch === x.epoch && job.state === 'released'));
    if (!exchange) return result('stale');
  }
  if (!nextAvailable(s, f)) {
    // Credit taken by other charges is contention; capacity is only the
    // no-credit case (e.g. a zero cap nobody has charged against).
    const tenantCap = s.config.tenants.find(x => x.id === f.tenant)?.cap ?? 0;
    const tenantCharges = s.charges.filter(x => x.tenant === f.tenant);
    const takenByOthers =
      (s.charges.length >= s.config.cap && s.charges.some(x => x.seat !== f.seat)) ||
      (tenantCharges.length >= tenantCap && tenantCharges.some(x => x.seat !== f.seat));
    return result(takenByOthers ? 'contended' : 'capacity');
  }
  const d = openDomain(s, f, matchedWitness.domain);
  const found = discover(s, f, d, pageSize);
  if (found.status !== 'candidate') return found;
  const {row, index} = found;
  if (command.route === 'exact' && row.id !== command.exact) return result('allocation-order');

  // Everything below is part of the guarded SQLite replacement commit. No
  // preview, refusal, scan-only commit or same-epoch resume reaches it.
  d.next = (index + 1) % order.length;
  d.commits++;
  d.scan = null;
  row.state = 'held';
  if (exchange) exchange.exchanged = true;
  const charge = {id: row.id, epoch: row.epoch, seat: f.seat, actor: f.actor, tenant: f.tenant, profile: f.profile};
  s.charges.push(charge);
  return result('granted', {...charge, servedIndex: index, originalAge: row.originalAge, serviceSequence: row.serviceSequence});
}

// Exact, connection-local write witness for the actual statement payload.
// This protects only fixture state/audit tables; it deliberately never opens
// the production Store or implements a production configuration credential.
function makeFixtureTransaction(initial) {
  const db = new DatabaseSync(':memory:');
  let allowed = null;
  db.function('w1_fixture_witness', (table, op, oldVersion, newVersion, oldBody, newBody) =>
    allowed !== null && table === allowed[0] && op === allowed[1] && oldVersion === allowed[2] &&
    newVersion === allowed[3] && oldBody === allowed[4] && newBody === allowed[5] ? 1 : 0);
  db.exec(`
    CREATE TABLE fixture_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE TABLE fixture_audit(version INTEGER PRIMARY KEY, body TEXT NOT NULL);
  `);
  for (const table of ['state', 'audit']) {
    for (const [operation, oldVersion, newVersion, oldBody, newBody] of [
      ['insert', 'NULL', 'new.version', 'NULL', 'new.body'],
      ['update', 'old.version', 'new.version', 'old.body', 'new.body'],
      ['delete', 'old.version', 'NULL', 'old.body', 'NULL'],
    ]) db.exec(`
      CREATE TRIGGER witness_${table}_${operation} BEFORE ${operation} ON fixture_${table}
      WHEN w1_fixture_witness('${table}','${operation}',${oldVersion},${newVersion},${oldBody},${newBody})=0
      BEGIN SELECT RAISE(ABORT, 'fixture witness required'); END;
    `);
  }
  function withWitness(tuple, write) {
    try { allowed = tuple; return write(); }
    finally { allowed = null; }
  }
  const seed = JSON.stringify(initial);
  withWitness(['state', 'insert', null, 0, null, seed],
    () => db.prepare('INSERT INTO fixture_state VALUES (1,0,?)').run(seed));
  const load = () => db.prepare('SELECT version,body FROM fixture_state WHERE singleton=1').get();
  function transact(kind, change, metadata = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior = load(), s = JSON.parse(prior.body);
      const answer = change(s), body = JSON.stringify(s);
      if (prior.body !== body) {
        const v = prior.version + 1;
        if (!Number.isSafeInteger(v)) throw new Error('fixture version exhausted');
        const changed = withWitness(['state','update',prior.version,v,prior.body,body], () =>
          db.prepare('UPDATE fixture_state SET version=?,body=? WHERE singleton=1 AND version=?')
            .run(v, body, prior.version));
        if (changed.changes !== 1) throw new Error('fixture commit lost');
        const entry = JSON.stringify({version:v, kind, previous:digest(prior.body), current:digest(body), ...metadata});
        withWitness(['audit','insert',null,v,null,entry], () =>
          db.prepare('INSERT INTO fixture_audit VALUES (?,?)').run(v, entry));
      }
      db.exec('COMMIT');
      return answer;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    read: () => JSON.parse(load().body),
    audit: () => db.prepare('SELECT body FROM fixture_audit ORDER BY version').all().map(row => JSON.parse(row.body)),
    transact,
    // Fixed mutations of inert fixture-only rows used as negative controls.
    rejectFixtureWrite(which) {
      const sql = {
        insert: "INSERT INTO fixture_state VALUES (1,100,'{}')",
        update: 'UPDATE fixture_state SET version=version',
        delete: 'DELETE FROM fixture_state',
        backdate: 'UPDATE fixture_state SET version=version-1',
        'audit-insert': "INSERT INTO fixture_audit VALUES (10000,'{}')",
        'audit-update': 'UPDATE fixture_audit SET version=version-1',
        'audit-delete': 'DELETE FROM fixture_audit',
      }[which];
      if (typeof sql !== 'string') throw new Error('unknown fixture test');
      return db.exec(sql);
    },
    close: () => db.close(),
  };
}

export function createW1AllocationFixture({enabled = false, settings, pageSize = 8, queueLimit = 128} = {}) {
  if (enabled !== true) return {status: 'disabled'};
  const config = parseSettings(settings);
  if (!config || !int(pageSize,1,128) || !int(queueLimit,pageSize,512)) throw new Error('invalid fixture profile');
  const data = makeFixtureTransaction({
    config, configGeneration: 1, sequence: 0, domains: [], jobs: [], charges: [], releases: [],
  });
  // Scope witness is minted only by the synthetic configuration actor. The
  // object identity is local and not serializable or transferable to Dalan.
  const configWitnesses = new WeakMap();
  const newController = () => Object.freeze({
    observe: () => ({...data.read(), audit: data.audit()}),
    preview: command => {
      const f = command?.fact, s = data.read();
      return result(boundFact(s, f) ? 'preview' : 'unauthorized', {effect:'none'});
    },
    enqueue: spec => data.transact('enqueue', s => {
      if (!only(spec, ['id','priority','tenant','profile','actor','eligible']) ||
          !label(spec.id) || !['H','L'].includes(spec.priority) ||
          !s.config.seats.some(x => x.tenant === spec.tenant && x.profile === spec.profile) ||
          spec.actor !== `actor-${spec.tenant}` || typeof spec.eligible !== 'boolean') return result('invalid');
      if (s.jobs.some(x => x.id === spec.id)) return result('duplicate');
      if (s.jobs.filter(x => x.state === 'queued' && forScope(x,spec)).length >= queueLimit ||
          s.sequence === Number.MAX_SAFE_INTEGER) return result('queue-capacity');
      const seq = ++s.sequence;
      s.jobs.push({...spec, state:'queued', epoch:1, originalAge:seq, serviceSequence:seq});
      return result('queued');
    }),
    acquire: command => data.transact('acquire', s => acquireIn(s, command, pageSize)),
    batch: commands => {
      if (!Array.isArray(commands) || commands.length > 8) return result('invalid');
      // Each fixture seat is independent; every granted member advances the
      // exact same chooser once. No hidden bulk priority or exchange seam.
      return commands.map(fact => data.transact('acquire', s => acquireIn(s, {fact, route:'batch'}, pageSize)));
    },
    resume: ask => {
      const s = data.read(), f = ask?.fact;
      if (!boundFact(s, f)) return result('unauthorized');
      const row = s.charges.find(x => sameHeld(x,f,ask.id,ask.epoch));
      return row ? result('resumed', {...row, effect:'none'}) : result('stale');
    },
    release: ask => data.transact('release', s => {
      const f = ask?.fact;
      if (!boundFact(s, f)) return result('unauthorized');
      const i = s.charges.findIndex(x => sameHeld(x,f,ask.id,ask.epoch));
      if (i < 0) return result('stale');
      if (ask.disposition !== 'fixture-stop-proved') return result('uncertain');
      const [row] = s.charges.splice(i, 1);
      const job = s.jobs.find(x => x.id === row.id && x.epoch === row.epoch && x.state === 'held');
      if (!job) throw new Error('fixture charge invariant');
      job.state = 'released';
      s.releases.push({...row, exchanged:false});
      return result('released');
    }),
    retry: ask => data.transact('retry', s => {
      const f = ask?.fact;
      if (!boundFact(s,f)) return result('unauthorized');
      const job = s.jobs.find(x => x.id === ask.id && x.epoch === ask.epoch && x.state === 'released' && forScope(x,f));
      if (!job || !s.releases.some(x => sameHeld(x,f,ask.id,ask.epoch))) return result('stale');
      if (s.jobs.filter(x => x.state === 'queued' && forScope(x,f)).length >= queueLimit ||
          s.sequence === Number.MAX_SAFE_INTEGER || job.epoch === Number.MAX_SAFE_INTEGER) return result('queue-capacity');
      job.serviceSequence = ++s.sequence;
      job.epoch++;
      job.state = 'queued';
      return result('requeued', {epoch:job.epoch, originalAge:job.originalAge, serviceSequence:job.serviceSequence});
    }),
    makeConfigWitness: ask => {
      const s = data.read(), next = parseSettings(ask?.next);
      if (!next || ask.actor !== configOperator || ask.generation !== s.configGeneration || next.pool !== s.config.pool) return null;
      const witness = Object.freeze({});
      configWitnesses.set(witness, {generation:ask.generation, fingerprint:digest(JSON.stringify(next)), actor:ask.actor});
      return witness;
    },
    reconfigure: ask => {
      const next = parseSettings(ask?.next), witness = configWitnesses.get(ask?.witness);
      if (!next || !witness || witness.fingerprint !== digest(JSON.stringify(next))) return result('config-witness-required');
      return data.transact('configure', s => {
        if (witness.generation !== s.configGeneration || next.pool !== s.config.pool ||
            s.configGeneration === Number.MAX_SAFE_INTEGER) return result('config-witness-required');
        if (s.charges.some(c => !next.seats.some(x => x.id === c.seat && x.tenant === c.tenant && x.profile === c.profile))) {
          return result('occupied-seat');
        }
        s.config = next;
        s.configGeneration++;
        for (const d of s.domains) d.scan = null; // recheck authorized discovery after configuration change
        return result('configured');
      }, {actor:witness.actor, expectedConfigGeneration:witness.generation, configFingerprint:witness.fingerprint});
    },
    rejectFixtureWrite: data.rejectFixtureWrite,
  });
  // Reopening a controller preserves the committed fixture database, including
  // discovery cursor; it is not a disk/process-crash guarantee.
  return Object.freeze({status:'fixture', open:newController, close:data.close});
}
