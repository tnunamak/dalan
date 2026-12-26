import {createHash} from 'node:crypto';
import {exactOwnerArtifact,normalizeW2Horizon,readAnchoredOwnerArchive,readVerifiedOwnerBytes} from './w2-artifact-retention.mjs';
import {parseW2SubmitConsent,assertW2SubmitReceipt} from './w2-submit-consent.mjs';
import {migrateJobDeletion} from './job-delete.mjs';
import {ORDINARY_RETENTION_DAYS} from './ordinary-retention.mjs';

// v3 W2.1: these are the current admitted modes. A receiver-actuated mode requires its own qualified admission
// issuer and runtime fence; an unqualified submit cannot mint either by naming it.
export const W2_RETURN_MODES=Object.freeze(['inbox_only','native_followed']);
// v3:379: a promised artifact missing inside its horizon is a broken recovery contract, never metadata-only success.
export const ARTIFACT_BROKEN_RECOVERY='broken_recovery_contract';
export const W2_DEFAULT_RETURN_MODE='inbox_only';
// v3 W2.2: the metadata/result-receipt floor, 30 days after terminal settlement, stated at submit. Same number as the
// ordinary-retention floor; one definition.
export const W2_DEFAULT_RETENTION_SECONDS=ORDINARY_RETENTION_DAYS*86400;
export const W2_EXPIRY_NOTICE_LEAD_MS=Object.freeze({'7d':7*86400000,'24h':86400000});

