<<<<<<< HEAD
import {exactOwnerArtifact,readVerifiedOwnerBytes} from './w2-artifact-retention.mjs';
=======
import {createHash} from 'node:crypto';
import {exactOwnerArtifact,normalizeW2Horizon,readVerifiedOwnerBytes} from './w2-artifact-retention.mjs';
import {parseW2SubmitConsent,assertW2SubmitReceipt} from './w2-submit-consent.mjs';
>>>>>>> origin/main

export function migrateW2ReturnJournal(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS w2_return_binding(
      request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
      seconds INTEGER NOT NULL CHECK(seconds BETWEEN 1 AND 2592000),
      minimum_seconds INTEGER NOT NULL CHECK(minimum_seconds>=seconds));
    CREATE TABLE IF NOT EXISTS w2_return_terminal(
      request_id TEXT PRIMARY KEY REFERENCES w2_return_binding(request_id) ON DELETE CASCADE,
      receipt_id TEXT, outcome TEXT NOT NULL, occurred_ms INTEGER NOT NULL,
      artifact_id TEXT, artifact_size INTEGER, artifact_sha256 TEXT, expires_ms INTEGER,
      CHECK((artifact_id IS NULL AND artifact_size IS NULL AND artifact_sha256 IS NULL AND expires_ms IS NULL)
        OR (artifact_id IS NOT NULL AND artifact_size IS NOT NULL AND artifact_sha256 IS NOT NULL AND expires_ms IS NOT NULL)));
  `);
}

const assertTransaction=db=>{if(!db.isTransaction)throw new Error('w2_transaction_required');};
const bindingFor=(db,id)=>db.prepare('SELECT seconds,minimum_seconds FROM w2_return_binding WHERE request_id=?').get(id);

<<<<<<< HEAD
=======
const epochMs=at=>Number.isSafeInteger(at)&&at>=0&&at<=8_640_000_000_000_000;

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

>>>>>>> origin/main
export function bindW2Return(db,id,horizon) {
  if(!horizon)return;
  assertTransaction(db);
  db.prepare('INSERT INTO w2_return_binding VALUES(?,?,?)').run(id,horizon.seconds,horizon.minimum_seconds);
}

export function w2ReturnIntent(identity,horizon) {
  return horizon?{assignment:identity,w2_return:horizon}:identity;
}

export function recordW2Lifecycle(db,id,type,at) {
  if((type!=='completed'&&type!=='cancelled')||!bindingFor(db,id))return;
  if(type==='cancelled') {
    recordW2Terminal(db,{requestId:id,receiptId:null,outcome:'cancelled',archive:null,at});
    return;
  }
  const report=db.prepare('SELECT receipt_id,outcome,workspace_evidence,created_at FROM reports WHERE request_id=? AND late=0').get(id);
  if(!report)throw new Error('w2_missing_terminal_report');
  const archive=report.workspace_evidence?JSON.parse(report.workspace_evidence).owner_report_artifact:null;
  recordW2Terminal(db,{requestId:id,receiptId:report.receipt_id,outcome:report.outcome,archive,at:Date.parse(report.created_at)});
}

/** The existing Store finish/cancel writer owns authority. Join its transaction; don't enqueue any delivery here. */
export function recordW2Terminal(db,{requestId,receiptId,outcome,archive,at,reader}) {
  const binding=bindingFor(db,requestId);
  if(!binding)return;
  assertTransaction(db);
<<<<<<< HEAD
  if(!Number.isSafeInteger(at)||at<0||typeof outcome!=='string'||!outcome||
=======
  if(!epochMs(at)||typeof outcome!=='string'||!outcome||
>>>>>>> origin/main
    (outcome==='cancelled'?receiptId!==null:typeof receiptId!=='string'||!receiptId))
    throw new Error('invalid w2 terminal observation');
  const prior=db.prepare('SELECT receipt_id,outcome FROM w2_return_terminal WHERE request_id=?').get(requestId);
  if(prior) {
    if(prior.receipt_id!==receiptId||prior.outcome!==outcome)throw new Error('w2_terminal_conflict');
    return;
  }

<<<<<<< HEAD
  // A missing, oversized or unreadable archive must never undo the finish that produced it: record the terminal
  // row without an artifact and let readW2Return report it as unavailable. Any finished outcome keeps its archive.
  let row=null, expires=null;
  if(outcome!=='cancelled') {
    const found=exactOwnerArtifact(db,requestId,archive);
    if(readVerifiedOwnerBytes(found,reader)) {
      row=found;
      // This is the same transaction in which the report artifact first becomes visible. Never extend a committed
      // reference or race asynchronous unlink of an already-expired row. No shorter W2 promise shortens legacy retention.
      expires=at+binding.seconds*1000;
      const minimum=new Date(expires).toISOString();
      db.prepare(`UPDATE artifacts SET retention_until=CASE WHEN retention_until<? THEN ? ELSE retention_until END
                  WHERE id=? AND request_id=?`).run(minimum,minimum,row.id,requestId);
    }
=======
  let row=null, expires=null;
  if(outcome==='completed') {
    expires=acceptedCutoff(at,binding);
    if(expires===null)throw new Error('invalid w2 accepted lifetime');
    row=exactOwnerArtifact(db,requestId,archive);
    if(!readVerifiedOwnerBytes(row,reader))throw new Error('w2_artifact_unavailable');
    // This is the same transaction in which the report artifact first becomes visible. Never extend a committed
    // reference or race asynchronous unlink of an already-expired row. No shorter W2 promise shortens legacy retention.
    const minimum=new Date(expires).toISOString();
    db.prepare(`UPDATE artifacts SET retention_until=CASE WHEN retention_until<? THEN ? ELSE retention_until END
                WHERE id=? AND request_id=?`).run(minimum,minimum,row.id,requestId);
>>>>>>> origin/main
  }
  db.prepare('INSERT INTO w2_return_terminal VALUES(?,?,?,?,?,?,?,?)')
    .run(requestId,receiptId,outcome,at,row?.id??null,row?.size??null,row?.sha256??null,expires);
}

<<<<<<< HEAD
/** Authenticated owner read only: unchanged legacy routing, no dispatch, and no artifact bodies. */
export function readW2Return(db,id,{at,reader}={}) {
  const binding=bindingFor(db,id);
  if(!binding)return null;
  const horizon={kind:'owner-report',...binding};
  const row=db.prepare('SELECT * FROM w2_return_terminal WHERE request_id=?').get(id);
  if(!row)return {state:'pending',horizon};
  const expired=row.expires_ms!==null&&at>=row.expires_ms;
  const ref=row.artifact_id===null?null:{kind:'owner-report',artifact_id:row.artifact_id,size:row.artifact_size,sha256:row.artifact_sha256};
  const verified=!expired&&ref!==null&&readVerifiedOwnerBytes(exactOwnerArtifact(db,id,ref),reader);
  const artifact=ref===null?{state:row.outcome==='cancelled'?'not_applicable':'unavailable'}:expired?{state:'expired'}:verified
    ?{state:'ready',...ref,expires_at:new Date(row.expires_ms).toISOString()}:{state:'unavailable'};
  return {state:'terminal',horizon,event_sequence:1,outcome:row.outcome,receipt_id:row.receipt_id,
    occurred_at:new Date(row.occurred_ms).toISOString(),artifact};
}
=======
// Both read surfaces use the same authoritative non-late report in their first SQLite snapshot.
const ORIGINAL_REPORT_WITNESS=`r.receipt_id AS original_receipt_id,r.outcome AS original_outcome,
    r.created_at AS original_created_at,r.workspace_evidence AS original_workspace_evidence`;
const ORIGINAL_REPORT_JOIN='LEFT JOIN reports r ON r.request_id=a.request_id AND r.late=0';

const OWNER_COMMAND_WITNESS='c.key_digest,c.receipt';
const OWNER_COMMAND_JOIN='LEFT JOIN owner_submit_commands c ON c.request_id=a.request_id AND c.owner_hash=a.owner_hash';

// The original command's receipt must agree even if a retained binding and cutoff agree with each other.
// The existing private admission endpoint also requires its derived key. Older keyed admin submits
// can have a caller-selected key; their stored receipt still witnesses the original accepted lifetime.
function matchesOriginalAdmission(row,id,{requireDerivedKey=false}={}) {
  if(!row||typeof row.receipt!=='string'||row.receipt.length>65_536||
    typeof row.key_digest!=='string'||!/^[0-9a-f]{64}$/u.test(row.key_digest))return false;
  try {
    const consent=parseW2SubmitConsent(id,{minimum:String(row.minimum_seconds),
      ...(row.seconds===row.minimum_seconds?{}:{shorter:String(row.seconds)})});
    if(requireDerivedKey&&row.key_digest!==createHash('sha256').update(consent.command_key).digest('hex'))return false;
    const receipt=JSON.parse(row.receipt);
    if(receipt?.duplicate!==false)return false;
    assertW2SubmitReceipt(consent,receipt);
    return true;
  } catch {return false;}
}


function matchesOriginalTerminal(row) {
  if(!row||!epochMs(row.occurred_ms))return false;
  if(row.outcome==='cancelled')return row.assignment_status==='cancelled'&&row.original_receipt_id===null&&
    row.receipt_id===null&&row.artifact_id===null;
  if(row.assignment_status!=='finished'||typeof row.receipt_id!=='string'||!row.receipt_id||
    row.original_receipt_id!==row.receipt_id||row.original_outcome!==row.outcome||
    Date.parse(row.original_created_at)!==row.occurred_ms)return false;
  if(row.outcome!=='completed')return row.artifact_id===null;
  // A journal can describe a structurally valid blob while no longer describing the original report.
  // Require the original pointer, not merely any artifact that happens to be owned by this request.
  try {
    const ref=JSON.parse(row.original_workspace_evidence)?.owner_report_artifact;
    return ref?.kind==='owner-report'&&typeof row.artifact_id==='string'&&ref.artifact_id===row.artifact_id&&
      ref.size===row.artifact_size&&ref.sha256===row.artifact_sha256;
  } catch {return false;}
}

/** Authenticated owner read only: unchanged legacy routing, no dispatch, and no artifact bodies. */
export function readW2Return(db,id,{at,reader}={}) {
  // Read the assignment status and journal presence in one SQLite snapshot. A finish between
  // separate reads would look like a missing receipt even though it committed with the terminal state.
  const row=db.prepare(`SELECT a.status AS assignment_status,b.seconds,b.minimum_seconds,t.*,${ORIGINAL_REPORT_WITNESS},${OWNER_COMMAND_WITNESS}
    FROM w2_return_binding b JOIN assignments a ON a.request_id=b.request_id
    LEFT JOIN w2_return_terminal t ON t.request_id=b.request_id ${ORIGINAL_REPORT_JOIN} ${OWNER_COMMAND_JOIN}
    WHERE b.request_id=?`).get(id);
  if(!row)return null;
  const horizon={kind:'owner-report',seconds:row.seconds,minimum_seconds:row.minimum_seconds};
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
  const verified=cutoff!==null&&usableClock&&!expired&&ref!==null&&
    readVerifiedOwnerBytes(exactOwnerArtifact(db,id,ref),reader);
  const artifact=ref===null?{state:'not_applicable'}:expired?{state:'expired'}:verified
    ?{state:'ready',...ref,expires_at:new Date(cutoff).toISOString()}:{state:'unavailable'};
  return {state:'terminal',horizon,event_sequence:1,outcome:row.outcome,receipt_id:row.receipt_id,
    occurred_at:new Date(row.occurred_ms).toISOString(),artifact};
}

/** Exact original-owner archive read after Store authorization; never substitute a legacy artifact or report. */
export function readW2Archive(db,id,reference,{at,reader,now=()=>at}={}) {
  if(!reference||!epochMs(at))return null;
  const {receiptId,artifactId,size,sha256}=reference;
  if(typeof receiptId!=='string'||typeof artifactId!=='string'||!Number.isSafeInteger(size)||size<1||
    typeof sha256!=='string'||!/^[0-9a-f]{64}$/.test(sha256))return null;
  const terminal=db.prepare(`SELECT a.status AS assignment_status,b.seconds,b.minimum_seconds,t.*,${ORIGINAL_REPORT_WITNESS},${OWNER_COMMAND_WITNESS}
    FROM w2_return_terminal t JOIN w2_return_binding b ON b.request_id=t.request_id
    JOIN assignments a ON a.request_id=t.request_id AND a.status='finished' ${ORIGINAL_REPORT_JOIN} ${OWNER_COMMAND_JOIN}
    WHERE t.request_id=? AND t.receipt_id=? AND t.outcome='completed' AND t.artifact_id=? AND
      t.artifact_size=? AND t.artifact_sha256=?`).get(id,receiptId,artifactId,size,sha256);
  if(!matchesOriginalTerminal(terminal)||!matchesOriginalAdmission(terminal,id))return null;
  const cutoff=witnessedCutoff(terminal);
  if(cutoff===null||at<terminal.occurred_ms||at>=cutoff)return null;
  const bytes=readVerifiedOwnerBytes(exactOwnerArtifact(db,id,{kind:'owner-report',artifact_id:artifactId,size,sha256}),reader);
  if(!bytes)return null;
  const checkedAt=now();
  return epochMs(checkedAt)&&checkedAt>=at&&checkedAt<cutoff?bytes:null;
}

/** The initial owner command receipt is the admission witness, not job status, report state or retained horizon alone. */
export function readW2Admission(db,id) {
  const missing={state:'unverified'};
  const row=db.prepare(`SELECT b.seconds,b.minimum_seconds,${OWNER_COMMAND_WITNESS}
    FROM assignments a JOIN w2_return_binding b ON b.request_id=a.request_id ${OWNER_COMMAND_JOIN}
    WHERE a.request_id=?`).get(id);
  if(!matchesOriginalAdmission(row,id,{requireDerivedKey:true}))return missing;
  return {state:'admitted',horizon:{kind:'owner-report',seconds:row.seconds,minimum_seconds:row.minimum_seconds}};
}
>>>>>>> origin/main
