import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { backupDatabase } from '../src/db-backup.mjs';
import { dbBackupCommand } from '../src/db-backup-cli.mjs';
import { settle, submitAfter } from '../src/held-followups.mjs';

test('restore counts and identifies jobs still waiting for another job',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-restore-held-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const home=path.join(dir,'home'), data=path.join(home,'.local/share/dalan');
  fs.mkdirSync(data,{recursive:true,mode:0o700});
  const dbFile=path.join(data,'bridge.db'), witnessRoot=path.join(dir,'witness');
  const prior='fixture-restore-prior', inCopy='fixture-waiting-in-copy', missing='fixture-waiting-after-copy';
  const token='fixture owner';
  const job=request_id=>({request_id,schema_version:1,brief:'Read the result',inputs:[],expected_output:'Findings',execution_scope:'read-only'});
  const hold=(store,id)=>submitAfter(store,{assignment:job(id),owner_token:token,after:{prior_id:prior,prior_token:token}});
  let store=new Store(dbFile);
  store.submit(job(prior),{mode:'none'},null,token);
  assert.equal(hold(store,inCopy).status,'held');
  store.settlement.drain();
  store.db.close();
  const {path:copy}=backupDatabase(dbFile,{witnessRoot});
  store=new Store(dbFile);
  assert.equal(hold(store,missing).status,'held');
  store.db.close();
  const options={dbFile,bridgeHome:home,witnessRoot,isRunning:()=>false};
  const {result:plan}=dbBackupCommand('restore',[copy],{...options,json:true});
  assert.equal(plan.backup.jobs,2);
  assert.equal(plan.current.jobs,3);
  assert.equal(plan.jobs_not_in_backup,1);
  assert.deepEqual(plan.waiting_jobs_not_in_backup,[missing]);
  const {result:text}=dbBackupCommand('restore',[copy],options);
  assert.match(text,/waiting for another job.*fixture-waiting-after-copy/);

  // The same job has a later assignment date once its turn comes.
  store=new Store(dbFile);
  store.submit(job(inCopy),{mode:'none'},null,token);
  settle(store,inCopy,'released');
  store.db.close();
  const {result:released}=dbBackupCommand('restore',[copy],{...options,json:true});
  assert.equal(released.current.jobs,3);
  assert.equal(released.jobs_not_in_backup,1);
  assert.deepEqual(released.waiting_jobs_not_in_backup,[missing]);
});
