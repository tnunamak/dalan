import fs from 'node:fs';
import path from 'node:path';

const tails=['','-wal','-shm','-journal'];
const completionPath=aside=>path.join(path.dirname(aside),'.restore-complete-'+path.basename(aside));
const replaced=/^\.replaced-\d{8}T\d{6}Z(?:-\d+)?(?:(-wal|-shm|-journal))?$/;
const initializedNames=new Set(['service-owner-binding','delivery-acks.db','notify-sent.db','receipts','artifact-index']);
const stageName=/^\.restore-stage-[A-Za-z0-9]+$/;
const treeTail=/^\.(?:restore-\d+|previous-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const isTreeResidue=(name,base)=>name.startsWith(base)&&treeTail.test(name.slice(base.length));
export const restoreRecoveryRequired=(cause=null)=>Object.assign(new Error(
  'restore_recovery_required: Dalan cannot prove the canonical Store is safe to open. Keep the database, its sidecars, and any staged or prior copies unchanged. Stop writers and have the owner verify recovery before starting this home.',
  cause?{cause}:{}),{code:'restore_recovery_required'});

export function present(file,io=fs) {
  try { return io.lstatSync(file); }
  catch(error) { if(error.code==='ENOENT')return null; throw error; }
}
function entries(dir,io) {
  try { return io.readdirSync(dir); }
  catch(error) { if(error.code==='ENOENT')return []; throw error; }
}
function isReceipt(file,io) {
  const st=present(file,io);
  return st?.isFile()&&st.size===0&&st.nlink===1&&(st.mode&0o7777)===0o600&&st.uid===process.getuid?.();
}
function managedTreeHasResidue(dir,io) {
  for(let ancestor=dir;ancestor!==path.dirname(ancestor);ancestor=path.dirname(ancestor)) {
    if(path.basename(ancestor)==='.local'&&entries(path.dirname(ancestor),io).some(name=>isTreeResidue(name,'.local')||isTreeResidue(name,'.config')))return true;
  }
  return false;
}

// Read-only preflight. It does not serialize with restore, or fence an already-open writer.
export function assertRestoreTreeClear(destination,io=fs) {
  try {
    if(entries(path.dirname(destination),io).some(name=>isTreeResidue(name,path.basename(destination))))throw restoreRecoveryRequired();
  } catch(error) {if(error.code==='restore_recovery_required')throw error;throw restoreRecoveryRequired(error);}
}

export function assertBridgeDatabaseOpen(file,{allowPristine=false,io=fs}={}) {
  const db=path.resolve(file), dir=path.dirname(db), base=path.basename(db);
  try {
    const entry=present(db,io);
    const exists=!!entry;
    if(entry&&!(entry.isSymbolicLink()?io.statSync(db):entry).isFile())throw restoreRecoveryRequired();
    for(const name of entries(dir,io)) {
      if(stageName.test(name)||(!exists&&initializedNames.has(name)))throw restoreRecoveryRequired();
      if(!name.startsWith(base))continue;
      const match=replaced.exec(name.slice(base.length));
      if(match) {
        const aside=match[1]?name.slice(0,-match[1].length):name;
        if(!exists||!isReceipt(completionPath(path.join(dir,aside)),io))throw restoreRecoveryRequired();
      }
      if(!exists&&([...tails.slice(1),'.secrets'].some(tail=>name===base+tail)||
        /^\.(?:(?:update-)?backup-|pre-v\d+-).*\.bak$/.test(name.slice(base.length))))throw restoreRecoveryRequired();
    }
    if(managedTreeHasResidue(dir,io))throw restoreRecoveryRequired();
    if(!exists&&!allowPristine)throw restoreRecoveryRequired();
    return exists;
  } catch(error) { if(error.code==='restore_recovery_required')throw error; throw restoreRecoveryRequired(error); }
}

// Only explicit initialization paths call this. It never overwrites an
// existing file, and even explicit initialization cannot ignore restore state.
export function provisionEmptyBridgeDatabase(file) {
  if(assertBridgeDatabaseOpen(file,{allowPristine:true}))return;
  const dir=path.dirname(file);
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  if(assertBridgeDatabaseOpen(file,{allowPristine:true}))return;
  publishCompletion(file,fs);
}

function syncPath(file,io,{directory=false}={}) {
  const fd=io.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|(directory?fs.constants.O_DIRECTORY:0));
  try {io.fsyncSync(fd);} finally {io.closeSync(fd);}
}
function publishCompletion(file,io) {
  const fd=io.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
  try {io.fchmodSync(fd,0o600);io.fsyncSync(fd);} finally {io.closeSync(fd);}
  syncPath(path.dirname(file),io,{directory:true});
}

// Preserve both names after an uncertain move or durability failure. Automatic
// reversal cannot determine whether a failed rename already took effect.
export function activateStagedDatabase({db,aside,staged,io=fs}) {
  const dir=path.dirname(db), stageDir=path.dirname(staged);
  try {
    if(!present(db,io)?.isFile())throw restoreRecoveryRequired();
    if(tails.some(tail=>present(aside+tail,io))||present(completionPath(aside),io))throw restoreRecoveryRequired();
    syncPath(staged,io);
    for(const tail of tails)if(present(db+tail,io))io.renameSync(db+tail,aside+tail);
    io.renameSync(staged,db);
    syncPath(dir,io,{directory:true});
    if(stageDir!==dir)syncPath(stageDir,io,{directory:true});
    publishCompletion(completionPath(aside),io);
  } catch(error) { if(error.code==='restore_recovery_required')throw error; throw restoreRecoveryRequired(error); }
}

export function activateRestoredTree({destination,aside,staging,io=fs}) {
  try {
    if(present(aside,io))throw restoreRecoveryRequired();
    const moved=!!present(destination,io);
    if(moved)io.renameSync(destination,aside);
    io.renameSync(staging,destination);
    syncPath(path.dirname(destination),io,{directory:true});
    return moved;
  } catch(error) { if(error.code==='restore_recovery_required')throw error; throw restoreRecoveryRequired(error); }
}
