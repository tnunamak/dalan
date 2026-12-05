import { createHash } from 'node:crypto';
import { canonicalJson } from '../packages/job-core/protocol/canonical.mjs';

const id = v => typeof v==='string'&&v.length>0&&v.length<=512&&!/[\x00-\x1f\x7f]/.test(v);
const digest = v => typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const tree = v => typeof v==='string'&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);
const fail = code => { throw Object.assign(new Error(code),{code}); };
const audience = v => {
  if(!v||!['relationship_side','principal','route','adapter_binding','address'].every(k=>id(v[k]))) fail('attachment_invalid_audience');
  return Object.fromEntries(['relationship_side','principal','route','adapter_binding','address'].map(k=>[k,v[k]]));
};
const identity = v => createHash('sha256').update(canonicalJson(v)).digest('hex');
const epoch = v => Number.isSafeInteger(v)&&v>=1;
const ordinary = v => typeof v==='string'&&v.length>0&&v.length<=512;

// Invoke migration and each state-changing method inside the authoritative Store transaction.
export function migrateLocalAttachments(db) {
  if(!db.isTransaction) fail('transaction_required');
  db.exec(`CREATE TABLE IF NOT EXISTS local_attachment_bindings(
    work TEXT PRIMARY KEY, identity TEXT NOT NULL, binding TEXT NOT NULL,
    first_served_at INTEGER, last_served_at INTEGER, revoked_at INTEGER, finished TEXT
  );
  CREATE TABLE IF NOT EXISTS local_attachment_receipts(
    work TEXT NOT NULL, kind TEXT NOT NULL, receipt_key TEXT NOT NULL,
    intent TEXT NOT NULL, reply TEXT NOT NULL,
    PRIMARY KEY(work,kind)
  );`);
}

