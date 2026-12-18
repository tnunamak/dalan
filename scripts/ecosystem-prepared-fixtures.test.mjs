import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {defaultOwnerCheck} from '../src/ecosystem-checks.mjs';
import {planEnable} from '../src/checks-enable.mjs';
import {preparePreparedEnv, resolvePreparedEnv, resolveToolchain, toolchainMissingError} from '../src/prepared-env.mjs';
import * as resolver from '../src/prepared-env.mjs';

const protocols = [
  {ecosystem:'maven', commands:['mvn','java'], files:{'pom.xml':'<project/>','source.txt':'base'}, location:'m2',
    setup:['mvn','-B','dependency:go-offline'], check:['mvn','-B','-o','test']},
  {ecosystem:'gradle', commands:['java'], files:{'build.gradle':'// inert build','gradlew':'fixture wrapper never executed','gradle.lockfile':'fixture=1','source.txt':'base'}, location:'gradle',
    setup:['./gradlew','--no-daemon','dependencies'], check:['./gradlew','--no-daemon','--offline','test']},
  {ecosystem:'ruby', commands:['bundle','ruby'], files:{Gemfile:'# inert gemfile','Gemfile.lock':'fixture=1',Rakefile:'task :test', 'source.txt':'base'}, location:'bundle',
    setup:['bundle','install'], check:['bundle','exec','rake','test']},
  {ecosystem:'dotnet', commands:['dotnet','/usr/bin/sh'], files:{'App.csproj':'<Project Sdk="Microsoft.NET.Sdk"/>','packages.lock.json':'{}','source.txt':'base'}, location:'nuget',
    setup:['dotnet','restore','./App.csproj','--locked-mode']},
];

