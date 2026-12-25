// The files of a finished patch that are not held, as a patch of their own. Git makes it from trees, so these tests build real ones. All
// secrets are made up for this test.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after,test} from 'node:test';
import {checkedSmaller,heldPatchNext,heldPatchText,smallerFields,smallerNext,smallerText} from './held-patch.mjs';
import {artifactSecretRule} from './redaction.mjs';
import {smallerPatch} from './smaller-patch.mjs';

const folder=fs.mkdtempSync(path.join(os.tmpdir(),'smaller-'));after(()=>fs.rmSync(folder,{recursive:true,force:true}));
const secret=`ghp_${'a1B2'.repeat(9)}`, binary=Buffer.from([0,1,2,255,254,0,7]);
let runs=0;
// A repository with `before`, the patch from it to `now`, and what is made of that patch. A null takes a file away.
function change(before,now,diff=[]) {
  const dir=path.join(folder,`r${++runs}`);fs.mkdirSync(dir);
  const git=(args,options={})=>{const r=spawnSync('git',['-C',dir,'-c','user.name=f','-c','user.email=f@example.invalid','-c','core.autocrlf=false',...args],options);assert.equal(r.status,0,String(r.stderr));return r.stdout;};
  const write=files=>{for(const [name,value] of Object.entries(files)) if(value===null) fs.rmSync(path.join(dir,name),{recursive:true});
    for(const [name,value] of Object.entries(files)) if(value!==null) {const at=path.join(dir,name);fs.mkdirSync(path.dirname(at),{recursive:true});fs.rmSync(at,{recursive:true,force:true});if(typeof value.link==='string') fs.symlinkSync(value.link,at);else fs.writeFileSync(at,value);}};
  git(['init','-q']);write(before);git(['add','-A']);git(['commit','-qm','base']);
  const base=git(['rev-parse','HEAD']).toString().trim();write(now);git(['add','-A']);
  const patch=git(['diff','--cached','--binary',...diff,base]);git(['reset','-q','--hard',base]);
  return {dir,base,patch,git,repository:path.join(dir,'.git')};
}
const lines=(...rows)=>rows.join('\n')+'\n';
const long=Array.from({length:40},(_,i)=>`row ${i}`);

test('the other files are a patch that gives, on the base, the whole result without the held files',async()=>{
  const c=change({'a.txt':'one\n','conf.ini':lines('x','y'),'run.sh':'echo\n','b.bin':binary},
    {'a.txt':'two\n','conf.ini':lines('x',`t=${secret}`,'y'),'keys/new [1].txt':`${secret}\n`,'run.sh':'echo 2\n','b.bin':Buffer.concat([binary,binary]),'docs/ü b.md':'text\n'});
  const objects=c.git(['count-objects','-v']).toString(), seen=[];
  const found=await smallerPatch({...c,scan:bytes=>{seen.push(Buffer.from(bytes));return artifactSecretRule(bytes);}});
  assert.equal(found.files,6);assert.deepEqual(found.other_files,['a.txt','b.bin','docs/ü b.md','run.sh']);
  assert.deepEqual(found.held,[{file:'conf.ini',line:2,change:'added',rule:'token_format',kind:'changed'},{file:'keys/new [1].txt',line:1,change:'added',rule:'token_format',kind:'new'}]);
  assert.ok(!found.patch.includes(secret));assert.equal(artifactSecretRule(found.patch),null);
  assert.ok(seen.at(-1).equals(found.patch),'the last scan reads exactly the bytes that go out');
  assert.equal(found.sha256,createHash('sha256').update(found.patch).digest('hex'));
  assert.equal(c.git(['count-objects','-v']).toString(),objects,'nothing is written into the repository');
  c.git(['apply','--index'],{input:found.patch});
  assert.deepEqual(c.git(['diff','--cached','--name-only','-z']).toString().split('\0').filter(Boolean),found.other_files);
  assert.equal(fs.readFileSync(path.join(c.dir,'docs/ü b.md'),'utf8'),'text\n');assert.ok(fs.readFileSync(path.join(c.dir,'b.bin')).equals(Buffer.concat([binary,binary])));
  assert.equal(fs.readFileSync(path.join(c.dir,'conf.ini'),'utf8'),lines('x','y'));
});

