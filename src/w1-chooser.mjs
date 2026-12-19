// W1.1 transactional chooser: the pure ordering rules shared by the Store's claim gate and its
// pending listing. The Store owns the persisted pointer, service sequence and discovery pass;
// this module only orders rows it is given. Names follow docs/design/target-architecture-v3.md W1.1.
import { createHash } from 'node:crypto';
import { DALAN_VERSION } from './contract-versions.mjs';
import { UNNAMED_LEGACY } from './consumer.mjs';

// W1 go-live switch (docs/w1-go-live.md). Off unless DALAN_W1_LIVE=1: claims keep the previous order and the existing
// worker limits apply. On: the W1 chooser, the pool cap and the route-width cap all apply.
export const w1Live = () => process.env.DALAN_W1_LIVE === '1';
// M-006: until the DALAN_W1_LIVE=1 release suite is green and W1 is the default, status must say
// plainly that the fair order, pool cap K and route width are not enforced.
export const w1Status = () => { const live = w1Live(); return { live, enforced: live, notice: live ? null : 'W1 order and caps are not enforced (DALAN_W1_LIVE is not 1)' }; };

// Amendment 6 W1-10: H is ordinary work (priority 'normal'), L is 'background'.
export const W1_PRIORITY_CLASS = Object.freeze({ normal: 'H', background: 'L' });
// v3 W1.1: "One persisted H,H,H,L pointer per D".
export const W1_SERVICE_RING = Object.freeze(['H', 'H', 'H', 'L']);
// v3 W1.1: a qualified profile proves a finite bound N from W4 admission. The bound is the settlement capacity (below); a
// profile that cannot prove one reports discovery_unqualified and makes no bounded scan claim.
export const W1_DISCOVERY_BOUND_SOURCE = 'w4_admission_bound';
// Audit ruling 12-15 R2, refined: the standing W4 admission cap is the settlement capacity; max_queued is per-submit only.
// Every queued job holds one open settlement envelope, reserved in its submit transaction (Store.submitInTransaction ->
// settlement.reserveInTransaction), and the next submit past the capacity is refused settlement_capacity_full. So the queued
// positions of an ordinary domain never exceed that capacity: it is the finite bound N that v3 W1.1 asks a qualified profile to prove.
// It is not a cap or a change on W4 admission, only read from it. N is exactly that capacity, never inflated to what is queued now:
// a capacity cut below the open count never discards a job (v3 W4.1), so a domain that holds more than the capacity is under-bounded
// and reports discovery_unqualified (queued_exceeds_capacity). A pull (work-order) domain takes no settlement envelope at admission
// (PullQueue.submit), so no cap bounds it (pull_orders_unbounded). With the go-live switch off no chooser runs (w1_not_live).
// With no readable capacity the profile reports discovery_unqualified and makes no bounded claim.
export const W1_DISCOVERY_N_SOURCE = 'w4_settlement_capacity';
export function w1DiscoveryQualification({ capacity, queued = 0, pull = false, live = true, m = W1_DISCOVERY_WINDOW_M, s = W1_DISCOVERY_MIN_SLICE_S } = {}) {
  const base = { bound_source: W1_DISCOVERY_BOUND_SOURCE, window_m: m, min_slice_s: s };
  const unqualified = (reason_code, reason) => ({ qualified: false, state: 'discovery_unqualified', ...base, reason_code, reason });
  if (!live) return unqualified('w1_not_live', 'W1 is not live on this bridge: no chooser runs and no bounded scan is enforced');
  if (pull) return unqualified('pull_orders_unbounded', 'work orders take no settlement envelope at admission, so no cap bounds a pull domain and no finite bound N is proved');
  if (!Number.isSafeInteger(capacity) || capacity < 1)
    return unqualified('no_settlement_capacity', 'no W4 settlement capacity is readable for this profile, so no finite bound N is proved and no bounded claim is made');
  if (queued > capacity)
    return { ...unqualified('queued_exceeds_capacity', `this domain holds ${queued} queued positions, more than the settlement capacity ${capacity} (a capacity cut discards nothing), so N is not proved`), capacity, queued };
  // The finite position count is not a bound on calls. To preserve order,
  // discovery can rewind under the same high-water after a cached head moves
  // to the tail or a route changes. Do not advertise a slice/target bound until
  // the implementation proves forward progress across those changes.
  return { ...unqualified('cursor_progress_unproved',
    'Settlement capacity bounds queued positions, but revalidation can revisit a scanned prefix; no slice bound is proved'),
    n: capacity, n_source: W1_DISCOVERY_N_SOURCE, capacity };
}
// v3 W1.1 legacy sunset: rows queued before the chooser existed get sequences in their old order
// and count like any other grant; there is no separate pointer or priority jump. The one
// W1_LEGACY_CLAIMS_COUNT_AGAINST_K definition lives in w1-pool.mjs, which counts against K.
// Amendment 6 W1-19: legacy admission ends at the contract-v1 submit cutover (W2a-11; Amendment 5:
// "a contract-v1 submit with no named consumer is refused"). That flip is not in 0.9.81 or the 0.9.82
// hotfix, and moving it with 0.9.83 broke every test fixture that names no consumer, so the cutover is 0.9.84
// (audit ruling (g): the cutover follows the flip; fallback (c), 12-15). From that release a
// queued legacy job (consumer unnamed-legacy) gets no fresh grant. A held legacy claim keeps its
// rights: held work never passes the chooser, and it leaves only by stop proof or retirement.
// The signal is the running release (contract-versions.mjs DALAN_VERSION), not a clock.
export const W1_LEGACY_ADMISSION_CUTOVER_RELEASE = '0.9.84';
const releaseParts = v => String(v).split('+')[0].split('-')[0].split('.').slice(0, 3).map(n => Number.parseInt(n, 10) || 0);
export function w1LegacyAdmissionClosed(release = DALAN_VERSION) {
  const have = releaseParts(release), cut = releaseParts(W1_LEGACY_ADMISSION_CUTOVER_RELEASE);
  for (let i = 0; i < 3; i++) if (have[i] !== cut[i]) return have[i] > cut[i];
  // A prerelease of the cutover (0.9.84-rc1) precedes it; build metadata (0.9.84+build) does not.
  return !String(release).split('+')[0].includes('-');
}
export const w1IsLegacyRow = row => row.consumer === UNNAMED_LEGACY;
// v3 W1.1: each discovery window has at most M positions; each progressing slice covers at least S.
export const W1_DISCOVERY_WINDOW_M = 64;
export const W1_DISCOVERY_MIN_SLICE_S = 1;
// W1 v3-silent: how many windows one claim transaction may scan before it commits the cursor and
// answers scan_in_progress. 16 x 64 positions keeps a normal queue to one call.
export const W1_DISCOVERY_SLICES_PER_CALL = 16;

