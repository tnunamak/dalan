import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store,SUPPORTED_SCHEMA_VERSION as supported} from '../src/store.mjs';
import {backupDatabase,listCopies,restoreDatabase} from '../src/db-backup.mjs';
import {openSealed,readOwnerKey,readSealedHeader,sealFile,snapshotKey} from '../src/upgrade-snapshot.mjs';
import {createAcceptedRecoveryReplay,createRecoveryPointGate,verifyServiceRecoveryPoint} from '../src/service-recovery-point.mjs';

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

for(const mode of ['SIGTERM','SIGINT','normal']) test('shutdown stops the owned recovery child: '+mode,{skip:process.platform==='win32'},async t=>{
  const h=setup(t),socketPath=path.join(h.home,'write.sock');
  let peer,supervisor;
  const server=createServer();
  t.after(()=>{peer?.destroy();if(supervisor?.exitCode===null&&supervisor.signalCode===null)supervisor.kill();server.close();});
  server.listen(socketPath);
  await once(server,'listening');
  const joined=once(server,'connection',{signal:AbortSignal.timeout(5000)});
  const verify=new URL('../src/service-recovery-point.mjs',import.meta.url).href;
  const signals=new URL('../src/shutdown-signal.mjs',import.meta.url).href;
  const childSource=`const socket=require('node:net').connect(process.argv[1],()=>socket.write('ready'));socket.on('end',()=>process.exit(0));`;
  const supervisorSource=`
    import {execFile} from 'node:child_process';
    import {runIsolatedRecoveryCheck,stopRecoveryChecks} from ${JSON.stringify(verify)};
    import {logShutdownSignals} from ${JSON.stringify(signals)};
    logShutdownSignals(()=>{},{beforeExit:stopRecoveryChecks});
    runIsolatedRecoveryCheck({},(_file,_args,options,done)=>
      execFile(process.execPath,['-e',${JSON.stringify(childSource)},process.argv[1]],options,done)).catch(()=>{});
    process.on('message',()=>process.exit(0));`;
  supervisor=spawn(process.execPath,['--input-type=module','-e',supervisorSource,socketPath],{stdio:['ignore','ignore','ignore','ipc']});
  const exited=once(supervisor,'exit',{signal:AbortSignal.timeout(5000)});
  // Attach handlers immediately so an early supervisor exit cannot become an unhandled rejection.
  void exited.catch(()=>{});
  [peer]=await joined;
  const [chunk]=await once(peer,'data',{signal:AbortSignal.timeout(5000)});
  assert.equal(chunk.toString(),'ready');
  const closed=once(peer,'close',{signal:AbortSignal.timeout(5000)});
  if(mode==='normal')supervisor.send('exit'); else supervisor.kill(mode);
  const [[code,signal]]=await Promise.all([exited,closed]);
  assert.equal(signal,mode==='normal'?null:mode);
  assert.equal(code,mode==='normal'?0:null);
});

