import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';

// What a restart does to a check that runs for a claimed job. The store and the workspace are the real ones; the host sandbox is not.
const REPO='example-owner/fixture',LEASE=600000;
fs.mkdirSync(path.join(os.homedir(),'.tmp'),{recursive:true,mode:0o700});
const home=fs.mkdtempSync(path.join(os.homedir(),'.tmp','restart-checks-'));
process.on('exit',()=>fs.rmSync(home,{recursive:true,force:true}));
Object.assign(process.env,{HOME:home,XDG_CONFIG_HOME:path.join(home,'.config'),DOT_BRIDGE_WORKSPACE_ROOT:path.join(home,'work'),DALAN_HOST_CHECKS:'1'});
const repo=path.join(home,'repo');fs.mkdirSync(repo);process.env.DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE=repo;
const git=(...args)=>{const r=spawnSync('git',['-C',repo,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.test');
fs.writeFileSync(path.join(repo,'deps.lock'),'base\n');git('add','.');git('commit','-qm','base');
const {Store}=await import('./store.mjs');
const {Workspace}=await import('./workspace.mjs');
const {preparePreparedEnv,setupNetworkMissing}=await import('./prepared-env.mjs');
const {withCheckOutcome}=await import('./lifecycle.mjs');
const {writeOwnerHostChecks}=await import('../scripts/lib/owner-host-checks.mjs');
const until=async(done,label)=>{for(const limit=Date.now()+4000;!done();) {assert.ok(Date.now()<limit,label);await new Promise(r=>setTimeout(r,10));}};
const STOPPED={verified:true,reason:'systemd_control_group_stopped',remaining_pids:[]};

function fixture(t,{setup}={}) {
  writeOwnerHostChecks(home,REPO,{default:{argv:['/runtime/node','-e','0'],timeout_ms:1800000,output_bytes:8192,...(setup?{setup:{argv:['/usr/bin/true'],inputs:['deps.lock']}}:{})}});
  const clock={now:Date.parse('2026-12-01T12:00:00Z')}, id='req_'+path.basename(fs.mkdtempSync(path.join(home,'job-'))).slice(4);
  const store=new Store(path.join(home,id+'.db'),{now:()=>clock.now,limits:{leaseMs:LEASE}}), workspace=new Workspace(store);
  t.after(()=>store.db.close());
  store.submit({schema_version:1,request_id:id,brief:'fixture',inputs:[{github_repo:REPO,base_sha:git('rev-parse','HEAD')}],expected_output:'patch',execution_scope:'implementation'},{mode:'none'},null,'owner');
  const claim=store.claim(id,'worker','subject').claim_id;
  workspace.ensure(id,claim,'subject');
  const host={runs:0,done:false};
  workspace.runConfined=async(requestId,dir,argv,spec,{cancelled,onStarted,checkRunId})=>{
    host.runs++;onStarted({phase:'check'});
    // What the running host service records, and what makes the check hold the claim.
    store.recordSandboxStop(checkRunId,'host',{verified:false,reason:'running',receipt_protocol:1});
    let ended=false;
    while(!host.done&&!(ended=cancelled())) await new Promise(r=>setTimeout(r,10));
    const phase={name:'check',exit:{code:ended?125:0},bytes:Buffer.from('fixture\n'),timedOut:false,cancelled:ended,stop:STOPPED};
    return {...phase,phases:[phase],budgets:spec.host_budget,usage:null,usage_complete:true,dependencies:null,duration_ms:1};
  };
  const rows=()=>store.db.prepare('SELECT * FROM check_jobs WHERE request_id=? ORDER BY rowid').all(id);
  return {store,workspace,clock,host,rows,claim:()=>store.liveHeldClaim(id,claim,'subject','dot'),
    check:byFinish=>workspace.check(id,claim,'subject','default','dot',undefined,undefined,undefined,byFinish)};
}

// First in this file: all tests here share one queue, and the setup below whose stop is never proved keeps its place, as it should.
test('a run that never reached its start gives its place back; one that did start keeps it until its stop is proved',async()=>{
  fs.mkdirSync(path.join(home,'work'),{recursive:true,mode:0o700}); // the bridge makes it at its start
  const {writeHostStart,writeHostStop}=await import('./host-budget-receipts.mjs'), order=[]; let receipts, holder;
  const ws={store:{db:{prepare:()=>({get:()=>({owner_hash:'seat-owner'})})}},runAdmittedCheck:async(id,dir,command,spec,options)=>{ order.push(id); return holder(id); }};
  // Together they need more memory than there is, so the second one starts only when the place of the first one is free.
  const run=(id,checkRunId)=>Workspace.prototype.runConfined.call(ws,id,'/unused',['unused'],{host_budget:{memory_bytes:2**40}},{checkRunId,cancelled:()=>false});
  const stop=STOPPED, lost=Object.assign(new Error('no reply'),{hostInvoked:true});
  holder=id=>{ if(id==='never') throw lost; return {stop}; };
  await assert.rejects(run('never','check_never'),/no reply/);
  await run('after','check_after');
  assert.deepEqual(order,['never','after']);
  holder=id=>{ if(id!=='started') return {stop};
    receipts={receiptDir:path.join(home,'work','host-receipts'),checkRunId:'check_started',invocationId:'a'.repeat(32)}; writeHostStart(receipts); throw lost; };
  await assert.rejects(run('started','check_started'),/no reply/);
  const next=run('next','check_next');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(order,['never','after','started'],'something of it may still run');
  writeHostStop({...receipts,verified:true,remaining_pids:[]});
  await next;
  assert.deepEqual(order,['never','after','started','next']);
});

for(const byFinish of [false,true]) test(`a check that outlasts the lease keeps its job through the stop${byFinish?', also in a hand-in':''}`,async t=>{
  const f=fixture(t),running=f.check(byFinish);
  await until(()=>f.host.runs===1,'the check runs');
  f.clock.now+=LEASE+60000;
  assert.ok(f.claim(),'the running check holds the claim');
  f.workspace.stopChecksForRestart();
  const stopped=await running;
  assert.equal(stopped.status,'interrupted',JSON.stringify(stopped));
  assert.equal(f.claim()?.lease_deadline_at,new Date(f.clock.now+LEASE).toISOString(),'the lease starts anew when the check ends');
  f.host.done=true;f.workspace.restartCalledOff();f.workspace.resumeInterruptedChecks();
  if(byFinish) { assert.equal(stopped.resumed_as,undefined);assert.equal((await f.check(true)).status,'completed');return; }
  await until(()=>f.rows().at(-1).status==='completed','the same claim gets its check: '+JSON.stringify(f.rows()));
  assert.equal(f.rows().at(-1).id,stopped.resumed_as);
});

test('a check that is refused when it should start again counts as not run, with the reason',async t=>{
  const f=fixture(t),running=f.check();
  await until(()=>f.host.runs===1,'the check runs');
  f.workspace.stopChecksForRestart();await running;
  fs.writeFileSync(path.join(home,'.config/dot-bridge/host-check-allowlist.json'),JSON.stringify({version:1,checks:[]}),{mode:0o600});
  f.workspace.restartCalledOff();f.workspace.resumeInterruptedChecks();
  await until(()=>f.rows().at(-1).status!=='queued','the check is settled');
  const last=f.rows().at(-1);
  assert.equal(last.status,'skipped');
  assert.match(last.error,/host_check_not_allowlisted/);
  assert.equal(withCheckOutcome(last).outcome,'not_run');
  assert.equal(f.host.runs,1);
});

for(const proved of [true,false]) test(`a check stopped in the owner's setup ${proved?'starts again when that setup is proved to have stopped':'does not start again beside a setup that may still run'}`,
  {skip:setupNetworkMissing().length?'pasta/ip not installed':false},async t=>{
  const f=fixture(t,{setup:true});
  let setups=0;
  f.workspace.prepareOwnerSetup=args=>preparePreparedEnv({...args,cacheDir:path.join(home,'prepared-'+proved)});
  f.workspace.runSetupBudget=async({cancelled,checkRunId,receiptDir})=>{
    const {prepareHostReceipts,writeHostStart}=await import('./host-budget-receipts.mjs');
    assert.match(checkRunId,/^setup_check_/);
    writeHostStart({...prepareHostReceipts({checkRunId,receiptDir}),invocationId:'b'.repeat(32)});
    if(++setups===1) { while(!cancelled()) await new Promise(r=>setTimeout(r,10));
      return {phases:[],cancelled:true,error:'cancelled',bytes:Buffer.alloc(0),stop:proved?STOPPED:{verified:false,reason:'cgroup_not_empty',remaining_pids:[1]}}; }
    return {phases:[{name:'setup',exit:{code:0}}],bytes:Buffer.alloc(0),stop:STOPPED};
  };
  const running=f.check();
  let early;
  running.then(value=>{early=value;});
  await until(()=>setups===1||early,'the setup runs');
  assert.equal(early,undefined,JSON.stringify(early));
  f.workspace.stopChecksForRestart();
  const stopped=await running;
  assert.equal(stopped.status,'interrupted',JSON.stringify(stopped));
  f.host.done=true;f.workspace.restartCalledOff();f.workspace.resumeInterruptedChecks();
  if(proved) { await until(()=>f.rows().at(-1).status==='completed','it starts again');return; }
  assert.equal(stopped.resumed_as,undefined);
  assert.match(stopped.error,/could not prove that its preparation stopped/);
  assert.deepEqual(f.rows().map(row=>row.status),['interrupted'],'nothing waits to start');
  assert.equal(setups,1);
  for(const handIn of [false,true])assert.match((await f.check(handIn)).reason,/host_stop_unverified/);
  assert.equal(setups,1,'the worker cannot start another preparation beside it');
});

test('a hand-in with unproved stopped preparation gives truthful restart advice',t=>{
  const f=fixture(t), c=f.claim(), checkRunId='check_fixture_unproved';
  f.store.db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at) VALUES(?,?,?,?,?,'running',?)")
    .run(checkRunId,c.request_id,c.claim_id,'default','fixture',new Date().toISOString());
  const stopped=f.workspace.recordRestartInterruption({requestId:c.request_id,claimId:c.claim_id,subject:'subject',worker:'dot',checkId:'default',checkRunId,initiatedByFinish:true,setupStopUnproved:true});
  assert.equal(stopped.resumed_as,undefined);
  assert.match(stopped.error,/could not prove that its preparation stopped/);
  assert.doesNotMatch(stopped.error,/It runs again when the job is handed in again/);
});

test('a durable preparation start holds checks and hand-ins through a restart until its own stop arrives',async t=>{
  const {prepareHostReceipts,writeHostStart,writeHostStop}=await import('./host-budget-receipts.mjs');
  const f=fixture(t), c=f.claim(), checkRunId='check_fixture_setup';
  const receipt={...prepareHostReceipts({receiptDir:path.join(home,'work','host-receipts'),checkRunId:'setup_'+checkRunId}),invocationId:'a'.repeat(32)};
  writeHostStart(receipt);
  const evidence={host:{verified:false,receipt_protocol:1},setup:{verified:false,receipt_protocol:1}};
  f.store.db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_evidence) VALUES(?,?,?,?,?,'running',?,?)")
    .run(checkRunId,c.request_id,c.claim_id,'default','fixture',new Date().toISOString(),JSON.stringify(evidence));
  const workspace=new Workspace(f.store);
  let calls=0;
  workspace.prepareDependencies=async()=>{calls++;throw new Error('unexpected retry');};
  const retry=handIn=>workspace.check(c.request_id,c.claim_id,'subject','default','dot',undefined,undefined,undefined,handIn);
  assert.notEqual(f.rows()[0].stop_verified,1,'no check start is no proof that setup stopped');
  for(const handIn of [false,true])assert.match((await retry(handIn)).reason,/host_stop_unverified/);
  assert.equal(calls,0);
  workspace.resumeInterruptedChecks();
  assert.equal(f.store.chargesWithoutStopProof('dot').length,1);
  writeHostStop({...receipt,verified:true,remaining_pids:[]});
  // Fail first the setup write, then the final write that frees the slot.
  for(const verified of [0,1]) {
    f.store.db.exec(`CREATE TEMP TRIGGER refuse_stop BEFORE UPDATE OF stop_verified ON check_jobs
      WHEN NEW.stop_verified=${verified} BEGIN SELECT RAISE(ABORT,'stop write failed'); END`);
    assert.throws(()=>workspace.resumeInterruptedChecks(),/stop write failed/);
    f.store.db.exec('DROP TRIGGER refuse_stop');
    assert.equal(f.store.chargesWithoutStopProof('dot').length,1);
  }
  workspace.resumeInterruptedChecks();
  assert.equal(f.store.chargesWithoutStopProof('dot').length,0,'a late receipt frees the slot without manual verification');
  assert.equal(f.rows()[0].stop_verified,1);
  f.host.done=true;
  assert.equal((await f.check()).status,'completed');
});

test('a setup that got no place in the queue leaves the check busy, not failed; a stop that is not proved does not',async t=>{
  for(const [unproved,status] of [[false,'busy'],[true,'failed']]) {
    const f=fixture(t);
    f.workspace.prepareEnvironment=async()=>{ throw Object.assign(new Error('the host is busy'),{code:'host_busy',...(unproved?{setupStopUnproved:true}:{})}); };
    const answer=await f.check();
    assert.equal(answer.status,status,JSON.stringify(answer));
    assert.deepEqual([f.rows()[0].status,f.host.runs],[status,0]);
    if(!unproved) {
      assert.equal(withCheckOutcome(f.rows()[0]).outcome,'not_run');
      assert.equal(JSON.parse(f.rows()[0].stop_evidence).host.reason,'host_supervisor_not_started','a hand-in accepts it as never started');
    }
  }
});

test('the time of a check in the queue counts from the end of its setup',async t=>{
  const f=fixture(t); let queued; const {runConfined}=f.workspace;
  f.workspace.prepareEnvironment=async()=>{ f.clock.now+=40*60000; return {state:'prepared',toolchain:null,preparedEnv:null}; };
  f.workspace.runConfined=(...args)=>{ queued=JSON.parse(f.rows()[0].stop_evidence).supervised_started_ms; f.host.done=true; return runConfined(...args); };
  const answer=await f.check();
  assert.equal(answer.status,'completed',JSON.stringify(answer));
  assert.equal(queued,f.clock.now);
});

test('a check that got its place after the lease had ended keeps its job and its result',async t=>{
  const f=fixture(t), {runConfined}=f.workspace, id=f.claim().request_id, record=f.store.recordCheckLaunchForDeadline; let refused, launch;
  f.store.recordCheckLaunchForDeadline=function(...args) { try { return record.apply(this,args); } catch(error) { launch=error; throw error; } };
  f.workspace.runConfined=(...args)=>{
    const past='2000-01-01T00:00:00.000Z';
    f.store.db.prepare('UPDATE claims SET last_claim_activity_at=?,last_progress_at=?,lease_deadline_at=?,lease_boot_id=NULL,lease_deadline_monotonic_ms=NULL WHERE request_id=?').run(past,past,past,id);
    assert.throws(()=>f.store.resume(id,'subject'),error=>{ refused=error.message; return true; });
    f.host.done=true; return runConfined(...args);
  };
  const answer=await f.check();
  assert.equal(launch,undefined,launch?.stack);
  assert.equal(answer.status,'completed',JSON.stringify([answer,refused,f.rows()[0].stop_evidence]));
});

for(const [name,ended] of [['the install step fails',{exit:{code:1},phases:[{name:'install',exit:{code:1},bytes:Buffer.from('no network\n'),timedOut:false,cancelled:false,stop:STOPPED}],stop:STOPPED}],
  ['the check got no place',{check_busy:true,notStarted:true,busy_retries:0,phases:[],stop:{verified:true,reason:'host_not_started'}}]])
test(`${name} after the lease had ended: the worker gets the real reason and keeps its job`,async t=>{
  const f=fixture(t);
  f.store.limits.workerClaimSilenceMs={dot:20*60000};
  f.workspace.runConfined=async(requestId,dir,argv,spec)=>{ f.clock.now+=31*60000;
    return {timedOut:false,cancelled:false,budgets:spec.host_budget,usage:null,usage_complete:true,dependencies:null,duration_ms:1,...ended}; };
  const answer=await f.check();
  assert.doesNotMatch(JSON.stringify(answer),/lease_expired/);
  assert.equal(answer.status,ended.check_busy?'busy':'completed',JSON.stringify(answer));
  if(!ended.check_busy) assert.equal(answer.phase,'install');
  f.clock.now+=5*60000;
  assert.ok(f.claim(),'the worker can act on the answer');
});
