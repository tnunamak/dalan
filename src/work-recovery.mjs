import { createHash } from 'node:crypto';
import { artifactSecretRule, hasCredentialFieldText, hasSecretContent } from './redaction.mjs';

const prefix='CHECKPOINT v1: ';
export const isRecoveryCheckpoint=note=>typeof note==='string'&&note.startsWith(prefix);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};
const id=v=>typeof v==='string'&&/^art_[A-Za-z0-9_-]{8,128}$/.test(v);

export function migrateWorkRecovery(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS work_checkpoints(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
    worker TEXT NOT NULL, epoch INTEGER NOT NULL, operation TEXT NOT NULL, intent TEXT NOT NULL,
    summary TEXT NOT NULL, artifact_refs TEXT NOT NULL, accepted_at TEXT NOT NULL,
    UNIQUE(request_id,epoch,operation)
  );
  CREATE INDEX IF NOT EXISTS work_checkpoint_latest ON work_checkpoints(request_id,worker,seq);`);
}
function parse(note) {
  let value;
  try { value=JSON.parse(note.slice(prefix.length)); } catch { fail('invalid_work_checkpoint'); }
  if(!value||Object.keys(value).sort().join(',')!=='artifact_ids,key,summary'||
      typeof value.key!=='string'||!/^[A-Za-z0-9_-]{1,80}$/.test(value.key)||
      typeof value.summary!=='string'||!value.summary.trim()||Buffer.byteLength(value.summary)>2048||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value.summary)||
      !Array.isArray(value.artifact_ids)||value.artifact_ids.length>4||
      value.artifact_ids.some(v=>!id(v))||new Set(value.artifact_ids).size!==value.artifact_ids.length)
    fail('invalid_work_checkpoint');
  if(hasSecretContent(value.summary)||hasCredentialFieldText(value.summary)||artifactSecretRule(Buffer.from(value.summary)))
    fail('work_checkpoint_withheld');
  return value;
}
export function saveWorkCheckpoint(store,context,note) {
  const {db}=store;
  if(!db.isTransaction)fail('transaction_required');
  const {work,claimId,subject,worker,connectionId}=context;
  const claim=store.assertClaim(work,claimId,subject,worker);
  store.assertMutationConnection(work,claim,connectionId);
  if(db.prepare('SELECT status FROM assignments WHERE request_id=?').get(work)?.status!=='claimed')
    fail('work_checkpoint_not_active');
  const value=parse(note);
  const intent=digest(JSON.stringify([value.summary,value.artifact_ids]));
  const previous=db.prepare('SELECT seq,intent,accepted_at FROM work_checkpoints WHERE request_id=? AND epoch=? AND operation=?')
    .get(work,claim.epoch,value.key);
  if(previous) {
    if(previous.intent!==intent)fail('work_checkpoint_key_conflict');
    return {recorded:true,checkpoint:{sequence:previous.seq,accepted_at:previous.accepted_at,epoch:claim.epoch},duplicate:true};
  }
  const sealed=db.prepare("SELECT id,sha256,size FROM artifacts WHERE request_id=? AND id=? AND kind='upload' AND sealed=1 AND origin_claim_id=? AND origin_epoch=?");
  const artifacts=value.artifact_ids.map(ref=>{
    const found=sealed.get(work,ref,claimId,claim.epoch);
    if(!found||!/^[a-f0-9]{64}$/.test(found.sha256??'')||!Number.isSafeInteger(found.size)||found.size<0)
      fail('work_checkpoint_artifact_not_bound');
    return {artifact_id:found.id,sha256:found.sha256,size:found.size};
  });
  const accepted_at=store.stamp();
  const saved=db.prepare('INSERT INTO work_checkpoints(request_id,worker,epoch,operation,intent,summary,artifact_refs,accepted_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(work,worker,claim.epoch,value.key,intent,value.summary,JSON.stringify(artifacts),accepted_at);
  // Keep the ordinary progress log useful without duplicating private checkpoint
  // content into the unfenced legacy get projection or its notifications.
  store.progressInTransaction(work,claimId,'A continuation checkpoint was accepted.',subject,false,worker);
  return {recorded:true,checkpoint:{sequence:Number(saved.lastInsertRowid),accepted_at,epoch:claim.epoch},duplicate:false};
}

export function projectWorkRecovery(store,work,grant=null) {
  const {db}=store;
  const status=db.prepare('SELECT status FROM assignments WHERE request_id=?').get(work)?.status;
  if(status==='finished'){
    const receipt=db.prepare('SELECT receipt_id,outcome FROM reports WHERE request_id=?').get(work);
    return receipt?{kind:'completed_result',...receipt}:{kind:'completed_result_unavailable'};
  }
  if(!status||status==='cancelled')return null;
  const latest=grant?db.prepare('SELECT * FROM work_checkpoints WHERE request_id=? AND worker=? AND epoch<=? ORDER BY seq DESC LIMIT 1')
    .get(work,grant.worker,grant.epoch):null;
  const questionRows=grant?db.prepare('SELECT question_id,epoch,purpose FROM job_questions WHERE request_id=? AND worker=? AND answered_at IS NULL ORDER BY rowid DESC LIMIT 12')
    .all(work,grant.worker):[];
  const present=db.prepare('SELECT 1 FROM artifacts WHERE request_id=? AND id=? AND sealed=1 AND sha256=? AND size=?');
  const artifacts=latest?JSON.parse(latest.artifact_refs).map(a=>({...a,
    availability:present.get(work,a.artifact_id,a.sha256,a.size)?'owner_artifact_lookup_required':'retained_artifact_unavailable'})):[];
  return {kind:'open_work',claim_epoch:grant?.epoch??null,
    prior_runtime_stop:'not_observed_by_bridge_lease',
    checkpoint:latest?{summary:latest.summary,accepted_at:latest.accepted_at,epoch:latest.epoch,sequence:latest.seq,
      evidence:'worker_report_accepted',artifacts}:null,
    context_availability:!grant?'current_claim_required':latest?'checkpoint_only_no_runtime_state':'no_accepted_checkpoint',
    questions:questionRows.map(({question_id,epoch,purpose})=>({question_id,purpose,epoch,
      state:epoch===grant.epoch?'open':'requires_new_question'}))};
}
