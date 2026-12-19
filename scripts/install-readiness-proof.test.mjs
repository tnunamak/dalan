import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readServiceReadiness } from '../src/service-readiness.mjs';
import { DatabaseSync } from 'node:sqlite';
import { ensureWorkerModeTable,readOnlyWorkerMode } from '../src/worker-mode.mjs';
import { buildDoctorLayers } from '../src/doctor-layers.mjs';

test('callback and poll observations do not certify unattended operation',()=>{
  const db=new DatabaseSync(':memory:'); const now=100*60000;
  try {
    ensureWorkerModeTable(db);
    db.exec("CREATE TABLE subscriptions(id TEXT, worker TEXT, state TEXT, expires_at TEXT, verified_at TEXT);CREATE TABLE worker_calls(worker TEXT,tool TEXT,count INTEGER,minute INTEGER)");
    const until=new Date(now+60000).toISOString();
    db.prepare("INSERT INTO subscriptions VALUES('fixture-private-id','push','active',?,?)").run(until,new Date(now).toISOString());
    db.exec("INSERT INTO worker_calls VALUES('pull','list_pending',1,98),('pull','list_pending',1,99),('pull','list_pending',1,100)");
    for(const [worker,mode] of [['push','push'],['pull','poll']]) {
      const view=readOnlyWorkerMode(db,worker,now);
      assert.equal(view.evidenced_mode,mode,'the transport/queue routing observation is not removed');
      assert.equal(view.unattended,false,'neither callback nor repeated polling proves an unattended run');
    }
  } finally { db.close(); }
});

const NOW=100*60000;
const scope={home:'fixture-home',issuer:'fixture-issuer',release:'fixture-version',schema:89,adapter:'fixture-adapter',catalog:'fixture-catalog'};
const rolePins={worker:'fixture-worker',requester:'fixture-requester'};
const pin='sha512-'+'A'.repeat(86)+'==';
const observed=(role)=>({...scope,at:NOW,role,authority:rolePins[role],authenticated:true,confirmedMcp:true});
const base={now:NOW,scope,rolePins,pinnedArtifact:pin,artifact:{...scope,integrity:pin,at:NOW,independentlyVerified:true},
  worker:observed('worker'),requester:observed('requester'),origin:{...scope,at:NOW,verified:true},restore:{...scope,at:NOW,verified:true,independentlyVerified:true},independentReceipt:{...scope,at:NOW,verified:true,independentlyVerified:true}};
const chain=(kinds)=>kinds.map((stage,i)=>({...scope,stage,at:NOW-1000+i,independentlyVerified:true,authority:rolePins.worker,
  event:'fixture-event',run:'fixture-run',reservedSlot:'fixture-seat',job:'fixture-job',claim:'fixture-claim',epoch:1}));

test('managed readiness requires exact current artifact, separately authorized MCP exchanges, and a real pickup sequence',async()=>{
  const {evaluateInstallReadiness,observeWakeChain}=await import('../src/install-readiness-proof.mjs');
  const wake={mode:'push',stages:chain(['event_accepted','authorized_host_run','authenticated_pull','grant','substantive_start'])};
  const evalProof=more=>evaluateInstallReadiness({...base,wake,...more});
  assert.equal(evalProof({}).managed_readiness,'verified');
  for(const bad of [{artifact:{...base.artifact,schema:88}},{artifact:{...base.artifact,catalog:'other'}},
    {pinnedArtifact:undefined},{requester:observed('worker')},{requester:{...base.requester,authority:rolePins.worker}},
    {origin:{...base.origin,verified:false}},{restore:undefined},{independentReceipt:{...base.independentReceipt,independentlyVerified:false}},{wake:{qualified:true}},{wake:{...wake,stages:wake.stages.slice(0,4)}},
    {wake:{...wake,stages:[...wake.stages.slice(0,4),{...wake.stages[4],claim:'wrong'}]}}]) {
    assert.equal(evalProof(bad).managed_readiness,'unqualified');
  }
  const pull={mode:'pull_only',stages:chain(['authenticated_pull','grant','substantive_start'])};
  assert.equal(evalProof({wake:pull}).wake,'qualified_pull_only');
  assert.deepEqual(observeWakeChain({...pull,authority:rolePins.worker,scope,now:NOW}),{qualified:true,unattended:false});
  assert.equal(evalProof({worker:{serverObserved:true}}).worker_mcp,'server_observed');
  assert.deepEqual([evalProof({restore:undefined}).restore_witness,evalProof({independentReceipt:undefined}).independent_receipt],['not_verified','not_verified']);
});

