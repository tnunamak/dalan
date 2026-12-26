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
import {backupKeep,makeManagedBackup,retainVerifiedUpdateBackup} from './db-backup-retention.mjs';
import {archiveCommittedUpdateFallback,snapshotMarker} from './service-update.mjs';
import {pendingBackupMigration} from './service-update-gate.mjs';
import {historyState,issuerGeneration,homeIdOf,writeWitness} from "./restore-witness.mjs";

const commit={phase:'committed',healthVerified:true,restartVerified:true};
const oldTime=Date.UTC(2024,4,5,12,0,0);
const schema=SUPPORTED_SCHEMA_VERSION;
const migration=(id,changes=true)=>({update_id:id.repeat(32),schema_from:changes?schema-1:schema,schema_to:schema});
const useClock=(t,now=oldTime+10_000)=>{
  t.mock.timers.enable({apis:['Date'],now});
  t.after(()=>t.mock.timers.reset());
  return {
    tick:(ms=1000)=>{now+=ms;t.mock.timers.tick(ms);return now;},
    stamp:(copy,at=now)=>{const d=new Date(at);fs.utimesSync(copy,d,d);return copy;},
  };
};
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-owned-copies-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'bridge.db'),witnessRoot=path.join(root,'witness');
  const store=new Store(file);
  const key=fs.readFileSync(path.join(file+'.secrets','storage.key'));
  store.db.close();
  const pre=(now,plan)=>{
    const db=new DatabaseSync(file);
    try {
      db.exec('PRAGMA user_version='+plan.schema_from);
      const out=backupBeforeMigration(db,file,plan.schema_from,{now,key:snapshotKey(key),witnessRoot,managedUpdate:true,updateBackupId:plan.update_id});
      const d=new Date(now);fs.utimesSync(out,d,d);
      return out;
    } finally {db.exec('PRAGMA user_version='+schema);db.close();}
  };
  const configRoot=path.join(root,'config');
  fs.mkdirSync(configRoot,{mode:0o700});
  return {root,file,witnessRoot,configRoot,pre};
}

test('manual backup refuses the automatic recovery workspace before writing', t => {
  const {root,file,witnessRoot}=fixture(t);
  const internal=path.join(root,'.service-recovery-work','candidate');
  fs.mkdirSync(internal,{recursive:true,mode:0o700});
  const neighbor=path.join(root,'.service-recovery-work-archives');
  fs.mkdirSync(neighbor,{mode:0o700});
  const alias=path.join(root,'backup-folder');
  fs.symlinkSync(internal,alias,'dir');
  const before=fs.readdirSync(root).sort();
  for (const out of [path.join(internal,'archive.bak'),path.relative(process.cwd(),path.join(internal,'archive.bak')),path.join(alias,'archive.bak')]) {
    assert.throws(()=>makeManagedBackup(file,{out,witnessRoot}),{code:'backup_destination_reserved'});
    assert.throws(()=>dbBackupCommand('backup',['--out',out],{dbFile:file,bridgeHome:root,json:true}),{code:'backup_destination_reserved'});
  }
  assert.deepEqual(fs.readdirSync(root).sort(),before);
  assert.deepEqual(fs.readdirSync(internal),[]);
  assert.equal(makeManagedBackup(file,{out:path.join(neighbor,'archive.bak'),witnessRoot}).path,path.join(fs.realpathSync(neighbor),'archive.bak'));
});

