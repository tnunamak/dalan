import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {acquirePrivateLock} from './service-update-lock.mjs';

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

// A verified managed caller still knows its home after its data alias has resolved.
function managedHomeFor(file,managedHome) {
  if(managedHome!=null)return path.resolve(managedHome);
  const dir=path.dirname(path.resolve(file)), share=path.dirname(dir), local=path.dirname(share);
  return path.basename(file)==='bridge.db'&&['dalan','dot-bridge'].includes(path.basename(dir))&&
    path.basename(share)==='share'&&path.basename(local)==='.local'?path.dirname(local):null;
}
export function assertManagedRestoreTreeClear(home,io=fs) {
  for(const item of ['.local','.config'])assertRestoreTreeClear(path.join(home,item),io);
}
const uncovered=()=>Object.assign(new Error(
  'restore_managed_data_uncovered: The managed restore tree does not cover the selected data path. No restore was started. Keep the current data, saved copy, and any active update journal unchanged.'),{code:'restore_managed_data_uncovered'});
function canonicalProspective(file,io) {
  try { return io.realpathSync(file); }
  catch(error) {
    const parent=path.dirname(file);
    if(error.code!=='ENOENT'||parent===file||present(file,io))throw error;
    return path.join(canonicalProspective(parent,io),path.basename(file));
  }
}
// Do not equate an external symlink target with data actually covered by a
// copy or replacement of home/.local. The .local boundary itself stays lexical.
export function assertManagedRestoreCoverage(file,{managedHome,io=fs}={}) {
  const home=managedHomeFor(file,managedHome);
  if(!home)return;
  try {
    const root=path.join(io.realpathSync(home),'.local');
    const relative=path.relative(root,canonicalProspective(path.resolve(file),io));
    if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw uncovered();
  } catch(error) {if(error.code==='restore_managed_data_uncovered')throw error;throw restoreRecoveryRequired(error);}
}

// Read-only observation: callers opening or replacing the Store recheck under the namespace lock.
export function assertRestoreTreeClear(destination,io=fs) {
  try {
    if(entries(path.dirname(destination),io).some(name=>isTreeResidue(name,path.basename(destination))))throw restoreRecoveryRequired();
  } catch(error) {if(error.code==='restore_recovery_required')throw error;throw restoreRecoveryRequired(error);}
}

export function assertBridgeDatabaseOpen(file,{allowPristine=false,managedHome,io=fs}={}) {
  const db=path.resolve(file), dir=path.dirname(db), base=path.basename(db);
  try {
    const home=managedHomeFor(db,managedHome);
    if(home)assertManagedRestoreTreeClear(home,io);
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
    if(!home&&managedTreeHasResidue(dir,io))throw restoreRecoveryRequired();
    if(!exists&&!allowPristine)throw restoreRecoveryRequired();
    return exists;
  } catch(error) { if(error.code==='restore_recovery_required')throw error; throw restoreRecoveryRequired(error); }
}

// Use a stable lock outside a managed .local/.config tree, so a rename
// cannot make the next cooperating process lock a different inode.
function databaseNamespace(file,managedHome) {
  let dir;
  try {
    const home=managedHomeFor(file,managedHome);
    if(home)return fs.realpathSync(home);
    dir=fs.realpathSync(path.dirname(path.resolve(file)));
  }
  catch(error) { throw restoreRecoveryRequired(error); }
  for(let ancestor=dir;ancestor!==path.dirname(ancestor);ancestor=path.dirname(ancestor))
    if(path.basename(ancestor)==='.local')return path.dirname(ancestor);
  return dir;
}
// Opens hold the lock for milliseconds, so a second opener waits for it; only a lock held past the wait refuses.
const NAMESPACE_BUSY='Store open or restore already in progress';
const NAMESPACE_WAIT_MS=30000;
const pause=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
function withNamespace(root,operation,acquire=acquirePrivateLock) {
  let release;
  const until=Date.now()+NAMESPACE_WAIT_MS;
  for(;;) {
    try { release=acquire(path.join(root,'.bridge-restore-open.sqlite'),NAMESPACE_BUSY); break; }
    catch(error) {
      if(error?.message!==NAMESPACE_BUSY||Date.now()>=until)throw restoreRecoveryRequired(error);
      pause(10);
    }
  }
  try { return operation(); } finally { release(); }
}
export function withBridgeDatabaseNamespace(file,operation,{acquire,managedHome}={}) {
  return withNamespace(databaseNamespace(file,managedHome),operation,acquire);
}
export function withRestoreTreeNamespace(destination,operation,{acquire}={}) {
  return withNamespace(fs.realpathSync(path.dirname(destination)),operation,acquire);
}

// SQLite URI mode=rw permits writes but never creates a missing database.
// Do not let the input path supply SQLite query options.
export function openExistingBridgeDatabase(file,construct=url=>new DatabaseSync(url)) {
  const url=pathToFileURL(path.resolve(file));
  url.searchParams.set('mode','rw');
  try { return construct(url); }
  catch(error) { if(error.errcode===14)throw restoreRecoveryRequired(error); throw error; }
}

export function openBridgeDatabase(file,{allowPristine=false,beforeOpen=()=>{},acquire,construct,managedHome}={}) {
  beforeOpen(); // the caller's own refusal (the default-home migration guard) names its reason before the fence does
  assertBridgeDatabaseOpen(file,{allowPristine,managedHome}); // refuse known residue before touching even the lock
  return withBridgeDatabaseNamespace(file,()=>{
    const exists=assertBridgeDatabaseOpen(file,{allowPristine,managedHome});
    if(!exists) {
      // Explicit standalone Store provisioning, not a SQLite open fallback; it never creates the data folder.
      try { publishCompletion(file,fs); }
      catch(error) { throw error.code==='ENOENT'?restoreRecoveryRequired(error):error; }
    }
    return openExistingBridgeDatabase(file,construct);
  },{acquire,managedHome});
}

// For a tool that enrolls rows only when a database already exists: a home with none and no sign of earlier use opens nothing and
// creates nothing; leftovers or a missing database beside other initialized files still refuse.
export function openBridgeDatabaseIfPresent(file) {
  return assertBridgeDatabaseOpen(file,{allowPristine:true})?openBridgeDatabase(file):null;
}

// Only explicit initialization paths call this. It never overwrites an
// existing file, and even explicit initialization cannot ignore restore state.
export function provisionEmptyBridgeDatabase(file,{managedHome}={}) {
  if(assertBridgeDatabaseOpen(file,{allowPristine:true,managedHome}))return;
  const dir=path.dirname(file);
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  withBridgeDatabaseNamespace(file,()=>{
    if(!assertBridgeDatabaseOpen(file,{allowPristine:true,managedHome}))publishCompletion(file,fs);
  },{managedHome});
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
