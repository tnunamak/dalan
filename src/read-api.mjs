import { readAdmissionAccuracy } from './admission-accuracy.mjs';
// Local operator reads. Keep SQL and storage names behind this versioned CLI interface.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { defaultPath } from './paths.mjs';
import { canonicalMetaValue, canonicalKindSql } from './objectives.mjs';
import { parseWhen } from './inbox.mjs';
import { lifecycleTypes } from './lifecycle.mjs';
import { deliveryUnknown, startReceipt } from './delivery-unknown.mjs';
import { ACCEPTED_BY_POLICY } from './consumer.mjs';
import { REPORT_NOTICE } from './terminal-safe.mjs';

export const READ_API_SCHEMA_VERSION = 1;
export const READ_API_COMMANDS = ['jobs', 'events', 'admission-accuracy'];
const jobStatuses = ['queued', 'claimed', 'checking', 'finished', 'cancelled'];
const jobSources = ['agent', 'drainer', 'fix-loop', 'unknown'];
const defaultKinds = ['build', 'fix-loop', 'review'];
const eventTypes = lifecycleTypes;
// The events whose reason can quote the worker: why it gave the job back, the last error of its tools, the names of the
// tests it skipped. A bare code has no space in it, and the owner's own words are not the worker's.
const workerReasonTypes = new Set(['abandoned', 'detach', 'revoke_grant', 'check_failed', 'check_skipped']);
const holdsWorkerReason = row => workerReasonTypes.has(row.type) && !['owner', 'operator'].includes(row.actor) && /\s/.test(row.reason ?? '');

function requireAllowed(flag, value, allowed) {
  if (value !== undefined && !allowed.includes(value)) {
    throw new Error(`invalid --${flag}; allowed values: ${allowed.join(', ')}`);
  }
}

function optionsFor(command, args) {
  const allowed = new Set(command === 'admission-accuracy' ? ['worker', 'since'] :
    ['worker', 'since', 'cursor', 'limit', ...(command === 'jobs' ? ['status', 'kind', 'source'] : ['type'])]);
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') continue;
    const match = /^--([^=]+)(?:=(.*))?$/.exec(args[i]);
    if (!match || !allowed.has(match[1])) throw new Error(`unknown ${command} option: ${args[i]}`);
    const value = match[2] ?? args[++i];
    if (!value || value.startsWith('--') || Object.hasOwn(options, match[1])) throw new Error(`--${match[1]} needs one value`);
    options[match[1]] = value;
  }
  requireAllowed('status', options.status, jobStatuses);
  requireAllowed('source', options.source === undefined ? undefined : canonicalMetaValue('source', options.source), jobSources);
  requireAllowed('type', options.type, eventTypes);
  const limit = options.limit === undefined ? 100 : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('--limit must be an integer from 1 to 1000');
  const since = options.since === undefined ? (command === 'admission-accuracy' ? parseWhen('7d') : null) : parseWhen(options.since);
  return { ...options, limit, since: since === null ? null : new Date(since).toISOString() };
}

function positionFor(cursor, command) {
  if (!cursor) return null;
  const invalid = () => new Error(`invalid ${command} cursor`);
  let value;
  try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); }
  catch { throw invalid(); }
  if (value?.command !== command || !Number.isSafeInteger(value.schema_version)) throw invalid();
  if (value.schema_version !== READ_API_SCHEMA_VERSION) {
    throw new Error(`${command} cursor schema version ${value.schema_version}; expected ${READ_API_SCHEMA_VERSION}`);
  }
  if (command === 'events' ? !Number.isSafeInteger(value.id) || value.id < 1 :
      typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at)) || typeof value.id !== 'string') throw invalid();
  return value;
}

// Report facts for cancelled jobs only, from one local read snapshot. A bridge-host
// stop is not evidence that a remote worker or external side effect has stopped.
function cancelledComputeEvidence(db) {
  const columns = table => new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => row.name));
  const checkColumns = columns('check_jobs');
  const unknown = { state: 'unverified', scope: 'bridge' };
  if (!['request_id', 'status', 'stop_verified'].every(name => checkColumns.has(name))) return () => unknown;
  const checks = db.prepare(`SELECT COUNT(*) AS total, SUM(CASE
    WHEN status IN ('completed','failed','cancelled','busy','interrupted','skipped') AND stop_verified=1 THEN 0 ELSE 1 END) AS unverified
    FROM check_jobs WHERE request_id=?`);
  const receiptColumns = columns('offer_withdraw_receipts'), assignmentColumns = columns('assignments');
  const withdrawal = ['request_id', 'owner_digest', 'receipt'].every(name => receiptColumns.has(name)) && assignmentColumns.has('owner_hash')
    ? db.prepare(`SELECT r.receipt FROM offer_withdraw_receipts r JOIN assignments a
      ON a.request_id=r.request_id AND a.owner_hash=r.owner_digest WHERE r.request_id=?`) : null;
  return row => {
    const { total, unverified } = checks.get(row.request_id);
    if (total > 0) return unverified === 0 ? { state: 'verified_stopped', scope: 'bridge_host' } : unknown;
    if (row.claimed_at !== null || row.claim_state !== null || !withdrawal) return unknown;
    let receipt;
    try { receipt = JSON.parse(withdrawal.get(row.request_id)?.receipt ?? 'null'); } catch { return unknown; }
    const offer = receipt?.offer_at_decision;
    if (receipt?.request_id === row.request_id && receipt.status === 'cancelled' && receipt.cancelled === true &&
        receipt.disposition === 'withdrawn_while_queued' && ['queued','reserved'].includes(offer?.state) &&
        offer.started_at === null && !Object.hasOwn(offer,'previous_acceptance_at')) {
      return { state: 'never_started', scope: 'bridge_assignment' };
    }
    return unknown;
  };
}

