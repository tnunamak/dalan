import '../src/test-support/isolated-home.mjs';
import {hash as cryptoHash} from 'node:crypto';
import childProcess,{spawnSync} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {parseLock,pnpmInputFiles,pnpmUnsupportedReason,resolvePreparedPnpm} from '../src/prepared-pnpm.mjs';
import assert from 'node:assert/strict';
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

const patch='diff --git a/index.js b/index.js\n--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-old\n+new\n';
const patchHash=cryptoHash('sha256',patch);
const archive=Buffer.from('fixture archive');
const patchPath='vendor/fix.patch';
function patchedFixture(local=true) {
  const ref=local?'file:vendor/lib.tgz':'1.0.0';
  const integrity='sha512-'+cryptoHash('sha512',archive,'base64');
  const version=ref+'(patch_hash='+patchHash+')';
  return {
    'package.json':JSON.stringify({name:'fixture',packageManager:'pnpm@12.30.1',dependencies:{lib:ref}}),
    'pnpm-workspace.yaml':'patchedDependencies:\n  lib: '+patchPath+'\n',
    'pnpm-lock.yaml':`lockfileVersion: '9.0'
patchedDependencies:
  lib: ${patchHash}
importers:
  .:
    dependencies:
      lib:
        specifier: ${ref}
        version: ${version}
packages:
  lib@${ref}:
    resolution: {integrity: ${integrity}${local?', tarball: '+ref:''}}
snapshots:
  lib@${version}: {}
`,
    ...(local?{'vendor/lib.tgz':archive}:{}),[patchPath]:patch
  };
}
test('only the locked package and exact patch hash can select a patch file',()=>{
  for(const local of [true,false]) {
    const files=patchedFixture(local), lock=files['pnpm-lock.yaml'];
    const reason=changes=>pnpmUnsupportedReason(name=>({...files,...changes})[name]??null);
    assert.equal(parseLock(lock).error,undefined);
    assert.equal(reason({}),null);
    assert.ok(pnpmInputFiles(lock,name=>files[name]).includes(patchPath));
    if(!local) assert.equal(reason({'pnpm-lock.yaml':lock.replace('  lib: '+patchHash,'  lib@1.0.0: '+patchHash),
      'pnpm-workspace.yaml':'patchedDependencies:\n  lib@1.0.0: '+patchPath+'\n'}),null);
    for(const bad of [
      lock.split('snapshots:')[0],
      lock.replace('patch_hash='+patchHash+')','patch_hash='+patchHash+')0'),
      lock.replace('  lib: '+patchHash,'  other: '+patchHash),
      lock.replace('patch_hash='+patchHash,'patch_hash='+'f'.repeat(64)),
      lock.replace('patch_hash=', 'patch_hash=0'),
      lock.replace('(patch_hash='+patchHash+')',''),
      lock.replace('patch_hash='+patchHash,'patch_hash='+patchHash+')(patch_hash='+patchHash),
      lock.replace('patchedDependencies:\n  lib: '+patchHash+'\n','')
    ]) assert.ok(reason({'pnpm-lock.yaml':bad}),bad);
    for(const bad of ['../fix.patch','/fix.patch','vendor/.keys/fix.patch','vendor/key.pem','vendor/go.sum','package-lock.json','node_modules/a.patch','vendor/a/../b','file:a.patch'])
      assert.ok(reason({'pnpm-workspace.yaml':'patchedDependencies:\n  lib: '+bad+'\n'}),bad);
    assert.ok(reason({'pnpm-workspace.yaml':null}));
    const manifest=JSON.stringify({...JSON.parse(files['package.json']),pnpm:{patchedDependencies:{lib:patchPath}}});
    assert.equal(reason({'pnpm-workspace.yaml':null,'package.json':manifest}),null);
    assert.ok(reason({'package.json':manifest}),'two competing sources of patch paths');
  }
});

test('both check paths refuse edited or missing patches before a prepared tree can be used',async t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(),'.tmp','pnpm-patch-pin-')));
  const repo=path.join(root,'repo'), home=path.join(root,'home');
  const savedHome=process.env.HOME, savedServiceHome=process.env.DALAN_HOME, original=childProcess.spawnSync;
  t.after(()=>{
    process.env.HOME=savedHome;
    if(savedServiceHome===undefined) delete process.env.DALAN_HOME; else process.env.DALAN_HOME=savedServiceHome;
    childProcess.spawnSync=original;syncBuiltinESMExports();
    fs.rmSync(root,{recursive:true,force:true});
  });
  fs.mkdirSync(home,{mode:0o700});process.env.HOME=home;process.env.DALAN_HOME=home;
  fs.mkdirSync(path.join(repo,'vendor'),{recursive:true});
  for(const [name,bytes] of Object.entries(patchedFixture())) fs.writeFileSync(path.join(repo,name),bytes);
  const file=path.join(repo,patchPath);
  const git=(...args)=>{
    const result=original('git',['-C',repo,'-c','user.name=fixture','-c','user.email=fixture@example.invalid',...args],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);return result.stdout.trim();
  };
  git('init','-q','--template=');git('add','.');git('commit','-qm','pinned patch');
  const base=git('rev-parse','HEAD');
  const attempts=[];
  childProcess.spawnSync=(command,args,options)=>{
    if(command!=='pnpm')return original(command,args,options);
    attempts.push(args[0]);
    return {status:0,stdout:'12.30.1\n'};
  };
  syncBuiltinESMExports();
  const lookup=()=>resolvePreparedPnpm(repo,{cacheDir:path.join(home,'empty')});
  assert.equal(workspace.verifyOwnerCheckDependencyInputs(repo,base),true);
  fs.writeFileSync(file,patch.replaceAll('\n','\r\n'));
  assert.throws(lookup,{code:'dependencies_unprepared'},'pnpm accepts the normalized hash');
  await assert.rejects(()=>workspace.Workspace.prototype.prepareDependencies.call({},repo,base),{code:'dependencies_changed_by_job',message:/fix.patch/});
  assert.throws(()=>workspace.verifyOwnerCheckDependencyInputs(repo,base),{code:'dependencies_changed_by_job',message:/fix.patch/});
  fs.writeFileSync(file,patch+'changed');
  assert.throws(lookup,/patch.*mismatch/);
  fs.unlinkSync(file);
  assert.throws(lookup,/patch/);
  fs.writeFileSync(path.join(repo,'other'),patch);fs.symlinkSync('../other',file);
  assert.throws(lookup,/link|regular/);
  fs.unlinkSync(file);fs.writeFileSync(file,patch);
  const policy=path.join(home,'.config/dalan/submission-policy.json');
  fs.mkdirSync(path.dirname(policy),{recursive:true});
  fs.writeFileSync(policy,JSON.stringify({version:1,sensitive_paths:[patchPath]}),{mode:0o600});
  assert.throws(lookup,/excluded by the owner path policy/);
  assert.deepEqual(attempts,['--version']);
});
