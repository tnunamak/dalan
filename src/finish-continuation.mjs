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
    report_json TEXT NOT NULL,
    PRIMARY KEY(request_id,claim_id)
  )`);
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
  if(previous&&seq<=previous.checkpoint_seq)return false;
  db.prepare(`INSERT INTO finish_continuations(request_id,claim_id,epoch,worker,checkpoint_seq,saved_at,state,report_json)
    VALUES(?,?,?,?,?,?,'pending',?)`).run(id,claim.claim_id,claim.epoch,claim.worker,seq,at,
    JSON.stringify(report));
  return true;
}

export function continuationCheckpointNewer(db,row) {
  return !!db.prepare('SELECT 1 FROM work_checkpoints WHERE request_id=? AND worker=? AND epoch=? AND seq>?')
    .get(row.request_id,row.worker,row.epoch,row.checkpoint_seq);
}

export function continueFinish(db,row) {
  db.prepare("UPDATE finish_continuations SET state='continued' WHERE request_id=? AND claim_id=? AND state='pending'")
    .run(row.request_id,row.claim_id);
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