// Amendment 6 W1-03: the authenticated worker poll's acquisition_id plus its declared count is the v1 reservation,
// bound to the live connection; an unqualified route has width 1 per poll. v1 has no route qualification, so every
// poll (a batch claim, or the claim advice of list_pending) grants at most this many fresh seats. An exact-ID claim is
// one seat by construction.
export const W1_UNQUALIFIED_RESERVATION_WIDTH = 1;
// A qualified route's width (an integer of at least 1), or the unqualified width. This helper only validates a
// width it is handed; it is not a second width source. Store.reservationWidth owns the choice: a fixture's
// w1QualifiedReservationWidth option wins only in fixtures. The recorded owner
// ceiling (w1-route-width.mjs) is not proof of a connection's installation.
export function w1ReservationWidth(worker, qualified = null) {
  const width = typeof qualified === 'number' ? qualified : qualified?.[worker];
  return Number.isSafeInteger(width) && width >= 1 ? width : W1_UNQUALIFIED_RESERVATION_WIDTH;
}

export const w1ClassOf = row => W1_PRIORITY_CLASS[row.priority === 'background' ? 'background' : 'normal'];

// W1 v3-silent (owner default): pool = the target worker; profile = target worker + execution +
// required-capabilities hash. Capabilities are hashed as stored, so differently spelled sets
// split into separate profiles (v3: "if they differ, split profiles").
// W1 v3-silent (audit ruling on W1 chooser routes): a native protocol job needs stop proof (v3 line 67), an effect
// constraint ordinary work does not have, so it gets its own profile (v3 line 191: "if they differ, split profiles"). The
// mark joins the hash only for protocol jobs, so every ordinary profile key is byte-identical to before. Protocol jobs share
// the worker's canonical pool (and K) and keep their own FIFO and H,H,H,L ring. The caller supplies row.protocol_job.
export const W1_PROTOCOL_PROFILE_MARK = 'protocol-v0';
export function w1Domain(row) {
  const pool = row.target_worker ?? 'dot';
  const execution = row.execution ?? 'host';
  const capabilities = row.required_capabilities ?? null;
  const protocol = !!row.protocol_job;
  // W1 ruling (2b): a routed work order's child has its own profile (the pull mark), so its domain is split from ordinary work.
  // Each mark joins the hash only for its own kind of job, so ordinary keys are unchanged.
  const parts = [pool, execution, capabilities, ...(protocol ? [W1_PROTOCOL_PROFILE_MARK] : []), ...(row.work_order ? ['work_order'] : [])];
  const profile = 'p_' + createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
  return { key: JSON.stringify([pool, profile]), pool, profile, execution, required_capabilities: capabilities, protocol };
}

