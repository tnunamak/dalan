import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store,SUPPORTED_SCHEMA_VERSION as supported} from '../src/store.mjs';
import {backupDatabase,listCopies,restoreDatabase} from '../src/db-backup.mjs';
import {openSealed,readOwnerKey,readSealedHeader,sealFile,snapshotKey} from '../src/upgrade-snapshot.mjs';
import {createAcceptedRecoveryReplay,createRecoveryPointGate,verifyServiceRecoveryPoint} from '../src/service-recovery-point.mjs';
import * as recoveryPoint from '../src/service-recovery-point.mjs';
import {formatStatusSummary} from '../src/status-summary.mjs';

test('large Store gets enough time for a preview over the old 120-second ceiling',async t=>{
  const h=setup(t);
  const sized=path.join(h.data,'sized.db');
  fs.closeSync(fs.openSync(sized,'wx',0o600));
  fs.truncateSync(sized,2*1024**3);
  fs.writeFileSync(sized+'-wal','');
  fs.truncateSync(sized+'-wal',64*1024**2);
  const requiredMs=280_000;
  const fakeChild=(_program,_argv,options,done)=>{
    assert.ok(options.timeout>requiredMs && options.timeout<=1_800_000);
    assert.equal(options.killSignal,'SIGKILL');
    const error=options.timeout<requiredMs?new Error('simulated child deadline'):null;
    done(error,JSON.stringify({fixture:'slow preview finished'}),'');
  };
  assert.deepEqual(await recoveryPoint.runIsolatedRecoveryCheck({...h,dbFile:sized},fakeChild),
    {fixture:'slow preview finished'});
});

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

test('report-only checking and failed verification do not refuse real fixture intake',async t=>{
  const h=setup(t), timers=[];
  const gate=createRecoveryPointGate(h,{required:true,enforced:false,canCheck:()=>true,
    check:()=>verifyServiceRecoveryPoint({...h,reportOnly:true},{backup:()=>{throw new Error('fixture disk unavailable');}}),
    schedule:(fn,ms)=>timers.push({fn,ms})});
  assert.equal(gate.status().state,'checking');
  assert.equal(gate.status().enforced,false);
  assert.ok(gate.status().reason);
  const store=new Store(h.dbFile);
  const submit=id=>{
    gate.assertOpen();
    assert.equal(gate.blocked(),false,'executor/HTTP recovery refusal stays absent');
    store.submit({schema_version:1,request_id:id,brief:'fixture',inputs:[],
      expected_output:'text',execution_scope:'read-only'},{mode:'none'},null,'fixture owner');
    assert.ok(store.hasAssignment(id));
  };
  try {
    const clock=store.settlement.drain();
    if(clock.status==='unverified'&&store.settlement.readClock().reason==='anchor_missing') {
      store.settlement.attestClock('report-only fixture');store.settlement.drain();
    }
    submit('report-only-checking');
    await gate.attempt();
    assert.equal(gate.status().state,'held');
    assert.equal(gate.status().enforced,false);
    assert.ok(gate.status().reason);
    assert.doesNotMatch(gate.status().message,/new work is on hold/i);
    assert.equal(timers[0].ms,6*60*60*1000);
    submit('report-only-held');
  } finally {store.db.close();}
});

test('a report-only verified check still reports its exact backup',async t=>{
  const h=setup(t);
  const gate=createRecoveryPointGate(h,{required:true,enforced:false,canCheck:()=>true,
    check:verifyServiceRecoveryPoint});
  await gate.attempt();
  const status=gate.status();
  assert.equal(status.state,'verified');
  assert.equal(status.enforced,false);
  assert.ok(status.backup);
  assert.equal(status.reason,null);
});

test('report-only retries survive a restart and retain the single unresolved candidate',t=>{
  const h=setup(t), stage=path.join(h.data,'.service-recovery-work','candidate');
  let now=Date.now(), staged, runs=0;
  const attempt=()=>verifyServiceRecoveryPoint({...h,reportOnly:true},{now:()=>now,
    backup:(file,options)=>{
      const made=backupDatabase(file,options);
      runs++;staged=made.path;
      fs.writeFileSync(path.join(h.configRoot,'limits.json'),'{}',{mode:0o600});
      return made;
    }});
  assert.throws(attempt,/retained|kept|not verified/i);
  const prior=fs.readFileSync(staged);
  assert.throws(attempt,/cooldown/i);
  assert.equal(runs,1);
  now+=6*60*60*1000+1;
  assert.throws(attempt,/retained|kept|not verified/i);
  assert.equal(runs,1);
  assert.deepEqual(fs.readdirSync(stage),[path.basename(staged)]);
  assert.deepEqual(fs.readFileSync(staged),prior);
});

