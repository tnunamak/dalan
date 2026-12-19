import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import * as host from '../src/host-budget.mjs';
import * as workspace from '../src/workspace.mjs';

test('delegated prepared-dependency lookup requires the original linked-manifest pin', t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'delegated-pnpm-proof-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const manifest='packages/helper/package.json';
  const write=(name,bytes)=>{ const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,bytes); };
  write('package.json','{"name":"fixture","packageManager":"pnpm@10.0.0"}');
  write('pnpm-workspace.yaml','packages:\n  - packages/*\n');
  write('pnpm-lock.yaml',`lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      helper:
        specifier: workspace:*
        version: link:packages/helper
`);
  const original='{"name":"helper","version":"1.0.0"}';
  write(manifest,original);
  const git=(...args)=>{
    const result=spawnSync('git',['-C',root,'-c','user.name=fixture','-c','user.email=fixture@example.invalid',...args],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);return result.stdout.trim();
  };
  git('init','-q','--template=');git('add','.');git('commit','-qm','inert original');
  const base=git('rev-parse','HEAD');
  let lookups=0;
  const deps={resolveNode:()=>null,resolvePnpm:()=>{lookups++;return {treePath:'/fixture/prepared'};},resolveGo:()=>null};
  // The exact base performed this ambient lookup inline, with neither a pin nor a receipt bit.
  const resolve=host.resolveHostPreparedInputs??((dir,_options,s)=>({dependencies:s.resolveNode(dir)??s.resolvePnpm(dir),goModules:s.resolveGo(dir)}));
  const lookup=(sha=base,bind=true)=>resolve(root,{
    executionInputSha256:'a'.repeat(64), ...(bind?{verifyDependencyInputs:dir=>workspace.verifyOwnerCheckDependencyInputs?.(dir,sha)}:{})
  },deps);
  write(manifest,'{"name":"helper","version":"1.0.1"}');
  git('add',manifest); // The delegated snapshot materializes a patch into its own index too.
  assert.throws(()=>lookup(),{code:'dependencies_changed_by_job',message:/packages\/helper\/package.json/});
  assert.equal(lookups,0);
  write(manifest,original);git('add',manifest);
  assert.throws(()=>lookup('0'.repeat(40)),{code:'setup_input_unverified'});
  assert.throws(()=>lookup(base,false),{code:'setup_input_unverified'});
  assert.equal(lookups,0);
  const matching=lookup();
  assert.equal(matching.dependencies.treePath,'/fixture/prepared');
  assert.equal(matching.baseLockfileVerified,true);
  assert.equal(lookups,1);
  const ordinary=resolve(root,{},deps);
  assert.equal(ordinary.baseLockfileVerified,false,'only the pinned route can label the base lockfile');
});

test('delegated dependency lookup accepts a pinned npm lock alone but not a removed tracked manifest',t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'delegated-npm-proof-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const git=(...args)=>{
    const result=spawnSync('git',['-C',root,'-c','user.name=fixture','-c','user.email=fixture@example.invalid',...args],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);return result.stdout.trim();
  };
  git('init','-q','--template=');
  const manifest=path.join(root,'package.json');
  fs.writeFileSync(path.join(root,'package-lock.json'),'{"name":"fixture","lockfileVersion":3,"packages":{"":{}}}');
  git('add','.');git('commit','-qm','lock only');
  const lockOnly=git('rev-parse','HEAD');
  let calls=0;
  const deps={resolveNode:()=>{calls++;return null;},resolvePnpm:()=>null,resolveGo:()=>null};
  const verify=sha=>host.resolveHostPreparedInputs(root,{
    executionInputSha256:'b'.repeat(64),verifyDependencyInputs:dir=>workspace.verifyOwnerCheckDependencyInputs(dir,sha),
  },deps);
  assert.deepEqual(verify(lockOnly),{dependencies:null,goModules:null,baseLockfileVerified:false});
  assert.equal(calls,1);
  fs.writeFileSync(manifest,'{"name":"fixture","private":true}');
  git('add','.');git('commit','-qm','with manifest');
  const withManifest=git('rev-parse','HEAD');
  fs.unlinkSync(manifest);git('add','-u');
  assert.throws(()=>verify(withManifest),{code:'dependencies_changed_by_job',message:/package\.json/});
  assert.equal(calls,1);
});
