import { retainW2Artifact, w2ArtifactProjection } from './w2-artifact-retention.mjs';

const fail=code=>{throw Object.assign(new Error(code),{code});};
const inTransaction=db=>{if(!db.isTransaction)fail('transaction_required');};
const job=(db,id)=>db.prepare('SELECT request_id,revision,status FROM assignments WHERE request_id=?').get(id);
const admission=(db,id)=>db.prepare('SELECT spec,revision FROM w2_return_admission WHERE request_id=?').get(id);
const terminal=(db,id)=>db.prepare('SELECT * FROM w2_return_terminal WHERE request_id=?').get(id);
export function migrateW2Return(db) {
  inTransaction(db);
  db.exec(`CREATE TABLE IF NOT EXISTS w2_return_admission (
    request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
    spec TEXT NOT NULL CHECK(json_valid(spec)),
    revision TEXT
  );
  CREATE TABLE IF NOT EXISTS w2_return_terminal (
    request_id TEXT PRIMARY KEY REFERENCES w2_return_admission(request_id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK(status IN ('finished','cancelled')),
    outcome TEXT,
    report_id TEXT,
    terminal_at INTEGER NOT NULL,
    owner_event INTEGER NOT NULL,
    artifact TEXT CHECK(artifact IS NULL OR json_valid(artifact)),
    CHECK ((status='finished' AND report_id IS NOT NULL AND outcome IS NOT NULL) OR
           (status='cancelled' AND report_id IS NULL AND outcome IS NULL AND artifact IS NULL))
  );`);
}
export function bindW2Admission(db,id,spec) {
  inTransaction(db);
  if(!spec)return;
  db.prepare('INSERT INTO w2_return_admission(request_id,spec,revision) VALUES (?,?,?)').run(id,JSON.stringify(spec),job(db,id)?.revision??null);
}
export function assertW2Replay(db,id,requested) {
  const stored=admission(db,id);
  if((stored?.spec??null)!==(requested?JSON.stringify(requested):null))fail('w2_return_intent_changed');
}
export function hasW2Return(db,id) {
  return !!admission(db,id);
}
export function recordW2Return(db,{id,status,outcome=null,reportId=null,archive=null,claimId=null,terminalAt}) {
  inTransaction(db);
  const accepted=admission(db,id);
  if(!accepted)return null;
  const old=terminal(db,id);
  if(old){
    if(old.status!==status||old.outcome!==outcome||old.report_id!==reportId)fail('w2_return_conflict');
    return {report_receipt_id:old.report_id,owner_event:old.owner_event};
  }
  const event=db.prepare('SELECT max(seq) seq FROM continuing_events WHERE request_id=? AND kind=?')
    .get(id,status==='cancelled'?'cancelled':'completed')?.seq;
  if(!Number.isSafeInteger(event)||!Number.isSafeInteger(terminalAt))fail('w2_terminal_event_missing');
  const spec=JSON.parse(accepted.spec);
  const ref=outcome==='completed'?retainW2Artifact(db,id,archive,terminalAt,spec.seconds,claimId):null;
  db.prepare('INSERT INTO w2_return_terminal(request_id,status,outcome,report_id,terminal_at,owner_event,artifact) VALUES(?,?,?,?,?,?,?)')
    .run(id,status,outcome,reportId,terminalAt,event,ref?JSON.stringify(ref):null);
  return {report_receipt_id:reportId,owner_event:event};
}

// Entry through an authenticated original-job capability only. No in-memory
// session, transport, dispatch hook, timer, or operator action is required.
export function w2Inbox(db,id,now) {
  const accepted=admission(db,id);
  if(!accepted)return null;
  const current=job(db,id);
  const policy=JSON.parse(accepted.spec);
  const end=terminal(db,id);
  if(!current)return null;
  if(!end)return {state:['queued','claimed'].includes(current.status)?'waiting':'gap',
    request_id:id,revision:accepted.revision,policy};
  const ref=end.artifact?JSON.parse(end.artifact):null;
  return {state:'snapshot',request_id:id,revision:accepted.revision,policy,status:end.status,
    outcome:end.outcome,report_receipt_id:end.report_id,terminal_at:new Date(end.terminal_at).toISOString(),
    owner_event:end.owner_event,artifact:w2ArtifactProjection(db,id,ref,now)};
}
