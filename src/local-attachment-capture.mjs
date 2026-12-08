import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { gitEnv } from './git-env.mjs';
import { canonicalJson } from '../packages/job-core/protocol/canonical.mjs';
import { isLiteralScopePath, withheldRepoPath, matchesCredentialPathTerm } from './submission-policy.mjs';
import { artifactSecretRule, hasSecretContent, hasCredentialFieldText } from './redaction.mjs';

const maxFile = 1024 * 1024, maxPatch = 4 * maxFile, maxSelection = 128;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const digest = data => createHash('sha256').update(data).digest('hex');
const fail = code => { throw Object.assign(new Error(code), { code }); };
const text = data => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
const sameFile = (a,b) => a?.dev===b?.dev && a?.ino===b?.ino && a?.size===b?.size &&
  a?.mode===b?.mode && a?.mtimeNs===b?.mtimeNs && a?.ctimeNs===b?.ctimeNs;
const secret = bytes => artifactSecretRule(bytes) || hasSecretContent(text(bytes)) || hasCredentialFieldText(text(bytes));
const stockGit = gitEnv();

function git(cwd,args,{env=stockGit,input,ok=[0],buffer=maxPatch+maxFile}={}) {
  const r=spawnSync('git',args,{cwd,env:{...env,GIT_TERMINAL_PROMPT:'0'},input,maxBuffer:buffer,timeout:15000});
  if(!ok.includes(r.status)) fail('attachment_git_read_failed');
  return r;
}
function entry(root,sha,rel) {
  const v=text(git(root,['--literal-pathspecs','ls-tree','-z',sha,'--',rel]).stdout);
  if(!v) return null;
  const m=/^(\d+) (\S+) ([a-f0-9]+)\t([^\0]+)\0$/.exec(v);
  if(!m||m[4]!==rel) fail('attachment_invalid_base_entry');
  return {mode:m[1],type:m[2],oid:m[3]};
}
function current(root,rel) {
  const parts=rel.split('/');
  let at=root;
  for(const [i,part] of parts.entries()) {
    at=path.join(at,part);
    const s=fs.lstatSync(at,{throwIfNoEntry:false,bigint:true});
    if(!s) return {bytes:null};
    if(s.isSymbolicLink()) return {omit:'symbolic_path'};
    if(i<parts.length-1&&!s.isDirectory()) return {omit:'unsupported_path'};
    if(i<parts.length-1) continue;
    if(!s.isFile()) return {omit:'unsupported_file'};
    if(s.size>BigInt(maxFile)) return {omit:'file_too_large'};
    const fd=fs.openSync(at,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try {
      const before=fs.fstatSync(fd,{bigint:true});
      if(!sameFile(s,before)||fs.realpathSync(at)!==at) fail('attachment_capture_changed');
      const bytes=Buffer.alloc(Number(before.size)+1);
      let n=0;
      while(n<bytes.length) {
        const got=fs.readSync(fd,bytes,n,bytes.length-n,null);
        if(!got) break;
        n+=got;
      }
      if(n!==Number(before.size)||!sameFile(before,fs.fstatSync(fd,{bigint:true}))||!sameFile(before,fs.lstatSync(at,{bigint:true}))) fail('attachment_capture_changed');
      return {bytes:bytes.subarray(0,n),mode:(before.mode&0o100n)?'100755':'100644'};
    } finally { fs.closeSync(fd); }
  }
}
function validText(b) {
  if(!b) return true;
  try { const value=text(b);return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value); }
  catch {return false;}
}

