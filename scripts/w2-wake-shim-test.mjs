import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {allowlistFor,wakeShimPreflight} from '../src/w2-wake-shim-preflight.mjs';
import {ALLOWLIST_PATH,readAllowlist,verifiedLogic} from '../src/w2-wake-runner-shim.mjs';

const SHIM=fileURLToPath(new URL('../src/w2-wake-runner-shim.mjs',import.meta.url));
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'w2-shim-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const logic=path.join(root,'logic.mjs');
  fs.writeFileSync(logic,'// inert bytes for hash selection\n');
  const home=path.join(root,'home'), installedDir=path.join(root,'install');
  fs.mkdirSync(installedDir);
  const installedShim=path.join(installedDir,'w2-wake-runner.mjs');
  const allowlistPath=path.join(installedDir,'allowlist.json');
  const prints=[];
  const args={home,releaseShim:SHIM,releaseLogic:logic,installedShim,allowlistPath,
    print:line=>prints.push(line)};
  const writeAllowlist=(target=logic,hashes=[sha256(fs.readFileSync(logic))])=>
    fs.writeFileSync(allowlistPath,JSON.stringify({interface:1,logic:target,sha256:hashes}),{mode:0o644});
  const lstat=fs.lstatSync;
  t.mock.method(fs,'lstatSync',(file,...rest)=>{
    const real=lstat(file,...rest);
    if(file===allowlistPath) Object.defineProperty(real,'uid',{value:0});
    return real;
  });
  return {logic,installedShim,allowlistPath,args,prints,writeAllowlist};
}

test('compiled reader ignores environment path and expected ownership',t=>{
  const names=['DALAN_WAKE_SHIM_ALLOWLIST','DALAN_WAKE_SHIM_ALLOWLIST_OWNER_UID'];
  const old=names.map(name=>process.env[name]);
  t.after(()=>names.forEach((name,i)=>old[i]===undefined?delete process.env[name]:process.env[name]=old[i]));
  process.env[names[0]]='/fixture/unused.json';
  process.env[names[1]]='123';
  let uid=123;
  const calls=[];
  t.mock.method(fs,'lstatSync',file=>{
    calls.push(file);
    return {isFile:()=>true,isSymbolicLink:()=>false,uid,mode:0o644};
  });
  const bytes=Buffer.from('// inert bytes');
  const allowlist={interface:1,logic:'/fixture/logic.mjs',sha256:[sha256(bytes)]};
  t.mock.method(fs,'readFileSync',file=>file===ALLOWLIST_PATH?JSON.stringify(allowlist):bytes);
  assert.throws(()=>readAllowlist(),{message:'allowlist_not_root_written'});
  uid=0;
  assert.deepEqual(readAllowlist(),allowlist);
  assert.deepEqual(calls,[ALLOWLIST_PATH,ALLOWLIST_PATH]);
  assert.deepEqual(verifiedLogic(allowlist),{ok:true,bytes});
  assert.deepEqual(verifiedLogic({...allowlist,sha256:['0'.repeat(64)]}),{ok:false,reason:'logic_hash_not_allowlisted'});
});

test('changed shim stages both installs in one command',t=>{
  const f=fixture(t);
  fs.writeFileSync(f.installedShim,'// old shim\n');
  const first=wakeShimPreflight(f.args);
  assert.equal(first.status,'differs');
  assert.match(first.sudo_command,/^sudo install .* && sudo install /);
  assert.deepEqual(JSON.parse(fs.readFileSync(first.staged_allowlist,'utf8')).sha256,[sha256(fs.readFileSync(f.logic))]);
  assert.ok(f.prints[0].includes(first.sudo_command));
});

test('matching shim still stages an allowlist for missing, moved, or changed logic and surfaces one owner step',t=>{
  const f=fixture(t);
  fs.copyFileSync(SHIM,f.installedShim);
  const missing=wakeShimPreflight(f.args);
  assert.equal(missing.status,'allowlist_update_required');
  assert.match(missing.sudo_command,/^sudo install /);
  assert.ok(!missing.sudo_command.includes('&&'));
  assert.ok(f.prints[0].includes(missing.sudo_command));
  f.writeAllowlist(path.join(path.dirname(f.logic),'old-logic.mjs'));
  assert.equal(wakeShimPreflight(f.args).status,'allowlist_update_required');
  f.writeAllowlist();
  assert.equal(wakeShimPreflight(f.args).status,'match');
  fs.writeFileSync(f.logic,'// new inert release bytes\n');
  const fresh=wakeShimPreflight(f.args);
  assert.equal(fresh.status,'allowlist_update_required');
  assert.notEqual(fresh.staged_allowlist,missing.staged_allowlist);
  assert.notDeepEqual(JSON.parse(fs.readFileSync(fresh.staged_allowlist)),JSON.parse(fs.readFileSync(missing.staged_allowlist)));
  f.writeAllowlist();
  assert.equal(wakeShimPreflight(f.args).status,'match');
});

test('the list that root installs stays right when an update brings the same program',t=>{
  const f=fixture(t), service=path.join(path.dirname(f.logic),'service');
  fs.copyFileSync(SHIM,f.installedShim);
  const release=(version,bytes)=>{
    const root=path.join(service,'versions',version,'node_modules/@tnunamak/dalan'), logic=path.join(root,'src/w2-wake-runner.mjs');
    fs.mkdirSync(path.dirname(logic),{recursive:true}); fs.writeFileSync(logic,bytes);
    fs.rmSync(path.join(service,'current'),{force:true}); fs.symlinkSync(root,path.join(service,'current'));
    return logic;
  };
  const check=logic=>wakeShimPreflight({...f.args,releaseLogic:logic});
  const asked=check(release('1.0.0','// one\n'));
  assert.equal(asked.status,'allowlist_update_required');
  fs.copyFileSync(asked.staged_allowlist,f.allowlistPath);
  const next=release('1.0.1','// one\n');
  assert.equal(check(next).status,'match');
  assert.equal(f.prints.length,1);
  assert.equal(verifiedLogic(allowlistFor(next)).ok,true,'the shim reads the program through the link');
  const changed=release('1.0.2','// two\n');
  assert.deepEqual(verifiedLogic(JSON.parse(fs.readFileSync(f.allowlistPath,'utf8'))),{ok:false,reason:'logic_hash_not_allowlisted'});
  assert.equal(check(changed).status,'allowlist_update_required');
});

// A changed byte in either file makes each owner who uses waking run an administrator command again. When that is meant, put the
// new hash here and say so in CHANGELOG.md.
test('the two programs behind the administrator command change only on purpose',()=>{
  const seen=Object.fromEntries(['w2-wake-runner-shim.mjs','w2-wake-runner.mjs'].map(name=>[name,sha256(fs.readFileSync(new URL(`../src/${name}`,import.meta.url)))]));
  assert.deepEqual(seen,{
    'w2-wake-runner-shim.mjs':'6ffeba29ce4f4cae1e5f17cf367f1de3bfbf794d86ee72c7769d7212da6c792e',
    'w2-wake-runner.mjs':'4b5dec6cbe179ed007e2c9a25d5209dbaee2f7107843d04fc9059b9e46c9e42c',
  });
});
