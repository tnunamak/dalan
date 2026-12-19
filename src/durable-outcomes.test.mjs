import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';
test('failed metering cannot train on an incomplete positive byte window and replay is idempotent',t=>{
  let now=Date.parse('2026-12-19T12:00:00Z');
  const store=new Store(':memory:',{now:()=>now});
  t.after(()=>store.db.close());
  store.recordResponseBytes('fixture','get',5);
  now+=25*3600_000;
  store.recordResponseBytes('fixture','get',500);
  // Synthetic HTTP finalization cut: the first write cannot complete.
  store.beginResponseBytes('call_fixture_1','fixture','get','dot');
  store.db.exec("CREATE TEMP TRIGGER fault_bytes BEFORE INSERT ON worker_calls BEGIN SELECT RAISE(ABORT,'synthetic byte accumulator outage'); END");
  assert.throws(()=>store.finishResponseBytes('call_fixture_1',700),/synthetic byte accumulator outage/);
  now+=60_000;
  const before=store.usageBefore(now);
  assert.equal(before['1h'].response_bytes,500);
  assert.equal(before['1h'].response_bytes_partial,true);
  assert.equal(before['1h'].response_bytes_incomplete,1);
  store.learnFromBreak(1,before);
  assert.equal(store.db.prepare("SELECT value FROM learned_limits WHERE name='response_bytes_per_hour'").get(),undefined);
  store.db.exec('DROP TRIGGER fault_bytes');
  store.finishResponseBytes('call_fixture_1',700);
  store.finishResponseBytes('call_fixture_1',700);
  assert.equal(store.usageBefore(now)['1h'].response_bytes,1200);
  assert.equal(store.usageBefore(now)['1h'].response_bytes_partial,undefined);
});

import {witnessCopyFailure,witnessWriteOutcome} from './witness-write-outcome.mjs';
import {observeLentRunBytes,settleLentRetention} from './lent-retention-outcome.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const synthetic=code=>Object.assign(new Error('inert fault'),{code});
const fakeWitness=override=>witnessWriteOutcome({where:'fake/witness',root:'fake',prepare:()=>({witness_generation:7}),
  link:()=>{},secure:()=>{},prune:()=>{},cleanup:()=>{},...override});
test('prune failure is a committed checkpoint, not a failed backup',()=>{
  assert.deepEqual(fakeWitness({prune:()=>{throw synthetic('EIO');}}),{witness_generation:7,witness_prune_pending:true});
});
test('link or durability failure preserves the exact possible checkpoint copy',()=>{
  for(const phase of ['link','secure']){
    let failure, attemptedRemoval=false;
    try {fakeWitness({[phase]:()=>{throw synthetic('EIO');},cleanup:()=>{throw synthetic('ENOSPC');}});}
    catch(error){failure=error;}
    assert.equal(failure.checkpoint_may_exist,true);
    assert.equal(failure.cleanup_pending,true);
    const outcome=witnessCopyFailure(failure,'fake/copy',()=>{attemptedRemoval=true;});
    assert.equal(outcome.code,'witness_checkpoint_unconfirmed');
    assert.equal(outcome.retained_copy,'fake/copy');
    assert.equal(attemptedRemoval,false);
  }
  const beforeLink=()=>fakeWitness({prepare:()=>{throw synthetic('ENOSPC');}});
  assert.throws(beforeLink,{code:'witness_unavailable',checkpoint_may_exist:false});
  const failedCleanup=witnessCopyFailure(synthetic('witness_unavailable'),'fake/copy',()=>{throw synthetic('EIO');});
  assert.equal(failedCleanup.code,'backup_cleanup_unconfirmed');
  assert.doesNotMatch(failedCleanup.message,/is no longer present/);
});
test('unknown lent inventory is retained and independent rows continue',()=>{
  const terminal=['inventory-fault','purge-fault','healthy'].map(id=>({id,ended_at:'2026-12-19T00:00:00Z'}));
  const acted=[];
  const got=settleLentRetention({terminal,aged:terminal,force:true,now:Date.parse('2026-12-19T00:01:00Z'),
    limits:{logMs:1,rowMs:2,perRunBytes:10,totalBytes:20},
    observe:row=>{if(row.id==='inventory-fault')throw synthetic('EIO');return 1;},
    purgeOutputs:row=>{if(row.id==='purge-fault')throw synthetic('EIO');acted.push('outputs:'+row.id);},
    dropRow:row=>acted.push('row:'+row.id)});
  assert.deepEqual(acted,['outputs:healthy','row:healthy']);
  assert.deepEqual(got,{purged:['healthy'],inventory_complete:false,known_bytes_lower_bound:2,deferred:[
    {id:'inventory-fault',state:'retained',code:'lent_retention_inventory_unavailable'},
    {id:'purge-fault',state:'retained',code:'lent_retention_output_cleanup_unconfirmed'}]});
});
test('only proven absent lent root is zero; a failed stat within a run is incomplete',()=>{
  const root='/fixture/run';
  const io={lstatSync:()=>{throw synthetic('ENOENT');}};
  assert.equal(observeLentRunBytes(root,io),0);
  for(const code of ['ENOENT','EIO','EMFILE']){
    const io={lstatSync:file=>{if(file!==root)throw synthetic(code);return {isDirectory:()=>true};},readdirSync:()=>['out.log']};
    assert.throws(()=>observeLentRunBytes(root,io),{code});
  }
});
test('response metering intent, gap and exact total survive reopen without charging another worker',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'response-meter-ledger-'));
  const file=path.join(dir,'scratch.db');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let now=Date.parse('2026-12-19T12:00:00Z');
  const open=()=>new Store(file,{now:()=>now});
  let store=open();
  store.recordResponseBytes('fixture','get',5);
  now+=25*3600_000;
  store.beginResponseBytes('call_fixture_reopen','fixture','get','dot');
  store.beginResponseBytes('call_fixture_reopen','fixture','get','dot');
  store.beginResponseBytes('call_fixture_other','fixture','get','other');
  store.db.close();
  now+=60_000;
  store=open();
  try {
    assert.equal(store.usageBefore(now)['1h'].response_bytes_incomplete,1);
    assert.equal(store.rollingUsage().response_bytes_incomplete.hour,1);
    assert.throws(()=>store.beginResponseBytes('call_fixture_reopen','other','get','dot'),/binding conflict/);
    store.finishResponseBytes('call_fixture_reopen',250);
    store.finishResponseBytes('call_fixture_reopen',250);
    assert.throws(()=>store.finishResponseBytes('call_fixture_reopen',251),/bytes conflict/);
    assert.equal(store.usageBefore(now)['1h'].response_bytes,250);
    assert.equal(store.rollingUsage().response_bytes_incomplete.hour,0);
    assert.equal(store.usageBefore(now)['1h'].response_bytes_partial,undefined);
  } finally {store.db.close();}
});

