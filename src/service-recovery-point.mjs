import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { backupDatabase, listCopies, restoreDatabase } from './db-backup.mjs';
import { historyState, homeIdOf, latestBackupWitness, latestWitness, backupCheckpointPresence } from './restore-witness.mjs';
import { readOwnerKey, readSealedHeader, snapshotKey } from './upgrade-snapshot.mjs';
import { acquirePrivateLock } from './service-update-lock.mjs';
import { stampOf } from './pre-migration-backup.mjs';
import { legacyRecoveryConfigGeneration, recoveryConfigGeneration } from './service-recovery-custody.mjs';

import { writeAtomic } from './as-files.mjs';

export const MANAGED_RECOVERY_POINT_ENFORCED = false;
const REPORT_ONLY_RETRY_MS = 6*60*60*1000;
const REPORT_SETTINGS_RETRY_MS = 10*60*1000;
// A backup that moved during its check says nothing about the backup, so the check looks again soon. Each look reads and writes the
// whole database, so one run of the service does that at most this often; after that the six hours apply again.
const REPORT_CHANGED_RETRY_MS = 15*60*1000;
const REPORT_CHANGED_TRIES = 3;
// A check that the service's own stop ended says nothing about the backup either.
const REPORT_INTERRUPTED_RETRY_MS = 15*60*1000;
const SHORT_RETRIES=Object.freeze({
  owner_configuration_changed:{ms:REPORT_SETTINGS_RETRY_MS,detail:'Owner settings changed during the backup check; retrying.'},
  backup_changed:{ms:REPORT_CHANGED_RETRY_MS,detail:'The backup or its record changed during the check, for example because another backup was made; retrying.'},
});
const shortRetryMs=(kind,value)=>Object.hasOwn(SHORT_RETRIES,kind??'')&&Number.isSafeInteger(value)&&value>0&&value<=SHORT_RETRIES[kind].ms;
const MOVED_DURING_CHECK=new Set(['recovery_backup_changed','recovery_witness_changed']);
const reportRetryMs=value=>Number.isSafeInteger(value)&&value>0&&value<=REPORT_ONLY_RETRY_MS;
const reportRemedy = 'The backup check has not verified a recovery point. Run `dalan backup` for this service home if a fresh backup is needed.';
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
// The login-token snapshot goes into the caller's scratch folder (the check's own private one), never the system temp folder; without one, beside the database.
function reportRecoveryPointState({dbFile,configRoot,witnessRoot},file,version,{scratchDirectory=path.dirname(dbFile)}={}) {
  const file_id=fileIdentity(file),key=snapshotKey(readOwnerKey(dbFile));
  const config=version===2?legacyRecoveryConfigGeneration(configRoot,key):recoveryConfigGeneration(configRoot,key,{version,scratchDirectory});
  if(!config)throw new Error(RECOVERY_POINT_REQUIRED);
  const witness=latestBackupWitness(witnessRoot,homeIdOf(dbFile));
  if(!witness)throw new Error(RECOVERY_POINT_REQUIRED);
  return {file_id,config,witness:witness.witness_generation};
}

