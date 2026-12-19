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

function privateDirectory(directory) {
  try { fs.mkdirSync(directory,{mode:0o700}); } catch(error) { if(error.code!=='EEXIST') throw error; }
  const info=fs.lstatSync(directory);
  if(!info.isDirectory()||info.isSymbolicLink()||(info.mode&0o777)!==0o700) throw new Error(RECOVERY_POINT_REQUIRED);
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
    const publish=(candidate,proof)=>{
      const base=path.basename(candidate,'.bak');
      let file=null;
      for(let n=0;n<128;n++){
        const name=`${base}${n?`-${n}`:''}.bak`;
        const next=path.join(parent,name);
        try { fs.linkSync(candidate,next); file=next; break; }
        catch(error){
          if(error.code!=='EEXIST') throw error;
          const a=fs.lstatSync(candidate),b=fs.lstatSync(next);
          // A previous run already published this exact inode and was killed before unlinking the private name.
          if(a.dev===b.dev&&a.ino===b.ino){file=next;break;}
        }
      }
      if(!file)throw new Error(RECOVERY_POINT_REQUIRED);
      syncDirectory(parent);
      fs.unlinkSync(candidate);
      syncDirectory(staged);
      // Linking/unlinking changes the inode metadata. Recheck the published path rather than returning a proof for scratch.
      const finalProof=certify(file);
      if(!finalProof||finalProof.version!==proof.version) throw new Error(RECOVERY_POINT_REQUIRED);
      return finalProof;
    };
    const checkCandidate=file=>{
      let proof;
      try { proof=certify(file); }
      catch(error) {
        if(!['restore_corrupt','restore_unreadable','restore_not_bridge','restore_too_new'].includes(error.code)) throw error;
      }
      if(proof)return publish(file,proof);
      // Only a never-published, unqualified file in this check's private stage is removed.
      fs.unlinkSync(file);
      syncDirectory(staged);
      return null;
    };
    const names=fs.readdirSync(staged);
    if(names.length>1)throw new Error(RECOVERY_POINT_REQUIRED); // the managed writer stages at most one candidate
    for(const name of names){
      const file=path.join(staged,name), stat=fs.lstatSync(file);
      if(!name.startsWith(`${path.basename(dbFile)}.backup-`)||!name.endsWith('.bak')||!stat.isFile()||stat.isSymbolicLink())
        throw new Error(RECOVERY_POINT_REQUIRED);
      const proof=checkCandidate(file);
      if(proof)return proof;
    }
    for(const copy of listCopies(dbFile,supported)) {
      if(!copy.openable||!copy.encrypted)continue;
      try { const proof=certify(copy.path); if(proof)return proof; } catch { /* leave all retained copies untouched */ }
    }
    const name=`${path.basename(dbFile)}.backup-${stampOf(Date.now())}.bak`;
    const out=path.join(staged,name);
    const copy=backup(dbFile,{out,configRoot,witnessRoot,scratchDirectory:scratch});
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
    {timeout:120_000,killSignal:'SIGKILL',maxBuffer:16_384},(error,stdout)=>{
      if(error)return reject(new Error(RECOVERY_POINT_REQUIRED));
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
  let state=required?{state:'checking'}:{state:'not_required'}, flight=null, failures=0;
  let scheduled=false;
  const set=value=>{state=value;onState(value);};
  const blocked=()=>!['verified','not_required'].includes(state.state);
  const holdDetails=()=>{
    const bytes=recoveryDiskEstimate(options.dbFile);
    const message=bytes===null?remedy:`${remedy} Allow at least ${bytes.toLocaleString('en-US')} bytes of free disk for the backup and scratch copy; this estimate comes from the current Store and WAL files and does not include filesystem overhead.`;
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
    }).catch(()=>{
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
  catch { process.exitCode=1; }
}
