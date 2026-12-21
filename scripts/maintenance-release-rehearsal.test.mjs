// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {once} from 'node:events';
import path from 'node:path';
import os from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {createFakeGozar} from '../src/test-support/gozar-fake.mjs';
import {installRehearsalPackage,makeWritable,rehearsalRegistry} from './lib/offline-rehearsal-package.mjs';

const repo=path.resolve(import.meta.dirname,'..');
const archive=process.env.DALAN_RELEASE_PREVIOUS_TGZ;
const refusal=process.env.DALAN_RELEASE_EXPECT_REFUSAL==='1';
const from=process.env.DALAN_RELEASE_PREVIOUS_VERSION??(refusal?'0.9.94':'0.9.92');
const fromSchema=refusal?92:90;
const importFrom=(root,file)=>import(pathToFileURL(path.join(root,file)).href);
const readJson=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const digest=(file,algorithm,encoding='hex')=>createHash(algorithm).update(fs.readFileSync(file)).digest(encoding);

// Explicit opt-in: absence of owner-supplied published bytes is never proof of a successful rehearsal.
test('maintenance 0.9.95 through the previous release’s own updater', {skip:!archive,timeout:900_000}, async t=>{
  const input=fs.realpathSync(archive);
  const publishedIntegrity=process.env.DALAN_RELEASE_PREVIOUS_INTEGRITY;
  assert.match(publishedIntegrity??'',/^sha512-[A-Za-z0-9+/]+={0,2}$/u,'supply the published npm dist.integrity out of band');
  assert.equal('sha512-'+digest(input,'sha512','base64'),publishedIntegrity,'previous archive bytes must match the published receipt');
  assert.equal(readJson(path.join(repo,'package.json')).version,'0.9.95');
  const scratch=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'dalan-maint-rehearsal-'));
  const home=path.join(scratch,'h');
  const env={PATH:process.env.PATH,HOME:home,TMPDIR:path.join(scratch,'tmp'),XDG_CONFIG_HOME:path.join(scratch,'xdg')};
  fs.mkdirSync(env.TMPDIR,{recursive:true,mode:0o700});
  const npmGlobal=path.join(scratch,'empty-global.npmrc');
  fs.writeFileSync(npmGlobal,'',{mode:0o600});
  const acted=[];
  let child,registry,startError='';
  const stop=async()=>{
    if(!child)return;
    const current=child;
    if(current.exitCode===null&&current.signalCode===null){
      current.kill('SIGTERM');
      for(let i=0;i<120&&current.exitCode===null&&current.signalCode===null;i++)await delay(50);
      if(current.exitCode===null&&current.signalCode===null){
        current.kill('SIGKILL');
        await Promise.race([once(current,'exit'),delay(3000)]);
      }
    }
    assert.ok(current.exitCode!==null||current.signalCode!==null,'fixture bridge process is still alive');
    child=undefined;
  };
  try {
    const previous=installRehearsalPackage({repo,root:path.join(scratch,'previous'),previous:input,
      previousLockFile:process.env.DALAN_RELEASE_PREVIOUS_LOCK,
      previousModuleRoot:process.env.DALAN_RELEASE_PREVIOUS_NODE_MODULES});
    assert.equal(previous.version,from);
    assert.equal(previous.integrity,publishedIntegrity);
    const packed=installRehearsalPackage({repo,root:path.join(scratch,'candidate'),prepareCandidate:true});
    assert.equal(packed.version,'0.9.95');
    registry=await rehearsalRegistry(packed);
    const old=previous.installed;
    const {installService}=await importFrom(old,'src/service.mjs');
    const {updateService}=await importFrom(old,'src/service-update.mjs');
    const {latestRelease,installRelease,probeService,probeCandidate}=await importFrom(old,'src/service-update-runtime.mjs');
    const {Store,SUPPORTED_SCHEMA_VERSION}=await importFrom(old,'src/store.mjs');
    const {loadWorkers}=await importFrom(old,'src/workers.mjs');
    const {defaultPath}=await importFrom(old,'src/paths.mjs');
    assert.equal(SUPPORTED_SCHEMA_VERSION,fromSchema);

    // Fake only the external route allocation and OS control. Use the actual archived service/install/update code.
    const install={gozar:true,home,origin:'https://update.example.test',port:18791,target:'127.0.0.1:18791',
      workers:['fern','muse'],enableWorkspace:true,enableT3:true,autoUpdate:false};
    await installService(install,{env,platform:'linux',repo:old,node:process.execPath,
      gozar:createFakeGozar(),consent:async()=>true,spawn:command=>({status:0,stdout:command==='gozar'?JSON.stringify({
        schemaVersion:1,route:{origin:install.origin,target:install.target,verification:{status:'verified'}},
      }):''}),waitForSocket:async()=>true});
    const current=path.join(home,'current');
    const config=defaultPath(home,'.config/dot-bridge');
    const receiptFile=path.join(config,'service-install.json');
    const originalReceipt=readJson(receiptFile);
    const binding=await importFrom(old,'src/service-home-binding.mjs');
    const data=defaultPath(home,'.local/share/dot-bridge');
    const dataRoot=binding.managedServiceDataPath?.(home,data,originalReceipt)??data;
    const dbFile=path.join(dataRoot,'bridge.db');
    const live=()=>probeService(home,{...readJson(receiptFile),repo:fs.realpathSync(current)});
    const start=async({settle=false}={})=>{
      const selected=fs.realpathSync(current);
      child=spawn(process.execPath,[path.join(selected,'src/server.mjs')],{cwd:selected,env:{...env,NODE_ENV:'test',
        DALAN_AUTH_MODE:'builtin',DALAN_BIND_HOST:'127.0.0.1',DALAN_PORT:'0',
        DALAN_CATALOG_PROFILE:'stable',DALAN_ENABLE_WORKSPACE:'1',DALAN_ENABLE_T3_TOOLS:'1'},stdio:['ignore','ignore','pipe']});
      startError='';
      child.once('error',error=>{startError=error.message;});
      child.stderr.on('data',bytes=>{startError=(startError+bytes).slice(-2000);});
      for(let i=0;i<(settle?600:150);i++){
        if(child.exitCode!==null||child.signalCode!==null)throw new Error('fixture bridge stopped: '+startError);
        try {
          const state=(await live()).recovery_point;
          if(!settle||!state||state.enforced===false||['verified','not_required'].includes(state.state))return;
        } catch { /* The actual installed bridge has not accepted its readiness probe yet. */ }
        await delay(50);
      }
      throw new Error('fixture bridge did not become ready: '+startError);
    };
    const cli=args=>{
      const result=spawnSync(process.execPath,[path.join(fs.realpathSync(current),'bin/dalan.mjs'),...args,'--json'],
        {env:{...env,DALAN_HOME:home},encoding:'utf8',timeout:10_000});
      assert.equal(result.status,0,result.stderr||result.stdout);
      return JSON.parse(result.stdout);
    };
    const dataRead=read=>{
      const db=new DatabaseSync(dbFile,{readOnly:true});
      try{return read(db);}finally{db.close();}
    };
    const schema=()=>dataRead(db=>db.prepare('PRAGMA user_version').get().user_version);
    const activeClaim=id=>dataRead(db=>db.prepare("SELECT claim_id,epoch,state FROM claims WHERE request_id=? AND state='active'").get(id));
    // 0.9.93 refuses every T3 consumer (its known issue), so its waiting job uses the owner digest instead.
    const t3=from==='0.9.93'?'owner-digest':'t3:00000000-0000-4000-8000-0000000000a1';
    const submit=(id,consumer)=>{
      const file=path.join(scratch,id+'.json');
      fs.writeFileSync(file,JSON.stringify({schema_version:1,request_id:id,inputs:[],expected_output:'one report',
        execution_scope:'read-only',brief:'Synthetic maintenance rehearsal only.'}),{mode:0o600});
      assert.equal(cli(['submit','--execution','worker','--worker','fern','--file',file,'--consumer',consumer]).status,'queued');
      const job=cli(['get',id]);assert.equal(job.consumer,consumer);assert.equal(job.status,'queued');
    };

    const waiting='req_maint_rehearsal_t3_waiting';
    const claimed='req_maint_rehearsal_claimed';
    await start({settle:true});
    assert.equal((await live()).version,from);
    assert.equal(schema(),fromSchema);
    submit(waiting,t3);
    submit(claimed,'owner-digest');
    // Issue a genuine lease through the installed Store state machine while the fixture service is stopped.
    // The archived updater later sees this same active lease in the running service and must preserve it.
    await stop();
    const workers=loadWorkers(path.join(config,'workers.json'),{builtin:true});
    const store=new Store(dbFile,{workers,destinationProfile:()=>workers});
    let grant;
    try {
      grant=store.claim(claimed,'fixture-release-claim','fixture-worker-subject',8,null,'fern','fixture-release-acquisition');
      assert.ok(grant.claim_id);
    } finally {
      store.db.close();
    }
    await start({settle:true});
    const before=activeClaim(claimed);
    assert.equal(before?.claim_id,grant.claim_id);
    assert.equal(before?.epoch,grant.epoch);
    assert.equal(cli(['get',claimed]).status,'claimed');
    assert.equal(cli(['get',waiting]).consumer,t3);
    const oldPid=child.pid;
    const oldSelection=fs.readlinkSync(current);
    const oldDigest=digest(dbFile,'sha256');
    let timesInstalled=0,candidate,clock=Date.now();
    // Asynchronous on purpose: the rehearsal registry is served from this process, so a blocking spawn would deadlock npm.
    const runNpm=async(command,argv,options)=>{
      const npm=spawn(command,[...argv,'--globalconfig',npmGlobal,'--fetch-retries=0'],
        {cwd:options.cwd,env:options.env,stdio:['ignore','ignore','pipe']});
      let stderr='';npm.stderr.on('data',bytes=>{stderr=(stderr+bytes).slice(-4000);});
      const timer=setTimeout(()=>npm.kill('SIGKILL'),options.timeout);
      const [code,signal]=await once(npm,'close');clearTimeout(timer);
      assert.equal(code,0,`npm ${argv[0]} ended ${signal??code}: ${stderr}`);
    };
    const seams={
      now:()=>{clock=Math.max(clock+1,Date.now());return clock;},
      latestRelease:()=>latestRelease(null,{registry:registry.registry}),
      installRelease:async (...args)=>{
        timesInstalled++;
        candidate=await installRelease(...args,{registry:registry.registry,run:runNpm,timeout:240_000});
        return candidate;
      },
      probeCandidate:(...args)=>probeCandidate(...args,{scratchBase:scratch,
        serviceEnvironment:()=>({DALAN_CATALOG_PROFILE:'stable',DALAN_ENABLE_WORKSPACE:'1',DALAN_ENABLE_T3_TOOLS:'1'})}),
      controlService:async(_receipt,action)=>{
        acted.push(action);
        if(action==='stop')return stop();
        if(action==='restart'){await stop();return start();}
        assert.equal(action,'daemon-reload');
      },
    };
    let result, thrown;
    try { result=await updateService({home,yes:true},seams); }
    catch(error){thrown=error;}
    t.diagnostic('update: '+JSON.stringify(result??{thrown:thrown?.message,code:thrown?.code,outcome:thrown?.updateOutcome,detail:thrown?.detail}).slice(0,1500));
    assert.ok(timesInstalled>0&&candidate,'the previous updater must install the packed candidate');
    assert.equal((await importFrom(candidate,'src/store.mjs')).SUPPORTED_SCHEMA_VERSION,90);
    const marker=readJson(path.resolve(candidate,'../../../.dalan-release.json'));
    assert.deepEqual(marker,{name:packed.name,version:packed.version,integrity:packed.integrity});
    if(refusal){
      const code=thrown?.updateOutcome??thrown?.code??result?.outcome;
      assert.equal(code,'candidate_migration_failed',String(thrown?.message??result?.outcome));
      const receipt=readJson(path.join(home,'update-result.json'));
      assert.equal(receipt.outcome,code);
      assert.equal(receipt.phase,'rehearse_migration');
      const message=receipt.message??thrown?.detail??result?.message;
      assert.match(message,/database schema version 92 is newer than supported version 90/u);
      const failure=readJson(path.join(home,'update-failed.json'));
      assert.deepEqual({version:failure.version,integrity:failure.integrity,outcome:failure.outcome},
        {version:packed.version,integrity:packed.integrity,outcome:code});
      assert.deepEqual(acted,[]);
      assert.equal(child.pid,oldPid);
      assert.equal(child.exitCode,null);
      assert.equal(fs.readlinkSync(current),oldSelection);
      assert.equal(digest(dbFile,'sha256'),oldDigest);
      assert.equal(schema(),92);
      assert.equal((await live()).version,from);
      assert.deepEqual(activeClaim(claimed),before);
      assert.equal(cli(['get',waiting]).status,'queued');
      // No journal remains. 0.9.94's refused rehearsal may leave an empty update-backup folder; it holds no snapshot,
      // so the old pre-start recovery treats it as nothing pending (service-update-gate.mjs activeFallbackHoldsData).
      assert.equal(fs.existsSync(path.join(home,'update-transaction.json')),false,'no update journal is left');
      const fallback=path.join(home,'update-backup');
      if(fs.existsSync(fallback))assert.deepEqual(fs.readdirSync(fallback),[],'a refused update leaves no saved copy or snapshot');
      const {recoverService}=await importFrom(old,'src/service-update.mjs');
      assert.equal(recoverService({home,automatic:true}).outcome,'nothing_pending','the old pre-start recovery finds nothing to undo');
      const installed=timesInstalled;
      const next=await updateService({home},seams);
      assert.equal(next.outcome,'skipped_failed_release');
      assert.equal(timesInstalled,installed);
      assert.deepEqual(acted,[]);
      assert.equal(child.pid,oldPid);
      assert.equal(fs.readlinkSync(current),oldSelection);
      assert.equal(digest(dbFile,'sha256'),oldDigest);
      assert.equal(schema(),92);
      assert.equal(fs.existsSync(path.join(home,'update-transaction.json')),false);
      // The refused install still restarts on its own release and data.
      await stop();
      assert.equal(recoverService({home,automatic:true}).outcome,'nothing_pending');
      await start();
      assert.equal((await live()).version,from);
      assert.equal(schema(),92);
      assert.equal(digest(dbFile,'sha256'),oldDigest);
      console.log('PASS '+from+' -> 0.9.95 refused: '+code+'; '+message);
      console.log('PASS same process, schema 92, Store bytes and current release; repeat returned '+next.outcome);
    } else {
      if(thrown)throw thrown;
      assert.equal(result.outcome,'updated',JSON.stringify(result));
      assert.ok(acted.includes('stop')&&acted.includes('restart'),'the original updater performed the cutover');
      assert.equal(fs.realpathSync(current),candidate);
      assert.equal((await live()).version,'0.9.95');
      assert.equal(schema(),90);
      assert.deepEqual(activeClaim(claimed),before);
      assert.equal(cli(['get',claimed]).status,'claimed');
      const oldJob=cli(['get',waiting]);
      assert.equal(oldJob.status,'queued');assert.equal(oldJob.consumer,t3);
      submit('req_maint_rehearsal_t3_after',t3);
      console.log('PASS '+from+' -> 0.9.95 used the old updater at schema 90; original queue and active lease retained; new T3 consumer admitted');
    }
  } finally {
    try {await stop();}
    finally {
      try {await registry?.stop();}
      finally {makeWritable(scratch);fs.rmSync(scratch,{recursive:true,force:true});}
    }
  }
});
