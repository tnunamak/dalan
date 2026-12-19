import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Store, SUPPORTED_SCHEMA_VERSION } from '../src/store.mjs';
import { backupDatabase, restoreDatabase } from '../src/db-backup.mjs';
import { acquirePrivateLock } from '../src/service-update-lock.mjs';

const stopped={ActiveState:'inactive',SubState:'dead',MainPID:'0',InvocationID:'',ControlGroup:''};
function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-writer-fence-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const data=path.join(home,'.local/share/dalan'), unit_dir=path.join(home,'units'),unit='fixture.service',fragment=path.join(unit_dir,unit);
  for(const dir of [data,unit_dir])fs.mkdirSync(dir,{recursive:true,mode:0o700});
  fs.writeFileSync(fragment,'private fake supervisor unit');
  const receipt={home,unit_dir,unit,platform:'linux'};
  const writer={home,data,unit,fragment,pid:501,start:'1234',group:'/user/fixture.service',invocation:'1'.repeat(32),
    boot:'00000000-0000-0000-0000-000000000000',namespace:'pid:[42]',incarnation:'fixture-old'};
  const state={service:{Id:unit,FragmentPath:fragment,LoadState:'loaded',DropInPaths:'',NeedDaemonReload:'no',KillMode:'control-group',
    ActiveState:'active',SubState:'running',MainPID:String(writer.pid),InvocationID:writer.invocation,ControlGroup:writer.group},
    host:{boot:writer.boot,namespace:writer.namespace,proc:{pid:writer.pid,start:writer.start,namespace:writer.namespace,group:writer.group}},empty:true};
  const record=next=>fs.writeFileSync(path.join(home,'.service-writer.json'),JSON.stringify(next),{mode:0o600});
  record(writer);
  const options={receipt,supervisor:()=>({...state.service}),observeKernel:()=>({...state.host}),empty:group=>group===writer.group&&state.empty};
  const stop=()=>{Object.assign(state.service,stopped);state.host.proc=null;};
  return { home,data,state,stop,writer,record,options };
}

test('snapshot authority needs both a sealed drain and exact supervisor/writer stop',async t=>{
  const gate=await import('../src/service-writer-fence.mjs');
  const f=fixture(t);
  const capture=()=>gate.captureRunningWriter(f.home,f.options);
  assert.deepEqual(capture(),f.writer);
  let sawStop=false;
  const stopIfSealed=drain=>{gate.assertSealedDrain(drain);sawStop=true;};
  assert.throws(()=>stopIfSealed({phase:'sealed',in_flight_at_seal:{admitted_in_flight:0,delivery_in_flight:0,host_checks_unverified:1}}),{code:'update_drain_unverified'});
  assert.equal(sawStop,false);
  stopIfSealed({phase:'sealed',in_flight_at_seal:{admitted_in_flight:0,delivery_in_flight:0,host_checks_unverified:0}});
  assert.equal(sawStop,true);
  const fence=(opts={})=>gate.takeStoppedWriterFence(f.home,{...f.options,expected:f.writer,...opts});
  assert.throws(()=>fence(),{code:'old_writer_unverified'},'successful control return alone cannot attest stop');
  f.stop();
  f.state.empty=false;
  assert.throws(()=>fence(),{code:'old_writer_unverified'},'old scope still populated');
  f.state.empty=true;
  for(const [property,value] of [['FragmentPath','/foreign.service'],['InvocationID','2'.repeat(32)],['NeedDaemonReload','yes'],['DropInPaths','foreign.conf']]) {
    const old=f.state.service[property];
    f.state.service[property]=value;
    assert.throws(()=>fence(),{code:'old_writer_unverified'});
    f.state.service[property]=old;
  }
  f.state.host.namespace='pid:[43]';
  assert.throws(()=>fence(),{code:'old_writer_unverified'});
  f.state.host.namespace=f.writer.namespace;
  const held=acquirePrivateLock(path.join(f.data,'home-owner.sqlite'),'fixture writer is still running');
  try { assert.throws(()=>fence(),{code:'old_writer_unverified'}); } finally { held(); }
  assert.throws(()=>fence({dbFile:path.join(f.home,'other.db')}),{code:'old_writer_unverified'});
  const qualified=fence({dbFile:path.join(f.data,'bridge.db')});
  try {
    assert.deepEqual(qualified.evidence,{status:'verified',source:'systemd_user_cgroup'});
    assert.throws(()=>acquirePrivateLock(path.join(f.home,'.service-writer-lock.sqlite'),'fixture second writer blocked'),/fixture second writer blocked/);
    qualified.check();
    f.record({...f.writer,incarnation:'fixture-new'});
    assert.throws(()=>qualified.check(),{code:'old_writer_unverified'});
  } finally { qualified.release(); }
  f.record(f.writer);
  assert.throws(()=>fence({receipt:{...f.options.receipt,platform:'darwin'}}),{code:'old_writer_unverified'});
  fs.rmSync(path.join(f.home,'.service-writer.json'));
  assert.throws(()=>fence(),{code:'old_writer_unverified'},'legacy or unmanaged has no attestation');
});