export function migrateW2ReturnJournal(db) {
  migrateJobDeletion(db); // the expiry sweep skips deleted jobs
  db.exec(`
    CREATE TABLE IF NOT EXISTS w2_return_binding(
      request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
      seconds INTEGER NOT NULL CHECK(seconds BETWEEN 1 AND 2592000),
      minimum_seconds INTEGER NOT NULL CHECK(minimum_seconds>=seconds),
      mode TEXT NOT NULL DEFAULT 'inbox_only' CHECK(mode IN ('inbox_only','native_followed')),
      explicit INTEGER NOT NULL DEFAULT 1 CHECK(explicit IN (0,1)),
      metadata_seconds INTEGER NOT NULL DEFAULT 2592000 CHECK(metadata_seconds>=2592000),
      owner_hash TEXT,
      relationship TEXT NOT NULL DEFAULT 'owner_inbox');
    CREATE TABLE IF NOT EXISTS w2_return_terminal(
      request_id TEXT PRIMARY KEY REFERENCES w2_return_binding(request_id) ON DELETE CASCADE,
      receipt_id TEXT, outcome TEXT NOT NULL, occurred_ms INTEGER NOT NULL,
      artifact_id TEXT, artifact_size INTEGER, artifact_sha256 TEXT, expires_ms INTEGER,
      CHECK((artifact_id IS NULL AND artifact_size IS NULL AND artifact_sha256 IS NULL AND expires_ms IS NULL)
        OR (artifact_id IS NOT NULL AND artifact_size IS NOT NULL AND artifact_sha256 IS NOT NULL AND expires_ms IS NOT NULL)));
  `);
  db.exec('CREATE INDEX IF NOT EXISTS w2_return_terminal_occurred ON w2_return_terminal(occurred_ms)');
  // A table created before the return record existed gains its columns here; existing rows are the opt-in ones.
  const have=new Set(db.prepare("SELECT name FROM pragma_table_info('w2_return_binding')").all().map(c=>c.name));
  if(!have.has('mode'))db.exec("ALTER TABLE w2_return_binding ADD COLUMN mode TEXT NOT NULL DEFAULT 'inbox_only' CHECK(mode IN ('inbox_only','native_followed'))");
  if(!have.has('explicit'))db.exec('ALTER TABLE w2_return_binding ADD COLUMN explicit INTEGER NOT NULL DEFAULT 1 CHECK(explicit IN (0,1))');
  // M-358: metadata floor stored apart from byte horizon; record carries owner + relationship.
  if(!have.has('metadata_seconds'))db.exec('ALTER TABLE w2_return_binding ADD COLUMN metadata_seconds INTEGER NOT NULL DEFAULT 2592000 CHECK(metadata_seconds>=2592000)');
  if(!have.has('owner_hash'))db.exec('ALTER TABLE w2_return_binding ADD COLUMN owner_hash TEXT');
  if(!have.has('relationship'))db.exec("ALTER TABLE w2_return_binding ADD COLUMN relationship TEXT NOT NULL DEFAULT 'owner_inbox'");
  // Historical rows are not evidence of a newer sealed receiver, revision or command. Do not invent these on migration.
  if(!have.has('admission_seal'))db.exec(`ALTER TABLE w2_return_binding ADD COLUMN admission_seal TEXT
    CHECK(admission_seal IS NULL OR (
      json_valid(admission_seal) AND json_extract(admission_seal,'$.version') IS 1
      AND json_extract(admission_seal,'$.work') IS request_id
      AND json_extract(admission_seal,'$.delivery.mode') IS mode))`);
  db.exec('DROP TRIGGER IF EXISTS w2_return_binding_no_update');
  db.exec(`UPDATE w2_return_binding SET owner_hash=(SELECT owner_hash FROM assignments WHERE assignments.request_id=w2_return_binding.request_id)
    WHERE owner_hash IS NULL AND EXISTS(SELECT 1 FROM assignments WHERE assignments.request_id=w2_return_binding.request_id AND assignments.owner_hash IS NOT NULL)`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS w2_return_binding_owner_fill AFTER INSERT ON w2_return_binding
    WHEN NEW.owner_hash IS NULL AND EXISTS(SELECT 1 FROM assignments WHERE request_id=NEW.request_id AND owner_hash IS NOT NULL)
    BEGIN UPDATE w2_return_binding SET owner_hash=(SELECT owner_hash FROM assignments WHERE request_id=NEW.request_id)
      WHERE request_id=NEW.request_id AND owner_hash IS NULL; END;
    CREATE TRIGGER w2_return_binding_no_update BEFORE UPDATE ON w2_return_binding
    WHEN NOT (OLD.owner_hash IS NULL AND NEW.owner_hash IS NOT NULL AND OLD.request_id=NEW.request_id
      AND OLD.seconds=NEW.seconds AND OLD.minimum_seconds=NEW.minimum_seconds AND OLD.mode=NEW.mode
      AND OLD.explicit=NEW.explicit AND OLD.metadata_seconds=NEW.metadata_seconds AND OLD.relationship=NEW.relationship
      AND OLD.admission_seal IS NEW.admission_seal)
    BEGIN SELECT RAISE(ABORT,'w2_return_binding_immutable'); END;`);
  migrateW2ReturnImmutability(db);
}

/**
 * Admission fixes the return record: an admitted job's binding and terminal rows are never edited, and are removed
 * only when the owning job (binding for the terminal row) is already gone, which is what the retention cascade does.
 * Keep this the last step of the migration so every column other builders add has been written first.
 */
export const W2_RETURN_IMMUTABLE='w2_return_binding_immutable';
function migrateW2ReturnImmutability(db) {
  for(const [table,owner,ownerKey] of [['w2_return_binding','assignments','request_id'],['w2_return_terminal','w2_return_binding','request_id']]) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
      BEGIN SELECT RAISE(ABORT,'${table==='w2_return_binding'?W2_RETURN_IMMUTABLE:'w2_return_terminal_immutable'}'); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_no_direct_delete BEFORE DELETE ON ${table}
      WHEN EXISTS(SELECT 1 FROM ${owner} WHERE ${ownerKey}=OLD.request_id)
      BEGIN SELECT RAISE(ABORT,'${table==='w2_return_binding'?W2_RETURN_IMMUTABLE:'w2_return_terminal_immutable'}'); END;`);
  }
}

