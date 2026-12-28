import { createHash } from 'node:crypto';
import { artifactSecretRule, hasCredentialFieldText, hasSecretContent, redactOutput } from './redaction.mjs';
import { localAttachmentPublicationRestriction } from './local-attachment-result.mjs';
import { parseDelivery } from './destinations/index.mjs';
import { attemptWork } from './same-job-attempts.mjs';

// v3 W2b-32: a session other than the one the job recorded read the work back. The job records its session as the
// delivery address resume:<harness>:<session-id>; no other identity is added. Omitted when either side is unknown.
export const NEW_SESSION_NOTICE='Opened in a new session; original session did not resume.';
export function newSessionNotice(deliveryMode,readingSessionId) {
  let recorded=null;
  try { recorded=parseDelivery(deliveryMode); } catch {}
  if(recorded?.mode!=='resume'||recorded.harness!=='claude'||typeof readingSessionId!=='string'||!readingSessionId)return null;
  return recorded.sessionId===readingSessionId?null:NEW_SESSION_NOTICE;
}

const prefix='CHECKPOINT v1: ';
export const isRecoveryCheckpoint=note=>typeof note==='string'&&note.startsWith(prefix);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};
const id=v=>typeof v==='string'&&/^art_[A-Za-z0-9_-]{8,128}$/.test(v);

export function migrateWorkRecovery(db) {
  // Clean up in the transaction ending a job or claim, including a claim-id rotation. Prune
  // rows left by older versions without forgetting the current claim's last substantive note.
  db.exec(`CREATE TABLE IF NOT EXISTS work_checkpoints(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
    worker TEXT NOT NULL, epoch INTEGER NOT NULL, operation TEXT NOT NULL, intent TEXT NOT NULL,
    summary TEXT NOT NULL, artifact_refs TEXT NOT NULL, accepted_at TEXT NOT NULL,
    UNIQUE(request_id,epoch,operation)
  );
  CREATE INDEX IF NOT EXISTS work_checkpoint_latest ON work_checkpoints(request_id,worker,seq);
  CREATE TABLE IF NOT EXISTS work_checkpoint_projections(
    request_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
    claim_id TEXT NOT NULL, epoch INTEGER NOT NULL,
    checkpoint_seq INTEGER NOT NULL REFERENCES work_checkpoints(seq) ON DELETE CASCADE,
    observed_at TEXT NOT NULL,
    PRIMARY KEY(request_id,claim_id,epoch)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS claim_progress_dedup(
    request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
    claim_id TEXT NOT NULL, note_digest TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS claim_progress_dedup_job_closed
    AFTER UPDATE OF status ON assignments
    WHEN NEW.status IN ('finished','cancelled') AND OLD.status IS NOT NEW.status
    BEGIN DELETE FROM claim_progress_dedup WHERE request_id=OLD.request_id; END;
  CREATE TRIGGER IF NOT EXISTS claim_progress_dedup_claim_ended
    AFTER UPDATE OF claim_id,state ON claims
    WHEN OLD.claim_id IS NOT NEW.claim_id OR (OLD.state='active' AND NEW.state IS NOT 'active')
    BEGIN DELETE FROM claim_progress_dedup WHERE request_id=OLD.request_id; END;
  CREATE TRIGGER IF NOT EXISTS claim_progress_dedup_claim_deleted
    AFTER DELETE ON claims
    BEGIN DELETE FROM claim_progress_dedup WHERE request_id=OLD.request_id; END;
  DELETE FROM claim_progress_dedup WHERE NOT EXISTS (
    SELECT 1 FROM assignments a JOIN claims c USING(request_id)
    WHERE a.request_id=claim_progress_dedup.request_id AND a.status='claimed'
      AND c.state='active' AND c.claim_id=claim_progress_dedup.claim_id
  );`);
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
  const job=db.prepare('SELECT status,execution FROM assignments WHERE request_id=?').get(work);
  if(job?.status!=='claimed')
    fail('work_checkpoint_not_active');
  const value=parse(note);
  const intent=digest(JSON.stringify([value.summary,value.artifact_ids]));
  const previous=db.prepare('SELECT seq,intent,accepted_at FROM work_checkpoints WHERE request_id=? AND epoch=? AND operation=?')
    .get(work,claim.epoch,value.key);
  if(previous) {
    if(previous.intent!==intent)fail('work_checkpoint_key_conflict');
    return {recorded:true,checkpoint:{sequence:previous.seq,accepted_at:previous.accepted_at,epoch:claim.epoch},duplicate:true};
  }
  // The worker knows its upload by the name it gave; the row's own id is Dalan's.
  const sealed=db.prepare("SELECT id,sha256,size FROM artifacts WHERE request_id=? AND COALESCE(client_artifact_id,id)=? AND kind='upload' AND sealed=1 AND origin_claim_id=? AND origin_epoch=?");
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
  // The insert, not the fixed public text, is evidence of a new checkpoint.
  store.progressInTransaction(work,claimId,'A continuation checkpoint was accepted.',subject,false,worker,null,{acceptedCheckpoint:true});
  // Unless the job runs here (host), the worker works on its own machine and may not touch Dalan's workspace for a long time:
  // its checkpoint shows that it has begun.
  if(job.execution!=='host') {
    store.deadlines.started(claimId,accepted_at,'worker_checkpoint');
    store.updatePickupClock(worker,accepted_at);
  }
  return {recorded:true,checkpoint:{sequence:Number(saved.lastInsertRowid),accepted_at,epoch:claim.epoch},duplicate:false};
}

