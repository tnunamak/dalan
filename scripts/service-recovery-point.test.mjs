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
import {createAcceptedRecoveryReplay,createRecoveryPointGate,verifyServiceRecoveryPoint,runIsolatedRecoveryCheck,stopRecoveryChecks} from '../src/service-recovery-point.mjs';

import {formatStatusSummary} from '../src/status-summary.mjs';
import {AsStore} from '../src/as-store.mjs';
import {homeIdOf,latestBackupWitness} from '../src/restore-witness.mjs';
import {DatabaseSync} from 'node:sqlite';
import {acquireUpdateLock,privateLockHeld} from '../src/service-update-lock.mjs';

test('isolated check allows twenty minutes without changing the child kill fence', async ()=>{
  const result=await runIsolatedRecoveryCheck({dbFile:'fixture'},(_node,_args,options,done)=>{
    assert.equal(options.timeout,20*60_000);
    assert.equal(options.killSignal,'SIGKILL');
    done(null,JSON.stringify({fixture:true}),'');
  });
  assert.deepEqual(result,{fixture:true});
});

test('report-only continues intake while checking and after failure', async t=>{
  const h=setup(t),timers=[];
  const gate=createRecoveryPointGate(h,{required:true,enforced:false,canCheck:()=>true,
    check:x=>{assert.equal(x.reportOnly,true);throw new Error('fixture check refused');},
    schedule:(fn,ms)=>timers.push({fn,ms})});
  const store=new Store(h.dbFile);
  t.after(()=>store.db.close());
  for(const [n,state] of ['checking','held'].entries()){
    if(n)await gate.attempt();
    assert.equal(gate.status().state,state);
    assert.equal(gate.status().enforced,false);
    assert.equal(gate.status().code,undefined);
    assert.equal(gate.blocked(),false);
    assert.doesNotThrow(()=>gate.assertOpen());
    store.submit({schema_version:1,request_id:'report-only-'+n,brief:'fixture',inputs:[],
      expected_output:'result',execution_scope:'read-only'},{mode:'none'},null,'owner');
    assert.ok(store.hasAssignment('report-only-'+n));
    assert.match(formatStatusSummary({recovery_point:gate.status()}),/Backup check: not yet verified \(report only; new work is not held\)/);
  }
  assert.equal(timers[0]?.ms,6*60*60*1000);
});

test('owner settings change persists ten-minute retry; another failure retains six hours',t=>{
  const h=setup(t), stage=path.join(h.data,'.service-recovery-work','candidate');
  let at=Date.now(),calls=0;
  const check=()=>verifyServiceRecoveryPoint({...h,reportOnly:true},{now:()=>at,backup:()=>{
    calls++;
    if(calls===1)throw Object.assign(new Error('settings changed'),{code:'restore_config_unverified',ownerConfigurationChanged:true});
    throw new Error('other failure');
  }});
  assert.throws(check,/settings changed/);
  assert.deepEqual(fs.readdirSync(stage),[]);
  at+=10*60_000-1;
  assert.throws(check,e=>/cooldown/.test(e.message)&&e.reportRetryMs>0&&e.reportRetryMs<=10*60_000);
  assert.equal(calls,1);
  at+=1;
  assert.throws(check,/other failure/);
  assert.equal(calls,2);
  at+=10*60_000;
  assert.throws(check,e=>/cooldown/.test(e.message)&&e.reportRetryMs===5*60*60_000+50*60_000);
  assert.equal(calls,2);
});

for(const phase of ['after backup','before preview','after preview']) {
  test('real backup settings change '+phase+' uses ten-minute retry without accumulating staged copies',t=>{
    const h=setup(t),root=path.join(h.data,'.service-recovery-work'),stage=path.join(root,'candidate');
    const receipt=path.join(root,'report-check-at');
    let at=Date.now(),runs=0,fresh=null,changed=false;
    const change=()=>{changed=true;fs.writeFileSync(path.join(h.configRoot,'service-install.json'),JSON.stringify({fixture:true,run:runs}),{mode:0o600});};
    const check=()=>verifyServiceRecoveryPoint({...h,reportOnly:true},{
      now:()=>at,
      backup(file,options){
        const copy=backupDatabase(file,options);runs++;fresh=copy.path;changed=false;
        if(phase==='after backup')change();
        return copy;
      },
      preview(db,file,options){
        if(phase==='before preview'&&file===fresh&&!changed)change();
        const plan=restoreDatabase(db,file,options);
        if(phase==='after preview'&&file===fresh&&!changed)change();
        return plan;
      },
    });
    for(let run=1;run<=2;run++){
      assert.throws(check,e=>e.reportRetryMs===10*60_000&&/was kept/i.test(e.message));
      assert.equal(runs,run);
      assert.equal(fs.readFileSync(receipt,'utf8'),`${at-(6*60-10)*60_000}\n`);
      assert.deepEqual(fs.readdirSync(stage),[latestBackupWitness(h.witnessRoot,homeIdOf(h.dbFile)).copy]);
      at+=10*60_000-1;
      assert.throws(check,e=>/cooldown/.test(e.message)&&e.reportRetryMs>0&&e.reportRetryMs<=10*60_000);
      assert.equal(runs,run);
      at++;
    }
    assert.ok(verifyServiceRecoveryPoint({...h,reportOnly:true},{now:()=>at}).file);
    assert.deepEqual(fs.readdirSync(stage),[]);
  });
}