const assertTransaction=db=>{if(!db.isTransaction)throw new Error('w2_transaction_required');};
const bindingFor=(db,id)=>db.prepare('SELECT seconds,minimum_seconds,mode,explicit FROM w2_return_binding WHERE request_id=?').get(id);

const epochMs=at=>Number.isSafeInteger(at)&&at>=0&&at<=8_640_000_000_000_000;
const ordinaryCancellationTime=stamp=>{
  if(typeof stamp!=='string')return null;
  const at=Date.parse(stamp);
  return epochMs(at)&&new Date(at).toISOString()===stamp?at:null;
};

/** A stored cutoff is a redundant witness of the accepted lifetime, not independent permission to disclose. */
function acceptedCutoff(occurred,binding) {
  if(!epochMs(occurred)||!Number.isSafeInteger(binding.seconds))return null;
  const {seconds,minimum_seconds:minimum}=binding;
  try {
    const selected=normalizeW2Horizon({kind:'owner-report',minimum_seconds:minimum,
      ...(seconds===minimum?{}:{accept_seconds:seconds})});
    if(selected.seconds!==seconds)return null;
    const cutoff=occurred+seconds*1000;
    return epochMs(cutoff)?cutoff:null;
  } catch {return null;}
}

function witnessedCutoff(row) {
  if(!row)return null;
  const bound=acceptedCutoff(row.occurred_ms,row);
  return bound!==null&&row.expires_ms===bound?bound:null;
}

/** The `relationship` value of a record whose job was admitted under no worker relationship (v3:62 "the original request relationship"). */
export const W2_UNBOUND_RELATIONSHIP='owner_inbox';
/** The opt-in W2 submit binds its declared horizon; the Store admission path seals the default (explicit:false). `relationship` is
 *  the validated relationship id the request was admitted under, sealed once with the rest of the record (R-072); null seals the
 *  unbound value. The inbox route is a separate fact (`inbox` in w2ReturnRecord), not this field. */
export function bindW2Return(db,id,horizon,{mode=W2_DEFAULT_RETURN_MODE,explicit=true,relationship=null,admission=null}={}) {
  if(!horizon)return;
  assertTransaction(db);
  if(!W2_RETURN_MODES.includes(mode))throw new Error('w2_return_mode_unsupported');
  if(relationship!==null&&(typeof relationship!=='string'||relationship===''))throw new Error('w2_return_relationship_invalid');
  const admittedRelationship=relationship??W2_UNBOUND_RELATIONSHIP;
  // The optional input comes only from the Store's admission transaction, never from a requester/worker body.
  const seal=admission&&{version:1,work:id,revision:admission.revision,owner_hash:admission.ownerHash,
    relationship:admittedRelationship,consumer:admission.consumer,intent_digest:admission.intent,
    command_key_digest:admission.commandKeyDigest,
    delivery:{mode,native_route:mode==='native_followed'?admission.nativeRoute:null,receiver:null},
    result:{audience:'original_owner',recovery:'owner_inbox',metadata_seconds:W2_DEFAULT_RETENTION_SECONDS,
      guaranteed_bytes:explicit?{kind:'owner-report',seconds:horizon.seconds,minimum_seconds:horizon.minimum_seconds}:null}};
  db.prepare('INSERT INTO w2_return_binding(request_id,seconds,minimum_seconds,mode,explicit,relationship,admission_seal) VALUES(?,?,?,?,?,?,?)')
    .run(id,horizon.seconds,horizon.minimum_seconds,mode,explicit?1:0,admittedRelationship,seal?JSON.stringify(seal):null);
}

