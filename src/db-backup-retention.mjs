import fs from 'node:fs';
import path from 'node:path';
import {backupDatabase,restoreDatabase} from './db-backup.mjs';
import {verifySealedFile,readOwnerKey,snapshotKey} from './upgrade-snapshot.mjs';
import {homeIdOf,witnessedBackupCopies} from './restore-witness.mjs';
import {acquirePrivateLock} from './service-update-lock.mjs';
import {validBackupMigration} from './service-update-gate.mjs';

// In all: made by hand, by the service's own check, or after an update.
export const DEFAULT_BACKUP_KEEP = 2;
export function backupKeep(value=DEFAULT_BACKUP_KEEP) {
  if(!/^[1-9][0-9]*$/.test(String(value))||!Number.isSafeInteger(Number(value))||Number(value)>1000)
    throw new Error('--keep must be a whole number from 1 to 1000');
  return Number(value);
}
const ownRegular=st=>st?.isFile()&&st.nlink===1&&(st.mode&0o777)===0o600&&
  (typeof process.getuid!=='function'||st.uid===process.getuid());
const fileMatch=/^\.(backup|update-backup|(?:update-)?pre-v([0-9]+))-(\d{8}T\d{6}Z)(?:-([1-9][0-9]*))?(?:-u([a-f0-9]{32}))?\.bak$/;
const safeStamp=created=>typeof created==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(created)
  ?created.replace(/[-:]/g,'').replace(/\.\d+Z$/,'Z'):null;
/** Does `name` have the form of a backup that Dalan itself writes beside the database file `base`? The form alone proves nothing about the content. */
export const isBackupName=(base,name)=>name.startsWith(base)&&fileMatch.test(name.slice(base.length));
const fileIdentity=st=>[st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs].join(':');
// `managed` also asks that rotation may delete the file: a start before an upgrade does not say so, nor did the service's own backup check before 0.9.132.
function ownCopy(file,match,proof,key,{managed=true}={}) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!ownRegular(stat)||!proof)return null;
  let header;
  try {header=verifySealedFile(file,key);} catch {return null;}
  const after=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!ownRegular(after)||after.dev!==stat.dev||after.ino!==stat.ino||after.size!==stat.size||
      after.ctimeMs!==stat.ctimeMs||after.mtimeMs!==stat.mtimeMs)return null;
  const pre=/^(?:update-)?pre-/.test(match[1]);
  if(header?.v!==1||!Number.isSafeInteger(header.schema)||header.schema<1||
      header.schema!==proof.schema||header.history_digest!==proof.history_digest||
      !/^[a-f0-9]{64}$/.test(header.history_digest)||safeStamp(header.created_at)!==match[3]||
      header.kind!==proof.kind||header.kind!==(pre?'pre-upgrade':'backup')||
      (pre&&header.schema!==Number(match[2]))||
      (managed&&(match[1]==='backup'?header.managed_manual!==true&&header.managed_check!==true:header.managed_update!==true)))return null;
  return Object.assign(stat,{madeByCheck:header.managed_check===true});
}
function requireOwnDirectory(dir) {
  const info=fs.lstatSync(dir);
  if(!info.isDirectory()||info.isSymbolicLink()||(info.mode&0o022)!==0||
    (typeof process.getuid==='function'&&info.uid!==process.getuid()))
    throw new Error('Backup retention needs an owner-controlled database directory');
}
/**
 * Every finished backup beside the database, name to {identity,size}: complete, sealed with this home's key and named by a signed record.
 * Reads each one whole, except those that `known` (an earlier answer) already holds unchanged.
 */
export function finishedCopies(dbFile,witnessRoot,known=null) {
  const dir=path.dirname(dbFile),base=path.basename(dbFile),found=new Map();
  requireOwnDirectory(dir);
  const names=fs.readdirSync(dir).filter(name=>isBackupName(base,name));
  if(!names.length)return found;
  const witnesses=witnessedBackupCopies(witnessRoot,homeIdOf(dbFile)),key=snapshotKey(readOwnerKey(dbFile));
  try {
    for(const name of names) {
      const file=path.join(dir,name),now=fs.lstatSync(file,{throwIfNoEntry:false});
      const stat=now&&known?.get(name)?.identity===fileIdentity(now)?now
        :ownCopy(file,fileMatch.exec(name.slice(base.length)),witnesses.get(name),key,{managed:false});
      if(stat)found.set(name,{identity:fileIdentity(stat),size:stat.size});
    }
  } finally {key.fill(0);}
  return found;
}
function inventory(dbFile,witnessRoot,kinds,key) {
  const dir=path.dirname(dbFile),base=path.basename(dbFile);
  requireOwnDirectory(dir);
  const witnesses=witnessedBackupCopies(witnessRoot,homeIdOf(dbFile)),copies=[],refusals=[];
  for(const name of fs.readdirSync(dir)) {
    if(!name.startsWith(base))continue;
    const match=fileMatch.exec(name.slice(base.length));
    if(!match)continue;
    const kind=match[1].replace(/-v[0-9]+$/,'');
    if(!kinds.includes(kind))continue;
    const file=path.join(dir,name),proof=witnesses.get(name),stat=ownCopy(file,match,proof,key);
    if(stat)copies.push({file,match,stat,proof,kind});
    else if(ownRegular(fs.lstatSync(file,{throwIfNoEntry:false})))
      refusals.push({code:'managed_backup_provenance_unavailable',path:file});
  }
  copies.sort((a,b)=>b.match[3].localeCompare(a.match[3])||Number(b.match[4]??0)-Number(a.match[4]??0));
  return {copies,refusals};
}
const disclose=(result,refusals)=>refusals.length?{...result,refusals,warnings:[...(result.warnings??[]),
  'Some matching backup files were not rotated because their ownership and history could not be verified. They were kept.']}:result;
