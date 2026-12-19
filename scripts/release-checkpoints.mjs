#!/usr/bin/env node
// Trusted workflow entry point. A version has one durable GitHub branch, PR, merge commit and tag.
// Nothing forks, executes or installs candidate code; candidate files are read as Git objects.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCrosswalk, CROSSWALK_IDS } from './check-release-crosswalk.mjs';

const oid = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
function validated({ version, candidate }) {
  if (typeof version !== 'string' || version.length>32 || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version))
    throw Error('Version must be a stable numeric major.minor.patch without the v prefix.');
  if (!oid(candidate)) throw Error('The release candidate must be a full lowercase 40-character commit SHA.');
  return { version, candidate, branch:'release/v'+version, tag:'v'+version,
    crosswalk:'qualification/crosswalk/'+version+'.json', evidence:'docs/releases/'+version+'-evidence.md',
    marker:'<!-- dalan-release-candidate: '+candidate+' -->' };
}

export async function advanceRelease(input, remote) {
  const request=validated(input);
  let pr=await remote.getPull(request);
  const tag=await remote.getTag(request);
  if (!pr) {
    if (tag) throw Error('The release tag already exists without this workflow’s PR. Nothing was changed.');
    const branch=await remote.getBranch(request);
    if (branch) await remote.validateBranch(branch,request);
    else await remote.createBranch(request);
    const opened=await remote.createPull(request);
    return { pr:opened.number,merge_sha:null,tag:null,status:'awaiting_merge' };
  }
  if(pr.state==='closed') throw Error('The release PR was closed without merging. Review or reopen that PR; no replacement was opened.');
  if(pr.state==='open' && tag) throw Error('A tag already exists but the release PR is not merged.');
  await remote.validateBranch(pr.head,request);
  if(pr.state==='open') return { pr:pr.number,merge_sha:null,tag:null,status:'awaiting_merge' };
  if(pr.state!=='merged'||!oid(pr.merge)) throw Error('The release PR has no confirmed merge SHA.');
  if(tag&&tag!==pr.merge) throw Error('The release tag already points to a different commit. It will not be replaced.');
  await remote.validateMerged(pr.merge,request);
  if(!tag) await remote.createTag(pr.merge,request);
  return { pr:pr.number,merge_sha:pr.merge,tag:request.tag,status:tag?'already_tagged':'tagged' };
}

const json = value => JSON.stringify(value,null,2)+'\n';
function replaceOne(text, pattern, replacement, label) {
  let count=0;
  const next=text.replace(pattern,(...match)=>{count++; return typeof replacement==='function'?replacement(...match):replacement;});
  if(count!==1) throw Error('Unexpected '+label+' layout; prepare that file manually on the release candidate.');
  return next;
}

