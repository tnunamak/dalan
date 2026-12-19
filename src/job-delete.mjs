import fs from 'node:fs';
import path from 'node:path';
import { readPrivateMaterializedCandidate } from './delegated-results-store.mjs';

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

// Schema 90: the materialized candidate directory a delete must remove, recorded in the delete transaction itself. The
// stored result is blanked in that transaction, so without this row a crash between the commit and the directory removal
// left the directory with no record naming it. `candidate` keeps only the directory's identity (its path and the tree,
// base and execution digests it was sealed with), never result text. A row is 'pending' until a cleanup verified that
// identity and removed the directory, found it already gone, or refused because the path no longer holds that tree.
export function migrateDeletedCandidateCleanup(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS job_deleted_candidates(
    request_id TEXT PRIMARY KEY,
    candidate TEXT NOT NULL CHECK(json_valid(candidate)),
    state TEXT NOT NULL CHECK(state IN ('pending','complete')),
    outcome TEXT CHECK(outcome IS NULL OR outcome IN ('removed','absent','identity_changed')),
    recorded_at TEXT NOT NULL,
    completed_at TEXT,
    CHECK((state='pending')=(outcome IS NULL))
  );
  CREATE INDEX IF NOT EXISTS job_deleted_candidates_pending ON job_deleted_candidates(recorded_at,request_id) WHERE state='pending';
  CREATE INDEX IF NOT EXISTS job_deleted_candidates_path ON job_deleted_candidates(json_extract(candidate,'$.materialized_path'));`);
}

export const jobDeletion=(db,id)=>db.prepare('SELECT request_id,deleted_at FROM job_deletions WHERE request_id=?').get(id)??null;
export const deletedArtifactJob=(db,artifactId)=>db.prepare('SELECT request_id FROM job_deleted_artifacts WHERE artifact_id=?').get(artifactId)?.request_id??null;

export const deletedError=id=>Object.assign(new Error(`job ${id} was deleted by its owner; its result and artifacts are no longer available`),{code:'deleted'});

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
  // The candidate directory is named only in the result fields blanked below: record it first, in this transaction, so a
  // crash before the caller removes the directory leaves a pending record for startup and the cleanup retry.
  const candidate=readPrivateMaterializedCandidate(db,id);
  if(typeof candidate?.materialized_path==='string') {
    const {request_id,report_id,materialized_path,tree_digest,base_sha,git_tree,execution_input_sha256}=candidate;
    db.prepare(`INSERT OR IGNORE INTO job_deleted_candidates(request_id,candidate,state,recorded_at)
      VALUES(?,?,'pending',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`).run(id,
      JSON.stringify({request_id,report_id,materialized_path,tree_digest,base_sha,git_tree,execution_input_sha256:execution_input_sha256??null}));
  }
  // The JSON can contain owner-visible reason text and the private finish replay.
  db.prepare("UPDATE delegated_results SET fields='{}' WHERE request_id=?").run(id);
  // The receipts body keeps input identities, the frozen plan and check hashes; the verification leg keeps its check results.
  db.prepare("UPDATE delegated_result_receipts SET body='{}' WHERE request_id=?").run(id);
  db.prepare("UPDATE delegated_result_obligations SET receipt=NULL WHERE request_id=? AND kind='verification'").run(id);
  return artifacts.map(row=>row.id);
}

const syncDir=dir=>{ const fd=fs.openSync(dir,'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } };
const inside=(root,file)=>{ const rel=path.relative(root,file); return rel!==''&&!rel.startsWith('..')&&!path.isAbsolute(rel); };

/** Unlink tombstoned files, then fsync each directory touched and clear the tombstone paths that are gone. With `root`, a path
 *  outside it (lexically, or through a symlinked directory) is never touched and stays listed as refused. No verified root permits no cleanup. The files go after the
 *  commit, so a crash in between leaves the tombstone path for this retry. A file that cannot be removed is reported. */
export function unlinkTombstonedFiles(db,{root=null,rm=fs.rmSync,sync=syncDir,realpath=fs.realpathSync,requestId=null}={}) {
  const rows=db.prepare('SELECT artifact_id,path FROM job_deleted_artifacts WHERE path IS NOT NULL AND (? IS NULL OR request_id=?)').all(requestId,requestId);
  const result={removed:0,failed:[],refused:[]}, byDir=new Map();
  let realRoot;
  try { if(root!==null)realRoot=realpath(root); } catch { /* absent or unreadable root is not proof of custody */ }
  const clear=db.prepare('UPDATE job_deleted_artifacts SET path=NULL WHERE artifact_id=?');
  for(const row of rows) {
    const file=path.resolve(row.path), dir=path.dirname(file);
    if(!realRoot||!inside(path.resolve(root),file)) { result.refused.push(row.path); continue; }
    let parent;
    try { parent=realpath(dir); }
    catch(error) { result.failed.push({path:row.path,code:error.code??null}); continue; }
    if(!inside(realRoot,path.join(parent,path.basename(file)))) { result.refused.push(row.path); continue; }
    try { rm(file,{force:true}); }
    catch(error) { result.failed.push({path:row.path,code:error.code??null}); continue; }
    (byDir.get(dir)??byDir.set(dir,[]).get(dir)).push(row);
  }
  for(const [dir,pending] of byDir) {
    // A successful unlink or “already absent” is not durable until its
    // namespace is synced. Retain every affected tombstone on any failure.
    try { sync(dir); }
    catch(error) {
      for(const row of pending)result.failed.push({path:row.path,code:error.code??null});
      continue;
    }
    for(const row of pending) { clear.run(row.artifact_id); result.removed++; }
  }
  return result;
}

// Bind absence and its durability barrier to the verified candidate parent.
function syncCandidateAbsence(root,file,namespace) {
  const {O_RDONLY,O_DIRECTORY,O_NOFOLLOW}=namespace.constants;
  if(!Number.isInteger(O_DIRECTORY)||!Number.isInteger(O_NOFOLLOW)) return false;
  const parent=namespace.realpathSync(root);
  if(path.dirname(path.resolve(file))!==parent) return false;
  const fd=namespace.openSync(root,O_RDONLY|O_DIRECTORY|O_NOFOLLOW);
  try {
    const observed=namespace.fstatSync(fd,{bigint:true});
    const sameParent=()=>{
      const current=namespace.lstatSync(root,{bigint:true});
      return current.isDirectory()&&current.dev===observed.dev&&current.ino===observed.ino&&
        namespace.realpathSync(root)===parent;
    };
    const absent=()=>namespace.lstatSync(file,{throwIfNoEntry:false})===undefined;
    if(!observed.isDirectory()||(observed.mode&0o077n)!==0n||
      (process.getuid&&observed.uid!==BigInt(process.getuid()))||!sameParent()||!absent()) return false;
    namespace.fsyncSync(fd);
    return sameParent()&&absent();
  } finally { namespace.closeSync(fd); }
}

/** Complete pending candidate-cleanup records (schema 90). For each record the recorded identity is verified first with
 *  `recheck` (the same root and tree checks the verifier uses: an immediate, owner-private child of `root` that still holds
 *  the sealed tree), and only then is the directory removed with `remove`. A path that no longer holds that tree is never
 *  removed: the record completes as identity_changed, so no deletion is replayed from a stale path. Removed and already
 *  absent paths complete only after the same verified parent is synced. An active job or inconclusive cleanup stays pending. */
export function completeDeletedCandidates(db,{root,recheck,remove,requestId=null,skip=()=>false,stamp=()=>new Date().toISOString(),namespace=fs}) {
  const rows=db.prepare(`SELECT request_id,candidate FROM job_deleted_candidates
    WHERE state='pending' AND (? IS NULL OR request_id=?) ORDER BY recorded_at,request_id`).all(requestId,requestId);
  const complete=db.prepare("UPDATE job_deleted_candidates SET state='complete',outcome=?,completed_at=? WHERE request_id=? AND state='pending'");
  const present=file=>namespace.lstatSync(file,{throwIfNoEntry:false})!==undefined;
  const result={removed:0,absent:0,identity_changed:0,pending:[]};
  for(const row of rows) {
    let outcome=null;
    try {
      const candidate=JSON.parse(row.candidate);
      if(skip(row.request_id)) outcome=null;
      else if(typeof candidate?.materialized_path!=='string'||!path.isAbsolute(candidate.materialized_path)) outcome='identity_changed';
      else if(!present(candidate.materialized_path)) {
        if(syncCandidateAbsence(root,candidate.materialized_path,namespace)) outcome='absent';
      } else if(!recheck(root,candidate)?.ok) outcome='identity_changed';
      else if(remove(root,candidate)&&syncCandidateAbsence(root,candidate.materialized_path,namespace)) outcome='removed';
    } catch { outcome=null; }
    if(!outcome) { result.pending.push(row.request_id); continue; }
    complete.run(outcome,stamp(),row.request_id);
    result[outcome]++;
  }
  return result;
}
