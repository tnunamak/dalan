import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { gitEnv } from './git-env.mjs';

const sha1 = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
// The one size cap on a sealed patch: the workspace seals no patch above it and the materializer
// accepts every patch up to it, so no sealed patch falls between two caps.
export const SEALED_PATCH_MAX_BYTES = 24*2**20;
const label = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
const candidateName = value => typeof value === 'string' && /^candidate-[a-zA-Z0-9]+$/.test(value);
const contains = (root, other) => {
  const relative = path.relative(root, other);
  return relative === '' || (relative !== '..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative));
};

// These commands only read a bridge-owned local object store. No agent
// Git configuration, hooks, external filters, credentials, or network protocol.
function runGit(cwd, args, input) {
  const result=spawnSync('git',['-c','protocol.allow=never','-c','protocol.file.allow=always',
    '-c','core.autocrlf=false',...args], {
    cwd,input,encoding:'utf8',timeout:30000,maxBuffer:1024*1024,
    env:gitEnv({PATH:process.env.PATH??'/usr/bin:/bin',GIT_TERMINAL_PROMPT:'0'})
  });
  return result.status===0&&!result.error ? result.stdout.trim() : null;
}

// Every folder above `root` that another user can change, so that what is below it cannot be trusted. `root` need not exist yet.
export function untrustedFolders(root) {
  let existing=path.resolve(root);
  while(!fs.existsSync(existing)) existing=path.dirname(existing);
  const target=path.join(fs.realpathSync(existing),path.relative(existing,path.resolve(root)));
  const found=[];
  for(let folder=path.dirname(target);;folder=path.dirname(folder)) {
    const stat=fs.lstatSync(folder,{throwIfNoEntry:false});
    if(stat&&(!stat.isDirectory() ||
      (process.getuid && stat.uid!==0 && stat.uid!==process.getuid()) ||
      ((stat.mode&0o022)!==0 && !(stat.uid===0 && (stat.mode&0o1000)!==0)))) found.push(folder);
    if(folder===path.dirname(folder)) return found;
  }
}

function privateRoot(root) {
  const st=fs.lstatSync(root);
  if(!st.isDirectory() || (process.getuid && st.uid!==process.getuid()) || (st.mode&0o077)!==0)
    throw new Error('candidate_root_not_private');
  const canonical=fs.realpathSync(root);
  if(untrustedFolders(canonical).length) throw new Error('candidate_root_ancestor_untrusted');
  return canonical;
}

function candidateDir(root, directory) {
  const realRoot=privateRoot(root);
  const absolute=path.resolve(directory);
  if(path.dirname(absolute)!==realRoot || !candidateName(path.basename(absolute)))
    throw new Error('candidate_path_invalid');
  const stat=fs.lstatSync(absolute);
  if(!stat.isDirectory() || fs.realpathSync(absolute)!==absolute ||
    (process.getuid && stat.uid!==process.getuid()) || (stat.mode&0o077)!==0)
    throw new Error('candidate_path_invalid');
  return absolute;
}

const sameFile=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mode===b.mode&&
  a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;

// Seal raw worktree and Git state. Never run Git to recheck a candidate:
// its untrusted-on-reopen local config must not be interpreted first.
function digestTree(directory,baseSha,gitTree,executionInput=null) {
  if(!sha1(baseSha)||!sha1(gitTree)) throw new Error('candidate_identity_invalid');
  const hash=createHash('sha256');
  hash.update(JSON.stringify(['candidate-v2',baseSha,gitTree])+'\n');
  // This content digest intentionally records Git's executable-bit model, not
  // full filesystem modes or metadata; the existing tree_digest remains unchanged.
  const executionHash=executionInput&&createHash('sha256').update('dalan-execution-source-v1\n');
  let executionCompatible=true;
  const inputEntry=(kind,relative,detail='')=>
    executionHash?.update(kind+':'+Buffer.from(relative).toString('base64')+':'+detail+'\n');
  const expectedHead=createHash('sha256').update(baseSha+'\n').digest('hex');
  const chunk=Buffer.allocUnsafe(64*1024);
  let entries=0,bytes=0n,headSeen=false,indexSeen=false;
  function walk(relative) {
    const folder=path.join(directory,relative);
    const folderBefore=fs.lstatSync(folder,{bigint:true});
    if(!folderBefore.isDirectory()) throw new Error('candidate_changed');
    for(const rawName of fs.readdirSync(folder,{encoding:'buffer'}).sort(Buffer.compare)) {
      if(++entries>50000) throw new Error('candidate_tree_too_large');
      const name=rawName.toString('utf8');
      if(!Buffer.from(name).equals(rawName)) throw new Error('candidate_tree_path_encoding');
      const child=path.join(relative,name), file=path.join(directory,child);
      const before=fs.lstatSync(file,{bigint:true});
      const mode=Number(before.mode&0o7777n);
      const sourcePath=child.split(path.sep).join('/');
      const parts=sourcePath.split('/');
      const sourceEntry=parts[0]!=='.git'&&!parts.includes('.git')&&!parts.includes('node_modules');
      if(parts[0]!=='.git'&&!sourceEntry) executionCompatible=false;
      if(before.isDirectory()) {
        hash.update(JSON.stringify(['dir',child,mode])+'\n');
        if(sourceEntry) inputEntry('d',sourcePath);
        walk(child);
        continue;
      }
      if(before.isSymbolicLink() && child!=='.git' && !child.startsWith('.git'+path.sep)) {
        const target=fs.readlinkSync(file,{encoding:'buffer'});
        if(!sameFile(before,fs.lstatSync(file,{bigint:true}))) throw new Error('candidate_changed');
        hash.update(JSON.stringify(['symlink',child,mode,target.toString('base64')])+'\n');
        if(sourceEntry) inputEntry('l',sourcePath,target.toString('base64'));
        continue;
      }
      if(!before.isFile() || child==='.git') throw new Error('candidate_tree_special_file');
      bytes+=before.size;
      if(bytes>1024n*1024n*1024n) throw new Error('candidate_tree_too_large');
      const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
      try {
        const opened=fs.fstatSync(fd,{bigint:true});
        if(!sameFile(before,opened)) throw new Error('candidate_changed');
        const raw=createHash('sha256');
        for(let n;(n=fs.readSync(fd,chunk,0,chunk.length,null))!==0;) raw.update(chunk.subarray(0,n));
        if(!sameFile(opened,fs.fstatSync(fd,{bigint:true})) ||
           !sameFile(opened,fs.lstatSync(file,{bigint:true}))) throw new Error('candidate_changed');
        const rawDigest=raw.digest('hex');
        if(child===path.join('.git','HEAD')) {
          if(rawDigest!==expectedHead) throw new Error('candidate_head_changed');
          headSeen=true;
        }
        if(child===path.join('.git','index')) indexSeen=true;
        hash.update(JSON.stringify(['file',child,mode,rawDigest])+'\n');
      if(sourceEntry) inputEntry('f',sourcePath,((mode&0o100)?'1:':'0:')+rawDigest);
      } finally { fs.closeSync(fd); }
    }
    if(!sameFile(folderBefore,fs.lstatSync(folder,{bigint:true}))) throw new Error('candidate_changed');
  }
  walk('');
  if(!headSeen||!indexSeen) throw new Error('candidate_git_state_missing');
  if(executionInput) executionInput.sha256=executionCompatible?executionHash.digest('hex'):null;
  return hash.digest('hex');
}

function remove(root,dir) {
  try { fs.rmSync(candidateDir(root,dir),{recursive:true,force:false}); return true; }
  catch(error) { return error.code==='ENOENT' && fs.existsSync(root); }
}

/**
 * Bridge-side only. The caller obtains patch bytes from the sealed artifact
 * whose request, report, current claim and epoch it already verified. Root
 * is an existing owner-private directory never mounted in the worker
 * sandbox, not a location in the checkout. The caller must establish that
 * isolation separately: path checks and filesystem modes cannot exclude a
 * worker running as the same uid. The local mirror is bridge-owned.
 * No report or landing side effect is performed here. A failed Git stage is
 * a candidate-none fact; a finish adapter may still record the worker report.
 */
// The raw NUL form cannot confuse a newline, quote or path delimiter for a
// second record. No rename inference: the deletion side forces full fallback.
export function parseMaterializedChangeList(raw,regularOids) {
  if(!Buffer.isBuffer(raw)||raw.length===0||raw.length>1024*1024||raw.at(-1)!==0)return null;
  const text=raw.toString('utf8');
  if(!Buffer.from(text).equals(raw))return null;
  const fields=text.slice(0,-1).split('\0'), changes=[], seen=new Set();
  if(fields.length%2!==0||fields.length>4096)return null;
  for(let i=0;i<fields.length;i+=2){
    const meta=/^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([A-Z])$/.exec(fields[i]);
    const path=fields[i+1];
    if(!meta||!path||seen.has(path))return null;
    seen.add(path);
    const [,oldMode,newMode,oldOid,newOid,status]=meta;
    const zero='0'.repeat(40), regular=/^100(?:644|755)$/;
    const kind=status==='A'&&oldMode==='000000'&&oldOid===zero&&regular.test(newMode)&&newOid!==zero?'added_regular'
      :status==='M'&&oldMode===newMode&&regular.test(newMode)&&oldOid!==zero&&newOid!==zero&&oldOid!==newOid?'modified_regular'
      :'unsupported';
    if(kind!=='unsupported'&&regularOids) {
      if(oldOid!==zero) regularOids.add(oldOid);
      regularOids.add(newOid);
    }
    changes.push({kind,path});
  }
  return changes;
}

// Exact, bounded Git blob bytes are positive text evidence. Mode bits and
// diff attributes can label binary blobs as regular/text, so neither suffices.
export function materializedBlobsAreText(raw, oids) {
  if(!Buffer.isBuffer(raw)) return false;
  let at=0;
  for(const oid of oids) {
    const end=raw.indexOf(10,at);
    if(end<0 || end-at>80) return false;
    const header=raw.subarray(at,end).toString('ascii').split(' ');
    if(header.length!==3||header[0]!==oid||header[1]!=='blob'||!/^\d{1,7}$/.test(header[2])) return false;
    const size=Number(header[2]), next=end+1+size;
    if(next>=raw.length||raw[next]!==10) return false;
    const bytes=raw.subarray(end+1,next), decoded=bytes.toString('utf8');
    if(/%PDF-[0-9]+\.[0-9]+/.test(decoded.slice(0,1024))) return false;
    if(!Buffer.from(decoded).equals(bytes)||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(decoded)) return false;
    at=next+1;
  }
  return at===raw.length;
}

// Require an exact, warning-free record for every path from each frozen tree.
// In particular, never substitute the checkout's attribute view if Git cannot
// resolve an ancestor or the installed Git predates pinned attribute reads.
function allowFrozenAttributes(raw,paths) {
  if(!Buffer.isBuffer(raw)||raw.at(-1)!==0) return false;
  const text=raw.toString('utf8');
  if(!Buffer.from(text).equals(raw)) return false;
  const fields=text.slice(0,-1).split('\0');
  if(fields.length!==paths.length*9) return false;
  let at=0;
  for(const path of paths) for(const key of ['binary','diff','text']) {
    if(fields[at++]!==path || fields[at++]!==key) return false;
    const value=fields[at++];
    const benign=key==='binary'?['unspecified','unset']:key==='diff'?['unspecified','set']:['unspecified','set','auto'];
    if(!benign.includes(value)) return false;
  }
  return true;
}
function allNumstatText(raw,paths) {
  if(!Buffer.isBuffer(raw)||raw.at(-1)!==0) return false;
  const text=raw.toString('utf8');
  if(!Buffer.from(text).equals(raw)) return false;
  const expected=new Set(paths);
  for(const line of text.slice(0,-1).split('\0')) {
    const match=/^\d+\t\d+\t(.+)$/.exec(line);
    if(!match||!expected.delete(match[1])) return false;
  }
  return expected.size===0;
}

export function captureMaterializedChanges(directory,base,tree,planRevision,run=spawnSync) {
  if(typeof planRevision!=='string'||!/^[-A-Za-z0-9_.:]{1,128}$/.test(planRevision)) return null;
  try {
    if(!sha1(base)||!sha1(tree)) return null;
    const deadline=performance.now()+3000;
    const options={cwd:directory,maxBuffer:1024*1024,
      env:gitEnv({PATH:process.env.PATH??'/usr/bin:/bin',GIT_TERMINAL_PROMPT:'0'})};
    const git=(args,{input}={})=>{
      const remaining=Math.floor(deadline-performance.now());
      if(remaining<=0)return null;
      const result=run('git',['-c','protocol.allow=never','-c','core.autocrlf=false',...args],
        {...options,input,timeout:Math.min(1500,remaining),killSignal:'SIGKILL'});
      return result.status===0&&!result.error&&!result.stderr?.length&&performance.now()<=deadline?result.stdout:null;
    };
    const raw=git(['diff-tree','--raw','--no-renames','--no-commit-id','--no-abbrev','-r','-z',base,tree,'--']);
    const oids=new Set(), changes=parseMaterializedChangeList(raw,oids);
    if(!changes || changes.some(change=>change.kind==='unsupported')) return changes;
    const paths=changes.map(change=>change.path);
    if(paths.some(path=>path.split('/').some(part=>part==='.'||part==='..'||!(/^[A-Za-z0-9_.@+-]+$/).test(part))))return null;
    const blobs=git(['cat-file','--batch'],{input:[...oids].join('\n')+'\n'});
    if(!materializedBlobsAreText(blobs,oids)) return null;
    for(const source of new Set([base,tree])) {
      const attrs=git(['check-attr','--source='+source,'-z','--stdin','binary','diff','text'],{input:paths.join('\0')+'\0'});
      if(!allowFrozenAttributes(attrs,paths))return null;
      const stats=git(['--attr-source='+source,'diff-tree','--numstat','--no-textconv','--no-ext-diff',
        '--no-renames','--no-commit-id','-r','-z',base,tree,'--']);
      if(!allNumstatText(stats,paths))return null;
    }
    return changes;
  } catch { return null; }
}

export function materializeDelegatedCandidate({ root, mirror, workerWorkspace, request_id,
  report_id, base_sha, patch_sha256, patch, directory_name, areaCoverageRevision, created_at=new Date().toISOString() }) {
  if(!label(request_id)||!label(report_id)||!sha1(base_sha)||!sha256(patch_sha256)||
    !Buffer.isBuffer(patch)||patch.length===0||patch.length>SEALED_PATCH_MAX_BYTES||
    createHash('sha256').update(patch).digest('hex')!==patch_sha256)
    return {candidate:null,reason:'sealed_patch_invalid'};
  let realRoot, directory;
  const fail=reason=>{
    if(directory&&!remove(realRoot,directory)) return {candidate:null,reason,cleanup_pending:true};
    return {candidate:null,reason};
  };
  try {
    realRoot=privateRoot(root);
    const working=fs.realpathSync(workerWorkspace), local=fs.realpathSync(mirror);
    if([[realRoot,working],[realRoot,local],[working,local]].some(([a,b])=>contains(a,b)||contains(b,a)))
      return fail('candidate_root_not_private');
    if(directory_name===undefined) directory=fs.mkdtempSync(path.join(realRoot,'candidate-'));
    else {
      if(!candidateName(directory_name)) return fail('candidate_materialization_failed');
      const reserved=path.join(realRoot,directory_name);
      fs.mkdirSync(reserved,{mode:0o700}); // Never take ownership of a preexisting path.
      directory=reserved;
    }
    fs.chmodSync(directory,0o700);
    if(runGit(directory,['init','--quiet','--template=','--object-format=sha1'])===null)
      return fail('candidate_checkout_unavailable');
    // Fetch just the pinned commit from the exact absolute local mirror path.
    // A missing/stripped local commit is not repaired by reaching a forge.
    if(runGit(directory,['fetch','--quiet','--no-tags','--no-recurse-submodules','--depth=1','--',local,base_sha])===null ||
       runGit(directory,['rev-parse','FETCH_HEAD'])!==base_sha ||
       runGit(directory,['checkout','--quiet','--detach',base_sha])===null ||
       runGit(directory,['rev-parse','HEAD'])!==base_sha) return fail('candidate_base_unavailable');
    if(runGit(directory,['apply','--index','--whitespace=nowarn','-'],patch)===null)
      return fail('patch_does_not_apply');
    const git_tree=runGit(directory,['write-tree']);
    if(!sha1(git_tree)) return fail('candidate_tree_unavailable');
    const changes=captureMaterializedChanges(directory,base_sha,git_tree,areaCoverageRevision);
    const executionInput={};
    const tree_digest=digestTree(directory,base_sha,git_tree,executionInput);
    return {candidate:Object.freeze({request_id,report_id,base_sha,patch_sha256,tree_digest,git_tree,
      execution_input_sha256:executionInput.sha256,materialized_path:directory,created_at,
      ...(changes?{changed_path_receipt:{request_id,report_id,base:base_sha,tree:git_tree,tree_digest,patch_sha256,complete:true,planRevision:areaCoverageRevision,changes}}:{})}),reason:null};
  } catch(error) {
    return fail(error?.message==='candidate_root_ancestor_untrusted'?error.message:'candidate_materialization_failed');
  }
}

/** Recompute materialization; an unverifiable tree must never be reused. */
export function recheckDelegatedCandidate(root, candidate) {
  try {
    if(!sha256(candidate?.tree_digest)) throw new Error('candidate_digest_missing');
    const executionInput={};
    const observed=digestTree(candidateDir(root,candidate.materialized_path),candidate.base_sha,candidate.git_tree,executionInput);
    if(candidate.execution_input_sha256!=null&&executionInput.sha256!==candidate.execution_input_sha256)
      return {ok:false,reason:'candidate_changed',tree_digest:observed};
    return observed===candidate.tree_digest ? {ok:true,tree_digest:observed} :
      {ok:false,reason:'candidate_changed',tree_digest:observed};
  } catch {
    return {ok:false,reason:'candidate_changed',tree_digest:null};
  }
}

/** Only remove the named immediate child of the configured private root. */
export function removeDelegatedCandidate(root,candidate) {
  return Boolean(candidate?.materialized_path)&&remove(root,candidate.materialized_path);
}

// The protected set is sampled only after readdir. A worker reserves its
// unique name before launch and keeps it until its result is durable or removed.
// Sample active names together with the database paths before any removal awaits.
export async function sweepDelegatedCandidateOrphans(root, db, building=new Set()) {
  let canonical, entries;
  try {
    canonical=privateRoot(root);
    entries=(await fs.promises.readdir(canonical,{withFileTypes:true}))
      .filter(entry=>entry.isDirectory()&&candidateName(entry.name));
  } catch(error) {
    if(error.code==='ENOENT') return 0;
    throw error;
  }
  if(!entries.length) return 0;
  const protectedNames=new Set(building);
  const names=new Set(entries.map(entry=>entry.name));
  // M-478: protect only live candidates -- those whose verification
  // obligation is still unsettled. A settled (or never-checkable) result's
  // materialized_path is history, not a reason to keep the directory.
  for(const {materialized_path} of db.prepare(`SELECT json_extract(d.fields,'$.candidate.materialized_path') AS materialized_path
    FROM delegated_results d JOIN delegated_result_obligations o USING(report_id)
    WHERE o.kind='verification' AND o.state IN ('open','unresolved','indeterminate')
      AND json_extract(d.fields,'$.candidate.state')='materialized'
      AND json_type(d.fields,'$.candidate.materialized_path')='text'`).iterate()) {
    if(path.dirname(materialized_path)===canonical&&names.has(path.basename(materialized_path)))
      protectedNames.add(path.basename(materialized_path));
  }
  // A delete record owns this exact name, even after a refusal or removal. An orphan scan must not
  // override its verification or treat a newer directory at a previously removed name as the old one.
  // Read before each removal, not just once: an earlier async removal can overlap a new delete.
  const recordedDelete=db.prepare(`SELECT 1 FROM job_deleted_candidates
    WHERE json_extract(candidate,'$.materialized_path')=? LIMIT 1`);
  let removed=0, firstError;
  for(const {name} of entries) {
    const file=path.join(canonical,name);
    if(protectedNames.has(name)||building.has(name)||recordedDelete.get(file)) continue;
    try {
      const directory=candidateDir(canonical,file);
      await fs.promises.rm(directory,{recursive:true,force:false});
      removed++;
    } catch(error) {
      if(error.code!=='ENOENT') firstError??=error;
    }
  }
  if(firstError) throw firstError;
  return removed;
}

// Run database-free Git work off the request/lease event loop.
export function materializeDelegatedCandidateInWorker(args) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{workerData:{operation:'materialize-delegated-candidate',args}});
    worker.once('message',resolve);
    worker.once('error',reject);
    worker.once('exit',()=>reject(new Error('candidate materialization worker stopped before reporting')));
  });
}
if(!isMainThread&&workerData?.operation==='materialize-delegated-candidate') {
  const args=workerData.args;
  parentPort.postMessage(materializeDelegatedCandidate({...args,patch:Buffer.from(args.patch)}));
}

