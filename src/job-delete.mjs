import fs from 'node:fs';

// v3 Amendment 5 item 2 (W2a-61): the owner's deletion of a job. It removes the result and artifact bytes at once, whatever the
// retention floor or any W2 promise says, and leaves a tombstone so a later read gets the typed `deleted` refusal and never an
// empty success. A later owner revocation must call removeJobBytes: it is the one place that takes the bytes away.
export function migrateJobDeletion(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS job_deletions(request_id TEXT PRIMARY KEY, deleted_at TEXT NOT NULL, status_before TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS job_deleted_artifacts(artifact_id TEXT PRIMARY KEY, request_id TEXT NOT NULL);`);
}

export const jobDeletion=(db,id)=>db.prepare('SELECT request_id,deleted_at FROM job_deletions WHERE request_id=?').get(id)??null;
export const deletedArtifactJob=(db,artifactId)=>db.prepare('SELECT request_id FROM job_deleted_artifacts WHERE artifact_id=?').get(artifactId)?.request_id??null;

export const deletedError=id=>Object.assign(new Error(`job ${id} was deleted by its owner; its result and artifacts are gone`),{code:'deleted'});

/** Inside the caller's transaction: forget every stored result byte of the job (the report text, the artifact rows, the queued
 *  notification text) and return the artifact file paths for the caller to unlink once the transaction commits. */
export function removeJobBytesInTransaction(db,id) {
  if(!db.isTransaction)throw Object.assign(new Error('transaction_required'),{code:'transaction_required'});
  const artifacts=db.prepare('SELECT id,path FROM artifacts WHERE request_id=?').all(id);
  for(const row of artifacts)db.prepare('INSERT OR IGNORE INTO job_deleted_artifacts(artifact_id,request_id) VALUES(?,?)').run(row.id,id);
  db.prepare('DELETE FROM artifacts WHERE request_id=?').run(id);
  db.prepare("UPDATE reports SET summary='',result='',workspace_evidence=NULL WHERE request_id=?").run(id);
  db.prepare('UPDATE notifications SET body=NULL,argv=NULL WHERE request_id=?').run(id);
  // Output a worker filed after cancellation is stored here; it is result text too.
  db.prepare('DELETE FROM late_evidence WHERE request_id=?').run(id);
  return artifacts.map(row=>row.path);
}

/** The files go after the commit. A file that cannot be removed is reported; its unindexed bytes are then the orphan sweep's. */
export function unlinkJobBytes(paths,rm=fs.rmSync) {
  const failed=[];
  for(const file of paths) try { rm(file,{force:true}); } catch(error) { failed.push({path:file,code:error.code??null}); }
  return failed;
}
