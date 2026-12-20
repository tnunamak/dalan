import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { dbBackupCommand } from '../src/db-backup-cli.mjs';
import { setAutoUpdate } from '../src/service-auto-update.mjs';
import { requireUpgradeCustody } from '../src/service-recovery-custody.mjs';
import { updateWindowOpen } from '../src/service-update-gate.mjs';
import { acquireUpdateLock } from '../src/service-update-lock.mjs';
import { requireManagedSchemaHostBoundary, writeManagedSchemaHoldUnderLock } from '../src/managed-schema-fence.mjs';
import { recoverService, updateService } from '../src/service-update.mjs';
import { installService, serviceMain, uninstallService } from '../src/service.mjs';
import { checkUpdateFence } from '../src/update-fence.mjs';

const stages=['freeze-requested','draining','frozen','capture','sealed','restore-one','restore-two',
  'rehearsal','proof-ready','old-stopping','old-stopped','candidate-selected','migration','health',
  'commit-recorded','rollback-stage','rollback-ready','rollback-selected','blocked'];
const typed={code:'update_in_progress'};
const moduleUrl=new URL('../src/update-fence.mjs',import.meta.url).href;
function homeFixture(t){
  const home=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'dalan-schema-admission-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  return home;
}
function record(home,phase){
  fs.writeFileSync(path.join(home,'managed-schema-fence.json'),JSON.stringify({
    V:1,id:'ab'.repeat(16),phase,sequence:1,
    oldGeneration:'aa'.repeat(32),candidate:'bb'.repeat(32),
  }),{mode:0o600});
}

test('I2/I5 owner backup and restore refuse before touching state at every active schema stage',t=>{
  const home=homeFixture(t);
  const cfg={dbFile:path.join(home,'missing.db'), configRoot:path.join(home,'missing-config'),
    bridgeHome:home,json:true,isRunning:()=>assert.fail('must not probe a writer'),witnessRoot:path.join(home,'missing-witness')};
  for(const stage of stages){
    record(home,stage);
    assert.throws(()=>dbBackupCommand('backup',[],cfg),typed,'backup at '+stage);
    assert.throws(()=>dbBackupCommand('restore',['missing.tgz','--yes'],cfg),typed,'restore at '+stage);
    assert.throws(()=>dbBackupCommand('restore',['missing.tgz','--archive',path.join(home,'archive.db')],cfg),typed,'archive admission at '+stage);
    assert.deepEqual(fs.readdirSync(home),['managed-schema-fence.json']);
  }
});
test('I2 a competing updater and participating timer refuse before touching manager, receipt or registry',async t=>{
  const home=homeFixture(t);
  record(home,'draining');
  assert.throws(()=>acquireUpdateLock(home),typed);
  const no=()=>assert.fail('service supervisor or release discovery was reached');
  await assert.rejects(updateService({home},{latestRelease:no,controlService:no}),typed);
  await assert.rejects(updateService({home,check:true},{latestRelease:no}),typed);
  await assert.rejects(setAutoUpdate({home,enabled:true},{platform:'linux',spawn:no}),typed);
  assert.deepEqual(fs.readdirSync(home),['managed-schema-fence.json']);
});
test('I5 an already-running server gate closes; restarted staged or same version refuses before opening state',t=>{
  const home=homeFixture(t);
  assert.equal(updateWindowOpen(home),false);
  record(home,'freeze-requested');
  assert.equal(updateWindowOpen(home,{onAbandoned:()=>assert.fail('legacy recovery cannot clear schema fence')}),true);
  for(const version of ['0.9.92','0.9.95'])assert.throws(()=>checkUpdateFence({home,version}),typed);
  const restarted=spawnSync(process.execPath,['--input-type=module','-e',
    'import {checkUpdateFence} from '+JSON.stringify(moduleUrl)+';try{checkUpdateFence({home:process.argv[1],version:"0.9.95"});process.exitCode=0;}catch(e){console.error(e.code);process.exitCode=77;}',home],
    {encoding:'utf8',timeout:4000});
  assert.equal(restarted.status,77,restarted.stderr);
  assert.match(restarted.stderr,/^update_in_progress\s*$/u);
});
test('I5 ambiguous or interrupted schema state remains fenced with no authority to remove it',t=>{
  const home=homeFixture(t), file=path.join(home,'managed-schema-fence.json');
  fs.writeFileSync(file,'torn',{mode:0o600});
  assert.equal(updateWindowOpen(home),true);
  assert.throws(()=>checkUpdateFence({home,version:'0.9.95'}),typed);
  fs.rmSync(file);
  fs.symlinkSync(path.join(home,'absent'),file);
  assert.equal(updateWindowOpen(home),true);
  assert.throws(()=>checkUpdateFence({home,version:'0.9.95'}),typed);
  assert.equal(fs.lstatSync(file).isSymbolicLink(),true);
});
test('I1 custody gate still requires full separate recovery evidence',t=>{
  const home=homeFixture(t);
  const file=path.join(home,'fixture.db'), db=new DatabaseSync(file);
  db.exec('PRAGMA user_version=90');
  db.close();
  assert.throws(()=>requireUpgradeCustody(file,{schema_from:90,schema_to:92,ok:true}),
    {code:'upgrade_custody_unverified'});
});

