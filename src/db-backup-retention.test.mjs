import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store,SUPPORTED_SCHEMA_VERSION} from './store.mjs';
import {backupDatabase,listCopies} from './db-backup.mjs';
import {dbBackupCommand} from './db-backup-cli.mjs';
import {backupBeforeMigration} from './pre-migration-backup.mjs';
import {snapshotKey} from './upgrade-snapshot.mjs';
import {backupKeep,makeManagedBackup,managedUpdatePreCopies,retainVerifiedUpdateBackup} from './db-backup-retention.mjs';

const commit={phase:'committed',healthVerified:true,restartVerified:true};
const oldTime=Date.UTC(2024,4,5,12,0,0);
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-owned-copies-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'bridge.db'),witnessRoot=path.join(root,'witness');
  const store=new Store(file);
  const key=fs.readFileSync(path.join(file+'.secrets','storage.key'));
  store.db.close();
  const pre=now=>{
    const db=new DatabaseSync(file);
    try{return backupBeforeMigration(db,file,SUPPORTED_SCHEMA_VERSION,{now,key:snapshotKey(key),witnessRoot,managedUpdate:true});}
    finally{db.close();}
  };
  return {root,file,witnessRoot,pre};
}
test('a verified second update keeps its witnessed post-copy and new pre-copy, leaving unknown lookalikes alone',t=>{
  const f=fixture(t),{root,file,witnessRoot,pre}=f;
  const original=managedUpdatePreCopies(file),firstPre=pre(oldTime);
  const first=retainVerifiedUpdateBackup(file,{commit,earlierPre:original,witnessRoot});
  assert.equal(first.kept.length,2);
  assert.ok(first.kept.includes(firstPre));
  const boundary=managedUpdatePreCopies(file),nextPre=pre(oldTime+1000);
  const fake=path.join(root,'bridge.db.update-backup-20200101T000000Z.bak');
  const arbitrary=path.join(root,'bridge.db.notes.bak');
  const symlink=path.join(root,'bridge.db.update-pre-v88-20200101T000000Z.bak');
  const hardlink=path.join(root,'bridge.db.update-backup-20200101T000001Z.bak');
  fs.writeFileSync(fake,'lookalike',{mode:0o600});
  fs.writeFileSync(arbitrary,'never touched',{mode:0o600});
  fs.symlinkSync(arbitrary,symlink);
  fs.linkSync(arbitrary,hardlink);
  const legacy=backupDatabase(file,{out:path.join(root,'bridge.db.backup-20200101T000003Z.bak'),witnessRoot}).path;
  const bytes=first.kept.reduce((sum,name)=>sum+fs.statSync(name).size,0);
  const second=retainVerifiedUpdateBackup(file,{commit,earlierPre:boundary,witnessRoot});
  assert.equal(second.kept.length,2);
  assert.ok(second.kept.includes(nextPre));
  assert.equal(second.bytes_freed,bytes);
  assert.deepEqual(second.deleted.map(x=>x.path).sort(),first.kept.slice().sort());
  for(const keep of [...second.kept,fake,arbitrary,symlink,hardlink,legacy])assert.ok(fs.existsSync(keep),keep);
  assert.deepEqual(listCopies(file,SUPPORTED_SCHEMA_VERSION).filter(x=>x.openable&&x.path.includes('update-')).map(x=>x.path).sort(),second.kept.slice().sort());
});

test('an unverified, failed or incomplete update performs no backup write or deletion',t=>{
  const {root,file,pre,witnessRoot}=fixture(t);
  const earlierPre=managedUpdatePreCopies(file);
  pre(oldTime);
  const before=fs.readdirSync(root).sort();
  for(const state of [{phase:'switched',healthVerified:false,restartVerified:true},
    {phase:'commit_uncertain',healthVerified:true,restartVerified:true},
    {phase:'committed',healthVerified:true,restartVerified:false}]){
    assert.equal(retainVerifiedUpdateBackup(file,{commit:state,earlierPre,witnessRoot}),null);
    assert.deepEqual(fs.readdirSync(root).sort(),before);
  }
  assert.throws(()=>retainVerifiedUpdateBackup(file,{commit,earlierPre:null,witnessRoot}),/boundary/);
  assert.deepEqual(fs.readdirSync(root).sort(),before);
});

test('manual backup rotates default witnessed paths only, newest two by default and configurable',t=>{
  const {root,file,witnessRoot}=fixture(t);
  const custom=makeManagedBackup(file,{witnessRoot,out:path.join(root,'saved-by-user.bak')});
  const a=makeManagedBackup(file,{witnessRoot}),b=makeManagedBackup(file,{witnessRoot});
  const c=makeManagedBackup(file,{witnessRoot});
  assert.equal(c.backup_retention.deleted.length,1);
  assert.equal(c.backup_retention.deleted[0].path,a.path);
  assert.equal(c.backup_retention.bytes_freed,a.size);
  assert.ok(fs.existsSync(b.path));assert.ok(fs.existsSync(custom.path));
  const d=makeManagedBackup(file,{witnessRoot,keep:1});
  assert.deepEqual(d.backup_retention.deleted.map(x=>x.path).sort(),[b.path,c.path].sort());
  assert.ok(fs.existsSync(d.path));assert.ok(fs.existsSync(custom.path));
  assert.throws(()=>backupKeep('0'),/whole number/);
});

test('a verified update with no writable replacement copy leaves prior managed copies alone',t=>{
  const {root,file,pre,witnessRoot}=fixture(t);
  const earlierPre=managedUpdatePreCopies(file);
  pre(oldTime);
  const first=retainVerifiedUpdateBackup(file,{commit,earlierPre,witnessRoot});
  const other=managedUpdatePreCopies(file);
  fs.renameSync(path.join(file+'.secrets','storage.key'),path.join(root,'fixture-unavailable-key'));
  assert.throws(()=>retainVerifiedUpdateBackup(file,{commit,earlierPre:other,witnessRoot}),/owner_key_required/);
  for(const persisted of first.kept)assert.ok(fs.existsSync(persisted));
});

test('the public manual command rotates a newly written standard backup',t=>{
  const {root,file,witnessRoot}=fixture(t);
  const context={dbFile:file,bridgeHome:root,configRoot:null,json:true,witnessRoot};
  const a=dbBackupCommand('backup',[],context).result;
  const b=dbBackupCommand('backup',[],context).result;
  const c=dbBackupCommand('backup',[],context).result;
  assert.ok(!fs.existsSync(a.path),'the first written backup must no longer exist');
  assert.ok(fs.existsSync(b.path));assert.ok(fs.existsSync(c.path));
  assert.equal(c.backup_retention.bytes_freed,a.size);
});
