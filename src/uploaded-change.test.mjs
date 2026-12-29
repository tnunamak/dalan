// What a worker attaches as its change, against real files: a job folder that git made, the real reading, the real writing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'uploaded-change-'));
process.env.DALAN_WORKSPACE_ROOT=path.join(home,'work');
test.after(()=>fs.rmSync(home,{recursive:true,force:true}));
const { Workspace, uploadedPatchRefusal }=await import('./workspace.mjs');
const { decodeUploadedPatch, uploadedArtifactId }=await import('./uploaded-apply-patch.mjs');
const { resolveUploadedApplyPatch, applyPatch }=await import('./patch-apply.mjs');
const env={...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'};
let count=0;

const lines=(from,to)=>Array.from({length:to-from+1},(_,i)=>`line ${from+i}\n`).join('');
const FILES={'src/a.txt':lines(1,30),'src/b.txt':'b\n','docs/note.md':'note\n','tool.sh':'#!/bin/sh\n','bytes.bin':Buffer.from([0,1,2,3,255]),'.gitignore':'*.log\n','private/key.txt':'top secret\n'};
// `job`: a folder at the base commit. `git` works in it; `make` changes a second checkout and commits there, as a worker does.
function fixture(assignment={}) {
  const root=path.join(home,`f${++count}`),dir=path.join(root,'job'),far=path.join(root,'far');
  const at=where=>(...args)=>{const r=spawnSync('git',['-C',where,'-c','user.name=F','-c','user.email=f@example.test','-c','diff.renames=copies',...args],{env,maxBuffer:64*2**20});assert.equal(r.status,0,String(r.stderr));return r.stdout;};
  fs.mkdirSync(dir,{recursive:true});
  for(const [name,body] of Object.entries(FILES)) {fs.mkdirSync(path.dirname(path.join(dir,name)),{recursive:true});fs.writeFileSync(path.join(dir,name),body);}
  const git=at(dir);git('init','-q');git('add','-A');git('commit','-qm','base');
  const base=String(git('rev-parse','HEAD')).trim();
  spawnSync('git',['clone','-q',dir,far],{env});
  const work=at(far),notes=[],rows=new Map(),db=new DatabaseSync(':memory:');
  db.exec("CREATE TABLE progress(request_id,note,created_at,worker,source);CREATE TABLE lifecycle_events(request_id,claim_id,type,at)");
  const claimed=(claim,time)=>db.prepare("INSERT INTO lifecycle_events VALUES(?,?,'claimed',?)").run(`req_${count}`,claim,time);
  let now='2001-02-03T04:05:06.000Z';claimed('claim',now);
  const put=(name,body)=>{fs.mkdirSync(path.dirname(path.join(far,name)),{recursive:true});fs.writeFileSync(path.join(far,name),body);};
  const commit=(message,change)=>{change?.();work('add','-A');work('commit','-q','--allow-empty','-m',message);};
  const ws=Object.create(Workspace.prototype);
  const status={status:'claimed',assignment:{execution_scope:'implementation',...assignment}};
  Object.assign(ws,{activeChecks:new Set(),store:{assignmentMetadata:()=>status,stamp:()=>now,assertClaim:()=>({}),transaction:fn=>fn(),
    db:{prepare:sql=>/FROM artifacts/.test(sql)?{get:id=>rows.get(id)}:{get:(...args)=>/FROM progress/.test(sql)?db.prepare(sql).get(...args):undefined,run:(...args)=>{assert.match(sql,/INSERT INTO progress/);notes.push(args[1]);return db.prepare(sql).run(...args);}}}},
    ensure:()=>({dir,input:{base_sha:base},a:status})});
  const names=[];
  const send=(...bodies)=>{
    names.length=0;
    for(const [i,body] of bodies.entries()) {
      const bytes=Buffer.from(body),name=`art_uploaded_${count}_${i}`,file=path.join(root,name);
      fs.writeFileSync(file,bytes);rows.set(name,{id:name,path:file,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});names.push(name);
    }
    return again();
  };
  const again=(claim='claim')=>ws.adoptUploadedPatch(`req_${count}`,claim,'s','dot',names);
  const turn=(claim,time)=>{now=time;claimed(claim,time);};
  const treeOf=where=>{const index=path.join(root,`index-${Math.random()}`),e={...env,GIT_INDEX_FILE:index};
    spawnSync('git',['-C',where,'read-tree','HEAD'],{env:e});spawnSync('git',['-C',where,'add','-A'],{env:e});return String(spawnSync('git',['-C',where,'write-tree'],{env:e}).stdout).trim();};
  return {root,dir,far,git,work,base,put,commit,ws,send,again,turn,notes,
    series:(...args)=>work('format-patch','--stdout',...args,base),
    files:(...args)=>{const out=path.join(root,`out${Math.random()}`);work('format-patch','-q','-o',out,...args,base);return fs.readdirSync(out).sort().map(name=>fs.readFileSync(path.join(out,name)));},
    same:()=>assert.equal(treeOf(dir),treeOf(far),'the job has the files of the worker'),
    clean:()=>assert.equal(String(git('status','--porcelain','--ignored')),'','the folder is as before'),
    file:name=>fs.readFileSync(path.join(dir,name),'utf8')};
}
const taken=(f,result)=>{assert.equal(result.adopted,true,result.detail);f.same();};
const refused=(f,result,why)=>{assert.equal(result.adopted,false);assert.match(uploadedPatchRefusal('completed',result)??'stored without a word',why);f.clean();};
const quoted='diff --git a/docs/note.md b/docs/note.md\n--- a/docs/note.md\n+++ b/docs/note.md\n@@ -1 +1 @@\n-note\n+quoted\n';

test('a diff that a commit message or a cover letter quotes is never part of the change',()=>{
  for(const [how,args] of [['with the list of files',[]],['without it',['--no-stat']],['with a cover letter',['--cover-letter']]]) {
    const f=fixture();
    f.commit(`Change b\n\nThis takes back:\n\n${quoted}\nas said.`,()=>f.put('src/b.txt','B\n'));
    f.commit('Plain',()=>f.put('src/new.txt','new\n'));
    let series=String(f.series(...args));
    if(args[0]==='--cover-letter') series=series.replace('*** BLURB HERE ***',`An example:\n\n${quoted}`);
    const result=f.send(series);
    if(args[0]==='--no-stat') refused(f,result,/quotes a diff in its message.*can be read in two ways/); // git writes no line --- then
    else {taken(f,result);assert.equal(f.file('docs/note.md'),'note\n',how);}
  }
  // A quoted mail part with its own line --- looks just like the change.
  const f=fixture();
  f.commit(`Change b\n\n---\n${quoted}\nend`,()=>f.put('src/b.txt','B\n'));
  refused(f,f.send(f.series()),/can be read in two ways/);
  // An empty commit has no diff, only a quoted one.
  const g=fixture();
  g.commit(`Nothing\n\n${quoted}`);g.commit('Plain',()=>g.put('src/new.txt','new\n'));
  refused(g,g.send(g.series('--always')),/line --- before their diff/);
});

test('one file for each commit is one series, in the order of its numbers; a missing or a double number is refused',()=>{
  const f=fixture();
  f.commit('One',()=>f.put('src/a.txt',lines(1,30).replace('line 2\n','TWO\n')));
  f.commit('Two',()=>f.work('mv','src/a.txt','src/moved.txt'));
  f.commit('Three',()=>f.put('src/moved.txt',lines(1,30).replace('line 2\n','TWO\n').replace('line 9\n','NINE\n')));
  const files=f.files('--cover-letter');
  assert.equal(files.length,4);
  refused(f,f.send(files[0],files[1],files[3]),/commit 2 of 3 is missing/);
  refused(f,f.send(files[1],files[2],files[3],files[2]),/commit 2 of 3 is there more than once/);
  refused(f,f.send(files[2]),/commit 1 of 3 is missing/);
  refused(f,f.send(...f.files('--no-numbered')),/no numbers/);
  taken(f,f.send(files[3],files[1],files[0],files[2]));
  assert.match(f.file('src/moved.txt'),/TWO[\s\S]*NINE/,'an edit before a rename is kept');
  assert.match(f.notes.at(-1),/applied the uploaded patch art_uploaded/);
});

const shapes={
  'a rename':f=>f.work('mv','src/a.txt','src/z.txt'),
  'a rename with an edit':f=>{f.work('mv','src/a.txt','deep/er/z.txt'.replace('deep/er/','src/'));f.put('src/z.txt',lines(1,31));},
  'a copy':f=>{f.put('src/copy.txt',lines(1,30));f.put('src/a.txt',lines(1,29));},
  'names that git quotes':f=>{f.put('src/é b.txt','x\n');f.put('src/"q".txt','x\n');f.put('src/x b/y.txt','x\n');},
  'a binary file':f=>{f.put('bytes.bin',Buffer.from([0,9,8,7]));f.put('new.bin',Buffer.from([0,200,1]));},
  'only a mode':f=>fs.chmodSync(path.join(f.far,'tool.sh'),0o755),
  'only a new empty file':f=>f.put('src/empty.txt',''),
  'a deleted file':f=>fs.rmSync(path.join(f.far,'src/b.txt')),
  'a file that becomes a folder':f=>{fs.rmSync(path.join(f.far,'tool.sh'));f.put('tool.sh/run','x\n');},
  'a folder that becomes a file':f=>{fs.rmSync(path.join(f.far,'src'),{recursive:true});f.put('src','x\n');},
  'more than 256 KiB and 200 parts':f=>{for(let i=0;i<190;i++) f.put(`src/many/${i}.txt`,'0123456789abcdef\n'.repeat(200));for(let i=0;i<20;i++) f.commit(`c${i}`,()=>f.put('src/b.txt',`${i}\n`));},
};
for(const [name,change] of Object.entries(shapes)) test(`what git can apply is taken: ${name}`,()=>{
  for(const form of ['diff','series','crlf']) {
    const f=fixture();
    f.commit('Change',()=>change(f));
    let body=form==='diff'?f.work('diff','--binary','-C','-C',f.base):f.series('--binary','-C','-C');
    if(form==='crlf') body=Buffer.from(String(body).replaceAll('\n','\r\n'));
    const result=f.send(body);
    taken(f,result);
    assert.equal(f.ws.undoAdoptedPatch(result),true);
    f.clean();
  }
});

test('a plain diff without the lines of git is taken as well, also with a deleted file and with times',()=>{
  const f=fixture();
  f.commit('Change',()=>{f.put('src/new.txt','new\n');fs.rmSync(path.join(f.far,'src/b.txt'));f.put('docs/note.md','NOTE\n');});
  taken(f,f.send('--- a/docs/note.md\t2026-01-05 12:00:00\n+++ b/docs/note.md\t2026-01-05 12:00:01\n@@ -1 +1 @@\n-note\n+NOTE\n--- a/src/b.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-b\n--- /dev/null\n+++ b/src/new.txt\n@@ -0,0 +1 @@\n+new\n'));
});

test('what is refused names its reason, for one diff and for a series',()=>{
  const f=fixture();
  refused(f,f.send(quoted.replace('-note','-other')),/docs\/note\.md/);
  refused(f,f.send(quoted+'+left out\n'),/more lines than its header says/);
  refused(f,f.send(quoted.replace('+quoted\n','')),/fewer lines than its header says/);
  refused(f,f.send(quoted.replaceAll(' a/',' ').replaceAll(' b/',' ')),/do not start with a\/ and b\//);
  refused(f,f.send(Buffer.from(quoted.replace('quoted','caf\xe9'),'latin1')),/not UTF-8 text/);
  refused(f,f.send(quoted,quoted),/more than one upload/);
  f.commit('Change',()=>f.put('src/b.txt','B\n'));
  refused(f,f.send(String(f.series()).replace('-b\n','-c\n')),/src\/b\.txt/);
  for(let i=0;i<201;i++) f.put(`src/many/${i}.txt`,'x\n');
  f.commit('Many');
  refused(f,f.send(f.series()),/limit is 200 new files/);
  assert.equal(f.send('some notes\n\n'+quoted).reason,'no_unified_diff','notes that show a diff are no change');
});

test('a small upload that unpacks to a very large file is refused at once, and one that the result cannot carry says so',()=>{
  for(const [size,reason] of [[70*2**20,/unpack to more than 64 MiB/],[9*2**20,/cannot carry big\.bin: it is larger than 8 MiB/]]) {
    const f=fixture();f.commit('big',()=>f.put('big.bin',Buffer.alloc(size)));
    const patch=f.work('diff','--binary',f.base,'HEAD');assert.ok(patch.length<2**20,'the upload is small');
    const began=performance.now(),result=f.send(patch);
    assert.equal(result.adopted,false);assert.match(result.detail,reason);f.clean();
    if(size>64*2**20) assert.ok(performance.now()-began<1000,'Git is not asked');
  }
});

test('a file rebuilt from an old one to a huge size is stopped by Git, not by the memory of the computer',()=>{
  const f=fixture(),varint=n=>{const out=[];do {out.push(n%128+(n>=128?128:0));n=Math.floor(n/128);} while(n);return out;};
  // A delta that copies the five bytes of bytes.bin, and says that the result has 4 GiB.
  const delta=Buffer.from([...varint(5),...varint(4*2**30),0x90,5]),packed=deflateSync(delta),set='0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~';
  const word=Buffer.concat([packed,Buffer.alloc((4-packed.length%4)%4)]);let line='';
  for(let at=0;at<word.length;at+=4) {let n=word.readUInt32BE(at),five='';for(let i=0;i<5;i++) {five=set[n%85]+five;n=Math.floor(n/85);} line+=five;}
  const oid=String(f.git('rev-parse','HEAD:bytes.bin')).trim(),size=String.fromCharCode(packed.length<=26?64+packed.length:70+packed.length);
  const result=f.send(`diff --git a/bytes.bin b/bytes.bin\nindex ${oid}..${'1'.repeat(40)} 100644\nGIT binary patch\ndelta ${delta.length}\n${size}${line}\n\ndelta ${delta.length}\n${size}${line}\n\n`);
  assert.equal(result.adopted,false);assert.match(result.detail,/allocate \d+ over limit/);f.clean();
});

test('a widened shape opens no path that the job may not change',()=>{
  const scope={scope_paths:['src'],scope_excluded:[{path:'private/key.txt'},{path:'src/hidden.txt'}]};
  const rename=(from,to,kind='rename')=>`diff --git a/${from} b/${to}\nsimilarity index 100%\n${kind} from ${from}\n${kind} to ${to}\n`;
  const cases={
    'the old name of a rename':rename('docs/note.md','src/n.md'),
    'the new name of a rename':rename('src/b.txt','docs/b.txt'),
    'the source of a copy':rename('private/key.txt','src/k.txt','copy'),
    'an excluded file inside the scope':rename('src/b.txt','src/hidden.txt'),
    'a quoted name':'diff --git "a/docs/\\303\\251" "b/docs/\\303\\251"\nnew file mode 100644\n',
    'only a mode':'diff --git a/tool.sh b/tool.sh\nold mode 100644\nnew mode 100755\n',
    'an empty file':'diff --git a/docs/e b/docs/e\nnew file mode 100644\n',
    'two names without a rename':'diff --git a/src/b.txt b/docs/b.txt\n--- a/src/b.txt\n+++ b/docs/b.txt\n@@ -1 +1 @@\n-b\n+c\n',
  };
  for(const [name,body] of Object.entries(cases)) for(const form of ['diff','series']) {
    const f=fixture(scope);
    refused(f,f.send(form==='diff'?body:`From ${'a'.repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\n\n${body}-- \n2\n`),/outside scope_paths/);
    assert.equal(fs.existsSync(path.join(f.dir,'src/k.txt')),false,name);
  }
  const open={
    '.git/hooks/x':/\.git\/hooks\/x.*not a path/,'.GIT/x':/not a path|invalid path/,'../out.txt':/not a path|invalid/,'src/../../out.txt':/not a path|invalid/,'node_modules/x.js':/build-output/,
  };
  for(const [name,why] of Object.entries(open)) {
    const f=fixture();
    refused(f,f.send(`diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+x\n`),why);
    refused(f,f.send(rename('src/b.txt',name)),why);
    assert.equal(fs.existsSync(path.join(f.root,'out.txt')),false);
  }
  const control=fixture();
  refused(control,control.send('diff --git "a/src/a\\nb" "b/src/a\\nb"\nnew file mode 100644\n'),/control character/);
});

test('no link gets in, not even for the time between two commits, and none is followed',()=>{
  const outside=path.join(home,'outside');fs.mkdirSync(outside,{recursive:true});
  const link=mode=>`diff --git a/src/l b/src/l\nnew file mode ${mode}\n--- /dev/null\n+++ b/src/l\n@@ -0,0 +1 @@\n+${outside}\n\\ No newline at end of file\n`;
  for(const mode of ['120000','160000','644']) {const f=fixture();const r=f.send(link(mode));assert.equal(r.adopted,false,mode);f.clean();}
  const f=fixture();
  f.commit('Link',()=>fs.symlinkSync(outside,path.join(f.far,'src/l')));
  f.commit('Through it',()=>{fs.rmSync(path.join(f.far,'src/l'));f.put('src/l/x.txt','x\n');});
  taken(f,f.send(f.series()));
  assert.equal(fs.lstatSync(path.join(f.dir,'src/l')).isDirectory(),true);
  assert.deepEqual(fs.readdirSync(outside),[]);
  // An ignored link that is already in the folder.
  const g=fixture();
  fs.symlinkSync(outside,path.join(g.dir,'way.log'));
  const through=g.send('diff --git a/way.log/x b/way.log/x\nnew file mode 100644\n--- /dev/null\n+++ b/way.log/x\n@@ -0,0 +1 @@\n+x\n');
  assert.match(through.detail,/symlink/);
  assert.deepEqual(fs.readdirSync(outside),[]);
});

test('an error on the way leaves the folder as it was, with files that git ignores and without new folders; the note comes once',()=>{
  const f=fixture();
  f.commit('Change',()=>{f.put('src/deep/er/new.txt','n\n');f.put('src/b.txt','B\n');f.put('.gitignore','');f.put('mine.log','theirs\n');});
  fs.writeFileSync(path.join(f.dir,'mine.log'),'mine\n');
  for(let i=0;i<2;i++) assert.match(f.send(f.series()).detail,/mine\.log is already in the job's folder, and git does not track it/);
  assert.equal(f.notes.length,1);
  f.turn('later claim','2001-02-04T04:05:06.000Z');f.again('later claim');f.again('later claim');
  assert.equal(f.notes.length,2,'another turn of the job says it for itself');
  assert.equal(f.file('mine.log'),'mine\n');
  fs.rmSync(path.join(f.dir,'mine.log'));f.clean();
  // The write is done, and a later step fails.
  f.ws.noteIgnoredWritten=()=>{throw new Error('No space left on device');};
  refused(f,f.again(),/No space left on device/);
  assert.equal(fs.existsSync(path.join(f.dir,'src/deep')),false);
  delete f.ws.noteIgnoredWritten;
  const first=f.again();taken(f,first);
  assert.equal(f.ws.undoAdoptedPatch(first),true);
  f.clean();
  taken(f,f.again());
  assert.equal(f.notes.filter(note=>/\] applied/.test(note)).length,1);
});

test('a finish that was cut off behind the adoption can come again; another change in the folder is still refused',()=>{
  const f=fixture();
  f.commit('Change',()=>{f.put('src/new.txt','n\n');f.work('mv','src/a.txt','src/z.txt');fs.chmodSync(path.join(f.far,'tool.sh'),0o755);});
  const diff=f.work('diff','--binary',f.base);
  taken(f,f.send(diff));
  assert.deepEqual(f.again(),{adopted:true,artifact_id:`art_uploaded_${count}_0`,already:true});
  fs.writeFileSync(path.join(f.dir,'src/new.txt'),'m\n');
  assert.throws(()=>f.again(),{code:'patch_artifact_mismatch'});
  fs.writeFileSync(path.join(f.dir,'src/new.txt'),'n\n');fs.chmodSync(path.join(f.dir,'tool.sh'),0o644);
  assert.throws(()=>f.again(),{code:'patch_artifact_mismatch'});
});

test('undo touches nothing when a file was changed after the adoption',()=>{
  const f=fixture();
  f.commit('Change',()=>{f.put('src/b.txt','B\n');f.put('docs/note.md','N\n');});
  const result=f.send(f.series());
  fs.writeFileSync(path.join(f.dir,'src/b.txt'),'own work\n');
  assert.equal(f.ws.undoAdoptedPatch(result),false);
  assert.equal(f.file('src/b.txt'),'own work\n');assert.equal(f.file('docs/note.md'),'N\n');
});

test('the owner gets the same change from the same uploads, as one patch, within the same paths',async()=>{
  const f=fixture();
  f.commit('One',()=>f.put('src/a.txt',lines(1,30).replace('line 2\n','TWO\n')));
  f.commit('Two',()=>f.work('mv','src/a.txt','src/moved.txt'));
  const bodies=f.files(),ids=['art_owner_side_one','art_owner_side_two'],tmp=path.join(f.root,'tmp');fs.mkdirSync(tmp);
  const got=(scope,parts=bodies)=>({request_id:'req_owner',status:'finished',claim:{claim_id:'claim',epoch:1},assignment:{execution_scope:'implementation',inputs:[{base_sha:f.base}],...scope},
    report:{request_id:'req_owner',claim_id:'claim',result:parts.map((_,i)=>`Complete unified patch attached as ${ids[i]}.`).join('\n')},
    artifacts:parts.map((body,i)=>({id:uploadedArtifactId('req_owner','claim',ids[i]),origin_claim_id:'claim',origin_epoch:1,size:body.length,sha256:createHash('sha256').update(body).digest('hex')}))});
  const resolve=(scope,parts=bodies)=>resolveUploadedApplyPatch(got(scope,parts),tmp,async artifact=>parts[ids.indexOf(artifact.name)],f.dir);
  const {artifact,patch}=await resolve({});
  applyPatch({dir:f.dir,patch,sha256:artifact.sha256,baseSha:f.base});
  f.same();
  await assert.rejects(resolve({scope_paths:['src/moved.txt']}),/outside the assignment/);
  await assert.rejects(resolve({},[bodies[1]]),/commit 1 of 2 is missing/);
});

test('a text that is no change stays an attachment',()=>{
  for(const text of ['notes','','--- a heading\ntext\n',`From ${'a'.repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: nothing here\n`]) {
    const read=decodeUploadedPatch(Buffer.from(text));
    assert.equal(read.reason,'not a unified diff');assert.equal(read.meant,undefined);
  }
});

test('the size of a packed file counts in every form that Git reads',async()=>{
  const {unpackedSize}=await import('./patch-files.mjs');
  for(const size of ['literal 100','literal  100','literal\t+100','literal\r 100','delta 100 x','literal 100\r']) assert.equal(unpackedSize(Buffer.from(`GIT binary patch\n${size}\n`)),100,JSON.stringify(size));
  assert.equal(unpackedSize(Buffer.from('GIT binary patch\nliteral -1\n')),Infinity);
});