// Routed work is classified by worker and execution, not by the child's capability spelling.
export const w1PullDomain = (worker, execution) =>
  w1Domain({target_worker:worker,execution,required_capabilities:null,work_order:true}).key;

// v3 W1.1: FIFO by outstanding service sequence, then stable ID, within each class.
// Amendment 6 W1-10: caller_waiting or any other requester-set label orders no job.
// A NULL sequence was never granted a place by the SQL range, so it lists after every numbered row, not first.
const bySequence = (a, b) => (a.service_sequence == null) - (b.service_sequence == null)
  || (a.service_sequence ?? 0) - (b.service_sequence ?? 0)
  || (a.request_id < b.request_id ? -1 : a.request_id > b.request_id ? 1 : 0);
export function w1ClassCompare() {
  return bySequence;
}

// Starting at the stored index, inspect cyclic positions until the first class that has a candidate.
export function w1RingPick(pointer, available) {
  for (let k = 0; k < W1_SERVICE_RING.length; k++) {
    const index = (pointer + k) % W1_SERVICE_RING.length;
    if (available(W1_SERVICE_RING[index])) return index;
  }
  return null;
}

// The order the chooser would serve these selectable rows of one domain, simulating the pointer
// as each grant commits. A live admission reservation was issued to the head at its time and
// stays the head while it lasts (W1 v3-silent: a reservation preserves an earlier choice).
export function w1ServiceOrder(rows, pointer, reservedId = null) {
  const lists = { H: [], L: [] };
  for (const row of rows) lists[w1ClassOf(row)].push(row);
  lists.H.sort(w1ClassCompare('H'));
  lists.L.sort(w1ClassCompare('L'));
  const out = [];
  let next = pointer;
  const reserved = reservedId === null ? null : rows.find(row => row.request_id === reservedId);
  if (reserved) {
    const cls = w1ClassOf(reserved);
    lists[cls].splice(lists[cls].indexOf(reserved), 1);
    const index = w1RingPick(next, c => c === cls);
    out.push({ row: reserved, index });
    next = (index + 1) % W1_SERVICE_RING.length;
  }
  for (;;) {
    const index = w1RingPick(next, cls => lists[cls].length > 0);
    if (index === null) return out;
    out.push({ row: lists[W1_SERVICE_RING[index]].shift(), index });
    next = (index + 1) % W1_SERVICE_RING.length;
  }
}