// The caller supplies a published commit that it verified through its existing anchor policy;
// ancestry is checked locally. This helper never contacts a forge or reads an unselected worktree file.
export function captureLocalAttachment({checkout,repo,publishedBase,paths,policy}) {
  if(!path.isAbsolute(checkout??'')||!/^[\w.-]+\/[\w.-]+$/.test(repo??'')||!oid.test(publishedBase??'')||
     !Array.isArray(paths)||!paths.length||paths.length>maxSelection||
     paths.some(p=>typeof p!=='string'||!isLiteralScopePath(p)||p.split('/').some(x=>x.toLowerCase()==='.git')||/[\x00-\x1f\x7f]/.test(p))) fail('invalid_attachment_selection');
  if(!policy||policy.error||!Array.isArray(policy.excludedPaths)||!Array.isArray(policy.credentialPathTerms)||
     [...policy.excludedPaths,...policy.credentialPathTerms].some(s=>typeof s!=='string'||!s)) fail('attachment_policy_unavailable');
  if(new Set(paths.map(p=>p.normalize('NFC').toLowerCase())).size!==paths.length) fail('ambiguous_attachment_selection');
  const selection=[...paths].sort(),root=fs.realpathSync(checkout);
  const query=(...args)=>text(git(root,args).stdout).trimEnd();
  if(query('rev-parse','--show-toplevel')!==root||query('rev-parse',publishedBase+'^{commit}')!==publishedBase||
     git(root,['merge-base','--is-ancestor',publishedBase,'HEAD'],{ok:[0,1]}).status!==0) fail('invalid_attachment_anchor');
  const tip=query('rev-parse','HEAD'), publishedTree=query('rev-parse',publishedBase+'^{tree}');
  const objects=query('rev-parse','--path-format=absolute','--git-path','objects');
  const format=query('rev-parse','--show-object-format');
  const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-local-capture-'));
  try {
    git(scratch,['init','--quiet','--bare','--object-format='+format,'repo']);
    const env={...stockGit,GIT_ALTERNATE_OBJECT_DIRECTORIES:JSON.stringify(objects),GIT_INDEX_FILE:path.join(scratch,'index')};
    const pgit=(args,input)=>git(scratch,['--git-dir='+path.join(scratch,'repo'),...args],{env,input}).stdout;
    pgit(['read-tree',publishedTree]);
    const entries=[], omissions=[], reads=[];
    let total=0;
    for(const rel of selection) {
      const omit=reason=>omissions.push({path:rel,reason});
      if(secret(Buffer.from(rel))) fail('attachment_selection_contains_sensitive_value');
      if(withheldRepoPath(rel,policy.excludedPaths)||matchesCredentialPathTerm(rel,policy.credentialPathTerms)) {omit('withheld_path');continue;}
      const old=entry(root,publishedTree,rel);
      if(old&&(old.type!=='blob'||!['100644','100755'].includes(old.mode))) {omit('unsupported_base_entry');continue;}
      const head=old?null:entry(root,tip,rel);
      const indexed=!old&&!head&&git(root,['--literal-pathspecs','ls-files','--stage','-z','--',rel]).stdout.length>0;
      if(!old&&!head&&!indexed&&git(root,['check-ignore','-q','--',rel],{ok:[0,1]}).status===0) {omit('ignored');continue;}
      const snap=current(root,rel);
      if(snap.omit) {omit(snap.omit);continue;}
      reads.push([rel,snap]);
      if(!old&&!snap.bytes) {omit('not_present');continue;}
      if(old&&Number(query('cat-file','-s',old.oid))>maxFile) {omit('file_too_large');continue;}
      const before=old?git(root,['cat-file','blob',old.oid]).stdout:null;
      const after=snap.bytes;
      if(before&&after&&before.equals(after)&&old.mode===snap.mode) {omit('unchanged');continue;}
      if(!validText(before)||!validText(after)) {omit('non_text');continue;}
      if((before&&secret(before))||(after&&secret(after))) {omit('credential_content');continue;}
      total+=(before?.length??0)+(after?.length??0);
      if(total>maxPatch) fail('attachment_too_large');
      const mode=after?snap.mode:'0';
      const hash=after?text(pgit(['hash-object','--no-filters','-w','--stdin'],after)).trim():publishedBase.replace(/./g,'0');
      pgit(['update-index','-z','--index-info'],Buffer.from(`${mode} ${hash}\t${rel}\0`));
      entries.push({path:rel,disposition:!before?'added':!after?'deleted':'modified',
        before_sha256:before?digest(before):null,after_sha256:after?digest(after):null,
        before_mode:old?.mode??null,after_mode:after?snap.mode:null});
    }
    const inputTree=text(pgit(['write-tree'])).trim();
    const patch=pgit(['diff-tree','--no-commit-id','--full-index','--no-ext-diff','--no-textconv',
      '--no-renames','--text','--no-color','--diff-algorithm=myers','--src-prefix=a/','--dst-prefix=b/','-r','-p',publishedTree,inputTree]);
    if(patch.length>maxPatch) fail('attachment_too_large');
    if(!validText(patch)||secret(patch)) fail('attachment_patch_withheld');
    for(const [rel,snap] of reads) {
      const next=current(root,rel);
      if(next.omit||next.mode!==snap.mode||(next.bytes===null)!==(snap.bytes===null)||
         (next.bytes&&!next.bytes.equals(snap.bytes))) fail('attachment_capture_changed');
    }
    if(query('rev-parse','HEAD')!==tip) fail('attachment_capture_changed');
    const manifest={version:1,repo,published_base:publishedBase,published_tree:publishedTree,input_tree:inputTree,patch_sha256:digest(patch),entries,omissions};
    return {patch,manifest,manifest_sha256:digest(Buffer.from(canonicalJson(manifest)))};
  } catch(error) {
    if(error.code==='ENOENT'||error.code==='ELOOP'||error.code==='ENOTDIR') fail('attachment_capture_changed');
    throw error;
  } finally { fs.rmSync(scratch,{recursive:true,force:true}); }
}
