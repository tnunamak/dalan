// W1-03 route reservation width (v3 W1.1 line 104, Amendment 6 W1-03; audit ruling 12-14 option (b)).
// One authenticated poll (a batch claim, or list_pending's claim advice) reserves at most the route's width in fresh
// seats. A route with no record is unqualified and has width W1_UNQUALIFIED_RESERVATION_WIDTH (1). The owner may record
// a wider route for one worker, with an evidence note; the record never exceeds the worker's live job limit, and
// removing it returns the route to width 1 at the next poll. Reached through the admin socket (dalan pool set-width).
import { W1_UNQUALIFIED_RESERVATION_WIDTH } from './w1-chooser.mjs';
import { W1_PENDING_START_POLICY, W1_LEGACY_START_POLICY } from './w1-exchange-ledger.mjs';

// W1 v3-silent: v3 does not say how a route becomes qualified. v1: an owner-set record per worker with an evidence
// note (audit ruling 12-14). The owner actor is the admin socket's operator key, as for dalan pool set-cap.
export const ROUTE_WIDTH_ACTOR = 'operator';
const EVIDENCE_MAX = 1000;
const refusal = (error, message, details = {}) => Object.assign(new Error(JSON.stringify({ error, message, ...details })), { code: error });

// Current record in w1_route_widths (one row per worker, generation advances by one per write); every write and every
// removal appends one row to w1_route_width_audit, which is append-only.
export function migrateW1RouteWidths(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS w1_route_widths(
      worker TEXT PRIMARY KEY, width INTEGER CHECK(width IS NULL OR width>=1), generation INTEGER NOT NULL CHECK(generation>=1),
      evidence TEXT, set_by TEXT NOT NULL, set_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS w1_route_width_audit(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, worker TEXT NOT NULL, generation INTEGER NOT NULL, width INTEGER,
      previous_width INTEGER, evidence TEXT, actor TEXT NOT NULL, at TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS w1_route_widths_witness_insert BEFORE INSERT ON w1_route_widths WHEN w1_pool_witness()=0
      BEGIN SELECT RAISE(ABORT,'route width writes require the pool configuration witness'); END;
    CREATE TRIGGER IF NOT EXISTS w1_route_widths_witness_update BEFORE UPDATE ON w1_route_widths WHEN w1_pool_witness()=0
      BEGIN SELECT RAISE(ABORT,'route width writes require the pool configuration witness'); END;
    CREATE TRIGGER IF NOT EXISTS w1_route_width_audit_witness_insert BEFORE INSERT ON w1_route_width_audit WHEN w1_pool_witness()=0
      BEGIN SELECT RAISE(ABORT,'route width audit requires the pool configuration witness'); END;
    CREATE TRIGGER IF NOT EXISTS w1_route_width_audit_no_update BEFORE UPDATE ON w1_route_width_audit
      BEGIN SELECT RAISE(ABORT,'w1_route_width_audit is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS w1_route_width_audit_no_delete BEFORE DELETE ON w1_route_width_audit
      BEGIN SELECT RAISE(ABORT,'w1_route_width_audit is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS w1_route_widths_no_delete BEFORE DELETE ON w1_route_widths
      BEGIN SELECT RAISE(ABORT,'w1_route_widths rows are retained; set width default instead'); END;
    CREATE TRIGGER IF NOT EXISTS w1_route_widths_generation BEFORE UPDATE ON w1_route_widths
      WHEN NEW.worker<>OLD.worker OR NEW.generation<>OLD.generation+1 OR NEW.set_at<OLD.set_at
      BEGIN SELECT RAISE(ABORT,'w1_route_widths generation must advance by one without backdating'); END;`);
  // Audit ruling 12-15 R3 (W1-17): the per-route pending-start policy is a field of this same record. Additive and idempotent.
  for (const [table, column] of [['w1_route_widths', 'pending_start_ms INTEGER CHECK(pending_start_ms IS NULL OR pending_start_ms>=1)'],
    ['w1_route_widths', 'pending_start_evidence TEXT'], ['w1_route_width_audit', 'pending_start_ms INTEGER'],
    ['w1_route_width_audit', 'previous_pending_start_ms INTEGER'], ['w1_route_width_audit', 'pending_start_evidence TEXT']]) {
    if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(column.split(' ')[0])) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
  }
}

const record = (store, worker) => store.db.prepare('SELECT * FROM w1_route_widths WHERE worker=?').get(worker) ?? null;

// The worker's explicitly declared finish_handoff.max_jobs, or null when it declares none (no finish_handoff, or
// finish_handoff without max_jobs). Only an explicit declaration narrows a route (v3 Amendment 6 W1-03, M-084).
const declaredMaxJobs = (store, worker) => store.workers.workers.get(worker)?.finishHandoff?.declaredMaxJobs ?? null;

// The width one poll of this worker's route may reserve now, and where it comes from. A record is clamped to the
// worker's current live job limit and, when declared, its declared max_jobs, so a later lowering of either narrows it.
export function routeWidth(store, worker) {
  const row = record(store, worker), limit = store.workerClaimLimit(worker), declared = declaredMaxJobs(store, worker);
  const bound = declared === null ? limit : Math.min(limit, declared);
  if (row?.width == null) return { worker, width: W1_UNQUALIFIED_RESERVATION_WIDTH, source: 'default', declared_max_jobs: declared, generation: row?.generation ?? 0 };
  return { worker, width: Math.max(W1_UNQUALIFIED_RESERVATION_WIDTH, Math.min(row.width, bound)), source: 'record', recorded_width: row.width,
    job_limit: limit, declared_max_jobs: declared, evidence: row.evidence, set_by: row.set_by, set_at: row.set_at, generation: row.generation };
}

// R3 (audit ruling 12-15, W1-17): with no pending_start_ms the route reports pending-start unqualified and today's start_deadlines
// bound applies. With one, the bound is that value (never above the 90 s ceiling, W1_PENDING_START_POLICY), clamped by the
// job, grant and run bounds in pendingStartBound.
export function routePendingStart(store, worker) {
  const row = record(store, worker), generation = row?.generation ?? 0;
  if (row?.pending_start_ms == null) return { worker, qualified: false, policy: W1_LEGACY_START_POLICY, generation,
    note: 'pending-start unqualified: the start bound is the bridge-wide start_deadlines bound' };
  return { worker, qualified: true, policy: `qualified:${worker}`, pending_start_ms: row.pending_start_ms, evidence: row.pending_start_evidence,
    ceiling_ms: W1_PENDING_START_POLICY.ceiling_ms, set_by: row.set_by, set_at: row.set_at, generation };
}
export const routePendingStartsView = store => [...store.workers.workers.keys()].sort().map(worker => routePendingStart(store, worker));
// The recorded pending-start bound of a route, or null when the route is unqualified. Read by Store.openStartDeadline.
export const routePendingStartMs = (store, worker) => record(store, worker)?.pending_start_ms ?? null;

// Owner write. width null removes the record (default width 1). expectedGeneration is the generation dalan pool show printed.
export function setRouteWidth(store, worker, width, { evidence, expectedGeneration, actor }) {
  if (actor !== ROUTE_WIDTH_ACTOR) throw refusal('config_authority_required', 'Only the bridge owner can set a route width.', { worker });
  if (width !== null && (!Number.isSafeInteger(width) || width < 1)) throw refusal('invalid_route_width', 'Width must be a whole number of at least 1, or default.', { worker });
  if (width !== null && (typeof evidence !== 'string' || !evidence.trim() || evidence.length > EVIDENCE_MAX))
    throw refusal('route_width_evidence_required', `A route width record needs an evidence note (1 to ${EVIDENCE_MAX} characters) saying why this route can start that many jobs from one poll.`, { worker });
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) throw refusal('generation_conflict', 'Pass the current route width generation from dalan pool show.', { worker });
  return store.transaction(() => {
    if (!store.workers.workers.has(worker)) throw refusal('invalid_pool', `No configured worker is named ${worker}.`, { worker });
    const current = record(store, worker), generation = current?.generation ?? 0;
    if (generation !== expectedGeneration) throw refusal('generation_conflict', `The route width of ${worker} is at generation ${generation}, not ${expectedGeneration}; read it again with dalan pool show.`,
      { worker, generation, expected_generation: expectedGeneration });
    const limit = store.workerClaimLimit(worker), declared = declaredMaxJobs(store, worker);
    if (width !== null && declared !== null && width > declared) throw refusal('route_width_above_limit', `Width ${width} is above ${worker}'s declared max_jobs of ${declared}; a route width can never exceed the worker's declared max_jobs.`,
      { worker, width, declared_max_jobs: declared, job_limit: limit });
    if (width !== null && width > limit) throw refusal('route_width_above_limit', `Width ${width} is above ${worker}'s job limit of ${limit}; a route width can never exceed the jobs the worker may hold.`,
      { worker, width, job_limit: limit });
    const at = store.stamp(), next = generation + 1, note = width === null ? null : evidence.trim();
    store.withPoolWitness(() => {
      if (current) store.db.prepare('UPDATE w1_route_widths SET width=?,generation=?,evidence=?,set_by=?,set_at=? WHERE worker=?').run(width, next, note, actor, at, worker);
      else store.db.prepare('INSERT INTO w1_route_widths(worker,width,generation,evidence,set_by,set_at) VALUES(?,?,?,?,?,?)').run(worker, width, next, note, actor, at);
      store.db.prepare('INSERT INTO w1_route_width_audit(worker,generation,width,previous_width,evidence,actor,at,pending_start_ms,previous_pending_start_ms,pending_start_evidence) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(worker, next, width, current?.width ?? null, note, actor, at, current?.pending_start_ms ?? null, current?.pending_start_ms ?? null, current?.pending_start_evidence ?? null);
    });
    return routeWidth(store, worker);
  });
}

// Owner write of the route's pending-start policy (R3). ms null removes it (the route is unqualified again). It shares the
// width record's generation witness and audit, so one `dalan pool show` generation guards both fields.
export function setRoutePendingStart(store, worker, ms, { evidence, expectedGeneration, actor }) {
  if (actor !== ROUTE_WIDTH_ACTOR) throw refusal('config_authority_required', 'Only the bridge owner can set a route pending-start bound.', { worker });
  if (ms !== null && (!Number.isSafeInteger(ms) || ms < 1)) throw refusal('invalid_pending_start', 'The pending-start bound must be a whole number of milliseconds of at least 1, or default.', { worker });
  if (ms !== null && ms > W1_PENDING_START_POLICY.ceiling_ms)
    throw refusal('pending_start_above_ceiling', `A pending-start bound is never above ${W1_PENDING_START_POLICY.ceiling_ms} ms; ${ms} ms was refused.`, { worker, pending_start_ms: ms, ceiling_ms: W1_PENDING_START_POLICY.ceiling_ms });
  if (ms !== null && (typeof evidence !== 'string' || !evidence.trim() || evidence.length > EVIDENCE_MAX))
    throw refusal('pending_start_evidence_required', `A pending-start bound needs an evidence note (1 to ${EVIDENCE_MAX} characters) saying how this route was shown to start a job within it.`, { worker });
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) throw refusal('generation_conflict', 'Pass the current route width generation from dalan pool show.', { worker });
  return store.transaction(() => {
    if (!store.workers.workers.has(worker)) throw refusal('invalid_pool', `No configured worker is named ${worker}.`, { worker });
    const current = record(store, worker), generation = current?.generation ?? 0;
    if (generation !== expectedGeneration) throw refusal('generation_conflict', `The route record of ${worker} is at generation ${generation}, not ${expectedGeneration}; read it again with dalan pool show.`,
      { worker, generation, expected_generation: expectedGeneration });
    const at = store.stamp(), next = generation + 1, note = ms === null ? null : evidence.trim();
    store.withPoolWitness(() => {
      if (current) store.db.prepare('UPDATE w1_route_widths SET pending_start_ms=?,pending_start_evidence=?,generation=?,set_by=?,set_at=? WHERE worker=?').run(ms, note, next, actor, at, worker);
      else store.db.prepare('INSERT INTO w1_route_widths(worker,width,generation,evidence,set_by,set_at,pending_start_ms,pending_start_evidence) VALUES(?,?,?,?,?,?,?,?)').run(worker, null, next, null, actor, at, ms, note);
      store.db.prepare('INSERT INTO w1_route_width_audit(worker,generation,width,previous_width,evidence,actor,at,pending_start_ms,previous_pending_start_ms,pending_start_evidence) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(worker, next, current?.width ?? null, current?.width ?? null, current?.evidence ?? null, actor, at, ms, current?.pending_start_ms ?? null, note);
    });
    return routePendingStart(store, worker);
  });
}

export function routeWidthsView(store) {
  return [...store.workers.workers.keys()].sort().map(worker => routeWidth(store, worker));
}
