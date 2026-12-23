import {confinedDescriptorCapability,readSealedArtifact} from './confined-descriptor.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { canonicalJson } from '../packages/job-core/protocol/canonical.mjs';
import { localAttachmentAuthority } from './local-attachment-authority.mjs';
import { connectionsDigest } from './workers.mjs';
import { gitEnv } from './git-env.mjs';
import { workspaceRoot } from './paths.mjs';
import { canonicalGithubRepo, isLiteralScopePath, within, withheldRepoPath } from './submission-policy.mjs';
import { artifactSecretRule, hasSecretContent, hasCredentialFieldText } from './redaction.mjs';

// The one route that can materialize an unpublished input tree: the bridge applies the sealed patch to its own
// workspace checkout under the live claim, and the worker reads and edits only through the workspace tools.
// The worker never receives the patch bytes.
export const LOCAL_ATTACHMENT_ROUTE='bridge-workspace';
export const LOCAL_ATTACHMENT_ADAPTER_BINDING='dalan-workspace/1';
export const LOCAL_ATTACHMENT_KIND='local_attachment';
// artifacts.claim_id is NOT NULL. An owner-staged attachment has no worker claim, so it carries this fixed owner id.
export const LOCAL_ATTACHMENT_OWNER_CLAIM='owner:local-attachment';
// Same bound as the requester capture (local-attachment-capture.mjs maxPatch).
export const LOCAL_ATTACHMENT_MAX_PATCH_BYTES=4*1024*1024;

const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const identity=v=>sha(canonicalJson(v));
const fail=(code,message=code)=>{throw Object.assign(new Error(message),{code});};
const coded=error=>typeof error?.code==='string'&&/^attachment_[a-z_]+$/.test(error.code)?error.code:null;