export function recoveryPointState({dbFile,configRoot,witnessRoot},file,version,{scratchDirectory=path.dirname(dbFile)}={}) {
  const file_id=fileIdentity(file);
  const live=historyState(dbFile);
  const key=snapshotKey(readOwnerKey(dbFile));
  let config;
  try {
    config=version===2?legacyRecoveryConfigGeneration(configRoot,key):recoveryConfigGeneration(configRoot,key,{version,scratchDirectory});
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

const receiptFile=root=>path.join(root,'report-check-at'), interruptedFile=root=>path.join(root,'report-check-interrupted');
// The time in one of these two files, or null when it is missing or not a private file of this user with one time in it.
function readCheckTime(file) {
  try {
    const st=fs.lstatSync(file);
    if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o777)!==0o600||st.nlink!==1||st.size>32)return null;
    const text=fs.readFileSync(file,'utf8').trim();
    return /^\d+$/.test(text)&&Number.isSafeInteger(Number(text))?Number(text):null;
  } catch { return null; }
}
// The same lock as the check serializes its reservation. Recording a start
// first also prevents a restart or killed check from immediately repeating I/O.
function reserveReportCheck(root,now) {
  const file=receiptFile(root);
  const dir=fs.lstatSync(root);
  if(dir.uid!==process.getuid())throw operatorError('The report-only backup check folder is not owned by the service user.');
  const st=fs.lstatSync(file,{throwIfNoEntry:false});
  const at=now();
  if(!Number.isSafeInteger(at)||at<0)throw operatorError('The report-only backup check could not establish the current time.');
  if(st) {
    if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o777)!==0o600||st.nlink!==1||st.size>32)
      throw operatorError('The report-only backup check cooldown receipt is not a private regular file.');
    const previous=fs.readFileSync(file,'utf8').trim();
    if(!/^\d+$/.test(previous)||!Number.isSafeInteger(Number(previous)))
      throw operatorError('The report-only backup check cooldown receipt is unreadable.');
    // The note names the start that a stop of the service ended. It counts for that start only, so nothing has to delete it.
    const interrupted=readCheckTime(interruptedFile(root))===Number(previous);
    const remaining=(interrupted?REPORT_INTERRUPTED_RETRY_MS:REPORT_ONLY_RETRY_MS)-(at-Number(previous));
    if(remaining>0)
      throw Object.assign(operatorError('The report-only backup check is in its cooldown after the previous attempt.'),
        reportRetryMs(remaining)?{reportRetryMs:remaining,reportRetryKind:interrupted?'interrupted':'cooldown'}:{});
  }
  writeAtomic(file,`${at}\n`);
  return file;
}

// A report-only check never adds a second several-GB copy while an earlier
// published copy is still kept unverified: each six-hour retry would otherwise
// leave one more copy beside the database until the disk fills.
// A copy that only fell behind because the owner changed a setting can never verify again. Its name is returned: the check
// makes one new copy, which then takes its place.
function refuseWhileKeptCopyUnverified(root,parent) {
  let kept=null,note=null;
  try { note=JSON.parse(fs.readFileSync(path.join(root,'last-publish-note.json'),'utf8'));kept=note?.file; } catch { return null; }
  if(typeof kept!=='string'||kept!==path.basename(kept))return null;
  if(!fs.lstatSync(path.join(parent,kept),{throwIfNoEntry:false})?.isFile())return null;
  if(note.settings_changed===true)return kept;
  throw operatorError(`The backup ${path.join(parent,kept)} from an earlier check is kept but has not verified, so the report-only check will not make another copy. Remove that file or run \`dalan backup\` to make a new one.`);
}

// The same child holds owner.sqlite across backupDatabase and its synchronous
// seal publication. A process ID is only part of the writer's filename.
function isManagedSealerLeftover(staged, name, dbFile, stat) {
  const prefix=`${path.basename(dbFile)}.backup-`;
  if(!name.startsWith(prefix))return false;
  const matched=/^(\d{8}T\d{6}Z\.bak)\.snapshot-[1-9]\d*-[a-f0-9]{16}\.tmp$/.exec(name.slice(prefix.length));
  if(!matched||typeof process.getuid!=='function')return false;
  const uid=process.getuid();
  const directory=fs.lstatSync(staged);
  const isOwnPrivate=info=>info?.isFile()&&!info.isSymbolicLink()&&info.uid===uid&&(info.mode&0o777)===0o600;
  if(!directory.isDirectory()||directory.isSymbolicLink()||directory.uid!==uid||(directory.mode&0o777)!==0o700||!isOwnPrivate(stat))return false;
  if(stat.nlink===1)return true;
  if(stat.nlink!==2)return false;
  const destination=fs.lstatSync(path.join(staged,prefix+matched[1]),{throwIfNoEntry:false});
  return isOwnPrivate(destination)&&destination.nlink===2&&destination.dev===stat.dev&&destination.ino===stat.ino;
}

