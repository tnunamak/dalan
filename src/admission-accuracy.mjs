import { collectWorkTiming, WORK_TIMING_TYPES } from './work-timing.mjs';

const FIVE_MINUTES_MS = 5 * 60_000;
const median = times => { if (!times.length) return null; const sorted=[...times].sort((a,b) => a-b), mid=sorted.length>>1;
  return sorted.length%2 ? sorted[mid] : (sorted[mid-1]+sorted[mid])/2; };
const atMs = value => Date.parse(value ?? '');
const elapsed = (from, to) => Number.isFinite(to) ? Math.max(0, to - from) : null;

// No foreign key and no CHECK on start: a table-rebuild migration's DROP TABLE assignments must not
// cascade-delete forecast evidence, and a start value this build does not know must not fail a submit.
const EVIDENCE_TABLE = name => `CREATE TABLE ${name}(
    request_id TEXT PRIMARY KEY,
    at TEXT NOT NULL, start TEXT NOT NULL,
    queued_start_p50_ms INTEGER CHECK(queued_start_p50_ms >= 0)
  )`;
export function setupAdmissionAccuracy(db) {
  const existing = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='submit_admission_evidence'").get();
  if (!existing) {
    // A pre-savepoint migration could stop after dropping the old table but before renaming its full replacement.
    const interrupted=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='submit_admission_evidence_next'").get();
    if(interrupted) db.exec('ALTER TABLE submit_admission_evidence_next RENAME TO submit_admission_evidence');
    else db.exec(EVIDENCE_TABLE('submit_admission_evidence'));
    return;
  }
  if (!/REFERENCES|CHECK\s*\(\s*start/i.test(existing.sql ?? '')) return;
  // Migrate a pre-fix table in place, keeping every recorded forecast. One savepoint (R-099): a crash or error between the steps leaves
  // the old table untouched, and a leftover _next table from an earlier attempt is dropped first, so the bridge always starts.
  db.exec('SAVEPOINT admission_evidence_rebuild');
  try {
    db.exec(`DROP TABLE IF EXISTS submit_admission_evidence_next;
      ${EVIDENCE_TABLE('submit_admission_evidence_next')};
      INSERT INTO submit_admission_evidence_next SELECT request_id,at,start,queued_start_p50_ms FROM submit_admission_evidence;
      DROP TABLE submit_admission_evidence;
      ALTER TABLE submit_admission_evidence_next RENAME TO submit_admission_evidence;`);
  } catch (error) {
    db.exec('ROLLBACK TO admission_evidence_rebuild; RELEASE admission_evidence_rebuild');
    throw error;
  }
  db.exec('RELEASE admission_evidence_rebuild');
}

export function recordSubmitAdmission(db, requestId, forecast) {
  const p50 = forecast.latency?.started?.p50_ms;
  db.prepare('INSERT INTO submit_admission_evidence VALUES(?,?,?,?)')
    .run(requestId,forecast.at,typeof forecast.start==='string'&&forecast.start?forecast.start:'unknown',
      forecast.start==='queued' && forecast.latency?.started?.insufficient_history===false &&
      Number.isSafeInteger(p50) && p50>=0 ? p50 : null);
}

export function readAdmissionAccuracy(db, {worker=null, since, now=Date.now()}) {
  const until = new Date(now).toISOString();
  // The read-only CLI also runs against pre-upgrade homes. Missing evidence is not reconstructed.
  const hasForecasts = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='submit_admission_evidence'").get();
  const filter = "a.created_at >= COALESCE(?, '') AND a.created_at <= ? AND (? IS NULL OR a.target_worker=?)";
  const params = [since,until,worker,worker];
  const rows = db.prepare(`SELECT a.request_id,a.created_at,a.status,a.cancelled_at,
    ${hasForecasts?'f.at,f.start,f.queued_start_p50_ms':'NULL at,NULL start,NULL queued_start_p50_ms'}
    FROM assignments a ${hasForecasts?'LEFT JOIN submit_admission_evidence f USING(request_id)':''}
    WHERE ${filter}`).all(...params);
  // Same source, actor and attempt checks as the individual job timeline. One row per job.
  const events = db.prepare(`SELECT e.request_id,e.claim_id,e.epoch,e.worker,e.type,e.at,e.outcome,e.source
    FROM assignments a JOIN lifecycle_events e USING(request_id)
    WHERE ${filter} AND e.type IN (${WORK_TIMING_TYPES}) AND e.at<=?`).all(...params,until);
  const timing = collectWorkTiming(events);
  const starts = {jobs:0,within_five_minutes:0,late_started:0,deadline_elapsed_without_observed_start:0,denominator:0,
    observation_pending:0,censored_before_five_minutes:0,unknown_start:0,fraction_within_five_minutes:null};
  const queues = {jobs:0,insufficient_forecast:0,observed_start:0,censored_start:0,unknown_start:0,observation_pending:0,
    paired_n:0,median_predicted_start_p50_ms:null,median_observed_start_ms:null,median_signed_error_ms:null};
  const predicted=[], actual=[];
  let missing = 0;
  for (const row of rows) {
    const from = atMs(row.at);
    if ((row.start!=='now'&&row.start!=='queued') || !Number.isFinite(from) || from > now) { missing++; continue; }
    const started = Math.min(...(timing.byJob.get(row.request_id)??[]).map(a=>a.started));
    const actualMs = elapsed(from,started);
    const cancellation = elapsed(from,atMs(row.cancelled_at));
    if (row.start==='now') {
      starts.jobs++;
      if(actualMs!==null) {
        if(actualMs<=FIVE_MINUTES_MS) starts.within_five_minutes++;
        else starts.late_started++;
      } else if(row.status==='finished' || (row.status==='cancelled' && cancellation===null)) starts.unknown_start++;
      else if(row.status==='cancelled' && cancellation<FIVE_MINUTES_MS) starts.censored_before_five_minutes++;
      else if(now-from>=FIVE_MINUTES_MS) starts.deadline_elapsed_without_observed_start++;
      else starts.observation_pending++;
    } else {
      queues.jobs++;
      if(row.queued_start_p50_ms===null) queues.insufficient_forecast++;
      if(actualMs!==null) {
        queues.observed_start++;
        if(row.queued_start_p50_ms!==null) { predicted.push(row.queued_start_p50_ms); actual.push(actualMs); }
      } else if(row.status==='cancelled' && cancellation!==null) queues.censored_start++;
      else if(row.status==='finished' || row.status==='cancelled') queues.unknown_start++;
      else queues.observation_pending++;
    }
  }
  starts.denominator = starts.within_five_minutes + starts.late_started + starts.deadline_elapsed_without_observed_start;
  if(starts.denominator) starts.fraction_within_five_minutes = starts.within_five_minutes/starts.denominator;
  Object.assign(queues,{paired_n:predicted.length,median_predicted_start_p50_ms:median(predicted),
    median_observed_start_ms:median(actual),median_signed_error_ms:median(actual.map((n,i)=>n-predicted[i]))});
  return {cohort:{since,until,worker,n:rows.length},missing_forecast:missing,start_now:starts,queued:queues};
}
