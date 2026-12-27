// First, validated blocked-build report, kept while the same worker has a
// chance to checkpoint. No new authority, grant, or tool input is created.
import { redactOutput } from './redaction.mjs';

export const TIME_CONTINUATION_REPLY = 'The reason you gave is saved. If a blocker exists, finish blocked again with your reason; do not retry a denied action. If only time ran out, save a new checkpoint and release: the job goes on in a later turn.';

export function migrateFinishContinuations(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS finish_continuations(
    request_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
    claim_id TEXT NOT NULL, epoch INTEGER NOT NULL, worker TEXT NOT NULL,
    checkpoint_seq INTEGER NOT NULL, saved_at TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','continued')),
    continued_with_checkpoint INTEGER NOT NULL DEFAULT 0,
    report_json TEXT NOT NULL,
    PRIMARY KEY(request_id,claim_id)
  )`);
  // A release from before this table can end a job and leave its row; a finished job must not show an old reason as still open.
  const ended="request_id IN (SELECT f.request_id FROM finish_continuations f JOIN assignments a USING(request_id) WHERE a.status NOT IN ('queued','claimed'))";
  if(db.prepare(`SELECT 1 FROM finish_continuations WHERE ${ended} LIMIT 1`).get())db.exec(`DELETE FROM finish_continuations WHERE ${ended}`);
}

const checkpointSeq=(db,id)=>db.prepare('SELECT COALESCE(max(seq),0) seq FROM work_checkpoints WHERE request_id=?').get(id).seq;
export function continuationRow(db,id,claimId=null) {
  return claimId===null
    ? db.prepare('SELECT * FROM finish_continuations WHERE request_id=? ORDER BY epoch DESC LIMIT 1').get(id)
    : db.prepare('SELECT * FROM finish_continuations WHERE request_id=? AND claim_id=?').get(id,claimId);
}

export function keepFinishContinuation(db,{id,claim,at,report}) {
  if(!db.isTransaction)throw new Error('finish continuation requires a transaction');
  if(continuationRow(db,id,claim.claim_id))return false;
  const previous=continuationRow(db,id), seq=checkpointSeq(db,id);
  if(previous&&!hasDistinctCheckpoint(db,previous))return false;
  db.prepare(`INSERT INTO finish_continuations(request_id,claim_id,epoch,worker,checkpoint_seq,saved_at,state,report_json)
    VALUES(?,?,?,?,?,?,'pending',?)`).run(id,claim.claim_id,claim.epoch,claim.worker,seq,at,
    JSON.stringify(report));
  return true;
}

// The operation key and sequence are receipts, not evidence of new work.
// Compare normalized text and the actual sealed artifact content, not its new ID.
const checkpointContent=row=>JSON.stringify([
  row.summary.trim().replace(/\s+/gu,' '),
  JSON.parse(row.artifact_refs).map(a=>[a.sha256,a.size]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))
]);
function hasDistinctCheckpoint(db,row,sameEpoch=false) {
  const all=db.prepare('SELECT seq,worker,epoch,summary,artifact_refs FROM work_checkpoints WHERE request_id=? ORDER BY seq').all(row.request_id);
  const seen=new Set(all.filter(c=>c.seq<=row.checkpoint_seq).map(checkpointContent));
  return all.some(c=>c.seq>row.checkpoint_seq&&(!sameEpoch||c.worker===row.worker&&c.epoch===row.epoch)&&!seen.has(checkpointContent(c)));
}
export function continuationCheckpointNewer(db,row) {
  return hasDistinctCheckpoint(db,row,true);
}

export function continueFinish(db,row,withCheckpoint=false) {
  db.prepare("UPDATE finish_continuations SET state='continued',continued_with_checkpoint=? WHERE request_id=? AND claim_id=? AND state='pending'")
    .run(withCheckpoint?1:0,row.request_id,row.claim_id);
}
export function settlePriorFinishForGrant(db,old) {
  const row=continuationRow(db,old.request_id,old.claim_id);
  if(row?.state==='pending')continueFinish(db,row);
}

export function dropFinishContinuations(db,id) {
  db.prepare('DELETE FROM finish_continuations WHERE request_id=?').run(id);
}

// An exact owner can see the first reason as untrusted worker output. The
// ordinary redaction applies even when the owner has exact report access.
export function continuationView(db,id) {
  const row=continuationRow(db,id);
  if(!row)return null;
  const body=JSON.parse(row.report_json);
  return {state:row.state,epoch:row.epoch,at:row.saved_at,
    outcome:body.outcome,summary:redactOutput(body.summary),result:redactOutput(body.result),
    evidence:body.encodedEvidence?redactOutput(JSON.parse(body.encodedEvidence)):null,
    guidance:row.state==='continued'?'The job goes on in a later turn.':TIME_CONTINUATION_REPLY};
}
