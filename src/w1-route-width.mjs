// W1-03 route reservation width (v3 W1.1 line 104, Amendment 6 W1-03; audit ruling 12-14 option (b)).
// One authenticated poll (a batch claim, or list_pending's claim advice) reserves at most the route's width in fresh
// seats. A route with no record is unqualified and has width W1_UNQUALIFIED_RESERVATION_WIDTH (1). The owner may record
// a wider route for one worker, with an evidence note; the record never exceeds the worker's live job limit, and
// removing it returns the route to width 1 at the next poll. Reached through the admin socket (dalan pool set-width).
import { W1_UNQUALIFIED_RESERVATION_WIDTH } from './w1-chooser.mjs';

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
    CREATE TRIGGER IF NOT EXISTS w1_route_width_audit_no_update BEFORE UPDATE ON w1_route_width_audit
      BEGIN SELECT RAISE(ABORT,'w1_route_width_audit is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS w1_route_width_audit_no_delete BEFORE DELETE ON w1_route_width_audit
      BEGIN SELECT RAISE(ABORT,'w1_route_width_audit is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS w1_route_widths_no_delete BEFORE DELETE ON w1_route_widths
      BEGIN SELECT RAISE(ABORT,'w1_route_widths rows are retained; set width default instead'); END;
    CREATE TRIGGER IF NOT EXISTS w1_route_widths_generation BEFORE UPDATE ON w1_route_widths
      WHEN NEW.worker<>OLD.worker OR NEW.generation<>OLD.generation+1 OR NEW.set_at<OLD.set_at
      BEGIN SELECT RAISE(ABORT,'w1_route_widths generation must advance by one without backdating'); END;`);
}

const record = (store, worker) => store.db.prepare('SELECT * FROM w1_route_widths WHERE worker=?').get(worker) ?? null;

// The width one poll of this worker's route may reserve now, and where it comes from. A record is clamped to the
// worker's current live job limit, so a later lower limit also narrows the route.
export function routeWidth(store, worker) {
  const row = record(store, worker), limit = store.workerClaimLimit(worker);
  if (row?.width == null) return { worker, width: W1_UNQUALIFIED_RESERVATION_WIDTH, source: 'default', generation: row?.generation ?? 0 };
  return { worker, width: Math.max(W1_UNQUALIFIED_RESERVATION_WIDTH, Math.min(row.width, limit)), source: 'record', recorded_width: row.width,
    job_limit: limit, evidence: row.evidence, set_by: row.set_by, set_at: row.set_at, generation: row.generation };
}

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
    const limit = store.workerClaimLimit(worker);
    if (width !== null && width > limit) throw refusal('route_width_above_limit', `Width ${width} is above ${worker}'s job limit of ${limit}; a route width can never exceed the jobs the worker may hold.`,
      { worker, width, job_limit: limit });
    const at = store.stamp(), next = generation + 1, note = width === null ? null : evidence.trim();
    if (current) store.db.prepare('UPDATE w1_route_widths SET width=?,generation=?,evidence=?,set_by=?,set_at=? WHERE worker=?').run(width, next, note, actor, at, worker);
    else store.db.prepare('INSERT INTO w1_route_widths(worker,width,generation,evidence,set_by,set_at) VALUES(?,?,?,?,?,?)').run(worker, width, next, note, actor, at);
    store.db.prepare('INSERT INTO w1_route_width_audit(worker,generation,width,previous_width,evidence,actor,at) VALUES(?,?,?,?,?,?,?)')
      .run(worker, next, width, current?.width ?? null, note, actor, at);
    return routeWidth(store, worker);
  });
}

export function routeWidthsView(store) {
  return [...store.workers.workers.keys()].sort().map(worker => routeWidth(store, worker));
}