test('a verified second update keeps its witnessed post-copy and new pre-copy, leaving unknown lookalikes alone',t=>{
  const f=fixture(t),{root,file,witnessRoot,configRoot,pre}=f,clock=useClock(t);
  const original=migration('a'),firstPre=pre(oldTime,original);
  const first=retainVerifiedUpdateBackup(file,{configRoot,commit,migration:original,witnessRoot});
  clock.stamp(first.kept[0]);
  assert.equal(first.kept.length,2);
  assert.ok(first.kept.includes(firstPre));
  const boundary=migration('b'),nextPre=pre(oldTime+1000,boundary);
  const fake=path.join(root,'bridge.db.update-backup-20200101T000000Z.bak');
  const arbitrary=path.join(root,'bridge.db.notes.bak');
  const symlink=path.join(root,'bridge.db.update-pre-v88-20200101T000000Z.bak');
  const hardlink=path.join(root,'bridge.db.update-backup-20200101T000001Z.bak');
  fs.writeFileSync(fake,'lookalike',{mode:0o600});
  fs.writeFileSync(arbitrary,'never touched',{mode:0o600});
  fs.symlinkSync(arbitrary,symlink);
  fs.linkSync(arbitrary,hardlink);
  clock.tick();
  const legacy=clock.stamp(backupDatabase(file,{out:path.join(root,'bridge.db.backup-20200101T000003Z.bak'),witnessRoot}).path);
  const bytes=first.kept.reduce((sum,name)=>sum+fs.statSync(name).size,0);
  clock.tick();
  const second=retainVerifiedUpdateBackup(file,{configRoot,commit,migration:boundary,witnessRoot});
  clock.stamp(second.kept[0]);
  assert.equal(second.kept.length,2);
  assert.ok(second.kept.includes(nextPre));
  assert.equal(second.bytes_freed,bytes);
  assert.deepEqual(second.deleted.map(x=>x.path).sort(),first.kept.slice().sort());
  for(const keep of [...second.kept,fake,arbitrary,symlink,hardlink,legacy])assert.ok(fs.existsSync(keep),keep);
  assert.deepEqual(listCopies(file,SUPPORTED_SCHEMA_VERSION).filter(x=>x.openable&&x.path.includes('update-')).map(x=>x.path).sort(),second.kept.slice().sort());
});

test('an unverified, failed or incomplete update performs no backup write or deletion',t=>{
  const {root,file,pre,witnessRoot}=fixture(t);
  const plan=migration('a');
  pre(oldTime,plan);
  const before=fs.readdirSync(root).sort();
  for(const state of [{phase:'switched',healthVerified:false,restartVerified:true},
    {phase:'commit_uncertain',healthVerified:true,restartVerified:true},
    {phase:'committed',healthVerified:true,restartVerified:false}]){
    assert.equal(retainVerifiedUpdateBackup(file,{commit:state,migration:plan,witnessRoot}),null);
    assert.deepEqual(fs.readdirSync(root).sort(),before);
  }
  assert.throws(()=>retainVerifiedUpdateBackup(file,{commit,migration:null,witnessRoot}),{code:'update_pre_backup_unverified'});
  assert.deepEqual(fs.readdirSync(root).sort(),before);
});

test('manual backup rotates default witnessed paths only, newest two by default and configurable',t=>{
  const {root,file,witnessRoot,configRoot}=fixture(t),clock=useClock(t);
  const custom=makeManagedBackup(file,{configRoot,witnessRoot,out:path.join(root,'saved-by-user.bak')});
  clock.stamp(custom.path);
  assert.equal(custom.backup_retention.kept_count,0,'a custom --out archive is not a kept rotating backup');
  assert.equal(custom.backup_retention.kept_bytes,0);
  // Partial, unrelated and unverified lookalike files are never counted as kept.
  fs.writeFileSync(path.join(root,'.bridge.db.backup-sealing-123-456'),'partial',{mode:0o600});
  fs.writeFileSync(path.join(root,'bridge.db.notes.bak'),'unrelated',{mode:0o600});
  fs.writeFileSync(path.join(root,'bridge.db.backup-20200101T000000Z.bak'),'lookalike',{mode:0o600});
  clock.tick();
  const a=makeManagedBackup(file,{configRoot,witnessRoot});clock.stamp(a.path);
  clock.tick();
  const b=makeManagedBackup(file,{configRoot,witnessRoot});clock.stamp(b.path);
  assert.equal(a.backup_retention.kept_count,1);
  assert.equal(a.backup_retention.kept_bytes,a.size);
  assert.equal(b.backup_retention.kept_count,2);
  assert.equal(b.backup_retention.kept_bytes,a.size+b.size);
  clock.tick();
  const c=makeManagedBackup(file,{configRoot,witnessRoot});clock.stamp(c.path);
  assert.equal(c.backup_retention.kept_count,2,'rotation keeps the newest two');
  assert.equal(c.backup_retention.kept_bytes,b.size+c.size);
  assert.equal(c.backup_retention.deleted.length,1);
  assert.equal(c.backup_retention.deleted[0].path,a.path);
  assert.equal(c.backup_retention.bytes_freed,a.size);
  assert.ok(fs.existsSync(b.path));assert.ok(fs.existsSync(custom.path));
  clock.tick();
  const d=makeManagedBackup(file,{configRoot,witnessRoot,keep:1});clock.stamp(d.path);
  assert.equal(d.backup_retention.kept_count,1);
  assert.equal(d.backup_retention.kept_bytes,d.size);
  assert.deepEqual(d.backup_retention.deleted.map(x=>x.path).sort(),[b.path,c.path].sort());
  assert.ok(fs.existsSync(d.path));assert.ok(fs.existsSync(custom.path));
  assert.throws(()=>backupKeep('0'),/whole number/);
});

