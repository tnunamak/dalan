import fs from 'node:fs';
import path from 'node:path';

// v3 Amendment 5 item 2 (W2a-61): the owner's deletion of a job. It removes the result and artifact bytes at once, whatever the
// retention floor or any W2 promise says, and leaves a tombstone so a later read gets the typed `deleted` refusal and never an
// empty success. A later owner revocation must call removeJobBytes: it is the one place that takes the bytes away.
export function migrateJobDeletion(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS job_deletions(request_id TEXT PRIMARY KEY, deleted_at TEXT NOT NULL, status_before TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS job_deleted_artifacts(artifact_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, path TEXT);`);
  // path is the file still to be unlinked; NULL once it is gone. A table made before the column existed gets it here.
  if(!db.prepare('PRAGMA table_info(job_deleted_artifacts)').all().some(c=>c.name==='path'))db.exec('ALTER TABLE job_deleted_artifacts ADD COLUMN path TEXT');
  // The candidate remains immutable except for one-way erasure after a job tombstone.
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='integration_candidates'").get()) db.exec(`
    CREATE TRIGGER IF NOT EXISTS integration_candidates_only_tombstone_erase
    BEFORE UPDATE ON integration_candidates
    WHEN NOT (
      NEW.patch IS X'' AND OLD.patch IS NOT X''
      AND EXISTS (SELECT 1 FROM job_deletions WHERE request_id=OLD.request_id)
      AND NEW.candidate_id IS OLD.candidate_id AND NEW.request_id IS OLD.request_id
      AND NEW.kind IS OLD.kind AND NEW.linked_from IS OLD.linked_from
      AND NEW.patch_digest IS OLD.patch_digest AND NEW.patch_base_sha IS OLD.patch_base_sha
      AND NEW.target_sha IS OLD.target_sha AND NEW.github_repo IS OLD.github_repo
      AND NEW.created_at IS OLD.created_at
    ) BEGIN SELECT RAISE(ABORT,'integration candidates are immutable'); END;
    DROP TRIGGER IF EXISTS integration_candidates_no_update;`);
}

export const jobDeletion=(db,id)=>db.prepare('SELECT request_id,deleted_at FROM job_deletions WHERE request_id=?').get(id)??null;
export const deletedArtifactJob=(db,artifactId)=>db.prepare('SELECT request_id FROM job_deleted_artifacts WHERE artifact_id=?').get(artifactId)?.request_id??null;

export const deletedError=id=>Object.assign(new Error(`job ${id} was deleted by its owner; its result and artifacts are gone`),{code:'deleted'});

/** Inside the caller's transaction: forget every stored result byte of the job (the report text, the artifact rows, the queued
 *  notification text) and return the artifact ids; their file paths are in the tombstone for unlinkTombstonedFiles to remove once the transaction commits. */
export function removeJobBytesInTransaction(db,id) {
  if(!db.isTransaction)throw Object.assign(new Error('transaction_required'),{code:'transaction_required'});
  const artifacts=db.prepare('SELECT id,path FROM artifacts WHERE request_id=?').all(id);
  for(const row of artifacts)db.prepare('INSERT OR IGNORE INTO job_deleted_artifacts(artifact_id,request_id,path) VALUES(?,?,?)').run(row.id,id,row.path);
  db.prepare('DELETE FROM artifacts WHERE request_id=?').run(id);
  db.prepare("UPDATE reports SET summary='',result='',workspace_evidence=NULL WHERE request_id=?").run(id);
  db.prepare('UPDATE notifications SET body=NULL,argv=NULL WHERE request_id=?').run(id);
  // Output a worker filed after cancellation is stored here; it is result text too.
  db.prepare('DELETE FROM late_evidence WHERE request_id=?').run(id);
  db.prepare("UPDATE integration_candidates SET patch=X'' WHERE request_id=? AND patch IS NOT X''").run(id);
  // The JSON can contain owner-visible reason text and the private finish replay.
  db.prepare("UPDATE delegated_results SET fields='{}' WHERE request_id=?").run(id);
  // The receipts body keeps input identities, the frozen plan and check hashes; the verification leg keeps its check results.
  db.prepare("UPDATE delegated_result_receipts SET body='{}' WHERE request_id=?").run(id);
  db.prepare("UPDATE delegated_result_obligations SET receipt=NULL WHERE request_id=? AND kind='verification'").run(id);
  db.prepare('DELETE FROM delegated_verification_attempts WHERE request_id=?').run(id);
  return artifacts.map(row=>row.id);
}

const syncDir=dir=>{ const fd=fs.openSync(dir,'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } };
const inside=(root,file)=>{ const rel=path.relative(root,file); return rel!==''&&!rel.startsWith('..')&&!path.isAbsolute(rel); };

/** Unlink tombstoned files, then fsync each directory touched and clear the tombstone paths that are gone. With `root`, a path
 *  outside it (lexically, or through a symlinked directory) is never touched and stays listed as refused. The files go after the
 *  commit, so a crash in between leaves the tombstone path for this retry. A file that cannot be removed is reported. */
export function unlinkTombstonedFiles(db,{root=null,rm=fs.rmSync,sync=syncDir,ids=null}={}) {
  const rows=db.prepare('SELECT artifact_id,path FROM job_deleted_artifacts WHERE path IS NOT NULL').all().filter(r=>!ids||ids.includes(r.artifact_id));
  const realRoot=root?(()=>{ try { return fs.realpathSync(root); } catch { return path.resolve(root); } })():null;
  const result={removed:0,failed:[],refused:[]}, dirs=new Set(), done=[];
  for(const row of rows) {
    const file=path.resolve(row.path);
    if(root) {
      let parent; try { parent=fs.realpathSync(path.dirname(file)); } catch(error) { if(error.code!=='ENOENT')throw error; parent=null; }
      if(!inside(path.resolve(root),file)||parent!==null&&!inside(realRoot,path.join(parent,path.basename(file)))) { result.refused.push(row.path); continue; }
    }
    try { rm(file,{force:true}); } catch(error) { result.failed.push({path:row.path,code:error.code??null}); continue; }
    dirs.add(path.dirname(file)); done.push(row.artifact_id); result.removed++;
  }
  for(const dir of dirs) try { sync(dir); } catch(error) { if(error.code!=='ENOENT')result.failed.push({path:dir,code:error.code??null}); }
  const clear=db.prepare('UPDATE job_deleted_artifacts SET path=NULL WHERE artifact_id=?');
  for(const id of done)clear.run(id);
  return result;
}