function fixture(t, files) {
  // Do not follow an alias when exercising the cache's strict path checks.
  const root=fs.mkdtempSync(path.join(fs.realpathSync(path.join(os.homedir(),'.tmp')),'eco-fixture-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const candidate=path.join(root,'candidate'), sdk=path.join(root,'mise','installs','toolchain','test','bin');
  fs.mkdirSync(candidate); fs.mkdirSync(sdk,{recursive:true});
  const write=(at,values)=>{for(const [name,value] of Object.entries(values)) fs.writeFileSync(path.join(at,name),value);};
  write(candidate,{...files,'source.txt':'edited candidate'});
  const env={PATH:sdk,DALAN_TOOL_PATH:sdk};
  // Tests never resolve a machine-installed ecosystem executable or invoke a
  // tool. Give each inert fixture file a mode and let the real resolver bind it.
  const stat=fs.statSync;
  t.mock.method(fs,'statSync',(...args)=>{
    if(/^\/(?:usr\/)?bin\/(?:mvn|java|bundle|ruby|dotnet)$/.test(args[0])) throw Object.assign(new Error('fixture hides system executable'),{code:'ENOENT'});
    return stat(...args);
  });
  return {root,candidate,sdk,env,write};
}

for(const rule of protocols) test(rule.ecosystem+' setup publishes package bytes and the candidate check runs without a fallback download',async t=>{
  const f=fixture(t,rule.files), cacheDir=path.join(f.root,'prepared');
  for(const name of rule.commands.filter(n=>!n.startsWith('/'))) fs.writeFileSync(path.join(f.sdk,name),'inert fixture '+name,{mode:0o755});
  const detected=defaultOwnerCheck(f.candidate);
  assert.equal(detected.ecosystem,rule.ecosystem);
  const {spec}=planEnable({repo:'test/fixture',dir:f.candidate},()=>detected);
  const commands=[spec.setup.argv[0],spec.argv[0]], toolchain=resolveToolchain(commands,{env:f.env});
  assert.deepEqual(toolchain.missing,[]);
  assert.deepEqual(toolchain.identity.map(item=>item.name),rule.commands);
  const install=fs.realpathSync(path.dirname(f.sdk)); // The hosted HOME may be a symlink.
  assert.ok(toolchain.binds.some(bind=>bind.host===install&&bind.dest===install));
  const exists=fs.existsSync;
  // Only the fake run callback is used. Do not require or launch pasta/ip;
  // their availability check is independently covered against missing names.
  t.mock.method(fs,'existsSync',name=>/^\/(?:usr\/)?s?bin\/(?:pasta|ip)$/.test(name)||exists(name));
  let setups=0;
  const options={dir:f.candidate,setup:spec.setup,toolchain,repo:'test/fixture',cacheDir,
    read:name=>rule.files[name]===undefined?null:Buffer.from(rule.files[name]),
    exportBase:dest=>f.write(dest,rule.files),
    run:async ({dir,phases,setupCache})=>{
      assert.equal(phases.length,1);
      assert.equal(phases[0].name,'setup');
      assert.deepEqual(phases[0].argv,rule.setup);
      assert.equal(fs.readFileSync(path.join(dir,'source.txt'),'utf8'),'base');
      const packages=path.join(setupCache,rule.location);
      fs.mkdirSync(packages);
      fs.writeFileSync(path.join(packages,'fixture-package'),'fixture exact package');
      if(rule.ecosystem==='dotnet'){
        const obj=path.join(dir,'obj');
        fs.mkdirSync(obj);
        fs.writeFileSync(path.join(obj,'project.assets.json'),'base metadata must not escape');
      }
      setups++;
      return {phases:[{name:'setup',exit:{code:0}}]};
    }};
  const {treePath,state}=await preparePreparedEnv(options);
  assert.equal(state,'prepared');
  const {treePath:reused,state:reuse}=await preparePreparedEnv(options);
  assert.equal(reuse,'reused');
  assert.equal(reused,treePath);
  assert.equal(setups,1);
  assert.equal(resolvePreparedEnv(f.candidate,spec.setup,toolchain,options).treePath,treePath);
  assert.equal(resolvePreparedEnv(f.candidate,spec.setup,toolchain,{...options,read:()=>Buffer.from('changed pinned input')}),null);
  // Model the existing copy-on-write view without mounting or starting a
  // sandbox. The tiny adapters have no command runner or network function.
  const overlay=path.join(f.root,'overlay');
  fs.cpSync(treePath,overlay,{recursive:true});
  const packageFile=path.join(overlay,rule.location,'fixture-package');
  const readPackage=()=>fs.readFileSync(packageFile,'utf8');
  assert.equal(readPackage(),'fixture exact package');
  const obj=path.join(f.candidate,'obj'), assets=path.join(obj,'project.assets.json');
  assert.equal(fs.existsSync(assets),false);
  if(rule.check) assert.deepEqual(spec.argv,rule.check);
  else {
    const [sh,flag,script,label,project]=spec.argv;
    assert.deepEqual([sh,flag,label,project],['/usr/bin/sh','-c','dalan-dotnet-check','./App.csproj']);
    assert.match(script,/^dotnet restore "\$1" --locked-mode --source \/cache\/nuget -p:NuGetAudit=false && dotnet test "\$1" --no-restore$/);
    fs.mkdirSync(obj);
    fs.writeFileSync(assets,readPackage());
    assert.equal(fs.readFileSync(assets,'utf8'),'fixture exact package');
    assert.equal(fs.existsSync(path.join(treePath,'obj')),false);
  }
  assert.equal(fs.readFileSync(path.join(f.candidate,'source.txt'),'utf8'),'edited candidate');
  fs.unlinkSync(packageFile);
  assert.throws(readPackage,{code:'ENOENT'});
  assert.equal(fs.readFileSync(path.join(treePath,rule.location,'fixture-package'),'utf8'),'fixture exact package');
});

test('a missing executable is named exactly and an isolated SDK launcher is typed unsupported',t=>{
  const f=fixture(t,{});
  const missing=resolveToolchain(['mvn'],{env:f.env});
  assert.deepEqual(missing.missing,['mvn','java']);
  assert.match(toolchainMissingError(missing.missing).message,/^toolchain_missing: mvn, java not found/);
  const isolated=path.join(f.root,'bin');fs.mkdirSync(isolated);
  fs.writeFileSync(path.join(isolated,'dotnet'),'inert isolated SDK launcher',{mode:0o755});
  const invalid=resolveToolchain(['dotnet'],{env:{PATH:isolated}});
  assert.deepEqual(invalid.unsupported,['dotnet']);
  assert.deepEqual(invalid.binds,[]);
  assert.match(resolver.toolchainLayoutError(invalid.unsupported).message,/^toolchain_unsupported_layout: dotnet found outside/);
});

test('unsupported .NET layouts give an owner a typed refusal instead of a misleading offline recipe',t=>{
  const f=fixture(t,{'App.sln':'fixture','App.csproj':'<Project/>'});
  const check=()=>planEnable({repo:'test/fixture',dir:f.candidate});
  assert.throws(check,{code:'unsupported_check_layout'});
  fs.unlinkSync(path.join(f.candidate,'App.sln'));
  assert.throws(check,{code:'unsupported_check_layout'});
  f.write(f.candidate,{'App.csproj':'<Project><ProjectReference Include="Other.csproj"/></Project>','packages.lock.json':'{}'});
  assert.throws(check,{code:'unsupported_check_layout'});
});