test('real backup unrelated preview failure retains six-hour cooldown',t=>{
  const h=setup(t),root=path.join(h.data,'.service-recovery-work'),stage=path.join(root,'candidate');
  let at=Date.now(),runs=0;
  const check=()=>verifyServiceRecoveryPoint({...h,reportOnly:true},{
    now:()=>at,
    backup(file,options){runs++;return backupDatabase(file,options);},
    preview(db,file,options){
      const plan=restoreDatabase(db,file,options);
      assert.equal(plan.witness.ok,true);
      return {...plan,witness:{...plan.witness,ok:false,code:'restore_check_failed'}};
    },
  });
  assert.throws(check,e=>e.reportRetryMs===undefined&&/restore_check_failed/.test(e.message));
  assert.equal(fs.readFileSync(path.join(root,'report-check-at'),'utf8'),`${at}\n`);
  assert.equal(fs.readdirSync(stage).length,1);
  at+=5*60*60_000;
  assert.throws(check,e=>/cooldown/.test(e.message)&&e.reportRetryMs===60*60_000);
  assert.equal(runs,1);
});

for(const [what,make] of Object.entries({
  'another backup before the look':(h,other)=>({preview(db,file,options){other();return restoreDatabase(db,file,options);}}),
  'another backup during the look':(h,other)=>({preview(db,file,options){const plan=restoreDatabase(db,file,options);other();return plan;}}),
  'another backup during the last look':(h,other)=>{let looks=0;return {preview(db,file,options){const plan=restoreDatabase(db,file,options);if(++looks===2)other();return plan;}};},
}))test('the check looks again after fifteen minutes when '+what+' moved the record, and only when it may',t=>{
  for(const retryChanged of [true,false]) {
    const h=setup(t);
    let at=Date.now(),made=false;
    const other=()=>{if(made)return;made=true;
      backupDatabase(h.dbFile,{out:h.dbFile+'.backup-20990101T000000Z.bak',configRoot:h.configRoot,witnessRoot:h.witnessRoot});};
    const check=seams=>verifyServiceRecoveryPoint({...h,reportOnly:true,retryChanged},{now:()=>at,...seams});
    assert.throws(()=>check(make(h,other)),e=>retryChanged?e.reportRetryKind==='backup_changed'&&e.reportRetryMs===15*60_000:e.reportRetryMs===undefined);
    at+=15*60_000;
    if(retryChanged)assert.ok(check().file,'the next look verifies');
    else assert.throws(()=>check(),e=>e.reportRetryKind==='cooldown'&&e.reportRetryMs===5.75*60*60_000);
  }
});

test('a backup that keeps moving gets three quick looks, then one every six hours',async t=>{
  const h=setup(t),timers=[],allowed=[];
  const gate=createRecoveryPointGate(h,{required:true,enforced:false,canCheck:()=>true,
    check:options=>{allowed.push(options.retryChanged);return runIsolatedRecoveryCheck(options,(_node,_args,_opts,done)=>{
      if(options.retryChanged)done(Object.assign(new Error('fixture'),{code:1}),'',JSON.stringify({kind:'backup_changed',retryAfterMs:15*60_000}));
      else done(Object.assign(new Error('fixture'),{code:1}),'','fixture refusal');
    });},schedule:(fn,ms)=>timers.push({fn,ms})});
  await gate.attempt();
  assert.match(gate.status().reason,/another backup was made/);
  for(let n=0;n<4;n++){timers[n].fn();await gate.attempt();}
  assert.deepEqual(allowed,[true,true,true,false,false]);
  assert.deepEqual(timers.map(x=>x.ms/60_000),[15,15,15,360,360]);
});

test('no backup check begins while an update runs, and one that has begun may end',async t=>{
  const h=setup(t),timers=[];
  let updating=true,ran=0;
  const gate=createRecoveryPointGate(h,{required:true,enforced:false,canCheck:()=>true,mayStart:()=>!updating,
    check:async()=>{ran++;updating=true;throw Object.assign(new Error('fixture'),{reportRetryMs:15*60_000,reportRetryKind:'backup_changed'});},
    schedule:(fn,ms)=>timers.push({fn,ms})});
  assert.equal(gate.attempt(),null);
  assert.equal(gate.blocked(),false,'waiting never holds new jobs');
  assert.deepEqual([ran,timers.at(-1).ms],[0,30_000]);
  updating=false;
  timers.at(-1).fn();
  await gate.attempt();
  assert.deepEqual([ran,timers.at(-1).ms],[1,15*60_000],'the check that had begun reports its own end');
  const quick=timers.at(-1);
  quick.fn();
  assert.deepEqual([ran,timers.at(-1).ms],[1,30_000],'the quick look waits for the update as well');
  updating=false;
  timers.at(-1).fn();
  await gate.attempt();
  assert.equal(ran,2);
});

