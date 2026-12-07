import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { gitEnv } from './git-env.mjs';
import { canonicalJson } from '../packages/job-core/protocol/canonical.mjs';

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const decode = bytes => new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
const error = code => Object.assign(new Error(code),{code});
const maxBytes = 4 * 1024 * 1024;
const env = {...gitEnv(),GIT_TERMINAL_PROMPT:'0'};
const git = (cwd,args,{input,override=env}={})=>{
  const r=spawnSync('git',args,{cwd,env:override,input,maxBuffer:16*1024*1024,timeout:15000});
  if(r.status!==0) throw error('attachment_verification_git_failed');
  return r.stdout;
};
function rows(bytes) {
  return decode(bytes).split('\0').filter(Boolean).map(row=>{
    const m=/^(\d+) (\S+) ([a-f0-9]+)\t(.+)$/.exec(row);
    if(!m) throw error('attachment_unsupported_tree_entry');
    return {mode:m[1],type:m[2],oid:m[3],path:m[4]};
  });
}
function sealedBytes(data) {
  if(!Buffer.isBuffer(data)||data.length>maxBytes) throw error('attachment_invalid_patch');
  return Buffer.from(data);
}
function unchanged(a,b) {
  return a.dev===b.dev&&a.ino===b.ino&&a.mode===b.mode&&a.size===b.size&&
    a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
}
function liveFile(cwd,rel,expectedMode,expectedOid,format) {
  let file=cwd;
  for(const part of rel.split('/')) {
    if(!part||part==='.'||part==='..'||part.toLowerCase()==='.git') return false;
    file=path.join(file,part);
    const s=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
    if(!s||s.isSymbolicLink()) return false;
  }
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const before=fs.fstatSync(fd,{bigint:true});
    if(!before.isFile()||fs.realpathSync(file)!==file||(before.mode&0o100n?'100755':'100644')!==expectedMode) return false;
    const hasher=createHash(format).update(`blob ${before.size}\0`);
    const data=Buffer.alloc(65536);
    let bytes=0n;
    for(;;) {
      const n=fs.readSync(fd,data,0,data.length,null);
      if(!n) break;
      bytes+=BigInt(n);
      if(bytes>before.size) return false;
      hasher.update(data.subarray(0,n));
    }
    return bytes===before.size&&unchanged(before,fs.fstatSync(fd,{bigint:true}))&&
      unchanged(before,fs.lstatSync(file,{bigint:true}))&&hasher.digest('hex')===expectedOid;
  } finally {fs.closeSync(fd);}
}
function existsOrHasUnsafeAncestor(cwd,rel) {
  let file=cwd;
  const parts=rel.split('/');
  for(const [i,part] of parts.entries()){
    if(!part||part==='..'||part==='.'||part.toLowerCase()==='.git') return true;
    file=path.join(file,part);
    const s=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!s) return false;
    if(i===parts.length-1||!s.isDirectory()||s.isSymbolicLink()) return true;
  }
  return false;
}