// Additive: an older binary opens the database and ignores these. Runs inside the Store's migration transaction.
export function migrateLocalAttachmentRoute(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS local_attachment_manifests(
      work TEXT PRIMARY KEY, manifest_json TEXT NOT NULL, manifest_sha256 TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS local_attachment_refusals(
      id INTEGER PRIMARY KEY AUTOINCREMENT, work TEXT, code TEXT NOT NULL, created_at TEXT NOT NULL);`);
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspaces'").get()&&
     !db.prepare("SELECT 1 FROM pragma_table_info('workspaces') WHERE name='input_commit'").get())
    db.exec('ALTER TABLE workspaces ADD COLUMN input_commit TEXT');
}

// The worker principal is the registered identity the bridge itself resolves for that worker: the digest of its
// registered connections, or builtin:<worker> when it has none. Never a request field.
export function recipientFor(profile,worker) {
  if(typeof worker!=='string'||!worker||!profile?.workers?.has?.(worker))fail('attachment_recipient_unavailable');
  const connections=typeof profile.builtinConnectionIds==='function'?profile.builtinConnectionIds(worker):(profile.workers.get(worker).connections??[]);
  const principal=connections.length?connectionsDigest(profile,worker):`builtin:${worker}`;
  return {relationship_side:'worker',principal,route:LOCAL_ATTACHMENT_ROUTE,adapter_binding:LOCAL_ATTACHMENT_ADAPTER_BINDING,address:worker};
}

// The same checks an inline input_patch gets at submission (numstat paths, sensitive path names, secret content
// including removed and context lines, symlinks), applied to every byte of the sealed patch.
export function lintLocalAttachmentPatch(patch,{scope=['.'],policyPaths}) {
  if(!Array.isArray(policyPaths))fail('attachment_policy_unavailable');
  let text;
  try { text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(patch); } catch { fail('attachment_patch_invalid'); }
  if(!/^diff --git /m.test(text))fail('attachment_patch_invalid');
  if(/^(?:(?:new|old|deleted) (?:file )?mode|index [0-9a-f]+\.\.[0-9a-f]+) 120000$/m.test(text))fail('attachment_patch_symlink');
  if(artifactSecretRule(Buffer.from(text))||hasSecretContent(text)||hasCredentialFieldText(text))fail('attachment_patch_secret_content');
  const parsed=spawnSync('git',['apply','--numstat','-z','-'],{input:text,encoding:'utf8',timeout:10000,maxBuffer:4*1024*1024,env:gitEnv()});
  if(parsed.error)fail('attachment_patch_scanner_unavailable');
  if(parsed.status!==0||!parsed.stdout)fail('attachment_patch_invalid');
  const files=new Set();
  for(const entry of parsed.stdout.split('\0').filter(Boolean)) {
    const file=entry.includes('\t')?entry.split('\t').slice(2).join('\t'):entry;
    if(file)files.add(file);
  }
  // Git ends a ---/+++ line with a tab when the name has a space in it.
  for(const m of text.matchAll(/^(?:diff --git a\/(.+) b\/(.+)|(?:---|\+\+\+) [ab]\/(.+?)\t?|(?:rename (?:from|to)|copy (?:from|to)) (.+))$/gm))
    for(const file of m.slice(1).filter(Boolean))files.add(file);
  for(const file of files) {
    if(!isLiteralScopePath(file)||file.split('/').some(part=>part.toLowerCase()==='.git'))fail('attachment_patch_invalid_path');
    if(withheldRepoPath(file,policyPaths))fail('attachment_patch_denied_path');
    if(!within(file,scope))fail('attachment_patch_outside_scope');
  }
  return [...files].sort();
}

const capabilities=new WeakSet();

export function createLocalAttachmentRoute({store,workers,workerWorkspaceAllowed,now,retentionMs,verifyOwnerResult,artifactsDir,descriptorCapability=confinedDescriptorCapability}) {
  if(!store?.db||typeof workerWorkspaceAllowed!=='function'||!Number.isSafeInteger(retentionMs)||retentionMs<1)fail('attachment_adapters_required');
  const db=store.db;
  const clock=now??(()=>store.nowMs());
  const profile=()=>typeof workers==='function'?workers():workers??(typeof store.destinationProfile==='function'?store.destinationProfile():store.workers);
  const artifactRoot=artifactsDir??path.join(workspaceRoot(),'artifacts');
  const available=()=>{try {return descriptorCapability()?.available===true;} catch {return false;}};
  const requireHost=()=>{if(!available())fail('attachment_host_unqualified');};
  const ownerCapability=work=>{const c=Object.freeze({owner:true,work});capabilities.add(c);return c;};
  const assignment=work=>db.prepare('SELECT request_id,status,cancelled_at,target_worker FROM assignments WHERE request_id=?').get(work);
  const binding=work=>{const r=db.prepare('SELECT * FROM local_attachment_bindings WHERE work=?').get(work);return r?{row:r,binding:JSON.parse(r.binding)}:null;};
  const sameRecipient=(a,b)=>identity(a)===identity(b);

  function registeredDestination(work) {
    const a=assignment(work);
    if(!a)fail('attachment_recipient_unavailable');
    return recipientFor(profile(),a.target_worker);
  }
  // The live claim row proves holder and worker; only a worker allowed the bridge workspace gets this route.
  function authenticatedDestination({work,claim_id,epoch}) {
    const c=db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(work,claim_id);
    const a=assignment(work);
    if(!c||!a||c.epoch!==epoch||c.worker!==a.target_worker||!store.liveHeldClaim(work,claim_id,c.subject,c.worker)||
       workerWorkspaceAllowed(c.worker,work)!==true)fail('attachment_recipient_unavailable');
    requireHost();
    return recipientFor(profile(),c.worker);
  }
  const findSealedArtifact=({work,artifact_id,mode})=>{
    requireHost();
    const r=db.prepare('SELECT * FROM artifacts WHERE id=? AND request_id=? AND kind=? AND sealed=1').get(artifact_id,work,LOCAL_ATTACHMENT_KIND);
    if(!r)return null;
    const expires_at=Date.parse(r.retention_until??'');
    const item={work:r.request_id,sealed:true,patch_sha256:r.sha256,expires_at:Number.isSafeInteger(expires_at)?expires_at:null};
    if(mode!=='bytes')return item;
    let bytes;
    try { bytes=readSealedArtifact(artifactRoot,r,LOCAL_ATTACHMENT_MAX_PATCH_BYTES); } catch { return null; }
    return {...item,bytes};
  };
  const parentsForWork=work=>db.prepare(`SELECT prior_id AS prior FROM job_revisions WHERE request_id=?
    UNION SELECT prior_id FROM job_follows WHERE request_id=?
    UNION SELECT target_id FROM submit_supersedes WHERE request_id=?`).all(work,work,work).map(r=>r.prior);
  const authority=localAttachmentAuthority({db,now:clock,retentionMs,findSealedArtifact,parentsForWork,
    ownerHasAuthority:(work,capability)=>capabilities.has(capability)&&capability.work===work&&!!assignment(work),
    workerHasAuthority:({work,claim_id,epoch,recipient,mode})=>{
      const a=assignment(work);
      const c=db.prepare('SELECT * FROM claims WHERE request_id=? AND claim_id=?').get(work,claim_id);
      if(!a||!c||c.epoch!==epoch)return false;
      if(mode==='receipt')return true;
      if(a.status!=='claimed'||a.cancelled_at)return false;
      try { return sameRecipient(authenticatedDestination({work,claim_id,epoch}),recipient); } catch { return false; }
    },
    // The output half supplies owner verification; until then no acceptance can verify.
    verifyOwnerResult:verifyOwnerResult??(()=>false)});

  function recordRefusal(work,code) {
    try { db.prepare('INSERT INTO local_attachment_refusals(work,code,created_at) VALUES(?,?,?)').run(typeof work==='string'?work.slice(0,128):null,code,new Date(clock()).toISOString()); }
    catch { /* A refusal stays a refusal when its count cannot be written. */ }
  }
  // Checks that need no Store write: digests, size, lint and the assignment's input shape. Returns the patch bytes.
  function validateSubmission({assignment:payload,manifest,manifest_sha256,patch_base64,approval,execution,policyPaths}) {
    requireHost();
    if(!manifest||typeof manifest!=='object'||Array.isArray(manifest)||manifest.version!==1)fail('attachment_manifest_invalid');
    if(!digest(manifest_sha256)||sha(canonicalJson(manifest))!==manifest_sha256)fail('attachment_manifest_mismatch');
    if(!approval||typeof approval!=='object'||approval.manifest_sha256!==manifest_sha256)fail('attachment_manifest_mismatch');
    if(typeof patch_base64!=='string'||!/^[A-Za-z0-9+/]*={0,2}$/.test(patch_base64)||patch_base64.length>Math.ceil(LOCAL_ATTACHMENT_MAX_PATCH_BYTES/3)*4)fail('attachment_too_large');
    const patch=Buffer.from(patch_base64,'base64');
    if(patch.length>LOCAL_ATTACHMENT_MAX_PATCH_BYTES)fail('attachment_too_large');
    const patch_sha256=sha(patch);
    if(patch_sha256!==manifest.patch_sha256||patch_sha256!==approval.patch_sha256)fail('attachment_patch_mismatch');
    if(!Number.isSafeInteger(approval.expires_at))fail('attachment_invalid_expiry');
    const scopeKind=payload?.execution_scope;
    if(scopeKind!=='implementation'&&scopeKind!=='read-only')fail('attachment_scope_unsupported');
    if(execution!=='host')fail('attachment_execution_unsupported');
    const inputs=Array.isArray(payload?.inputs)?payload.inputs:[];
    const input=inputs[0];
    if(!input||typeof input.github_repo!=='string'||inputs.some(i=>i?.input_patch!==undefined))fail('attachment_input_mismatch');
    let repo;
    try { repo=canonicalGithubRepo(input.github_repo); } catch { fail('attachment_input_mismatch'); }
    if(repo!==manifest.repo||input.base_sha!==manifest.published_base||(input.head_sha&&input.head_sha!==input.base_sha))fail('attachment_input_mismatch');
    const scope=Array.isArray(payload.scope_paths)&&payload.scope_paths.length?payload.scope_paths:['.'];
    const paths=lintLocalAttachmentPatch(patch,{scope,policyPaths});
    const named=new Set([...(manifest.entries??[]).map(e=>e?.path)]);
    if(paths.some(file=>!named.has(file)))fail('attachment_manifest_mismatch');
    return {patch,patch_sha256};
  }
  // Inside the caller's Store transaction, right after the job row is written: stage, record the manifest, seal.
  function sealSubmitted({work,manifest,manifest_sha256,patch,approval}) {
    if(!db.isTransaction)fail('transaction_required');
    requireHost();
    const recipient=registeredDestination(work);
    if(!approval?.recipient||!sameRecipient(recipient,approval.recipient))fail('attachment_audience_mismatch');
    const existing=binding(work);
    if(existing){
      // A replay of the same send: the same binding, never a second artifact.
      const b=existing.binding;
      if(b.manifest_sha256!==manifest_sha256||b.patch_sha256!==manifest.patch_sha256||b.expires_at!==approval.expires_at||!sameRecipient(b.recipient,recipient))
        fail('attachment_binding_conflict');
      return {binding_sha256:existing.row.identity,expires_at:b.expires_at,artifact_id:b.artifact_id,duplicate:true};
    }
    const t=clock();
    if(approval.expires_at<=t||approval.expires_at-t>retentionMs)fail('attachment_invalid_expiry');
    const id=`art_${randomUUID()}`,file=path.join(artifactRoot,id);
    fs.mkdirSync(artifactRoot,{recursive:true,mode:0o700});
    const fd=fs.openSync(file,'wx',0o600);
    store.onArtifactTransactionEnd(state=>{if(state==='rolling_back')fs.rmSync(file,{force:true});});
    try { fs.writeFileSync(fd,patch);fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const stamp=new Date(t).toISOString();
    db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,retention_until)
      VALUES(?,?,?,?,?,?,?,1,?,?)`).run(id,work,LOCAL_ATTACHMENT_OWNER_CLAIM,LOCAL_ATTACHMENT_KIND,file,patch.length,sha(patch),stamp,new Date(approval.expires_at).toISOString());
    db.prepare('INSERT INTO local_attachment_manifests(work,manifest_json,manifest_sha256,created_at) VALUES(?,?,?,?)')
      .run(work,canonicalJson(manifest),manifest_sha256,stamp);
    const sealed=authority.seal({work,capability:ownerCapability(work),recipient,repo:manifest.repo,published_base:manifest.published_base,
      published_tree:manifest.published_tree,input_tree:manifest.input_tree,manifest_sha256,artifact_id:id,patch_sha256:manifest.patch_sha256,
      expires_at:approval.expires_at});
    return {...sealed,artifact_id:id};
  }
  // authority.read under the live claim: records served times; a stale claim or epoch gets attachment_claim_mismatch.
  function readForWorkspace({work,claim_id,epoch,subject,worker}) {
    try {
      return store.inTransaction(()=>{
        const c=db.prepare('SELECT subject,worker FROM claims WHERE request_id=? AND claim_id=?').get(work,claim_id);
        if(!c||(subject!==undefined&&c.subject!==subject)||(worker!==undefined&&c.worker!==worker))fail('attachment_claim_mismatch');
        let recipient;
        try { recipient=authenticatedDestination({work,claim_id,epoch}); } catch(error) { if(coded(error)==='attachment_host_unqualified')throw error; fail('attachment_claim_mismatch'); }
        return authority.read({work,claim_id,epoch,recipient});
      });
    } catch(error) { if(coded(error))recordRefusal(work,error.code);throw error; }
  }
  // The same gate as a read, without loading bytes: every later workspace read or apply needs the live binding.
  function assertLiveForWorkspace({work,claim_id,epoch,subject,worker}) {
    try {
      store.inTransaction(()=>{
        const c=db.prepare('SELECT subject,worker FROM claims WHERE request_id=? AND claim_id=?').get(work,claim_id);
        if(!c||(subject!==undefined&&c.subject!==subject)||(worker!==undefined&&c.worker!==worker))fail('attachment_claim_mismatch');
        let recipient;
        try { recipient=authenticatedDestination({work,claim_id,epoch}); } catch(error) { if(coded(error)==='attachment_host_unqualified')throw error; fail('attachment_claim_mismatch'); }
        authority.assertLiveWorker({work,claim_id,epoch,recipient});
      });
    } catch(error) { if(coded(error))recordRefusal(work,error.code);throw error; }
  }
  function revoke(work) { return store.inTransaction(()=>authority.revoke({work,capability:ownerCapability(work)})); }
  function status(work) {
    const {bytes,...meta}=authority.reopen({work,capability:ownerCapability(work),includeBytes:false});
    return available()?meta:{...meta,bytes_available:false,bytes_unavailable_reason:'attachment_host_unqualified'};
  }
  // A bound job is offered and claimable only for the worker whose registered destination equals the binding
  // recipient on this route, while the binding is live. Returns {qualified} plus the typed refusal code.
  function qualifiesClaim(work,{worker}={}) {
    if(!binding(work))return {qualified:true};
    try {
      const a=assignment(work);
      if(!a||a.target_worker!==worker||workerWorkspaceAllowed(worker,work)!==true)fail('attachment_recipient_unavailable');
      requireHost();
      const recipient=recipientFor(profile(),worker);
      try { authority.admit({work,recipient}); }
      catch(error) { if(error.code==='attachment_audience_mismatch')fail('attachment_recipient_unavailable');throw error; }
      return {qualified:true};
    } catch(error) { return {qualified:false,code:coded(error)??'attachment_recipient_unavailable'}; }
  }
  function manifestFor(work) {
    const r=db.prepare('SELECT manifest_json,manifest_sha256 FROM local_attachment_manifests WHERE work=?').get(work);
    return r?{manifest:JSON.parse(r.manifest_json),manifest_sha256:r.manifest_sha256}:null;
  }
  return {recipientFor:worker=>recipientFor(profile(),worker),registeredDestination,authenticatedDestination,authority,ownerCapability,
    validateSubmission,sealSubmitted,readForWorkspace,assertLiveForWorkspace,revoke,status,qualifiesClaim,manifestFor,recordRefusal};
}