test('the service sees that an update holds its lock, and asking does not make an update fail',t=>{
  const h=setup(t),home=path.dirname(h.dbFile),file=path.join(home,'update-lock.sqlite');
  const release=acquireUpdateLock(home);
  assert.equal(privateLockHeld(file),true);
  release();
  assert.equal(privateLockHeld(file),false);
  const reader=new DatabaseSync(file,{readOnly:true});
  t.after(()=>{if(reader.isOpen)reader.close();});
  reader.exec('BEGIN');reader.prepare('SELECT count(*) FROM sqlite_schema').get();
  assert.throws(()=>acquireUpdateLock(home),/already running/,'a reader that stays is still a reason to stop');
  reader.close();
  acquireUpdateLock(home)();
});

test('isolated child settings refusal schedules only the remaining short delay',async t=>{
  const h=setup(t),timers=[];
  const gate=createRecoveryPointGate(h,{required:true,enforced:false,canCheck:()=>true,
    check:options=>runIsolatedRecoveryCheck(options,(_node,_args,_opts,done)=>{
      done(Object.assign(new Error('fixture refusal'),{code:1}),'',JSON.stringify({
        kind:'owner_configuration_changed',retryAfterMs:100_000,
      }));
    }),schedule:(fn,ms)=>timers.push({fn,ms})});
  await gate.attempt();
  assert.equal(gate.status().retry_after_seconds,100);
  assert.equal(timers[0]?.ms,100_000);
});

test('report-only still verifies and reports a real retained backup',async t=>{
  const h=setup(t);
  const gate=createRecoveryPointGate(h,{required:true,enforced:false,canCheck:()=>true,check:verifyServiceRecoveryPoint});
  await gate.attempt();
  assert.equal(gate.status().state,'verified');
  assert.equal(gate.status().enforced,false);
  assert.ok(gate.status().backup);
  assert.equal(gate.status().reason,null);
});

test('the backup check verifies a backup while the login-token database is open and written, in both modes',async t=>{
  const h=setup(t);
  const live=new AsStore(path.join(h.configRoot,'as.sqlite'));
  t.after(()=>live.close());
  live.upsert('AccessToken','t0',{aud:'x',accountId:'owner'},600);
  let n=0;
  // A backup made by the check itself, with token writes landing before, between and after its steps.
  const backup=(file,options)=>{live.upsert('AccessToken','t'+(++n),{aud:'x',accountId:'owner'},600);return backupDatabase(file,options);};
  for(const reportOnly of [true,false]) {
    live.upsert('AccessToken','m'+(++n),{aud:'x',accountId:'owner'},600);
    const proof=verifyServiceRecoveryPoint({...h,reportOnly},{backup});
    assert.ok(proof.file);
    assert.equal(readSealedHeader(proof.file).header.config_manifest_version,4);
    live.upsert('AccessToken','a'+(++n),{aud:'x',accountId:'owner'},600);
    live.consume('AccessToken','a'+n);
  }
});

test('the check keeps its login-token snapshots in its own scratch folder, never the system temp folder',t=>{
  const h=setup(t);
  new AsStore(path.join(h.configRoot,'as.sqlite')).close();
  const scratch=path.join(h.data,'.service-recovery-work','scratch');
  const made=[],real=fs.mkdtempSync;
  fs.mkdtempSync=(prefix,...rest)=>{if(path.basename(prefix).startsWith('dalan-as-snapshot-'))made.push(path.dirname(prefix));return real(prefix,...rest);};
  t.after(()=>{fs.mkdtempSync=real;});
  for(const reportOnly of [true,false])verifyServiceRecoveryPoint({...h,reportOnly});
  fs.mkdtempSync=real;
  assert.ok(made.length>=4,'the check, its recheck and the backup each take a snapshot');
  assert.deepEqual(made.filter(dir=>dir!==scratch&&!dir.startsWith(scratch+path.sep)),[],'every snapshot is inside the check\'s scratch folder');
});

test('a refusal about the login-token database reaches the owner\'s status by its name',async t=>{
  const h=setup(t);
  new AsStore(path.join(h.configRoot,'as.sqlite')).close();
  const d=new DatabaseSync(path.join(h.configRoot,'as.sqlite'));d.exec("UPDATE as_storage_meta SET state='cleanup'");d.close();
  const gate=createRecoveryPointGate(h,{required:true,enforced:false,canCheck:()=>true,check:runIsolatedRecoveryCheck,schedule:()=>{}});
  await gate.attempt();
  assert.equal(gate.status().state,'held');
  assert.match(gate.status().reason,/token_store_unverified/,'named in the status');
  assert.match(gate.status().reason,/login-token database/);
  assert.equal(fs.existsSync(path.join(h.data,'.service-recovery-work','scratch')),false,'no private copy is left');
});

