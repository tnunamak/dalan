import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot=fileURLToPath(new URL('..',import.meta.url));
const preload=fileURLToPath(new URL('../src/test-support/fixture-consumer-preload.mjs',import.meta.url));
const helper=new URL('../src/test-support/fixture-host-unit.mjs',import.meta.url).href;
const lent=new URL('../src/lent-run.mjs',import.meta.url).href;
const gitKeys=['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_COMMON_DIR','GIT_PREFIX'];
const cleanEnv=() => {
  const env={...process.env};
  for(const key of [...gitKeys,'NODE_OPTIONS','DALAN_HOST_CHECK_UNIT_SUFFIX','NODE_ENV']) delete env[key];
  for(const key of Object.keys(env)) if(/^GIT_CONFIG_(COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/.test(key)) delete env[key];
  return env;
};
function run(bin,args,opts) {
  const r=spawnSync(bin,args,{encoding:'utf8',...opts});
  assert.equal(r.status,0,r.stderr||String(r.error));
  return r.stdout.trim();
}
test('fixture preload uses the working directory Git and a disposable identity and global config',t=>{
  const root=mkdtempSync(join(tmpdir(),'dalan-verify-fixture-git-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const real=join(root,'test-worktree'), other=join(root,'other-worktree'), global=join(root,'caller-global');
  mkdirSync(real);mkdirSync(other);writeFileSync(global,'# caller config remains untouched\n');
  const env={...cleanEnv(),GIT_CONFIG_GLOBAL:global};
  for(const cwd of [real,other])run('git',['init','-q'],{cwd,env});
  const got=JSON.parse(run(process.execPath,['--import='+preload,'--input-type=module','-e',`
    import {execFileSync} from 'node:child_process';
    const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
    const actual=git('rev-parse','--absolute-git-dir');
    git('config','--global','user.name','Disposable Global');
    const get=key=>{try{return git('config','--get',key);}catch{return null;}};
    console.log(JSON.stringify({actual,name:git('config','--global','user.name'),author:git('var','GIT_AUTHOR_IDENT'),leak:get('fixture.leak'),param:get('fixture.param'),env:Object.keys(process.env)}));
  `],{cwd:real,env:{...env,GIT_DIR:join(other,'.git'),GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'fixture.leak',GIT_CONFIG_VALUE_0:'caller',GIT_CONFIG_PARAMETERS:"'fixture.param=caller'"}}));
  assert.equal(got.actual,realpathSync(join(real,'.git')));
  assert.equal(got.name,'Disposable Global');
  assert.match(got.author,/^Dalan Fixture <dalan-fixture@example\.invalid>/);
  assert.ok(!gitKeys.some(key=>got.env.includes(key)));
  assert.equal(got.leak,null,'caller GIT_CONFIG_COUNT/KEY_0/VALUE_0 must not leak into fixture git');
  assert.equal(got.param,null,'caller GIT_CONFIG_PARAMETERS must not leak into fixture git');
  assert.ok(!got.env.some(key=>/^GIT_CONFIG_(COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/.test(key)));
  assert.equal(readFileSync(global,'utf8'),'# caller config remains untouched\n');
});
test('two fresh fixture processes export distinct unit names, while a supplied suite suffix wins',()=>{
  const source=`
    import assert from 'node:assert/strict';
    import {ensureFixtureHostUnitSuffix} from ${JSON.stringify(helper)};
    import {createSystemd} from ${JSON.stringify(lent)};
    const a=ensureFixtureHostUnitSuffix();
    assert.equal(ensureFixtureHostUnitSuffix(),a);
    assert.equal(process.env.DALAN_HOST_CHECK_UNIT_SUFFIX,a);
    console.log(createSystemd().unitName('same-fixture-id'));
  `;
  const name=env=>run(process.execPath,['--input-type=module','-e',source],{cwd:repoRoot,env});
  const a=name(cleanEnv()),b=name(cleanEnv());
  assert.match(a,/^dalan-run-fixture-[\da-f-]+-same-fixture-id\.service$/);
  assert.notEqual(a,b);
  assert.equal(name({...cleanEnv(),DALAN_HOST_CHECK_UNIT_SUFFIX:'suite-a'}),'dalan-run-suite-a-same-fixture-id.service');
});