test('human status prints one useful report-only line and does not call it a hold',()=>{
  const checking={state:'checking',enforced:false,reason:'Checking the backup.'};
  const held={state:'held',enforced:false,reason:'The backup could not be verified.'};
  for(const recovery_point of [checking,held]){
    const matches=formatStatusSummary({recovery_point}).split('\n').filter(line=>line.startsWith('Backup check:'));
    assert.deepEqual(matches,[`Backup check: not yet verified (report only; new work is not held): ${recovery_point.reason}`]);
  }
  assert.doesNotMatch(formatStatusSummary({recovery_point:{state:'verified',enforced:false}}),/Backup check:/);
  assert.match(formatStatusSummary({recovery_point:{code:'recovery_point_unverified',message:'Existing enforcing message'}}),/Existing enforcing message/);
});



test('a sealer temporary does not hide a retained recovery point or get removed',t=>{
  const h=setup(t), retained=backupDatabase(h.dbFile,h).path;
  const stage=path.join(h.data,'.service-recovery-work','candidate');
  fs.mkdirSync(stage,{recursive:true,mode:0o700});
  const temp=path.join(stage,`bridge.db.backup-20261219T041500Z.bak.snapshot-${process.pid}-0123456789abcdef.tmp`);
  const live=fs.openSync(temp,'wx',0o600);
  try {
    fs.writeSync(live,'partial');
    const proof=verifyServiceRecoveryPoint(h,{backup:()=>assert.fail('reuse the retained backup')});
    assert.equal(proof.file,retained);
    fs.writeSync(live,' next chunk');
    assert.equal(fs.readFileSync(temp,'utf8'),'partial next chunk');
  } finally { fs.closeSync(live); }
  const proof=verifyServiceRecoveryPoint(h,{backup:()=>assert.fail('reuse the retained backup')});
  assert.equal(proof.file,retained,'a closed leftover also does not hold admission');
  const unrelated=path.join(stage,'bridge.db.backup-20261219T041500Z.bak.snapshot-1-not-the-writer.tmp');
  fs.writeFileSync(unrelated,'unknown',{mode:0o600});
  assert.throws(()=>verifyServiceRecoveryPoint(h),error=>
    error.code==='recovery_point_unverified'&&error.message.includes(unrelated));
  assert.equal(fs.readFileSync(unrelated,'utf8'),'unknown');
});
test('admission reports an abandoned unsealed upload without vouching for its bytes',t=>{
  const h=setup(t);
  const original=new Store(h.dbFile);
  const id='abandoned-recovery-upload-job';
  original.submit({schema_version:1,request_id:id,brief:'unfinished upload',inputs:[],
    expected_output:'findings',execution_scope:'read-only'},{mode:'none'},'','owner');
  original.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sealed,created_at) VALUES(?,?,?,?,?,?,0,?)")
    .run('abandoned-recovery-upload',id,'no-longer-active','upload',path.join(h.home,'absent.body'),24,new Date().toISOString());
  original.db.close();
  const point=backupDatabase(h.dbFile,h).path;
  const proof=restoreDatabase(h.dbFile,point,{...h,verifyAdmissionSnapshot:true});
  assert.equal(proof.witness.ok,true);
  assert.deepEqual(proof.witness.abandoned_uploads,{count:1,ids:['abandoned-recovery-upload']});
  assert.equal(restoreDatabase(h.dbFile,point,h).witness.code,'restore_artifact_unverified','in-place validation is unchanged');
});

test('admission checks the authenticated snapshot while actual restore refuses newer work',t=>{
  const h=setup(t);
  const original=new Store(h.dbFile);
  const point=backupDatabase(h.dbFile,h).path;
  original.submit({schema_version:1,request_id:'later-recovery-work',brief:'arrived during preview',
    inputs:[],expected_output:'findings',execution_scope:'read-only'},{mode:'none'},'','owner');
  original.db.close();
  assert.equal(restoreDatabase(h.dbFile,point,h).witness.ok,false,'do not authorize replacement of a newer Store');
  const admission=restoreDatabase(h.dbFile,point,{...h,verifyAdmissionSnapshot:true});
  assert.equal(admission.witness.ok,true);
  assert.equal(admission.applied,false);
  fs.writeFileSync(path.join(h.configRoot,'service-install.json'),'{"fixture":false}');
  assert.equal(restoreDatabase(h.dbFile,point,{...h,verifyAdmissionSnapshot:true}).witness.code,'restore_config_unverified');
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
