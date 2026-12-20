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
  assert.deepEqual(got,{purged:['healthy'],inventory_complete:false,deferred:[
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