// Named once so a worker and a requester see the same list of what a fresh epoch lacks.
export const missingContext=['native_conversation','tool_state','unsaved_progress'];
const priorMaxBytes=8*1024;
function priorWorkReference(store,work,grant) {
  const {db}=store;
  // A mere common worker, shared policy relationship, request string, or
  // copied brief has no disclosure authority. Only the sealed follow edge
  // under the same continuing handle is considered.
  const edge=db.prepare(`SELECT f.prior_id,a.relationship_id,p.relationship_id AS prior_relationship,
      a.target_worker,p.target_worker AS prior_worker,p.status AS prior_status,
      r.counterpart_ref,r.ended_at
    FROM job_follows f
    JOIN assignments a ON a.request_id=f.request_id
    JOIN assignments p ON p.request_id=f.prior_id
    JOIN continuing_subagent_jobs c ON c.request_id=f.request_id
    JOIN continuing_subagent_jobs d ON d.request_id=f.prior_id AND d.subagent_id=c.subagent_id
    LEFT JOIN relationships r ON r.relationship_id=a.relationship_id
    WHERE f.request_id=?`).get(work);
  if(!edge)return undefined;
  const omit=reason=>({kind:'prior_result_omitted',reason,runtime_state:'not_resumed'});
  if(!edge.relationship_id||edge.relationship_id!==edge.prior_relationship||edge.ended_at!==null||
     edge.counterpart_ref!==grant.worker||edge.target_worker!==grant.worker||edge.prior_worker!==grant.worker||
     typeof grant.connection_id!=='string'||!grant.connection_id)
    return omit('recipient_unavailable');
  // The same exact recipient can reuse a result from a selected text brief.
  // A repository snapshot still requires its own disclosure binding.
  if(localAttachmentPublicationRestriction(db,work,{includeLocalText:false}))
    return omit('unpublished_lineage_withheld');
  const receipt=db.prepare(`SELECT p.request_id,p.receipt_id,p.claim_id,p.summary,p.result,p.outcome,
      p.created_at,c.subject,c.worker,c.connection_id
    FROM reports p JOIN claims c ON c.request_id=p.request_id AND c.claim_id=p.claim_id
    WHERE p.request_id=? AND p.late=0`).get(edge.prior_id);
  if(edge.prior_status!=='finished'||!receipt||receipt.outcome!=='completed'||
     typeof receipt.summary!=='string'||typeof receipt.result!=='string'||!receipt.result.length)
    return omit('unavailable');
  if(receipt.worker!==grant.worker||receipt.subject!==grant.subject||receipt.connection_id!==grant.connection_id)
    return omit('recipient_unavailable');
  const maxGate=Buffer.byteLength(receipt.summary)+Buffer.byteLength(receipt.result);
  if(maxGate>priorMaxBytes)return omit('size_limit');
  const source={summary:receipt.summary,result:receipt.result};
  if(hasSecretContent(source)||Object.values(source).some(text=>hasCredentialFieldText(text)||
      artifactSecretRule(Buffer.from(text))||text.includes('[redacted secret]'))||
      JSON.stringify(redactOutput(source))!==JSON.stringify(source))
    return omit('redaction');
  try {
    if(!store.liveHeldClaim(work,grant.claim_id,grant.subject,grant.worker))return undefined;
    store.assertMutationConnection(work,grant,grant.connection_id);
  } catch {return undefined;}
  const hasArtifacts=attemptWork(db,edge.prior_id).rows(db.prepare('SELECT claim_id FROM artifacts WHERE request_id=? AND sealed=1').all(edge.prior_id)).length>0;
  return {kind:'prior_result_reference',request_id:receipt.request_id,receipt_id:receipt.receipt_id,
    issuer:'worker_report_accepted',...source,result_sha256:digest(source.result),summary_sha256:digest(source.summary),runtime_state:'not_resumed',
    ...(hasArtifacts?{omissions:['artifact_delivery_not_verified']}:{}),
  };
}