/** One plain sentence for a submit receipt: nobody is woken, and the result still waits. */
export function w2ReturnStatement(record) {
  if(!record||!Number.isSafeInteger(record.retention_seconds))return null;
  const days=Math.round(record.retention_seconds/86400);
  const meta=Number.isSafeInteger(record.metadata_retention_seconds)?Math.max(30,Math.round(record.metadata_retention_seconds/86400)):30;
  return `No wake is registered by this submit; the result waits in your inbox (dalan inbox, dalan get) for at least ${days} day${days===1?'':'s'} after the job finishes; its metadata and receipt wait at least ${meta} days.`;
}

export const defaultW2Horizon=()=>({kind:'owner-report',seconds:W2_DEFAULT_RETENTION_SECONDS,minimum_seconds:W2_DEFAULT_RETENTION_SECONDS,metadata_seconds:W2_DEFAULT_RETENTION_SECONDS});

/** What a submit tells the requester about where the result waits and for how long. */
export function w2ReturnRecord(db,id) {
  const b=db.prepare(`SELECT b.seconds,b.mode,b.metadata_seconds,b.owner_hash,b.relationship,a.owner_hash AS assignment_owner_hash
    FROM w2_return_binding b LEFT JOIN assignments a ON a.request_id=b.request_id WHERE b.request_id=?`).get(id);
  return b?{mode:b.mode,retention_seconds:b.seconds,byte_retention_seconds:b.seconds,
    metadata_retention_seconds:Math.max(W2_DEFAULT_RETENTION_SECONDS,b.metadata_seconds??W2_DEFAULT_RETENTION_SECONDS),
    owner_hash:b.owner_hash??b.assignment_owner_hash??null,relationship:b.relationship??W2_UNBOUND_RELATIONSHIP,
    retention_from:'terminal_settlement',inbox:'owner_inbox'}:null;
}

export function w2ReturnIntent(identity,horizon) {
  return horizon?{assignment:identity,w2_return:{metadata_seconds:W2_DEFAULT_RETENTION_SECONDS,relationship:'owner_inbox',...horizon}}:identity;
}
/** The identity encoding before the server defaults were added to it (R-071). Used only to recognise an exact retry of a request
 *  admitted under it; nothing new is ever hashed this way. */
export const w2ReturnLegacyIntent=(identity,horizon)=>horizon?{assignment:identity,w2_return:horizon}:identity;

// The report's own pointer, for a promised archive whose bytes cannot be verified now.
const referencedArtifact=ref=>ref&&typeof ref.artifact_id==='string'&&Number.isSafeInteger(ref.size)&&ref.size>0&&
  typeof ref.sha256==='string'&&/^[0-9a-f]{64}$/.test(ref.sha256)?{id:ref.artifact_id,size:ref.size,sha256:ref.sha256}:null;

export function recordW2Lifecycle(db,id,type) {
  if((type!=='completed'&&type!=='cancelled')||!bindingFor(db,id))return;
  if(type==='cancelled') {
    const assignment=db.prepare("SELECT cancelled_at FROM assignments WHERE request_id=? AND status='cancelled'").get(id);
    const at=ordinaryCancellationTime(assignment?.cancelled_at);
    if(at===null)throw new Error('w2_missing_cancellation_stamp');
    recordW2Terminal(db,{requestId:id,receiptId:null,outcome:'cancelled',archive:null,at});
    return;
  }
  // Only the archive pointer is read: a finished report's evidence can be large, and every finish now runs this.
  const report=db.prepare(`SELECT receipt_id,outcome,CASE WHEN json_valid(workspace_evidence) THEN json_extract(workspace_evidence,'$.owner_report_artifact') END AS archive,created_at
    FROM reports WHERE request_id=? AND late=0`).get(id);
  if(!report)throw new Error('w2_missing_terminal_report');
  const archive=report.archive?JSON.parse(report.archive):null;
  recordW2Terminal(db,{requestId:id,receiptId:report.receipt_id,outcome:report.outcome,archive,at:Date.parse(report.created_at)});
}