test('a verified update with no writable replacement copy leaves prior managed copies alone',t=>{
  const {root,file,pre,witnessRoot}=fixture(t),clock=useClock(t);
  const plan=migration('a');
  pre(oldTime,plan);
  const first=retainVerifiedUpdateBackup(file,{commit,migration:plan,witnessRoot});
  clock.stamp(first.kept[0]);
  const other=migration('b',false);
  fs.renameSync(path.join(file+'.secrets','storage.key'),path.join(root,'fixture-unavailable-key'));
  clock.tick();
  assert.throws(()=>retainVerifiedUpdateBackup(file,{commit,migration:other,witnessRoot}),/owner_key_required/);
  for(const persisted of first.kept)assert.ok(fs.existsSync(persisted));
});

// A copy as the automatic check makes it, named after its own time.
const checkCopy=({root,file,witnessRoot,configRoot},time,marked=true)=>{
  const copy=backupDatabase(file,{configRoot,witnessRoot,now:time,managedCheck:marked,
    out:path.join(root,`bridge.db.backup-${new Date(time).toISOString().replace(/[-:]/g,'').replace(/\.\d+Z$/,'Z')}.bak`)}).path;
  const d=new Date(time);fs.utimesSync(copy,d,d);
  return copy;
};
test('the copies of an update and of the automatic check count too, and an update leaves a copy made by hand',t=>{
  const {root,file,witnessRoot,configRoot}=fixture(t),clock=useClock(t);
  const manual=keep=>{clock.tick();const copy=makeManagedBackup(file,{configRoot,witnessRoot,keep});clock.stamp(copy.path);return copy;};
  const checked=(time,marked)=>checkCopy({root,file,witnessRoot,configRoot},time,marked);
  const update=()=>{clock.tick();const res=retainVerifiedUpdateBackup(file,{configRoot,commit,migration:migration('a',false),witnessRoot});clock.stamp(res.kept[0]);return res;};
  const unmarked=checked(oldTime,false), first=checked(oldTime+1000), second=checked(oldTime+2000), byHand=manual(9).path;
  const after=update(), left=file=>fs.existsSync(file);
  assert.deepEqual(after.deleted.map(x=>x.path).sort(),[first,second]);
  assert.ok(left(byHand)&&left(after.kept[0])&&left(unmarked));
  const next=manual();
  assert.equal(next.backup_retention.kept_count,2);
  assert.equal(next.backup_retention.deleted.length,1);
  assert.ok(left(next.path)&&left(unmarked),'a copy without a mark is only named');
  assert.deepEqual(next.backup_retention.refusals.map(x=>x.path),[unmarked]);
});

test('an update leaves the newest copy from before it, so two stay in all',t=>{
  const f=fixture(t), {file,witnessRoot,configRoot}=f,clock=useClock(t);
  const [first,second,third]=[1,2,3].map(n=>checkCopy(f,oldTime+n*1000));
  const after=retainVerifiedUpdateBackup(file,{configRoot,commit,migration:migration('a',false),witnessRoot});
  clock.stamp(after.kept[0]);
  assert.deepEqual(after.deleted.map(x=>x.path).sort(),[first,second]);
  assert.ok(fs.existsSync(third)&&fs.existsSync(after.kept[0]));
});