import {backupCheckpointPresence} from './restore-witness.mjs';
test('managed stage can distinguish proven no recorded checkpoint from unreadable evidence',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'witness-readback-fixture-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  assert.equal(backupCheckpointPresence(dir,'fixture-home','fixture.bak'),'absent');
  const witness=path.join(dir,'fixture-home');
  fs.mkdirSync(witness);
  fs.writeFileSync(path.join(witness,'head.json'),'inert unrecognized head');
  assert.equal(backupCheckpointPresence(dir,'fixture-home','fixture.bak'),'unknown');
  fs.writeFileSync(path.join(witness,'checkpoint-0000000001.json'),'inert corrupt record');
  assert.equal(backupCheckpointPresence(dir,'fixture-home','fixture.bak'),'unknown');
});

test('aged-only inventory errors mark the complete pass incomplete and retain observed byte lower bounds',()=>{
  const rows=[{id:'healthy'},{id:'aged-only'}];
  const purged=[];
  const observed=settleLentRetention({terminal:rows.slice(0,1),aged:rows.slice(1),force:true,now:0,
    limits:{logMs:1,rowMs:2,perRunBytes:10,totalBytes:20},observe:row=>row.id==='healthy'?7:observeLentRunBytes('/fake/run',{
      lstatSync(file) {
        if(file.endsWith('missing.log'))throw synthetic('EIO');
        return file==='/fake/run'?{isDirectory:()=>true}:{isDirectory:()=>false,isFile:()=>true,size:4};
      },
      readdirSync:()=>['present.log','missing.log'],
    }),
    purgeOutputs:row=>purged.push(row.id),dropRow:()=>assert.fail('uncertain row must be retained')});
  assert.deepEqual(purged,['healthy']);
  assert.equal(observed.inventory_complete,false);
  assert.equal(observed.known_bytes_lower_bound,11);
  assert.equal(observed.deferred[0].code,'lent_retention_inventory_unavailable');
});

import * as recovery from './service-recovery-point.mjs';
test('unqualified managed stage is kept even when witness inventory looks empty',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'no-stage-removal-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dbFile=path.join(root,'bridge.db'),witnessRoot=path.join(root,'witness');
  const stage=path.join(root,'.service-recovery-work','candidate');
  fs.mkdirSync(stage,{recursive:true,mode:0o700});
  const file=path.join(stage,'bridge.db.backup-20261219T120000Z.bak');
  fs.writeFileSync(file,'synthetic unresolved bytes');
  assert.throws(()=>recovery.verifyServiceRecoveryPoint({dbFile,witnessRoot,supported:90},{
    backup:()=>assert.fail('must not start another backup'),preview:()=>assert.fail('not an archive'),
  }),/retained.*witness/i);
  assert.equal(fs.readFileSync(file,'utf8'),'synthetic unresolved bytes');
  assert.equal(fs.existsSync(dbFile),false);
});