/** The existing Store finish/cancel writer owns authority. Join its transaction; don't enqueue any delivery here. */
export function recordW2Terminal(db,{requestId,receiptId,outcome,archive,at,reader}) {
  const binding=bindingFor(db,requestId);
  if(!binding)return;
  assertTransaction(db);
  if(!epochMs(at)||typeof outcome!=='string'||!outcome||
    (outcome==='cancelled'?receiptId!==null:typeof receiptId!=='string'||!receiptId))
    throw new Error('invalid w2 terminal observation');
  const prior=db.prepare('SELECT receipt_id,outcome FROM w2_return_terminal WHERE request_id=?').get(requestId);
  if(prior) {
    if(prior.receipt_id!==receiptId||prior.outcome!==outcome)throw new Error('w2_terminal_conflict');
    return;
  }

  let row=null, expires=null;
  // A default-sealed binding covers every ordinary job. Most make no byte promise (no owner-report archive: metadata only,
  // stated as such), and a promised archive whose bytes do not verify is recorded, not thrown, so one broken file never
  // leaves an ordinary job unfinishable: the read side then reports the typed unavailable (broken recovery contract) state.
  const lenient=binding.explicit===0;
  if(outcome==='completed'&&!(lenient&&!archive)) {
    expires=acceptedCutoff(at,binding);
    if(expires===null)throw new Error('invalid w2 accepted lifetime');
    row=exactOwnerArtifact(db,requestId,archive);
    const verified=readVerifiedOwnerBytes(row,reader);
    if(!verified&&!lenient)throw new Error('w2_artifact_unavailable');
    if(!verified) {row=referencedArtifact(archive);if(!row)expires=null;}
    // This is the same transaction in which the report artifact first becomes visible. Never extend a committed
    // reference or race asynchronous unlink of an already-expired row. No shorter W2 promise shortens legacy retention.
    const minimum=new Date(expires).toISOString();
    if(verified)db.prepare(`UPDATE artifacts SET retention_until=CASE WHEN retention_until<? THEN ? ELSE retention_until END
                WHERE id=? AND request_id=?`).run(minimum,minimum,row.id,requestId);
  }
  db.prepare('INSERT INTO w2_return_terminal VALUES(?,?,?,?,?,?,?,?)')
    .run(requestId,receiptId,outcome,at,row?.id??null,row?.size??null,row?.sha256??null,expires);
}

// Both read surfaces use the same authoritative non-late report in their first SQLite snapshot.
// Only the archive pointer is read back from the evidence, never the whole (possibly large) blob.
const ORIGINAL_REPORT_WITNESS=`r.receipt_id AS original_receipt_id,r.outcome AS original_outcome,
    r.created_at AS original_created_at,
    CASE WHEN json_valid(r.workspace_evidence) THEN json_object('owner_report_artifact',json_extract(r.workspace_evidence,'$.owner_report_artifact')) ELSE r.workspace_evidence END AS original_workspace_evidence`;
const ORIGINAL_REPORT_JOIN='LEFT JOIN reports r ON r.request_id=a.request_id AND r.late=0';

const OWNER_COMMAND_WITNESS='c.key_digest,c.receipt';
const OWNER_COMMAND_JOIN='LEFT JOIN owner_submit_commands c ON c.request_id=a.request_id AND c.owner_hash=a.owner_hash';

// The original command's receipt must agree even if a retained binding and cutoff agree with each other.
// The existing private admission endpoint also requires its derived key. Older keyed admin submits
// can have a caller-selected key; their stored receipt still witnesses the original accepted lifetime.
function matchesOriginalAdmission(row,id,{requireDerivedKey=false}={}) {
  // A default binding was sealed by the admission transaction itself; there is no separate command to witness.
  if(row?.explicit===0)return true;
  if(!row||typeof row.receipt!=='string'||row.receipt.length>65_536||
    typeof row.key_digest!=='string'||!/^[0-9a-f]{64}$/u.test(row.key_digest))return false;
  try {
    const consent=parseW2SubmitConsent(id,{minimum:String(row.minimum_seconds),
      ...(row.seconds===row.minimum_seconds?{}:{shorter:String(row.seconds)})});
    if(requireDerivedKey&&row.key_digest!==createHash('sha256').update(consent.command_key).digest('hex'))return false;
    const receipt=JSON.parse(row.receipt);
    if(receipt?.duplicate!==false)return false;
    assertW2SubmitReceipt(consent,receipt,{allowLaterStates:false}); // admission proof is the original pending receipt only
    return true;
  } catch {return false;}
}


