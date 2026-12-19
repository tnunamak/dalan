import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as binding from './service-home-binding.mjs';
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

function managedFixture(t) {
  const home=fs.realpathSync(base(t)), config=path.join(home,'.config/dalan'), data=path.join(home,'.local/share/dalan');
  for(const dir of [config,data])fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const keyFile=path.join(config,'operator.key'),receiptFile=path.join(config,'service-install.json'),key='b'.repeat(64);
  const receipt={schema_version:1,home,unit:'fixture',install_data_path:data};
  receipt.install_owner_sha256=binding.verifyManagedServiceOwner(home,config,key,receipt);
  fs.writeFileSync(keyFile,key+'\n',{mode:0o600});
  fs.writeFileSync(receiptFile,JSON.stringify(receipt),{mode:0o600});
  return {home,config,data,keyFile,receiptFile,key,receipt};
}
const held={code:'service_owner_binding_mismatch'};

test('managed startup refuses unsafe key and receipt permissions without repair',t=>{
  const f=managedFixture(t);
  const readKey=()=>binding.readServiceOperatorKey(f.config,{startup:true});
  const readReceipt=()=>binding.inspectManagedServiceStartup(f.home,f.config,f.data,{managedLaunch:true});
  assert.equal(readKey(),f.key);
  assert.deepEqual(readReceipt(),{data:f.data,receipt:f.receipt});
  for(const [file,read] of [[f.keyFile,readKey],[f.receiptFile,readReceipt]]) {
    fs.chmodSync(file,0o644);
    assert.throws(read,held);
    assert.equal(mode(file),0o644);
    fs.chmodSync(file,0o600);
  }
  fs.unlinkSync(f.keyFile);
  assert.throws(readKey,held);
  assert.equal(fs.existsSync(f.keyFile),false);
});

test('managed startup holds on replacement of either verified descriptor during reading',t=>{
  const f=managedFixture(t);
  for(const [file,read] of [[f.keyFile,()=>binding.readServiceOperatorKey(f.config,{startup:true})],
    [f.receiptFile,()=>binding.inspectManagedServiceStartup(f.home,f.config,f.data,{managedLaunch:true})]]) {
    const retained=file+'.original', bytes=fs.readFileSync(file), inode=fs.lstatSync(file).ino, original=fs.readSync;
    let swapped=false;
    fs.readSync=(fd,...args)=>{
      if(!swapped&&fs.fstatSync(fd).ino===inode) {
        swapped=true;
        fs.renameSync(file,retained);
        fs.writeFileSync(file,bytes,{mode:0o600});
      }
      return original(fd,...args);
    };
    try { assert.throws(read,held); } finally { fs.readSync=original; }
    assert.equal(swapped,true);
    assert.deepEqual(fs.readFileSync(file),bytes);
    assert.deepEqual(fs.readFileSync(retained),bytes);
  }
});

test('managed startup keeps canonical data aliases; its verified receipt is not reopened through compatibility mode',t=>{
  const f=managedFixture(t);
  const alias=path.join(f.home,'.local/share/dot-bridge');
  fs.symlinkSync(f.data,alias);
  const checked=binding.inspectManagedServiceStartup(f.home,f.config,alias,{managedLaunch:true});
  assert.deepEqual(checked,{data:f.data,receipt:f.receipt});
  assert.equal(binding.bindManagedServiceOwner(f.home,f.config,alias,binding.readServiceOperatorKey(f.config,{startup:true}),checked.receipt),f.receipt.install_owner_sha256);
  const source=fs.readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  assert.match(source,/readServiceOperatorKey\(configDir,\{startup:true\}\)/);
  assert.match(source,/bindManagedServiceOwner\([^\n]*\.\.\.inspected\.receipt/);
  assert.doesNotMatch(source,/readManagedInstallReceipt\(configDir,selectedDataDir\)/);
});

test('managed startup never creates absent records and refuses linked or oversized records',t=>{
  const f=managedFixture(t);
  const missing=path.join(f.home,'not-yet-created');
  assert.deepEqual(binding.inspectManagedServiceStartup(f.home,missing,f.data),{receipt:null,data:f.data});
  assert.throws(()=>binding.inspectManagedServiceStartup(f.home,missing,f.data,{managedLaunch:true}),held);
  assert.equal(fs.existsSync(missing),false);
  for(const [file,read,limit] of [[f.keyFile,()=>binding.readServiceOperatorKey(f.config,{startup:true}),256],
    [f.receiptFile,()=>binding.inspectManagedServiceStartup(f.home,f.config,f.data,{managedLaunch:true}),1024*1024]]) {
    const link=file+'.link';
    fs.linkSync(file,link);
    assert.throws(read,held);
    fs.unlinkSync(link);
    fs.renameSync(file,link);
    fs.symlinkSync(link,file);
    assert.throws(read,held);
    fs.unlinkSync(file);
    fs.writeFileSync(file,Buffer.alloc(limit+1,120),{mode:0o600});
    assert.throws(read,held);
    assert.equal(fs.statSync(file).size,limit+1);
  }
});

test('serving owner binding never repairs existing modes while explicit installer read still can',t=>{
  const f=managedFixture(t);
  const file=path.join(f.data,'service-owner-binding');
  const bind=()=>binding.bindManagedServiceOwner(f.home,f.config,f.data,f.key,f.receipt);
  assert.equal(fs.existsSync(file),false);
  assert.equal(bind(),f.receipt.install_owner_sha256,'the explicitly pinned first bind still creates');
  assert.equal(mode(file),0o600);
  const contents=fs.readFileSync(file,'utf8');
  fs.chmodSync(file,0o644);
  assert.throws(bind,held);
  assert.equal(mode(file),0o644);
  assert.equal(fs.readFileSync(file,'utf8'),contents);
  assert.equal(binding.readStoredServiceOwner(f.data),f.receipt.install_owner_sha256,'installer compatibility explicitly repairs');
  assert.equal(mode(file),0o600);
  assert.equal(bind(),f.receipt.install_owner_sha256);
});

test('serving owner binding applies the existing descriptor size fence without rewriting bytes',t=>{
  const f=managedFixture(t);
  const file=path.join(f.data,'service-owner-binding');
  const original=Buffer.alloc(129,120);
  fs.writeFileSync(file,original,{mode:0o600});
  assert.throws(()=>binding.bindManagedServiceOwner(f.home,f.config,f.data,f.key,f.receipt),held);
  assert.deepEqual(fs.readFileSync(file),original);
});

test('first serving owner binding publishes mode 0600 under a restrictive owner umask',t=>{
  const f=managedFixture(t);
  const file=path.join(f.data,'service-owner-binding');
  const bind=()=>binding.bindManagedServiceOwner(f.home,f.config,f.data,f.key,f.receipt);
  assert.equal(fs.existsSync(file),false);
  const previousMask=process.umask(0o200);
  try { assert.equal(bind(),f.receipt.install_owner_sha256); }
  finally { process.umask(previousMask); }
  assert.equal(mode(file),0o600);
  assert.equal(bind(),f.receipt.install_owner_sha256);
});