// This store never persists bytes or credentials. Callbacks are trusted adapters over the current
// Store, scoped sealed artifacts, and owner-verification receipts, not caller-supplied claims.
export function localAttachmentAuthority({db,now,ownerHasAuthority,workerHasAuthority,findSealedArtifact,
  verifyOwnerResult,parentsForWork,retentionMs}) {
  if([now,ownerHasAuthority,workerHasAuthority,findSealedArtifact,verifyOwnerResult,parentsForWork].some(f=>typeof f!=='function')||
     !Number.isSafeInteger(retentionMs)||retentionMs<1) fail('attachment_adapters_required');
  const tx = () => {if(!db.isTransaction) fail('transaction_required');};
  const clock = () => {const t=now();if(!Number.isSafeInteger(t)||t<0)fail('attachment_clock_unavailable');return t;};
  const row = work => db.prepare('SELECT * FROM local_attachment_bindings WHERE work=?').get(work);
  const required = work => {const r=row(work);if(!r)fail('attachment_missing');return [r,JSON.parse(r.binding)];};
  const owner = (work,capability) => {if(ownerHasAuthority(work,capability)!==true)fail('attachment_owner_required');};
  function seal({work,capability,recipient,repo,published_base,published_tree,input_tree,manifest_sha256,artifact_id,patch_sha256,expires_at}) {
    tx();owner(work,capability);
    if(!id(work)||!id(artifact_id)||typeof repo!=='string'||!/^[\w.-]+\/[\w.-]+$/.test(repo)||
       ![published_base,published_tree,input_tree].every(tree)||!digest(manifest_sha256)||!digest(patch_sha256)||!Number.isSafeInteger(expires_at))
      fail('attachment_invalid_binding');
    const binding={work,recipient:audience(recipient),repo,published_base,published_tree,input_tree,manifest_sha256,artifact_id,patch_sha256,expires_at};
    const key=identity(binding),prev=row(work);
    if(prev){if(prev.identity!==key)fail('attachment_binding_conflict');return {binding_sha256:key,expires_at};}
    const t=clock();
    if(expires_at<=t||expires_at-t>retentionMs)fail('attachment_invalid_expiry');
    const artifact=findSealedArtifact({work,artifact_id,mode:'metadata'});
    if(artifact?.work!==work||artifact?.sealed!==true||artifact?.patch_sha256!==patch_sha256||artifact?.expires_at<expires_at||!Number.isSafeInteger(artifact?.expires_at))
      fail('attachment_artifact_mismatch');
    db.prepare('INSERT INTO local_attachment_bindings(work,identity,binding) VALUES(?,?,?)').run(work,key,canonicalJson(binding));
    return {binding_sha256:key,expires_at};
  }
  function admit({work,recipient}) {
    const [r,b]=required(work);
    if(identity(audience(recipient))!==identity(b.recipient))fail('attachment_audience_mismatch');
    if(r.revoked_at!==null)fail('attachment_revoked');
    if(clock()>=b.expires_at)fail('attachment_expired');
    if(r.finished!==null)fail('attachment_terminal');
    return {binding_sha256:r.identity,expires_at:b.expires_at};
  }
  function worker(request,mode) {
    const [r,b]=required(request.work);
    if(!id(request.claim_id)||!epoch(request.epoch)||identity(audience(request.recipient))!==identity(b.recipient)||
       workerHasAuthority({work:request.work,claim_id:request.claim_id,epoch:request.epoch,recipient:b.recipient,mode})!==true)
      fail('attachment_claim_mismatch');
    return [r,b];
  }
  function live(r,b,t) {
    if(r.revoked_at!==null)fail('attachment_revoked');
    if(t>=b.expires_at)fail('attachment_expired');
    if(r.finished!==null)fail('attachment_terminal');
  }
  function bytes(b) {
    const item=findSealedArtifact({work:b.work,artifact_id:b.artifact_id,mode:'bytes'});
    if(item?.work!==b.work||item.sealed!==true||item.patch_sha256!==b.patch_sha256||!Buffer.isBuffer(item.bytes)||
      createHash('sha256').update(item.bytes).digest('hex')!==b.patch_sha256) fail('attachment_artifact_mismatch');
    return Buffer.from(item.bytes);
  }
  function assertLiveWorker(request) {
    tx();
    const [r,b]=worker(request,'live');
    live(r,b,clock());
  }
  function read(request) {
    tx();
    const [r,b]=worker(request,'live'),t=clock();
    live(r,b,t);const data=bytes(b);
    live(r,b,clock());
    // “Served” means the bridge made bytes available, not that the worker observed them.
    db.prepare('UPDATE local_attachment_bindings SET first_served_at=coalesce(first_served_at,?),last_served_at=? WHERE work=?').run(t,t,b.work);
    return {binding_sha256:r.identity,patch_sha256:b.patch_sha256,bytes:data};
  }
  function receipt(work,kind,key,intent) {
    const found=db.prepare('SELECT * FROM local_attachment_receipts WHERE work=? AND kind=?').get(work,kind);
    if(!found)return null;
    if(found.receipt_key!==key||found.intent!==intent)fail('attachment_receipt_conflict');
    return JSON.parse(found.reply);
  }
  function save(work,kind,key,intent,reply) {
    db.prepare('INSERT INTO local_attachment_receipts VALUES(?,?,?,?,?)').run(work,kind,key,intent,canonicalJson(reply));
    return JSON.parse(canonicalJson(reply));
  }
  function finish(request) {
    tx();
    const {work,key,input_tree,output_tree,result_sha256}=request;
    if(!ordinary(key)||!tree(input_tree)||!tree(output_tree)||!digest(result_sha256))fail('attachment_invalid_finish');
    const [r,b]=worker(request,rMode(work));
    if(input_tree!==b.input_tree)fail('attachment_result_basis_mismatch');
    const intent=identity({input_tree,output_tree,result_sha256,claim:request.claim_id,epoch:request.epoch});
    const prior=receipt(work,'finish',key,intent);
    if(prior)return prior;
    const t=clock(),authoritative=r.revoked_at===null&&t<b.expires_at;
    const reply={at:t,authoritative,input_tree,output_tree,result_sha256};
    if(authoritative)db.prepare('UPDATE local_attachment_bindings SET finished=? WHERE work=?').run(canonicalJson(reply),work);
    return save(work,'finish',key,intent,reply);
  }
  function rMode(work) {
    return db.prepare("SELECT 1 FROM local_attachment_receipts WHERE work=? AND kind='finish'").get(work)?'receipt':'live';
  }
  function accept({work,capability,key,verification_id,result_sha256}) {
    tx();owner(work,capability);
    if(!ordinary(key)||!id(verification_id)||!digest(result_sha256))fail('attachment_invalid_acceptance');
    const intent=identity({verification_id,result_sha256}),prior=receipt(work,'accept',key,intent);
    if(prior)return prior;
    const [r,b]=required(work);
    const liveAcceptance=()=>{
      if(r.revoked_at!==null)fail('attachment_revoked');
      const t=clock();
      if(t>=b.expires_at)fail('attachment_expired');
      return t;
    };
    liveAcceptance();
    const finished=r.finished&&JSON.parse(r.finished);
    if(!finished||finished.result_sha256!==result_sha256||
       verifyOwnerResult({work,verification_id,binding_sha256:r.identity,input_tree:b.input_tree,
         output_tree:finished.output_tree,result_sha256})!==true)fail('attachment_result_unverified');
    const acceptedAt=liveAcceptance();
    return save(work,'accept',key,intent,{accepted:true,at:acceptedAt,result_sha256,input_tree:b.input_tree,output_tree:finished.output_tree});
  }
  function revoke({work,capability}) {
    tx();owner(work,capability);
    const [r]=required(work),t=r.revoked_at??clock();
    if(r.revoked_at===null)db.prepare('UPDATE local_attachment_bindings SET revoked_at=? WHERE work=?').run(t,work);
    return {revoked_at:t};
  }
  function reopen({work,capability,includeBytes=false}) {
    owner(work,capability);
    const [r,b]=required(work);
    const data=includeBytes&&clock()<b.expires_at?bytes(b):null;
    return {binding_sha256:r.identity,recipient:b.recipient,manifest_sha256:b.manifest_sha256,
      expires_at:b.expires_at,revoked_at:r.revoked_at,first_served_at:r.first_served_at,last_served_at:r.last_served_at,
      worker_access:false,...(data&&clock()<b.expires_at?{bytes:data}:{})};
  }
  function assertStandingPublicationAllowed(work) {
    const visited=new Set(),stack=[work];
    while(stack.length){
      const current=stack.pop();
      if(!id(current)||visited.size>=1024)fail('attachment_lineage_unverified');
      if(visited.has(current))continue;
      visited.add(current);
      if(row(current))fail('attachment_standing_publication_forbidden');
      const parents=parentsForWork(current);
      if(!Array.isArray(parents)||parents.length>1024)fail('attachment_lineage_unverified');
      stack.push(...parents);
    }
    return true;
  }
  return {seal,admit,read,finish,accept,revoke,reopen,assertStandingPublicationAllowed,
    assertLiveWorker,assertOwner:(work,capability)=>owner(work,capability)};
}
