// Amendment 14, bridge side: what an executor last told the bridge about its own disk and workspace, stored per
// worker and connection, and the facts the grant writer hands to executorReadinessRefusal (executor-readiness-boundary.mjs).
// An observation is not a reservation. The writer rereads it inside the grant transaction every time.

const FAR = 8_640_000_000_000_000; // the largest time a Date can name: "no known limit" for a window that the bridge does not bound
const int = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

export const EXECUTOR_READINESS_DEFAULTS = Object.freeze({
  durationMs: 10 * 60_000, // class default for how long a job runs, until a qualified estimate exists
  returnReserveMs: 60_000, // time kept back so the run can stop and hand its result back inside its window
  minFreeDiskBytes: 1024 ** 3,
  maxValidityMs: 120_000, // a worker cannot make its own observation outlive this
});

export const readinessConfig = gate => {
  const config = { ...EXECUTOR_READINESS_DEFAULTS };
  for (const key of Object.keys(config)) if (gate?.[key] !== undefined) config[key] = gate[key];
  return config;
};

export function migrateExecutorReadiness(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS executor_readiness(
    worker TEXT NOT NULL, connection_id TEXT NOT NULL,
    generation INTEGER NOT NULL, sequence INTEGER NOT NULL,
    observed_at INTEGER NOT NULL, valid_through INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('ready','draining','disk_full','unavailable')),
    free_disk_bytes INTEGER NOT NULL, workspace_available INTEGER NOT NULL CHECK(workspace_available IN (0,1)),
    run_window_end INTEGER,
    failure_sequence INTEGER NOT NULL DEFAULT 0,
    pinned_checkout_prepared_dependencies TEXT,
    PRIMARY KEY(worker,connection_id)
  ) WITHOUT ROWID`);
  if(!db.prepare("SELECT 1 FROM pragma_table_info('executor_readiness') WHERE name='pinned_checkout_prepared_dependencies'").get())
    db.exec('ALTER TABLE executor_readiness ADD COLUMN pinned_checkout_prepared_dependencies TEXT');
}

// The worker's own report. Times are durations from the bridge's receipt, never the worker's clock.
export function parseReadinessReport(report) {
  const bad = why => { throw Object.assign(new Error(`invalid readiness report: ${why}`), { code: 'invalid_readiness' }); };
  if (!report || typeof report !== 'object' || Array.isArray(report)) bad('an object is required');
  const allowed = new Set(['generation', 'sequence', 'state', 'free_disk_bytes', 'workspace_available', 'valid_for_ms', 'run_window_ms']);
  for (const key of Object.keys(report)) if (!allowed.has(key)) bad(`unknown field ${key}`);
  if (!int(report.generation, 0, Number.MAX_SAFE_INTEGER)) bad('generation must be a non-negative integer');
  if (!int(report.sequence, 1, Number.MAX_SAFE_INTEGER)) bad('sequence must be a positive integer');
  if (!int(report.free_disk_bytes, 0, Number.MAX_SAFE_INTEGER)) bad('free_disk_bytes must be a non-negative integer');
  if (typeof report.workspace_available !== 'boolean') bad('workspace_available must be true or false');
  const state = report.state ?? 'ready';
  if (state !== 'ready' && state !== 'draining') bad('state must be ready or draining');
  if (report.valid_for_ms !== undefined && !int(report.valid_for_ms, 1, Number.MAX_SAFE_INTEGER)) bad('valid_for_ms must be a positive integer');
  if (report.run_window_ms !== undefined && !int(report.run_window_ms, 0, Number.MAX_SAFE_INTEGER)) bad('run_window_ms must be a non-negative integer');
  return {
    generation: report.generation, sequence: report.sequence, state, freeDiskBytes: report.free_disk_bytes,
    workspaceAvailable: report.workspace_available, validForMs: report.valid_for_ms, runWindowMs: report.run_window_ms,
  };
}

// Call inside a transaction. A late generation never revives a replaced executor and an old or repeated sequence is
// ignored. A failed observation stays on record as failure_sequence: only a strictly newer ready observation of the
// same generation clears it (the guard compares sequences), so a probe after cleanup alone does not make the executor eligible.
export function recordExecutorReadiness(db, { worker, connectionId, report, now, config, verifyPinnedCheckoutPreparedDependencies }) {
  const next = parseReadinessReport(report);
  const prev = db.prepare('SELECT generation,sequence,failure_sequence FROM executor_readiness WHERE worker=? AND connection_id=?').get(worker, connectionId);
  if (prev && next.generation < prev.generation) return { accepted: false, reason: 'stale_generation' };
  const sameGeneration = !!prev && prev.generation === next.generation;
  if (sameGeneration && next.sequence <= prev.sequence) return { accepted: false, reason: 'stale_sequence' };
  const state = !next.workspaceAvailable ? 'unavailable' : next.freeDiskBytes < config.minFreeDiskBytes ? 'disk_full' : next.state;
  const failureSequence = state === 'ready' ? (sameGeneration ? prev.failure_sequence : 0) : next.sequence;
  const validFor = Math.min(next.validForMs ?? config.maxValidityMs, config.maxValidityMs);
  // Only the exact trusted internal verifier may attest. Never accept a
  // worker-reported capability bit or carry proof over to a newer generation/sequence.
  let verified=false;
  if(state==='ready'&&typeof verifyPinnedCheckoutPreparedDependencies==='function') {
    try {
      const proof=verifyPinnedCheckoutPreparedDependencies(Object.freeze({
        worker,connectionId,generation:next.generation,sequence:next.sequence,observedAt:now,validThrough:now+validFor,
      }));
      if(proof?.then)Promise.resolve(proof).catch(()=>{});
      verified=proof===true;
    } catch { /* only the ordinary readiness observation survives */ }
  }
  db.prepare(`INSERT INTO executor_readiness(worker,connection_id,generation,sequence,observed_at,valid_through,state,free_disk_bytes,workspace_available,run_window_end,failure_sequence,pinned_checkout_prepared_dependencies)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(worker,connection_id) DO UPDATE SET generation=excluded.generation,sequence=excluded.sequence,observed_at=excluded.observed_at,
      valid_through=excluded.valid_through,state=excluded.state,free_disk_bytes=excluded.free_disk_bytes,workspace_available=excluded.workspace_available,
      run_window_end=excluded.run_window_end,failure_sequence=excluded.failure_sequence,pinned_checkout_prepared_dependencies=excluded.pinned_checkout_prepared_dependencies`)
    .run(worker, connectionId, next.generation, next.sequence, now, now + validFor, state, next.freeDiskBytes, next.workspaceAvailable ? 1 : 0,
      next.runWindowMs === undefined ? null : now + next.runWindowMs, failureSequence, verified?`${next.generation}:${next.sequence}`:null);
  return { accepted: true, state };
}

// The facts for one grant, read from bridge-owned rows only. Returns null when the executor never reported:
// the writer refuses that as workspace_unavailable.
// Lease: a lease renews while the run is alive, so it is not a hard end of the run and is not bounded here.
export function executorReadinessFacts(db, { id, worker, connectionId, runTimeoutMs, now, config }) {
  const row = db.prepare('SELECT * FROM executor_readiness WHERE worker=? AND connection_id=?').get(worker, connectionId);
  if (!row) return null;
  const assignment = db.prepare('SELECT valid_until,valid_until_source FROM assignments WHERE request_id=?').get(id);
  // A queue-side expiry (queue_p90) ends the wait for a claim, not the run; only an owner deadline bounds the run.
  const deadline = assignment?.valid_until && assignment.valid_until_source !== 'queue_p90' ? Date.parse(assignment.valid_until) : FAR;
  const binding = { worker, connection: connectionId, generation: String(row.generation) };
  return {
    binding,
    observation: {
      ...binding, sequence: row.sequence, observedAt: row.observed_at, validThrough: row.valid_through, state: row.state,
      ...(row.run_window_end === null ? {} : { earlierRunEnd: row.run_window_end }),
    },
    failureSequence: row.failure_sequence, now,
    pinnedCheckoutPreparedDependencies:row.pinned_checkout_prepared_dependencies===`${row.generation}:${row.sequence}`,
    duration: config.durationMs, returnReserve: config.returnReserveMs,
    providerEnd: FAR, leaseEnd: FAR,
    runEnd: Number.isSafeInteger(runTimeoutMs) ? now + runTimeoutMs : FAR,
    jobEnd: Number.isFinite(deadline) ? deadline : FAR,
  };
}
