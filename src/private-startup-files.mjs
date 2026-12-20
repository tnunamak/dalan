// Privacy checks for the serving startup path, before SQLite or the credential
// parser sees the files. Existing objects are never chmodded by this boundary.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = fs.constants;
const onlyRead = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
const createNew = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW;
const flags = { bigint:true };
const identity = (a,b) => a.dev===b.dev && a.ino===b.ino;
const owner = stat => typeof process.getuid==='function' && stat.uid===BigInt(process.getuid());
const modes = stat => stat.mode & 0o7777n;
const errorFor = (code,file,hint) => Object.assign(new Error(`${file}: ${hint}`),{code});

function privateDirectory(dir,fail,{strict=true}={}) {
  let fd;
  try {
    fd=fs.openSync(dir,onlyRead | O_DIRECTORY);
    const stat=fs.fstatSync(fd,flags), named=fs.lstatSync(dir,flags);
    if(!domainDirectory(stat,strict)||!domainDirectory(named,strict)||!identity(stat,named)) throw fail(dir);
    return stat;
  } catch { throw fail(dir); }
  finally { if(fd!==undefined)fs.closeSync(fd); }
}

function domainDirectory(stat,strict) {
  return stat.isDirectory() && owner(stat) && (strict ? modes(stat)===0o700n : (modes(stat)&0o022n)===0n);
}

function verifyFile(stat,filename,fail) {
  if(!stat.isFile()||!owner(stat)||stat.nlink!==1n||modes(stat)!==0o600n)throw fail(filename);
}

function verifyOpen(fd,filename,fail) {
  const stat=fs.fstatSync(fd,flags), named=fs.lstatSync(filename,flags);
  verifyFile(stat,filename,fail); verifyFile(named,filename,fail);
  if(!identity(stat,named))throw fail(filename);
  return stat;
}

function openRetained(filename,fail) {
  let fd;
  try { fd=fs.openSync(filename,onlyRead); }
  catch(error) { if(error.code==='ENOENT')return null; throw fail(filename); }
  try { return {fd,stat:verifyOpen(fd,filename,fail)}; }
  catch { fs.closeSync(fd); throw fail(filename); }
}

function syncDirectory(dir) {
  const fd=fs.openSync(dir,onlyRead | O_DIRECTORY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function readStartupCredential(file,maxBytes,createText) {
  const dir=path.dirname(file);
  const fail=entry=>errorFor('unsafe_startup_credential',entry,
    'expected a private regular file owned by this user with one link and bounded contents, in a directory not writable by others');
  // A read-only managed inspection may run before its configured directory
  // exists. Absence is not authority to create or change anything.
  try {
    if(createText===undefined&&!fs.lstatSync(dir,{throwIfNoEntry:false}))return null;
  } catch { throw fail(dir); }
  const parent=privateDirectory(dir,fail,{strict:false});
  let opened=openRetained(file,fail);
  if(!opened&&createText===undefined)return null;
  if(!opened) {
    const data=Buffer.from(createText(),'utf8');
    if(!data.length||data.length>maxBytes)throw fail(file);
    const temporary=path.join(dir,`.startup-${randomBytes(16).toString('hex')}.tmp`);
    const fd=fs.openSync(temporary,createNew,0o600);
    try {
      try {
        fs.fchmodSync(fd,0o600);
        fs.writeFileSync(fd,data);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      if(!identity(parent,privateDirectory(dir,fail,{strict:false})))throw fail(dir);
      try { fs.linkSync(temporary,file); } catch(error) { if(error.code!=='EEXIST')throw error; }
    } finally { fs.unlinkSync(temporary); }
    syncDirectory(dir);
    opened=openRetained(file,fail);
    if(!opened)throw fail(file);
  }
  try {
    const {fd,stat}=opened;
    if(stat.size<1n||stat.size>BigInt(maxBytes))throw fail(file);
    const bytes=Buffer.alloc(maxBytes+1);
    let size=0;
    while(size<bytes.length) {
      const n=fs.readSync(fd,bytes,size,bytes.length-size,null);
      if(!n)break;
      size+=n;
    }
    const observed=verifyOpen(fd,file,fail);
    if(size>maxBytes||BigInt(size)!==stat.size||observed.size!==stat.size||
       observed.mtimeNs!==stat.mtimeNs||observed.ctimeNs!==stat.ctimeNs||
       !identity(parent,privateDirectory(dir,fail,{strict:false})))throw fail(file);
    return bytes.subarray(0,size).toString('utf8');
  } finally { fs.closeSync(opened.fd); }
}

const unsafeBridge = entry=>errorFor('unsafe_bridge_storage',entry,
  'expected an owned private data directory (0700) and private regular SQLite files (0600, one link)');

function bridgeDirectory(dataDir) {
  const parent=privateDirectory(dataDir,unsafeBridge);
  let canonical;
  try { canonical=fs.realpathSync(dataDir); } catch { throw unsafeBridge(dataDir); }
  if(!identity(parent,privateDirectory(canonical,unsafeBridge)))throw unsafeBridge(dataDir);
  return {parent,canonical};
}

export function checkPrivateBridgeDirectory(dataDir) {
  bridgeDirectory(dataDir);
}

export function checkPrivateBridgeDb(dataDir,{create=false}={}) {
  // The managed-home binder already resolves and checks its allowed data alias.
  // SQLite always opens the same canonical directory we checked here.
  const {parent,canonical}=bridgeDirectory(dataDir);
  const file=path.join(canonical,'bridge.db');
  const present=entry=>{
    const opened=openRetained(entry,unsafeBridge);
    if(!opened)return false;
    fs.closeSync(opened.fd);
    return true;
  };
  const exists=present(file);
  for(const suffix of ['-wal','-shm','-journal']) {
    if(present(file+suffix)&&!exists)throw unsafeBridge(file+suffix);
  }
  if(create&&!exists) {
    let fd;
    try { fd=fs.openSync(file,createNew,0o600); }
    catch(error) { if(error.code!=='EEXIST')throw unsafeBridge(file); }
    if(fd!==undefined) {
      try { fs.fchmodSync(fd,0o600); verifyOpen(fd,file,unsafeBridge); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      syncDirectory(canonical);
    }
    if(!present(file))throw unsafeBridge(file);
  }
  if(!identity(parent,privateDirectory(dataDir,unsafeBridge))||
     !identity(parent,privateDirectory(canonical,unsafeBridge)))throw unsafeBridge(dataDir);
  return file;
}