// v2 section 14: checkpoint_replay means an authorized newer-epoch projection
// contained the checkpoint. It is not a delivery ACK, a start or runtime resume.
// Older databases have no such observations; merely reopening them creates none.
export const CONTINUITY_LABELS=Object.freeze(['checkpoint_replay','fresh']);
export function emitContinuity(label) {
  if(label==='native_resume')fail('native_resume_unproven');
  if(!CONTINUITY_LABELS.includes(label))fail('invalid_continuity');
  return label;
}
export function continuityLabel({checkpointEpoch=null,epoch=null}={}) {
  return emitContinuity(Number.isInteger(checkpointEpoch)&&Number.isInteger(epoch)&&checkpointEpoch<epoch?'checkpoint_replay':'fresh');
}
const earlierProjection=(db,work,claim)=>db.prepare(`SELECT c.epoch FROM work_checkpoint_projections p
  JOIN work_checkpoints c ON c.seq=p.checkpoint_seq AND c.request_id=p.request_id
  WHERE p.request_id=? AND p.claim_id=? AND p.epoch=? AND c.worker=? AND c.epoch<p.epoch`)
  .get(work,claim.claim_id,claim.epoch,claim.worker)?.epoch??null;
export function workContinuity(store,work) {
  const claim=store.db.prepare('SELECT claim_id,worker,epoch FROM claims WHERE request_id=?').get(work);
  return claim?continuityLabel({checkpointEpoch:earlierProjection(store.db,work,claim),epoch:claim.epoch}):continuityLabel();
}

// The Store calls this only after rechecking the exact current grant inside
// the transaction. No runtime field, grant or checkpoint is changed.
export function recordWorkCheckpointProjection(store,work,grant,checkpoint) {
  if(!store.db.isTransaction)fail('transaction_required');
  if(!checkpoint||checkpoint.epoch>=grant.epoch)return;
  store.db.prepare(`INSERT INTO work_checkpoint_projections(request_id,claim_id,epoch,checkpoint_seq,observed_at)
    SELECT request_id,?,?,seq,? FROM work_checkpoints WHERE request_id=? AND worker=? AND seq=? AND epoch=?
    ON CONFLICT(request_id,claim_id,epoch) DO NOTHING`)
    .run(grant.claim_id,grant.epoch,store.stamp(),work,grant.worker,checkpoint.sequence,checkpoint.epoch);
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
  const predecessor=grant?priorWorkReference(store,work,grant):undefined;
  return {kind:'open_work',claim_epoch:grant?.epoch??null,...(predecessor?{predecessor}:{}),
    prior_runtime_stop:'not_observed_by_bridge_lease',
    continuity:grant?continuityLabel({checkpointEpoch:latest?.epoch<grant.epoch?latest.epoch:earlierProjection(db,work,grant),epoch:grant.epoch}):continuityLabel(),
    checkpoint:latest?{summary:latest.summary,accepted_at:latest.accepted_at,epoch:latest.epoch,sequence:latest.seq,
      evidence:'worker_report_accepted',artifacts}:null,
    runtime_state:'not_resumed',
    ...(grant?{missing_context:latest?missingContext:[...missingContext,'checkpoint']}:{}),
    context_availability:!grant?'current_claim_required':latest?'checkpoint_only_no_runtime_state':'no_accepted_checkpoint',
    questions:questionRows.map(({question_id,epoch,purpose})=>({question_id,purpose,epoch,
      state:epoch===grant.epoch?'open':'requires_new_question'}))};
}
