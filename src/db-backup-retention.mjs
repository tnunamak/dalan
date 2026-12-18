import fs from 'node:fs';
import path from 'node:path';
import {backupDatabase} from './db-backup.mjs';
import {readSealedHeader} from './upgrade-snapshot.mjs';
import {homeIdOf,witnessedBackupCopies} from './restore-witness.mjs';
import {acquirePrivateLock} from './service-update-lock.mjs';

export const DEFAULT_BACKUP_KEEP = 2;
export function backupKeep(value=DEFAULT_BACKUP_KEEP) {
  if(!/^[1-9][0-9]*$/.test(String(value))||!Number.isSafeInteger(Number(value))||Number(value)>1000)
    throw new Error('--keep must be a whole number from 1 to 1000');
  return Number(value);
}
const ownRegular=st=>st?.isFile()&&st.nlink===1&&(st.mode&0o777)===0o600&&
  (typeof process.getuid!=='function'||st.uid===process.getuid());
const fileMatch=/^\.(backup|update-backup|update-pre-v([0-9]+))-(\d{8}T\d{6}Z)(?:-([1-9][0-9]*))?\.bak$/;
const safeStamp=created=>typeof created==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(created)
  ?created.replace(/[-:]/g,'').replace(/\.\d+Z$/,'Z'):null;
function ownCopy(file,match,proof) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!ownRegular(stat)||!proof)return null;
  const sealed=readSealedHeader(file,{noFollow:true});
  if(!sealed||stat.size<=sealed.offset+20)return null;
  const {header}=sealed,pre=match[1].startsWith('update-pre-');
  if(header?.v!==1||!Number.isSafeInteger(header.schema)||header.schema<1||
      header.schema!==proof.schema||header.history_digest!==proof.history_digest||
      !/^[a-f0-9]{64}$/.test(header.history_digest)||safeStamp(header.created_at)!==match[3]||
      header.kind!==proof.kind||header.kind!==(pre?'pre-upgrade':'backup')||
      (pre&&header.schema!==Number(match[2]))||
      (match[1]==='backup'?header.managed_manual!==true:header.managed_update!==true))return null;
  return stat;
}
function inventory(dbFile,witnessRoot) {
  const dir=path.dirname(dbFile),base=path.basename(dbFile), before=fs.lstatSync(dir);
  if(!before.isDirectory()||before.isSymbolicLink()||(before.mode&0o022)!==0||
    (typeof process.getuid==='function'&&before.uid!==process.getuid()))
    throw new Error('Backup retention needs an owner-controlled database directory');
  const witnesses=witnessedBackupCopies(witnessRoot,homeIdOf(dbFile)),copies=[];
  for(const name of fs.readdirSync(dir)) {
    if(!name.startsWith(base))continue;
    const match=fileMatch.exec(name.slice(base.length));
    if(!match)continue;
    const file=path.join(dir,name),proof=witnesses.get(name),stat=ownCopy(file,match,proof);
    if(stat)copies.push({file,match,stat,proof,kind:match[1].startsWith('update-pre-')?'update-pre':match[1]});
  }
  return copies.sort((a,b)=>b.match[3].localeCompare(a.match[3])||Number(b.match[4]??0)-Number(a.match[4]??0));
}
const none=()=>({deleted:[],bytes_freed:0});
function prune(copies) {
  const result=none(),warnings=[];
  for(const copy of copies)try{
    const current=ownCopy(copy.file,copy.match,copy.proof);
    if(!current||current.dev!==copy.stat.dev||current.ino!==copy.stat.ino||current.size!==copy.stat.size||
      current.ctimeMs!==copy.stat.ctimeMs||current.mtimeMs!==copy.stat.mtimeMs)continue;
    fs.unlinkSync(copy.file);
    result.deleted.push({path:copy.file,bytes:current.size});
    result.bytes_freed+=current.size;
  }catch(error){warnings.push('Could not remove a managed copy: '+copy.file+' ('+(error.code??'error')+')');}
  return warnings.length?{...result,warnings}:result;
}
const lock=dbFile=>acquirePrivateLock(path.join(path.dirname(dbFile),'.backup-retention.sqlite'),'another backup is already being prepared');

// A custom --out is an explicit archive, not a rotating file. The standard
// command and the successful updater share a lock for writes and retention.
export function makeManagedBackup(dbFile,{out,witnessRoot,configRoot,keep=DEFAULT_BACKUP_KEEP}) {
  const limit=backupKeep(keep),release=lock(dbFile);
  try{
    const copy=backupDatabase(dbFile,{out,witnessRoot,configRoot});
    if(out)return {...copy,backup_retention:none()};
    try{
      const copies=inventory(dbFile,witnessRoot).filter(row=>row.kind==='backup');
      const fresh=copies.find(row=>row.file===copy.path&&row.proof.witness_generation===copy.witness_generation);
      if(!fresh)throw new Error('the new copy was not verified for retention');
      const others=copies.filter(row=>row!==fresh);
      return {...copy,backup_retention:prune(others.slice(limit-1))};
    }catch(error){return {...copy,backup_retention:{...none(),warnings:['Retention skipped: '+error.message]}};}
  }finally{release();}
}

// Captured after staging but before the first restart. Unknown old generic
// names are not candidates for removal: 0.9.90 used those names in hand-run backups.
export function managedUpdatePreCopies(dbFile) {
  const dir=path.dirname(dbFile),base=path.basename(dbFile);
  let names;
  try{names=fs.readdirSync(dir);}catch(error){if(error.code==='ENOENT')return new Set();throw error;}
  return new Set(names.filter(name=>name.startsWith(base)&&fileMatch.exec(name.slice(base.length))?.[1].startsWith('update-pre-')));
}
export function retainVerifiedUpdateBackup(dbFile,{commit,earlierPre,witnessRoot,configRoot}) {
  if(commit?.phase!=='committed'||commit.healthVerified!==true||commit.restartVerified!==true)return null;
  if(!(earlierPre instanceof Set))throw new Error('The pre-migration retention boundary is unavailable');
  const info=fs.lstatSync(dbFile,{throwIfNoEntry:false});
  if(!info)return null;
  if(!info.isFile()||info.isSymbolicLink())throw new Error('The live database path is not a regular file');
  const release=lock(dbFile);
  try{
    const copy=backupDatabase(dbFile,{witnessRoot,configRoot,managedUpdate:true});
    const copies=inventory(dbFile,witnessRoot);
    const fresh=copies.find(row=>row.kind==='update-backup'&&row.file===copy.path&&row.proof.witness_generation===copy.witness_generation);
    if(!fresh)throw new Error('The new post-update copy was not verified; older copies were left alone');
    const pre=copies.find(row=>row.kind==='update-pre'&&!earlierPre.has(path.basename(row.file)));
    return {kept:[copy.path,...(pre?[pre.file]:[])],
      ...prune(copies.filter(row=>(row.kind==='update-backup'||row.kind==='update-pre')&&row!==fresh&&row!==pre))};
  }finally{release();}
}
