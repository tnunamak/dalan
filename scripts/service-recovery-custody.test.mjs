import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { Store, SUPPORTED_SCHEMA_VERSION as schema } from '../src/store.mjs';
import { backupDatabase, restoreDatabase } from '../src/db-backup.mjs';
import { openSealed, readOwnerKey, readSealedHeader, sealFile, snapshotKey } from '../src/upgrade-snapshot.mjs';
import { revokeRoles } from '../src/service-roles.mjs';
import { uninstallService } from '../src/service.mjs';
import { requireRecoveryReadback, verifyRecoveryArtifacts, requireUpgradeCustody, recoveryConfigGeneration, legacyRecoveryConfigGeneration } from '../src/service-recovery-custody.mjs';
import { AsStore } from '../src/as-store.mjs';
import { backupBeforeMigration } from '../src/pre-migration-backup.mjs';
import { snapshotSqlite } from '../src/as-snapshot.mjs';
import { DatabaseSync } from 'node:sqlite';
import { spawn, spawnSync } from 'node:child_process';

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

// Artifacts that the check may excuse (maintenance mode, schema 90) and the ones it never may.
const SEALED_HASH=bytes=>createHash('sha256').update(bytes).digest('hex');
const EXPIRED='2020-01-01T00:00:00.000Z', FUTURE='2999-01-01T00:00:00.000Z';
function artifactRow(h,s,{id,kind='text',sealed=1,body=Buffer.from('retained body'),write=true,retention=EXPIRED,request='row-job',claim='row-claim'}) {
  const file=path.join(h.artifacts,id);
  if(!s.db.prepare('SELECT 1 FROM assignments WHERE request_id=?').get(request))
    s.submit({schema_version:1,request_id:request,brief:'inert artifact fixture',inputs:[],expected_output:'result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  if(write)privateFile(file,body);
  s.db.prepare('INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,retention_until) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(id,request,claim,kind,file,sealed?body.length:0,sealed?SEALED_HASH(body):null,sealed,s.stamp(),retention);
  return {id,file,body};
}
const maintenance=(candidate,live,options={})=>verifyRecoveryArtifacts(candidate,live,{maintenance:true,...options});
const refused=fn=>assert.throws(fn,{code:'restore_artifact_unverified'});
const copyOf=(s,file)=>{s.db.prepare('VACUUM INTO ?').run(file);return file;};
// The hourly clean-up of the bridge, run for real in a child process (its workspace folder is read when the module loads).
function sweepForReal(h) {
  const code=`const {Store}=await import(${JSON.stringify(new URL('../src/store.mjs',import.meta.url).href)});
    const {Workspace}=await import(${JSON.stringify(new URL('../src/workspace.mjs',import.meta.url).href)});
    const s=new Store(${JSON.stringify(h.db)});process.stdout.write(JSON.stringify(await new Workspace(s,false).sweepExpired(()=>{})));s.db.close();`;
  const run=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','--input-type=module','-e',code],
    {env:{...process.env,DALAN_WORKSPACE_ROOT:path.join(h.home,'.tmp/dalan'),DALAN_MIN_FREE_BYTES:'0',DOT_BRIDGE_MIN_FREE_BYTES:'0'},encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  return JSON.parse(run.stdout);
}
const admission=h=>restoreDatabase(h.db,h.copy,{supported:schema,configRoot:h.config,witnessRoot:h.witnessRoot,verifyAdmissionSnapshot:true,verifyStagedTimeoutMs:60_000});

test('an upload that was never sealed was never accepted, whatever its job or claim is doing',t=>{
  const h=make(t),s=new Store(h.db);
  const row=artifactRow(h,s,{id:'art_open_upload',kind:'upload',sealed:0,write:false,retention:FUTURE,request:'upload-job'});
  const claim=s.claim('upload-job','dot','fixture-subject',3600).claim_id;
  s.db.prepare('UPDATE artifacts SET claim_id=? WHERE id=?').run(claim,row.id);
  // Lease still running, upload in progress.
  assert.doesNotThrow(()=>maintenance(h.db,h.db),'in progress, lease running');
  // A second claim of the same job.
  s.db.prepare("UPDATE artifacts SET claim_id='first-claim-of-the-job' WHERE id=?").run(row.id);
  assert.doesNotThrow(()=>maintenance(h.db,h.db),'second claim');
  // A cancelled job.
  s.db.prepare("UPDATE assignments SET status='cancelled',cancelled_at=? WHERE request_id='upload-job'").run(s.stamp());
  assert.doesNotThrow(()=>maintenance(h.db,h.db),'cancelled job');
  // Its partial file may exist; it is not checked either.
  privateFile(row.file,'partial');
  assert.doesNotThrow(()=>maintenance(h.db,h.db),'partial file present');
  // Outside maintenance the old rule holds.
  fs.rmSync(row.file);
  refused(()=>verifyRecoveryArtifacts(h.db,h.db));
  // Only schema 90 gets the exception.
  const old=copyOf(s,path.join(h.home,'old.db')),db=new DatabaseSync(old);db.exec('PRAGMA user_version=89');db.close();
  refused(()=>maintenance(old,h.db));
  // Any other unsealed kind, and a sealed upload with its file gone and its time not up, still refuse.
  s.db.prepare("DELETE FROM artifacts WHERE id=?").run(row.id);
  artifactRow(h,s,{id:'art_open_patch',kind:'patch',sealed:0,write:false,retention:FUTURE,request:'upload-job'});
  refused(()=>maintenance(h.db,h.db));
  s.db.close();
});

test('a missing body is excused only when the clean-up could have removed it, and every other row keeps the present rule',t=>{
  const h=make(t),s=new Store(h.db);
  const gone=artifactRow(h,s,{id:'art_gone_fixture',write:false});
  assert.doesNotThrow(()=>maintenance(h.db,h.db),'expired, unpromised, missing');
  // Not outside maintenance, and not at another schema.
  refused(()=>verifyRecoveryArtifacts(h.db,h.db));
  // The time has not passed.
  s.db.prepare('UPDATE artifacts SET retention_until=? WHERE id=?').run(FUTURE,gone.id);
  refused(()=>maintenance(h.db,h.db));
  // No retention time at all (null <= now is true in JavaScript), or one that is not a time.
  s.db.prepare('UPDATE artifacts SET retention_until=NULL WHERE id=?').run(gone.id);
  refused(()=>maintenance(h.db,h.db));
  s.db.prepare("UPDATE artifacts SET retention_until='' WHERE id=?").run(gone.id);
  refused(()=>maintenance(h.db,h.db));
  s.db.prepare('UPDATE artifacts SET retention_until=? WHERE id=?').run(EXPIRED,gone.id);
  assert.doesNotThrow(()=>maintenance(h.db,h.db));
  // The artifacts folder is gone.
  const kept=path.join(h.home,'.tmp/dalan/artifacts-kept');
  fs.renameSync(h.artifacts,kept);
  refused(()=>maintenance(h.db,h.db));
  fs.renameSync(kept,h.artifacts);
  // A file that exists is fully hashed, expired or not.
  privateFile(gone.file,Buffer.alloc(gone.body.length,42));
  refused(()=>maintenance(h.db,h.db));
  privateFile(gone.file,gone.body);
  assert.doesNotThrow(()=>maintenance(h.db,h.db));
  // A link in place of the file refuses, even to a file that would have matched.
  fs.rmSync(gone.file);fs.writeFileSync(path.join(h.home,'elsewhere'),gone.body);fs.symlinkSync(path.join(h.home,'elsewhere'),gone.file);
  refused(()=>maintenance(h.db,h.db));
  fs.rmSync(gone.file);
  // The live Store still has the row, under a longer retention.
  const candidate=copyOf(s,path.join(h.home,'candidate.db'));
  assert.doesNotThrow(()=>maintenance(candidate,h.db));
  s.db.prepare('UPDATE artifacts SET retention_until=? WHERE id=?').run(FUTURE,gone.id);
  refused(()=>maintenance(candidate,h.db));
  // The live Store no longer has the row at all: the clean-up took it.
  s.db.prepare('DELETE FROM artifacts WHERE id=?').run(gone.id);
  assert.doesNotThrow(()=>maintenance(candidate,h.db));
  s.db.close();
});

// Each hold the clean-up respects, in a home of its own: a missing body is still required while it stands, and excused once it lapses.
for(const [name,hold] of Object.entries({
  'a W2 return promise':(s,id,until)=>{
    s.db.exec('PRAGMA foreign_keys=OFF');
    s.db.prepare("INSERT INTO w2_return_terminal(request_id,outcome,occurred_ms,artifact_id,artifact_size,artifact_sha256,expires_ms) VALUES('row-job','finished',1,?,1,'x',?)").run(id,until);
  },
  'an input binding':(s,id,until)=>s.db.prepare(`INSERT INTO job_input_bindings(request_id,alias,kind,input_id,store_id,owner_hash,scope,issuer,generation,audience,projection,immutable_mode,due_ms,hold_until_ms,binding_sha256,bound_at)
    VALUES('row-job','notes','artifact_file',?,'s','o','sc','i',1,'a','p','m',1,?,'b',?)`).run(id,until,s.stamp()),
})) {
  test(`a missing body is still required while ${name} holds it`,t=>{
    const lapsed=make(t),promised=make(t);
    for(const [h,until,ok] of [[lapsed,Date.now()-1000,true],[promised,Date.now()+3_600_000,false]]) {
      const s=new Store(h.db),row=artifactRow(h,s,{id:'art_held_fixture',write:false});
      hold(s,row.id,until);
      if(ok)assert.doesNotThrow(()=>maintenance(h.db,h.db),'a lapsed hold holds nothing');
      else refused(()=>maintenance(h.db,h.db));
      s.db.close();
    }
  });
}

test('a missing body is still required while its job is claimed',t=>{
  const h=make(t),s=new Store(h.db);
  artifactRow(h,s,{id:'art_claimed_fixture',write:false});
  assert.doesNotThrow(()=>maintenance(h.db,h.db),'no claim');
  s.claim('row-job','dot','fixture-subject',3600);
  refused(()=>maintenance(h.db,h.db));
  s.db.prepare("UPDATE assignments SET status='finished' WHERE request_id='row-job'").run();
  assert.doesNotThrow(()=>maintenance(h.db,h.db),'a finished job holds nothing');
  s.db.close();
});

test('the clock is read after the file is found missing, and only then',t=>{
  const h=make(t),s=new Store(h.db);
  const row=artifactRow(h,s,{id:'art_clock_fixture',write:true,retention:'2026-01-01T00:00:00.000Z'});
  let reads=0;
  const clock=at=>()=>{reads++;return at;};
  assert.doesNotThrow(()=>maintenance(h.db,h.db,{clock:clock(0)}));
  assert.equal(reads,0,'a file that exists never reads the clock');
  fs.rmSync(row.file);
  refused(()=>maintenance(h.db,h.db,{clock:clock(Date.parse('2025-12-31T23:59:59.999Z'))}));
  assert.equal(reads,1);
  assert.doesNotThrow(()=>maintenance(h.db,h.db,{clock:clock(Date.parse('2026-01-01T00:00:00.000Z'))}),'at the retention time itself');
  refused(()=>maintenance(h.db,h.db,{clock:()=>NaN}));
  s.db.close();
});

test('a file deleted while it is being read is judged by its bytes and the same condition, not by its change time',t=>{
  const h=make(t),s=new Store(h.db);
  const row=artifactRow(h,s,{id:'art_vanish_fixture',write:true});
  const real=fs.lstatSync;
  t.after(()=>{fs.lstatSync=real;});
  // The file is removed between the end of the hash and the final look at its name.
  const vanishing=()=>{fs.lstatSync=function(file,...rest){if(file===row.file){fs.lstatSync=real;fs.rmSync(file);}return real.call(fs,file,...rest);};};
  vanishing();
  assert.doesNotThrow(()=>maintenance(h.db,h.db),'deleting a file changes its change time; that is not a difference');
  // Its time is not up: still refused.
  privateFile(row.file,row.body);
  s.db.prepare('UPDATE artifacts SET retention_until=? WHERE id=?').run(FUTURE,row.id);
  vanishing();
  refused(()=>maintenance(h.db,h.db));
  // The bytes it had still must match.
  s.db.prepare('UPDATE artifacts SET retention_until=? WHERE id=?').run(EXPIRED,row.id);
  privateFile(row.file,Buffer.alloc(row.body.length,9));
  vanishing();
  refused(()=>maintenance(h.db,h.db));
  s.db.close();
});

test('the real clean-up runs between the backup and its check, and the check still verifies',t=>{
  const h=make(t),s=new Store(h.db);
  const row=artifactRow(h,s,{id:'art_swept_fixture'});
  s.db.close();
  backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(sweepForReal(h).artifacts_removed,1);
  assert.equal(fs.existsSync(row.file),false,'the real sweep removed the body');
  assert.equal(admission(h).witness.ok,true,admission(h).witness.message);
  // A real restore is still refused by the unchanged history check: the live Store dropped rows the copy has.
  assert.equal(plan(h).witness.code,'restore_unverified');
  assert.match(plan(h).witness.message,/rollback_past_new_commit/);
});

test('a patch that an older Dalan removed after 14 days does not fail the check of a newer one, which keeps patches longer',t=>{
  const h=make(t),s=new Store(h.db), row=artifactRow(h,s,{id:'art_patch_fixture'});
  s.db.prepare("UPDATE artifacts SET kind='patch',created_at=? WHERE id=?").run(new Date(Date.now()-20*86_400_000).toISOString(),row.id);
  s.db.close();
  backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(sweepForReal(h).artifacts_removed,0,'this version keeps it');
  fs.rmSync(row.file); assert.equal(admission(h).witness.ok,false,'a kept patch that is missing is a fault');
  const live=new Store(h.db); live.db.prepare('DELETE FROM artifacts WHERE id=?').run(row.id); live.db.close(); // what the older clean-up did
  assert.equal(admission(h).witness.ok,true,admission(h).witness.message);
});

test('a full in-place restore verifies when the file is gone and the row is still in both Stores',t=>{
  const h=make(t),s=new Store(h.db);
  const row=artifactRow(h,s,{id:'art_restored_fixture'});
  s.db.close();
  backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});
  fs.rmSync(row.file); // the body is gone; both Stores still list it, past its retention time
  assert.equal(plan(h).witness.ok,true,plan(h).witness.message);
  const applied=restoreDatabase(h.db,h.copy,{apply:true,supported:schema,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(applied.applied,true);
  const reopened=new Store(h.db);
  assert.equal(reopened.db.prepare('SELECT count(*) n FROM artifacts').get().n,1);
  reopened.db.close();
  const swept=sweepForReal(h);
  assert.equal(swept.errors,0,'a second sweep works');
  const again=path.join(h.home,'again.bak');
  backupDatabase(h.db,{out:again,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(plan({...h,copy:again}).witness.ok,true,'a second backup check works');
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

test('managed update accepts a rehearsal only for the schema that is on disk',t=>{
  const h=make(t);
  assert.equal(requireUpgradeCustody(h.db,undefined),null,'no Store is not proof of an installed home');
  const s=new Store(h.db);s.db.close();
  assert.equal(requireUpgradeCustody(h.db,{ok:true,schema_from:schema,schema_to:schema}),schema);
  assert.equal(requireUpgradeCustody(h.db,{ok:true,schema_from:schema,schema_to:schema+1}),schema,'the updater keeps its own full copy for a format change');
  for(const args of [null,{ok:false,schema_from:schema,schema_to:schema+1},{ok:true,schema_from:schema-1,schema_to:schema},{ok:true,schema_from:schema,schema_to:schema-1}])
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
  const key=snapshotKey(readOwnerKey(h.db)), runtime=path.join(publisher,'.local');
  const without=recoveryConfigGeneration(h.config,key);
  assert.ok(without);
  const ghState=path.join(runtime,'state','gh');
  fs.mkdirSync(ghState,{recursive:true,mode:0o700});
  privateFile(path.join(ghState,'device-id'),'synthetic device\n');
  assert.equal(recoveryConfigGeneration(h.config,key),without);
  const unknownDir=path.join(publisher,'unexpected-runtime');
  fs.mkdirSync(unknownDir,{mode:0o700});
  assert.equal(recoveryConfigGeneration(h.config,key),null);
  fs.rmdirSync(unknownDir);
  const moved=path.join(h.home,'state-fixture');
  fs.renameSync(runtime,moved);
  fs.symlinkSync(moved,runtime);
  assert.equal(recoveryConfigGeneration(h.config,key),null);
  fs.unlinkSync(runtime);
  fs.renameSync(moved,runtime);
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

// An upgrade does not change the login-token database, so a token store that cannot be proved must not stop it.
const upgradeFrom89=(h,options)=>{
  const db=new DatabaseSync(h.db);db.exec('PRAGMA user_version=89');db.close();
  return new Store(h.db,{upgradeSnapshot:{configDir:h.config,witnessDir:h.witnessRoot,...options}});
};
const preUpgradeCopy=h=>{
  const names=fs.readdirSync(h.data).filter(name=>/\.pre-v89-/.test(name));
  assert.equal(names.length,1);
  return readSealedHeader(path.join(h.data,names[0])).header;
};
for(const [kind,setup,code] of [
  ['a marker still in its cleanup state',h=>{tokenStore(h).close();const d=new DatabaseSync(path.join(h.config,'as.sqlite'));d.exec("UPDATE as_storage_meta SET state='cleanup'");d.close();},'token_store_unverified'],
  ['no marker table',h=>{tokenStore(h).close();const d=new DatabaseSync(path.join(h.config,'as.sqlite'));d.exec('DROP TABLE as_storage_meta');d.close();},'token_store_unverified'],
  ['an empty as.sqlite',h=>{tokenStore(h).close();privateFile(path.join(h.config,'as.sqlite'),'');for(const tail of ['-wal','-shm'])fs.rmSync(path.join(h.config,'as.sqlite'+tail),{force:true});},'token_store_unverified'],
  ['a leftover -wal without the main file',h=>{tokenStore(h).close();dropStore(h);privateFile(path.join(h.config,'as.sqlite-wal'),'');},'token_store_missing'],
  ['a missing as-storage.key',h=>{tokenStore(h).close();fs.rmSync(path.join(h.config,'as-storage.key'));},'token_store_key_invalid'],
]) {
  test(`an upgrade goes ahead with ${kind}, and its copy is archive-only`,t=>{
    const h=make(t);new Store(h.db).db.close();
    setup(h);
    // The same store is refused by the automatic backup and `dalan backup`, by name.
    assert.throws(()=>backupDatabase(h.db,{out:path.join(h.home,'refused.bak'),configRoot:h.config,witnessRoot:h.witnessRoot}),{code});
    const opened=upgradeFrom89(h);
    assert.equal(opened.db.prepare('PRAGMA user_version').get().user_version,schema);
    opened.db.close();
    const header=preUpgradeCopy(h);
    assert.equal(header.config_manifest_version,4);
    assert.equal(header.config_generation,null,'no configuration was proved');
    assert.equal(header.token_store_binding,undefined);
    const copy=fs.readdirSync(h.data).find(name=>/\.pre-v89-/.test(name));
    assert.equal(plan({...h,copy:path.join(h.data,copy)}).witness.code,'restore_config_unverified','archive-only');
  });
}

for(const [first,then] of [['cleanup','ready'],['ready','cleanup']]) {
  test(`an upgrade goes ahead when the token store turns from ${first} to ${then} while the database is copied`,t=>{
    const h=make(t);new Store(h.db).db.close();tokenStore(h).close();
    const mark=state=>{const d=new DatabaseSync(path.join(h.config,'as.sqlite'));d.prepare('UPDATE as_storage_meta SET state=?').run(state);d.close();};
    mark(first);
    const db=new DatabaseSync(h.db);t.after(()=>db.close());
    const flipping={prepare:sql=>{if(sql.startsWith('VACUUM INTO'))mark(then);return db.prepare(sql);}};
    const file=backupBeforeMigration(flipping,h.db,89,{key:snapshotKey(readOwnerKey(h.db)),configRoot:h.config,witnessRoot:h.witnessRoot,managedUpdate:true});
    const {header}=readSealedHeader(file);
    assert.equal(header.config_generation,null,'one unproved read makes the copy archive-only');
    assert.equal(header.token_store_binding,undefined);
  });
}

test('an upgrade stops when the owner settings change while the database is copied, without advice about disk space',t=>{
  const h=make(t);new Store(h.db).db.close();tokenStore(h).close();
  const db=new DatabaseSync(h.db);t.after(()=>db.close());
  const changing={prepare:sql=>{if(sql.startsWith('VACUUM INTO'))privateFile(path.join(h.config,'added-during-copy'),'x');return db.prepare(sql);}};
  assert.throws(()=>backupBeforeMigration(changing,h.db,89,{key:snapshotKey(readOwnerKey(h.db)),configRoot:h.config,witnessRoot:h.witnessRoot,managedUpdate:true}),
    error=>error.code==='owner_configuration_changed'&&/settings changed while/.test(error.message)&&!/disk space/i.test(error.message));
});

test('an upgrade with a provable token store still records its mark; another refusal still stops the upgrade without advice about disk space',t=>{
  const h=make(t);new Store(h.db).db.close();tokenStore(h).close();
  upgradeFrom89(h).db.close();
  const header=preUpgradeCopy(h);
  assert.match(header.config_generation,/^[0-9a-f]{64}$/);
  assert.match(header.token_store_binding,/^[0-9a-f]{64}$/);
  const other=make(t);new Store(other.db).db.close();
  fs.rmSync(other.config,{recursive:true});privateFile(other.config,'not a folder');
  let error;
  try { upgradeFrom89(other); } catch(caught) { error=caught; }
  assert.match(error?.message??'',/^pre_upgrade_backup_failed/);
  assert.doesNotMatch(error.message,/disk space/i,'a cause that is not disk space does not advise freeing disk space');
  assert.equal(new DatabaseSync(other.db,{readOnly:true}).prepare('PRAGMA user_version').get().user_version,89,'the database was not upgraded');
});

// Backups of manifest version 2 and 3 keep their rule: the login-token database is bound by its bytes, so a real restore must not
// touch the settings folder before it compares (reading it through SQLite can create -wal and -shm files, which version 3 would see).
const listing=dir=>fs.readdirSync(dir).sort().map(name=>{const st=fs.statSync(path.join(dir,name));return [name,st.size,st.mtimeMs].join(':');});
for(const version of [2,3]) {
  test(`a version ${version} backup of a cleanly stopped home restores in place and leaves the settings folder as it found it`,t=>{
    const h=make(t),store=tokenStore(h);store.upsert('AccessToken','tok-1',{aud:'x',accountId:'owner'},600);store.close();
    new Store(h.db).db.close();
    backupDatabase(h.db,{out:path.join(h.home,'base.bak'),configRoot:h.config,witnessRoot:h.witnessRoot});
    for(const tail of ['-wal','-shm'])fs.rmSync(path.join(h.config,'as.sqlite'+tail),{force:true}); // a clean stop leaves none
    const key=snapshotKey(readOwnerKey(h.db)),plain=path.join(h.home,`plain-v${version}.db`);
    const {token_store_binding,...old}=openSealed(path.join(h.home,'base.bak'),key,plain);
    assert.ok(token_store_binding);
    sealFile(plain,h.copy,key,{...old,config_manifest_version:version,
      config_generation:version===2?legacyRecoveryConfigGeneration(h.config,key):recoveryConfigGeneration(h.config,key,{version})});
    const found=listing(h.config);
    const options={supported:schema,configRoot:h.config,witnessRoot:h.witnessRoot};
    assert.equal(restoreDatabase(h.db,h.copy,{...options,verifyStaged:true,verifyStagedTimeoutMs:60_000}).witness.ok,true,'the preview, with its staged configuration check');
    assert.deepEqual(listing(h.config),found,'the preview leaves the settings folder as found');
    const applied=restoreDatabase(h.db,h.copy,{...options,apply:true});
    assert.equal(applied.applied,true);
    assert.deepEqual(listing(h.config),found,'the real restore leaves the settings folder as found');
    const reopened=new Store(h.db);reopened.db.close();
  });
}

test('a version 4 backup is read through a snapshot, a version 3 backup is not',t=>{
  const h=make(t),store=tokenStore(h);store.close();
  new Store(h.db).db.close();
  backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});
  for(const tail of ['-wal','-shm'])fs.rmSync(path.join(h.config,'as.sqlite'+tail),{force:true});
  assert.equal(restoreDatabase(h.db,h.copy,{supported:schema,configRoot:h.config,witnessRoot:h.witnessRoot,verifyStaged:true,verifyStagedTimeoutMs:60_000}).witness.ok,true);
  assert.ok(fs.existsSync(path.join(h.config,'as.sqlite-shm'))||fs.existsSync(path.join(h.config,'as.sqlite-wal')),'version 4 reads through SQLite, which may create its sidecars; its binding ignores them');
});

// The refusals of the report-only check, each by its own name.
test('the report-only check names each reason it refuses a recovery point',t=>{
  const h=make(t),s=new Store(h.db);
  s.submit({schema_version:1,request_id:'admission-1',brief:'fixture',inputs:[],expected_output:'result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  s.db.close();
  backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(admission(h).witness.ok,true);
  const options={supported:schema,configRoot:h.config,witnessRoot:h.witnessRoot,verifyAdmissionSnapshot:true,verifyStagedTimeoutMs:60_000};
  const reason=settings=>restoreDatabase(h.db,h.copy,{...options,...settings}).witness.message.match(/^restore_unverified: (\w+):/)?.[1];
  // Older than a day.
  assert.equal(reason({now:Date.now()+25*3600e3}),'admission_snapshot_unverified','stale');
  // A used-up time budget is a timeout, not an unverifiable backup.
  assert.equal(restoreDatabase(h.db,h.copy,{...options,verifyStagedTimeoutMs:0}).witness.code,'restore_check_timeout','no time left');
  // Not a sealed backup window.
  assert.equal(restoreDatabase(h.db,h.copy,{...options,verifyStagedTimeoutMs:181_000}).witness.code,'admission_snapshot_unverified','unbounded window');
  // The serving Store holds fewer rows than the copy's boundary.
  const live=new DatabaseSync(h.db);live.exec('PRAGMA foreign_keys=OFF');live.exec('DELETE FROM assignments');live.close();
  assert.equal(reason({}),'admission_boundary_unverified','boundary');
  // A newer checkpoint than the copy records: the copy is no longer the exact recovery point.
  const again=new Store(h.db);
  again.submit({schema_version:1,request_id:'admission-2',brief:'fixture',inputs:[],expected_output:'result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  again.db.close();
  backupDatabase(h.db,{out:path.join(h.home,'newer.bak'),configRoot:h.config,witnessRoot:h.witnessRoot});
  assert.equal(reason({}),'admission_snapshot_unverified','a newer checkpoint');
});

test('the snapshot-only check can never be combined with a real restore, an archive, or a missing configuration',t=>{
  const h=make(t);new Store(h.db).db.close();
  backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});
  const before=fs.readFileSync(h.db);
  const base={supported:schema,configRoot:h.config,witnessRoot:h.witnessRoot,verifyAdmissionSnapshot:true};
  assert.throws(()=>restoreDatabase(h.db,h.copy,{...base,apply:true}),{code:'admission_snapshot_unverified'});
  assert.throws(()=>restoreDatabase(h.db,h.copy,{...base,archive:path.join(h.home,'out.db')}),{code:'admission_snapshot_unverified'});
  assert.throws(()=>restoreDatabase(h.db,h.copy,{...base,configRoot:null}),{code:'admission_snapshot_unverified'});
  assert.deepEqual(fs.readFileSync(h.db),before,'the live Store was not touched');
  assert.equal(fs.existsSync(path.join(h.home,'out.db')),false);
  assert.equal(readdirNames(h.data).some(name=>/replaced/.test(name)),false);
});
const readdirNames=dir=>fs.readdirSync(dir);

test('a token store that stops being provable after the backup refuses the preview with its own name',t=>{
  const h=make(t),store=backupWithStore(h);store.close();
  const d=new DatabaseSync(path.join(h.config,'as.sqlite'));d.exec("UPDATE as_storage_meta SET state='cleanup'");d.close();
  assert.equal(plan(h).witness.code,'token_store_unverified');
});

// Private snapshot folders left by a process that stopped are removed by the rule every other scratch copy follows.
test('a login-token snapshot folder left by a stopped process is removed by the next start, backup or check; one in use is kept',t=>{
  const h=make(t);
  const dead=spawnSync(process.execPath,['-e','0']).pid;
  const name=(pid,at,tail='AbC123')=>`dalan-as-snapshot-${pid}-${at}-${tail}`;
  const leave=(dir,folder)=>{fs.mkdirSync(path.join(dir,folder),{mode:0o700});privateFile(path.join(dir,folder,'as.sqlite'),'private copy');return folder;};
  const present=(dir,folder)=>fs.existsSync(path.join(dir,folder));
  const now=Date.now();
  const folders=dir=>({
    stopped:leave(dir,name(dead,now-1000)),
    stoppedLongAgo:leave(dir,name(process.pid,now-25*3600e3,'DeF456')),
    stampFromTheFuture:leave(dir,name(process.pid,now+25*3600e3,'GhI789')),
    runningOther:leave(dir,name(process.ppid,now-1000,'JkL012')),
    thisProcess:leave(dir,name(process.pid,now-1000,'MnO345')),
    foreignName:leave(dir,'dalan-as-snapshot-notmine'),
  });
  const expectSwept=(dir,f)=>{
    for(const gone of ['stopped','stoppedLongAgo','stampFromTheFuture'])assert.equal(present(dir,f[gone]),false,gone);
    for(const kept of ['runningOther','thisProcess','foreignName'])assert.equal(present(dir,f[kept]),true,kept);
    for(const keep of ['runningOther','thisProcess','foreignName'])fs.rmSync(path.join(dir,f[keep]),{recursive:true});
  };
  // Start: opening the Store sweeps the data folder.
  let f=folders(h.data);new Store(h.db).db.close();expectSwept(h.data,f);
  // Backup: the snapshot of the token store sweeps the folder it works in.
  tokenStore(h).close();
  f=folders(h.data);backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot});expectSwept(h.data,f);
  // Check: the check's own scratch folder.
  const scratch=path.join(h.home,'scratch');fs.mkdirSync(scratch);
  f=folders(scratch);snapshotSqlite(path.join(h.config,'as.sqlite'),{scratchDirectory:scratch}).cleanup();expectSwept(scratch,f);
  // A folder is always asked for: the system temp folder is never a default.
  assert.throws(()=>snapshotSqlite(path.join(h.config,'as.sqlite')),{code:'token_store_unreadable'});
});

test('a token database with more than one hard link is refused by name',t=>{
  const h=make(t),store=tokenStore(h);store.close();
  new Store(h.db).db.close();
  fs.linkSync(path.join(h.config,'as.sqlite'),path.join(h.home,'second-name.sqlite'));
  assert.throws(()=>backupDatabase(h.db,{out:h.copy,configRoot:h.config,witnessRoot:h.witnessRoot}),{code:'token_store_unreadable',message:/hard link/});
});

test('an unreadable settings folder is named as unsupported, not as something the check could change',t=>{
  const h=make(t),store=tokenStore(h);store.close();
  for(const tail of ['-wal','-shm'])fs.rmSync(path.join(h.config,'as.sqlite'+tail),{force:true});
  if(process.getuid()===0)return;
  fs.chmodSync(h.config,0o500);
  try {
    assert.throws(()=>snapshotSqlite(path.join(h.config,'as.sqlite'),{scratchDirectory:h.home}),
      {code:'token_store_unreadable',message:/read-only is not supported.*does not change it/});
  } finally { fs.chmodSync(h.config,0o700); }
});
