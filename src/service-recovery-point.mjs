import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { backupDatabase, listCopies, restoreDatabase } from './db-backup.mjs';
import { homeIdOf, latestBackupWitness, backupCheckpointPresence, witnessedBackupCopies } from './restore-witness.mjs';
import { readOwnerKey, readSealedHeader, snapshotKey } from './upgrade-snapshot.mjs';
import { acquirePrivateLock } from './service-update-lock.mjs';
import { stampOf } from './pre-migration-backup.mjs';
import { legacyRecoveryConfigGeneration, recoveryConfigGeneration, supportedRecoveryConfigManifest } from './service-recovery-custody.mjs';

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
  // Mutable live facts do not form the retained snapshot identity.
  const key=snapshotKey(readOwnerKey(dbFile));
  let config;
  try {
    config=version===2?legacyRecoveryConfigGeneration(configRoot,key):recoveryConfigGeneration(configRoot,key,version);
  } finally { key.fill(0); }
  if(!config)throw new Error(RECOVERY_POINT_REQUIRED);
  const witness=latestBackupWitness(witnessRoot,homeIdOf(dbFile));
  if(!witness)throw new Error(RECOVERY_POINT_REQUIRED);
  return {file_id,config,witness:witness.witness_generation};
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
    const moved=(detail,file,before)=>Object.assign(
      operatorError(`The staged backup ${path.basename(file)} was kept after ${detail}; the next check will re-verify it before taking a fresh backup if needed.`),
      {recoveryMovement:true,file_id:before.file_id});
    const certify=file=>{
      const header=readSealedHeader(file)?.header, version=header?.config_manifest_version;
      if(!supportedRecoveryConfigManifest(version))return null;
      const before=recoveryPointState(options,file,version);
      const plan=preview(dbFile,file,{configRoot,witnessRoot,supported,verifyAdmissionSnapshot:true,scratchDirectory:scratch});
      // The read-only preview checks authenticated sealing, schema and SQLite
      // integrity before comparing configuration. Do not reclassify other errors.
      if(!plan.witness.ok){
        if(header.config_generation&&plan.witness.code==='restore_config_unverified')
          throw moved('an owner configuration change',file,before);
        if(plan.witness.code==='restore_unverified'&&plan.witness.reason==='admission_snapshot_unverified'){
          // Only a signed record of these validated bytes can explain a
          // supersession. Missing evidence or an unrelated digest stays held.
          const homeId=homeIdOf(dbFile);
          const old=witnessedBackupCopies(witnessRoot,homeId).get(path.basename(file));
          const latest=latestBackupWitness(witnessRoot,homeId);
          if(old?.kind==='backup'&&old.witness_generation<latest?.witness_generation&&
            old.schema===header.schema&&old.history_digest===header.history_digest&&
            old.issuer_generation===header.issuer_generation)
            throw moved('a newer witnessed backup',file,before);
        }
        return null;
      }
      const after=recoveryPointState(options,file,version);
      if(before.file_id!==after.file_id)throw new Error(RECOVERY_POINT_REQUIRED);
      if(plan.witness.generation!==before.witness||before.witness!==after.witness||before.config!==after.config)
        throw moved('a verified-state change during preview',file,before);
      return {file,version,state:after,abandoned_uploads:plan.witness.abandoned_uploads};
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
    const discardUnreferenced=file=>{
      const observed=backupCheckpointPresence(witnessRoot,homeIdOf(dbFile),path.basename(file));
      if(observed!=='absent')throw operatorError(`The exact staged backup ${file} was kept; its checkpoint is present or cannot be ruled out. Reconcile the witness before discarding or replacing it.`);
      fs.unlinkSync(file);
      syncDirectory(staged);
    };
    const retainedThisCheck=new Set();
    const keepWitnessedAlias=(file,error)=>{
      const name=path.basename(file), destination=path.join(parent,name);
      if(fileIdentity(file)!==error.file_id||
        backupCheckpointPresence(witnessRoot,homeIdOf(dbFile),name)!=='present')throw error;
      try {fs.linkSync(file,destination);}
      catch(linkError){
        if(linkError.code!=='EEXIST')throw error;
        const a=fs.lstatSync(file),b=fs.lstatSync(destination);
        if(!b.isFile()||a.dev!==b.dev||a.ino!==b.ino)throw error;
      }
      // The normal backup directory now has the same bytes and exact name
      // recorded by the signed witness. Never delete the only copy or edit the witness.
      syncDirectory(parent);
      fs.unlinkSync(file);
      syncDirectory(staged);
      retainedThisCheck.add(destination);
    };
    const checkCandidate=(file,alreadyKept=false)=>{
      let proof;
      try { proof=certify(file); }
      catch(error) {
        if(error.recoveryMovement&&alreadyKept){keepWitnessedAlias(file,error);return null;}
        if(!['restore_corrupt','restore_unreadable','restore_not_bridge','restore_too_new'].includes(error.code)) throw error;
      }
      if(proof)return publish(file,proof);
      // A failed verification is not evidence that the witness did not link.
      discardUnreferenced(file);
      return null;
    };
    const names=[];
    const candidatePrefix=`${path.basename(dbFile)}.backup-`;
    // A sealer can be killed before removing its temporary sibling. Do not
    // read, remove or publish it: it may still be open in another process.
    for(const name of fs.readdirSync(staged).sort()){
      const file=path.join(staged,name);
      const stat=fs.lstatSync(file,{throwIfNoEntry:false});
      if(name.startsWith(candidatePrefix)&&/^\d{8}T\d{6}Z(?:-[1-9]\d*)?\.bak\.snapshot-[1-9]\d*-[0-9a-f]{16}\.tmp$/.test(name.slice(candidatePrefix.length))
        &&(!stat||(stat.isFile()&&!stat.isSymbolicLink())))continue;
      if(!stat?.isFile()||stat.isSymbolicLink()||!name.startsWith(candidatePrefix)||!name.endsWith('.bak'))
        throw operatorError(`The private recovery staging folder holds an entry Dalan did not write: ${file}. Remove that entry, then let the recovery check run again.`);
      names.push(name);
    }
    let stagedProof=null;
    for(const name of names){
      const file=path.join(staged,name);
      if(stagedProof){
        // A qualified candidate does not confer permission to discard a
        // different candidate whose checkpoint remains unknown.
        discardUnreferenced(file); continue;
      }
      stagedProof=checkCandidate(file,true);
    }
    if(stagedProof)return stagedProof;
    for(const copy of listCopies(dbFile,supported)) {
      if(!copy.openable||!copy.encrypted||retainedThisCheck.has(copy.path))continue;
      try { const proof=certify(copy.path); if(proof)return proof; } catch { /* leave all retained copies untouched */ }
    }
    // At most one fresh backup per check; the gate owns capped retry backoff.
    // Do not reuse the retained candidate's witness name, even in the same second.
    const now=Date.now(), prefix=`${path.basename(dbFile)}.backup-${stampOf(now)}`;
    let out;
    for(let n=0;n<128;n++){
      const name=`${prefix}${n?'-'+n:''}.bak`;
      if(!fs.lstatSync(path.join(parent,name),{throwIfNoEntry:false})&&!fs.lstatSync(path.join(staged,name),{throwIfNoEntry:false})){
        out=path.join(staged,name);break;
      }
    }
    if(!out)throw operatorError('No unused backup name is available for this check; existing copies were kept.');
    const copy=backup(dbFile,{out,now,configRoot,witnessRoot,scratchDirectory:scratch});
    if(copy.path!==out)throw new Error(RECOVERY_POINT_REQUIRED);
    const proof=checkCandidate(out);
    if(!proof)throw new Error(RECOVERY_POINT_REQUIRED);
    return proof;
  } finally {
    try { if(fs.lstatSync(scratch,{throwIfNoEntry:false})?.isDirectory()) fs.rmSync(scratch,{recursive:true,force:true}); }
    finally { unlock(); }
  }
}

