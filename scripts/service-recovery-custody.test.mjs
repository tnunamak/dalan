import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { Store, SUPPORTED_SCHEMA_VERSION as schema } from '../src/store.mjs';
import { backupDatabase, restoreDatabase } from '../src/db-backup.mjs';
import { openSealed, readOwnerKey, sealFile, snapshotKey } from '../src/upgrade-snapshot.mjs';
import { revokeRoles } from '../src/service-roles.mjs';
import { uninstallService } from '../src/service.mjs';
import { requireRecoveryReadback, verifyRecoveryArtifacts, requireUpgradeCustody, recoveryConfigGeneration } from '../src/service-recovery-custody.mjs';
import { AsStore } from '../src/as-store.mjs';
import { snapshotSqlite } from '../src/as-snapshot.mjs';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';

function make(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-restore-custody-')));
  const data=path.join(home,'.local/share/dalan'),config=path.join(home,'.config/dalan'),artifacts=path.join(home,'.tmp/dalan/artifacts');
  const db=path.join(data,'bridge.db'),witnessRoot=path.join(home,'witness'),copy=path.join(home,'copy.bak');
  for(const dir of [data,config,artifacts])fs.mkdirSync(dir,{recursive:true,mode:0o700});
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  return {home,data,config,artifacts,db,witnessRoot,copy};
}
const privateFile=(file,data)=>fs.writeFileSync(file,data,{mode:0o600});
const plan=(h)=>restoreDatabase(h.db,h.copy,{supported:schema,configRoot:h.config,witnessRoot:h.witnessRoot});

