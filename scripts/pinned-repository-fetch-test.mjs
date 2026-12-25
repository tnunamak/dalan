import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {prepareGithubRepo,mirrorPath,hostGitEnv,githubCloneOverrideKey,pinnedMirrorReady} from '../src/projects.mjs';
import {docsUrl} from '../src/docs-url.mjs';
import {every,until} from '../src/test-support/until.mjs';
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
 // Another send's fetch may add objects while a commit is being checked. That is not a missing commit.
 const realPath=process.env.PATH,writer=path.join(root,'writer');fs.mkdirSync(writer);
 const realGit=execFileSync('/bin/sh',['-c','command -v git'],{encoding:'utf8'}).trim();
 fs.writeFileSync(path.join(writer,'git'),`#!/bin/sh\ncase " $* " in *" cat-file "*) [ -e ${JSON.stringify(path.join(writer,'done'))} ] || { echo x > ${JSON.stringify(path.join(writer,'done'))}; : > ${JSON.stringify(path.join(mirror,'objects','pack','another-fetch.tmp'))}; };; esac\nexec ${realGit} "$@"\n`,{mode:0o700});
 process.env.PATH=writer+':'+realPath;
 try { assert.equal(pinnedMirrorReady({inputs:[input],execution_scope:'read-only'},'test'),true,'a commit that is there stays there while the mirror grows'); }
 finally { process.env.PATH=realPath; }
 assert(fs.existsSync(path.join(writer,'done')),'the mirror did change during the check');

 // A first download that hits the time limit is thrown away, so the refusal says that a retry does not help and where the way out is.
 await test('a first download that takes too long says what to do, a later fetch only that it timed out',()=>{
   const late=path.join(root,'late');fs.mkdirSync(late);
   // It stands in for the supervisor: the check for Python passes, and each fetch ends as one that ran out of time.
   fs.writeFileSync(path.join(late,'python3'),`#!/bin/sh\n[ "$2" = --check ] && exit 0\necho 'mirror fetch timed out' >&2\nexit 1\n`,{mode:0o700});
   const refusal=worker=>{try{prepareGithubRepo(input,{worker});}catch(error){return error;}assert.fail('the fetch cannot succeed');};
   process.env.PATH=late+':'+realPath;
   try {
     const page=docsUrl('docs/mirror-fetch.md','first-download');
     const check=error=>{
       assert.equal(error.code,'DOT_BRIDGE_INFRASTRUCTURE');
       assert.match(error.message,/^The first download of this repository took longer than two minutes and was stopped\. Sending the job again will most likely fail the same way\./);
       assert.ok(error.message.endsWith(page),error.message);
       assert.ok(error.message.length<=300,'the server cuts a longer reason');
     };
     check(refusal('late'));
     // What a stopped first download leaves: a copy without any content.
     const empty=mirrorPath('fixture/repo',{worker:'empty'});fs.mkdirSync(path.dirname(empty),{recursive:true});git('init','-q','--bare',empty);
     check(refusal('empty'));
     assert.equal(refusal('test').message,'mirror fetch timed out','a copy with content fetches only what is new');
   } finally { process.env.PATH=realPath; }
   // The way that the page gives: fill the empty copy once by hand. The next job then finds its commit there.
   const guide=fs.readFileSync(new URL('../docs/mirror-fetch.md',import.meta.url),'utf8');
   assert.match(guide,/^## First download$/m);
   assert.match(guide,/^git --git-dir="[^"]*\/mirrors\/workers\/WORKER\/OWNER\/NAME\.git" fetch \S+ '\+refs\/heads\/\*:refs\/heads\/\*'$/m);
   const filled=mirrorPath('fixture/repo',{worker:'empty'});
   // Every download then stays a pack of its own, also in Dalan's own attempt, so a second one would be seen.
   git('--git-dir='+filled,'config','fetch.unpackLimit','1');
   git('--git-dir='+filled,'fetch','-q','file://'+fixture,'+refs/heads/*:refs/heads/*');
   const packs=()=>fs.readdirSync(path.join(filled,'objects/pack')).sort(), before=packs();
   assert.ok(before.length);
   assert.equal(prepareGithubRepo(input,{worker:'empty'}),filled);
   assert.deepEqual(packs(),before,'nothing is downloaded a second time');
 });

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

// Several sends at once share one private mirror, and one process at a time may fetch into it. A send waits for the fetch
// ahead of it in its admission thread; it is not refused. Real server, real send command, a local repository, no network.
await test('sends that arrive together are all accepted, also after a fetch whose owner was killed',async()=>{
  const {DotBridgeAdapter}=await import('./conformance/adapter-dot-bridge.mjs');
  const work=fs.mkdtempSync(path.join(os.homedir(),'.tmp','send-race-'));
  const src=path.join(work,'src');git('init','-q','-b','main',src);
  git('-C',src,'config','user.name','Fixture');git('-C',src,'config','user.email','fixture@example.invalid');
  const commit=text=>{fs.writeFileSync(path.join(src,'file'),text);git('-C',src,'add','.');git('-C',src,'commit','-qm',text);return git('-C',src,'rev-parse','HEAD');};
  const commits=[commit('one'),commit('two')];
  // A git whose first fetch stays open until the test lets it go, so that the other sends meet a held mirror; with HOLD
  // set it starts a fetch and never ends it. A python3 that notes each attempt to take the mirror.
  const bin=path.join(work,'bin'),attempts=path.join(work,'attempts'),held=path.join(work,'held');fs.mkdirSync(bin);
  const gate=path.join(work,'gate'),open=path.join(work,'open'),first=path.join(work,'first');execFileSync('mkfifo',[gate]);
  const tried=()=>fs.existsSync(attempts)?fs.readFileSync(attempts,'utf8').split('\n').length-1:0;
  const which=name=>execFileSync('/bin/sh',['-c',`command -v ${name}`],{encoding:'utf8'}).trim();
  const stub=(name,body)=>fs.writeFileSync(path.join(bin,name),`#!/bin/sh\n${body}\nexec ${which(name)} "$@"\n`,{mode:0o700});
  stub('git',`case " $* " in *" fetch "*)
  if [ -n "$HOLD" ]; then echo x > "$HOLD"; exec tail -f /dev/null; fi
  if [ ! -e ${JSON.stringify(open)} ]; then echo x > ${JSON.stringify(first)}; cat ${JSON.stringify(gate)} > /dev/null; fi;;
esac`);
  stub('python3',`case "$2" in -*|'') ;; *) echo x >> ${JSON.stringify(attempts)};; esac`);
  const PATH=[bin,path.dirname(process.execPath),'/usr/bin','/bin'].join(':');
  const override=githubCloneOverrideKey('fixture/race');
  const a=new DotBridgeAdapter({serverEnv:{PATH,[override]:'file://'+src}});
  let owner;
  try {
    await a.init();await a.reset();await a.killServer();
    fs.writeFileSync(path.join(a.home,'.config/dot-bridge/workers.json'),JSON.stringify({workers:{dot:{connections:[{issuer:`http://127.0.0.1:${a.jwksPort}/realms/fake`,subject:'W1',client_id:'pull-test'}],repos:['fixture/race']}}}),{mode:0o600});
    await a.startServer();
    const env={...process.env,PATH,HOME:a.home,DALAN_HOME:a.home};
    for(const name of ['CLAUDE_CODE_SESSION_ID','CODEX_THREAD_ID','T3CODE_THREAD_ID'])delete env[name];
    const send=(name,sha)=>new Promise(done=>{
      const file=path.join(work,name+'.json');
      fs.writeFileSync(file,JSON.stringify({schema_version:1,request_id:'race_'+name,brief:'say one word',inputs:[{github_repo:'fixture/race',base_sha:sha}],
        expected_output:'answer',execution_scope:'read-only'}));
      const child=spawn(process.execPath,['bin/dalan.mjs','submit','--file',file,'--execution','worker','--deliver','none','--consumer','owner-digest','--action','Read it.','--json'],{env,stdio:['ignore','pipe','pipe']});
      let out='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>out+=b);child.on('close',code=>done({name,code,out}));
    });
    const accepted=sends=>{for(const s of sends)assert.equal(s.code,0,s.name+': '+s.out);};
    const together=Promise.all([0,1,2,3,4].map(i=>send('send_'+i,commits[i%2])));
    await until(()=>fs.existsSync(first)&&tried()>=15,every(20),{timeoutMs:60000,label:'the other sends met the held mirror'});
    fs.writeFileSync(open,'x');fs.writeFileSync(gate,'');
    accepted(await together);

    // A fetch is under way in another process; a send arrives and waits; that process group is killed.
    const third=commit('three');
    owner=spawn(process.execPath,['--input-type=module','-e',
      `import {prepareGithubRepo} from ${JSON.stringify(new URL('../src/projects.mjs',import.meta.url).href)};prepareGithubRepo({github_repo:'fixture/race',base_sha:'${third}'},{worker:'dot'});`],
      {env:{...env,[override]:'file://'+src,HOLD:held,DOT_BRIDGE_WORKSPACE_ROOT:path.join(a.home,'work')},detached:true,stdio:'ignore'});
    await until(()=>fs.existsSync(held),every(20),{timeoutMs:30000,label:'the other process is fetching'});
    fs.writeFileSync(attempts,'');
    const waiting=send('waits',third);
    await until(()=>tried()>=2,every(20),{timeoutMs:30000,label:'the send met the held mirror twice'});
    process.kill(-owner.pid,'SIGKILL');owner=null;
    accepted([await waiting]);
  } finally {
    if(owner)process.kill(-owner.pid,'SIGKILL');
    await a.close();fs.rmSync(work,{recursive:true,force:true});
  }
});
