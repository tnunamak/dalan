import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

// Use the real predicate and each real entry check with only inert journal I/O.
test('committed retention needs the same proof shape at startup, admission and recovery',()=>{
  const source=name=>fs.readFileSync(new URL('../src/'+name,import.meta.url),'utf8');
  const pick=(text,from,to)=>text.slice(text.indexOf(from),to===undefined?undefined:text.indexOf(to)).replaceAll('export ','');
  const fence=pick(source('update-fence.mjs'),'export const COMMITTED_RETENTION_PHASE');
  const admission=pick(source('service-update-gate.mjs'),'export function updateWindowOpen','// The checks `dalan service recover`');
  const recovery=pick(source('service-update.mjs'),'function readJournal(home)','// Going back to the saved state');
  let record;
  const pretendFs={readFileSync:()=>JSON.stringify(record),lstatSync:()=>({isFile:()=>true,isSymbolicLink:()=>false,mode:0o600})};
  const api=Function('fs','path','JOURNAL','automaticRecoveryHeld','sameHome','realHome','unitPath','fail','restoreRecoveryRequired',
    fence+admission+recovery+'\nreturn {checkUpdateFence, updateWindowOpen, readJournal};')(
    pretendFs,path,'update-transaction.json',()=>false,(a,b)=>a===b,p=>p,()=>assert.fail('fixture uses no unit path'),
    reason=>{throw new Error(reason);},()=>new Error('restore_recovery_required'));
  const home='/fixture',version='1.2.3';
  const setup={phase:'committed_retaining',fence_release:version,home,
    oldReceipt:{home,schema_version:1,unit:'fixture',platform:'darwin'},
    oldRepo:'/fixture/old',oldVersion:'1.2.2',snapshot:'/fixture/update-backup/snapshot',unitFile:null,oldCatalogs:{}};
  record=setup;
  assert.throws(()=>api.checkUpdateFence({home,version}),/update_fence_unreadable/);
  assert.equal(api.updateWindowOpen(home,{onAbandoned:()=>assert.fail('not a recoverable handoff phase')}),true);
  assert.throws(()=>api.readJournal(home),/restore_recovery_required/);
  for(const backup_migration of [null,{}]){
    record={...setup,backup_migration};
    assert.doesNotThrow(()=>api.checkUpdateFence({home,version}));
    assert.throws(()=>api.checkUpdateFence({home,version:'1.2.2'}),/update_fence_mismatch/);
    assert.equal(api.updateWindowOpen(home,{onAbandoned:()=>assert.fail('not a recoverable handoff phase')}),false);
    assert.deepEqual(api.readJournal(home).tx.backup_migration,backup_migration);
  }
  record={...setup,phase:'committed'};
  assert.doesNotThrow(()=>api.checkUpdateFence({home,version}));
  assert.equal(api.updateWindowOpen(home,{onAbandoned:()=>assert.fail('not a recoverable handoff phase')}),false);
  assert.equal(api.readJournal(home).tx.phase,'committed');
});