test('I5/I9 a holder persists a private sequence-pinned hold; losing the process lock does not clear it',t=>{
  const home=homeFixture(t);
  const unlock=acquireUpdateLock(home);
  const oldGeneration='aa'.repeat(32), candidate='bb'.repeat(32), id='ab'.repeat(16);
  const first={V:1,id,phase:'freeze-requested',sequence:1,oldGeneration,candidate};
  try{
    assert.throws(()=>writeManagedSchemaHoldUnderLock(home,first,()=>{}),{code:'update_lock_required'});
    const different=homeFixture(t);
    assert.throws(()=>writeManagedSchemaHoldUnderLock(different,first,unlock),{code:'update_lock_required'});
    writeManagedSchemaHoldUnderLock(home,first,unlock);
    assert.throws(()=>writeManagedSchemaHoldUnderLock(home,{...first,phase:'draining',sequence:3},unlock),typed);
    assert.throws(()=>writeManagedSchemaHoldUnderLock(home,{...first,candidate:'cc'.repeat(32),sequence:2},unlock),typed);
    assert.throws(()=>writeManagedSchemaHoldUnderLock(home,{...first,phase:'frozen',sequence:2},unlock),typed);
    writeManagedSchemaHoldUnderLock(home,{...first,phase:'draining',sequence:2},unlock);
    assert.throws(()=>writeManagedSchemaHoldUnderLock(home,{...first,phase:'freeze-requested',sequence:3},unlock),typed);
  }finally{unlock();}
  const marker=path.join(home,'managed-schema-fence.json');
  assert.equal(fs.lstatSync(marker).mode&0o777,0o600);
  assert.equal(JSON.parse(fs.readFileSync(marker)).sequence,2);
  assert.throws(()=>writeManagedSchemaHoldUnderLock(home,{...first,phase:'frozen',sequence:3},unlock),{code:'update_lock_required'});
  assert.throws(()=>checkUpdateFence({home,version:'0.9.92'}),typed);
  assert.throws(()=>acquireUpdateLock(home),typed);
});
test('I2 no existing supervisor, same-UID legacy timer, or caller data qualifies a schema cutover',()=>{
  for(const platform of ['linux','darwin','win32'])
    assert.throws(()=>requireManagedSchemaHostBoundary({platform,claimedCustodian:true}),
      {code:'upgrade_host_boundary_unverified'});
});

test('I5 actual forced termination at each durable marker leaves participating current code fenced',async t=>{
  const hold=new URL('../src/managed-schema-fence.mjs',import.meta.url).href;
  const lock=new URL('../src/service-update-lock.mjs',import.meta.url).href;
  const childCode=`
import { writeManagedSchemaHoldUnderLock } from ${JSON.stringify(hold)};
import { acquireUpdateLock } from ${JSON.stringify(lock)};
const [home,phases]=process.argv.slice(1);
const release=acquireUpdateLock(home);
process.on('exit',release);
for(const [i,phase] of JSON.parse(phases).entries())
  writeManagedSchemaHoldUnderLock(home,{V:1,id:'12'.repeat(16),phase,sequence:i+1,
    oldGeneration:'aa'.repeat(32),candidate:'bb'.repeat(32)},release);
process.on('message',()=>{}); // Keep the worker alive until the test terminates it.
process.send('durable');
`;
  for (const phase of stages) {
    const home=homeFixture(t);
    const rollback=stages.slice(stages.indexOf('rollback-stage'),stages.indexOf('blocked'));
    const forward=stages.slice(0,stages.indexOf('rollback-stage'));
    const steps=phase==='blocked'?['freeze-requested','blocked']:rollback.includes(phase)
      ? [...forward.slice(0,forward.indexOf('candidate-selected')+1),...rollback.slice(0,rollback.indexOf(phase)+1)]
      : forward.slice(0,forward.indexOf(phase)+1);
    const child=spawn(process.execPath,['--input-type=module','-e',childCode,home,JSON.stringify(steps)],
      {stdio:['ignore','ignore','inherit','ipc']});
    const exit=once(child,'exit');
    try {
      const done=await Promise.race([once(child,'message').then(([x])=>x),exit.then(()=> 'exited early')]);
      assert.equal(done,'durable',phase);
      child.kill('SIGKILL');
      const [,signal]=await exit;
      assert.equal(signal,'SIGKILL');
      assert.equal(fs.readFileSync(path.join(home,'managed-schema-fence.json'),'utf8').includes('"phase":"'+phase+'"'),true);
      assert.throws(()=>checkUpdateFence({home,version:'0.9.95'}),typed);
    } finally {
      if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
      await exit;
    }
  }
});
test('I5 real server startup refuses a schema hold before opening a Store',t=>{
  const home=homeFixture(t);
  record(home,'blocked');
  const child=spawnSync(process.execPath,[new URL('../src/server.mjs',import.meta.url).pathname],{
    env:{PATH:process.env.PATH,HOME:home,NODE_ENV:'test',DALAN_AUTH_MODE:'builtin',DALAN_BIND_HOST:'127.0.0.1',DALAN_PORT:'0'},
    encoding:'utf8',timeout:5000,
  });
  assert.equal(child.status,1,child.stderr);
  assert.match(child.stderr,/startup: A managed schema update has fenced writes/u);
  assert.equal(fs.existsSync(path.join(home,'.local/share/dot-bridge/bridge.db')),false);
});