const none=()=>({deleted:[],bytes_freed:0,kept_count:null,kept_bytes:null});
// Backups the product considers kept: verified managed copies still on disk
// after rotation. Partial, unrelated and unverified lookalike files (the
// refusals above) are not counted; a custom --out archive is not a kept
// rotating backup either.
const keptSummary=(copies,deleted)=>{const gone=new Set(deleted.map(item=>item.path));
  const kept=copies.filter(row=>!gone.has(row.file));
  return {kept_count:kept.length,kept_bytes:kept.reduce((sum,row)=>sum+row.stat.size,0)};};
function prune(copies,key) {
  const result=none(),warnings=[];
  for(const copy of copies)try{
    const current=ownCopy(copy.file,copy.match,copy.proof,key);
    if(!current||current.dev!==copy.stat.dev||current.ino!==copy.stat.ino||current.size!==copy.stat.size||
      current.ctimeMs!==copy.stat.ctimeMs||current.mtimeMs!==copy.stat.mtimeMs)continue;
    fs.unlinkSync(copy.file);
    result.deleted.push({path:copy.file,bytes:current.size});
    result.bytes_freed+=current.size;
  }catch(error){warnings.push('Could not remove a managed copy: '+copy.file+' ('+(error.code??'error')+')');}
  return warnings.length?{...result,warnings}:result;
}
const PROOF_MARK='.made-by-dalan-rotation-proof';
/** A folder that a killed proof left: it holds the mark that the proof writes first, and nothing else but restore stages. */
function leftProof(dir,name) {
  if(!/^\.rotation-proof-[A-Za-z0-9]{6}$/.test(name))return false;
  const file=path.join(dir,name),stat=fs.lstatSync(file,{throwIfNoEntry:false});
  return stat?.isDirectory()===true&&(stat.mode&0o777)===0o700&&(typeof process.getuid!=='function'||stat.uid===process.getuid())&&
    fs.lstatSync(path.join(file,PROOF_MARK),{throwIfNoEntry:false})?.isFile()===true&&fs.readdirSync(file).every(inside=>inside===PROOF_MARK||inside.startsWith('.restore-stage-'));
}
// Old copies go only when the new one passes the read-only proof of the service's own backup check (service-recovery-point.mjs).
function pruneAfterProof(dbFile,copy,copies,key,{witnessRoot,configRoot}) {
  if(!copies.length)return none();
  let scratch;
  try {
    const dir=path.dirname(dbFile);
    // The caller holds the backup lock, so a folder with this name is from a process that was killed. It may hold a plain copy of the database.
    for(const name of fs.readdirSync(dir))if(leftProof(dir,name))fs.rmSync(path.join(dir,name),{recursive:true,force:true});
    scratch=fs.mkdtempSync(path.join(dir,'.rotation-proof-'));
    fs.chmodSync(scratch,0o700);
    fs.writeFileSync(path.join(scratch,PROOF_MARK),'',{flag:'wx',mode:0o600});
    const plan=restoreDatabase(dbFile,copy.path,{
      configRoot,witnessRoot,supported:copy.schema,scratchDirectory:scratch,
      verifyStaged:false,verifyAdmissionSnapshot:true,verifyStagedTimeoutMs:180_000,
    });
    if(plan.witness?.ok!==true||plan.witness.generation!==copy.witness_generation)
      throw Object.assign(new Error('The new backup could not be certified.'),{code:plan.witness?.code});
    return prune(copies,key);
  } catch(error) {
    const reason=typeof error?.code==='string'&&/^[A-Za-z_][A-Za-z0-9_]{0,80}$/.test(error.code)
      ?error.code:'proof unavailable';
    return {...none(),warnings:[`Older backup copies were kept because the new copy could not be proved (${reason}).`]};
  } finally {
    // The preview removes its own plain copy. Whatever is still here is removed by the next proof.
    if(scratch)try {if(fs.readdirSync(scratch).every(name=>name===PROOF_MARK))fs.rmSync(path.join(scratch,PROOF_MARK),{force:true});fs.rmdirSync(scratch);} catch { /* not empty */ }
  }
}
const lock=dbFile=>acquirePrivateLock(path.join(path.dirname(dbFile),'.backup-retention.sqlite'),'another backup is already being prepared');

const within = (root, target) => {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative));
};

function canonicalDirectory(dir) {
  try { return fs.realpathSync(dir); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(dir);
    if (parent === dir) throw error;
    return path.join(canonicalDirectory(parent), path.basename(dir));
  }
}