test('pre-migration backup keeps committed prune warning nonfatal and typed',()=>{
  const text=fs.readFileSync(new URL('./pre-migration-backup.mjs',import.meta.url),'utf8');
  const source=text.slice(text.indexOf('export function backupBeforeMigration')).replace(/^export /,'');
  const notifications=[];
  let seals=0;
  const harness={
    path, stampOf:()=> '20261219T120000Z', PRE_UPGRADE_SUFFIX:/^$/, KEEP:3,
    backupEnvironment:()=>{}, RECOVERY_CONFIG_MANIFEST_VERSION:3,
    fs:{lstatSync:()=>undefined,closeSync:()=>{},openSync:()=>0,readdirSync:()=>[],unlinkSync:()=>assert.fail('committed copy retained')},
    DatabaseSync:class {prepare(){return {get:()=>({integrity_check:'ok'})};}close(){}},
    ownerKeyRequired:msg=>new Error(msg),recoveryConfigGeneration:()=> 'fixture-generation',
    historyState:()=>({}),defaultWitnessRoot:()=>'/fake/witness',homeIdOf:()=> 'fixture-home',
    issuerGeneration:()=> 'fixture-issuer',sealFile:()=>seals++,
    writeWitness:()=>({witness_generation:7,witness_prune_pending:true}),discardScratch:()=>{},
    process:{pid:1,emitWarning:(message,{code})=>notifications.push({message,code})},
  };
  const run=new Function(...Object.keys(harness),source+'; return backupBeforeMigration;')(...Object.values(harness));
  const db={prepare:()=>({run:()=>{}})};
  const result=run(db,'/fake/bridge.db',40,{now:1000,key:{},managedUpdate:true});
  assert.match(result,/pre-v40/);
  assert.equal(seals,1);
  assert.deepEqual(notifications,[{code:'witness_prune_pending',
    message:'The pre-migration checkpoint (generation 7) was recorded; older checkpoint cleanup is pending.'}]);
});

test('managed retained stage has an exact repeatable owner-only reconciliation receipt without replacement authority',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'retained-reconcile-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dbFile=path.join(root,'bridge.db');
  const stage=path.join(root,'.service-recovery-work','candidate');
  fs.mkdirSync(stage,{recursive:true,mode:0o700});
  const file=path.join(stage,'bridge.db.backup-20261219T120000Z.bak');
  fs.writeFileSync(file,'unverified fixture bytes');
  const options={dbFile,witnessRoot:path.join(root,'witness'),supported:90};
  const examine=()=>{
    try {
      recovery.verifyServiceRecoveryPoint(options,{
        backup:()=>assert.fail('replacement backup cannot run while unresolved'),preview:()=>assert.fail('not a qualified archive'),
      });
    } catch(error) {
      assert.equal(error.code,'recovery_point_unverified');
      assert.equal(error.retainedStage?.state,'awaiting_qualified_recovery_point');
      assert.match(error.retainedStage.receipt_id,/^[a-f0-9]{64}$/);
      return error;
    }
    assert.fail('unqualified stage cannot open admission');
  };
  const error=examine();
  assert.deepEqual(examine().retainedStage,error.retainedStage);
  const workerWire=recovery.encodeRecoveryCheckFailure(error);
  const gate=recovery.createRecoveryPointGate(options,{required:true,canCheck:()=>true,schedule:()=>{},
    check:()=>{throw recovery.decodeRecoveryCheckFailure(workerWire);}});
  await gate.attempt();
  assert.equal(gate.blocked(),true);
  const server=fs.readFileSync(new URL("./server.mjs",import.meta.url),"utf8");
  assert.match(server,/pathname==='\/service-check'[\s\S]{0,80}adminOperator\(req\)/);
  assert.equal((server.match(/recoveryPoint\.status\(\{owner:true\}\)/g)??[]).length,1);
  assert.equal(gate.status({owner:true}).retained_stage.receipt_id,error.retainedStage.receipt_id);
  assert.equal(gate.status({owner:true}).retained_stage.next_action,'provide_qualified_recovery_point_or_confirmed_custody_repair_then_retry');
  for(const plain of [gate.status(),gate.problem()]) {
    assert.doesNotMatch(JSON.stringify(plain),new RegExp(error.retainedStage.receipt_id));
    assert.doesNotMatch(plain.message??plain.error,/run .dalan backup|discard|remove/i);
  }
  assert.equal(fs.readFileSync(file,'utf8'),'unverified fixture bytes');
  fs.renameSync(file,path.join(root,'kept-original'));
  fs.writeFileSync(file,'another fixture object');
  assert.notEqual(examine().retainedStage.receipt_id,error.retainedStage.receipt_id);
  assert.equal(fs.readFileSync(path.join(root,'kept-original'),'utf8'),'unverified fixture bytes');
  const malformed=recovery.decodeRecoveryCheckFailure('{"code":"recovery_point_unverified","retained_stage":{"state":"verified","receipt_id":"fake"}}');
  assert.equal(malformed.retainedStage,undefined);
  assert.equal(fs.existsSync(dbFile),false);
});