test('report-only cooldown persists across callers; the newest recorded copy is kept when it does not verify, one copy per attempt',t=>{
  const h=setup(t), stage=path.join(h.data,'.service-recovery-work','candidate');
  let now=Date.now(),runs=0;
  const check=()=>verifyServiceRecoveryPoint({...h,reportOnly:true},{now:()=>now,backup:(file,options)=>{
    const made=backupDatabase(file,options);
    runs++;
    fs.writeFileSync(path.join(h.configRoot,'limits.json'),JSON.stringify({run:runs}),{mode:0o600});
    return made;
  }});
  assert.throws(check,/was kept/i);
  const first=fs.readdirSync(stage);
  assert.equal(first.length,1,'the newest backup record names this copy, so it is not deleted');
  assert.equal(latestBackupWitness(h.witnessRoot,homeIdOf(h.dbFile)).copy,first[0]);
  assert.throws(check,e=>/cooldown/.test(e.message)&&e.reportRetryMs>0&&e.reportRetryMs<=10*60_000);
  assert.equal(runs,1);
  now+=10*60_000+1;
  assert.throws(check,/was kept/i);
  assert.equal(runs,2,'the kept copy does not stop the next check from making a new one');
  assert.deepEqual(fs.readdirSync(stage),[latestBackupWitness(h.witnessRoot,homeIdOf(h.dbFile)).copy],'only the newest recorded copy stays');
  now+=10*60_000+1;
  assert.ok(verifyServiceRecoveryPoint({...h,reportOnly:true},{now:()=>now}).file,'a later check verifies');
  assert.deepEqual(fs.readdirSync(stage),[],'nothing is left behind once a newer copy verifies');
});

test('staged copies are all kept while the backup record cannot be read',t=>{
  const h=setup(t), stage=path.join(h.data,'.service-recovery-work','candidate');
  fs.mkdirSync(stage,{recursive:true,mode:0o700});
  const names=['bridge.db.backup-20261220T000000Z.bak','bridge.db.backup-20261220T000100Z.bak'];
  for(const name of names)backupDatabase(h.dbFile,{out:path.join(stage,name),configRoot:h.configRoot,witnessRoot:h.witnessRoot});
  const records=path.join(h.witnessRoot,homeIdOf(h.dbFile));
  for(const name of fs.readdirSync(records))if(fs.statSync(path.join(records,name)).isFile())fs.writeFileSync(path.join(records,name),'unreadable');
  assert.throws(()=>verifyServiceRecoveryPoint({...h,reportOnly:true},{backup:()=>assert.fail('no new copy')}));
  assert.deepEqual(fs.readdirSync(stage).sort(),names);
});

test('of several staged copies only the newest recorded one is kept',t=>{
  const h=setup(t), stage=path.join(h.data,'.service-recovery-work','candidate');
  fs.mkdirSync(stage,{recursive:true,mode:0o700});
  for(const at of ['20261220T000000Z','20261220T000100Z'])
    backupDatabase(h.dbFile,{out:path.join(stage,`bridge.db.backup-${at}.bak`),configRoot:h.configRoot,witnessRoot:h.witnessRoot});
  const proof=verifyServiceRecoveryPoint({...h,reportOnly:true},{backup:()=>assert.fail('the newest staged copy verifies')});
  assert.equal(path.basename(proof.file),'bridge.db.backup-20261220T000100Z.bak');
  assert.deepEqual(fs.readdirSync(stage),[]);
});

test('report-only removes a partial staged copy left by a stopped check', t=>{
  const h=setup(t), stage=path.join(h.data,'.service-recovery-work','candidate');
  fs.mkdirSync(stage,{recursive:true,mode:0o700});
  const partial=path.join(stage,'bridge.db.backup-20261220-000000.bak');
  fs.writeFileSync(partial,'partial seal cut off by SIGKILL',{mode:0o600});
  assert.throws(()=>verifyServiceRecoveryPoint({...h,reportOnly:true},{backup:()=>assert.fail('no second copy in the same attempt')}),/removed/i);
  assert.equal(fs.existsSync(partial),false);
  assert.ok(verifyServiceRecoveryPoint({...h,reportOnly:true},{now:()=>Date.now()+7*60*60*1000}).file,'the next check after the cooldown verifies a fresh copy');
});