export function verifyServiceRecoveryPoint(options,{backup=backupDatabase,preview=restoreDatabase,now=Date.now}={}) {
  const {dbFile,configRoot,witnessRoot,supported,reportOnly=false,retryChanged=false}=options;
  const parent=path.dirname(dbFile), root=path.join(parent,'.service-recovery-work');
  privateDirectory(root);
  const unlock=acquirePrivateLock(path.join(root,'owner.sqlite'),'another recovery point check is running');
  const staged=path.join(root,'candidate'), scratch=path.join(root,'scratch');
  let cooldownFile=null, verified=false, scratchOwned=false, shortRetry=null;
  // The newest backup record this check knows of. When it names another one at the end, another backup was made meanwhile.
  const newestRecord=()=>{ try { return latestBackupWitness(witnessRoot,homeIdOf(dbFile))?.witness_generation??null; } catch { return null; } };
  let knownRecord=null;
  const accept=proof=>{verified=true;return proof;};
  // The copy of an earlier check that a changed setting made useless; the next copy that this check publishes takes its place.
  let outdated=null;
  try {
    if(reportOnly)cooldownFile=reserveReportCheck(root,now);
    knownRecord=newestRecord();
    privateDirectory(staged);
    privateDirectory(scratch);
    // This is only the scratch directory of the single managed check, not the
    // Store root or any scratch owned by manual backup, restore or updater work.
    fs.rmSync(scratch,{recursive:true});
    privateDirectory(scratch);
    scratchOwned=true;
    const deadline=performance.now()+19*60_000;
    // A newly sealed or just-certified copy has already matched the settings.
    // A config refusal on that copy, unlike an arbitrary retained copy, means the settings moved.
    const certify=(file,{knownConfig=false}={})=>{
      const version=readSealedHeader(file)?.header.config_manifest_version;
      if(version!==2&&version!==3&&version!==4)return null;
      const stateOf=reportOnly?reportRecoveryPointState:recoveryPointState;
      const before=stateOf(options,file,version,{scratchDirectory:scratch});
      const verifyStagedTimeoutMs=Math.max(0,Math.min(180_000,Math.floor(deadline-performance.now())));
      const plan=preview(dbFile,file,{configRoot,witnessRoot,supported,verifyStaged:!reportOnly,
        verifyAdmissionSnapshot:reportOnly,verifyStagedTimeoutMs,scratchDirectory:scratch});
      if(!plan.witness.ok) {
        const code=plan.witness.code;
        if(['restore_artifact_unverified','restore_config_unverified','restore_check_timeout','restore_check_failed'].includes(code)||code?.startsWith('token_store_'))
          throw Object.assign(new Error(RECOVERY_POINT_REQUIRED),{code,
            ...(knownConfig&&code==='restore_config_unverified'?{ownerConfigurationChanged:true}:{})});
        return null;
      }
      if(plan.witness.generation!==before.witness)return null;
      const after=stateOf(options,file,version,{scratchDirectory:scratch});
      if(!equal(before,after)) {
        const code=before.file_id!==after.file_id?'recovery_backup_changed':
          before.config!==after.config?'restore_config_unverified':
          before.witness!==after.witness?'recovery_witness_changed':'recovery_serving_state_changed';
        const onlyConfigChanged=before.config!==after.config&&equal({...before,config:after.config},after);
        throw Object.assign(new Error(RECOVERY_POINT_REQUIRED),{code,
          ...(onlyConfigChanged?{ownerConfigurationChanged:true}:{})});
      }
      return {file,version,state:after};
    };
    const contentHash=file=>{
      const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      try {
        const before=fs.fstatSync(fd,{bigint:true});
        if(!before.isFile()||before.uid!==BigInt(process.getuid()))throw new Error(RECOVERY_POINT_REQUIRED);
        const hash=createHash('sha256'),buffer=Buffer.alloc(256*1024);
        let count=0n;
        for(let n;(n=fs.readSync(fd,buffer,0,buffer.length,null))>0;) {
          count+=BigInt(n);
          if(count>before.size)throw new Error(RECOVERY_POINT_REQUIRED);
          hash.update(buffer.subarray(0,n));
        }
        const after=fs.fstatSync(fd,{bigint:true}),at=fs.lstatSync(file,{bigint:true});
        const stamp=s=>[s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs,s.uid,s.mode].join(':');
        if(count!==before.size||stamp(after)!==stamp(before)||stamp(at)!==stamp(before))throw new Error(RECOVERY_POINT_REQUIRED);
        return hash.digest('hex');
      } finally {fs.closeSync(fd);}
    };
    const publish=(candidate,proof)=>{
      const base=path.basename(candidate,'.bak');
      let file=null,made=null;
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
        try { fs.linkSync(candidate,next); file=next; made=path.basename(next); break; }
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
      if(outdated&&made&&made!==outdated) {
        // The new copy is sealed, recorded as the newest and proved in staging. Only the check's own older copy goes.
        const old=path.join(parent,outdated),stat=fs.lstatSync(old,{throwIfNoEntry:false});
        if(stat?.isFile()&&stat.nlink===1&&stat.uid===process.getuid()){fs.unlinkSync(old);syncDirectory(parent);}
        outdated=null;
      }
      // Linking/unlinking changes the inode metadata. Recheck the published path rather than returning a proof for scratch.
      let finalProof=null,recheckError=null;
      try { finalProof=certify(file,{knownConfig:true}); } catch(error) { recheckError=error; }
      if(!finalProof||finalProof.version!==proof.version){
        // Keep the published copy: it certified in staging and deleting a
        // sealed backup on a state-movement race could lose the only point.
        // Record why it is not yet trusted so the hold is explainable, and
        // let the next check re-verify the retained copy in place.
        const reason=`published copy kept after the post-publish recheck did not verify${recheckError?` (${recheckError.code??'error'})`:''}; the next recovery check will re-verify it in place`;
        try {
          fs.writeFileSync(path.join(root,'last-publish-note.json'),
            JSON.stringify({file:path.basename(file),reason,at:new Date().toISOString(),...(recheckError?.ownerConfigurationChanged===true&&made===path.basename(file)?{settings_changed:true}:{})})+'\n',{mode:0o600});
        } catch { /* the note explains the hold; failing to write it must not delete the copy */ }
        throw Object.assign(operatorError(`The backup ${file} was published and kept, but its post-publish recheck did not verify, so ${reportOnly?'the backup check remains unverified':'new work stays on hold'} until the next recovery check re-verifies it. ${reason}.`),
          {ownerConfigurationChanged:recheckError?.ownerConfigurationChanged===true,movedDuringCheck:MOVED_DURING_CHECK.has(recheckError?.code)});
      }
      return finalProof;
    };
    const discard=file=>{fs.unlinkSync(file);syncDirectory(staged);};
    // The newest signed backup record may name a staged copy. Until a newer backup is recorded, that copy is the
    // newest recovery point, verified or not, so it is never deleted. A record that cannot be read may name any copy.
    const recordedName=()=>{
      try { return latestBackupWitness(witnessRoot,homeIdOf(dbFile))?.copy??null; } catch { return null; }
    };
    // Records without a head name no newest copy, but a new backup completes them.
    const headMissing=()=>{
      try { latestBackupWitness(witnessRoot,homeIdOf(dbFile)); return false; } catch(error) { return error.headMissing===true; }
    };
    const mayBeNewest=file=>{
      const name=path.basename(file),newest=recordedName();
      return newest===null?backupCheckpointPresence(witnessRoot,homeIdOf(dbFile),name)!=='absent':newest===name;
    };
    const checkCandidate=(file,{fresh=false}={})=>{
      let proof,code,ownerConfigurationChanged=false;
      try { proof=certify(file,{knownConfig:fresh}); }
      catch(error) {
        // The first backup of this home stopped before its record was complete, so nothing vouches for this copy yet. With no record
        // it goes; with records but no head it stays until the next backup is recorded.
        const unrecorded=error.code==='restore_unverified'&&(error.reason==='restore_witness_missing'||error.headMissing===true);
        if(!unrecorded&&!['restore_corrupt','restore_unreadable','restore_not_bridge','restore_too_new','restore_artifact_unverified',
          'restore_config_unverified','restore_check_timeout','restore_check_failed'].includes(error.code)&&!error.code?.startsWith('token_store_')) throw error;
        code=unrecorded?error.reason:error.code;
        ownerConfigurationChanged=error.ownerConfigurationChanged===true;
      }
      if(proof)return publish(file,proof);
      // Only a never-published, unqualified file in this check's private stage is removed.
      // A stop during sealing leaves exactly such a partial file; keeping it would
      // wedge every later report-only check until an operator deleted it.
      if(mayBeNewest(file)) {
        // An earlier kept copy does not stop this check from making a new one, which then replaces it.
        if(reportOnly&&fresh)throw Object.assign(operatorError(`The staged backup ${file} did not verify (${code??'restore_unverified'}). It was kept because the newest backup record names it; the next check makes a new one.`),{ownerConfigurationChanged});
        return null;
      }
      discard(file);
      // Report-only makes at most one several-GB copy per attempt: the next copy waits for the next check.
      if(reportOnly)throw Object.assign(operatorError(`The staged backup ${path.basename(file)} did not verify and was removed (${code??'restore_unverified'}); the next check makes a new one.`),{ownerConfigurationChanged});
      return null;
    };
    const names=[];
    for(const name of fs.readdirSync(staged).sort()){
      const file=path.join(staged,name), stat=fs.lstatSync(file);
      if(isManagedSealerLeftover(staged,name,dbFile,stat)){
        // Under the check lock, clean only the abandoned stage name; a sealed .bak stays put.
        // Manual backup destinations are refused within this private workspace.
        fs.unlinkSync(file);
        syncDirectory(staged);
        continue;
      }
      if(!name.startsWith(`${path.basename(dbFile)}.backup-`)||!name.endsWith('.bak')||!stat.isFile()||stat.isSymbolicLink())
        throw operatorError(`The private recovery staging folder holds an entry Dalan did not write: ${file}. Remove that entry, then let the recovery check run again.`);
      names.push(name);
    }
    // A check stopped between a new copy and the clean-up can leave the newest recorded copy and others: only that one matters.
    // Without a head no record says which copy is newest. None of them was ever published, so only the last one stays: repeated stops
    // during the first backup then never hold more than one unfinished copy beside the one being made.
    const newest=names.length>1?recordedName()??(headMissing()?names.at(-1):null):null;
    if(names.includes(newest))for(const name of names.splice(0,names.length,newest))if(name!==newest)discard(path.join(staged,name));
    if(reportOnly&&names.length>1)throw operatorError('Existing recovery staging files were kept; the report-only check will not allocate another staged backup.');
    let stagedProof=null;
    for(const name of names){
      const file=path.join(staged,name);
      if(stagedProof){
        // A qualifying candidate already published; remaining staged copies
        // the service wrote are stale duplicates of the private stage.
        if(!mayBeNewest(file))discard(file);
        continue;
      }
      stagedProof=checkCandidate(file);
    }
    if(stagedProof)return accept(stagedProof);
    // A full look unpacks the whole copy, several GB each. The report-only check accepts only a backup with exactly the history that the newest
    // backup record names (checkAdmissionSnapshot), and the header of a copy already says both. The header is not yet proved here, so it may
    // only rule a copy out: one that says the right thing still gets the full look.
    // An update makes its own backup just after it starts this service. When that one is recorded meanwhile, look again instead of making another.
    const newestBackup=()=>{
      if(!reportOnly)return null;
      try { return latestBackupWitness(witnessRoot,homeIdOf(dbFile)); } catch { return null; /* the full look says what is wrong with the record */ }
    };
    for(let round=0,newest=newestBackup();round<3;round++) {
      for(const copy of listCopies(dbFile,supported)) {
        if(!copy.openable||!copy.encrypted)continue;
        const header=newest&&readSealedHeader(copy.path)?.header;
        if(newest&&(header?.kind!=='backup'||header.history_digest!==newest.history_digest))continue;
        try { const proof=certify(copy.path); if(proof)return accept(proof); } catch { /* leave all retained copies untouched */ }
      }
      const now=newestBackup();
      if(!now||now.witness_generation===newest?.witness_generation)break;
      newest=now;
    }
    outdated=reportOnly?refuseWhileKeptCopyUnverified(root,parent):null;
    const name=`${path.basename(dbFile)}.backup-${stampOf(now())}.bak`;
    const out=path.join(staged,name);
    const copy=backup(dbFile,{out,configRoot,witnessRoot,scratchDirectory:scratch,managedCheck:true});
    if(copy.path!==out)throw new Error(RECOVERY_POINT_REQUIRED);
    if(recordedName()===name)knownRecord=newestRecord();
    // The new copy is sealed and recorded, so an older staged copy is no longer the newest recovery point.
    if(recordedName()===name)for(const old of names)if(old!==name&&fs.existsSync(path.join(staged,old)))discard(path.join(staged,old));
    const proof=checkCandidate(out,{fresh:true});
    if(!proof)throw new Error(RECOVERY_POINT_REQUIRED);
    return accept(proof);
  } catch(error) {
    if(reportOnly&&cooldownFile) {
      const record=newestRecord();
      if(error?.code==='owner_configuration_changed'||error?.ownerConfigurationChanged===true)shortRetry='owner_configuration_changed';
      else if(retryChanged&&(MOVED_DURING_CHECK.has(error?.code)||error?.movedDuringCheck===true||record!==null&&knownRecord!==null&&record!==knownRecord))shortRetry='backup_changed';
      if(shortRetry)Object.assign(error,{reportRetryMs:SHORT_RETRIES[shortRetry].ms,reportRetryKind:shortRetry});
    }
    throw error;
  } finally {
    try {
      if(scratchOwned&&fs.lstatSync(scratch,{throwIfNoEntry:false})?.isDirectory())fs.rmSync(scratch,{recursive:true,force:true});
      if(cooldownFile) {
        // The pre-call receipt survives a killed child or failed timestamp refresh.
        if(verified){fs.unlinkSync(cooldownFile);syncDirectory(root);}
        // Before a short retry, date the receipt so only the short wait remains. It stays a plain time, which older releases read.
        else writeAtomic(cooldownFile,`${now()-(shortRetry?REPORT_ONLY_RETRY_MS-SHORT_RETRIES[shortRetry].ms:0)}\n`);
      }
    } finally {unlock();}
  }
}

