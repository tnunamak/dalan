import { collectWorkTiming, WORK_TIMING_TYPES } from './work-timing.mjs';
import { ADMISSION_RECORD_VERSION, DALAN_VERSION } from './contract-versions.mjs';

const FIVE_MINUTES_MS = 5 * 60_000;
const median = times => { if (!times.length) return null; const sorted=[...times].sort((a,b) => a-b), mid=sorted.length>>1;
  return sorted.length%2 ? sorted[mid] : (sorted[mid-1]+sorted[mid])/2; };
const atMs = value => Date.parse(value ?? '');
const elapsed = (from, to) => Number.isFinite(to) ? Math.max(0, to - from) : null;

// No foreign key and no CHECK on start: a table-rebuild migration's DROP TABLE assignments must not
// cascade-delete forecast evidence, and a start value this build does not know must not fail a submit.
// Admission-record columns are all nullable: NULL scope_diff_json means 'not recorded' (backfilled),
// never an empty diff. No FK, so clarify/reject attempt rows (no assignment) can be stored.
export const ADMISSION_RECORD_COLUMNS = Object.freeze({
  record_version:'INTEGER', verdict:'TEXT', disposition:'TEXT', reasons_json:'TEXT',
  policy_version:'INTEGER', policy_digest:'TEXT', dalan_version:'TEXT',
  assignment_schema_version:'INTEGER', evaluated_at:'TEXT', scope_diff_json:'TEXT'});
const RECORD_DDL = Object.entries(ADMISSION_RECORD_COLUMNS).map(([n,t])=>`, ${n} ${t}`).join('');
const EVIDENCE_TABLE = name => `CREATE TABLE ${name}(
    request_id TEXT PRIMARY KEY,
    at TEXT NOT NULL, start TEXT NOT NULL,
    queued_start_p50_ms INTEGER CHECK(queued_start_p50_ms >= 0)${RECORD_DDL}
  )`;