test('production boundaries require positive writer proof instead of cached socket status or a stop return',()=>{
  const src=name=>fs.readFileSync(new URL(name,import.meta.url),'utf8');
  assert.match(src('../src/db-backup.mjs'),/takeStoppedWriterFence\(bridgeHome/);
  assert.match(src('../src/service-update.mjs'),/assertSealedDrain\(drain\)/);
  assert.match(src('../src/service-update.mjs'),/expected:oldWriter/);
  assert.match(src('../src/server.mjs'),/startManagedWriter\(home\)/);
});

test('a writer lock held by a separate fixture process prevents restore qualification',async t=>{
  const gate=await import('../src/service-writer-fence.mjs');
  const f=fixture(t);f.stop();
  const module=new URL('../src/service-update-lock.mjs',import.meta.url).href;
  const source=`import { acquirePrivateLock } from ${JSON.stringify(module)};
    const release=acquirePrivateLock(process.argv[1],'fixture lock held');
    process.stdout.write('held\\n');
    process.stdin.once('end',()=>release()); process.stdin.resume();`;
  const child=spawn(process.execPath,['--input-type=module','-e',source,path.join(f.data,'home-owner.sqlite')],
    {stdio:['pipe','pipe','pipe'],env:{PATH:path.dirname(process.execPath),HOME:f.home}});
  let stderr='';child.stderr.on('data',b=>{stderr+=b;});
  const exited=once(child,'close');
  try {
    const line=await new Promise((res,rej)=>{
      child.stdout.once('data',b=>res(b.toString().trim()));
      child.once('error',rej);child.once('close',code=>rej(new Error(`fixture writer exited: ${code} ${stderr}`)));
    });
    assert.equal(line,'held');
    assert.throws(()=>gate.takeStoppedWriterFence(f.home,f.options),{code:'old_writer_unverified'});
  } finally { child.stdin.end(); await exited; }
  const stoppedWriter=gate.takeStoppedWriterFence(f.home,f.options);
  stoppedWriter.release();
});


test('managed restore reads a fresh stopped-writer receipt in addition to the existing history witness',t=>{
  const f=fixture(t);
  const db=path.join(f.data,'bridge.db'), witnessRoot=path.join(f.home,'witness'), copy=path.join(f.home,'backup.bak');
  const s=new Store(db);s.db.close();
  backupDatabase(db,{out:copy,witnessRoot});
  const apply=()=>restoreDatabase(db,copy,{supported:SUPPORTED_SCHEMA_VERSION,apply:true,bridgeHome:f.home,
    writerObservations:f.options,witnessRoot,isRunning:()=>false});
  assert.throws(apply,{code:'old_writer_unverified'},'a negative cached listener check never proves stop');
  assert.equal(fs.readdirSync(f.data).some(name=>name.includes('.replaced-')),false);
  f.stop();
  const plan=apply();
  assert.equal(plan.applied,true);
  assert.equal(plan.witness.ok,true);
  assert.deepEqual(plan.restore_qualification.writer_stop,{status:'verified',source:'systemd_user_cgroup'});
});

test('a switched journal survives startup and recovers only outside the stopped unit',async t=>{
  for(const module of ['../src/service.mjs','../src/service-update.mjs'])
    assert.match(fs.readFileSync(new URL(module,import.meta.url),'utf8'),/ExecStartPre=.*service recover .*--startup-check/);
  assert.match(fs.readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8'),/assertUpdateStartup\(home\); checkUpdateFence/);
  const {recoverService,snapshotMarker}=await import('../src/service-update.mjs');
  const {serviceMain}=await import('../src/service.mjs');
  const {assertUpdateStartup,updateWindowOpen}=await import('../src/service-update-gate.mjs');
  const {acquireUpdateLock}=await import('../src/service-update-lock.mjs');
  const f=fixture(t);
  const witnessRoot=path.join(f.home,'fixture-witness');
  const prior=process.env.DALAN_WITNESS_DIR;
  process.env.DALAN_WITNESS_DIR=witnessRoot;
  t.after(()=>{if(prior===undefined)delete process.env.DALAN_WITNESS_DIR;else process.env.DALAN_WITNESS_DIR=prior;});
  const snapshot=path.join(f.home,'update-backup','snapshot'), oldRepo=path.join(f.home,'old'), candidate=path.join(f.home,'candidate');
  for(const dir of [path.join(snapshot,'.config'),path.join(snapshot,'.local','share','dalan'),oldRepo,candidate])fs.mkdirSync(dir,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(snapshot,'.config','fixture'),'saved');
  fs.mkdirSync(path.join(f.home,".config"),{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(f.home,'.config','fixture'),'candidate');
  fs.writeFileSync(path.join(snapshot,'.snapshot-complete.json'),JSON.stringify(snapshotMarker(snapshot,{'.config':true,'.local':true})),{mode:0o600});
  const unitFile=f.writer.fragment, oldUnit=fs.readFileSync(unitFile,'utf8');
  const journalFile=path.join(f.home,'update-transaction.json'), current=path.join(f.home,'current');
  fs.symlinkSync(candidate,current);
  const journal={home:f.home,phase:'switched',oldRepo,candidate,oldVersion:'0.9.90',fence_release:'0.9.91',
    oldCatalogs:{},oldReceipt:{...f.options.receipt,schema_version:1},unitFile,oldUnit,snapshot};
  fs.writeFileSync(journalFile,JSON.stringify(journal),{mode:0o600});
  const unchanged=()=>{
    assert.deepEqual(JSON.parse(fs.readFileSync(journalFile,'utf8')),journal);
    assert.equal(fs.readlinkSync(current),candidate);
    assert.equal(fs.readFileSync(path.join(f.home,'.config','fixture'),'utf8'),'candidate');
  };
  const halted={code:'update_stopped_recovery_required'};
  const active=acquireUpdateLock(f.home);
  try {
    assert.doesNotThrow(()=>assertUpdateStartup(f.home));
    assert.deepEqual(recoverService({home:f.home,startupCheck:true}),{outcome:'update_running'});
  } finally {active();}
  const events=[];
  assert.equal(updateWindowOpen(f.home,{onAbandoned:(_home,phase)=>events.push('signal:'+phase)}),true);
  Object.assign(f.state.service,{ActiveState:'activating',SubState:'start-pre',MainPID:'0'});
  f.state.host.proc=null;
  f.state.empty=false; // the unit's own ExecStartPre is still inside its scope
  for(const flag of ['--startup-check','--quiet'])
    await assert.rejects(()=>serviceMain(['recover','--home',f.home,flag],{out:()=>assert.fail('unexpected success')}),halted);
  assert.throws(()=>assertUpdateStartup(f.home),halted,'old units without the hook must also stay held before opening a Store');
  const recover=()=>recoverService({home:f.home,writerObservations:f.options});
  assert.throws(recover,{code:'old_writer_unverified'}); unchanged();
  events.push('stop'); f.stop();
  assert.throws(recover,{code:'old_writer_unverified'}); unchanged();
  f.state.empty=true;
  f.state.service.NeedDaemonReload='yes';
  assert.throws(recover,{code:'old_writer_unverified'}); unchanged();
  events.push('reload-stopped');
  f.state.service.NeedDaemonReload='no';
  events.push('standalone-recover');
  assert.deepEqual(recover(),{outcome:'recovered'});
  assert.equal(fs.realpathSync(current),oldRepo);
  assert.equal(fs.readFileSync(path.join(f.home,'.config','fixture'),'utf8'),'saved');
  assert.equal(fs.existsSync(journalFile),false);
  events.push('reload','start');
  assert.doesNotThrow(()=>assertUpdateStartup(f.home));
  assert.deepEqual(events,['signal:switched','stop','reload-stopped','standalone-recover','reload','start']);
});
