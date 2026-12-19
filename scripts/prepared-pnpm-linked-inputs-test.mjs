import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import { test } from 'node:test';
import {thawTree} from '../src/prepared-node-modules.mjs';
import { parseLock,pnpmInputFiles,pnpmUnsupportedReason,preparePnpm,resolvePreparedPnpm } from '../src/prepared-pnpm.mjs';

const lock = Buffer.from(`lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      helper:
        specifier: workspace:*
        version: link:packages/helper
  packages/w1: {}
packages: {}
snapshots: {}
`);
test('pin input list includes a linked workspace manifest without its own importer',()=>{
  const parsed=parseLock(String(lock));
  assert.equal(parsed.error,undefined);
  assert.deepEqual(parsed.links.filter(link=>link.target==='packages/helper').map(x=>x.importer),['.']);
  assert.deepEqual(pnpmInputFiles(lock),['package.json','packages/helper/package.json','packages/w1/package.json','pnpm-lock.yaml','pnpm-workspace.yaml']);
  const files=new Map([['pnpm-lock.yaml',lock],['package.json',Buffer.from('{"packageManager":"pnpm@10.0.0"}')],
    ['pnpm-workspace.yaml',Buffer.from('packages:\n  - packages/*\n')]]);
  assert.equal(pnpmUnsupportedReason(name=>files.get(name)??null),null);
  assert.match(pnpmUnsupportedReason(name=>name==='pnpm-workspace.yaml'?Buffer.from('packages:\n  - unrelated/*\n'):files.get(name)??null),/not workspace packages/);
});

test('a warm linked manifest must still match the check’s pinned base',async t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pnpm-linked-pin-')));
  const repo=path.join(root,'repo'), home=path.join(root,'home');
  const savedHome=process.env.HOME, original=childProcess.spawnSync;
  let seed=true;
  const attempts=[];
  t.after(()=>{
    if(savedHome===undefined) delete process.env.HOME; else process.env.HOME=savedHome;
    childProcess.spawnSync=original;syncBuiltinESMExports();
    thawTree(home);
    fs.rmSync(root,{recursive:true,force:true});
  });
  fs.mkdirSync(home,{mode:0o700});
  process.env.HOME=home;
  const write=(file,value)=>{
    const target=path.join(repo,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,value);
  };
  const manifest='packages/helper/package.json';
  const clean=JSON.stringify({name:'helper',version:'1.0.0'});
  const changed=JSON.stringify({name:'helper',version:'1.0.1'});
  write('package.json',JSON.stringify({name:'fixture',private:true,packageManager:'pnpm@10.0.0',dependencies:{helper:'workspace:*'}}));
  write('packages/w1/package.json','{"name":"w1"}');
  write(manifest,clean);
  write('pnpm-lock.yaml',lock);
  write('pnpm-workspace.yaml','packages:\n  - packages/*\n');
  const git=(...args)=>{
    const r=original('git',['-C',repo,'-c','user.name=fixture','-c','user.email=fixture@example.invalid',...args],{encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    return r.stdout.trim();
  };
  git('init','-q');git('add','.');git('commit','-qm','pinned fixture');
  const sha=git('rev-parse','HEAD');
  childProcess.spawnSync=(file,args,options)=>{
    if(file!=='pnpm') return original(file,args,options);
    attempts.push(args[0]);
    if(args[0]==='--version') return {status:0,stdout:'10.0.0\n'};
    assert.ok(seed&&['fetch','install'].includes(args[0]),'do not install during a check');
    return {status:0,stdout:'',stderr:''}; // Seed a private frozen empty tree; no package process or registry.
  };
  syncBuiltinESMExports();
  const first=preparePnpm(repo);
  write(manifest,changed);
  const second=preparePnpm(repo);
  assert.notEqual(first.treePath,second.treePath);
  assert.equal(resolvePreparedPnpm(repo).treePath,second.treePath,'the divergent manifest has a real warm lookup');
  seed=false;
  const {Workspace}=await import('../src/workspace.mjs');
  const check=()=>Workspace.prototype.prepareDependencies.call({},repo,sha);
  const before=attempts.length;
  await assert.rejects(check,{code:'dependencies_changed_by_job',message:/packages\/helper\/package.json/});
  write(manifest,clean);
  assert.equal(await check(),'reused');
  assert.equal(resolvePreparedPnpm(repo).treePath,first.treePath);
  await assert.rejects(() => Workspace.prototype.prepareDependencies.call({},repo,'0'.repeat(40)), {code:'setup_input_unverified'});
  assert.ok(attempts.slice(before).every(x=>x==='--version'));
});