for(const mode of ['SIGTERM','SIGINT','normal','direct-kill']) test('shutdown stops a nested synchronous restore check: '+mode,{skip:process.platform==='win32'},async t=>{
  const h=setup(t),socketPath=path.join(h.home,'nested.sock');
  let peer,supervisor;
  const server=createServer();
  t.after(()=>{peer?.destroy();if(supervisor?.exitCode===null&&supervisor.signalCode===null)supervisor.kill();server.close();});
  server.listen(socketPath);
  await once(server,'listening');
  const joined=once(server,'connection',{signal:AbortSignal.timeout(5000)});
  const verify=new URL('../src/service-recovery-point.mjs',import.meta.url).href;
  const signals=new URL('../src/shutdown-signal.mjs',import.meta.url).href;
  const watcher=new URL('../src/restore-check-watch.mjs',import.meta.url).href;
  const nested=`
    import {existsSync} from 'node:fs';
    import {connect} from 'node:net';
    if(existsSync(new URL(${JSON.stringify(watcher)}))) (await import(${JSON.stringify(watcher)})).watchRestoreParent(4);
    const socket=connect(process.argv[1],()=>socket.write('ready',()=>{
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,4000);
      socket.end();
    }));`;
  const direct=`
    import {spawnSync} from 'node:child_process';
    spawnSync(process.execPath,['--input-type=module','-e',${JSON.stringify(nested)},process.argv[1]],
      {stdio:['ignore','pipe','pipe','ignore','pipe'],timeout:5000});`;
  const supervisorSource=`
    import {execFile} from 'node:child_process';
    import {runIsolatedRecoveryCheck,stopRecoveryChecks} from ${JSON.stringify(verify)};
    import {logShutdownSignals} from ${JSON.stringify(signals)};
    logShutdownSignals(()=>{},{beforeExit:stopRecoveryChecks});
    let child;
    runIsolatedRecoveryCheck({},(_file,_args,options,done)=>
      child=execFile(process.execPath,['--input-type=module','-e',${JSON.stringify(direct)},process.argv[1]],options,done)).catch(()=>{});
    process.on('message',mode=>{
      if(mode==='direct-kill'){ child.once('exit',()=>process.exit(0));child.kill('SIGKILL'); }
      else process.exit(0);
    });`;
  supervisor=spawn(process.execPath,['--input-type=module','-e',supervisorSource,socketPath],{stdio:['ignore','ignore','ignore','ipc']});
  const exited=once(supervisor,'exit',{signal:AbortSignal.timeout(5000)});
  void exited.catch(()=>{});
  [peer]=await joined;
  const [chunk]=await once(peer,'data',{signal:AbortSignal.timeout(5000)});
  assert.equal(chunk.toString(),'ready');
  const closed=once(peer,'close',{signal:AbortSignal.timeout(1500)});
  if(mode==='normal'||mode==='direct-kill')supervisor.send(mode);else supervisor.kill(mode);
  await Promise.all([exited,closed]);
});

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
  const files=[h.dbFile,`${h.dbFile}-wal`];
  const measured=2*files.reduce((sum,file)=>sum+(fs.statSync(file,{throwIfNoEntry:false})?.size??0),0);
  assert.equal(gate.status().backup_minimum_free_bytes,measured);
  assert.equal(gate.problem().backup_minimum_free_bytes,measured);
  assert.match(gate.problem().error,/bytes of free disk/);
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

test('recovery permits only resume the exact still-held body and never admit a new submit', async t=>{
  const h=setup(t), replay=createAcceptedRecoveryReplay();
  const gate=createRecoveryPointGate(h,{required:true,canCheck:()=>false});
  let stillHeld=true;
  const old={assignment:{request_id:'already-held',brief:'durable intent'}};
  assert.throws(()=>gate.assertOpen(),{code:'recovery_point_unverified'});
  assert.equal(replay.accept(undefined,JSON.stringify(old))(),false);
  await replay.send(old,()=>stillHeld,async permit=>{
    assert.equal(replay.accept(permit,JSON.stringify({...old,unsafeNewIntent:true}))(),false);
    const exact=replay.accept(permit,JSON.stringify(old));
    assert.equal(exact(),true);
    assert.equal(replay.accept(permit,JSON.stringify(old))(),false);
    stillHeld=false;
    assert.equal(exact(),false);
    assert.throws(()=>gate.assertOpen(),{code:'recovery_point_unverified'});
  });
});

test('a killed managed check loses temporary scratch without losing a qualifying sealed point', t=>{
  for(const signalledAfterBackup of [false,true]){
    const h=setup(t);
    const managed=path.join(h.data,'.service-recovery-work');
    const script=`
      import fs from 'node:fs';
      import path from 'node:path';
      import {verifyServiceRecoveryPoint} from ${JSON.stringify(new URL('../src/service-recovery-point.mjs',import.meta.url).href)};
      import {backupDatabase,restoreDatabase} from ${JSON.stringify(new URL('../src/db-backup.mjs',import.meta.url).href)};
      const h=JSON.parse(process.argv[1]), full=process.argv[2]==='true';
      verifyServiceRecoveryPoint(h,{
        backup(db,options){
          if(full)return backupDatabase(db,options);
          fs.writeFileSync(path.join(options.scratchDirectory,'pending-fixture'),'disposable bytes');
          fs.writeFileSync(options.out,'incomplete fixture');
          process.kill(process.pid,'SIGKILL');
        },
        preview(db,file,options){
          const proof=restoreDatabase(db,file,options);
          fs.writeFileSync(path.join(options.scratchDirectory,'pending-fixture'),'disposable bytes');
          process.kill(process.pid,'SIGKILL');
          return proof;
        }
      });
    `;
    const child=spawnSync(process.execPath,['--input-type=module','-e',script,JSON.stringify(h),String(signalledAfterBackup)],
      {encoding:'utf8',timeout:12000});
    assert.equal(child.signal,'SIGKILL',child.stderr);
    assert.equal(fs.existsSync(path.join(managed,'scratch','pending-fixture')),true);
    assert.equal(listCopies(h.dbFile,supported).length,0,'an interrupted candidate is not a retained backup');
    assert.equal(fs.readdirSync(path.join(managed,'candidate')).length,1);
    const proof=verifyServiceRecoveryPoint(h,signalledAfterBackup
      ?{backup:()=>assert.fail('the sealed candidate from the killed check must be recovered')}:undefined);
    assert.equal(fs.existsSync(path.join(managed,'scratch')),false);
    assert.equal(fs.readdirSync(path.join(managed,'candidate')).length,0);
    assert.equal(listCopies(h.dbFile,supported).length,1);
    assert.equal(restoreDatabase(h.dbFile,proof.file,h).witness.ok,true);
  }
});