// The child can inspect existing copies, build a new point, rehearse it and
// recheck the published copy. Keep a floor for small Stores and a hard bound
// for a wedged child; count WAL bytes in the input sizing.
function recoveryCheckTimeout(dbFile) {
  const bytes=recoveryDiskEstimate(dbFile);
  if(bytes===null)return 120_000;
  const gib=bytes/(2*1024**3);
  return Math.min(1_800_000,120_000+Math.ceil(gib*180_000));
}

export function runIsolatedRecoveryCheck(options,launch=execFile) {
  const timeout=recoveryCheckTimeout(options.dbFile);
  return new Promise((resolve,reject)=>launch(process.execPath,[fileURLToPath(import.meta.url),JSON.stringify(options)],
    {timeout,killSignal:'SIGKILL',maxBuffer:16_384},(error,stdout,stderr)=>{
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

export function createRecoveryPointGate(options,{required,canCheck,check=runIsolatedRecoveryCheck,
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
      if(!canCheck())throw new Error(RECOVERY_POINT_REQUIRED);
      if(!confirm(proof))throw operatorError('The verified backup was kept but its admission proof changed before the gate could open. The next check will re-verify it.');
      set({state:'verified',witness_generation:proof.state.witness,backup:path.basename(proof.file),
        ...(proof.abandoned_uploads?{abandoned_uploads:proof.abandoned_uploads}:{})});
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
