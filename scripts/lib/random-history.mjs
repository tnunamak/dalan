// Made-up job histories for tests that compare two ways to count. Every table that the /status counts and the forecasts read gets
// random rows, with the odd cases too: no claim, late reports, expiry, corrections, deletions, several decisions on one job.
const HOUR = 3600000, DAY = 24 * HOUR;
export const WORKERS = ['dot', 'muse'], KINDS = ['review', 'read-only', 'implementation'];

/** The same seed gives the same numbers. */
export function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Makes a scratch database of a Store refillable: its append-only triggers go, and foreign keys are not checked. */
export function prepareRefill(db) {
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all()) db.exec(`DROP TRIGGER "${name}"`);
  db.exec('PRAGMA foreign_keys=OFF; PRAGMA synchronous=OFF');
}

const TABLES = ['delegated_result_obligations', 'delegated_results', 'consumption_receipts', 'decisions', 'owner_use_receipts', 'job_deletions',
  'job_revisions', 'workspaces', 'worker_usage', 'worker_runs', 'worker_run_limits', 'worker_sessions', 'lifecycle_events', 'reports', 'claims', 'assignments'];
const columns = new WeakMap();

/** Replaces the history in `db` with `jobs` random jobs of the last 40 days before `now`. */
export function fillRandomHistory(db, { random, now, jobs = 40 }) {
  if (!columns.has(db)) columns.set(db, new Map(TABLES.map(table => [table, db.prepare(`PRAGMA table_info(${table})`).all()])));
  const chance = p => random() < p, pick = list => list[Math.floor(random() * list.length)];
  const iso = ms => new Date(Math.floor(ms)).toISOString();
  // A column the row does not name, and that must not be empty, gets a value of its type.
  let serial = 0;
  const insert = (table, row) => {
    const named = columns.get(db).get(table).filter(c => c.name in row || (c.notnull && c.dflt_value === null && !(c.pk && c.type === 'INTEGER')));
    db.prepare(`INSERT OR IGNORE INTO ${table}(${named.map(c => c.name)}) VALUES(${named.map(() => '?')})`)
      .run(...named.map(c => c.name in row ? row[c.name] : /INT|REAL/.test(c.type) ? 0 : `made-up-${++serial}`));
  };
  db.exec('BEGIN');
  try {
    for (const table of TABLES) db.exec(`DELETE FROM ${table}`);
    for (let i = 0; i < jobs; i++) {
      const request_id = `req_random_${i}`, worker = pick(WORKERS), kind = pick(KINDS), consumer = pick(['session:a', 'session:b', 'owner-digest', 'unnamed-legacy']);
      const created = now - random() * (chance(0.7) ? 8 : 40) * DAY, status = pick(['finished', 'finished', 'finished', 'finished', 'cancelled', 'queued', 'claimed']);
      const reason = status === 'cancelled' ? pick(['expired', 'owner', null]) : null;
      const cancelled = status === 'cancelled' ? iso(created + random() * 9 * HOUR) : null;
      insert('assignments', { request_id, payload: JSON.stringify({ request_id, execution_scope: chance(0.5) ? 'implementation' : 'read-only' }), status, created_at: iso(created),
        cancelled_at: cancelled, cancelled_reason: reason, target_worker: worker, consumer, task_kind: chance(0.8) ? kind : null, review: kind === 'review' ? 1 : 0,
        priority: pick(['normal', 'background']) });
      let at = created;
      const claim_id = `claim_random_${i}`;
      const event = (type, more = {}) => { at += random() * HOUR; insert('lifecycle_events', { request_id, claim_id, epoch: 1, type, at: iso(at), actor: 'worker:x', source: 'live', worker, ...more }); };
      if (chance(0.2)) event('queued', { actor: 'system', reason: 'expired_requeued', claim_id: null });
      if (status !== 'queued' && chance(0.9)) {
        event('claimed', chance(0.1) ? { worker: 'elsewhere' } : {});
        insert('claims', { request_id, claimant: worker, claim_id, claimed_at: iso(at), subject: 'x', worker, lane_key: worker, lane_scope: 'worker',
          state: chance(0.8) ? 'active' : 'abandoned', acquisition_id: chance(0.6) ? `run_${i % 7}` : null,
          lease_deadline_at: chance(0.8) ? iso(now + (random() - 0.5) * DAY) : null });
        if (chance(0.7)) event('work_started');
        if (chance(0.3)) event(pick(['check_passed', 'check_failed']), { reason: pick([null, 'tests;phase=check;', 'tests;blocker=x', 'tests;timed_out']) });
      }
      if (status === 'cancelled') event('cancelled', reason === 'expired' ? { actor: 'system', reason } : { actor: 'owner' });
      if (status === 'finished') {
        event('completed');
        const receipt_id = `report_random_${i}`, outcome = pick(['completed', 'completed', 'blocked', 'failed', 'refused_by_provider']);
        insert('reports', { request_id, claim_id, outcome, summary: pick(['done', 'BLOCKED: no access', 'worker_session_lost: x']), result: 'r', receipt_id, created_at: iso(at), worker, late: chance(0.1) ? 1 : 0 });
        if (chance(0.4)) {
          insert('delegated_results', { report_id: receipt_id, request_id,
            fields: JSON.stringify({ verification: { state: pick(['passed', 'failed', 'not_requested']) }, landing: { state: pick(['done', 'not_requested']) } }) });
          insert('delegated_result_obligations', { report_id: receipt_id, request_id, kind: pick(['landing', 'verification']), state: pick(['done', 'open']), created_at: iso(at) });
        }
        if (chance(0.5)) event('consumed', { reason: chance(0.1) ? 'deleted' : null });
        if (chance(0.15)) event('integrated');
        if (chance(0.4)) insert('consumption_receipts', { request_id, consumer: chance(0.8) ? consumer : 'session:b', at: iso(at) });
        for (let n = Math.floor(random() * 3); n > 0; n--) insert('decisions', { request_id, decision: pick(['accepted', 'applied', 'not_useful', 'stale']), actor: pick(['owner', 'system']),
          via: pick(['cli', 'sweep']), at: iso(at += random() * DAY), actor_kind: pick(['person', 'agent', 'policy', null]) });
        if (chance(0.1)) insert('owner_use_receipts', { request_id, revision: chance(0.5) ? 'a'.repeat(40) : null, actor: 'owner', at: iso(at) });
        if (chance(0.1)) insert('workspaces', { request_id, claim_id, fetched_at: iso(at) });
        if (chance(0.5)) insert('worker_usage', { request_id, claim_id, model: pick(['small', 'large', null]), input_tokens: Math.floor(random() * 1e6), output_tokens: chance(0.8) ? 1000 : null, cost_usd: random(), wall_ms: 1000 });
        if (chance(0.4)) insert('worker_runs', { request_id, claim_id, seq: 1, exit_code: pick([0, 1, 77]), kind: pick(['check', 'source_validation', null]) });
        if (chance(0.1)) insert('worker_run_limits', { request_id, claim_id });
      }
      if (status !== 'queued' && chance(0.05)) insert('job_deletions', { request_id, deleted_at: iso(at) });
      if (i > 0 && chance(0.15)) insert('job_revisions', { request_id, prior_id: `req_random_${Math.floor(random() * i)}`, at: iso(at) });
      if (chance(0.03)) insert('worker_sessions', { worker, ended_at: iso(at), duration_ms: Math.floor(random() * HOUR), started_at: iso(created) });
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
