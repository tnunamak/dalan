import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const entry = new URL('./private-startup-files.mjs',import.meta.url);
const privateFiles = fs.existsSync(entry) ? await import(entry) : {};
const ownerText='synthetic fixture owner credential';
const bridgeText='BRIDGE_PATH_SECRET='+'a'.repeat(64)+'\n';
const mode = file => fs.lstatSync(file).mode & 0o7777;
const base = t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'private-startup-fixture-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
};

test('startup credentials use bounded private records and never repair unsafe paths',t=>{
  assert.equal(typeof privateFiles.readStartupCredential,'function','startup must have a verified credential reader');
  const dir=base(t), file=path.join(dir,'env');
  fs.writeFileSync(file,bridgeText,{mode:0o644}); fs.chmodSync(file,0o644);
  assert.throws(()=>privateFiles.readStartupCredential(file,1024,()=>bridgeText),{code:'unsafe_startup_credential'});
  assert.equal(mode(file),0o644);
  fs.chmodSync(file,0o600);
  assert.equal(privateFiles.readStartupCredential(file,1024,()=>assert.fail('do not create')),bridgeText);
  const linked=path.join(dir,'linked');
  fs.linkSync(file,linked);
  assert.throws(()=>privateFiles.readStartupCredential(file,1024,()=>bridgeText),{code:'unsafe_startup_credential'});
  fs.unlinkSync(linked);
  fs.symlinkSync(file,linked);
  assert.throws(()=>privateFiles.readStartupCredential(linked,1024,()=>bridgeText),{code:'unsafe_startup_credential'});
  assert.throws(()=>privateFiles.readStartupCredential(file,8,()=>bridgeText),{code:'unsafe_startup_credential'});
  const created=path.join(dir,'operator.key');
  assert.equal(privateFiles.readStartupCredential(created,256,()=>ownerText),ownerText);
  assert.equal(mode(created),0o600);
});

test('startup refuses a nonprivate actual DB directory, retained DB or SQLite sidecar',t=>{
  assert.equal(typeof privateFiles.checkPrivateBridgeDb,'function','startup must have an explicit SQLite privacy gate');
  const dir=base(t), data=path.join(dir,'data'); fs.mkdirSync(data,{mode:0o700});
  fs.chmodSync(data,0o755);
  assert.throws(()=>privateFiles.checkPrivateBridgeDb(data),{code:'unsafe_bridge_storage'});
  fs.chmodSync(data,0o700);
  const alias=path.join(dir,'alias');fs.symlinkSync(data,alias);
  assert.throws(()=>privateFiles.checkPrivateBridgeDb(alias),{code:'unsafe_bridge_storage'});
  const db=privateFiles.checkPrivateBridgeDb(fs.realpathSync(alias),{create:true});
  assert.equal(db,path.join(data,'bridge.db'));
  assert.equal(mode(db),0o600);
  fs.writeFileSync(db,'inert existing bytes');
  assert.equal(privateFiles.checkPrivateBridgeDb(data,{create:true}),db);
  assert.equal(fs.readFileSync(db,'utf8'),'inert existing bytes');
  fs.chmodSync(db,0o644);
  assert.throws(()=>privateFiles.checkPrivateBridgeDb(data),{code:'unsafe_bridge_storage'});
  assert.equal(mode(db),0o644);
  fs.chmodSync(db,0o600);
  for (const suffix of ['-wal','-shm','-journal']) {
    const file=db+suffix;
    fs.writeFileSync(file,'fixture',{mode:0o644}); fs.chmodSync(file,0o644);
    assert.throws(()=>privateFiles.checkPrivateBridgeDb(data),{code:'unsafe_bridge_storage'});
    fs.chmodSync(file,0o600);
    assert.equal(privateFiles.checkPrivateBridgeDb(data),db);
    fs.unlinkSync(file); fs.symlinkSync(db,file);
    assert.throws(()=>privateFiles.checkPrivateBridgeDb(data),{code:'unsafe_bridge_storage'});
    fs.unlinkSync(file);
  }
  fs.unlinkSync(db);
  fs.writeFileSync(db+'-wal','fixture',{mode:0o600});
  assert.throws(()=>privateFiles.checkPrivateBridgeDb(data,{create:true}),{code:'unsafe_bridge_storage'});
  assert.equal(fs.existsSync(db),false);
});

test('a credential read holds on a pathname replacement during the descriptor read',t=>{
  const dir=base(t), file=path.join(dir,'env'), saved=path.join(dir,'inert-original');
  fs.writeFileSync(file,bridgeText,{mode:0o600});
  const original=fs.readSync;
  let swapped=false;
  fs.readSync=(fd,...args)=>{
    if(!swapped) {
      swapped=true;
      fs.renameSync(file,saved);
      fs.writeFileSync(file,bridgeText,{mode:0o600});
    }
    return original(fd,...args);
  };
  try {assert.throws(()=>privateFiles.readStartupCredential(file,1024,()=>bridgeText),{code:'unsafe_startup_credential'});}
  finally {fs.readSync=original;}
  assert.equal(swapped,true);
  assert.equal(mode(file),0o600);
  assert.equal(mode(saved),0o600);
});

test('fresh private files survive a restrictive caller umask, and SQLite inherits private sidecar modes', t=>{
  const dir=base(t), credential=path.join(dir,'operator.key');
  const prior=process.umask(0o777);
  let dbFile;
  try {
    assert.equal(privateFiles.readStartupCredential(credential,256,()=>ownerText),ownerText);
    dbFile=privateFiles.checkPrivateBridgeDb(dir,{create:true});
  } finally { process.umask(prior); }
  assert.equal(mode(credential),0o600);
  assert.equal(mode(dbFile),0o600);
  const db=new DatabaseSync(dbFile);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE fixture(id INTEGER); INSERT INTO fixture VALUES(1);');
    assert.equal(mode(dbFile+'-wal'),0o600);
    assert.equal(mode(dbFile+'-shm'),0o600);
  } finally {db.close();}
});

test('serving path validates retained storage before probing SQLite and prepares a private file before Store opens',()=>{
  const source=fs.readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  assert.match(source,/hasInstalledDatabase\(checkPrivateBridgeDb\(dataDir\)\)/);
  assert.match(source,/const bridgeDb=checkPrivateBridgeDb\(dataDir,\{create:true\}\);\s*\S[\s\S]*?new Store\(bridgeDb,/);
  assert.doesNotMatch(source,/chmodSync\((?:envPath|operatorFile),/);
});
