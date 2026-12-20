import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store, SUPPORTED_SCHEMA_VERSION as supported } from '../src/store.mjs';
import { backupDatabase, restoreDatabase } from '../src/db-backup.mjs';
import { verifyServiceRecoveryPoint, createRecoveryPointGate } from '../src/service-recovery-point.mjs';
import { latestWitness, homeIdOf } from '../src/restore-witness.mjs';
import { scratchDir } from '../src/test-support/scratch.mjs';

function home(t) {
  const root=scratchDir('dalan-recovery-motion-');
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const configRoot=path.join(root,'.config/dalan'), witnessRoot=path.join(root,'witness');
  const data=path.join(root,'.local/share/dalan');
  fs.mkdirSync(configRoot,{recursive:true,mode:0o700});
  fs.mkdirSync(data,{recursive:true,mode:0o700});
  const dbFile=path.join(data,'bridge.db');
  const store=new Store(dbFile,{allowDefaultHomeMigration:true,upgradeSnapshot:{configDir:configRoot}});
  store.db.close();
  return {dbFile,configRoot,witnessRoot,supported};
}
const privateFile=(file,bytes)=>fs.writeFileSync(file,bytes,{mode:0o600});
const preview=(h,file)=>restoreDatabase(h.dbFile,file,h);
const stagedPath=h=>path.join(path.dirname(h.dbFile),'.service-recovery-work','candidate');

test('running AS SQLite writes do not invalidate the exact config in a backup preview',t=>{
  const h=home(t);
  const file=path.join(h.configRoot,'as.sqlite');
  privateFile(file,'');
  const sql=new DatabaseSync(file);
  try {
    sql.exec('PRAGMA journal_mode=WAL; CREATE TABLE activity(x INTEGER); INSERT INTO activity VALUES (1)');
    const copy=backupDatabase(h.dbFile,h);
    sql.exec('INSERT INTO activity VALUES (2); PRAGMA wal_checkpoint(TRUNCATE)');
    assert.equal(preview(h,copy.path).witness.ok,true);
  } finally {sql.close();}
});

test('owner edits to policy or replacement credential still invalidate exact config',t=>{
  const h=home(t);
  const policy=path.join(h.configRoot,'workers.json');
  const credential=path.join(h.configRoot,'sample-owner-credential');
  privateFile(policy,'{}'); privateFile(credential,'original');
  let copy=backupDatabase(h.dbFile,h);
  privateFile(policy,'{"changed":true}');
  assert.equal(preview(h,copy.path).witness.code,'restore_config_unverified');
  copy=backupDatabase(h.dbFile,h);
  privateFile(credential+'.next','original');
  fs.renameSync(credential+'.next',credential);
  assert.equal(preview(h,copy.path).witness.code,'restore_config_unverified');
});

test('the gate opens on retry after a config race without dropping the witnessed copy',async t=>{
  const h=home(t), policy=path.join(h.configRoot,'workers.json');
  privateFile(policy,'{}');
  const retries=[];
  let old, fresh, calls=0;
  const gate=createRecoveryPointGate(h,{
    required:true,canCheck:()=>true,schedule:(fn,delay)=>retries.push({fn,delay}),
    check:()=>verifyServiceRecoveryPoint(h,{backup:(file,options)=>{
      const copy=backupDatabase(file,options);
      if(++calls===1){old=copy.path;privateFile(policy,'{ }');}
      else fresh=copy.path;
      return copy;
    }}),
  });
  await gate.attempt();
  assert.equal(gate.status().state,'held');
  assert.match(gate.problem().error,/configuration/i);
  assert.equal(retries.length,1);
  assert.ok(fs.existsSync(old),'the only witnessed point is still present during hold');
  const original=fs.readFileSync(old);
  retries[0].fn();
  await gate.attempt();
  assert.equal(gate.status().state,'verified');
  const retained=path.join(path.dirname(h.dbFile),path.basename(old));
  assert.deepEqual(fs.readFileSync(retained),original);
  assert.notEqual(path.basename(fresh),path.basename(old));
  assert.equal(latestWitness(h.witnessRoot,homeIdOf(h.dbFile)).copy,path.basename(fresh));
  assert.deepEqual(fs.readdirSync(stagedPath(h)),[]);
});

test('an unreadable witnessed candidate still holds and keeps the exact staged file',t=>{
  const h=home(t);
  let staged;
  assert.throws(()=>verifyServiceRecoveryPoint(h,{backup:(file,options)=>{
    const copy=backupDatabase(file,options); staged=copy.path;
    privateFile(staged,'unreadable fixture');
    return copy;
  }}),/kept/);
  assert.throws(()=>verifyServiceRecoveryPoint(h,{backup:()=>{
    assert.fail('do not make a replacement for an unreadable witnessed candidate');
  }}),/kept/);
  assert.equal(fs.readFileSync(staged,'utf8'),'unreadable fixture');
});