test('the public manual command rotates a newly written standard backup',t=>{
  const {root,file,witnessRoot,configRoot}=fixture(t),clock=useClock(t);
  const context={dbFile:file,bridgeHome:root,configRoot,json:true,witnessRoot};
  const a=dbBackupCommand('backup',[],context).result;clock.stamp(a.path);
  clock.tick();
  const b=dbBackupCommand('backup',[],context).result;clock.stamp(b.path);
  clock.tick();
  const c=dbBackupCommand('backup',[],context).result;clock.stamp(c.path);
  assert.ok(!fs.existsSync(a.path),'the first written backup must no longer exist');
  assert.ok(fs.existsSync(b.path));assert.ok(fs.existsSync(c.path));
  assert.equal(c.backup_retention.bytes_freed,a.size);
  assert.equal(c.backup_retention.kept_count,2);
  assert.equal(c.backup_retention.kept_bytes,b.size+c.size);
  clock.tick();
  const plain=dbBackupCommand('backup',[],{...context,json:false}).result;
  const written=plain.match(/^backup written: (.+)$/m)[1];
  clock.stamp(written);
  const total=fs.statSync(c.path).size+fs.statSync(written).size;
  assert.match(plain,new RegExp(`^verified rotating backups kept: 2 \\(total ${total} bytes `,'m'));
});

test('a migrating update without its own witnessed pre-copy cannot retire the last verified pair',t=>{
  const {file,pre,witnessRoot,configRoot}=fixture(t),clock=useClock(t);
  const firstPlan=migration('a'), own=pre(oldTime,firstPlan);
  const first=retainVerifiedUpdateBackup(file,{configRoot,commit,witnessRoot,migration:firstPlan});
  clock.stamp(first.kept[0]);
  const unrelatedPlan=migration('c'), unrelated=pre(oldTime+1000,unrelatedPlan);
  clock.tick();
  const existingPost=clock.stamp(backupDatabase(file,{witnessRoot,managedUpdate:true}).path);
  clock.tick();
  assert.throws(()=>retainVerifiedUpdateBackup(file,{configRoot,commit,witnessRoot,migration:migration('b')}),
    {code:'update_pre_backup_unverified'});
  assert.ok([...first.kept,own,unrelated,existingPost].every(name=>fs.existsSync(name)));
  clock.tick();
  const noMigration=retainVerifiedUpdateBackup(file,{configRoot,commit,witnessRoot,migration:migration('d',false)});
  clock.stamp(noMigration.kept[0]);
  assert.equal(noMigration.kept.length,1,'an explicit unchanged schema is not a missing migration');
  assert.ok(noMigration.deleted.some(row=>row.path===own));
});

test('retention keeps older manual and update backups when a new archive has no complete settings proof',t=>{
  const {file,witnessRoot}=fixture(t),clock=useClock(t);
  const old=makeManagedBackup(file,{witnessRoot,keep:1});clock.stamp(old.path);
  clock.tick();
  const fresh=makeManagedBackup(file,{witnessRoot,keep:1});clock.stamp(fresh.path);
  assert.deepEqual(fresh.backup_retention.deleted,[]);
  assert.match(fresh.backup_retention.warnings.join(' '),/Older backup copies were kept.*admission_snapshot_unverified/);
  assert.match(fresh.warnings.join(' '),/will not restore it in place/);
  assert.ok(fs.existsSync(old.path));

  clock.tick();
  const oldUpdate=retainVerifiedUpdateBackup(file,{commit,witnessRoot,migration:migration('e',false)});clock.stamp(oldUpdate.kept[0]);
  clock.tick();
  const midUpdate=retainVerifiedUpdateBackup(file,{commit,witnessRoot,migration:migration('1',false)});clock.stamp(midUpdate.kept[0]);
  clock.tick();
  const newUpdate=retainVerifiedUpdateBackup(file,{commit,witnessRoot,migration:migration('f',false)});clock.stamp(newUpdate.kept[0]);
  assert.deepEqual(newUpdate.deleted,[]);
  assert.match(newUpdate.warnings.join(' '),/Older backup copies were kept.*admission_snapshot_unverified/);
  assert.ok(fs.existsSync(oldUpdate.kept[0]));
});

