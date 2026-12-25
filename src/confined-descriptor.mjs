import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {ARTIFACT_INTEGRITY_FAILURE} from './scoped-artifact-projection.mjs';

const { O_RDONLY,O_NOFOLLOW,O_DIRECTORY,O_NONBLOCK }=fs.constants;
const flags=O_NOFOLLOW|O_NONBLOCK;
function refuse(message,code='confined_path_unavailable') {throw Object.assign(new Error(message),{code});}
// The path of a held directory, or of one name in it. It names the directory OBJECT, so replacing the directory's own path
// changes nothing. Linux: the process's descriptor. macOS has no such view, but names an object by device and inode under
// /.vol; the open descriptor keeps that inode from being reused.
const HELD_DIRECTORY={
  linux:fd=>`/proc/self/fd/${fd}`,
  darwin:(fd,io)=>{const {dev,ino}=io.fstatSync(fd,{bigint:true});return `/.vol/${dev}/${ino}`;},
};
export const holdsDirectories=(platform=process.platform)=>Object.hasOwn(HELD_DIRECTORY,platform);
export function descriptorPath(fd,name='',{platform=process.platform,io=fs}={}) {
  if(name&&(!/^[^/\\\0]+$/.test(name)||name==='.'||name==='..'))refuse('unsafe path component');
  if(!holdsDirectories(platform))refuse('this host cannot name a held directory');
  const held=HELD_DIRECTORY[platform](fd,io);
  return name?`${held}/${name}`:held;
}
// A platform string alone does not say whether this process can use its
// descriptor namespace (for example, a restricted or missing proc mount).
export function confinedDescriptorCapability({platform=process.platform,io=fs}={}) {
  if(!holdsDirectories(platform)||!O_NOFOLLOW||!O_DIRECTORY)
    return {available:false,reason:'confined_host_unsupported'};
  let root,view,available=false;
  try {
    root=io.openSync('/',O_RDONLY|O_DIRECTORY|flags);
    // The held path is a link (Linux) or a lookup by number (macOS). Do not use it for
    // workspace IO unless it resolves to the exact directory still held by the descriptor.
    view=io.openSync(descriptorPath(root,'',{platform,io}),O_RDONLY|O_DIRECTORY);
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

// macOS turns /.vol/DEVICE/INODE into an ordinary path and then walks it, so a folder above could change in between.
// Look the name up again: it must still be the object just opened. (Linux resolves the descriptor itself; nothing to check.)
function confirmChild(parent,name,fd,platform=process.platform) {
  if(platform!=='darwin')return fd;
  try {
    const opened=fs.fstatSync(fd,{bigint:true}), named=fs.lstatSync(descriptorPath(parent,name),{bigint:true});
    if(opened.dev===named.dev&&opened.ino===named.ino)return fd;
  } catch(error) { fs.closeSync(fd); throw error; }
  fs.closeSync(fd);
  return refuse('the path changed while it was opened');
}
export function openAnchoredDirectory(directory) {
  if(!holdsDirectories()||!O_NOFOLLOW||!O_DIRECTORY)refuse('this host cannot open a confined workspace directory');
  let fd=fs.openSync('/',O_RDONLY|O_DIRECTORY|flags);
  try {
    for(const part of path.resolve(directory).split('/').filter(Boolean)) {
      const next=confirmChild(fd,part,fs.openSync(descriptorPath(fd,part),O_RDONLY|O_DIRECTORY|flags));
      fs.closeSync(fd); fd=next;
    }
    return fd;
  } catch(error) { fs.closeSync(fd); throw error; }
}
export function openAnchoredChild(parent,name,{directory=false,access=O_RDONLY,mode=0o600}={}) {
  try { return confirmChild(parent,name,fs.openSync(descriptorPath(parent,name),access|flags|(directory?O_DIRECTORY:0),mode)); }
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
  // The record does not fit this folder, for example after the folder moved. That says nothing about the bytes, so no code.
  if(!/^art_[A-Za-z0-9_-]{8,128}$/.test(row.id)||row.path!==path.join(directory,row.id)||
    !Number.isSafeInteger(row.size)||row.size<0||row.size>cap)refuse('artifact integrity failure');
  const root=openAnchoredDirectory(directory);
  try {
    const fd=openAnchoredChild(root,row.id);
    try {
      const before=fs.fstatSync(fd,{bigint:true});
      if(!before.isFile()||before.size!==BigInt(row.size)||!sameFileAt(fd,root,row.id))refuse('artifact integrity failure',ARTIFACT_INTEGRITY_FAILURE);
      const bytes=readExactAt(fd,row.size);
      const after=fs.fstatSync(fd,{bigint:true});
      if(after.size!==before.size||after.ctimeNs!==before.ctimeNs||after.mtimeNs!==before.mtimeNs||
        !sameFileAt(fd,root,row.id)||createHash('sha256').update(bytes).digest('hex')!==row.sha256)refuse('artifact integrity failure',ARTIFACT_INTEGRITY_FAILURE);
      return bytes;
    } finally {fs.closeSync(fd);}
  } finally {fs.closeSync(root);}
}