test('a first backup killed before its record is complete does not block later checks, in both modes', t=>{
  // Each stop is a real SIGKILL just after one file lands: a short signing key, the sealed copy, the first record without its head.
  const stops={
    key:`const write=fs.writeFileSync;fs.writeFileSync=(file,...rest)=>{if(!String(file).includes('witness.key'))return write(file,...rest);write(file,'',rest.at(-1));stop();};`,
    copy:`const link=fs.linkSync;fs.linkSync=(from,to)=>{link(from,to);if(path.basename(path.dirname(to))==='candidate')stop();};`,
    record:`const link=fs.linkSync;fs.linkSync=(from,to)=>{link(from,to);if(path.basename(to).startsWith('checkpoint-'))stop();};`,
  };
  stops.again=stops.record; // every backup that would complete the records is cut off in the same way
  for(const [at,patch] of Object.entries(stops))for(const reportOnly of [true,false]) {
    const label=`${at}, reportOnly ${reportOnly}`, h=setup(t), stage=path.join(h.data,'.service-recovery-work','candidate');
    const script=`
      import fs from 'node:fs';
      import path from 'node:path';
      import {verifyServiceRecoveryPoint} from ${JSON.stringify(new URL('../src/service-recovery-point.mjs',import.meta.url).href)};
      const stop=()=>process.kill(process.pid,'SIGKILL');
      ${patch}
      verifyServiceRecoveryPoint(JSON.parse(process.argv[1]),{now:()=>Number(process.argv[2])});
    `;
    const cuts=at==='again'?4:1, started=Date.now();
    for(let n=0;n<cuts;n++) {
      const child=spawnSync(process.execPath,['--input-type=module','-e',script,JSON.stringify({...h,reportOnly}),String(started+n*7*60*60*1000)],{encoding:'utf8',timeout:30000});
      assert.equal(child.signal,'SIGKILL',`${label}: ${child.stderr}`);
    }
    const left=fs.readdirSync(stage).filter(name=>name.endsWith('.bak'));
    assert.equal(left.length,Math.min(cuts,2),`${label}: the sealed copy landed, and only the unfinished copy before it is still there`);
    assert.throws(()=>latestBackupWitness(h.witnessRoot,homeIdOf(h.dbFile)),{code:'restore_unverified'},label);
    let now=started+cuts*7*60*60*1000;
    const check=options=>verifyServiceRecoveryPoint({...h,reportOnly},{now:()=>now,...options});
    if(at==='record'||at==='again') {
      assert.throws(()=>check({backup:()=>{throw new Error('no space');}}),/no space/);
      assert.deepEqual(fs.readdirSync(stage),left.slice(-1),`${label}: the newest copy stays until a newer one is recorded`);
      now+=7*60*60*1000;
    } else if(reportOnly) {
      assert.throws(()=>check(),/was removed \(restore_witness_missing\); the next check makes a new one/,label);
      now+=7*60*60*1000;
    }
    const proof=check();
    assert.equal(restoreDatabase(h.dbFile,proof.file,h).witness.ok,true,label);
    assert.deepEqual(fs.readdirSync(stage),[],label);
    assert.equal(listCopies(h.dbFile,supported).length,1,label);
  }
});

test('automatic backup clears an abandoned sealer stage without counting it as a kept copy',t=>{
  const h=setup(t), stage=path.join(h.data,'.service-recovery-work','candidate');
  fs.mkdirSync(stage,{recursive:true,mode:0o700});
  const partial=path.join(stage,'bridge.db.backup-20261220T000000Z.bak.snapshot-1-1234567890abcdef.tmp');
  fs.writeFileSync(partial,'unfinished synthetic seal',{mode:0o600});
  let copies=0;
  assert.ok(verifyServiceRecoveryPoint({...h,reportOnly:true},{backup:(file,options)=>{
    copies++;return backupDatabase(file,options);
  }}).file);
  assert.equal(fs.existsSync(partial),false);
  assert.equal(copies,1);
});

test('an abandoned stage name is removed without deleting its own finished backup',t=>{
  const h=setup(t), stage=path.join(h.data,'.service-recovery-work','candidate');
  fs.mkdirSync(stage,{recursive:true,mode:0o700});
  const out=path.join(stage,'bridge.db.backup-20261220T000000Z.bak');
  backupDatabase(h.dbFile,{out,configRoot:h.configRoot,witnessRoot:h.witnessRoot});
  const bytes=fs.readFileSync(out);
  const alias=`${out}.snapshot-1-1234567890abcdef.tmp`;
  fs.linkSync(out,alias);
  const proof=verifyServiceRecoveryPoint({...h,reportOnly:true},{backup:()=>assert.fail('do not make a second copy')});
  assert.equal(fs.existsSync(alias),false);
  assert.deepEqual(fs.readFileSync(proof.file),bytes);
});