// The in-process metadata key cannot be supplied by a worker JSON payload.
export const FINISH_MATERIALIZATION = Symbol('finish-materialization');
const failureCodes = new Set(['sealed_patch_invalid','candidate_root_not_private',
  'candidate_checkout_unavailable','candidate_base_unavailable','patch_does_not_apply',
  'candidate_tree_unavailable','candidate_materialization_failed','candidate_root_ancestor_untrusted']);

export function bindFinishMaterialization(prepared, {requestId, claimId, epoch, sealedPatch, baseSha}) {
  if(!prepared || prepared.request_id!==requestId || prepared.claim_id!==claimId || prepared.epoch!==epoch ||
     !/^report_[a-f0-9-]{36}$/.test(prepared.report_id??'')) return null;
  if(!sealedPatch) return {report_id:prepared.report_id,candidate:{state:'none',reason:'sealed_patch_unavailable'}};
  if(prepared.patch_sha256!==sealedPatch.sha256 || prepared.base_sha!==baseSha)
    return {report_id:prepared.report_id,candidate:{state:'none',reason:'candidate_changed'}};
  const c=prepared.candidate;
  if(!c) return {report_id:prepared.report_id,candidate:{state:'none',
    reason:failureCodes.has(prepared.reason)?prepared.reason:'candidate_materialization_failed'}};
  if(c.request_id!==requestId||c.report_id!==prepared.report_id||c.base_sha!==baseSha||
    c.patch_sha256!==sealedPatch.sha256||!sha256(c.tree_digest)||!sha1(c.git_tree)||
    (c.execution_input_sha256!=null&&!sha256(c.execution_input_sha256))||
    typeof c.materialized_path!=='string'||!path.isAbsolute(c.materialized_path))
    return {report_id:prepared.report_id,candidate:{state:'none',reason:'candidate_changed'}};
  return {report_id:prepared.report_id,candidate:{state:'materialized',...c,epoch,artifact_id:sealedPatch.artifact_id}};
}