test('I2/I5 owner JSON commands expose the typed refusal and pre-start recovery keeps the hold',async t=>{
  const home=homeFixture(t);record(home,'blocked');
  const out=recoverService({home,automatic:true});
  assert.equal(out.outcome,'held');
  assert.equal(out.code,'update_in_progress');
  await assert.rejects(serviceMain(['install','--home',home,'--repair-restored-home','--confirm-same-home']),typed);
  for(const argv of [['backup'],['restore','missing.tgz','--yes']]){
    const r=spawnSync(process.execPath,[new URL('../bin/dalan.mjs',import.meta.url).pathname,...argv,'--json'],{
      env:{PATH:process.env.PATH,HOME:home,DALAN_HOME:home,NODE_ENV:'test'},encoding:'utf8',timeout:5000,
    });
    assert.equal(r.status,1,r.stderr);
    assert.equal(JSON.parse(r.stderr).code,'update_in_progress');
  }
  assert.deepEqual(fs.readdirSync(home),['managed-schema-fence.json']);
});

function publishFixtureHold(home){
  const lock=acquireUpdateLock(home);
  try {
    writeManagedSchemaHoldUnderLock(home,{V:1,id:'fe'.repeat(16),phase:'freeze-requested',sequence:1,
      oldGeneration:'3'.repeat(64),candidate:'4'.repeat(64)},lock);
  } finally { lock(); }
}
test('install, receiptless uninstall, and binding repair reject a hold published after their last old admission read',async t=>{
  for(const [name,checks,run] of [
    ['install',2,home=>installService({home,writeUnitsOnly:true},{platform:'unexpected-admission'})],
    ['receiptless uninstall',1,home=>uninstallService({home,revoke:[]},{env:{...process.env,XDG_CONFIG_HOME:path.join(home,'xdg')}})],
    ['binding repair',1,home=>serviceMain(['install','--home',home,'--repair-restored-home','--confirm-same-home'])],
  ]){
    const home=homeFixture(t),marker=path.join(home,'managed-schema-fence.json');
    const stat=fs.lstatSync;
    let calls=0,injected=false;
    const mock=t.mock.method(fs,'lstatSync',(file,options)=>{
      if(file===marker&&!injected&&++calls===checks){
        injected=true;
        publishFixtureHold(home);
        // Return the stale absence to the caller's original assert.
        throw Object.assign(new Error('fixture stale absence'),{code:'ENOENT'});
      }
      return stat(file,options);
    });
    try{ await assert.rejects(run(home),typed,name); }finally{mock.mock.restore();}
    assert.ok(injected,'no race at '+name);
    assert.ok(fs.existsSync(marker));
    assert.equal(fs.existsSync(path.join(home,'current')),false);
  }
});
test('check-only update refuses if a hold is published while registry lookup is in flight',async t=>{
  const home=homeFixture(t),repo=path.join(home,'fixture-package'),cfg=path.join(home,'.config/dot-bridge');
  fs.mkdirSync(repo,{recursive:true,mode:0o700});
  fs.mkdirSync(cfg,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(repo,'package.json'),'{"version":"0.9.94"}');
  fs.writeFileSync(path.join(cfg,'service-install.json'),JSON.stringify({schema_version:1,home,unit:'dalan-fixture.service',repo,node:process.execPath,unit_dir:home}),{mode:0o600});
  let fetched=false;
  await assert.rejects(updateService({home,check:true},{
    latestRelease:async()=>{fetched=true;publishFixtureHold(home);return {name:'@tnunamak/dalan',version:'0.9.95'};},
  }),typed);
  assert.ok(fetched);
  assert.equal(fs.existsSync(path.join(home,'update-result.json')),false);
});
