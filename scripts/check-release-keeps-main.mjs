#!/usr/bin/env node
// Read local Git objects only. Never fetch, change a ref, check out a tree, or publish.
import {spawnSync} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';

const env={...process.env,GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:'',GIT_TERMINAL_PROMPT:'0',LC_ALL:'C'};
function git(args,input) {
  const result=spawnSync('git',['--no-pager','--no-replace-objects','--no-optional-locks',...args],
    {env,input,maxBuffer:64*1024*1024,windowsHide:true});
  if(result.error||result.status!==0) {
    const detail=result.stderr?.toString('utf8').trim()||result.error?.message||'Git command failed';
    throw new Error(detail);
  }
  return result.stdout;
}
const text=(...args)=>git(args).toString('utf8').trim();
const objectId=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
function commitRef(ref) {
  const sha=text('rev-parse','--verify','--end-of-options',ref+'^{commit}');
  if(!objectId.test(sha))throw new Error('could not resolve a local commit');
  return sha;
}
const regular=mode=>mode==='100644';
const releaseNote=name=>name==='CHANGELOG.md'||/^docs\/releases\/\d+\.\d+\.\d+(?:-[a-z0-9][a-z0-9-]*)?\.md$/.test(name);
const version=/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*$/;
function versionOnly(name,before,after) {
  try {
    const a=JSON.parse(text('cat-file','blob',before)),b=JSON.parse(text('cat-file','blob',after));
    if(!a||!b||Array.isArray(a)||Array.isArray(b)||typeof a.version!=='string'||typeof b.version!=='string'||
       !version.test(a.version)||!version.test(b.version)||a.version===b.version)return false;
    if(name==='package-lock.json'&&(a.packages?.['']||b.packages?.[''])) {
      const oldRoot=a.packages?.[''],newRoot=b.packages?.[''];
      if(oldRoot?.version!==a.version||newRoot?.version!==b.version)return false;
      delete oldRoot.version;delete newRoot.version;
    }
    delete a.version;delete b.version;
    return isDeepStrictEqual(a,b);
  } catch { return false; }
}
function releaseChange({oldMode,newMode,before,after,status,name}) {
  if(releaseNote(name))return ['A','M','D'].includes(status)&&
    (oldMode==='000000'||regular(oldMode))&&(newMode==='000000'||regular(newMode));
  return ['package.json','package-lock.json'].includes(name)&&status==='M'&&regular(oldMode)&&regular(newMode)&&
    versionOnly(name,before,after);
}

const common=['--no-ext-diff','--no-textconv','--no-renames','--ignore-submodules=none'];
function commitChange(sha) {
  const [, ...parents]=text('rev-list','--parents','-n','1',sha).split(' ');
  const raw=git(['diff-tree','--root','--no-commit-id','-r','--raw','-z','--no-abbrev',...common,...parents.slice(0,1),sha,'--']);
  const fields=raw.toString('utf8').split('\0');
  if(fields.pop()!==''||fields.length%2)throw new Error('Git returned malformed changed-path data');
  const paths=[];
  for(let i=0;i<fields.length;i+=2) {
    const match=/^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) ([A-Z])$/.exec(fields[i]);
    if(!match||!fields[i+1]||!objectId.test(match[3])||!objectId.test(match[4]))
      throw new Error('Git returned an unsupported changed-path record');
    const [,oldMode,newMode,before,after,status]=match;
    paths.push({oldMode,newMode,before,after,status,name:fields[i+1]});
  }
  return {parents,paths};
}
function patchIdentity(sha,{parents,paths}) {
  // Do not claim equivalence to a merge or a root commit. The merge may
  // contain substantive conflict resolution not present in any parent.
  if(parents.length!==1||!paths.length)return null;
  const patch=git(['diff',...common,'--binary','--full-index','--no-color','--diff-algorithm=myers',
    '--no-indent-heuristic','--unified=3','--src-prefix=a/','--dst-prefix=b/',parents[0],sha,'--']);
  // Use the entire patch, including mixed release files, and keep whitespace
  // significant. The patch ID ignores contextual line numbers as cherry-picks can shift.
  const result=git(['patch-id','--verbatim'],patch).toString('utf8').trim().split(/\s+/);
  if(result.length!==2||!result.every(id=>objectId.test(id)))return null;
  return result[0];
}
const exclusive=(left,right)=>text('rev-list','--reverse','--topo-order',left,'--not',right,'--').split('\n').filter(Boolean);

function main(mainRef,candidateRef) {
  if(text('rev-parse','--is-shallow-repository')!=='false')throw new Error('full local history is required');
  const main=commitRef(mainRef),candidate=commitRef(candidateRef);
  text('merge-base',main,candidate); // Do not certify a candidate with no common history.
  let released=0,equivalent=0;
  const candidates=[];
  for(const sha of exclusive(main,candidate)){
    const change=commitChange(sha),substantive=change.paths.filter(path=>!releaseChange(path));
    if(!substantive.length){ if(change.paths.length)released++;continue; }
    candidates.push({sha,change,substantive});
  }
  const seen=new Map();
  if(candidates.some(({change})=>change.parents.length===1)) {
    for(const sha of exclusive(candidate,main)){
      const match=patchIdentity(sha,commitChange(sha));
      if(match)seen.set(match,(seen.get(match)??0)+1);
    }
  }
  const missing=candidates.filter(({sha,change})=>{
    const match=patchIdentity(sha,change);
    if(!match||!seen.get(match))return true;
    seen.set(match,seen.get(match)-1);
    equivalent++;return false;
  });
  if(!missing.length) {
    console.log(`Release candidate ${candidate} keeps main ${main}: ${released} release-only commit(s) exempt; ${equivalent} equivalent patch(es).`);
    return;
  }
  console.error(`Release candidate ${candidate} is missing ${missing.length} substantive commit(s) reachable from main ${main}:`);
  for(const {sha,substantive} of missing)
    console.error(`  ${sha}  ${substantive.map(file=>JSON.stringify(file.name)).join(', ')}`);
  console.error(`Proposed local integration (from your release candidate branch): git merge --no-ff ${main}`);
  console.error('Review and retest the integrated candidate before cutting a release. No refs were changed.');
  process.exitCode=1;
}

try {
  const args=process.argv.slice(2);
  if(args.length!==2)throw new Error('usage: node scripts/check-release-keeps-main.mjs <local-main-ref> <candidate-ref>');
  main(...args);
} catch(error) {
  console.error(`Cannot verify that the release keeps main: ${error.message}`);
  process.exitCode=2;
}