function matchesOriginalTerminal(row) {
  if(!row||!epochMs(row.occurred_ms))return false;
  if(row.outcome==='cancelled')return row.assignment_status==='cancelled'&&row.original_receipt_id===null&&
    row.receipt_id===null&&row.artifact_id===null&&ordinaryCancellationTime(row.assignment_cancelled_at)!==null;
  if(row.assignment_status!=='finished'||row.assignment_cancelled_at!==null||typeof row.receipt_id!=='string'||!row.receipt_id||
    row.original_receipt_id!==row.receipt_id||row.original_outcome!==row.outcome||
    Date.parse(row.original_created_at)!==row.occurred_ms)return false;
  if(row.outcome!=='completed')return row.artifact_id===null;
  // A journal can describe a structurally valid blob while no longer describing the original report.
  // Require the original pointer, not merely any artifact that happens to be owned by this request.
  try {
    const ref=JSON.parse(row.original_workspace_evidence)?.owner_report_artifact;
    // A default-sealed job whose report carried no archive made no byte promise: metadata only.
    if(row.artifact_id===null)return row.explicit===0&&(ref===null||ref===undefined);
    return ref?.kind==='owner-report'&&typeof row.artifact_id==='string'&&ref.artifact_id===row.artifact_id&&
      ref.size===row.artifact_size&&ref.sha256===row.artifact_sha256;
  } catch {return false;}
}

/**
 * v3 Amendment 3 item 4: no route receives a verification promise that is still open. A finished job whose owner check has
 * not settled has no terminal result yet; the check's own deadline bounds the wait. The one definition of "open" (Store's
 * verificationSettling delegates here). A database without the obligation table has no checks.
 * It goes through the job's one report: obligations are indexed by report, not by job, and an inbox asks this for every row.
 */
export function verificationOpen(db,id) {
  try {
    return !!db.prepare("SELECT 1 FROM reports r CROSS JOIN delegated_result_obligations o ON o.report_id=r.receipt_id WHERE r.request_id=? AND (o.kind='verification' AND o.state='open' OR o.kind='landing' AND o.state='unresolved') LIMIT 1").get(id);
  } catch(error) {
    if(/no such table/.test(String(error?.message)))return false;
    throw error;
  }
}

// A digest-valid open descriptor is not a current index binding. Both
// descriptor projection and byte recovery require the same stored custody.
function sameArtifactBinding(candidate,current) {
  return !!candidate&&!!current&&current.path===candidate.path&&current.claim_id===candidate.claim_id&&
    current.origin_claim_id===candidate.origin_claim_id&&current.origin_epoch===candidate.origin_epoch;
}

