import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { backupDatabase, listCopies, restoreDatabase } from './db-backup.mjs';
import { historyState, homeIdOf, latestWitness } from './restore-witness.mjs';
import { readOwnerKey, readSealedHeader, snapshotKey } from './upgrade-snapshot.mjs';
import { legacyRecoveryConfigGeneration, recoveryConfigGeneration } from './service-recovery-custody.mjs';

export const RECOVERY_POINT_REQUIRED = 'recovery_point_unverified';
const remedy = 'New work is on hold until a backup is verified. Run `dalan backup` for this service home; Dalan will check it again.';
const fileIdentity = file => {
  const {dev,ino,size,ctimeNs,mtimeNs} = fs.statSync(file,{bigint:true});
  return [dev,ino,size,ctimeNs,mtimeNs].map(String).join(':');
};
const equal = (a,b) => JSON.stringify(a)===JSON.stringify(b);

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

export function verifyServiceRecoveryPoint(options,{backup=backupDatabase,preview=restoreDatabase}={}) {
  const {dbFile,configRoot,witnessRoot,supported}=options;
  const qualify=file=>{
    try {
      const version=readSealedHeader(file)?.header.config_manifest_version;
      if(version!==2&&version!==3)return null;
      const before=recoveryPointState(options,file,version);
      const plan=preview(dbFile,file,{configRoot,witnessRoot,supported,verifyStaged:true});
      if(!plan.witness.ok||plan.witness.generation!==before.witness)return null;
      const after=recoveryPointState(options,file,version);
      if(!equal(before,after))return null;
      const dir=fs.openSync(path.dirname(file),'r');
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
      return {file,version,state:after};
    } catch { return null; }
  };
  for(const copy of listCopies(dbFile,supported)) {
    if(!copy.openable||!copy.encrypted)continue;
    const proof=qualify(copy.path);
    if(proof)return proof;
  }
  // The normal backup path is beside the Store, not the updater's disposable
  // update-backup directory; it is also discoverable by dalan restore --list.
  const copy=backup(dbFile,{configRoot,witnessRoot});
  const proof=qualify(copy.path);
  if(!proof)throw new Error(RECOVERY_POINT_REQUIRED);
  return proof;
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
      set({state:'held',code:RECOVERY_POINT_REQUIRED,message:remedy,retry_after_seconds:delay/1000});
      retry(delay);
    }).finally(()=>{flight=null;});
    return flight;
  }
  const problem=()=>({code:RECOVERY_POINT_REQUIRED,error:remedy,retryable:true,
    retry_after_seconds:state.retry_after_seconds??1,request_certainty:'declined'});
  return {blocked,problem,status:()=>blocked()?{...state,code:RECOVERY_POINT_REQUIRED,message:remedy}:state,attempt,
    assertOpen(){if(blocked())throw Object.assign(new Error(remedy),{code:RECOVERY_POINT_REQUIRED});}};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(JSON.stringify(verifyServiceRecoveryPoint(JSON.parse(process.argv[2])))); }
  catch { process.exitCode=1; }
}