test('maintenance custody classifies only finished, expired unfinished uploads as nonpublished',t=>{
  const h=make(t),s=new Store(h.db);
  const id='finished-upload-fixture';
  s.submit({schema_version:1,request_id:id,brief:'inert upload fixture',inputs:[],expected_output:'result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  const claim=s.claim(id,'dot','fixture-subject',60).claim_id;
  s.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
  s.db.prepare("UPDATE claims SET lease_deadline_at=? WHERE claim_id=?").run('2020-01-01T00:00:00Z',claim);
  const missing=path.join(h.artifacts,'art_unfinished_fixture');
  s.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES(?,?,?,?,?,?,?,0,?)")
    .run('art_unfinished_fixture',id,claim,'upload',missing,0,null,s.stamp());
  const policy={allowEndedUnfinished:true,at:Date.parse('2026-01-01T00:00:00Z')};
  assert.doesNotThrow(()=>verifyRecoveryArtifacts(h.db,h.db,policy));
  assert.throws(()=>verifyRecoveryArtifacts(h.db,h.db),{code:'restore_artifact_unverified'});
  s.db.prepare("UPDATE claims SET lease_deadline_at=? WHERE claim_id=?").run('2030-01-01T00:00:00Z',claim);
  assert.throws(()=>verifyRecoveryArtifacts(h.db,h.db,policy),{code:'restore_artifact_unverified'});
  s.db.prepare("UPDATE claims SET lease_deadline_at=? WHERE claim_id=?").run('2020-01-01T00:00:00Z',claim);
  s.db.prepare("UPDATE artifacts SET sealed=1,sha256=? WHERE id=?").run('a'.repeat(64),'art_unfinished_fixture');
  assert.throws(()=>verifyRecoveryArtifacts(h.db,h.db,policy),{code:'restore_artifact_unverified'});
  s.db.close();
});

test('a sealed database backup cannot borrow a different configuration or changed retained body',t=>{
  const h=make(t),s=new Store(h.db), bytes=Buffer.from('private inert fixture');
  const policy=path.join(h.config,'limits.json'),artifact=path.join(h.artifacts,'art_fixture_body');
  privateFile(policy,'{"worker_lane_capacity":2}');
  s.submit({schema_version:1,request_id:'fixture-body',brief:'inert fixture',inputs:[],expected_output:'result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  privateFile(artifact,bytes);
  s.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES('art_fixture_body','fixture-body','fixture-claim','text',?,?,?,1,?)")
    .run(artifact,bytes.length,createHash('sha256').update(bytes).digest('hex'),s.stamp());
  s.db.close();
  backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(plan(h).witness.ok,true);
  privateFile(policy,'{"worker_lane_capacity":3}');
  assert.equal(plan(h).witness.code,'restore_config_unverified');
  privateFile(policy,'{"worker_lane_capacity":2}');
  privateFile(artifact,Buffer.alloc(bytes.length,42));
  assert.equal(plan(h).witness.code,'restore_artifact_unverified');
  privateFile(artifact,bytes);
  assert.equal(plan(h).witness.ok,true,'exact retained bytes and configuration satisfy these checks');
});

test('requested revocation cannot create a missing authorization store',t=>{
  const h=make(t), file=path.join(h.config,'as.sqlite');
  assert.throws(()=>revokeRoles(h.config,['workers']),{code:'role_store_unverified'});
  assert.equal(fs.existsSync(file),false);
});

test('managed update does not treat a successful dry migration as full encrypted custody',t=>{
  const h=make(t);
  assert.equal(requireUpgradeCustody(h.db,undefined),null,'no Store is not proof of an installed home');
  const s=new Store(h.db);s.db.close();
  assert.equal(requireUpgradeCustody(h.db,{ok:true,schema_from:schema,schema_to:schema}),schema);
  assert.throws(()=>requireUpgradeCustody(h.db,{ok:true,schema_from:schema,schema_to:schema+1}),{code:'upgrade_custody_unverified'});
  for(const args of [null,{ok:true,schema_from:schema-1,schema_to:schema}])
    assert.throws(()=>requireUpgradeCustody(h.db,args),{code:'upgrade_inputs_unverified'});
});

test('deprovision preflight cannot discard a home without its verified owner-local readback material',t=>{
  const h=make(t);const s=new Store(h.db);s.db.close();
  assert.throws(()=>requireRecoveryReadback(h.data,h.config),{code:'owner_recovery_unverified'});
  privateFile(path.join(h.config,'operator.key'),'a'.repeat(64));
  assert.deepEqual(requireRecoveryReadback(h.data,h.config),{status:'owner_local_material_retained',continuity:'not_verified'});
  privateFile(h.db+'.secrets/storage.key',Buffer.alloc(32));
  assert.throws(()=>requireRecoveryReadback(h.data,h.config),{code:'owner_recovery_unverified'});
});


test('managed uninstall checks recovery before contacting the manager or a route', async t=>{
  const h=make(t),s=new Store(h.db);s.db.close();
  const receipt=path.join(h.config,'service-install.json');
  privateFile(receipt,JSON.stringify({schema_version:1,home:h.home,unit:'fixture',origin:'https://owner.invalid',
    unit_dir:path.join(h.home,'fixture-units'),origin_assurance:'owner_asserted'}));
  const actions=[];
  await assert.rejects(uninstallService({home:h.home,confirmRouteStop:()=>{actions.push('route');return false;}},
    {env:{...process.env,HOME:h.home,XDG_CONFIG_HOME:path.join(h.home,'xdg')},platform:'linux',
      spawn:()=>{actions.push('manager');throw new Error('fixture must never contact service manager');}}),
    {code:'owner_recovery_unverified'});
  assert.deepEqual(actions,[]);
  assert.equal(fs.existsSync(receipt),true);
  assert.equal(fs.existsSync(h.db),true);
});

test('restore preview refuses a checks-only change to the managed owner configuration',t=>{
  const h=make(t),s=new Store(h.db);s.db.close();
  const checks=path.join(h.config,'checks.json');
  privateFile(checks,JSON.stringify({fixture:'original'}));
  backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(plan(h).witness.ok,true);
  const original=fs.readFileSync(h.db);
  privateFile(checks,JSON.stringify({fixture:'modified'}));
  assert.equal(plan(h).witness.code,'restore_config_unverified');
  assert.deepEqual(fs.readFileSync(h.db),original);
  privateFile(checks,JSON.stringify({fixture:'original'}));
  assert.equal(plan(h).witness.ok,true);
});

test('restore preview refuses unknown config additions and leaves unsupported layouts archive-only',t=>{
  const h=make(t),s=new Store(h.db);s.db.close();
  backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(plan(h).witness.ok,true);
  const future=path.join(h.config,'future-input.json');
  privateFile(future,JSON.stringify({fixture:'future-input'}));
  assert.equal(plan(h).witness.code,'restore_config_unverified','new policy input cannot be omitted from the manifest');
  fs.unlinkSync(future);
  fs.mkdirSync(path.join(h.config,'nested-input'));
  assert.equal(plan(h).witness.code,'restore_config_unverified','an unsupported layout is not complete');
  const incomplete=path.join(h.home,'incomplete.bak');
  backupDatabase(h.db,{out:incomplete,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(plan({...h,copy:incomplete}).witness.code,'restore_config_unverified','database-only backup exists but is never qualified in-place');
});

test('restore preview binds the supported publisher layout without opening credential files',t=>{
  const h=make(t),s=new Store(h.db);s.db.close();
  const publisher=path.join(h.config,'publisher-gh');
  fs.mkdirSync(publisher,{mode:0o700});
  const policy=path.join(publisher,'config.yml'), hosts=path.join(publisher,'hosts.yml');
  const replacement=path.join(h.home,'replacement');
  privateFile(path.join(h.config,'materialize.json'),'{}');
  privateFile(path.join(h.config,'publisher.json'),'{}');
  privateFile(policy,'prompt: disabled\n');
  privateFile(hosts,'inert fixture\n');
  privateFile(replacement,'inert fixture\n');

  const opened=watchProtectedFiles(t,[hosts]);
  backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(plan(h).witness.ok,true);
  privateFile(policy,'prompt: enabled!\n'); // Same size; bind the actual non-secret bytes.
  assert.equal(plan(h).witness.code,'restore_config_unverified');
  privateFile(policy,'prompt: disabled\n');
  fs.chmodSync(policy,0o640);
  assert.equal(plan(h).witness.code,'restore_config_unverified');
  fs.chmodSync(policy,0o600);
  assert.equal(plan(h).witness.ok,true);
  const unknown=path.join(publisher,'unknown.yml');
  privateFile(unknown,'inert fixture\n');
  assert.equal(plan(h).witness.code,'restore_config_unverified');
  fs.unlinkSync(unknown);
  assert.equal(plan(h).witness.ok,true);
  // Replace with the same mode, size and contents. The file identity is different.
  fs.renameSync(replacement,hosts);
  assert.equal(plan(h).witness.code,'restore_config_unverified');
  assert.deepEqual(opened,[]);
});


function watchProtectedFiles(t,files) {
  const opened=[];
  for(const method of ['openSync','readFileSync']) {
    const original=fs[method];
    t.mock.method(fs,method,(file,...args)=>{
      if(files.includes(file)) {
        opened.push(file);
        throw new Error('credential fixture must not be opened');
      }
      return original(file,...args);
    });
  }
  return opened;
}

test('flat credential-capable and unclassified entries are verified without opening them',t=>{
  const h=make(t),s=new Store(h.db);s.db.close();
  const files=['env','operator.key','new-unclassified.conf'].map(name=>path.join(h.config,name));
  for(const file of files)privateFile(file,'inert fixture\n');
  const opened=watchProtectedFiles(t,files);
  backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(plan(h).witness.ok,true);
  fs.chmodSync(files[2],0o640);
  assert.equal(plan(h).witness.code,'restore_config_unverified');
  assert.deepEqual(opened,[]);
});

// Use a new backup for the witness and sealed fixture database; independently
// reproduce the old flat framing, without calling the verifier under test.
function legacyFixture(t) {
  const h=make(t), s=new Store(h.db), name='limits.json', policy=path.join(h.config,name);
  const bytes=Buffer.from('{"fixture":1}');
  s.db.close();
  privateFile(policy,bytes);
  backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});
  const key=snapshotKey(readOwnerKey(h.db)), plain=path.join(h.home,'plain.db');
  const header=openSealed(h.copy,key,plain);
  assert.equal(header.config_manifest_version,4,'new backups write v4');
  assert.equal(plan(h).witness.ok,true);
  const mode=file=>String(fs.statSync(file).mode&0o777);
  const generation=createHmac('sha256',key).update('dalan-recovery-config-v2\0')
    .update(mode(h.config)+'\0').update(JSON.stringify([name,String(bytes.length),mode(policy)])+'\0')
    .update(bytes).digest('hex');
  const legacy=(copy,configGeneration=generation)=>sealFile(plain,copy,key,{
    ...header,config_manifest_version:2,config_generation:configGeneration,
  });
  const copy=path.join(h.home,'legacy.bak');
  legacy(copy);
  return {...h,copy,policy,legacy};
}

test('an unchanged flat v2 backup still restores in place after upgrade',t=>{
  const h=legacyFixture(t);
  const preview=plan(h);
  assert.equal(preview.witness.ok,true,preview.witness.message);
  const applied=restoreDatabase(h.db,h.copy,{apply:true,supported:schema,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(applied.applied,true);
  assert.equal(applied.restore_qualification.status,'verified_in_place');
});

test('a changed v2 configuration stays archive-only with the reason and remedy',t=>{
  const h=legacyFixture(t), original=fs.readFileSync(h.db);
  privateFile(h.policy,'{"fixture":2}'); // Same length and mode, different bytes.
  const preview=plan(h).witness;
  assert.equal(preview.code,'restore_config_unverified');
  assert.match(preview.message,/v2.*no longer matches.*archive-only.*fresh backup/i);
  assert.throws(()=>restoreDatabase(h.db,h.copy,{apply:true,supported:schema,configRoot:h.config,witnessRoot:h.witnessRoot}),
    {code:'restore_config_unverified',message:preview.message});
  assert.deepEqual(fs.readFileSync(h.db),original);
});

test('v2 backups without complete flat coverage remain archive-only',t=>{
  const h=legacyFixture(t);
  // This tree is understood by v3, but its nested inputs were never covered by v2.
  fs.mkdirSync(path.join(h.config,'publisher-gh'),{mode:0o700});
  assert.match(plan(h).witness.message,/v2.*flat.*archive-only.*fresh backup/i);
  const incomplete=path.join(h.home,'legacy-incomplete.bak');
  h.legacy(incomplete,null);
  const witness=plan({...h,copy:incomplete}).witness;
  assert.equal(witness.code,'restore_config_unverified');
  assert.match(witness.message,/v2.*complete.*archive-only.*fresh backup/i);
});

// Login-token database: bound by its own mark (manifest v4), not by file times and bytes the running service rewrites.
const tokenStore=h=>new AsStore(path.join(h.config,'as.sqlite'));
const backupWithStore=h=>{
  const store=tokenStore(h);
  store.upsert('AccessToken','tok-1',{aud:'x',accountId:'owner'},600);
  const s=new Store(h.db);s.db.close();
  backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(openSealed(h.copy,snapshotKey(readOwnerKey(h.db)),path.join(h.home,'plain-v4.db')).config_manifest_version,4);
  assert.equal(plan(h).witness.ok,true);
  return store;
};
const dropStore=(h,keep=false)=>{for(const tail of ['','-wal','-shm','-journal'])fs.rmSync(path.join(h.config,'as.sqlite'+tail),{force:true});};

test('token rows added, used and revoked while the check runs and after it do not fail it',t=>{
  const h=make(t),store=backupWithStore(h);
  store.upsert('AccessToken','tok-2',{aud:'x',accountId:'owner',grantId:'g1'},600);
  store.consume('AccessToken','tok-1');
  store.revokeGrant('g1','owner revoked');
  assert.equal(plan(h).witness.ok,true,'token traffic does not identify the store');
  store.close();
  assert.equal(plan(h).witness.ok,true,'still true after the service closed it');
});

test('another installation, a different key, a re-created store and a missing store each refuse with their own code',t=>{
  const h=make(t),store=backupWithStore(h);store.close();
  const keyFile=path.join(h.config,'as-storage.key'),key=fs.readFileSync(keyFile);
  // Another installation that happens to share the key bytes: its store carries a different mark.
  const other=make(t);privateFile(path.join(other.config,'as-storage.key'),key);
  new AsStore(path.join(other.config,'as.sqlite')).close();
  const mine=path.join(h.home,'mine.sqlite');
  dropStore(h);
  fs.copyFileSync(path.join(other.config,'as.sqlite'),path.join(h.config,'as.sqlite'));fs.chmodSync(path.join(h.config,'as.sqlite'),0o600);
  assert.equal(plan(h).witness.code,'token_store_changed','another installation');
  // Re-created with the very same key.
  dropStore(h);new AsStore(path.join(h.config,'as.sqlite')).close();
  assert.equal(plan(h).witness.code,'token_store_changed','re-created store');
  // Missing: the main file, then the main file with a sidecar left behind.
  dropStore(h);
  assert.equal(plan(h).witness.code,'token_store_missing','missing store');
  privateFile(path.join(h.config,'as.sqlite-wal'),'');
  assert.equal(plan(h).witness.code,'token_store_missing','sidecar without its store');
  dropStore(h);
  // A different storage key cannot open the verifier of the right store.
  fs.copyFileSync(path.join(other.config,'as.sqlite'),path.join(h.config,'as.sqlite'));fs.chmodSync(path.join(h.config,'as.sqlite'),0o600);
  fs.rmSync(keyFile);privateFile(keyFile,Buffer.alloc(32,7));
  assert.equal(plan(h).witness.code,'token_store_key_invalid','different key');
  assert.ok(mine);
});

test('a token store that did not exist at backup time refuses once one exists',t=>{
  const h=make(t),s=new Store(h.db);s.db.close();
  backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(plan(h).witness.ok,true);
  tokenStore(h).close();
  assert.equal(plan(h).witness.code,'token_store_changed');
});

test('the token database, its lock and their sidecars are bound only by the mark; other entries still bind',t=>{
  const h=make(t),store=backupWithStore(h);
  const dir=h.config;
  // Sidecars coming and going, an unrelated lock file, and the folder's own times do not matter.
  privateFile(path.join(dir,'as-owner.sqlite'),'lock');
  privateFile(path.join(dir,'as-owner.sqlite-wal'),'x');
  const backup2=path.join(h.home,'copy2.bak');
  backupDatabase(h.db,{out:backup2,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(plan({...h,copy:backup2}).witness.ok,true);
  privateFile(path.join(dir,'as-owner.sqlite'),'other lock bytes');
  fs.rmSync(path.join(dir,'as-owner.sqlite-wal'));
  const now=new Date();fs.utimesSync(dir,now,new Date(now.getTime()+5000));
  assert.equal(plan({...h,copy:backup2}).witness.ok,true);
  // Everything else still refuses.
  for(const name of ['limits.json','operator.key','as-jwks.json','as-cookie-keys.json','future-input.json']) {
    const file=path.join(dir,name),existed=fs.existsSync(file);
    if(!existed)privateFile(file,'a');
    const fresh=path.join(h.home,'fresh-'+name+'.bak');
    backupDatabase(h.db,{out:fresh,configRoot:h.config,witnessRoot:h.witnessRoot});
    assert.equal(plan({...h,copy:fresh}).witness.ok,true,name);
    privateFile(file,'bb');
    assert.equal(plan({...h,copy:fresh}).witness.code,'restore_config_unverified',name);
    fs.rmSync(file);
  }
  // A link, a folder or a file owned by someone else in place of the token database is never bound by the mark.
  store.close();
  fs.renameSync(path.join(dir,'as.sqlite'),path.join(h.home,'real-as.sqlite'));
  fs.symlinkSync(path.join(h.home,'real-as.sqlite'),path.join(dir,'as.sqlite'));
  assert.equal(plan({...h,copy:backup2}).witness.code,'restore_config_unverified','link');
  fs.rmSync(path.join(dir,'as.sqlite'));fs.mkdirSync(path.join(dir,'as.sqlite'));
  assert.equal(plan({...h,copy:backup2}).witness.code,'restore_config_unverified','folder');
});

test('a version 3 backup keeps its version 3 result: the token database is still bound by its bytes',t=>{
  const h=make(t),store=tokenStore(h);store.close();
  const s=new Store(h.db);s.db.close();
  backupDatabase(h.db,{out:path.join(h.home,'base.bak'),configRoot:h.config,witnessRoot:h.witnessRoot});
  const key=snapshotKey(readOwnerKey(h.db)),plain=path.join(h.home,'plain-v3.db');
  const header=openSealed(path.join(h.home,'base.bak'),key,plain);
  const {token_store_binding,...v3}=header;
  assert.ok(token_store_binding);
  sealFile(plain,h.copy,key,{...v3,config_manifest_version:3,config_generation:recoveryConfigGeneration(h.config,key,{version:3})});
  assert.equal(plan(h).witness.ok,true,'unchanged files pass under the v3 rule');
  const writer=new AsStore(path.join(h.config,'as.sqlite'));
  writer.upsert('AccessToken','later',{aud:'x',accountId:'owner'},600);writer.close();
  assert.equal(plan(h).witness.code,'restore_config_unverified','a token write fails a v3 backup, as before');
});

test('a reader gets a consistent snapshot while a writer commits and checkpoints all the time',async t=>{
  const h=make(t),store=backupWithStore(h);store.close();
  const file=path.join(h.config,'as.sqlite');
  const writer=spawn(process.execPath,['--disable-warning=ExperimentalWarning','-e',`
    const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);db.exec('PRAGMA busy_timeout=5000');
    let n=0;process.stdout.write('go\\n');
    for(;;){db.exec("BEGIN IMMEDIATE");db.prepare("INSERT OR REPLACE INTO oidc(model,id,payload,created_at) VALUES('X',?,?,1)").run('r'+(n%50),'p'.repeat(500+n%700));db.exec("COMMIT");if(n++%5===0)db.exec('PRAGMA wal_checkpoint(TRUNCATE)');}
  `,file],{stdio:['ignore','pipe','inherit']});
  t.after(()=>writer.kill('SIGKILL'));
  await new Promise(resolve=>writer.stdout.once('data',resolve));
  for(let i=0;i<25;i++) {
    const snap=snapshotSqlite(file,{scratchDirectory:h.home});
    try {
      const db=new DatabaseSync(snap.path,{readOnly:true});
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.equal(db.prepare('SELECT state FROM as_storage_meta WHERE id=1').get().state,'ready');
      db.close();
    } finally { snap.cleanup(); }
    assert.equal(plan(h).witness.ok,true,'the check passes while the store is being written');
  }
});

test('a token database held under an exclusive lock ends in a bounded, named refusal',t=>{
  const h=make(t),store=backupWithStore(h);store.close();
  const file=path.join(h.config,'as.sqlite');
  const holder=new DatabaseSync(file);
  holder.exec('PRAGMA locking_mode=EXCLUSIVE');
  holder.exec("BEGIN EXCLUSIVE");
  holder.exec("INSERT OR REPLACE INTO oidc(model,id,payload,created_at) VALUES('X','held','p',1)");
  const started=Date.now();
  assert.throws(()=>snapshotSqlite(file,{scratchDirectory:h.home,busyMs:200}),{code:'token_store_busy'});
  assert.ok(Date.now()-started<5000);
  assert.deepEqual(fs.readdirSync(h.home).filter(name=>name.startsWith('dalan-as-snapshot-')),[],'no private copy is left behind');
  holder.exec('ROLLBACK');holder.close();
});