export function releaseFiles(input, read) {
  const req=validated(input), { version, marker, crosswalk, evidence }=req;
  const files=new Map(), pkg=JSON.parse(read('package.json')), lock=JSON.parse(read('package-lock.json'));
  const old=pkg.version;
  const triplet=v=>typeof v==='string'&&/^\d+\.\d+\.\d+$/.test(v)?v.split('.').map(BigInt):null;
  const targetParts=triplet(version), oldParts=triplet(old), changed=oldParts?targetParts.findIndex((n,i)=>n!==oldParts[i]):-1;
  if(changed<0||targetParts[changed]<=oldParts[changed]) throw Error('The requested version must be newer than the candidate package version.');
  if(lock.version!==old||lock.packages?.['']?.version!==old) throw Error('The candidate package and lockfile versions do not agree.');
  pkg.version=lock.version=lock.packages[''].version=version;
  files.set('package.json',json(pkg)); files.set('package-lock.json',json(lock));
  const changelog=read('CHANGELOG.md');
  if(changelog.split('\n').includes('## '+version)) throw Error('The candidate already contains this release changelog section.');
  // Historical releases can themselves contain an old Unreleased heading. Only the first H2 is live.
  const firstHeading=changelog.match(/^## .*$/m);
  if(firstHeading?.[0]!=='## Unreleased') throw Error('The first changelog section must be Unreleased.');
  const insert=firstHeading.index+firstHeading[0].length;
  files.set('CHANGELOG.md',changelog.slice(0,insert)+'\n\n## '+version+changelog.slice(insert));
  let clientEvidence=read('docs/client-release-evidence.md');
  clientEvidence=replaceOne(clientEvidence,/^Dalan package under review: .*$/gm,'Dalan package under review: `'+version+'`.','client evidence package');
  clientEvidence=replaceOne(clientEvidence,/^Independently observed serving release ID: .*$/gm,'Independently observed serving release ID: `unknown`.','client evidence serving ID');
  clientEvidence=clientEvidence.replace(/^(\|.*\| )observed-installed( \|)$/gm,'$1unknown$2');
  clientEvidence=replaceOne(clientEvidence,/^```json\n[\s\S]*?^```$/gm,'```json\n[]\n```','client evidence record block');
  files.set('docs/client-release-evidence.md',clientEvidence);
  if(read(crosswalk,true)===undefined) files.set(crosswalk,json({
    version, items:CROSSWALK_IDS.map(id=>({id,status:'not_observed'})),
    reviewer_verdict:{ reviewer:null,head_sha:null,p1_count:null },
    serving_identity:{version,commit:null},rollback_proof:{status:'not_observed'},unresolved_routes:[],
  }));
  if(read(evidence,true)!==undefined) throw Error('The candidate already contains the versioned release evidence file.');
  files.set(evidence,'# Release '+version+' evidence\n\n'+marker+'\n\nRelease candidate: `'+req.candidate+'`.\n\n'+
    'This workflow has not observed an installed release, qualified a client, or recorded a review. The release owner must review and complete the [release crosswalk](../../'+crosswalk+') and merge the pull request. After merge, dispatch the same version and candidate again to check and tag the merge commit. The Publish workflow checks and publishes the tag.\n');
  return files;
}

const processOutput=(command,args,{input,env={}}={})=>spawnSync(command,args,{
  encoding:'utf8',input,maxBuffer:4*1024*1024,env:{...process.env,...env},
});
function completed(command,args,options) {
  const result=processOutput(command,args,options);
  if(result.error||result.status!==0) throw Error(command+' '+args[0]+' failed: '+(result.error?.message??result.stderr?.trim()??'no output'));
  return result.stdout;
}
const git=(args,opts)=>completed('git',args,opts);
const gh=(args,opts)=>completed('gh',args,opts);

function githubRemote(repo) {
  if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo??'')) throw Error('The workflow repository is not valid.');
  const [owner]=repo.split('/');
  const lookup=(ref,kind='heads')=>{
    const name='refs/'+kind+'/'+ref, output=git(['ls-remote','origin',name,...(kind==='tags'?[name+'^{}']:[])]);
    const rows=new Map(output.trim().split('\n').filter(Boolean).map(line=>line.split('\t').reverse()));
    const value=rows.get(name+'^{}')??rows.get(name)??null;
    if(value!==null&&!oid(value)) throw Error('Invalid remote checkpoint: '+name);
    return value;
  };
  const fetchCommit=sha=>{
    if(!oid(sha)) throw Error('A checkpoint did not contain a full commit SHA.');
    const read=()=>processOutput('git',['cat-file','-t',sha]);
    if(read().status!==0) git(['fetch','--no-tags','origin',sha]);
    if(completed('git',['cat-file','-t',sha]).trim()!=='commit') throw Error('A release checkpoint does not name a commit.');
  };
  const readAt=(sha,name,optional=false)=>{
    if(optional&&!git(['ls-tree','--name-only',sha,'--',name]).trim()) return undefined;
    return git(['show',sha+':'+name]);
  };
  const validateTree=(sha,request)=>{
    fetchCommit(sha);
    if(JSON.parse(readAt(sha,'package.json')).version!==request.version ||
       !readAt(sha,request.evidence).split('\n').includes(request.marker))
      throw Error('The existing checkpoint is not for this version and candidate; no ref was changed.');
  };
  const ensureAncestor=(a,b,why)=>{
    if(processOutput('git',['merge-base','--is-ancestor',a,b]).status!==0) throw Error(why);
  };
  const pullBody=request=>request.marker+'\n\nReview the release notes and fill the crosswalk with actual evidence before merging to main. After merge, dispatch **Release** again with the same version and candidate. It will check the merge commit and tag it; Publish handles npm.';
  const pullFields=request=>['--method','GET','repos/'+repo+'/pulls','--paginate','--slurp','-f','state=all','-f','head='+owner+':'+request.branch];
  return {
    getBranch:request=>lookup(request.branch),
    getTag:request=>lookup(request.tag,'tags'),
    validateBranch(sha,request) {
      validateTree(sha,request);
      ensureAncestor(request.candidate,sha,'The PR head does not descend from the requested candidate.');
    },
    createBranch(request) {
      fetchCommit(request.candidate);
      const files=releaseFiles(request,(name,optional)=>readAt(request.candidate,name,optional));
      const temp=mkdtempSync(join(tmpdir(),'dalan-release-index-'));
      const env={GIT_INDEX_FILE:join(temp,'index')};
      try {
        git(['read-tree',request.candidate],{env});
        for(const [name,body] of files) {
          const blob=git(['hash-object','-w','--stdin'],{input:body}).trim();
          git(['update-index','--add','--cacheinfo','100644,'+blob+','+name],{env});
        }
        const tree=git(['write-tree'],{env}).trim();
        const sha=git(['-c','user.name=Dalan Release','-c','user.email=dalan-release@users.noreply.github.com',
          'commit-tree',tree,'-p',request.candidate,'-m','Prepare Dalan '+request.version]).trim();
        const dest='refs/heads/'+request.branch;
        // Compare-and-create: a concurrent owner can win, but this cannot replace their branch.
        git(['push','--force-with-lease='+dest+':','origin',sha+':'+dest]);
        return sha;
      } finally { rmSync(temp,{force:true,recursive:true}); }
    },
    getPull(request) {
      const rows=JSON.parse(gh(['api',...pullFields(request)])).flat();
      if(!rows.length) return null;
      if(rows.length!==1) throw Error('More than one PR exists for this release branch. Resolve that ambiguity before releasing.');
      const number=rows[0]?.number;
      if(!Number.isSafeInteger(number)||number<1) throw Error('The release PR lookup returned no number.');
      const pr=JSON.parse(gh(['api','repos/'+repo+'/pulls/'+number]));
      if(pr.number!==number||pr.head?.ref!==request.branch||pr.head?.repo?.full_name?.toLowerCase()!==repo.toLowerCase()
        ||pr.base?.ref!=='main'||pr.base?.repo?.full_name?.toLowerCase()!==repo.toLowerCase())
        throw Error('The existing release PR does not connect the canonical release branch and main in this repository.');
      return {number,state:pr.merged===true?'merged':pr.state,head:pr.head.sha,merge:pr.merged===true?pr.merge_commit_sha:null};
    },
    createPull(request) {
      const pr=JSON.parse(gh(['api','--method','POST','repos/'+repo+'/pulls','-f','title=Release '+request.version,
        '-f','head='+request.branch,'-f','base=main','-f','body='+pullBody(request)]));
      if(!Number.isSafeInteger(pr.number)||pr.number<1) throw Error('The PR response had no number. Rerun to recover its checkpoint.');
      return {number:pr.number};
    },
    validateMerged(sha,request) {
      validateTree(sha,request);
      git(['fetch','--no-tags','origin','refs/heads/main:refs/remotes/origin/main']);
      ensureAncestor(sha,'refs/remotes/origin/main','The confirmed merge commit is not on main.');
      const problems=checkCrosswalk(JSON.parse(readAt(sha,request.crosswalk)),request.version);
      if(problems.length) throw Error('The merged release needs a reviewed crosswalk before tagging:\n'+problems.join('\n'));
      const lock=JSON.parse(readAt(sha,'package-lock.json'));
      if(lock.version!==request.version||lock.packages?.['']?.version!==request.version||
         !readAt(sha,'CHANGELOG.md').split('\n').includes('## '+request.version)||
         !readAt(sha,'docs/client-release-evidence.md').split('\n').includes('Dalan package under review: `'+request.version+'`.'))
        throw Error('The merged package, changelog, and client evidence do not agree on the release version.');
    },
    createTag(sha,request) { git(['push','origin',sha+':refs/tags/'+request.tag]); },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url)===resolve(process.argv[1])) {
  if(process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_EVENT_NAME!=='workflow_dispatch'||process.env.GITHUB_REF!=='refs/heads/main'||!process.env.GH_TOKEN)
    throw Error('Use the manually dispatched Release workflow on main with its release App credential.');
  const out=await advanceRelease({version:process.env.RELEASE_VERSION,candidate:process.env.RELEASE_CANDIDATE},githubRemote(process.env.GITHUB_REPOSITORY));
  console.log(JSON.stringify(out,null,2));
  if(process.env.GITHUB_STEP_SUMMARY) {
    const { appendFileSync }=await import('node:fs');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      'Release PR: #'+out.pr+'\n\nMerge SHA: '+(out.merge_sha??'waiting for human merge')+'\n\nTag: '+(out.tag??'not yet created')+'\n');
  }
}