test('bounded worker observations need successful authenticated replies on the same live connection', async()=>{
  const { createWorkerMcpObservations }=await import('../src/install-readiness-proof.mjs');
  let now=NOW,live=true;
  const observations=createWorkerMcpObservations({clock:()=>now});
  const principal={builtin:true,worker:'worker',client_id:'private-client',connection_id:'private-connection',scopes:new Set(['dalan.read','dalan.work'])};
  const send=(method,more={})=>observations.record({principal,method,session:'fixture-a',httpFinished:true,reply:{result:{tools:[]}},...more});
  const list=()=>observations.read({live:()=>live});
  send('tools/list');assert.deepEqual(list(),[]);
  send('initialize',{httpFinished:false});send('tools/list');assert.deepEqual(list(),[]);
  send('initialize');send('tools/list',{session:'fixture-b'});assert.deepEqual(list(),[]);
  send('tools/list');
  assert.deepEqual(list(),[{worker:'worker',mcp:'server_observed',authenticated_pull:'not_observed',timer:'not_observed',unattended:false}]);
  for(let i=0;i<3;i++) {send('tools/call',{tool:'list_pending'});now+=60000;}
  assert.equal(list()[0].authenticated_pull,'spaced_pulls_observed');
  assert.doesNotMatch(JSON.stringify(list()),/private|fixture/);
  live=false;assert.deepEqual(list(),[]);
  live=true;now+=31*60000;assert.deepEqual(list(),[]);
});

test('doctor orders observed faults and reports only redacted readiness and remedies',()=>{
  const snapshot={serving_release:'0.9.91',clock:{status:'unverified',reason:'outside_clock_bound'},port_bound:false,
    setup_readiness:{artifact:'pin_not_observed',origin:'not_verified',worker_mcp:'server_observed',requester_mcp:'not_observed',
      restore_witness:'not_verified',wake:'not_qualified',first_worker_observations:[{worker:'worker',mcp:'server_observed',token:'fixture-private'}]}};
  const facts=buildDoctorLayers({homeSelected:true,running:true,snapshot,diskFree:0,resourceOrigin:null,
    artifactPin:{version:'0.9.90',integrity:pin,status:'recorded_not_verified'},serviceInstall:'installer-plan-binding-mismatch'});
  assert.equal(facts.first_blocking,'home_platform_service');
  assert.equal(facts.setup_readiness.managed_readiness,'unqualified');
  assert.equal(facts.setup_readiness.worker_mcp,'server_observed');
  assert.equal(facts.setup_readiness.requester_mcp,'not_observed');
  assert.doesNotMatch(JSON.stringify(facts),/fixture-private/);
  assert.deepEqual([facts.setup_readiness.restore_witness,facts.setup_readiness.independent_receipt,facts.setup_readiness.wake],['not_verified','not_verified','not_qualified']);
  for(const id of ['serving_release_drift','stale_plan','clock','port_not_bound','disk_low','origin_assurance','restore_witness','independent_receipt','wake_chain'])
    assert.ok(facts.layers.flatMap(l=>l.findings).some(f=>f.id===id&&f.actor==='owner'&&f.remedy),id);
});


test('local install completion can report a pin but cannot certify the serving artifact or either MCP role',t=>{
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-pinned-install-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const config=path.join(home,'.config/dalan');
  fs.mkdirSync(config,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(config,'service-install.json'),JSON.stringify({schema_version:1,home,unit:'fixture',install_phase:'completed',
    version:'0.9.91',release_integrity:pin}),{mode:0o600});
  const report=readServiceReadiness(home);
  assert.equal(report.managed_readiness,'unqualified');
  assert.deepEqual(report.artifact_pin,{version:'0.9.91',integrity:pin,status:'recorded_not_verified'});
  assert.equal(report.worker_mcp,'not_checked');
  assert.equal(report.requester_mcp,'not_checked');
});