// The check child writes backup files under the service home. It must never
// outlive the service: a stopped bridge leaves no writer behind.
const activeChecks=new Map();
// The service manager signals the check too, which can end before this process handles the same stop.
const SAME_STOP_MS=5000;
let endedBySignal=null;
// `ownStop`: the service was told to stop. Then the next start looks again soon. A crash keeps the long wait, so that a crash
// loop does not copy the whole database again and again.
export function stopRecoveryChecks({ownStop=false}={}) {
  const ended=[...activeChecks.values()];
  for(const child of activeChecks.keys()) { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
  activeChecks.clear();
  if(!ownStop)return;
  if(endedBySignal&&Date.now()-endedBySignal.at<=SAME_STOP_MS)ended.push(endedBySignal);
  for(const {root,startedAt} of ended) {
    if(!root)continue;
    // An older time belongs to an earlier check: this one had not begun its work.
    try { const at=readCheckTime(receiptFile(root)); if(at!==null&&at>=startedAt)writeAtomic(interruptedFile(root),`${at}\n`); }
    catch { /* the long wait stays; a stop never waits for this */ }
  }
}
// Registered only when a check starts, so importing this module stays inert.
let exitHooked=false;

export function runIsolatedRecoveryCheck(options,launch=execFile) {
  const check={root:options.reportOnly?path.join(path.dirname(options.dbFile),'.service-recovery-work'):null,startedAt:Date.now()};
  return new Promise((resolve,reject)=>{let settled=false,child=null;child=launch(process.execPath,[fileURLToPath(import.meta.url),JSON.stringify(options)],
    {timeout:20*60_000,killSignal:'SIGKILL',maxBuffer:16_384},(error,stdout,stderr)=>{
      settled=true; activeChecks.delete(child);
      if(error){
        if(['SIGTERM','SIGINT'].includes(error.signal))endedBySignal={...check,at:Date.now()};
        const detail=typeof stderr==='string'?stderr.trim().slice(0,1024):'';
        if(!error.killed&&!error.signal&&error.code===1) {
          try {
            const cause=JSON.parse(detail);
            if(shortRetryMs(cause?.kind,cause?.retryAfterMs))
              return reject(Object.assign(operatorError(SHORT_RETRIES[cause.kind].detail),{reportRetryMs:cause.retryAfterMs,reportRetryKind:cause.kind}));
            if(['report_only_cooldown','report_only_interrupted'].includes(cause?.kind)&&reportRetryMs(cause.retryAfterMs))
              return reject(Object.assign(operatorError('The report-only backup check is in its cooldown after the previous attempt.'),{reportRetryMs:cause.retryAfterMs,
                ...(cause.kind==='report_only_interrupted'?{reportRetryKind:'interrupted'}:{})}));
          } catch { /* ordinary stderr remains the existing operator diagnostic */ }
        }
        return reject(detail?operatorError(detail):new Error(RECOVERY_POINT_REQUIRED));
      }
      try { resolve(JSON.parse(stdout)); } catch(err) { reject(err); }
    });
    if(!settled&&child&&typeof child.kill==='function'){
      activeChecks.set(child,check);
      if(!exitHooked){exitHooked=true;process.once('exit',()=>stopRecoveryChecks());}
    }
  });
}

export function confirmServiceRecoveryPoint(options,proof) {
  return equal(proof.state,recoveryPointState(options,proof.file,proof.version));
}

// Report-only captures an authenticated, isolated preview at check time;
// claiming live admission would require the full Store reread above. Never do
// that expensive read or take a Store write transaction on the server loop.
function confirmReportedRecoveryPoint({dbFile},proof) {
  return typeof proof?.file==='string'&&path.dirname(proof.file)===path.dirname(dbFile)&&
    !!proof.state?.witness&&equal(fileIdentity(proof.file),proof.state.file_id);
}

const backupCheckReasons=new Map([
  ['restore_artifact_unverified','The backup contents could not be verified.'],
  ['restore_config_unverified','The backup settings could not be verified.'],
  ['restore_check_timeout','The backup verification did not finish within its time limit.'],
  ['restore_check_failed','The backup verification did not complete successfully.'],
  ['recovery_backup_changed','The backup changed during verification.'],
  ['recovery_witness_changed','The verification evidence changed during the check.'],
  ['recovery_serving_state_changed','Dalan’s state changed during the backup check.'],
]);

export function backupCheckReason(code) {
  if(backupCheckReasons.has(code))return backupCheckReasons.get(code);
  return typeof code==='string'&&/^(restore|recovery)_[a-z0-9_]{1,48}$/.test(code)
    ? `The cause of the backup check failure is unknown (${code}).`
    : 'The cause of the backup check failure is unknown.';
}

// `mayStart`: false while an update of this service runs. A check that has begun may end; only a new one waits.
export function createRecoveryPointGate(options,{required,enforced=true,canCheck,mayStart=()=>true,check=runIsolatedRecoveryCheck,
  confirm=proof=>enforced?confirmServiceRecoveryPoint(options,proof):confirmReportedRecoveryPoint(options,proof),
  schedule=(fn,ms)=>setTimeout(fn,ms).unref(),onState=()=>{},
}={}) {
  let state=required?{state:'checking'}:{state:'not_required'}, flight=null, failures=0, changedTries=0, operatorDetail=null;
  let waitingSince=null;
  let scheduled=false;
  const unresolved=()=>!['verified','not_required'].includes(state.state);
  const blocked=()=>enforced&&unresolved();
  const waitingDetail=()=>waitingSince?`The backup check has been waiting for Dalan to be ready since ${waitingSince}.`:null;
  const diagnostic=()=>waitingDetail()??operatorDetail??(enforced?remedy:reportRemedy);
  const holdDetails=()=>{
    if(state.interrupted&&!waitingSince)return {message:operatorDetail};
    const bytes=recoveryDiskEstimate(options.dbFile);
    const advice=enforced?remedy:reportRemedy;
    const detail=waitingDetail()??operatorDetail;
    const base=detail?`${detail} ${advice}`:advice;
    const message=bytes===null?base:`${base} Allow at least ${bytes.toLocaleString('en-US')} bytes of free disk for the backup and scratch copy; this estimate comes from the current Store and WAL files and does not include filesystem overhead.`;
    return {message,...(bytes===null?{}:{backup_minimum_free_bytes:bytes})};
  };
  const status=()=>({
    backup:null,reason:null,...state,enforced:required&&enforced,
    ...(unresolved()?{reason:diagnostic(),...holdDetails(),...(waitingSince?{wait_reason:'check_deferred',waiting_since:waitingSince}:{}),...(enforced?{code:RECOVERY_POINT_REQUIRED}:{})}:{}),
  });
  const set=value=>{state=value;onState(status());};
  const retry=(ms)=>{
    if(scheduled)return;
    scheduled=true;
    schedule(()=>{scheduled=false;void attempt();},ms);
  };
  function attempt(){
    if(!unresolved()||flight||scheduled)return flight;
    if(!canCheck()||!mayStart()){
      waitingSince??=new Date().toISOString();
      retry(enforced?250:30_000);
      return null;
    }
    waitingSince=null;
    flight=Promise.resolve().then(()=>check(enforced?options:{...options,reportOnly:true,retryChanged:changedTries<REPORT_CHANGED_TRIES})).then(proof=>{
      if(!canCheck()||!confirm(proof))throw new Error(RECOVERY_POINT_REQUIRED);
      set({state:'verified',witness_generation:proof.state.witness,backup:path.basename(proof.file),
        // Report-only does not recheck after this; the time says how old the proof is.
        verified_at:new Date().toISOString()});
    }).catch(error=>{
      operatorDetail=typeof error?.operatorDetail==='string'?error.operatorDetail:null;
      if(error?.reportRetryKind==='backup_changed')changedTries++;
      const interrupted=!enforced&&error?.reportRetryKind==='interrupted';
      const delay=enforced?Math.min(900_000,15_000*2**Math.min(failures++,6)):reportRetryMs(error?.reportRetryMs)?error.reportRetryMs:REPORT_ONLY_RETRY_MS;
      const nextCheckAt=interrupted?new Date(Date.now()+delay).toISOString():null;
      if(interrupted)operatorDetail=`The backup check was interrupted by a restart and has not run again yet. Next check at ${nextCheckAt}.`;
      set({state:'held',retry_after_seconds:delay/1000,...(interrupted?{interrupted:true,next_check_at:nextCheckAt}:{})});
      retry(delay);
    }).finally(()=>{flight=null;});
    return flight;
  }
  const problem=()=>{const {message,...disk}=holdDetails();return {code:RECOVERY_POINT_REQUIRED,error:message,...disk,retryable:true,
    retry_after_seconds:state.retry_after_seconds??1,request_certainty:'declined'};};
  return {blocked,problem,status,attempt,
    assertOpen(){if(blocked())throw Object.assign(new Error(holdDetails().message),{code:RECOVERY_POINT_REQUIRED});}};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(JSON.stringify(verifyServiceRecoveryPoint(JSON.parse(process.argv[2])))); }
  catch(error) {
    // A refusal about the login-token database reaches the owner's status by its name, not as a generic hold.
    if(['cooldown','interrupted'].includes(error?.reportRetryKind)&&reportRetryMs(error.reportRetryMs))process.stderr.write(JSON.stringify({kind:`report_only_${error.reportRetryKind}`,retryAfterMs:error.reportRetryMs}));
    else if(shortRetryMs(error?.reportRetryKind,error?.reportRetryMs))process.stderr.write(JSON.stringify({kind:error.reportRetryKind,retryAfterMs:error.reportRetryMs}));
    else if(typeof error?.operatorDetail==='string')process.stderr.write(error.operatorDetail);
    else if(error?.code?.startsWith('token_store_'))process.stderr.write(`${error.code}: ${error.message}`);
    else process.stderr.write(backupCheckReason(error?.code));
    process.exitCode=1;
  }
}
