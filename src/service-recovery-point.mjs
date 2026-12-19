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

const recoveryFileIdentity=({dev,ino,size,ctimeNs,mtimeNs})=>[dev,ino,size,ctimeNs,mtimeNs].map(String).join(':');
const fileIdentity=file=>recoveryFileIdentity(fs.statSync(file,{bigint:true}));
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

function certifyPublishedRecoveryCopy(file,parent,certify,expected=null,io=fs) {
  const sameNode=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
  const held=()=>operatorError(`The retained backup ${file} was kept unchanged, but its exact published name could not be synced and verified. New work remains on hold until its custody or an independent recovery point is confirmed.`);
  let directory,copy,readbackError;
  try {
    try {
      if(path.dirname(file)!==parent)throw held();
      directory=io.openSync(parent,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_DIRECTORY);
      const namespace=io.fstatSync(directory,{bigint:true});
      if(!namespace.isDirectory()||!sameNode(namespace,io.lstatSync(parent,{bigint:true})))throw held();
      copy=io.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      const version=io.fstatSync(copy,{bigint:true});
      const fileId=recoveryFileIdentity(version);
      const stillExact=()=> {
        const named=io.lstatSync(file,{bigint:true}),pathParent=io.lstatSync(parent,{bigint:true});
        return pathParent.isDirectory()&&sameNode(namespace,pathParent)&&named.isFile()&&
          recoveryFileIdentity(named)===fileId&&recoveryFileIdentity(io.fstatSync(copy,{bigint:true}))===fileId;
      };
      if(!version.isFile()||expected&&!sameNode(version,expected)||!stillExact())throw held();
      // File visibility, a valid header and a witness aren't a success receipt
      // for this directory entry: a previous fsync after link may have failed.
      io.fsyncSync(directory);
      if(!stillExact())throw held();
      let proof;
      try {proof=certify(file);} catch(error) {readbackError=error;throw error;}
      if(!proof)return null;
      if(proof.state.file_id!==fileId||!stillExact())throw held();
      return proof;
    } finally {
      try {if(copy!==undefined)io.closeSync(copy);}
      finally {if(directory!==undefined)io.closeSync(directory);}
    }
  } catch(error) {
    if(error===readbackError||error?.operatorDetail)throw error;
    throw held();
  }
}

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
      // The checkpoint names this basename. Do not redirect it to an
      // alternate suffix or remove the staged name based on a filename scan.
      const file=path.join(parent,path.basename(candidate));
      const stagedBefore=fs.lstatSync(candidate,{bigint:true});
      const sameInode=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
      let linked=stagedBefore;
      try {fs.linkSync(candidate,file);}
      catch(error) {
        if(error.code!=='EEXIST')throw operatorError(`Publication of ${file} was not confirmed. The staged copy ${candidate} was kept unchanged; verify exact custody before retrying.`);
        const existing=fs.lstatSync(file,{bigint:true});
        if(!existing.isFile()||existing.isSymbolicLink()||existing.size!==stagedBefore.size||
            !sameInode(existing,stagedBefore)&&contentHash(file)!==contentHash(candidate))
          throw operatorError(`The staged copy ${candidate} was kept; its exact publication name is occupied by a different copy. New work stays on hold until an independently qualifying recovery point is available.`);
        linked=existing;
      }
      // Recheck the exact synced published name rather than using staging proof.
      let finalProof=null,recheckError=null;
      try {finalProof=certifyPublishedRecoveryCopy(file,parent,certify,linked);}
      catch(error) {if(error?.operatorDetail)throw error;recheckError=error;}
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
      // Only remove a redundant staged name after exact readback of its
      // already durable same-inode published name. Keep a distinct inode.
      if(sameInode(linked,stagedBefore)&&sameInode(linked,fs.lstatSync(file,{bigint:true}))&&
          sameInode(linked,fs.lstatSync(candidate,{bigint:true}))) {
        fs.unlinkSync(candidate);syncDirectory(staged);
        // Dropping the redundant link changes inode metadata; the prior
        // certificate cannot be the proof returned to the service gate.
        let settled;
        try {settled=certifyPublishedRecoveryCopy(file,parent,certify,linked);} catch { /* keep the durable published name */ }
        if(!settled||settled.version!==proof.version)
          throw operatorError(`The exact published copy ${file} was kept. Its post-cleanup readback is unconfirmed; new work remains on hold.`);
        return settled;
      }
      return finalProof;
    };
    const checkCandidate=file=>{
      let proof;
      try {proof=certify(file);}
      catch(error) {
        if(!['restore_corrupt','restore_unreadable','restore_not_bridge','restore_too_new'].includes(error.code))throw error;
      }
      return proof?publish(file,proof):null;
    };
    const names=fs.readdirSync(staged).sort();
    for(const name of names){
      const file=path.join(staged,name),stat=fs.lstatSync(file);
      if(!name.startsWith(`${path.basename(dbFile)}.backup-`)||!name.endsWith('.bak')||!stat.isFile()||stat.isSymbolicLink())
        throw operatorError(`The private recovery staging folder holds an unqualified entry: ${file}. It was kept unchanged. Verify custody before changing it.`);
    }
    let stagedHold=null;
    for(const name of names) {
      try {
        const proof=checkCandidate(path.join(staged,name));
        if(proof)return proof; // A verified copy says nothing about any sibling.
      } catch(error) {stagedHold??=error;}
    }
    for(const copy of listCopies(dbFile,supported)) {
      if(!copy.openable||!copy.encrypted)continue;
      try {const proof=certifyPublishedRecoveryCopy(copy.path,parent,certify);if(proof)return proof;}
      catch(error) {if(!stagedHold||(!stagedHold.operatorDetail&&error?.operatorDetail))stagedHold=error;}
    }
    if(stagedHold?.operatorDetail)throw stagedHold;
    if(names.length)throw operatorError(`The staged copy ${path.join(staged,names[0])} was kept unchanged. Provide an independently qualifying retained recovery point or confirm exact custody before retrying. New work remains on hold.`);
    // The backup can checkpoint the staged name before it is published beside
    // the Store. Persist the whole staging namespace before allowing that.
    syncDirectory(staged);syncDirectory(root);syncDirectory(parent);
    const name=`${path.basename(dbFile)}.backup-${stampOf(Date.now())}.bak`;
    const out=path.join(staged,name);
    let copy;
    try {copy=backup(dbFile,{out,configRoot,witnessRoot,scratchDirectory:scratch});}
    catch(error) {
      if(error.code==='backup_copy_reconciliation_required')throw operatorError(error.message);
      throw error;
    }
    if(copy.path!==out)throw new Error(RECOVERY_POINT_REQUIRED);
    const proof=checkCandidate(out);
    if(!proof)throw new Error(RECOVERY_POINT_REQUIRED);
    return proof;
  } finally {
    try { if(fs.lstatSync(scratch,{throwIfNoEntry:false})?.isDirectory()) fs.rmSync(scratch,{recursive:true,force:true}); }
    finally { unlock(); }
  }
}

