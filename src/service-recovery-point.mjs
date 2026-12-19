import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { backupDatabase, listCopies, restoreDatabase } from './db-backup.mjs';
import { historyState, homeIdOf, latestWitness } from './restore-witness.mjs';
import { readOwnerKey, readSealedHeader, snapshotKey } from './upgrade-snapshot.mjs';
import { acquirePrivateLock } from './service-update-lock.mjs';
import { stampOf } from './pre-migration-backup.mjs';
import { legacyRecoveryConfigGeneration, recoveryConfigGeneration } from './service-recovery-custody.mjs';

export const RECOVERY_POINT_REQUIRED = 'recovery_point_unverified';
const remedy = 'New work is on hold until a backup is verified. Run `dalan backup` for this service home; Dalan will check it again.';
function recoveryDiskEstimate(dbFile) {
  try {
    const main=fs.statSync(dbFile,{bigint:true});
    const wal=fs.statSync(`${dbFile}-wal`,{bigint:true,throwIfNoEntry:false});
    if(!main.isFile()||(wal&&!wal.isFile())) return null;
    // A working copy and a retained sealed copy can coexist. WAL pages give a conservative Store-size input.
    const minimum=2n*(main.size+(wal?.size??0n));
    if(minimum>BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(minimum);
  } catch { return null; }
}

const fileIdentity = file => {
  const {dev,ino,size,ctimeNs,mtimeNs} = fs.statSync(file,{bigint:true});
  return [dev,ino,size,ctimeNs,mtimeNs].map(String).join(':');
};
const equal = (a,b) => JSON.stringify(a)===JSON.stringify(b);

// A recovery hold blocks new intent. These process-local permits only continue
// an existing durable intent through the ordinary authenticated submit path.
export function createAcceptedRecoveryReplay() {
  const permits=new Map();
  const identity=raw=>createHash('sha256').update(raw).digest('hex');
  return {
    async send(payload,stillPending,send) {
      const permit=randomUUID();
      permits.set(permit,{digest:identity(JSON.stringify(payload)),stillPending});
      try { return await send(permit); }
      finally { permits.delete(permit); }
    },
    accept(permit,raw) {
      if(typeof permit!=='string') return ()=>false;
      const saved=permits.get(permit);
      if(!saved||saved.digest!==identity(raw)) return ()=>false;
      permits.delete(permit); // single request; a retry receives a fresh permit only from the durable replay source
      return ()=>{try { return saved.stillPending()===true; } catch { return false; }};
    }
  };
}


// Rebind the worker's proof to the same retained bytes, exact owner config,
// current Store history and newest authenticated witness before admission opens.
export function recoveryPointState({dbFile,configRoot,witnessRoot},file,version) {
  const file_id=fileIdentity(file);
  const live=historyState(dbFile);
  const key=snapshotKey(readOwnerKey(dbFile));
  let config;
  try {
    config=(version===2?legacyRecoveryConfigGeneration:recoveryConfigGeneration)(configRoot,key);
  } finally { key.fill(0); }
  if(!config)throw new Error(RECOVERY_POINT_REQUIRED);
  const witness=latestWitness(witnessRoot,homeIdOf(dbFile));
  return {file_id,history:live.history_digest,facts:live.fact_digest,config,witness:witness.witness_generation};
}

// A hold the operator can clear by hand must say which path to fix and how;
// the generic remedy ("run dalan backup") cannot repair a private folder.
function operatorError(detail) {
  return Object.assign(new Error(detail),{code:RECOVERY_POINT_REQUIRED,operatorDetail:detail});
}
const RETAINED_STAGE_STATE='awaiting_qualified_recovery_point';
const retentionRemedy='The staged backup was retained because its witness ownership cannot be ruled out. New work stays on hold until an independently qualifying retained point is verified or custody is positively reconciled through authorized tooling and the check verifies again.';
const observedStage=file=>{
  const st=fs.lstatSync(file,{bigint:true});
  if(!st.isFile())throw new Error(RECOVERY_POINT_REQUIRED);
  return [st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs].map(String);
};
const typedStage=value=>value?.state===RETAINED_STAGE_STATE&&
    typeof value.receipt_id==='string'&&/^[a-f0-9]{64}$/.test(value.receipt_id)&&
    typeof value.candidate==='string'&&value.candidate.length<=255&&
    !/[\x00-\x1f\x7f/\\]/.test(value.candidate)&&value.candidate.endsWith('.bak')
  ?{state:RETAINED_STAGE_STATE,receipt_id:value.receipt_id,candidate:value.candidate,
    next_action:'provide_qualified_recovery_point_or_confirmed_custody_repair_then_retry'}:null;

function retainedStage(file,before) {
  let receipt=null;
  try {
    const observed=observedStage(file);
    // Bind a repeatable diagnostic to the same observed object, not to a
    // pathname reused mid-verification. This is not proof of file contents,
    // witness ownership, or permission to restore, replace, or delete.
    if(equal(before,observed))receipt=typedStage({state:RETAINED_STAGE_STATE,candidate:path.basename(file),
      receipt_id:createHash('sha256').update(JSON.stringify(['managed-retained-stage-v1',file,observed])).digest('hex')});
  } catch { /* no stable file identity: preserve the hold, not a stale receipt */ }
  return Object.assign(operatorError(retentionRemedy),receipt&&{retainedStage:receipt});
}

export function encodeRecoveryCheckFailure(error) {
  const stage=typedStage(error?.retainedStage);
  return stage?JSON.stringify({code:RECOVERY_POINT_REQUIRED,retained_stage:stage})
    :typeof error?.operatorDetail==='string'?error.operatorDetail:'';
}

export function decodeRecoveryCheckFailure(raw) {
  const detail=typeof raw==='string'?raw.trim().slice(0,1024):'';
  if(!detail)return new Error(RECOVERY_POINT_REQUIRED);
  if(!detail.startsWith('{'))return operatorError(detail);
  try {
    const parsed=JSON.parse(detail);
    const stage=parsed?.code===RECOVERY_POINT_REQUIRED?typedStage(parsed.retained_stage):null;
    if(stage)return Object.assign(operatorError(retentionRemedy),{retainedStage:stage});
  } catch { /* malformed worker output is not evidence */ }
  return new Error(RECOVERY_POINT_REQUIRED);
}

function privateDirectory(directory) {
  try { fs.mkdirSync(directory,{mode:0o700}); } catch(error) { if(error.code!=='EEXIST') throw error; }
  let info=fs.lstatSync(directory);
  if(info.isSymbolicLink()||!info.isDirectory())
    throw operatorError(`The private recovery folder ${directory} is not a plain folder. Remove it so Dalan can recreate it, then let the recovery check run again.`);
  if((info.mode&0o777)!==0o700){
    // A folder this service user owns (for example pre-created by an installer
    // or an older release with mode 0755) is repaired in place; anything else
    // is named so the operator can fix ownership or permissions by hand.
    if(typeof process.getuid!=='function'||info.uid!==process.getuid())
      throw operatorError(`The private recovery folder ${directory} is not owned by the service user, so Dalan cannot make it private (mode 0700). Change its owner to the service user or remove it, then let the recovery check run again.`);
    fs.chmodSync(directory,0o700);
    info=fs.lstatSync(directory);
    if(info.isSymbolicLink()||!info.isDirectory()||(info.mode&0o777)!==0o700)
      throw operatorError(`The private recovery folder ${directory} could not be made private (mode 0700). Fix its permissions or remove it, then let the recovery check run again.`);
  }
}
const syncDirectory=directory=>{
  const fd=fs.openSync(directory,'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
};

export function verifyServiceRecoveryPoint(options,{backup=backupDatabase,preview=restoreDatabase}={}) {
  const {dbFile,configRoot,witnessRoot,supported}=options;
  const parent=path.dirname(dbFile), root=path.join(parent,'.service-recovery-work');
  privateDirectory(root);
  const unlock=acquirePrivateLock(path.join(root,'owner.sqlite'),'another recovery point check is running');
  const staged=path.join(root,'candidate'), scratch=path.join(root,'scratch');
  try {
    privateDirectory(staged);
    privateDirectory(scratch);
    // This is only the scratch directory of the single managed check, not the
    // Store root or any scratch owned by manual backup, restore or updater work.
    fs.rmSync(scratch,{recursive:true});
    privateDirectory(scratch);
    const certify=file=>{
      const version=readSealedHeader(file)?.header.config_manifest_version;
      if(version!==2&&version!==3)return null;
      const before=recoveryPointState(options,file,version);
      const plan=preview(dbFile,file,{configRoot,witnessRoot,supported,verifyStaged:true,scratchDirectory:scratch});
      if(!plan.witness.ok||plan.witness.generation!==before.witness)return null;
      const after=recoveryPointState(options,file,version);
      if(!equal(before,after))throw new Error(RECOVERY_POINT_REQUIRED);
      return {file,version,state:after};
    };
    const contentHash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const publish=(candidate,proof)=>{
      const base=path.basename(candidate,'.bak');
      let file=null;
      // Repeated races must not accumulate copies: if identical bytes are
      // already published beside the database (under any stamp), reuse that
      // copy instead of linking another one.
      const candidateStat=fs.lstatSync(candidate);
      for(const name of fs.readdirSync(parent)){
        if(!name.startsWith(`${path.basename(dbFile)}.backup-`)||!name.endsWith('.bak'))continue;
        const existing=path.join(parent,name), stat=fs.lstatSync(existing);
        if(stat.isFile()&&!stat.isSymbolicLink()&&stat.size===candidateStat.size
          &&((stat.dev===candidateStat.dev&&stat.ino===candidateStat.ino)||contentHash(candidate)===contentHash(existing))){
          file=existing; break;
        }
      }
      for(let n=0;!file&&n<128;n++){
        const name=`${base}${n?`-${n}`:''}.bak`;
        const next=path.join(parent,name);
        try { fs.linkSync(candidate,next); file=next; break; }
        catch(error){
          if(error.code!=='EEXIST') throw error;
          const a=fs.lstatSync(candidate),b=fs.lstatSync(next);
          // A previous run already published this exact inode and was killed before unlinking the private name.
          if(a.dev===b.dev&&a.ino===b.ino){file=next;break;}
          // Repeated races must not accumulate copies: identical bytes already
          // published under this name are reused instead of adding a -n copy.
          if(b.isFile()&&!b.isSymbolicLink()&&a.size===b.size&&contentHash(candidate)===contentHash(next)){file=next;break;}
        }
      }
      if(!file)throw new Error(RECOVERY_POINT_REQUIRED);
      syncDirectory(parent);
      fs.unlinkSync(candidate);
      syncDirectory(staged);
      // Linking/unlinking changes the inode metadata. Recheck the published path rather than returning a proof for scratch.
      let finalProof=null,recheckError=null;
      try { finalProof=certify(file); } catch(error) { recheckError=error; }
      if(!finalProof||finalProof.version!==proof.version){
        // Keep the published copy: it certified in staging and deleting a
        // sealed backup on a state-movement race could lose the only point.
        // Record why it is not yet trusted so the hold is explainable, and
        // let the next check re-verify the retained copy in place.
        const reason=`published copy kept after the post-publish recheck did not verify${recheckError?` (${recheckError.code??'error'})`:''}; the next recovery check will re-verify it in place`;
        try {
          fs.writeFileSync(path.join(root,'last-publish-note.json'),
            JSON.stringify({file:path.basename(file),reason,at:new Date().toISOString()})+'\n',{mode:0o600});
        } catch { /* the note explains the hold; failing to write it must not delete the copy */ }
        throw operatorError(`The backup ${file} was published and kept, but its post-publish recheck did not verify, so new work stays on hold until the next recovery check re-verifies it. ${reason}.`);
      }
      return finalProof;
    };
    const checkCandidate=file=>{
      let proof;
      try { proof=certify(file); }
      catch(error) {
        if(!['restore_corrupt','restore_unreadable','restore_not_bridge','restore_too_new'].includes(error.code)) throw error;
      }
      if(proof)return publish(file,proof);
      // A failed verification is not evidence that the witness did not link.
      return null;
    };
    const names=fs.readdirSync(staged).sort();
    // The managed writer stages at most one candidate, but a killed or raced
    // check can leave more. Only a qualified candidate is published.
    // Anything else is named, never deleted, so the operator
    // can remove it instead of facing a generic hold forever.
    for(const name of names){
      const file=path.join(staged,name), stat=fs.lstatSync(file);
      if(!name.startsWith(`${path.basename(dbFile)}.backup-`)||!name.endsWith('.bak')||!stat.isFile()||stat.isSymbolicLink())
        throw operatorError(`The private recovery staging folder holds an entry Dalan did not write: ${file}. Remove that entry, then let the recovery check run again.`);
    }
    let firstRetained=null;
    for(const name of names){
      const file=path.join(staged,name), before=observedStage(file);
      const proof=checkCandidate(file);
      if(proof)return proof; // Other staged copies remain untouched.
      firstRetained??={file,before};
    }
    for(const copy of listCopies(dbFile,supported)) {
      if(!copy.openable||!copy.encrypted)continue;
      try { const proof=certify(copy.path); if(proof)return proof; } catch { /* leave all retained copies untouched */ }
    }
    if(firstRetained)throw retainedStage(firstRetained.file,firstRetained.before);
    const name=`${path.basename(dbFile)}.backup-${stampOf(Date.now())}.bak`;
    const out=path.join(staged,name);
    const copy=backup(dbFile,{out,configRoot,witnessRoot,scratchDirectory:scratch});
    if(copy.path!==out)throw new Error(RECOVERY_POINT_REQUIRED);
    const before=observedStage(out), proof=checkCandidate(out);
    if(!proof)throw retainedStage(out,before);
    return proof;
  } finally {
    try { if(fs.lstatSync(scratch,{throwIfNoEntry:false})?.isDirectory()) fs.rmSync(scratch,{recursive:true,force:true}); }
    finally { unlock(); }
  }
}

function isolatedCheck(options) {
  return new Promise((resolve,reject)=>execFile(process.execPath,[fileURLToPath(import.meta.url),JSON.stringify(options)],
    {timeout:120_000,killSignal:'SIGKILL',maxBuffer:16_384},(error,stdout,stderr)=>{
      if(error)return reject(decodeRecoveryCheckFailure(stderr));
      try { resolve(JSON.parse(stdout)); } catch(err) { reject(err); }
    }));
}

export function confirmServiceRecoveryPoint(options,proof) {
  return equal(proof.state,recoveryPointState(options,proof.file,proof.version));
}

export function createRecoveryPointGate(options,{required,canCheck,check=isolatedCheck,
  confirm=proof=>confirmServiceRecoveryPoint(options,proof),
  schedule=(fn,ms)=>setTimeout(fn,ms).unref(),onState=()=>{},
}={}) {
  let state=required?{state:'checking'}:{state:'not_required'}, flight=null, failures=0, operatorDetail=null, retainedStageReceipt=null;
  let scheduled=false;
  const set=value=>{state=value;onState(value);};
  const blocked=()=>!['verified','not_required'].includes(state.state);
  const holdDetails=()=>{
    const bytes=recoveryDiskEstimate(options.dbFile);
    const base=operatorDetail===retentionRemedy?retentionRemedy:operatorDetail?`${operatorDetail} ${remedy}`:remedy;
    const message=bytes===null?base:`${base} Allow at least ${bytes.toLocaleString('en-US')} bytes of free disk for the backup and scratch copy; this estimate comes from the current Store and WAL files and does not include filesystem overhead.`;
    return {message,...(bytes===null?{}:{backup_minimum_free_bytes:bytes})};
  };
  const retry=(ms)=>{
    if(scheduled)return;
    scheduled=true;
    schedule(()=>{scheduled=false;void attempt();},ms);
  };
  function attempt(){
    if(!blocked()||flight||scheduled)return flight;
    if(!canCheck()){retry(250);return null;}
    flight=Promise.resolve().then(()=>check(options)).then(proof=>{
      if(!canCheck()||!confirm(proof))throw new Error(RECOVERY_POINT_REQUIRED);
      retainedStageReceipt=null;
      set({state:'verified',witness_generation:proof.state.witness,backup:path.basename(proof.file)});
    }).catch(error=>{
      retainedStageReceipt=typedStage(error?.retainedStage);
      operatorDetail=typeof error?.operatorDetail==='string'?error.operatorDetail:null;
      const delay=Math.min(900_000,15_000*2**Math.min(failures++,6));
      set({state:'held',code:RECOVERY_POINT_REQUIRED,...holdDetails(),retry_after_seconds:delay/1000});
      retry(delay);
    }).finally(()=>{flight=null;});
    return flight;
  }
  const problem=()=>{const {message,...disk}=holdDetails();return {code:RECOVERY_POINT_REQUIRED,error:message,...disk,retryable:true,
    retry_after_seconds:state.retry_after_seconds??1,request_certainty:'declined'};};
  return {blocked,problem,status:({owner=false}={})=>blocked()?{...state,code:RECOVERY_POINT_REQUIRED,...holdDetails(),
    ...(owner&&retainedStageReceipt?{retained_stage:retainedStageReceipt}:{})}:state,attempt,
    assertOpen(){if(blocked())throw Object.assign(new Error(holdDetails().message),{code:RECOVERY_POINT_REQUIRED});}};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(JSON.stringify(verifyServiceRecoveryPoint(JSON.parse(process.argv[2])))); }
  catch(error) {
    const detail=encodeRecoveryCheckFailure(error);
    if(detail)process.stderr.write(detail);
    process.exitCode=1;
  }
}
