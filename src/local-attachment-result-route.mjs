import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { gitEnv } from './git-env.mjs';
import { canonicalJson } from '../packages/job-core/protocol/canonical.mjs';
import { makeLocalAttachmentResultConsumer } from './local-attachment-result.mjs';
import { verifyLocalAttachmentResult } from './local-attachment-owner-verify.mjs';

// The bridge-built result path for work bound to a sealed local attachment (v2 §15.3 D4/D7, D3/D15; §15.4).
// The worker never states its own envelope: the bridge diffs the workspace against the input commit, seals that delta,
// reconstructs input and output trees in a private index over its own mirror, and records one finish receipt.

// Symbol keys never survive JSON, so neither a request body nor stored evidence can supply an envelope.
export const LOCAL_ATTACHMENT_ENVELOPE=Symbol('local-attachment-envelope');
// One finish receipt per work (the receipt table is keyed by work and kind). Its intent binds claim and epoch.
export const LOCAL_ATTACHMENT_FINISH_KEY='bridge-finish';
// The owner's accept key when the caller names none. A retry with the same key returns the settled receipt.
export const LOCAL_ATTACHMENT_ACCEPT_KEY='owner-accept';
// Omission reasons from captureLocalAttachment that mean "Dalan cannot carry this kind of file", as opposed to policy withholding.
export const LOCAL_ATTACHMENT_UNSUPPORTED_REASONS=Object.freeze(['unsupported_base_entry','unsupported_path','unsupported_file',
  'symbolic_path','non_text','file_too_large']);

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};
const oid=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const maxBytes=4*1024*1024;
const env={...gitEnv(),GIT_TERMINAL_PROMPT:'0'};
function git(cwd,args,{input,override=env,code='attachment_reconstruction_failed'}={}) {
  const r=spawnSync('git',args,{cwd,env:override,input,maxBuffer:16*1024*1024,timeout:15000});
  if(r.status!==0) fail(code);
  return r.stdout;
}
const text=bytes=>bytes.toString('utf8').trim();

