import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {prepareOwnerReportArtifact} from './owner-report-artifact.mjs';
import {workspaceRoot} from './paths.mjs';
import {openAt,openNoFollow} from './lent-run.mjs';

export const DAY_MS=86400000;
export const W2_ARCHIVE_PLATFORM_UNSUPPORTED='w2_archive_platform_unsupported';
export const W2_ARCHIVE_PLATFORM_MESSAGE='The verified W2 report cannot be read on this bridge platform: descriptor-anchored archive reads are unavailable. No archive bytes were returned.';
const MAX_SECONDS=30*DAY_MS/1000;
const MAX_BYTES=8*1024*1024;
const positive=value=>Number.isSafeInteger(value)&&value>0;

export function normalizeW2Horizon(input) {
  if(input===undefined)return null;
  if(!input||Object.getPrototypeOf(input)!==Object.prototype||
    Object.keys(input).some(key=>!['kind','minimum_seconds','accept_seconds'].includes(key))||
    input.kind!=='owner-report'||!positive(input.minimum_seconds))
    throw new Error('invalid w2_return: expected owner-report and positive minimum_seconds');
  const minimum=input.minimum_seconds;
  const accepted=input.accept_seconds;
  if(accepted!==undefined&&(!positive(accepted)||accepted>MAX_SECONDS||accepted>=minimum))
    throw new Error('invalid w2_return: accept_seconds must be an explicit shorter supported horizon');
  if(minimum>MAX_SECONDS&&accepted===undefined)
    throw new Error('w2_horizon_unavailable: only up to 30 days is supported for owner-report bytes');
  return {kind:'owner-report',seconds:accepted??minimum,minimum_seconds:minimum};
}

// A report file Dalan writes has exactly one link. A second link could name a file outside the archive tree
// under the confined path, so any other count is refused on every platform.
function readReportDescriptor(row,fd) {
  const stat=fs.fstatSync(fd);
  if(!stat.isFile()||stat.nlink!==1||stat.size!==row.size)return null;
  const bytes=Buffer.alloc(row.size);let offset=0;
  while(offset<bytes.length) {
    const n=fs.readSync(fd,bytes,offset,bytes.length-offset,offset);
    if(!n)return null;
    offset+=n;
  }
  // Length and digest validation use these same open-descriptor bytes.
  return fs.fstatSync(fd).size===row.size?bytes:null;
}

