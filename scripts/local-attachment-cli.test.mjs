import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localAttachmentCommand } from '../src/local-attachment-cli.mjs';

const tree='a'.repeat(40), manifestHash='b'.repeat(64);
test('explicit preview captures once; a send is typed unavailable without touching capture or policy',()=>{
  let reads=0,captures=0;
  const deps={cwd:'/fixture',readPolicy(){reads++;return {paths:['local-config']};},capture(options){
    captures++;assert.deepEqual(options,{checkout:'/fixture',repo:'example/repo',publishedBase:tree,
      paths:['note.txt','local-config/settings.json'],policy:{excludedPaths:['local-config'],credentialPathTerms:[]}});
    return {patch:Buffer.from('ordinary fixture bytes never to print'),manifest_sha256:manifestHash,
      manifest:{entries:[{path:'note.txt',disposition:'modified'}],omissions:[{path:'local-config/settings.json',reason:'withheld_path'}]}};
  }};
  const preview=localAttachmentCommand(['preview','--repo','example/repo','--base',tree,
    '--path','note.txt','--path','local-config/settings.json'],deps);
  assert.equal(preview.manifest_sha256,manifestHash);assert.equal(preview.sent,false);assert.equal(preview.send_available,false);
  assert.deepEqual(preview.selected,[{path:'note.txt',disposition:'modified'}]);
  assert.deepEqual(preview.omitted,[{path:'local-config/settings.json',reason:'withheld_path'}]);
  assert.doesNotMatch(JSON.stringify(preview),/ordinary fixture bytes/);
  assert.throws(()=>localAttachmentCommand(['send','--work','req_fixture','--confirm-manifest',manifestHash],deps),
    {local_code:'local_attachment_send_unavailable'});
  assert.throws(()=>localAttachmentCommand(['send','--work','req_fixture'],deps),{local_code:'invalid_attachment_arguments'});
  assert.throws(()=>localAttachmentCommand(['preview','--repo','example/repo','--base',tree],deps),{local_code:'invalid_attachment_arguments'});
  assert.equal(reads,1);assert.equal(captures,1);
});
test('CLI preview produces only metadata from a real inert Git fixture',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'attachment-cli-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const home=path.join(dir,'home'),repo=path.join(dir,'repo');
  fs.mkdirSync(path.join(home,'.config','dot-bridge'),{recursive:true});
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(home,'.config','dot-bridge','submission-policy.json'),JSON.stringify({version:1,sensitive_paths:['local-config']}),{mode:0o600});
  const git=(...args)=>{
    const r=spawnSync('git',['-C',repo,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();
  };
  git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
  fs.writeFileSync(path.join(repo,'note.txt'),'before\n');git('add','.');git('commit','-qm','base');
  const base=git('rev-parse','HEAD');
  fs.writeFileSync(path.join(repo,'note.txt'),'ordinary line to keep local\n');
  fs.mkdirSync(path.join(repo,'local-config'));
  fs.writeFileSync(path.join(repo,'local-config','settings.json'),'{"theme":"stone"}');
  const cli=(...argv)=>spawnSync(process.execPath,[new URL('../bin/dalan.mjs',import.meta.url).pathname,'attachment',...argv],
    {cwd:repo,encoding:'utf8',env:{PATH:process.env.PATH,HOME:home,DALAN_HOME:home}});
  const preview=cli('preview','--repo','example/repo','--base',base,'--path','note.txt','--path','local-config/settings.json','--json');
  assert.equal(preview.status,0,preview.stderr);
  const p=JSON.parse(preview.stdout);
  assert.deepEqual(p.omitted,[{path:'local-config/settings.json',reason:'withheld_path'}]);
  assert.deepEqual(p.selected,[{path:'note.txt',disposition:'modified'}]);
  assert.doesNotMatch(preview.stdout,/ordinary line to keep local|stone/);
  const send=cli('send','--work','req_fixture','--confirm-manifest',p.manifest_sha256,'--json');
  assert.equal(send.status,1);assert.equal(JSON.parse(send.stderr).code,'local_attachment_send_unavailable');
  assert.equal(git('rev-parse','HEAD'),base);
});
