import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const checker=fileURLToPath(new URL('./check-release-keeps-main.mjs',import.meta.url));
function fixture(t) {
  const dir=mkdtempSync(path.join(tmpdir(),'release-keep-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const env={...process.env};
  for(const key of Object.keys(env))if(key.startsWith('GIT_'))delete env[key];
  Object.assign(env,{GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_ALLOW_PROTOCOL:''});
  const run=(file,args,extra={})=>spawnSync(file,args,{cwd:dir,env:{...env,...extra},encoding:'utf8'});
  const git=(...args)=>{
    const result=run('git',args);
    assert.equal(result.status,0,result.stderr);
    return result.stdout.trim();
  };
  const put=(name,value)=>{
    const loc=path.join(dir,name);mkdirSync(path.dirname(loc),{recursive:true});writeFileSync(loc,value);
  };
  const commit=message=>{git('add','-A');git('commit','-qm',message);return git('rev-parse','HEAD');};
  git('init','-q','-b','main');git('config','user.name','Release Fixture');git('config','user.email','fixture@example.invalid');
  put('src/worker.mjs','export const original = 1;\n');
  put('package.json','{"name":"release-fixture","version":"0.9.1","scripts":{"test":"node test.mjs"}}\n');
  put('package-lock.json','{"name":"release-fixture","version":"0.9.1","packages":{"":{"version":"0.9.1"}}}\n');
  const base=commit('base');
  return {base,dir,git,put,commit,check:(main='main',candidate=base)=>run(process.execPath,[checker,main,candidate])};
}

test('an older candidate passes the old ancestry check but cannot omit a substantive main commit', t=>{
  const f=fixture(t);
  f.put('src/worker.mjs','export const original = 2;\n');
  const missing=f.commit('worker fix');
  f.git('merge-base','--is-ancestor',f.base,'main');
  const result=f.check();
  assert.equal(result.status,1,result.stderr);
  assert.ok(result.stderr.includes(missing),'report the exact missing commit');
  assert.ok(result.stderr.includes('git merge --no-ff '+missing),'offer a local command, never run it');
  assert.equal(f.git('rev-parse','main'),missing);
  assert.equal(f.git('status','--porcelain'),'');
});

test('pure release notes and package version-only commits do not require integration',t=>{
  const f=fixture(t);
  f.put('CHANGELOG.md','Release notes only.\n');
  f.put('docs/releases/0.9.2-upgrade-notes.md','Notes.\n');
  f.put('package.json','{"name":"release-fixture","version":"0.9.2","scripts":{"test":"node test.mjs"}}\n');
  f.put('package-lock.json','{"name":"release-fixture","version":"0.9.2","packages":{"":{"version":"0.9.2"}}}\n');
  f.commit('version and change notes');
  const result=f.check();
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/release-only/i);
});

test('an identical cherry-pick on a diverged candidate satisfies the check',t=>{
  const f=fixture(t);
  f.put('src/worker.mjs','export const original = 2;\n');
  const main=f.commit('worker fix');
  f.git('switch','-qc','candidate',f.base);
  f.put('CHANGELOG.md','Candidate notes.\n');f.commit('candidate notes');
  f.git('cherry-pick',main);
  assert.notEqual(f.git('rev-parse','HEAD'),main);
  const result=f.check('main','candidate');
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/equivalent/i);
});

test('package dependency-like content and source-to-release renames are not exceptions',t=>{
  const f=fixture(t);
  f.put('package.json','{"name":"release-fixture","version":"0.9.2","scripts":{"test":"node something-else.mjs"}}\n');
  const mixed=f.commit('version and changed script');
  renameSync(path.join(f.dir,'src/worker.mjs'),path.join(f.dir,'CHANGELOG.md'));
  const rename=f.commit('move implementation into release path');
  const result=f.check();
  assert.equal(result.status,1,result.stderr);
  for(const missing of [mixed,rename])assert.ok(result.stderr.includes(missing));
});

test('whitespace changes are not accepted as an identical cherry-pick',t=>{
  const f=fixture(t);
  f.put('src/worker.mjs','export const original = 2;\n');
  const missing=f.commit('original patch');
  f.git('switch','-qc','candidate',f.base);
  f.put('src/worker.mjs','export const original =  2;\n');
  f.commit('different patch');
  const result=f.check('main','candidate');
  assert.equal(result.status,1,result.stderr);
  assert.ok(result.stderr.includes(missing));
});

test('an invalid local ref never yields a pass',t=>{
  const f=fixture(t);
  const result=f.check('main','missing-candidate');
  assert.equal(result.status,2);
  assert.match(result.stderr,/Cannot verify/);
});