// The recovery checker owns its private namespace under a different lock.
// Resolve the destination parent before taking the backup lock or writing.
export function manualBackupDestination(dbFile, out) {
  if (!out) return out;
  const named = path.resolve(out);
  const data = path.dirname(path.resolve(dbFile));
  const root = path.join(data, '.service-recovery-work');
  const canonicalRoot = path.join(canonicalDirectory(data), '.service-recovery-work');
  const destination = path.join(canonicalDirectory(path.dirname(named)), path.basename(named));
  if (within(root, named) || within(canonicalRoot, destination) || within(canonicalDirectory(root), destination)) {
    throw Object.assign(new Error('backup_destination_reserved: choose another --out folder; .service-recovery-work is private to the automatic backup check.'), {code:'backup_destination_reserved'});
  }
  return destination;
}

// A custom --out is an explicit archive, not a rotating file. The standard
// command and the successful updater share a lock for writes and retention.
export function makeManagedBackup(dbFile,{out,witnessRoot,configRoot,managedHome,keep=DEFAULT_BACKUP_KEEP}) {
  const destination=manualBackupDestination(dbFile,out);
  const limit=backupKeep(keep),release=lock(dbFile);
  try{
    const copy=backupDatabase(dbFile,{out:destination,witnessRoot,configRoot,managedHome});
    let key;
    try{
      key=snapshotKey(readOwnerKey(dbFile));
      const {copies,refusals}=inventory(dbFile,witnessRoot,['backup','update-backup'],key);
      // --out rotates nothing, so it reports the count without rotation warnings.
      if(out)return {...copy,backup_retention:{...none(),...keptSummary(copies,[])}};
      const fresh=copies.find(row=>row.file===copy.path&&row.proof.witness_generation===copy.witness_generation);
      if(!fresh)throw new Error('the new copy was not verified for retention');
      const others=copies.filter(row=>row!==fresh);
      const pruned=pruneAfterProof(dbFile,copy,others.slice(limit-1),key,{witnessRoot,configRoot});
      return {...copy,backup_retention:disclose({...pruned,...keptSummary(copies,pruned.deleted)},refusals)};
    }catch(error){return {...copy,backup_retention:{...none(),warnings:[(out?'Kept backups could not be counted: ':'Retention skipped: ')+error.message]}};}finally{key?.fill(0);}
  }finally{release();}
}

// No backup or old-copy deletion follows an ambiguous migration. Exactly one
// witnessed pre-copy must name this update and the actual schema coming from it.
const missingPre=()=>Object.assign(new Error('The exact pre-migration copy for this update could not be verified; previous copies were not rotated.'),
  {code:'update_pre_backup_unverified'});
export function retainVerifiedUpdateBackup(dbFile,{commit,migration,witnessRoot,configRoot}) {
  if(commit?.phase!=='committed'||commit.healthVerified!==true||commit.restartVerified!==true)return null;
  if(!validBackupMigration(migration))throw missingPre();
  const info=fs.lstatSync(dbFile,{throwIfNoEntry:false});
  if(!info)return null;
  if(!info.isFile()||info.isSymbolicLink())throw new Error('The live database path is not a regular file');
  const release=lock(dbFile);
  let key;
  try{
    key=snapshotKey(readOwnerKey(dbFile));
    const matchingPre=copies=>copies.filter(row=>row.kind==='update-pre'&&
      row.match[5]===migration.update_id&&Number(row.match[2])===migration.schema_from);
    // A copy that the owner made by hand stays: `--keep` belongs to the owner's own command.
    const kinds=['update-backup','update-pre','backup'], byHand=row=>row.kind==='backup'&&!row.stat.madeByCheck;
    const migrated=migration.schema_to>migration.schema_from;
    if(migrated&&matchingPre(inventory(dbFile,witnessRoot,kinds,key).copies).length!==1)throw missingPre();
    const copy=backupDatabase(dbFile,{witnessRoot,configRoot,managedUpdate:true});
    const {copies,refusals}=inventory(dbFile,witnessRoot,kinds,key);
    const fresh=copies.find(row=>row.kind==='update-backup'&&row.file===copy.path&&row.proof.witness_generation===copy.witness_generation);
    if(!fresh||fresh.proof.schema!==migration.schema_to)throw new Error('The new post-update copy was not verified; older copies were left alone');
    const pre=migrated?matchingPre(copies):[];
    if(migrated&&pre.length!==1)throw missingPre();
    // Newest first. The new copy and the one from before a migration count toward the number that stays.
    const older=copies.filter(row=>row!==fresh&&!pre.includes(row)).slice(DEFAULT_BACKUP_KEEP-1-pre.length);
    return {kept:[copy.path,...pre.map(row=>row.file)],
      ...(() => {
        const rotation=disclose(pruneAfterProof(dbFile,copy,older.filter(row=>!byHand(row)),key,{witnessRoot,configRoot}),refusals);
        return copy.warnings?.length?{...rotation,warnings:[...copy.warnings,...(rotation.warnings??[])]}:rotation;
      })()};
  }finally{key?.fill(0);release();}
}