// Returns a proof and a fresh guard, not permission or a live apply operation.
// The integration must serialize the final guard with the apply it controls.
export function verifyLocalAttachmentResult({
  checkout, repo, manifest, manifestSha256, sealedPatch, expectedInputTree,
  outputDelta, deltaBase, expectedOutputTree, expiresAtMs, now=Date.now,
}) {
  const fresh=()=>{
    if(!Number.isSafeInteger(expiresAtMs)||now()>=expiresAtMs) throw error('attachment_input_expired');
  };
  fresh();
  if(!path.isAbsolute(checkout??'') || typeof repo!=='string' || manifest?.version!==1 || manifest.repo!==repo ||
     ![manifest.published_base,manifest.published_tree,manifest.input_tree,deltaBase,expectedOutputTree].every(v=>oid.test(v??'')) ||
     manifest.input_tree!==expectedInputTree || deltaBase!==expectedInputTree ||
     sha(Buffer.from(canonicalJson(manifest)))!==manifestSha256) throw error('attachment_result_binding_mismatch');
  const patch=sealedBytes(sealedPatch), delta=sealedBytes(outputDelta);
  if(sha(patch)!==manifest.patch_sha256) throw error('attachment_patch_digest_mismatch');
  const root=fs.realpathSync(checkout);
  const q=(...args)=>decode(git(root,args)).trimEnd();
  if(q('rev-parse','--show-toplevel')!==root||q('rev-parse',manifest.published_base+'^{commit}')!==manifest.published_base||
     q('rev-parse',manifest.published_base+'^{tree}')!==manifest.published_tree) throw error('attachment_published_tree_mismatch');
  const format=q('rev-parse','--show-object-format'), objects=q('rev-parse','--path-format=absolute','--git-path','objects');
  const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-local-verify-'));
  let inputRows, publishedPaths, additions;
  try {
    git(scratch,['init','--quiet','--bare','--object-format='+format,'repo']);
    const override={...env,GIT_ALTERNATE_OBJECT_DIRECTORIES:JSON.stringify(objects),GIT_INDEX_FILE:path.join(scratch,'index')};
    const privateGit=(args,input)=>git(scratch,['--git-dir='+path.join(scratch,'repo'),...args],{input,override});
    privateGit(['read-tree',manifest.published_tree]);
    if(patch.length) privateGit(['apply','--cached','--whitespace=nowarn','-'],patch);
    if(decode(privateGit(['write-tree'])).trim()!==expectedInputTree) throw error('attachment_input_tree_mismatch');
    inputRows=rows(privateGit(['ls-tree','-r','-z',expectedInputTree]));
    const originRows=rows(privateGit(['ls-tree','-r','-z',manifest.published_tree]));
    const origin=new Map(originRows.map(e=>[e.path,e])),input=new Map(inputRows.map(e=>[e.path,e]));
    publishedPaths=[...origin.keys()];
    const changed=[...new Set([...origin.keys(),...input.keys()])].sort().filter(p=>
      origin.get(p)?.oid!==input.get(p)?.oid||origin.get(p)?.mode!==input.get(p)?.mode);
    if(!Array.isArray(manifest.entries)||manifest.entries.length!==changed.length||!Array.isArray(manifest.omissions)||
       manifest.omissions.some(e=>!e||typeof e.path!=='string'||changed.includes(e.path)))
      throw error('attachment_manifest_entries_mismatch');
    const observed=(e)=>e?sha(privateGit(['cat-file','blob',e.oid])):null;
    for(const [i,p] of changed.entries()){
      const a=origin.get(p),b=input.get(p),e=manifest.entries[i];
      if(!e||e.path!==p||e.disposition!==(!a?'added':!b?'deleted':'modified')||
         e.before_mode!==(a?.mode??null)||e.after_mode!==(b?.mode??null)||
         e.before_sha256!==observed(a)||e.after_sha256!==observed(b)) throw error('attachment_manifest_entries_mismatch');
    }
    if(delta.length) privateGit(['apply','--cached','--whitespace=nowarn','-'],delta);
    if(decode(privateGit(['write-tree'])).trim()!==expectedOutputTree) throw error('attachment_output_tree_mismatch');
    const before=new Map(inputRows.map(e=>[e.path,e]));
    const outputRows=rows(privateGit(['ls-tree','-r','-z',expectedOutputTree]));
    additions=outputRows.filter(e=>!before.has(e.path)).map(e=>e.path);
    if([...inputRows,...outputRows].some(e=>e.type!=='blob'||!['100644','100755'].includes(e.mode))) throw error('attachment_unsupported_tree_entry');
  } finally {fs.rmSync(scratch,{recursive:true,force:true});}
  const assertCallerUnchanged=()=>{
    fresh();
    const beforeHead=q('rev-parse','HEAD');
    try {
      const actualIndex=decode(git(root,['ls-files','-z','--cached'])).split('\0').filter(Boolean);
      const expectedPaths=new Set(inputRows.map(e=>e.path));
      // Extra staged tracked files (including a selected deletion still present in the old index)
      // cannot stand in for actual worktree identity; allow only those whose bytes are absent.
      const extra=[...new Set([...actualIndex,...publishedPaths])].filter(rel=>!expectedPaths.has(rel));
      if(inputRows.some(e=>!liveFile(root,e.path,e.mode,e.oid,format))||
         [...extra,...additions].some(rel=>existsOrHasUnsafeAncestor(root,rel))||
         q('rev-parse','HEAD')!==beforeHead) throw error('attachment_caller_conflict');
    } catch(e) {
      if(['ENOENT','ENOTDIR','ELOOP'].includes(e.code)) throw error('attachment_caller_conflict');
      throw e;
    }
    fresh();
    return true;
  };
  fresh();
  let callerMatches;
  try {callerMatches=assertCallerUnchanged();}
  catch(e) {if(e.code!=='attachment_caller_conflict')throw e;callerMatches=false;}
  return {input_tree:expectedInputTree,output_tree:expectedOutputTree,output_delta_sha256:sha(delta),
    caller_matches:callerMatches,apply_conflict:callerMatches?null:'attachment_caller_conflict',assertCallerUnchanged};
}