/** Authenticated owner read only: unchanged legacy routing, no dispatch, and no artifact bodies. */
export function readW2Return(db,id,{at,reader,now=()=>at}={}) {
  // Read the assignment status and journal presence in one SQLite snapshot. A finish between
  // separate reads would look like a missing receipt even though it committed with the terminal state.
  const row=db.prepare(`SELECT a.status AS assignment_status,a.cancelled_at AS assignment_cancelled_at,b.seconds,b.minimum_seconds,b.explicit,t.*,${ORIGINAL_REPORT_WITNESS},${OWNER_COMMAND_WITNESS}
    FROM w2_return_binding b JOIN assignments a ON a.request_id=b.request_id
    LEFT JOIN w2_return_terminal t ON t.request_id=b.request_id ${ORIGINAL_REPORT_JOIN} ${OWNER_COMMAND_JOIN}
    WHERE b.request_id=?`).get(id);
  if(!row)return null;
  const horizon={kind:'owner-report',seconds:row.seconds,minimum_seconds:row.minimum_seconds};
  // Not terminal yet: no outcome, receipt, result text or artifact until the check settles.
  if(row.assignment_status==='finished'&&verificationOpen(db,id))return {state:'verification_pending',horizon};
  if(row.request_id===null) {
    if(row.assignment_status==='finished'||row.assignment_status==='cancelled')
      return {state:'gap',reason:'terminal_journal_missing',horizon};
    return {state:'pending',horizon};
  }
  // Conflicting restore/migration evidence is neither a terminal result nor pending work.
  if(!matchesOriginalTerminal(row)||(row.outcome==='completed'&&!matchesOriginalAdmission(row,id)))
    return {state:'gap',reason:'terminal_journal_conflict',horizon};
  const cutoff=row.outcome==='completed'?witnessedCutoff(row):null;
  const usableClock=epochMs(at)&&at>=row.occurred_ms;
  const expired=cutoff!==null&&usableClock&&at>=cutoff;
  const ref=row.artifact_id===null?null:{kind:'owner-report',artifact_id:row.artifact_id,size:row.artifact_size,sha256:row.artifact_sha256};
  const candidate=cutoff!==null&&usableClock&&!expired&&ref!==null ? exactOwnerArtifact(db,id,ref):null;
  const verified=readVerifiedOwnerBytes(candidate,reader);
  // An open file can still verify after its private index has been retired or rebound.
  // Keep availability tied to the same committed reference, without exposing its path.
  const current=verified?exactOwnerArtifact(db,id,ref):null;
  const sameBinding=sameArtifactBinding(candidate,current);
  // Sample time after the last read; a backwards/unavailable clock cannot establish readiness.
  const checkedAt=verified?now():null;
  const verifiedTime=epochMs(checkedAt)&&checkedAt>=at;
  const artifact=ref===null?{state:'not_applicable'}:(expired||verifiedTime&&checkedAt>=cutoff)?{state:'expired'}:verifiedTime&&sameBinding
    ?{state:'ready',...ref,expires_at:new Date(cutoff).toISOString()}:{state:ARTIFACT_BROKEN_RECOVERY};
  // Historical cancellation journals sampled the clock later. The ordinary durable cancellation,
  // not that secondary sample, is the timestamp we can report without rewriting history.
  const occurredAt=row.outcome==='cancelled'?row.assignment_cancelled_at:new Date(row.occurred_ms).toISOString();
  return {state:'terminal',horizon,event_sequence:1,outcome:row.outcome,receipt_id:row.receipt_id,
    occurred_at:occurredAt,artifact};
}

/** Exact original-owner archive read after Store authorization; never substitute a legacy artifact or report. */
export function readW2Archive(db,id,reference,{at,reader=readAnchoredOwnerArchive,now=()=>at}={}) {
  if(!reference||!epochMs(at)||verificationOpen(db,id))return null;
  const {receiptId,artifactId,size,sha256}=reference;
  if(typeof receiptId!=='string'||typeof artifactId!=='string'||!Number.isSafeInteger(size)||size<1||
    typeof sha256!=='string'||!/^[0-9a-f]{64}$/.test(sha256))return null;
  const terminal=db.prepare(`SELECT a.status AS assignment_status,a.cancelled_at AS assignment_cancelled_at,b.seconds,b.minimum_seconds,b.explicit,t.*,${ORIGINAL_REPORT_WITNESS},${OWNER_COMMAND_WITNESS}
    FROM w2_return_terminal t JOIN w2_return_binding b ON b.request_id=t.request_id
    JOIN assignments a ON a.request_id=t.request_id AND a.status='finished' ${ORIGINAL_REPORT_JOIN} ${OWNER_COMMAND_JOIN}
    WHERE t.request_id=? AND t.receipt_id=? AND t.outcome='completed' AND t.artifact_id=? AND
      t.artifact_size=? AND t.artifact_sha256=?`).get(id,receiptId,artifactId,size,sha256);
  if(!matchesOriginalTerminal(terminal)||!matchesOriginalAdmission(terminal,id))return null;
  const cutoff=witnessedCutoff(terminal);
  if(cutoff===null||at<terminal.occurred_ms||at>=cutoff)return null;
  const ref={kind:'owner-report',artifact_id:artifactId,size,sha256};
  const candidate=exactOwnerArtifact(db,id,ref);
  const bytes=readVerifiedOwnerBytes(candidate,reader,{reportUnsupported:true});
  if(!bytes||!sameArtifactBinding(candidate,exactOwnerArtifact(db,id,ref))||verificationOpen(db,id))return null;
  const checkedAt=now();
  return epochMs(checkedAt)&&checkedAt>=at&&checkedAt<cutoff?bytes:null;
}

