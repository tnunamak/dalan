import fs from 'node:fs';
import { createHash } from 'node:crypto';

export const W2_MAX_SECONDS=30*86400;
const allowableKinds=new Set(['owner_report']);
const boundedNumber=v=>Number.isSafeInteger(v)&&v>0&&v<=365*86400;
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const fail=code=>{throw Object.assign(new Error(code),{code});};

// A shorter window is selected only if the caller supplied its exact accepted
// duration. The chosen duration is immutable across submission retries.
export function readW2Horizon(value) {
  if(value===undefined)return null;
  if(!value||Object.getPrototypeOf(value)!==Object.prototype||
      Object.keys(value).some(k=>!['kind','minimum_seconds','accept_seconds'].includes(k))||
      !allowableKinds.has(value.kind)||!boundedNumber(value.minimum_seconds)||
      (Object.hasOwn(value,'accept_seconds')&&(!boundedNumber(value.accept_seconds)||value.accept_seconds>=value.minimum_seconds)))
    fail('invalid_w2_horizon');
  const minimum=value.minimum_seconds, fallback=value.accept_seconds??null;
  const seconds=minimum<=W2_MAX_SECONDS?minimum:fallback!==null&&fallback<=W2_MAX_SECONDS?fallback:null;
  if(seconds===null)fail('w2_horizon_unavailable');
  return {kind:value.kind,minimum_seconds:minimum,accept_seconds:fallback,seconds};
}

// Only rows read from the server's existing artifact index may reach this
// function. The native artifact capability and route are unchanged.
export function inspectW2Bytes(row) {
  if(!row||!Number.isSafeInteger(row.size)||row.size<1||row.size>8*1024*1024||!digest(row.sha256))return null;
  let fd;
  try {
    fd=fs.openSync(row.path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    const st=fs.fstatSync(fd);
    if(!st.isFile()||st.size!==row.size)return null;
    const bytes=Buffer.alloc(row.size);
    let offset=0;
    while(offset<bytes.length){
      const count=fs.readSync(fd,bytes,offset,bytes.length-offset,offset);
      if(!count)return null;
      offset+=count;
    }
    return createHash('sha256').update(bytes).digest('hex')===row.sha256?bytes:null;
  } catch(error) {
    if(['ENOENT','ENOTDIR','ELOOP','EACCES','EPERM','EIO'].includes(error.code))return null;
    throw error;
  } finally {
    if(fd!==undefined)fs.closeSync(fd);
  }
}

const indexed=(db,id,ref)=>db.prepare("SELECT * FROM artifacts WHERE id=? AND request_id=? AND kind='owner-report' AND sealed=1").get(ref.artifact_id,id);

export function retainW2Artifact(db,id,ref,terminalAt,seconds,claimId=null) {
  if(!db.isTransaction)fail('transaction_required');
  if(!ref||ref.kind!=='owner-report'||typeof ref.artifact_id!=='string'||!digest(ref.sha256)||
      !Number.isSafeInteger(terminalAt)||terminalAt<0||!boundedNumber(seconds)||seconds>W2_MAX_SECONDS)
    fail('w2_artifact_unavailable');
  const row=indexed(db,id,ref);
  if(!row||(claimId!==null&&row.claim_id!==claimId)||row.sha256!==ref.sha256||row.size!==ref.size||!inspectW2Bytes(row))fail('w2_artifact_unavailable');
  const expires_at=new Date(terminalAt+seconds*1000).toISOString();
  // Keep any longer native obligation. The W2 inbox and owner artifact route
  // still use W2's exact negotiated cutoff.
  const retention=db.prepare('UPDATE artifacts SET retention_until=? WHERE id=? AND request_id=? AND retention_until IS NOT NULL AND retention_until<?');
  retention.run(expires_at,row.id,id,expires_at);
  return {artifact_id:row.id,kind:row.kind,sha256:row.sha256,size:row.size,expires_at};
}

export function w2ArtifactProjection(db,id,ref,now) {
  if(!ref)return {state:'not_applicable'};
  if(now>=Date.parse(ref.expires_at))return {state:'expired',expires_at:ref.expires_at};
  const row=indexed(db,id,ref);
  if(!row||row.size!==ref.size||row.sha256!==ref.sha256||!inspectW2Bytes(row))
    return {state:'unavailable',expires_at:ref.expires_at};
  return {state:'ready',...ref};
}