test('an unrelated private stage entry remains named and untouched',t=>{
  const h=setup(t), stage=path.join(h.data,'.service-recovery-work','candidate');
  fs.mkdirSync(stage,{recursive:true,mode:0o700});
  const stray=path.join(stage,'owner-notes.tmp');
  fs.writeFileSync(stray,'owner note',{mode:0o600});
  assert.throws(()=>verifyServiceRecoveryPoint({...h,reportOnly:true},{backup:()=>assert.fail('do not create a new copy')}),/entry Dalan did not write/);
  assert.equal(fs.readFileSync(stray,'utf8'),'owner note');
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

// A reopened synthetic store must pass the real clock gate before it admits a job (as in backup-restore-test.mjs).
function qualifyFixtureClock(store) {
  const first=store.settlement.drain();
  if(first.status==='unverified'&&store.settlement.readClock().reason==='anchor_missing') {
    assert.equal(store.settlement.attestClock('isolated recovery fixture').status,'draining');
    assert.equal(store.settlement.drain().status,'verified');
  }
}

test('the report-only check follows its witnessed copy while new jobs and claims arrive',t=>{
  const h=setup(t);
  let n=0;
  const recordWork=()=>{
    const id='busy-restore-fixture-'+(++n),store=new Store(h.dbFile);
    try {
      qualifyFixtureClock(store);
      store.submit({schema_version:1,request_id:id,brief:'synthetic busy work',inputs:[],expected_output:'result',
        execution_scope:'read-only'},{mode:'none'},null,'fixture-owner');
      assert.ok(store.claim(id,'dot','fixture-worker',30).claim_id);
    } finally {store.db.close();}
  };
  recordWork();
  const proof=verifyServiceRecoveryPoint({...h,reportOnly:true},{
    backup(file,options){const copy=backupDatabase(file,options);recordWork();return copy;},
    preview(db,copy,options){recordWork();const result=restoreDatabase(db,copy,options);recordWork();return result;},
  });
  assert.ok(proof.file);
  assert.ok(n>=6,'both staged and retained verification saw new work');
  assert.match(restoreDatabase(h.dbFile,proof.file,h).witness.message,/rollback_past_new_commit/);
});

test('after a restart the report-only check unpacks only a copy that can pass, and still uses the newest one',t=>{
  const h=setup(t);
  let n=0;
  const later=day=>new Date(Date.parse('2026-01-01T00:00:00Z')+day*86_400_000);
  const work=()=>{
    const store=new Store(h.dbFile);
    try { qualifyFixtureClock(store);store.submit({schema_version:1,request_id:'kept-copy-fixture-'+(++n),brief:'synthetic work',inputs:[],
      expected_output:'result',execution_scope:'read-only'},{mode:'none'},null,'fixture-owner'); } finally {store.db.close();}
  };
  const old=[];
  for(let day=1;day<=3;day++){old.push(backupDatabase(h.dbFile,{...h,now:later(day)}).path);work();}
  const newest=backupDatabase(h.dbFile,h).path;
  const looked=[],made=[];
  const seams={preview(db,copy,options){looked.push(copy);return restoreDatabase(db,copy,options);},
    backup(file,options){made.push(options.out);return backupDatabase(file,options);}};
  assert.equal(verifyServiceRecoveryPoint({...h,reportOnly:true},seams).file,newest);
  assert.deepEqual([looked,made],[[newest],[]],'the newest copy passes and no other is unpacked');
  fs.renameSync(newest,path.join(h.home,'taken-away.bak'));
  looked.length=0;
  const proof=verifyServiceRecoveryPoint({...h,reportOnly:true},seams);
  assert.equal(made.length,1,'without a copy that can pass, one new copy is made');
  assert.deepEqual(looked.filter(file=>old.includes(file)),[],'the old copies are not unpacked for nothing');
  assert.ok(old.every(file=>fs.existsSync(file))&&!old.includes(proof.file),'and none of them is removed');
});

test('a backup that an update records while the check looks is used, and no other one is made',t=>{
  const h=setup(t);
  const first=backupDatabase(h.dbFile,{...h,now:new Date(Date.now()-60_000)}).path;
  let second=null;
  const looked=[],made=[];
  const proof=verifyServiceRecoveryPoint({...h,reportOnly:true},{
    preview(db,copy,options){
      looked.push(copy);
      if(!second) {
        const store=new Store(h.dbFile);
        try { qualifyFixtureClock(store);store.submit({schema_version:1,request_id:'update-backup-fixture',brief:'synthetic work',inputs:[],
          expected_output:'result',execution_scope:'read-only'},{mode:'none'},null,'fixture-owner'); } finally {store.db.close();}
        second=backupDatabase(h.dbFile,{...h,managedUpdate:true}).path;
      }
      return restoreDatabase(db,copy,options);
    },
    backup(file,options){made.push(options.out);return backupDatabase(file,options);},
  });
  assert.equal(proof.file,second);
  assert.deepEqual([looked,made],[[first,second],[]]);
});

test('startup replaces the manifest-less recovery gap and reuses the verified point on restart',async t=>{
  const h=setup(t);
  // Construct the manifest-less release format while keeping a genuine
  // matching witness and encrypted Store. This is disposable fixture data.
  const source=backupDatabase(h.dbFile,h).path,plain=path.join(h.home,'plain.db');
  const key=snapshotKey(readOwnerKey(h.dbFile));
  const {config_manifest_version,config_generation,backup_scope,...old}=openSealed(source,key,plain);
  assert.equal(config_manifest_version,4);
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
  assert.equal(readSealedHeader(created.path).header.config_manifest_version,4);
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

test('a real managed backup child interrupted before its seal or after publication recovers without duplicate copies',t=>{
  for(const afterLink of [false,true]) {
    const h=setup(t);
    const stage=path.join(h.data,'.service-recovery-work','candidate');
    const script=`
      import fs from 'node:fs';
      import path from 'node:path';
      import {verifyServiceRecoveryPoint} from ${JSON.stringify(new URL('../src/service-recovery-point.mjs',import.meta.url).href)};
      const h=JSON.parse(process.argv[1]), afterLink=process.argv[2]==='true';
      const stage=path.join(h.data,'.service-recovery-work','candidate');
      if(!afterLink) {
        const open=fs.openSync;
        fs.openSync=function(file,flags,...rest) {
          const fd=open.call(fs,file,flags,...rest);
          if(typeof file==='string'&&path.dirname(file)===stage&&flags==='wx+'&&file.endsWith('.tmp')) {
            fs.writeSync(1,'sealer-stage-created\\n');
            process.kill(process.pid,'SIGKILL');
          }
          return fd;
        };
      } else {
        const link=fs.linkSync;
        fs.linkSync=function(from,to) {
          const result=link.call(fs,from,to);
          if(path.dirname(from)===stage&&path.dirname(to)===h.data&&to.endsWith('.bak')) {
            fs.writeSync(1,'finished-backup-linked\\n');
            process.kill(process.pid,'SIGKILL');
          }
          return result;
        };
      }
      verifyServiceRecoveryPoint(h);
    `;
    const child=spawnSync(process.execPath,['--input-type=module','-e',script,JSON.stringify(h),String(afterLink)],
      {encoding:'utf8',timeout:30000});
    assert.equal(child.signal,'SIGKILL',child.error?.message??child.stderr);
    assert.equal(child.stdout.trim(),afterLink?'finished-backup-linked':'sealer-stage-created');
    assert.equal(fs.readdirSync(stage).length,1);
    const before=listCopies(h.dbFile,supported);
    assert.equal(before.length,afterLink?1:0);
    let newCopies=0;
    const proof=verifyServiceRecoveryPoint(h,{backup:(file,options)=>{
      newCopies++;
      return backupDatabase(file,options);
    }});
    assert.deepEqual(fs.readdirSync(stage),[]);
    assert.equal(newCopies,afterLink?0:1);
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

test('after a settings change at the published recheck the next check makes one new copy in place of its own',t=>{
  const h=setup(t),root=path.join(h.data,'.service-recovery-work');
  let at=Date.now(),previews=0;
  assert.throws(()=>verifyServiceRecoveryPoint({...h,reportOnly:true},{now:()=>at,
    preview(db,file,options){
      if(++previews===2)fs.writeFileSync(path.join(h.configRoot,'service-install.json'),'{"fixture":true,"changed":true}',{mode:0o600});
      return restoreDatabase(db,file,options);
    },
  }),e=>e.reportRetryMs===10*60_000&&/published and kept/.test(e.message));
  assert.equal(fs.readFileSync(path.join(root,'report-check-at'),'utf8'),`${at-(6*60-10)*60_000}\n`);
  const kept=listCopies(h.dbFile,supported);
  assert.equal(kept.length,1);
  at+=10*60_000;
  const other=path.join(h.data,'a-copy-of-the-owner.bak');
  fs.copyFileSync(kept[0].path,other);
  // The settings change once more: still one copy, and another try after ten minutes.
  let staged=false;
  assert.throws(()=>verifyServiceRecoveryPoint({...h,reportOnly:true},{now:()=>at,
    preview(db,file,options){
      if(file.includes('candidate'))staged=true;
      else if(staged)fs.writeFileSync(path.join(h.configRoot,'service-install.json'),'{"fixture":true,"changed":2}',{mode:0o600});
      return restoreDatabase(db,file,options);
    },
  }),e=>e.reportRetryMs===10*60_000&&/published and kept/.test(e.message));
  const second=listCopies(h.dbFile,supported);
  assert.equal(second.length,1,'copies do not add up');
  assert.notEqual(second[0].path,kept[0].path);
  at+=10*60_000;
  const proof=verifyServiceRecoveryPoint({...h,reportOnly:true},{now:()=>at});
  assert.deepEqual(listCopies(h.dbFile,supported).map(copy=>copy.path),[proof.file]);
  assert.notEqual(proof.file,second[0].path);
  assert.equal(fs.existsSync(other),true,'nothing but its own copy is removed');
  assert.equal(fs.existsSync(path.join(root,'report-check-at')),false,'verified: nothing waits any more');
});

test('report-only never makes another copy while an earlier published copy is kept unverified', t=>{
  const h=setup(t);
  let previews=0, now=Date.parse('2026-12-20T00:00:00Z');
  const failRecheck={now:()=>now,preview:(db,file,options)=>{
    previews++;
    if(previews>1)return {witness:{ok:false,generation:0}};
    return restoreDatabase(db,file,options);
  }};
  assert.throws(()=>verifyServiceRecoveryPoint({...h,reportOnly:true},failRecheck),error=>/kept/.test(error.message));
  const kept=listCopies(h.dbFile,supported);
  assert.equal(kept.length,1);
  now+=7*60*60*1000;
  assert.throws(()=>verifyServiceRecoveryPoint({...h,reportOnly:true},{now:()=>now,
    preview:()=>({witness:{ok:false,generation:0}}),backup:()=>assert.fail('no second copy while one is kept unverified')}),
    error=>error.message.includes(kept[0].path)&&/will not make another copy/.test(error.message));
  assert.equal(listCopies(h.dbFile,supported).length,1,'retries do not accumulate copies');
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

// A check that has written its start time and is then ended: `end` says how. Gives the wait that the next start is told.
function endedCheck(t,end) {
  const h=setup(t),root=path.join(h.data,'.service-recovery-work'),receipt=path.join(root,'report-check-at'),note=path.join(root,'report-check-interrupted');
  let done;
  const child={kill:()=>{done(Object.assign(new Error('killed'),{signal:'SIGKILL'}),'','');return true;}};
  const pending=runIsolatedRecoveryCheck({...h,reportOnly:true},(_node,_args,_options,callback)=>{done=callback;return child;});
  pending.catch(()=>{});
  fs.mkdirSync(root,{mode:0o700,recursive:true});
  const at=Date.now();
  fs.writeFileSync(receipt,`${at}\n`,{mode:0o600});
  end({child,signal:signal=>done(Object.assign(new Error('ended'),{signal}),'',''),receipt,note});
  const look=(ms,backup)=>verifyServiceRecoveryPoint({...h,reportOnly:true},{now:()=>at+ms,...(backup?{backup}:{})});
  const told=ms=>{try{look(ms);return null;}catch(error){return [error.reportRetryKind,error.reportRetryMs];}};
  return {h,look,told,note};
}
const MINUTE=60_000,SIX_HOURS=360*MINUTE;

test('a backup check that a stop of the service ended runs again after a quarter of an hour, not after six hours',t=>{
  for(const end of [()=>stopRecoveryChecks({ownStop:true}),({signal})=>{signal('SIGTERM');stopRecoveryChecks({ownStop:true});}]) {
    const {look,told}=endedCheck(t,end);
    assert.deepEqual(told(MINUTE),['interrupted',14*MINUTE]);
    assert.ok(look(15*MINUTE).file);
  }
});

test('a crash, a kill from outside and a note that does not fit keep the six hours',t=>{
  const stop=()=>stopRecoveryChecks({ownStop:true});
  for(const [name,end] of Object.entries({
    crash:()=>stopRecoveryChecks(),
    killed:({signal})=>{signal('SIGKILL');stop();},
    'an earlier check left the time':({receipt})=>{fs.writeFileSync(receipt,`${Date.now()-MINUTE}\n`);stop();},
    'another start':({note})=>{stop();fs.writeFileSync(note,'1\n');},
    'not a time':({note})=>{stop();fs.writeFileSync(note,'soon\n');},
    'open to others':({note})=>{stop();fs.chmodSync(note,0o644);},
  })) {
    const [kind,ms]=endedCheck(t,end).told(0)??[];
    assert.equal(kind,'cooldown',name);
    assert.ok(ms>SIX_HOURS-2*MINUTE&&ms<=SIX_HOURS,`${name}: ${ms}`);
  }
});

test('the status after such a restart gives the time of the next check and does not ask for a new backup',async t=>{
  const {h}=endedCheck(t,()=>stopRecoveryChecks({ownStop:true})),timers=[];
  const gate=createRecoveryPointGate(h,{required:true,enforced:false,canCheck:()=>true,check:runIsolatedRecoveryCheck,schedule:(fn,ms)=>timers.push(ms)});
  await gate.attempt();
  const status=gate.status();
  assert.deepEqual([status.state,status.interrupted],['held',true]);
  assert.ok(timers[0]>0&&timers[0]<=15*MINUTE,`waits ${timers[0]}`);
  assert.equal(status.message,`The backup check was interrupted by a restart and has not run again yet. Next check at ${status.next_check_at}.`);
  assert.equal(status.reason,status.message);
});

test('a running backup check child is killed when the service stops', async ()=>{
  const signals=[]; let done;
  const fakeChild={kill:signal=>{signals.push(signal);done(Object.assign(new Error('killed'),{signal}),'','');return true;}};
  const pending=runIsolatedRecoveryCheck({},(file,args,options,callback)=>{done=callback;return fakeChild;});
  stopRecoveryChecks();
  await assert.rejects(pending);
  assert.deepEqual(signals,['SIGKILL']);
  stopRecoveryChecks();
  assert.deepEqual(signals,['SIGKILL'],'a finished check is not killed again');
});
