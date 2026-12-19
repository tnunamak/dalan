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

test('warm npm and Go trees still require complete pinned inputs',async t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'npm-go-warm-pin-')));
  const home=path.join(root,'home'), npm=path.join(root,'npm'), go=path.join(root,'go'), goNoSum=path.join(root,'go-no-sum'), cli=path.join(root,'npm-cli.js');
  const saved={home:process.env.HOME,npm:process.env.npm_execpath}, original=childProcess.spawnSync;
  let seed=true, installs=0;
  t.after(()=>{
    if(saved.home===undefined)delete process.env.HOME;else process.env.HOME=saved.home;
    if(saved.npm===undefined)delete process.env.npm_execpath;else process.env.npm_execpath=saved.npm;
    childProcess.spawnSync=original;syncBuiltinESMExports();
    thawTree(home);
    fs.rmSync(root,{recursive:true,force:true});
  });
  fs.mkdirSync(home,{mode:0o700});
  fs.writeFileSync(cli,'');
  process.env.HOME=home;process.env.npm_execpath=cli;
  const write=(dir,file,value)=>{
    const target=path.join(dir,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,value);
  };
  const pin=repo=>{
    const git=(...args)=>{
      const r=original('git',['-C',repo,'-c','user.name=fixture','-c','user.email=fixture@example.invalid',...args],{encoding:'utf8'});
      assert.equal(r.status,0,r.stderr);
      return r.stdout.trim();
    };
    git('init','-q');git('add','.');git('commit','-qm','pinned fixture');
    return git('rev-parse','HEAD');
  };
  const manifest='packages/helper/package.json', archive='vendor/tar.tgz';
  const clean=JSON.stringify({name:'helper',version:'1.0.0'});
  write(npm,'package.json', JSON.stringify({name:'fixture',private:true,workspaces:['packages/*'],dependencies:{tar:'file:vendor/tar.tgz'}}));
  write(npm,'package-lock.json',JSON.stringify({name:'fixture',lockfileVersion:3,packages:{
    '':{workspaces:['packages/*'],dependencies:{tar:'file:vendor/tar.tgz'}},
    'packages/helper':{name:'helper',version:'1.0.0'},
    'node_modules/helper':{link:true,resolved:'packages/helper'},'node_modules/tar':{resolved:'file:vendor/tar.tgz'},
  }}));
  write(npm,manifest,clean);write(npm,archive,'pinned tarball fixture bytes');
  write(go,'go.mod','module example.invalid/warm-pin\n\ngo 1.24.0\n');
  write(go,'go.sum','# pinned sum fixture\n');
  write(goNoSum,'go.mod','module example.invalid/absent-sum\n\ngo 1.24.0\n');
  const npmSha=pin(npm),goSha=pin(go),goNoSumSha=pin(goNoSum);
  childProcess.spawnSync=(file,args,options)=>{
    if(file==='/usr/bin/go'){
      if(args[0]==='env'&&args[1]==='GOVERSION')return {status:0,stdout:'go1.24.1\n'};
      assert.ok(seed&&args[0]==='mod'&&args[1]==='download','no Go install during warm check');
      installs++;
      return {status:0,stdout:'',stderr:''};
    }
    if(file===process.execPath&&args[0]===cli){
      assert.ok(seed&&args[1]==='ci','no npm install during warm check');
      installs++;
      return {status:0,stdout:'',stderr:''};
    }
    return original(file,args,options);
  };
  syncBuiltinESMExports();
  const {prepareNodeModules,resolvePreparedNodeModules}=await import('../src/prepared-node-modules.mjs');
  const {prepareGoModules,resolvePreparedGoModules}=await import('../src/prepared-go-modules.mjs');
  const {Workspace}=await import('../src/workspace.mjs');
  const check=(repo,sha)=>Workspace.prototype.prepareDependencies.call({},repo,sha);
  const npmClean=prepareNodeModules(npm), goClean=prepareGoModules(go), noSum=prepareGoModules(goNoSum);
  const changedManifest='{"name":"helper","version":"1.0.1"}';
  write(npm,manifest,changedManifest);
  const manifestEntry=prepareNodeModules(npm);
  write(npm,manifest,clean);write(npm,archive,'edited tarball fixture bytes');
  const archiveEntry=prepareNodeModules(npm);
  write(go,'go.sum','# changed sum fixture\n');
  const sumEntry=prepareGoModules(go);
  assert.notEqual(manifestEntry.treePath,npmClean.treePath);
  assert.notEqual(archiveEntry.treePath,npmClean.treePath);
  assert.notEqual(sumEntry.treePath,goClean.treePath);
  seed=false;
  const initialInstalls=installs;
  await t.test('npm manifest and tarball match the pin before reuse',async()=>{
    assert.equal(resolvePreparedNodeModules(npm).treePath,archiveEntry.treePath);
    await assert.rejects(()=>check(npm,npmSha),{code:'dependencies_changed_by_job',message:/vendor\/tar\.tgz/});
    write(npm,archive,'pinned tarball fixture bytes');write(npm,manifest,changedManifest);
    assert.equal(resolvePreparedNodeModules(npm).treePath,manifestEntry.treePath);
    await assert.rejects(()=>check(npm,npmSha),{code:'dependencies_changed_by_job',message:/packages\/helper\/package\.json/});
    write(npm,manifest,clean);
    assert.equal(await check(npm,npmSha),'reused');
    await assert.rejects(()=>check(npm,'0'.repeat(40)),{code:'setup_input_unverified'});
  });
  await t.test('Go sum agrees with the pin before reuse',async()=>{
    assert.equal(resolvePreparedGoModules(go).treePath,sumEntry.treePath);
    await assert.rejects(()=>check(go,goSha),{code:'dependencies_changed_by_job',message:/go\.sum/});
    write(go,'go.sum','# pinned sum fixture\n');
    assert.equal(await check(go,goSha),'reused');
    await assert.rejects(()=>check(go,'0'.repeat(40)),{code:'setup_input_unverified'});
    write(goNoSum,'go.sum','');
    assert.equal(resolvePreparedGoModules(goNoSum).treePath,noSum.treePath,'empty and absent sums have the same lookup identity');
    await assert.rejects(()=>check(goNoSum,goNoSumSha),{code:'dependencies_changed_by_job',message:/go\.sum/});
    fs.unlinkSync(path.join(goNoSum,'go.sum'));
    assert.equal(await check(goNoSum,goNoSumSha),'reused');
  });
  assert.equal(installs,initialInstalls);
});