test('a pre-created recovery work folder with mode 0755 is repaired and then verifies', t=>{
  const h=setup(t);
  const managed=path.join(h.data,'.service-recovery-work');
  fs.mkdirSync(path.join(managed,'candidate'),{recursive:true});
  fs.chmodSync(managed,0o755); fs.chmodSync(path.join(managed,'candidate'),0o755);
  const proof=verifyServiceRecoveryPoint(h);
  assert.equal(fs.lstatSync(managed).mode&0o777,0o700);
  assert.equal(fs.lstatSync(path.join(managed,'candidate')).mode&0o777,0o700);
  assert.equal(restoreDatabase(h.dbFile,proof.file,h).witness.ok,true);
  assert.equal(listCopies(h.dbFile,supported).length,1);
});

test('stale staged entries the service wrote are cleared, and a foreign staged entry names its path', t=>{
  const h=setup(t);
  const staged=path.join(h.data,'.service-recovery-work','candidate');
  fs.mkdirSync(staged,{recursive:true,mode:0o700});
  for(const stamp of ['20200101-000000','20200102-000000'])
    fs.writeFileSync(path.join(staged,`bridge.db.backup-${stamp}.bak`),'stale incomplete fixture',{mode:0o600});
  const proof=verifyServiceRecoveryPoint(h);
  assert.deepEqual(fs.readdirSync(staged),[]);
  assert.equal(restoreDatabase(h.dbFile,proof.file,h).witness.ok,true);

  const h2=setup(t);
  const staged2=path.join(h2.data,'.service-recovery-work','candidate');
  fs.mkdirSync(staged2,{recursive:true,mode:0o700});
  const foreign=path.join(staged2,'not-a-backup.txt');
  fs.writeFileSync(foreign,'foreign fixture',{mode:0o600});
  assert.throws(()=>verifyServiceRecoveryPoint(h2),
    error=>error.code==='recovery_point_unverified'&&error.message.includes(foreign)&&/remove/i.test(error.message));
  assert.equal(fs.existsSync(foreign),true,'a foreign entry is named, never deleted');
});

test('a published copy that fails the post-publish recheck is kept with a recorded reason and not duplicated', t=>{
  const h=setup(t);
  let previews=0;
  assert.throws(()=>verifyServiceRecoveryPoint(h,{preview:(db,file,options)=>{
    previews++;
    // The staged candidate certifies; the published path then fails its recheck.
    if(previews>1)return {witness:{ok:false,generation:0}};
    return restoreDatabase(db,file,options);
  }}),error=>error.code==='recovery_point_unverified'&&/kept/.test(error.message));
  const copies=listCopies(h.dbFile,supported);
  assert.equal(copies.length,1,'the published copy is kept, not deleted');
  const note=JSON.parse(fs.readFileSync(path.join(h.data,'.service-recovery-work','last-publish-note.json'),'utf8'));
  assert.equal(note.file,path.basename(copies[0].path));
  assert.match(note.reason,/recheck/);
  const proof=verifyServiceRecoveryPoint(h,{backup:()=>assert.fail('the kept copy must be reused')});
  assert.equal(proof.file,copies[0].path);
  assert.equal(listCopies(h.dbFile,supported).length,1,'repeated checks do not accumulate copies');
});

test('publishing content identical to an existing copy reuses it instead of adding another', t=>{
  const h=setup(t);
  const first=verifyServiceRecoveryPoint(h);
  let raced=false;
  const proof=verifyServiceRecoveryPoint(h,{
    // Live state moved while the retained copy was first rechecked, so the
    // check stages a candidate whose bytes match the copy already published.
    preview:(db,file,options)=>{
      if(file===first.file&&!raced){raced=true;return {witness:{ok:false,generation:0}};}
      return restoreDatabase(db,file,options);
    },
    backup:(db,{out})=>{fs.copyFileSync(first.file,out);fs.chmodSync(out,0o600);return {path:out};}
  });
  assert.equal(proof.file,first.file);
  assert.equal(listCopies(h.dbFile,supported).length,1,'identical content must not accumulate a second copy');
});