export const allocationOrderError = id => Object.assign(new Error(JSON.stringify({
  error: 'allocation_order', request_id: id,
  // v3 line 190: names no other request. A single-job worker ("Request X is your only job") learns to wait, not to take other work.
  message: `Request ${id} is waiting for its turn: older jobs of the same kind for this worker come first, so it was not granted and nothing was charged. It keeps its place in the queue. If ${id} is the only job you were given, wait and claim it again later. Otherwise call list_pending and claim the first listed job.`,
})), { code: 'allocation_order' });
export const allocationContendedError = id => Object.assign(new Error(JSON.stringify({
  error: 'allocation_contended', request_id: id,
  message: `Another grant held the queue while claiming ${id}; nothing was charged and its queue position is kept. Call claim again.`,
})), { code: 'allocation_contended' });
export const legacyAdmissionClosedError = id => Object.assign(new Error(JSON.stringify({
  error: 'legacy_admission_closed', request_id: id, cutover_release: W1_LEGACY_ADMISSION_CUTOVER_RELEASE,
  message: 'this job was admitted without a named consumer before the contract-v1 cutover; this release grants no new claim for it. Cancel it and submit it again with a named consumer.',
})), { code: 'legacy_admission_closed' });
export const scanInProgressError = (id, scan) => Object.assign(new Error(JSON.stringify({
  error: 'scan_in_progress', request_id: id, high_water: scan.high_water, cursor: scan.cursor,
  message: `The queue for ${id} is still being searched (position ${scan.cursor} of ${scan.high_water}); nothing was charged. Call claim again to continue the search.`,
})), { code: 'scan_in_progress' });

// Additive and idempotent, like the other unnumbered Store migrations. The triggers live in the
// database, so every writer (including an older Dalan still open on it) gets a service sequence:
// a first enqueue takes the next sequence, and any return to 'queued' after a committed grant
// takes a new tail sequence (v3 W1.1). created_at stays the original arrival.
export function migrateW1Chooser(db) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('assignments') WHERE name='service_sequence'").get())
    db.exec('ALTER TABLE assignments ADD COLUMN service_sequence INTEGER');
  db.exec(`CREATE TABLE IF NOT EXISTS w1_service_counter(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), last INTEGER NOT NULL CHECK(last>=0));
    CREATE TABLE IF NOT EXISTS w1_domain_pointer(
      domain TEXT PRIMARY KEY, next_index INTEGER NOT NULL CHECK(next_index BETWEEN 0 AND 3),
      generation INTEGER NOT NULL DEFAULT 0, last_request_id TEXT, last_service_sequence INTEGER, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS w1_scan(
      domain TEXT PRIMARY KEY, high_water INTEGER NOT NULL, cursor INTEGER NOT NULL,
      best_h TEXT, best_l TEXT, slices INTEGER NOT NULL DEFAULT 0, pass_started_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS assignments_w1_service ON assignments(status,service_sequence);`);
  if (!db.prepare('SELECT 1 FROM w1_service_counter WHERE singleton=1').get())
    db.prepare('INSERT INTO w1_service_counter(singleton,last) VALUES(1,?)')
      .run(db.prepare('SELECT COALESCE(max(service_sequence),0) n FROM assignments').get().n);
  // Legacy rows queued before this migration keep their old arrival order.
  const legacy = db.prepare("SELECT rowid FROM assignments WHERE status='queued' AND service_sequence IS NULL ORDER BY created_at,rowid").all();
  const bump = db.prepare('UPDATE w1_service_counter SET last=last+1 WHERE singleton=1 RETURNING last');
  const set = db.prepare('UPDATE assignments SET service_sequence=? WHERE rowid=?');
  for (const { rowid } of legacy) set.run(bump.get().last, rowid);
  const take = `UPDATE w1_service_counter SET last=last+1 WHERE singleton=1;
    UPDATE assignments SET service_sequence=(SELECT last FROM w1_service_counter WHERE singleton=1) WHERE rowid=new.rowid;`;
  db.exec(`CREATE TRIGGER IF NOT EXISTS w1_service_sequence_enqueue AFTER INSERT ON assignments WHEN new.status='queued'
      BEGIN ${take} END;
    CREATE TRIGGER IF NOT EXISTS w1_service_sequence_requeue AFTER UPDATE OF status ON assignments
      WHEN new.status='queued' AND old.status IS NOT 'queued'
      BEGIN ${take} END;`);
}