/** The initial owner command receipt is the admission witness, not job status, report state or retained horizon alone. */
export function readW2Admission(db,id) {
  const missing={state:'unverified'};
  const row=db.prepare(`SELECT b.seconds,b.minimum_seconds,b.explicit,${OWNER_COMMAND_WITNESS}
    FROM assignments a JOIN w2_return_binding b ON b.request_id=a.request_id ${OWNER_COMMAND_JOIN}
    WHERE a.request_id=?`).get(id);
  if(!matchesOriginalAdmission(row,id,{requireDerivedKey:true}))return missing;
  return {state:'admitted',horizon:{kind:'owner-report',seconds:row.seconds,minimum_seconds:row.minimum_seconds}};
}

/**
 * v3 W2.2: before a stored result reaches the end of its kept-until time, tell the owner once at 7 days and once at 24 hours,
 * if the consumer has not taken it in. The notice is a typed event in the job's continuing feed; it never claims delivery.
 * A sweep that first sees a result inside the last 24 hours records only the 24-hour notice. Runs inside the maintenance
 * transaction. Returns the notices appended.
 */
export function appendW2ExpiryNotices(db,nowMs,{limit=500}={}) {
  assertTransaction(db);
  if(!epochMs(nowMs))throw new Error('invalid clock');
  const rows=db.prepare(`SELECT t.request_id AS id,b.seconds,t.occurred_ms FROM w2_return_terminal t
    JOIN w2_return_binding b ON b.request_id=t.request_id JOIN assignments a ON a.request_id=t.request_id
    WHERE t.occurred_ms>? AND t.occurred_ms+b.seconds*1000>? AND t.occurred_ms+b.seconds*1000<=? AND t.outcome<>'cancelled'
      AND NOT EXISTS(SELECT 1 FROM job_deletions d WHERE d.request_id=t.request_id)
      AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=t.request_id AND c.consumer=a.consumer)
    ORDER BY t.occurred_ms+b.seconds*1000 LIMIT ?`).all(nowMs-W2_DEFAULT_RETENTION_SECONDS*1000,nowMs,nowMs+W2_EXPIRY_NOTICE_LEAD_MS['7d'],limit);
  const append=db.prepare(`INSERT OR IGNORE INTO continuing_events(request_id,claim_id,epoch,kind,at,source,reason)
    VALUES(?,NULL,NULL,'result_expiring',?,'live',?)`);
  const at=new Date(nowMs).toISOString();
  let appended=0;
  for(const row of rows) {
    const remaining=row.occurred_ms+row.seconds*1000-nowMs;
    if(remaining<=0)continue;
    const window=remaining<=W2_EXPIRY_NOTICE_LEAD_MS['24h']?'24h':remaining<=W2_EXPIRY_NOTICE_LEAD_MS['7d']?'7d':null;
    if(window&&append.run(row.id,at,window).changes===1)appended++;
  }
  return appended;
}