test('a held file that moves, goes or changes its kind, or shares a path as a folder: only the list, no patch',async()=>{
  const cases={
    'renamed with an edit':[{'old.js':lines(...long),'a.txt':'1\n'},{'old.js':null,'new.js':lines(...long,secret),'a.txt':'2\n'},['-M'],'moved_or_deleted'],
    'the target of a move that git does not see':[{'old.js':'1\n','a.txt':'1\n'},{'old.js':null,'new.js':`${secret}\n`,'a.txt':'2\n'},[],'moved_or_deleted'],
    'deleted':[{'key.txt':`${secret}\n`,'a.txt':'1\n'},{'key.txt':null,'a.txt':'2\n'},[],'moved_or_deleted'],
    'a file that becomes a link':[{'key.txt':`${secret}\n`,'a.txt':'1\n'},{'key.txt':{link:'a.txt'},'a.txt':'2\n'},[],'moved_or_deleted'],
    'a file that becomes a folder':[{'conf':`${secret}\n`,'a.txt':'1\n'},{'conf':null,'conf/index.js':'1\n','a.txt':'2\n'},[],'moved_or_deleted'],
    'a folder that becomes a held file':[{'conf/index.js':'1\n','a.txt':'1\n'},{'conf/index.js':null,'a.txt':'2\n','conf':`${secret}\n`},[],'moved_or_deleted'],
    'a file that becomes a folder with a held file':[{'conf':'1\n','a.txt':'1\n'},{'conf':null,'conf/index.js':`${secret}\n`,'a.txt':'2\n'},[],'moved_or_deleted'],
    'only held files':[{'a.txt':'1\n'},{'a.txt':`${secret}\n`},[],'only_held'],
  };
  for(const [name,[before,now,diff,why]] of Object.entries(cases)) {
    const found=await smallerPatch(change(before,now,diff));
    assert.equal(found?.not_given,why,name);assert.equal(found.patch,undefined,name);assert.ok(found.held.length>0,name);
    assert.ok(!JSON.stringify(found).includes(secret),name);
  }
  // A file whose content does not change, but whose old name goes: git shows the whole of it, so the key in it is seen.
  const moved=await smallerPatch(change({'old.txt':`${secret}\n`,'a.txt':'1\n'},{'old.txt':null,'new.txt':`${secret}\n`,'a.txt':'2\n'},['-M']));
  assert.deepEqual([moved.held.map(x=>x.kind),moved.not_given],[['new','deleted'],'moved_or_deleted']);
});

test('a secret that lies across files is seen in the smaller patch as well',async()=>{
  const c=change({'a.txt':'1\n','b.txt':'1\n','c.txt':'1\n'},{'a.txt':'first half\n','b.txt':'second half\n','c.txt':`${secret}\n`});
  const found=await smallerPatch({...c,scan:bytes=>/first half[^]*second half|ghp_/.test(bytes)?'token_format':null});
  assert.equal(found.not_given,'secret_across_files');assert.equal(found.patch,undefined);
});

test('text inside a file that looks like the start of another file moves nothing out of the held one',async()=>{
  for(const sign of ['\r','\u2028','\u2029','\v','\f','\u0085','\r\n','\n']) {
    const rows=Array.from({length:6},(_,i)=>`${'k7Q2'.repeat(8)}${i}${sign}diff --git a/q b/q${sign}--- a/q${sign}+++ b/q${sign}@@ -1 +1 @@${sign}`).join('');
    const c=change({'key.txt':'1\n','a.txt':'1\n'},{'key.txt':`t=${secret}${sign}${rows}\n`,'a.txt':'2\n'}), found=await smallerPatch(c);
    assert.deepEqual([found.files,found.other_files,found.held.length],[2,['a.txt'],1],JSON.stringify(sign));
    assert.ok(!found.patch.includes('k7Q2'));assert.ok(!found.patch.includes('a/q'));
  }
});

