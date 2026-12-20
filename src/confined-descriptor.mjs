import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

const { O_RDONLY,O_NOFOLLOW,O_DIRECTORY,O_NONBLOCK }=fs.constants;
const flags=O_NOFOLLOW|O_NONBLOCK;
function refuse(message,code='confined_path_unavailable') {throw Object.assign(new Error(message),{code});}
export function descriptorPath(fd,name='') {
  if(name&&(!/^[^/\\\0]+$/.test(name)||name==='.'||name==='..'))refuse('unsafe path component');
  return name?`/proc/self/fd/${fd}/${name}`:`/proc/self/fd/${fd}`;
}
// A platform string alone does not say whether this process can use its
// descriptor namespace (for example, a restricted or missing proc mount).
export function confinedDescriptorCapability({platform=process.platform,io=fs}={}) {
  if(platform!=='linux'||!O_NOFOLLOW||!O_DIRECTORY)
    return {available:false,reason:'confined_host_unsupported'};
  let root,view,available=false;
  try {
    root=io.openSync('/',O_RDONLY|O_DIRECTORY|flags);
    // The proc descriptor is a link by design. Do not use it for workspace IO
    // unless it resolves to the exact directory still held by the descriptor.
    view=io.openSync(descriptorPath(root),O_RDONLY|O_DIRECTORY);
    const original=io.fstatSync(root,{bigint:true}), observed=io.fstatSync(view,{bigint:true});
    available=original.isDirectory()&&observed.isDirectory()&&typeof original.dev==='bigint'&&typeof original.ino==='bigint'&&
      observed.dev===original.dev&&observed.ino===original.ino;
  } catch { /* A failed observation does not qualify this host. */ }
  finally {
    for(const fd of [view,root])if(fd!==undefined) {
      try {io.closeSync(fd);} catch {available=false;}
    }
  }
  return available?{available:true}:{available:false,reason:'confined_proc_fd_unavailable'};
}

export const confinedWorkspaceTools=(tools,workspaceNames,capability)=>capability.available===true
  ?tools:tools.filter(tool=>!workspaceNames.has(tool.name));

export function openAnchoredDirectory(directory) {
  if(process.platform!=='linux'||!O_NOFOLLOW||!O_DIRECTORY)refuse('this host cannot open a confined workspace directory');
  let fd=fs.openSync('/',O_RDONLY|O_DIRECTORY|flags);
  try {
    for(const part of path.resolve(directory).split('/').filter(Boolean)) {
      const next=fs.openSync(descriptorPath(fd,part),O_RDONLY|O_DIRECTORY|flags);
      fs.closeSync(fd); fd=next;
    }
    return fd;
  } catch(error) { fs.closeSync(fd); throw error; }
}
export function openAnchoredChild(parent,name,{directory=false,access=O_RDONLY,mode=0o600}={}) {
  try { return fs.openSync(descriptorPath(parent,name),access|flags|(directory?O_DIRECTORY:0),mode); }
  // O_NOFOLLOW reports a symlink as ELOOP (or ENOTDIR for a directory open) with the internal descriptor path in the text;
  // keep the stable refusal and the ELOOP code that callers already test.
  catch(error) {
    if(['ELOOP','ENOTDIR'].includes(error?.code)) {
      let link=false;
      try { link=fs.lstatSync(descriptorPath(parent,name)).isSymbolicLink(); } catch { /* not a link we can name */ }
      if(link)throw Object.assign(new Error('symlink traversal denied'),{code:'ELOOP'});
    }
    throw error;
  }
}
export function openAnchoredEntry(root,parts) {
  let fd=fs.openSync(descriptorPath(root),O_RDONLY|O_DIRECTORY);
  try {
    for(let i=0;i<parts.length;i++) {
      if(!fs.readdirSync(descriptorPath(fd)).includes(parts[i]))refuse('file not found','ENOENT');
      const next=openAnchoredChild(fd,parts[i],{directory:i<parts.length-1});
      fs.closeSync(fd); fd=next;
    }
    return fd;
  } catch(error) { fs.closeSync(fd); throw error; }
}
export function fileIdentity(stat) {
  if(!stat.isFile())refuse('not a regular artifact file');
  return `${stat.dev}:${stat.ino}`;
}
export function readExactAt(fd,length,offset=0) {
  const bytes=Buffer.alloc(length);
  for(let n=0;n<length;) {
    const read=fs.readSync(fd,bytes,n,length-n,offset+n);
    if(!read)refuse('file bytes changed while reading');
    n+=read;
  }
  return bytes;
}
export function sameFileAt(fd,parent,name) {
  return fileIdentity(fs.fstatSync(fd,{bigint:true}))===fileIdentity(fs.lstatSync(descriptorPath(parent,name),{bigint:true}));
}
export function readSealedArtifact(directory,row,cap) {
  if(!/^art_[A-Za-z0-9_-]{8,128}$/.test(row.id)||row.path!==path.join(directory,row.id)||
    !Number.isSafeInteger(row.size)||row.size<0||row.size>cap)refuse('artifact integrity failure');
  const root=openAnchoredDirectory(directory);
  try {
    const fd=openAnchoredChild(root,row.id);
    try {
      const before=fs.fstatSync(fd,{bigint:true});
      if(!before.isFile()||before.size!==BigInt(row.size)||!sameFileAt(fd,root,row.id))refuse('artifact integrity failure');
      const bytes=readExactAt(fd,row.size);
      const after=fs.fstatSync(fd,{bigint:true});
      if(after.size!==before.size||after.ctimeNs!==before.ctimeNs||after.mtimeNs!==before.mtimeNs||
        !sameFileAt(fd,root,row.id)||createHash('sha256').update(bytes).digest('hex')!==row.sha256)refuse('artifact integrity failure');
      return bytes;
    } finally {fs.closeSync(fd);}
  } finally {fs.closeSync(root);}
}
