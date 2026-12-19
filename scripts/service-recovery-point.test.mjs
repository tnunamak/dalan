import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store,SUPPORTED_SCHEMA_VERSION as supported} from '../src/store.mjs';
import {backupDatabase,listCopies,restoreDatabase} from '../src/db-backup.mjs';
import {openSealed,readOwnerKey,readSealedHeader,sealFile,snapshotKey} from '../src/upgrade-snapshot.mjs';
import {createRecoveryPointGate,verifyServiceRecoveryPoint} from '../src/service-recovery-point.mjs';

function setup(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-recovery-point-'));
  const data=path.join(home,'.local/share/dot-bridge'),configRoot=path.join(home,'.config/dot-bridge');
  const dbFile=path.join(data,'bridge.db'),witnessRoot=path.join(home,'witness');
  for(const d of [data,configRoot])fs.mkdirSync(d,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(configRoot,'service-install.json'),'{"fixture":true}',{mode:0o600});
  const store=new Store(dbFile);store.db.close();
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  return {home,data,dbFile,configRoot,witnessRoot,supported};
}

test('startup replaces the manifest-less recovery gap and reuses the verified point on restart',async t=>{
  const h=setup(t);
  // Construct the manifest-less release format while keeping a genuine
  // matching witness and encrypted Store. This is disposable fixture data.
  const source=backupDatabase(h.dbFile,h).path,plain=path.join(h.home,'plain.db');
  const key=snapshotKey(readOwnerKey(h.dbFile));
  const {config_manifest_version,config_generation,backup_scope,...old}=openSealed(source,key,plain);
  assert.equal(config_manifest_version,3);
  fs.unlinkSync(source);
  sealFile(plain,source,key,old); key.fill(0);
  assert.equal(restoreDatabase(h.dbFile,source,h).witness.code,'restore_config_unverified');
  let finalConfig=false;const timers=[];
  const first=createRecoveryPointGate(h,{required:true,canCheck:()=>finalConfig,schedule:(fn,ms)=>timers.push({fn,ms})});
  assert.throws(()=>first.assertOpen(),{code:'recovery_point_unverified'});
  await first.attempt();
  assert.equal(listCopies(h.dbFile,supported).length,1,'never back up a transient update configuration');
  assert.equal(timers[0].ms,250);
  finalConfig=true;timers.shift().fn();await first.attempt();
  assert.equal(first.status().state,'verified');
  assert.doesNotThrow(()=>first.assertOpen());
  const copies=listCopies(h.dbFile,supported);
  assert.equal(copies.length,2);
  const created=copies.find(copy=>copy.path!==source);
  assert.equal(readSealedHeader(created.path).header.config_manifest_version,3);
  assert.equal(restoreDatabase(h.dbFile,created.path,h).witness.ok,true);
  const again=createRecoveryPointGate(h,{required:true,canCheck:()=>true,
    check:()=>verifyServiceRecoveryPoint(h,{backup:()=>assert.fail('a qualifying copy must be reused')})});
  await again.attempt();
  assert.equal(again.status().state,'verified');
  assert.equal(again.status().backup,path.basename(created.path));
  assert.equal(listCopies(h.dbFile,supported).length,2);
});

test('failed backup holds only the admission callback and retries on a bounded schedule',async t=>{
  const h=setup(t), timers=[];
  const gate=createRecoveryPointGate(h,{required:true,canCheck:()=>true,schedule:(fn,ms)=>timers.push({fn,ms}),
    check:()=>verifyServiceRecoveryPoint(h,{backup:()=>{throw new Error('fixture disk unavailable');}})});
  await gate.attempt();
  assert.throws(()=>gate.assertOpen(),{code:'recovery_point_unverified'});
  assert.equal(gate.problem().request_certainty,'declined');
  assert.match(gate.status().message,/dalan backup/);
  assert.equal(timers[0].ms,15000);
  timers.shift().fn();await gate.attempt();
  assert.equal(timers[0].ms,30000);
  assert.equal(listCopies(h.dbFile,supported).length,0);
  const existing=new Store(h.dbFile);
  try { assert.equal(existing.db.prepare('PRAGMA user_version').get().user_version,supported); }
  finally { existing.db.close(); }
});

test('a proof that races a configuration change never opens admission',async t=>{
  const h=setup(t),timers=[];
  const gate=createRecoveryPointGate(h,{required:true,canCheck:()=>true,schedule:(fn,ms)=>timers.push({fn,ms}),
    check:()=>{const proof=verifyServiceRecoveryPoint(h);fs.writeFileSync(path.join(h.configRoot,'limits.json'),'{}');return proof;}});
  await gate.attempt();
  assert.equal(gate.status().state,'held');
  assert.equal(timers[0].ms,15000);
});
