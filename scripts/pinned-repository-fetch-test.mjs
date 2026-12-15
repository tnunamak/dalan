import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {prepareGithubRepo,mirrorPath,hostGitEnv} from '../src/projects.mjs';
import {fetchMirror} from '../src/mirror-fetch.mjs';
const root=fs.mkdtempSync(path.join(os.homedir(),'.tmp','pinned-fetch-'));
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
try {
 const src=path.join(root,'src');git('init','-q','-b','main',src);
 git('-C',src,'config','user.name','Fixture');git('-C',src,'config','user.email','fixture@example.invalid');
 fs.writeFileSync(path.join(src,'file'),'base\n');git('-C',src,'add','.');git('-C',src,'commit','-qm','base');
 const base=git('-C',src,'rev-parse','HEAD');
 fs.writeFileSync(path.join(src,'file'),'head\n');git('-C',src,'commit','-qam','head');const head=git('-C',src,'rev-parse','HEAD');
 git('-C',src,'checkout','--orphan','unrelated');git('-C',src,'rm','-rf','.');
 fs.writeFileSync(path.join(src,'noise'),'unrelated PR contents\n');git('-C',src,'add','.');git('-C',src,'commit','-qm','unrelated');const noise=git('-C',src,'rev-parse','HEAD');
 for(let i=0;i<40;i++)for(const namespace of ['heads/noise','tags/noise','pull'])git('-C',src,'update-ref',`refs/${namespace}/${i}${namespace==='pull'?'/head':''}`,noise);
 git('-C',src,'checkout','main');const fixture=path.join(root,'fixture.git');git('clone','--mirror',src,fixture);
 assert.equal(git('-C',fixture,'rev-parse','--is-bare-repository'),'true','the fetch source is a local bare repository');
 process.env.DOT_BRIDGE_WORKSPACE_ROOT=path.join(root,'workspace');process.env.DOT_BRIDGE_GITHUB_URL_FIXTURE_REPO='file://'+fixture;
 await test('a shared askpass is published as a complete executable',()=>{
   const output=path.join(root,'workspace','github-askpass');
   const write=fs.writeFileSync, rename=fs.renameSync;
   let stagedMode;
   fs.writeFileSync=(file,...args)=>{
     assert.notEqual(file,output,'the existing helper must never be truncated');
     return write(file,...args);
   };
   fs.renameSync=(from,to)=>{
     if(to===output) stagedMode=fs.statSync(from).mode&0o777;
     return rename(from,to);
   };
   try {
     assert.equal(hostGitEnv().GIT_ASKPASS,output);
     assert.equal(stagedMode,0o700);
   } finally { fs.writeFileSync=write;fs.renameSync=rename; }
 });

 await test('legacy punctuation aliases cannot select the same clone override',()=>{
   const legacy='DALAN_GITHUB_URL_FIX_TURE_REPO';
   const exact='DALAN_GITHUB_REPO_URL_FIX_HTURE_SREPO';
   process.env[legacy]='file://'+fixture;
   try {
     assert.throws(()=>prepareGithubRepo({github_repo:'fix/ture-repo',base_sha:base},{worker:'test'}),/ambiguous.*clone override/i);
     process.env[exact]='file://'+fixture;
     assert.equal(prepareGithubRepo({github_repo:'fix-ture/repo',base_sha:base},{worker:'test'}),mirrorPath('fix-ture/repo',{worker:'test'}));
   } finally { delete process.env[legacy];delete process.env[exact]; }
 });

 await test('an unclassified Git error keeps provider details out of the caller error',()=>{
   const detail='fixture-private-provider-diagnostic';
   process.env.DALAN_GITHUB_URL_FIXTURE_DIAGNOSTIC='file://'+path.join(root,detail);
   try {
     assert.throws(()=>prepareGithubRepo({github_repo:'fixture/diagnostic',base_sha:base},{worker:'test'}),
       error=>error.code==='DOT_BRIDGE_INFRASTRUCTURE'&&/GitHub mirror fetch failed/.test(error.message)&&!error.message.includes(detail));
   } finally { delete process.env.DALAN_GITHUB_URL_FIXTURE_DIAGNOSTIC; }
 });

 const input={github_repo:'fixture/repo',base_sha:base,head_sha:head};const mirror=prepareGithubRepo(input,{worker:'test'});
 const refs=()=>git('-C',mirror,'for-each-ref','--format=%(refname) %(objectname)');
 assert.equal(spawnSync('git',['-C',mirror,'cat-file','-e',noise],{stdio:'ignore'}).status,1,'admission must not fetch unrelated PR history');
 assert.deepEqual(refs().split('\n').map(x=>x.split(' ')[0]).sort(),[base,head].map(sha=>`refs/dot-bridge/pins/${sha}`).sort());
 assert.match(git('-C',mirror,'diff',base,head),/\+head/);git('-C',mirror,'fsck','--full');
 console.log('PASS base/head closure and diff without any of122 advertised refs');
 // Legacy full-ref callers retain their contract; later pin fetches must not prune those refs.
 fetchMirror(mirror,'file://'+fixture,process.env,10000);const prior=refs();
 prepareGithubRepo({github_repo:'fixture/repo',base_sha:head},{worker:'test'});assert.equal(refs(),prior);
 const missing='f'.repeat(40);
 const invalidPin=label=>error=>error.code==='DOT_BRIDGE_INVALID_INPUT'&&error.pinnedSourceUnavailable===true&&error.message.includes(`${label} SHA`);
 assert.throws(()=>prepareGithubRepo({github_repo:'fixture/repo',base_sha:missing},{worker:'test'}),invalidPin('base'));
 assert.equal(refs(),prior);assert(!fs.existsSync(mirror+'.fetch-lock'));
 assert.throws(()=>prepareGithubRepo({github_repo:'fixture/repo',base_sha:base,head_sha:missing},{worker:'test'}),invalidPin('head'));
 assert.equal(refs(),prior);assert(!fs.existsSync(mirror+'.fetch-lock'));
 process.env.DOT_BRIDGE_GITHUB_URL_FIXTURE_OFFLINE='file://'+path.join(root,'unavailable.git');
 assert.throws(()=>prepareGithubRepo({github_repo:'fixture/offline',base_sha:base},{worker:'test'}),error=>error.code!=='DOT_BRIDGE_INVALID_INPUT');
 git('-C',mirror,'fsck','--full');
 console.log('PASS legacy refs and existing pins survive repeat and failed pinned fetch; settled failure cleans attempt');
}finally{fs.rmSync(root,{recursive:true,force:true});}
