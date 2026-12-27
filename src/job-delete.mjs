import fs from 'node:fs';
import path from 'node:path';
import { isArtifactStagingName } from './artifact-durable-write.mjs';
import { descriptorPath, holdsDirectories } from './confined-descriptor.mjs';
import { readPrivateMaterializedCandidate } from './delegated-results-store.mjs';

// v3 Amendment 5 item 2 (W2a-61): owner deletion immediately revokes access regardless of retention or W2 promises.
// Tombstones preserve typed deletion and track physical cleanup when that can be verified.
export function migrateJobDeletion(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS job_deletions(request_id TEXT PRIMARY KEY, deleted_at TEXT NOT NULL, status_before TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS job_deleted_artifacts(artifact_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, path TEXT, generation TEXT);`);
  // A legacy path without generation evidence remains a locator, never unlink authority.
  const columns=db.prepare('PRAGMA table_info(job_deleted_artifacts)').all();
  for(const name of ['path','generation']) if(!columns.some(c=>c.name===name))
    db.exec(`ALTER TABLE job_deleted_artifacts ADD COLUMN ${name} TEXT`);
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

export const deletedError=id=>Object.assign(new Error(`job ${id} was deleted by its owner; its result and artifacts are no longer accessible`),{code:'deleted'});

/** Inside the caller's transaction: forget every stored result byte of the job (the report text, the artifact rows, the queued
 *  notification text) and return the artifact ids; their file paths are in the tombstone for unlinkTombstonedFiles to remove once the transaction commits. */
export function removeJobBytesInTransaction(db,id,{root=null,io=fs}={}) {
  if(!db.isTransaction)throw Object.assign(new Error('transaction_required'),{code:'transaction_required'});
  const artifacts=db.prepare('SELECT id,path FROM artifacts WHERE request_id=?').all(id);
  const tombstone=db.prepare('INSERT OR IGNORE INTO job_deleted_artifacts(artifact_id,request_id,path,generation) VALUES(?,?,?,?)');
  for(const row of artifacts) {
    const generation=observeArtifactCleanup(root,row.id,row.path,io)?.generation??null;
    tombstone.run(row.id,id,row.path,generation);
  }
  db.prepare('DELETE FROM artifacts WHERE request_id=?').run(id);
  db.prepare("UPDATE reports SET summary='',result='',workspace_evidence=NULL WHERE request_id=?").run(id);
  db.prepare('UPDATE notifications SET body=NULL,argv=NULL WHERE request_id=?').run(id);
  // Output a worker filed after cancellation is stored here; it is result text too.
  db.prepare('DELETE FROM late_evidence WHERE request_id=?').run(id);
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='finish_continuations'").get())
    db.prepare('DELETE FROM finish_continuations WHERE request_id=?').run(id);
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
  db.prepare('DELETE FROM delegated_verification_attempts WHERE request_id=?').run(id);
  return artifacts.map(row=>row.id);
}

const held=()=>Object.assign(new Error('artifact_cleanup_identity_unverified'),{code:'artifact_cleanup_identity_unverified'});
const idPattern=/^art_[a-zA-Z0-9_-]{8,128}$/;
const objectIdentity=stat=>{
  const tuple=[stat.dev,stat.ino,stat.birthtimeNs];
  if(tuple.some(v=>typeof v!=='bigint'))throw held();
  return tuple.join(':');
};
const fileIdentity=stat=>{
  if(!stat.isFile()||stat.nlink!==1n) throw held();
  const tuple=[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs,stat.birthtimeNs];
  if(tuple.some(v=>typeof v!=='bigint'))throw held();
  return tuple.join(':');
};
function exactChild(root,id,file) {
  return typeof root==='string'&&path.isAbsolute(root)&&idPattern.test(id)&&file===path.join(root,id);
}
function lookup(io,file) {
  try { return io.lstatSync(file,{bigint:true}); }
  catch(error) { if(error.code==='ENOENT')return null; throw error; }
}
function withArtifactRoot(io,root,use) {
  // Node lacks a portable unlinkat; do not fall back to deleting a pathname
  // when a name inside the held directory cannot be verified.
  if(!holdsDirectories()||io.realpathSync(root)!==root) throw held();
  const fd=io.openSync(root,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
  try {
    const anchor=descriptorPath(fd,'',{io});
    const st=io.fstatSync(fd,{bigint:true}), identity=objectIdentity(st);
    if(!st.isDirectory()||st.uid!==BigInt(process.getuid())||(st.mode&0o077n)!==0n) throw held();
    const check=()=>{
      if(io.realpathSync(root)!==root||objectIdentity(io.lstatSync(root,{bigint:true}))!==identity||
          objectIdentity(io.lstatSync(anchor+'/.',{bigint:true}))!==identity) throw held();
    };
    check();
    return use({fd,anchor,identity,check});
  } finally { io.closeSync(fd); }
}
export function observeArtifactCleanup(root,id,file,io=fs) {
  if(!exactChild(root,id,file))return null;
  try {
    return withArtifactRoot(io,root,({anchor,identity,check})=>{
      const current=lookup(io,path.join(anchor,id));
      check();
      return {generation:JSON.stringify({root,rootIdentity:identity,fileIdentity:current?fileIdentity(current):null}),
        size:current?.size??null, modifiedNs:current?.mtimeNs??null};
    });
  } catch { return null; } // logical deletion can proceed; the path stays held for the operator
}

// A pending tombstone owns this locator until it confirms cleanup. Generic
// retention must not promote a new observation into authority for that path.
export const pendingArtifactDeletion=db=>db.prepare('SELECT 1 FROM job_deleted_artifacts WHERE path IS NOT NULL AND (artifact_id=? OR path=?) LIMIT 1');

export function retireArtifactGeneration(root,id,file,generation,io=fs) {
  if(!exactChild(root,id,file)||typeof generation!=='string') return false;
  let proof;
  try { proof=JSON.parse(generation); } catch { return false; }
  if(proof?.root!==root||!/^\d+:\d+:-?\d+$/.test(proof.rootIdentity)||
      (proof.fileIdentity!==null&&!/^\d+:\d+:\d+:-?\d+:-?\d+:-?\d+$/.test(proof.fileIdentity))) return false;
  return withArtifactRoot(io,root,({fd,anchor,identity,check})=>{
    if(identity!==proof.rootIdentity) return false;
    const target=path.join(anchor,id), current=lookup(io,target);
    if(current&&fileIdentity(current)!==proof.fileIdentity) return false;
    check();
    if(current)io.unlinkSync(target);
    io.fsyncSync(fd);
    check();
    if(lookup(io,target)) throw held();
    return true;
  });
}

// A staging name is bridge-private and has never been indexed. Its same-pass
// observation and removal share the cooperating writer lock and pinned root.
export function retireAgedArtifactStage(root,name,oldestAllowedNs,io=fs) {
  if(!isArtifactStagingName(name)||typeof oldestAllowedNs!=='bigint') return false;
  return withArtifactRoot(io,root,({fd,anchor,check})=>{
    const target=path.join(anchor,name), observed=lookup(io,target);
    if(!observed||observed.mtimeNs>oldestAllowedNs) return false;
    const generation=fileIdentity(observed);
    check();
    const current=lookup(io,target);
    if(!current||fileIdentity(current)!==generation) return false;
    io.unlinkSync(target);
    io.fsyncSync(fd);
    check();
    return true;
  });
}

/** Process only exact, durable tombstones. A missing entry is evidence only
 * under its original pinned root. The SQLite writer lock excludes cooperating
 * artifact writers until the unlink, directory sync and exact acknowledgment. */
export function unlinkTombstonedFiles(db,{root=null,io=fs,ids=null}={}) {
  const rows=db.prepare('SELECT artifact_id,path,generation FROM job_deleted_artifacts WHERE path IS NOT NULL').all().filter(r=>!ids||ids.includes(r.artifact_id));
  const result={removed:0,failed:[],refused:[]};
  const stillPending=db.prepare('SELECT 1 FROM job_deleted_artifacts WHERE artifact_id=? AND path=? AND generation=?');
  const indexed=db.prepare('SELECT 1 FROM artifacts WHERE id=? OR path=? LIMIT 1');
  const clear=db.prepare('UPDATE job_deleted_artifacts SET path=NULL WHERE artifact_id=? AND path=? AND generation=?');
  for(const row of rows) {
    try {
      if(db.isTransaction)throw held();
      db.exec('BEGIN IMMEDIATE');
      try {
        const removed=!!stillPending.get(row.artifact_id,row.path,row.generation)&&
          !indexed.get(row.artifact_id,row.path)&&retireArtifactGeneration(root,row.artifact_id,row.path,row.generation,io);
        if(removed&&clear.run(row.artifact_id,row.path,row.generation).changes!==1)throw held();
        db.exec('COMMIT');
        if(removed)result.removed++; else result.refused.push(row.path);
      } catch(error) { if(db.isTransaction)db.exec('ROLLBACK'); throw error; }
    } catch(error) { result.failed.push({path:row.path,code:error.code??null}); }
  }
  return result;
}

/** Complete pending candidate-cleanup records (schema 90). For each record the recorded identity is verified first with
 *  `recheck` (the same root and tree checks the verifier uses: an immediate, owner-private child of `root` that still holds
 *  the sealed tree), and only then is the directory removed with `remove`. A path that no longer holds that tree is never
 *  removed: the record completes as identity_changed, so no deletion is replayed from a stale path. A path already gone
 *  completes as absent while the root exists. A record whose job `skip` names (its build or check still runs), or whose
 *  removal failed, stays pending for the next start or retry. */
export function completeDeletedCandidates(db,{root,recheck,remove,requestId=null,skip=()=>false,stamp=()=>new Date().toISOString()}) {
  const rows=db.prepare(`SELECT request_id,candidate FROM job_deleted_candidates
    WHERE state='pending' AND (? IS NULL OR request_id=?) ORDER BY recorded_at,request_id`).all(requestId,requestId);
  const complete=db.prepare("UPDATE job_deleted_candidates SET state='complete',outcome=?,completed_at=? WHERE request_id=? AND state='pending'");
  const present=file=>fs.lstatSync(file,{throwIfNoEntry:false})!==undefined;
  const result={removed:0,absent:0,identity_changed:0,pending:[]};
  for(const row of rows) {
    let outcome=null;
    try {
      const candidate=JSON.parse(row.candidate);
      if(skip(row.request_id)) outcome=null;
      else if(typeof candidate?.materialized_path!=='string'||!path.isAbsolute(candidate.materialized_path)) outcome='identity_changed';
      else if(!present(candidate.materialized_path)) outcome=present(root)?'absent':null;
      else if(!recheck(root,candidate)?.ok) outcome='identity_changed';
      else if(remove(root,candidate)) outcome='removed';
    } catch { outcome=null; }
    if(!outcome) { result.pending.push(row.request_id); continue; }
    complete.run(outcome,stamp(),row.request_id);
    result[outcome]++;
  }
  return result;
}