export function migrateLocalAttachmentVerifications(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS local_attachment_verifications(
    verification_id TEXT PRIMARY KEY, work TEXT NOT NULL, binding_sha256 TEXT NOT NULL, result_sha256 TEXT NOT NULL,
    input_tree TEXT NOT NULL, output_tree TEXT NOT NULL, verified_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS local_attachment_verifications_work ON local_attachment_verifications(work);`);
}

// authority.verifyOwnerResult adapter: true only for a stored bridge verification of exactly these identities.
export function localAttachmentVerificationMatches(db,{work,verification_id,binding_sha256,input_tree,output_tree,result_sha256}) {
  const row=db.prepare('SELECT * FROM local_attachment_verifications WHERE verification_id=?').get(verification_id);
  return !!row&&row.work===work&&row.binding_sha256===binding_sha256&&row.input_tree===input_tree&&
    row.output_tree===output_tree&&row.result_sha256===result_sha256;
}

// published_tree + sealed patch -> input tree; + delta -> output tree. A private index and object store
// borrow the mirror's objects read-only; nothing is written to the mirror or to any worktree.
export function reconstructAttachmentTrees({repoDir,publishedTree,patch,delta}) {
  if(!oid.test(publishedTree??'')||!Buffer.isBuffer(patch)||!Buffer.isBuffer(delta)||patch.length>maxBytes||delta.length>maxBytes)
    fail('attachment_reconstruction_failed');
  const objects=text(git(repoDir,['rev-parse','--path-format=absolute','--git-path','objects']));
  const format=text(git(repoDir,['rev-parse','--show-object-format']));
  const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-attachment-trees-'));
  try {
    git(scratch,['init','--quiet','--bare','--object-format='+format,'repo']);
    const override={...env,GIT_ALTERNATE_OBJECT_DIRECTORIES:JSON.stringify(objects),GIT_INDEX_FILE:path.join(scratch,'index')};
    const p=(args,input,code)=>git(scratch,['--git-dir='+path.join(scratch,'repo'),...args],{input,override,code});
    p(['read-tree',publishedTree],undefined,'attachment_published_tree_mismatch');
    if(patch.length) p(['apply','--cached','--whitespace=nowarn','-'],patch,'attachment_result_basis_mismatch');
    const input_tree=text(p(['write-tree']));
    if(delta.length) p(['apply','--cached','--whitespace=nowarn','-'],delta,'attachment_result_basis_mismatch');
    return {input_tree,output_tree:text(p(['write-tree']))};
  } finally {fs.rmSync(scratch,{recursive:true,force:true});}
}

// A disposable checkout over the mirror's objects, for verifyLocalAttachmentResult. HEAD is the published base.
function disposableCheckout(repoDir,publishedBase) {
  const objects=text(git(repoDir,['rev-parse','--path-format=absolute','--git-path','objects']));
  const format=text(git(repoDir,['rev-parse','--show-object-format']));
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-attachment-verify-')));
  git(dir,['init','--quiet','--object-format='+format]);
  fs.writeFileSync(path.join(dir,'.git','objects','info','alternates'),objects+'\n');
  git(dir,['update-ref','--no-deref','HEAD',publishedBase],{code:'attachment_published_tree_mismatch'});
  return dir;
}

const verifyCodes={attachment_input_expired:'attachment_expired',attachment_result_binding_mismatch:'attachment_result_basis_mismatch',
  attachment_input_tree_mismatch:'attachment_result_basis_mismatch',attachment_output_tree_mismatch:'attachment_result_basis_mismatch',
  attachment_patch_digest_mismatch:'attachment_result_basis_mismatch',attachment_manifest_entries_mismatch:'attachment_result_basis_mismatch',
  attachment_verification_git_failed:'attachment_published_tree_mismatch'};

// db: the Store's database. authority: the route's localAttachmentAuthority (its verifyOwnerResult must be
// localAttachmentVerificationMatches over this db). mirrorFor(work): the bridge's own mirror path for that work.
// readManifest(work): the stored frozen manifest {manifest, manifest_sha256} or null. recipientFor({work,claim_id,epoch}):
// the route's authenticated destination for the live claim (never a request field).
// ownerCapability(work): the capability the authority accepts for an owner request already authenticated for that work.
export function createLocalAttachmentResults({db,authority,now,mirrorFor,readManifest,recipientFor,ownerCapability}) {
  if(!authority||[now,mirrorFor,readManifest,recipientFor,ownerCapability].some(f=>typeof f!=='function')) fail('attachment_result_adapters_required');
  const bound=work=>{
    const r=db.prepare('SELECT * FROM local_attachment_bindings WHERE work=?').get(work);
    return r?{row:r,binding:JSON.parse(r.binding)}:null;
  };
  const artifact=(work,id,kind)=>db.prepare('SELECT * FROM artifacts WHERE id=? AND request_id=? AND kind=? AND sealed=1').get(id,work,kind);
  const bytesOf=(row,expected)=>{
    if(!row) fail('attachment_artifact_mismatch');
    const data=fs.readFileSync(row.path);
    if(data.length>maxBytes||sha(data)!==expected||row.sha256!==expected) fail('attachment_artifact_mismatch');
    return data;
  };
  const sealedInput=({binding})=>bytesOf(artifact(binding.work,binding.artifact_id,'local_attachment'),binding.patch_sha256);
  const consumer=makeLocalAttachmentResultConsumer({db,authority,
    lookupSealedOutput:({work,id})=>{
      const row=artifact(work,id,'patch');
      return row?{work:row.request_id,id:row.id,sha256:row.sha256,origin_claim:row.origin_claim_id,origin_epoch:row.origin_epoch,sealed:row.sealed===1}:null;
    },
    readVerifiedReceipt:({work,id})=>db.prepare('SELECT * FROM local_attachment_verifications WHERE verification_id=? AND work=?').get(id,work)??null});

  // Called by the workspace snapshot, inside the finish transaction, after the delta artifact is sealed.
  function envelope({work,repoDir,delta}) {
    const b=bound(work);
    if(!b) fail('attachment_result_without_binding');
    const trees=reconstructAttachmentTrees({repoDir,publishedTree:b.binding.published_tree,patch:sealedInput(b),
      delta:bytesOf(artifact(work,delta.artifact_id,'patch'),delta.sha256)});
    if(trees.input_tree!==b.binding.input_tree) fail('attachment_result_basis_mismatch');
    return {binding_sha256:b.row.identity,delta_artifact_id:delta.artifact_id,delta_sha256:delta.sha256,
      input_tree:trees.input_tree,output_tree:trees.output_tree};
  }
  // Stores the finish receipt (historical only at or after expiry or after revocation) and returns the report fields.
  function finish({work,claim_id,epoch,recipient},env) {
    const reply=consumer.finish({work,claim_id,epoch,recipient,key:LOCAL_ATTACHMENT_FINISH_KEY},env);
    return {binding_sha256:env.binding_sha256,input_tree:env.input_tree,output_tree:env.output_tree,
      delta_artifact_id:env.delta_artifact_id,delta_sha256:env.delta_sha256,result_sha256:reply.result_sha256,authoritative:reply.authoritative};
  }
  // The owner's check: rebuild both trees from the bridge's own mirror and the sealed bytes, then store a receipt.
  // Runs outside a transaction (git work); the caller then records it with recordVerification in one.
  function verify({work,evidence}) {
    const b=bound(work);
    if(!b) fail('attachment_result_without_binding');
    if(b.row.revoked_at!==null) fail('attachment_revoked');
    if(now()>=b.binding.expires_at) fail('attachment_expired');
    const finished=b.row.finished&&JSON.parse(b.row.finished);
    const result=evidence?.local_attachment;
    if(!finished||!result||result.binding_sha256!==b.row.identity||result.output_tree!==finished.output_tree||
       result.input_tree!==finished.input_tree) fail('attachment_result_unverified');
    const env={binding_sha256:result.binding_sha256,delta_artifact_id:result.delta_artifact_id,delta_sha256:result.delta_sha256,
      input_tree:result.input_tree,output_tree:result.output_tree};
    if(sha(Buffer.from(canonicalJson(env)))!==finished.result_sha256) fail('attachment_result_basis_mismatch');
    const stored=readManifest(work);
    if(!stored||stored.manifest_sha256!==b.binding.manifest_sha256) fail('attachment_result_basis_mismatch');
    const delta=bytesOf(artifact(work,env.delta_artifact_id,'patch'),env.delta_sha256);
    const repoDir=mirrorFor(work), checkout=disposableCheckout(repoDir,b.binding.published_base);
    try {
      verifyLocalAttachmentResult({checkout,repo:b.binding.repo,manifest:stored.manifest,manifestSha256:b.binding.manifest_sha256,
        sealedPatch:sealedInput(b),expectedInputTree:b.binding.input_tree,outputDelta:delta,deltaBase:b.binding.input_tree,
        expectedOutputTree:finished.output_tree,expiresAtMs:b.binding.expires_at,now});
    } catch(error) {
      if(verifyCodes[error.code]) fail(verifyCodes[error.code]);
      throw error;
    } finally {fs.rmSync(checkout,{recursive:true,force:true});}
    return {work,binding_sha256:b.row.identity,result_sha256:finished.result_sha256,input_tree:b.binding.input_tree,output_tree:finished.output_tree};
  }
  // Same identities give the same verification_id, so accept keys stay stable across re-verification.
  function recordVerification(proof) {
    if(!db.isTransaction) fail('transaction_required');
    const b=bound(proof.work);
    // Revocation or a new finish may have committed while git ran.
    if(!b||b.row.identity!==proof.binding_sha256) fail('attachment_result_unverified');
    if(b.row.revoked_at!==null) fail('attachment_revoked');
    const t=now();
    if(t>=b.binding.expires_at) fail('attachment_expired');
    const finished=b.row.finished&&JSON.parse(b.row.finished);
    if(finished?.result_sha256!==proof.result_sha256) fail('attachment_result_unverified');
    const verification_id='ver_'+sha(canonicalJson({work:proof.work,binding_sha256:proof.binding_sha256,result_sha256:proof.result_sha256,
      input_tree:proof.input_tree,output_tree:proof.output_tree})).slice(0,40);
    db.prepare('INSERT OR IGNORE INTO local_attachment_verifications(verification_id,work,binding_sha256,result_sha256,input_tree,output_tree,verified_at) VALUES(?,?,?,?,?,?,?)')
      .run(verification_id,proof.work,proof.binding_sha256,proof.result_sha256,proof.input_tree,proof.output_tree,t);
    return {...db.prepare('SELECT * FROM local_attachment_verifications WHERE verification_id=?').get(verification_id),verified:true};
  }
  // The owner's accept. Without a verification the authority refuses (attachment_result_unverified).
  function accept({work,capability,key=LOCAL_ATTACHMENT_ACCEPT_KEY}) {
    if(!db.isTransaction) fail('transaction_required');
    if(!bound(work)) fail('attachment_result_without_binding');
    const latest=db.prepare('SELECT verification_id FROM local_attachment_verifications WHERE work=? ORDER BY verified_at DESC,rowid DESC LIMIT 1').get(work);
    // Every settled accept names a verification, and verification ids are stable, so a same-key retry finds the same intent.
    if(!latest) {authority.assertOwner(work,capability);fail('attachment_result_unverified');}
    return consumer.accept({work,capability,key},latest.verification_id);
  }
  // What a local apply needs, owner-only and only until expiry: the frozen manifest, the sealed input and the delta.
  function applyMaterial({work,capability,evidence}) {
    const b=bound(work);
    if(!b) fail('attachment_result_without_binding');
    const opened=authority.reopen({work,capability,includeBytes:true});
    if(!opened.bytes) fail('attachment_expired');
    const result=evidence?.local_attachment, stored=readManifest(work);
    if(!result||!stored) fail('attachment_result_unverified');
    return {work,repo:b.binding.repo,manifest:stored.manifest,manifest_sha256:stored.manifest_sha256,expires_at:b.binding.expires_at,
      input_tree:b.binding.input_tree,output_tree:result.output_tree,
      sealed_patch_base64:opened.bytes.toString('base64'),
      delta_base64:bytesOf(artifact(work,result.delta_artifact_id,'patch'),result.delta_sha256).toString('base64')};
  }
  return {envelope,finish,verify,recordVerification,accept,applyMaterial,recipientFor,ownerCapability};
}

// The production wiring over the input route (src/local-attachment-route.mjs). The route's authority must have been
// built with verifyOwnerResult = localAttachmentVerificationMatches over the same database.
export function localAttachmentResultsForRoute({store,route,mirrorFor}) {
  return createLocalAttachmentResults({db:store.db,authority:route.authority,now:()=>store.nowMs(),mirrorFor,
    readManifest:route.manifestFor,recipientFor:route.authenticatedDestination,ownerCapability:route.ownerCapability});
}

// Owner accept or apply of a bound job is recorded only after a settled verified acceptance.
export function hasSettledLocalAttachmentAcceptance(db,work) {
  return !!db.prepare("SELECT 1 FROM local_attachment_receipts WHERE work=? AND kind='accept'").get(work);
}

// Rollout counters (v2 §15.4): counted from durable rows, never inferred from a finished job.
export function localAttachmentCounters(db) {
  const has=name=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const n=(sql,...args)=>db.prepare(sql).get(...args)?.n??0;
  const out={selected:0,omitted:0,unsupported:0,refused:0,served:0,verified:0,accepted:0,used:0};
  if(has('local_attachment_manifests')) {
    const unsupported=LOCAL_ATTACHMENT_UNSUPPORTED_REASONS.map(()=>'?').join(',');
    out.selected=n("SELECT coalesce(sum(json_array_length(manifest_json,'$.entries')),0) n FROM local_attachment_manifests");
    out.unsupported=n(`SELECT count(*) n FROM local_attachment_manifests m, json_each(m.manifest_json,'$.omissions') o
      WHERE json_extract(o.value,'$.reason') IN (${unsupported})`,...LOCAL_ATTACHMENT_UNSUPPORTED_REASONS);
    out.omitted=n("SELECT count(*) n FROM local_attachment_manifests m, json_each(m.manifest_json,'$.omissions') o")-out.unsupported;
  }
  if(has('local_attachment_refusals')) out.refused=n('SELECT count(*) n FROM local_attachment_refusals');
  if(has('local_attachment_bindings')) out.served=n('SELECT count(*) n FROM local_attachment_bindings WHERE first_served_at IS NOT NULL');
  if(has('local_attachment_verifications')) out.verified=n('SELECT count(DISTINCT work) n FROM local_attachment_verifications');
  if(has('local_attachment_receipts')) {
    out.accepted=n("SELECT count(*) n FROM local_attachment_receipts WHERE kind='accept'");
    out.used=n(`SELECT count(*) n FROM local_attachment_bindings b WHERE EXISTS(SELECT 1 FROM local_attachment_receipts r WHERE r.work=b.work AND r.kind='accept')
      OR EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=b.work AND d.decision='applied' AND d.actor='owner')`);
  }
  return out;
}

// The frozen manifest the send stored beside the binding (local_attachment_manifests, created by the send path).
export function readLocalAttachmentManifest(db,work) {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_attachment_manifests'").get()) return null;
  const row=db.prepare('SELECT manifest_json,manifest_sha256 FROM local_attachment_manifests WHERE work=?').get(work);
  return row?{manifest:JSON.parse(row.manifest_json),manifest_sha256:row.manifest_sha256}:null;
}
