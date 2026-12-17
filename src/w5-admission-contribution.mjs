// v3 W5.1 and line 612 (Amendment 3): W4 owns the admission receipt. W5 only reports which
// owner checks the job will face, how they are prepared, and what is promised. It reads the
// requirements admission froze, never the owner config again, so the receipt cannot name a
// plan the frozen requirements do not hold. Pure; no ETA.
const NOT_PROMISED = unknown => Object.freeze({
  check_scope: Object.freeze([]), plan: null, dependency_mode: null, qualification: 'unqualified',
  evidence_class: null, readiness: unknown ? 'unknown' : 'known', verification: 'not_promised',
});

export function w5AdmissionContribution(requirements, { unknown = false } = {}) {
  if (requirements === null || requirements === undefined) return NOT_PROMISED(unknown);
  if (typeof requirements !== 'object' || !requirements.plan) return NOT_PROMISED(true);
  const scope = Object.keys(requirements.checkDigests ?? {});
  const setup = requirements.setup_checks ?? [];
  return Object.freeze({
    check_scope: Object.freeze(scope),
    plan: Object.freeze({ id: requirements.plan.id, version: requirements.plan.version, provenance: 'owner_checks_json' }),
    dependency_mode: scope.some(id => setup.includes(id)) ? 'owner_setup' : 'none',
    qualification: 'owner_plan',
    // The plan's required class: observed_cases if any check in scope demands it, else attested_exit.
    // V1 has no producer of observed cases, so such a plan never reaches passed (Amendment 3).
    evidence_class: scope.some(id => requirements.plan.min_evidence?.[id] === 'observed_cases') ? 'observed_cases' : 'attested_exit',
    readiness: 'known', // an unready setup refuses the plan at admission
    verification: 'planned',
  });
}

// Durable copy, written in the admission transaction, so every later read and every replayed
// submit returns the contribution as admitted. Additive; W4's envelope and hash never hold it.
export function migrateW5Admission(db) {
  db.exec('CREATE TABLE IF NOT EXISTS w5_admission(request_id TEXT PRIMARY KEY, contribution TEXT NOT NULL)');
}
export function recordW5AdmissionInTransaction(db, requestId, value) {
  if (!db.isTransaction) throw new Error('w5 admission requires the admission transaction');
  // Upsert: purging a job leaves this row behind, so re-admitting a reused request_id
  // must overwrite the stale contribution instead of failing the admission on UNIQUE.
  db.prepare('INSERT INTO w5_admission(request_id,contribution) VALUES(?,?) ON CONFLICT(request_id) DO UPDATE SET contribution=excluded.contribution').run(requestId, JSON.stringify(value));
}
// A job admitted before this table existed has no record: its readiness is unknown, never invented.
export function readW5Admission(db, requestId) {
  const row = db.prepare('SELECT contribution FROM w5_admission WHERE request_id=?').get(requestId);
  return row ? JSON.parse(row.contribution) : NOT_PROMISED(true);
}