function protectedRead(row) {
  const fd=fs.openSync(row.path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {return readReportDescriptor(row,fd);}
  finally {fs.closeSync(fd);}
}

// macOS has no descriptor-relative open in Node, so the opened file is proved instead of the walk trusted.
// Threat model: an attacker can create, rename, link or swap entries only inside the archive tree. One who can
// rename or link files from outside it already holds the owner's account. The order of the checks is what
// makes them sound:
// 1. open the leaf with O_NOFOLLOW (O_NONBLOCK so a FIFO cannot hang) and fstat it: a regular file; keep dev/ino.
// 2. after the open, lstat every directory from the filesystem root down to the archive folder: each is a real
//    directory, never a link, so the confined path names no link.
// 3. lstat the leaf path: not a link, and the same dev/ino as the descriptor. A swap made before or during the
//    open leaves a different inode at the confined path and is refused.
// 4. fstat the descriptor again, last: exactly one link. A hard link planted between 1 and 3 shows up here as a
//    second link. (Its dev/ino comparison is a belt-and-braces restatement of the descriptor's identity.)
// Bytes are read only from that descriptor. Any failure refuses (the caller maps a throw to no bytes).
function verifiedPathRead(row,directory,anchor,{afterOpen}={}) {
  const {O_RDONLY,O_NOFOLLOW,O_NONBLOCK}=fs.constants;
  const steps=[anchor];
  for(const segment of directory.slice(anchor.length).split(path.sep).filter(Boolean))
    steps.push(path.join(steps.at(-1),segment));
  const fd=fs.openSync(row.path,O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
  try {
    const opened=fs.fstatSync(fd,{bigint:true});
    if(!opened.isFile())return null;
    afterOpen?.();
    for(const step of steps) {
      const stat=fs.lstatSync(step,{bigint:true});
      if(!stat.isDirectory()||stat.isSymbolicLink())return null;
    }
    const leaf=fs.lstatSync(row.path,{bigint:true});
    if(leaf.isSymbolicLink()||!leaf.isFile()||leaf.dev!==opened.dev||leaf.ino!==opened.ino)return null;
    const last=fs.fstatSync(fd,{bigint:true});
    if(last.dev!==opened.dev||last.ino!==opened.ino||last.nlink!==1n)return null;
    return readReportDescriptor(row,fd);
  } finally {fs.closeSync(fd);}
}

// Receipt-authorized byte egress uses the Workspace-managed artifacts/<id>
// layout, never a pathname selected by the artifact row. Linux reads through
// retained directory descriptors; macOS proves the opened file (above). Any
// other platform, or missing no-follow flags, is refused with no path fallback.
export function readAnchoredOwnerArchive(row,{platform=process.platform,afterOpen}={}) {
  const {O_DIRECTORY,O_NOFOLLOW,O_NONBLOCK}=fs.constants;
  const root=workspaceRoot();
  if(!path.isAbsolute(root)||!/^art_[a-zA-Z0-9_-]{8,128}$/.test(row.id)||
    row.path!==path.join(root,'artifacts',row.id))return null;
  const directory=path.join(root,'artifacts'), anchor=path.parse(directory).root;
  if(platform==='darwin'&&[O_NOFOLLOW,O_NONBLOCK].every(positive))
    return verifiedPathRead(row,directory,anchor,{afterOpen});
  if(platform!=='linux'||![O_DIRECTORY,O_NOFOLLOW,O_NONBLOCK].every(positive))
    throw Object.assign(new Error(W2_ARCHIVE_PLATFORM_MESSAGE),{code:W2_ARCHIVE_PLATFORM_UNSUPPORTED});
  const held=[];
  const hold=fd=>{held.push(fd);return fd;};
  const isDirectory=fd=>{const stat=fs.fstatSync(fd);return stat.isDirectory()&&!stat.isSymbolicLink?.();};
  try {
    let parent=hold(openNoFollow(anchor,{directory:true}));
    if(!isDirectory(parent))return null;
    for(const segment of directory.slice(anchor.length).split(path.sep)) {
      parent=hold(openAt(parent,segment,{directory:true}));
      if(!isDirectory(parent))return null;
    }
    return readReportDescriptor(row,hold(openAt(parent,row.id)));
  } finally {
    let failure;
    while(held.length)try {fs.closeSync(held.pop());} catch(error) {failure??=error;}
    if(failure)throw failure;
  }
}

export function readVerifiedOwnerBytes(row,reader=protectedRead,{reportUnsupported=false}={}) {
  if(!row||row.kind!=='owner-report'||row.sealed!==1||!positive(row.size)||row.size>MAX_BYTES||
    !/^[0-9a-f]{64}$/.test(row.sha256??''))return null;
  try {
    const bytes=reader(row);
    return Buffer.isBuffer(bytes)&&bytes.length===row.size&&createHash('sha256').update(bytes).digest('hex')===row.sha256
      ? bytes:null;
  } catch(error) {
    if(reportUnsupported&&error?.code===W2_ARCHIVE_PLATFORM_UNSUPPORTED) throw error;
    return null;
  }
}

export function exactOwnerArtifact(db,requestId,ref) {
  if(!ref||ref.kind!=='owner-report'||typeof ref.artifact_id!=='string')return null;
  const row=db.prepare("SELECT * FROM artifacts WHERE id=? AND request_id=? AND kind='owner-report' AND sealed=1")
    .get(ref.artifact_id,requestId);
  return row&&row.size===ref.size&&row.sha256===ref.sha256?row:null;
}


// The adapter gets a proof/pointer, not content or a private path. A result with
// no promised archive keeps its existing metadata-only return behavior.
export function proveW2WakeArchive(store,row,item,started,expected=null){
  const omit=reason=>({ok:false,reason:'inbox_only:'+reason});
  // authority_revoked is also true for a protocol job that simply finished. For a result that promised no archive, only a
  // recorded cancellation time means a withdrawn authority.
  const finishedUnpromised=row?.status==='finished'&&!row.cancelled_at&&store.w2ArchivePromised?.(row.request_id)===false;
  if(row?.request_id!==item?.request_id||(row?.authority_revoked&&!finishedUnpromised)||row?.cancellation_requested||row?.status==='cancelled')
    return omit('authority_changed');
  if(row.revised_by)return omit('superseded');
  if(item.kind!=='t3')return {ok:true,reference:null};
  const source=row.report?.workspace_evidence?.owner_report_artifact;
  if(source==null&&!expected)return {ok:true,reference:null};
  // Only a result admitted with its owner command receipt promises an archive. Any other result (for example a plain bridge
  // submit with no command key) keeps the metadata-only return it always had; an admitted one must still verify below.
  if(!expected&&store.w2ArchivePromised?.(row.request_id)===false)return {ok:true,reference:null};
  const reference={receiptId:row.report?.receipt_id,artifactId:source?.artifact_id,size:source?.size,sha256:source?.sha256};
  if(source?.kind!=='owner-report'||!/^art_[a-zA-Z0-9_-]{8,128}$/.test(reference.artifactId??'')||
    !positive(reference.size)||!/^[0-9a-f]{64}$/.test(reference.sha256??'')||typeof reference.receiptId!=='string')
    return omit('reference_invalid');
  // Only the small bounded document is admissible for an automatic turn.
  if(reference.size>64*1024)return omit('report_too_large');
  if(expected&&JSON.stringify(reference)!==JSON.stringify(expected))return omit('reference_changed');
  let bytes;
  try { bytes=store.w2WakeArtifactRead?.(item,started,row,reference); }
  catch(error) { return omit(error?.code===W2_ARCHIVE_PLATFORM_UNSUPPORTED?W2_ARCHIVE_PLATFORM_UNSUPPORTED:'reference_unavailable'); }
  if(!Buffer.isBuffer(bytes))return omit('reference_unavailable');
  if(bytes.length!==reference.size||createHash('sha256').update(bytes).digest('hex')!==reference.sha256)return omit('reference_changed');
  try {
    const exact=prepareOwnerReportArtifact(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
    if(exact.size!==reference.size||exact.sha256!==reference.sha256)return omit('reference_invalid');
  } catch { return omit('reference_invalid'); }
  return {ok:true,reference};
}
