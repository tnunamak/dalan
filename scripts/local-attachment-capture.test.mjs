import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { captureLocalAttachment } from '../src/local-attachment-capture.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
const git=(cwd,...args)=>{
  const r=spawnSync('git',['-C',cwd,...args],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);return r.stdout.trimEnd();
};
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'capture-fixture-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  git(dir,'init','-q');git(dir,'config','user.name','Fixture');git(dir,'config','user.email','fixture@example.invalid');
  const put=(name,value)=>fs.writeFileSync(path.join(dir,name),value);
  put('note.txt','base\n');put('remove.txt','ordinary removal\n');put('.gitignore','ignored.txt\n');
  git(dir,'add','.');git(dir,'commit','-qm','base');
  const base=git(dir,'rev-parse','HEAD');
  const capture=(paths, more={})=>captureLocalAttachment({checkout:dir,repo:'fixture/unit',publishedBase:base,paths,
    policy:{excludedPaths:[],credentialPathTerms:[]},...more});
  return {dir,put,base,capture};
}
test('explicit files capture composed worktree, omit prohibited content, and never change requester Git state',t=>{
  const {dir,put,base,capture}=fixture(t);
  put('note.txt','base\nlocal commit\n');git(dir,'commit','-qam','unpublished');
  put('note.txt','base\nlocal commit\nstage\n');git(dir,'add','note.txt');
  const final='base\nlocal commit\nstage\nunstaged\n';put('note.txt',final);
  put('chosen.txt','choose only me\n');put('other.txt','must stay local\n');
  put('ignored.txt','ignored bytes\n');put('deny.txt','owner denied\n');
  put('binary.txt',Buffer.from([0,255]));
  fs.mkdirSync(path.join(dir,'local-config'));put('local-config/mock.json','{"theme":"graphite"}\n');
  fs.symlinkSync('other.txt',path.join(dir,'link.txt'));
  fs.rmSync(path.join(dir,'remove.txt'));
  const before=fs.readFileSync(path.join(dir,'.git','index')),head=git(dir,'rev-parse','HEAD');
  const refs=git(dir,'show-ref');
  const requested=['note.txt','chosen.txt','ignored.txt','deny.txt','binary.txt','link.txt','local-config/mock.json','remove.txt'];
  const policy={excludedPaths:['deny.txt','local-config'],credentialPathTerms:[]};
  const p=capture(requested,{policy}),repeat=capture([...requested].reverse(),{policy});
  assert.equal(p.manifest_sha256,repeat.manifest_sha256);assert.deepEqual(p.patch,repeat.patch);
  assert.equal(p.manifest.published_base,base);assert.equal(p.manifest.published_tree,git(dir,'rev-parse',base+'^{tree}'));
  assert.equal(p.manifest.patch_sha256,sha(p.patch));assert.notEqual(p.manifest.input_tree,p.manifest.published_tree);
  assert.deepEqual(p.manifest.entries.map(e=>[e.path,e.disposition,e.after_sha256]),[
    ['chosen.txt','added',sha('choose only me\n')],['note.txt','modified',sha(final)],['remove.txt','deleted',null],
  ]);
  assert.deepEqual(p.manifest.omissions.map(e=>[e.path,e.reason]),[
    ['binary.txt','non_text'],['deny.txt','withheld_path'],['ignored.txt','ignored'],['link.txt','symbolic_path'],['local-config/mock.json','withheld_path'],
  ]);
  assert.doesNotMatch(p.patch.toString(),/other\.txt|graphite|ignored bytes|owner denied/);
  assert.match(p.patch.toString(),/\+unstaged/);
  assert.equal(git(dir,'rev-parse','HEAD'),head);assert.equal(git(dir,'show-ref'),refs);
  assert.deepEqual(fs.readFileSync(path.join(dir,'.git','index')),before);
});
test('concurrent overwrite is refused before a manifest can leave the owner',t=>{
  const {dir,put,capture}=fixture(t);put('note.txt','first new content\n');
  const original=fs.readSync;let raced=false;
  fs.readSync=(fd,b,o,l,pos)=>{
    const n=original(fd,b,o,l,pos);
    const match=fs.fstatSync(fd).ino===fs.statSync(path.join(dir,'note.txt')).ino;
    if(!raced&&match){raced=true;put('note.txt','another local edit\n');}return n;
  };
  try {assert.throws(()=>capture(['note.txt']),{code:'attachment_capture_changed'});assert.ok(raced);}
  finally {fs.readSync=original;}
});
