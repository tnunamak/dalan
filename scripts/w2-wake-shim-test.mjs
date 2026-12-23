import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {wakeIsOn,wakeShimPreflight} from '../src/w2-wake-shim-preflight.mjs';
import {MASTER_ROUTE} from '../src/w2-wake-service.mjs';
import {defaultPath} from '../src/paths.mjs';
import {DatabaseSync} from 'node:sqlite';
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
  const prints=[],pages=[];
  const args={home,releaseShim:SHIM,releaseLogic:logic,installedShim,allowlistPath,
    print:line=>prints.push(line),page:note=>pages.push(note),isOn:()=>true};
  const writeAllowlist=(target=logic,hashes=[sha256(fs.readFileSync(logic))])=>
    fs.writeFileSync(allowlistPath,JSON.stringify({interface:1,logic:target,sha256:hashes}),{mode:0o644});
  const lstat=fs.lstatSync;
  t.mock.method(fs,'lstatSync',(file,...rest)=>{
    const real=lstat(file,...rest);
    if(file===allowlistPath) Object.defineProperty(real,'uid',{value:0});
    return real;
  });
  return {logic,installedShim,allowlistPath,args,prints,pages,writeAllowlist};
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

test('changed shim stages both installs once per pending identity',t=>{
  const f=fixture(t);
  fs.writeFileSync(f.installedShim,'// old shim\n');
  const first=wakeShimPreflight(f.args);
  assert.equal(first.status,'differs');
  assert.equal(first.paged,true);
  assert.match(first.sudo_command,/^sudo install .* && sudo install /);
  assert.equal(f.pages[0].sudo_command,first.sudo_command);
  assert.deepEqual(JSON.parse(fs.readFileSync(first.staged_allowlist,'utf8')).sha256,[sha256(fs.readFileSync(f.logic))]);
  assert.equal(wakeShimPreflight(f.args).paged,false);
  assert.equal(f.pages.length,1);
});

test('matching shim still stages an allowlist for missing, moved, or changed logic and surfaces one owner step',t=>{
  const f=fixture(t);
  fs.copyFileSync(SHIM,f.installedShim);
  const missing=wakeShimPreflight(f.args);
  assert.equal(missing.status,'allowlist_update_required');
  assert.match(missing.sudo_command,/^sudo install /);
  assert.ok(!missing.sudo_command.includes('&&'));
  assert.ok(f.prints[0].includes(missing.sudo_command));
  assert.equal(f.pages.length,1);
  f.writeAllowlist(path.join(path.dirname(f.logic),'old-logic.mjs'));
  assert.equal(wakeShimPreflight(f.args).status,'allowlist_update_required');
  assert.equal(f.pages.length,1);
  f.writeAllowlist();
  assert.equal(wakeShimPreflight(f.args).status,'match');
  fs.writeFileSync(f.logic,'// new inert release bytes\n');
  const fresh=wakeShimPreflight(f.args);
  assert.equal(fresh.status,'allowlist_update_required');
  assert.equal(f.pages.length,2);
  assert.notEqual(fresh.staged_allowlist,missing.staged_allowlist);
  assert.notDeepEqual(JSON.parse(fs.readFileSync(fresh.staged_allowlist)),JSON.parse(fs.readFileSync(missing.staged_allowlist)));
  f.writeAllowlist();
  assert.equal(wakeShimPreflight(f.args).status,'match');
});

test('an update asks for no administrator command while waking a session is off',t=>{
  const f=fixture(t);
  fs.writeFileSync(f.installedShim,'// old shim\n');
  const {isOn,...args}=f.args;
  const file=defaultPath(f.args.home,'.local/share/dot-bridge/bridge.db');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const db=new DatabaseSync(file);
  db.exec("CREATE TABLE w2_bindings(kind TEXT,route TEXT,enabled INTEGER)");
  db.prepare("INSERT INTO w2_bindings VALUES('continue',?,0),('continue','t3:thread',1)").run(MASTER_ROUTE);
  assert.deepEqual(wakeShimPreflight(args),{status:'wake_off'});
  assert.deepEqual([f.prints,f.pages],[[],[]]);
  assert.deepEqual(fs.readdirSync(f.args.home).filter(name=>name.startsWith('wake-')),[]);
  db.prepare('UPDATE w2_bindings SET enabled=1').run(); db.close();
  assert.equal(wakeShimPreflight(args).status,'differs');
  fs.rmSync(file); // a switch that cannot be read never hides the step
  assert.equal(wakeIsOn(f.args.home),true);
});

test('an unavailable page cannot hide the owner install step',t=>{
  const f=fixture(t);
  fs.copyFileSync(SHIM,f.installedShim);
  const r=wakeShimPreflight({...f.args,page:()=>{throw new Error('fixture page failed');}});
  assert.equal(r.status,'allowlist_update_required');
  assert.equal(r.page_failed,true);
  assert.ok(f.prints[0].includes(r.sudo_command));
  assert.ok(fs.existsSync(r.staged_allowlist));
});