test('a plain database copy that a killed check left behind is removed by the next backup that rotates',t=>{
  const {root,file,witnessRoot,configRoot}=fixture(t),clock=useClock(t);
  clock.stamp(makeManagedBackup(file,{configRoot,witnessRoot,keep:1}).path);
  const left=path.join(root,'.rotation-proof-Dummy9'), other=path.join(root,'.rotation-proof-kept-by-owner'), own=path.join(root,'.rotation-proof-Notes1'), file2=path.join(root,'.rotation-proof-AFile1');
  fs.mkdirSync(left,{mode:0o700});fs.mkdirSync(own,{mode:0o700});fs.writeFileSync(path.join(own,'notes.txt'),'the owner made this');fs.writeFileSync(file2,'and this');
  fs.mkdirSync(path.join(left,'.restore-stage-Dummy9'),{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(left,'.restore-stage-Dummy9','bridge.db'),'plain copy',{mode:0o600});
  fs.mkdirSync(other);
  const alike=path.join(root,'.rotation-proof-Alike1');fs.mkdirSync(path.join(alike,'.restore-stage-Mine99'),{recursive:true,mode:0o700});fs.writeFileSync(path.join(left,'.made-by-dalan-rotation-proof'),'');
  clock.tick();
  const next=makeManagedBackup(file,{configRoot,witnessRoot,keep:1});clock.stamp(next.path);
  assert.equal(next.backup_retention.deleted.length,1);
  assert.deepEqual(fs.readdirSync(root).filter(name=>name.startsWith('.rotation-proof-')),[file2,alike,own,other].map(name=>path.basename(name)),'only what the check itself made goes');
});

test('the committed transaction fallback moves aside without restoring or overwriting it',t=>{
  // The updater's archive helper expects the already resolved service home.
  // Hosted TMPDIR can itself be an alias.
  const root=fs.realpathSync(fixture(t).root);
  const active=path.join(root,'update-backup'), snapshot=path.join(active,'snapshot');
  fs.mkdirSync(snapshot,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(snapshot,'inert-fallback'),'saved data');
  // The archive step re-reads the closed update's journal and checks the sealed snapshot, so the fixture holds both in full.
  for(const name of ['.config','.local'])fs.mkdirSync(path.join(snapshot,name),{mode:0o700});
  fs.writeFileSync(path.join(snapshot,'.snapshot-complete.json'),JSON.stringify(snapshotMarker(snapshot,{'.config':true,'.local':true})));
  const file=path.join(root,'update-transaction.json'), plan=migration('a');
  const journal=phase=>JSON.stringify({home:root,phase,backup_migration:plan,snapshot,oldRepo:path.join(root,'old'),oldVersion:'0.0.1',
    unitFile:null,oldCatalogs:{},oldReceipt:{home:root,schema_version:1,unit:'fixture-unit',platform:'darwin'}});
  fs.writeFileSync(file,journal('switched'),{mode:0o600});
  assert.deepEqual(pendingBackupMigration(root),plan);
  fs.writeFileSync(file,journal('committed'));
  assert.equal(pendingBackupMigration(root),null);
  const kept=archiveCommittedUpdateFallback(root);
  assert.ok(!fs.existsSync(file),'active journal was retired only after the archive existed');
  fs.mkdirSync(active,{mode:0o700}); // A future updater can create its own directory.
  assert.equal(fs.readFileSync(path.join(kept,'update-backup','snapshot','inert-fallback'),'utf8'),'saved data');
  assert.equal(JSON.parse(fs.readFileSync(path.join(kept,'update-transaction.json'))).phase,'committed');
});

test('an aged-out backup checkpoint leaves the candidate untouched and reports its missing provenance',t=>{
  const {file,witnessRoot}=fixture(t),clock=useClock(t);
  const old=makeManagedBackup(file,{witnessRoot,keep:1000});clock.stamp(old.path);
  const state=historyState(file), issuer=issuerGeneration(null), home=homeIdOf(file);
  for(let i=0;i<200;i++)writeWitness(witnessRoot,home,{kind:'backup',state,issuer,copy:'owned-fixture-archive-'+i});
  clock.tick();
  const fresh=makeManagedBackup(file,{witnessRoot,keep:1});clock.stamp(fresh.path);
  assert.ok(fs.existsSync(old.path));
  assert.ok(fresh.backup_retention.refusals.some(row=>row.code==='managed_backup_provenance_unavailable'&&row.path===old.path));
});