function isolatedCheck(options) {
  return new Promise((resolve,reject)=>execFile(process.execPath,[fileURLToPath(import.meta.url),JSON.stringify(options)],
    {timeout:120_000,killSignal:'SIGKILL',maxBuffer:16_384},(error,stdout,stderr)=>{
      if(error){
        const detail=typeof stderr==='string'?stderr.trim().slice(0,1024):'';
        return reject(detail?operatorError(detail):new Error(RECOVERY_POINT_REQUIRED));
      }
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
  let state=required?{state:'checking'}:{state:'not_required'}, flight=null, failures=0, operatorDetail=null;
  let scheduled=false;
  const set=value=>{state=value;onState(value);};
  const blocked=()=>!['verified','not_required'].includes(state.state);
  const holdDetails=()=>{
    const bytes=recoveryDiskEstimate(options.dbFile);
    const base=operatorDetail?`${operatorDetail} ${remedy}`:remedy;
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
      set({state:'verified',witness_generation:proof.state.witness,backup:path.basename(proof.file)});
    }).catch(error=>{
      operatorDetail=typeof error?.operatorDetail==='string'?error.operatorDetail:null;
      const delay=Math.min(900_000,15_000*2**Math.min(failures++,6));
      set({state:'held',code:RECOVERY_POINT_REQUIRED,...holdDetails(),retry_after_seconds:delay/1000});
      retry(delay);
    }).finally(()=>{flight=null;});
    return flight;
  }
  const problem=()=>{const {message,...disk}=holdDetails();return {code:RECOVERY_POINT_REQUIRED,error:message,...disk,retryable:true,
    retry_after_seconds:state.retry_after_seconds??1,request_certainty:'declined'};};
  return {blocked,problem,status:()=>blocked()?{...state,code:RECOVERY_POINT_REQUIRED,...holdDetails()}:state,attempt,
    assertOpen(){if(blocked())throw Object.assign(new Error(holdDetails().message),{code:RECOVERY_POINT_REQUIRED});}};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(JSON.stringify(verifyServiceRecoveryPoint(JSON.parse(process.argv[2])))); }
  catch(error) {
    if(typeof error?.operatorDetail==='string')process.stderr.write(error.operatorDetail);
    process.exitCode=1;
  }
}