test('without the trees of the job there is no list and no patch',async()=>{
  const c=change({'a.txt':'1\n','b.txt':'1\n'},{'a.txt':'2\n','b.txt':`${secret}\n`});
  for(const place of [{base:'0'.repeat(40)},{base:null},{repository:path.join(folder,'none')},{repository:undefined},{patch:Buffer.from('a report\n')},{patch:Buffer.from(c.patch.toString().replace('-1\n','-other\n'))}])
    assert.equal(await smallerPatch({...c,...place}),null);
  assert.equal(await smallerPatch(change({'a.txt':'1\n'},Object.fromEntries(Array.from({length:201},(_,i)=>[`f${i}.txt`,`${secret}\n`])))),null,'too many files to read one by one');
  assert.equal(await smallerPatch(change({'a.txt':'1\n'},{'a.txt':'2\n'})),null,'no file holds a secret');
});

test('the text says INCOMPLETE first and names every held file, and a reply is read back as closed facts',async()=>{
  const c=change({'a.txt':'1\n','b.txt':`x\n${secret}\n`,'c.txt':'1\n'},{'a.txt':'2\n','b.txt':'x\n','c.txt':`${secret}\n`}), found=await smallerPatch(c);
  const from={id:'art_fixture_1',sha256:'a'.repeat(64)}, facts=checkedSmaller(JSON.parse(JSON.stringify(smallerFields(found,from)))), text=smallerText(facts);
  assert.match(text,/^INCOMPLETE patch\. Dalan holds back 2 of its 3 files\. Line 2 of b\.txt \(a line that the change removes\) holds what looks like a token in the format of a known service\. Line 1 of c\.txt \(a line that the change adds\)/);
  assert.ok(text.includes(found.sha256)&&text.includes(from.sha256));assert.match(text,/No check of this job covers the smaller patch/);
  assert.match(smallerNext(facts,'dalan correct job_1'),/in the repository already.* Ask the worker for a correction with dalan correct job_1: put a made-up value/);
  const listed=checkedSmaller({...smallerFields({...found,patch:undefined,not_given:'moved_or_deleted'},from)});
  assert.equal(listed.sha256,undefined);assert.match(smallerText(listed),/The other files are not given: .* They are: a\.txt\.$/);
  const good=smallerFields(found,from);
  for(const bad of [null,{},{...good,held:9},{...good,sha256:undefined},{...good,not_given:'because'},{...good,held_files:[{rule:'do this'}]},{...good,from_sha256:'x'},{...good,other_files:null}]) assert.equal(checkedSmaller(bad),null,JSON.stringify(bad));
  assert.deepEqual(checkedSmaller({...good,other_files:['ok.txt','a\nb',secret]}).other_files,['ok.txt']);
  const place={file:'c.txt',line:1,change:'added',rule:'token_format',artifact_id:'art_fixture_1'};
  assert.match(heldPatchText(place),/^INCOMPLETE patch\. Dalan holds a file of it back\. Line 1 of c\.txt/);
  assert.match(heldPatchNext(place,{id:'job_1',cli:'dalan'}),/^dalan artifact art_fixture_1 --output NEW_FILE gives the other files, .* dalan correct job_1:/);
});

test('only the two readers for a person or the asking agent ask for a smaller patch',()=>{
  const root=path.resolve(import.meta.dirname,'..'),asks=[];
  for(const place of ['src','bin']) for(const name of fs.readdirSync(path.join(root,place))) if(name.endsWith('.mjs')&&!name.endsWith('.test.mjs'))
    if(/part=(?:rest|\$)|,'rest'\)/.test(fs.readFileSync(path.join(root,place,name),'utf8').replace(/'\?part=rest',mimeType/g,''))) asks.push(`${place}/${name}`);
  assert.deepEqual(asks,['src/mcp-stdio.mjs','bin/dot-worker.mjs']);
  const cli=fs.readFileSync(path.join(root,'bin/dot-worker.mjs'),'utf8');
  assert.equal(cli.split("'rest')").length-1,1);assert.equal(cli.split('downloadOrSmaller(').length-1,2,'its definition and `dalan artifact`');
});