function migrateAdmissionRecord(db) {
  db.exec('SAVEPOINT admission_record_v1');
  try{
    const cols=new Set(db.prepare('PRAGMA table_info(submit_admission_evidence)').all().map(c=>c.name));
    for(const [name,type] of Object.entries(ADMISSION_RECORD_COLUMNS))
      if(!cols.has(name)) db.exec(`ALTER TABLE submit_admission_evidence ADD COLUMN ${name} ${type}`);
    db.exec(`CREATE TABLE IF NOT EXISTS admission_record_migrations(version INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS submit_admission_attempts(
        request_id TEXT NOT NULL, verdict TEXT NOT NULL, reason_codes TEXT NOT NULL,
        policy_version INTEGER, policy_digest TEXT, evaluated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS submit_admission_attempt_lookup ON submit_admission_attempts(request_id);`);
    const migration=db.prepare('INSERT OR IGNORE INTO admission_record_migrations(version) VALUES(1)').run();
    if(migration.changes&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assignments'").get())
      db.exec(`INSERT OR IGNORE INTO submit_admission_evidence(request_id,at,start,queued_start_p50_ms,record_version,verdict)
        SELECT request_id,COALESCE(created_at,''),'unknown',NULL,${ADMISSION_RECORD_VERSION},'unknown' FROM assignments`);
  }catch(error){
    db.exec('ROLLBACK TO admission_record_v1; RELEASE admission_record_v1');throw error;
  }
  db.exec('RELEASE admission_record_v1');
}
export function setupAdmissionAccuracy(db) {
  const existing = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='submit_admission_evidence'").get();
  if (!existing) {
    // A pre-savepoint migration could stop after dropping the old table but before renaming its full replacement.
    const interrupted=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='submit_admission_evidence_next'").get();
    if(interrupted) db.exec('ALTER TABLE submit_admission_evidence_next RENAME TO submit_admission_evidence');
    else db.exec(EVIDENCE_TABLE('submit_admission_evidence'));
    migrateAdmissionRecord(db);
    return;
  }
  if (!/REFERENCES|CHECK\s*\(\s*start/i.test(existing.sql ?? '')) { migrateAdmissionRecord(db); return; }
  // Migrate a pre-fix table in place, keeping every recorded forecast. One savepoint (R-099): a crash or error between the steps leaves
  // the old table untouched, and a leftover _next table from an earlier attempt is dropped first, so the bridge always starts.
  db.exec('SAVEPOINT admission_evidence_rebuild');
  try {
    db.exec(`DROP TABLE IF EXISTS submit_admission_evidence_next;
      ${EVIDENCE_TABLE('submit_admission_evidence_next')};
      INSERT INTO submit_admission_evidence_next(request_id,at,start,queued_start_p50_ms) SELECT request_id,at,start,queued_start_p50_ms FROM submit_admission_evidence;
      DROP TABLE submit_admission_evidence;
      ALTER TABLE submit_admission_evidence_next RENAME TO submit_admission_evidence;`);
  } catch (error) {
    db.exec('ROLLBACK TO admission_evidence_rebuild; RELEASE admission_evidence_rebuild');
    throw error;
  }
  db.exec('RELEASE admission_evidence_rebuild');
  migrateAdmissionRecord(db);
}

// One INSERT for forecast + admission record, in the caller's transaction. `admission` is the compiler
// draft {verdict,disposition,reasons,policy_version,policy_digest,assignment_schema_version,evaluated_at,scope_diff};
// attempt rows (clarify/reject) pass forecast=null. Records are immutable: a duplicate request_id throws
// on the PRIMARY KEY and the caller returns the original record (idempotent retry).
export function recordSubmitAdmission(db, requestId, forecast, admission=null) {
  const p50 = forecast?.latency?.started?.p50_ms;
  const a=admission??{};
  const info=db.prepare(`INSERT INTO submit_admission_evidence(request_id,at,start,queued_start_p50_ms,record_version,verdict,
      disposition,reasons_json,policy_version,policy_digest,dalan_version,assignment_schema_version,evaluated_at,scope_diff_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(request_id) DO UPDATE SET
      at=CASE WHEN submit_admission_evidence.verdict='unknown' AND submit_admission_evidence.start='unknown' AND excluded.start<>'unknown' THEN excluded.at ELSE submit_admission_evidence.at END,
      start=CASE WHEN submit_admission_evidence.verdict='unknown' AND submit_admission_evidence.start='unknown' AND excluded.start<>'unknown' THEN excluded.start ELSE submit_admission_evidence.start END,
      queued_start_p50_ms=CASE WHEN submit_admission_evidence.verdict='unknown' AND submit_admission_evidence.start='unknown' AND excluded.start<>'unknown' THEN excluded.queued_start_p50_ms ELSE submit_admission_evidence.queued_start_p50_ms END,
      record_version=COALESCE(excluded.record_version,submit_admission_evidence.record_version),
      verdict=COALESCE(excluded.verdict,submit_admission_evidence.verdict),disposition=excluded.disposition,reasons_json=excluded.reasons_json,
      policy_version=excluded.policy_version,policy_digest=excluded.policy_digest,
      dalan_version=excluded.dalan_version,assignment_schema_version=excluded.assignment_schema_version,
      evaluated_at=excluded.evaluated_at,scope_diff_json=excluded.scope_diff_json
    WHERE (excluded.verdict IS NOT NULL AND
      (submit_admission_evidence.verdict IS NULL OR submit_admission_evidence.verdict='unknown'))
      OR (submit_admission_evidence.verdict='unknown' AND submit_admission_evidence.start='unknown' AND excluded.start<>'unknown')`)
    .run(requestId,forecast?.at??a.evaluated_at??new Date().toISOString(),
      typeof forecast?.start==='string'&&forecast.start?forecast.start:'unknown',
      forecast?.start==='queued' && forecast.latency?.started?.insufficient_history===false &&
      Number.isSafeInteger(p50) && p50>=0 ? p50 : null,
      admission?ADMISSION_RECORD_VERSION:null, a.verdict??null, a.disposition??null,
      admission?JSON.stringify(a.reasons??[]):null, a.policy_version??null, a.policy_digest??null,
      admission?DALAN_VERSION:null, a.assignment_schema_version??null, a.evaluated_at??null,
      a.scope_diff==null?null:JSON.stringify(a.scope_diff));
  if(!info.changes) throw Object.assign(new Error('admission record already recorded for '+requestId),{code:'admission_record_exists'});
}
// Non-stored attempts never occupy the accepted job evidence key. Caller must
// already have verified local operator/home-owner authority. Keep only typed
// reason codes here, not submitted prose, credentials, or potentially sensitive paths.
export function recordNonstoredAdmission(db,requestId,draft) {
  if(!draft||!['reject','clarify','defer'].includes(draft.verdict))return;
  const codes=[...new Set((draft.reasons??[]).map(r=>r.code).filter(c=>typeof c==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(c)))].slice(0,50);
  db.prepare(`INSERT INTO submit_admission_attempts(request_id,verdict,reason_codes,policy_version,policy_digest,evaluated_at)
    VALUES(?,?,?,?,?,?)`).run(requestId,draft.verdict,JSON.stringify(codes),draft.policy_version??null,
    draft.policy_digest??null,draft.evaluated_at);
}
// Owner view is the full record; worker view omits removed paths, reasons and the policy digest.
export function readAdmissionRecord(db, requestId, {worker=false}={}) {
  const has=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='submit_admission_evidence'").get();
  const row=has?db.prepare('SELECT * FROM submit_admission_evidence WHERE request_id=?').get(requestId):null;
  if(!row||row.verdict==null||row.verdict==='unknown')
    return {record_version:ADMISSION_RECORD_VERSION,verdict:'unknown',disposition:row?.disposition??null,
      reasons:[{verdict:'unknown',code:'unknown_pre_record',field:null,
        message:'admission evidence was not recorded for this job',fix:null}],
      policy_version:null,policy_digest:null,dalan_version:null,assignment_schema_version:null,
      evaluated_at:null,scope_diff:null};
  const parse=(v,f)=>{try{return v==null?f:JSON.parse(v);}catch{return f;}};
  const scopeDiff=parse(row.scope_diff_json,null);
  if(worker) return {record_version:row.record_version??ADMISSION_RECORD_VERSION,verdict:row.verdict,
    disposition:row.disposition,evaluated_at:row.evaluated_at,
    effective_scope:scopeDiff?.effective?{scope_paths:scopeDiff.effective.scope_paths??[],output_paths:scopeDiff.effective.output_paths??[]}:null};
  return {record_version:row.record_version??ADMISSION_RECORD_VERSION,verdict:row.verdict,
    disposition:row.disposition,reasons:parse(row.reasons_json,[]),policy_version:row.policy_version,
    policy_digest:row.policy_digest,dalan_version:row.dalan_version,
    assignment_schema_version:row.assignment_schema_version,evaluated_at:row.evaluated_at,scope_diff:scopeDiff};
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