// A question that waits for its answer hands the job back to the queue, so its status alone reads as "nobody took it yet".
function openQuestion(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='question_parks'").get()) return () => null;
  const oldest = db.prepare(`SELECT p.question_id,p.parked_at AS since,q.purpose FROM question_parks p JOIN job_questions q USING(request_id,question_id)
    WHERE p.request_id=? AND p.state='parked' AND p.expires_ms>? AND q.answered_at IS NULL ORDER BY q.rowid LIMIT 1`);
  return row => {
    const question = ['queued', 'claimed'].includes(row.status) ? oldest.get(row.request_id, Date.now()) : null;
    return question ? { question_id: question.question_id, since: question.since, ...(question.purpose !== 'clarification' ? { human_only: true } : {}) } : null;
  };
}

export function readPage(file, command, options) {
  if(command === 'admission-accuracy') {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=5000; BEGIN');
      return { schema_version: READ_API_SCHEMA_VERSION, admission_accuracy:readAdmissionAccuracy(db,options) };
    } finally { db.close(); }
  }
  const position = positionFor(options.cursor, command);
  const where = [], params = [];
  const filter = (sql, value) => { if (value !== undefined && value !== null) { where.push(sql); params.push(value); } };
  let select, order;
  if (command === 'jobs') {
    filter('a.target_worker=?', options.worker);
    const projected=options.status==='finished'||options.status==='checking';
    filter(projected?'__JOB_STATUS__=?':'a.status=?', options.status);
    filter('a.created_at>=?', options.since);
    // Normalize the legacy spelling just as the existing metadata readers do.
    for (const [flag, column] of [['kind', 'task_kind'], ['source', 'source']]) {
      if (options[flag] !== undefined) {
        const value = canonicalMetaValue(column, options[flag]);
        filter(`${canonicalKindSql(`a.${column}`)}=?`, value);
      }
    }
    if (position) { where.push('(a.created_at>? OR (a.created_at=? AND a.request_id>?))'); params.push(position.at, position.at, position.id); }
    select = `SELECT a.request_id,__JOB_STATUS__ AS status,a.target_worker AS worker,a.priority,a.task_kind,a.source,a.objective_key,
      a.created_at,c.claimed_at,r.created_at AS finished_at,r.outcome,r.summary,r.result,a.payload,
      a.cancelled_at,a.valid_until,a.skipped_at,c.worker AS claim_worker,c.state AS claim_state,
      c.abandoned_at,c.last_claim_activity_at,c.acquisition_id,r.worker AS report_worker,
      __TARGET_BRANCH__ AS target_branch,
      (SELECT n.state FROM notifications n WHERE n.request_id=a.request_id AND n.kind IN ('t3','wait') AND n.body IS NULL ORDER BY n.rowid LIMIT 1) AS notice_state,
      (SELECT n.uncertain_reason FROM notifications n WHERE n.request_id=a.request_id AND n.kind IN ('t3','wait') AND n.body IS NULL ORDER BY n.rowid LIMIT 1) AS notice_uncertain_reason,
      (SELECT e.at FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='work_started' AND e.source='live' ORDER BY e.id LIMIT 1) AS work_started_at,
      (SELECT CASE WHEN d.decision='accepted' AND d.actor_kind='policy' THEN '${ACCEPTED_BY_POLICY}' ELSE d.decision END FROM decisions d WHERE d.request_id=a.request_id ORDER BY d.id DESC LIMIT 1) AS decision,
      (SELECT type FROM lifecycle_events e WHERE e.request_id=a.request_id AND
        (e.type='accepted' OR e.type='consumed' AND e.reason LIKE 'rejected%') ORDER BY e.id DESC LIMIT 1) AS legacy_decision
      FROM assignments a LEFT JOIN claims c USING(request_id) LEFT JOIN reports r USING(request_id)`;
    order = 'a.created_at,a.request_id';
  } else {
    filter('worker=?', options.worker);
    filter('at>=?', options.since);
    filter('type=?', options.type);
    filter('id>?', position?.id);
    select = 'SELECT id,request_id,claim_id,epoch,type,at,actor,source,reason,worker,scope,outcome FROM lifecycle_events';
    order = 'id';
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec(command === 'jobs' ? 'PRAGMA busy_timeout=5000; BEGIN' : 'PRAGMA busy_timeout=5000');
    // The branch the requester selected for publication, frozen at admission (M-509), or null: none named, or a database from
    // before frozen_publication existed.
    if (command === 'jobs') select = select.replace('__TARGET_BRANCH__', db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='frozen_publication'").get()
      ? "(SELECT json_extract(f.fields,'$.base_ref') FROM frozen_publication f WHERE f.request_id=a.request_id)" : 'NULL');
    // A result stays private while its owner check runs, as `dalan get` keeps it: status 'checking' and no result (W5-47-P2b).
    // A store from before owner checks has no obligation table, so nothing there is pending.
    if (command === 'jobs') {
      const hasChecks = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delegated_result_obligations'").get();
      const status = hasChecks ? "CASE WHEN a.status='finished' AND EXISTS(SELECT 1 FROM delegated_result_obligations o WHERE o.report_id=(SELECT receipt_id FROM reports WHERE request_id=a.request_id) AND o.kind='verification' AND o.state='open') THEN 'checking' ELSE a.status END" : 'a.status';
      select = select.replace('__JOB_STATUS__', status);
      for (let i=0;i<where.length;i++) where[i]=where[i].replace('__JOB_STATUS__', status);
    }
    if (command === 'jobs' && options.kind !== undefined) {
      // Unlike the other vocabularies, task_kind is open submission metadata.
      const present = db.prepare('SELECT DISTINCT task_kind FROM assignments WHERE task_kind IS NOT NULL').all();
      const recorded = new Set(present.map(row => canonicalMetaValue('task_kind', row.task_kind)));
      const canonical = canonicalMetaValue('task_kind', options.kind);
      if (!defaultKinds.includes(canonical) && !recorded.has(canonical)) {
        const additional = [...recorded].filter(kind => !defaultKinds.includes(kind)).length;
        throw new Error(`invalid --kind; allowed values: ${defaultKinds.join(', ')}${additional ? ` and ${additional} recorded kinds` : ''}`);
      }
    }
    const rows = db.prepare(`${select}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY ${order} LIMIT ?`).all(...params, options.limit + 1);
    const more = rows.length > options.limit;
    const page = rows.slice(0, options.limit);
    const last = page.at(-1);
    const next = more ? Buffer.from(JSON.stringify({ schema_version: READ_API_SCHEMA_VERSION, command,
      ...(command === 'jobs' ? { at: last.created_at, id: last.request_id } : { id: last.id }) })).toString('base64url') : null;
    const compute = command === 'jobs' && page.some(row => row.status === 'cancelled') ? cancelledComputeEvidence(db) : null;
    const asks = command === 'jobs' ? openQuestion(db) : null;
    // A result notice that could not be confirmed is listed as an unknown with its reason, never left out or read as "not delivered".
    const items = command === 'jobs' ? page.map(({ legacy_decision, notice_state, notice_uncertain_reason, work_started_at, ...row }) => ({ ...row,
      start_receipt: startReceipt(work_started_at),
      ...(deliveryUnknown(notice_state, notice_uncertain_reason) ? { result_delivery: deliveryUnknown(notice_state, notice_uncertain_reason) } : {}),
      ...(row.status === 'cancelled' ? { compute_stop_evidence: compute(row) } : {}),
      ...(waiting => waiting ? { waiting_on_answer: waiting } : {})(asks(row)),
      task_kind: canonicalMetaValue('task_kind', row.task_kind), source: canonicalMetaValue('source', row.source),
      objective_key: canonicalMetaValue('objective_key', row.objective_key), payload: JSON.parse(row.payload),
      decision: row.decision ?? (legacy_decision === 'accepted' ? 'accepted' : legacy_decision === 'consumed' ? 'not_useful' : null),
      ...(row.status === 'checking' ? { outcome: null, summary: null, result: null } : {}),
      // A report's text stays as the worker sent it; this says what it is.
      ...(row.status !== 'checking' && (row.summary ?? row.result) !== null ? { text_is: REPORT_NOTICE } : {}),
    })) : page.map(row => holdsWorkerReason(row) ? { ...row, text_is: REPORT_NOTICE } : row);
    return { schema_version: READ_API_SCHEMA_VERSION, [command]: items, next_cursor: next };
  } finally { db.close(); }
}

export function readMain(command, args, home) {
  try {
    const options = optionsFor(command, args);
    const file = defaultPath(home, '.local/share/dot-bridge/bridge.db');
    if (!fs.existsSync(file)) throw new Error(`there is no Dalan in ${home} yet, so it has no jobs to list. Set one up with: dalan service install --worker NAME. If yours is elsewhere, name its folder in DALAN_HOME`);
    const page = readPage(file, command, options);
    process.stdout.write(JSON.stringify(page) + '\n');
  } catch (error) {
    process.stderr.write(JSON.stringify({ schema_version: READ_API_SCHEMA_VERSION, error: error.message, kind: 'local' }) + '\n');
    process.exitCode = 1;
  }
}
