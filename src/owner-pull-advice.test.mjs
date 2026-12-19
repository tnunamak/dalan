import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSignal} from './signal.mjs';
import {DatabaseSync} from 'node:sqlite';
import {ownerBoundPullWorker,describePullOffer,maxBatchPull} from './pull-pacing.mjs';
import {createWorkerInstructionRelease,builtinReleaseTargets} from './worker-release-instructions.mjs';
import {formatStatusSummary} from './status-summary.mjs';
import {Store} from './store.mjs';
import {isReleaseProbeRow,RELEASE_PROBE_BRIEF,RELEASE_PROBE_OUTPUT} from './release-probe.mjs';

const pin={worker:'dot',issuer:'https://fixture.invalid',subject:'holder',client_id:'client',connection_id:'grant'};
const principal={...pin,builtin:true,scopes:new Set(['dalan.work'])};
test('an undeclared pull is advised the available width, capped by describePullOffer and maxBatchPull',()=>{
  const hint=(declared,available=8,ready=8)=>
    describePullOffer({declared,advised:available,free:available,available,ready}).next;
  assert.equal(maxBatchPull,8);
  assert.equal(ownerBoundPullWorker(principal,[pin]),true);
  assert.equal(hint(undefined),8);
  assert.equal(hint(0),0);
  assert.equal(hint(2),2);
  assert.equal(hint(undefined,0),0);
  assert.equal(hint(undefined,8,1),1);
  assert.equal(hint(undefined,12,12),maxBatchPull);
  assert.equal(ownerBoundPullWorker({...principal,connection_id:'borrowed'},[pin]),false);
  assert.equal(ownerBoundPullWorker({...principal,builtin:false},[pin]),false);
  assert.equal(ownerBoundPullWorker({...principal,scopes:new Set(['dalan.read'])},[pin]),false);
  assert.equal(ownerBoundPullWorker({...principal,client_id:'rotated'},[pin]),false);
});

test('the signal count sees fresh committed rows, excludes withdrawn or expired rows, and does not count held work',()=>{
  let now=Date.parse('2030-04-05T00:00:00Z');
  const store=new Store(':memory:',{now:()=>now});
  const req=(id,extra={})=>({schema_version:1,request_id:id,brief:'synthetic',inputs:[],expected_output:'result',execution_scope:'read-only',...extra});
  try{
    assert.equal(store.signalPendingCount('dot'),0);
    // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the claimable job is submitted first so it is the head.
    store.submit(req('count_claimable'),{mode:'none'},null,'dot');
    store.submit(req('count_recent',{valid_until:new Date(now+100).toISOString()}),{mode:'none'},null,'dot');
    assert.equal(store.signalPendingCount('dot'),2);
    assert.equal(store.signalPendingCount('muse'),0);
    assert.equal(store.signalPendingCount('dot'),2);
    store.claim('count_claimable','worker');
    assert.equal(store.signalPendingCount('dot'),1);
    now+=101;
    assert.equal(store.signalPendingCount('dot'),0);
  }finally{store.db.close();}
});

test('each owned signal is fresh and a different token gets no worker data',()=>{
  const dir=mkdtempSync(join(tmpdir(),'dalan-owned-signal-'));
  let at=0,ready=0,reads=0;
  const store={hasWakeFor:worker=>worker==='dot'&&ready>0,signalPendingCount:worker=>{
    reads++;
    return worker==='dot'?ready:0;
  }};
  const log=[];
  try{
    const signal=createSignal({dir,store,workerNames:()=>['dot','muse'],publicUrl:'https://fixture.invalid',log:entry=>log.push(entry),now:()=>at});
    const real=worker=>new URL(signal.tokenUrl({worker}).url).pathname;
    const primarySignal=real('dot'), alternateSignal=real('muse');
    const get=url=>{
      let status,body;
      assert.equal(signal.handle({url,method:'GET',socket:{remoteAddress:'fixture'}},{
        writeHead(code){status=code;},end(text){body=text;},
      }),true);
      return {status,body:body===undefined?null:JSON.parse(body)};
    };
    assert.deepEqual(get(primarySignal),{status:200,body:{work:false,ready_queued:0}});
    ready=3;at+=5500;
    assert.deepEqual(get(primarySignal),{status:200,body:{work:true,ready_queued:3}});
    at+=5500;
    assert.deepEqual(get(alternateSignal),{status:200,body:{work:false,ready_queued:0}});
    assert.deepEqual(get('/signal/'+'0'.repeat(64)),{status:404,body:null});
    assert.equal(reads,3);
    assert.ok(log.every(row=>!('ready_queued' in row)));
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('new guidance changes the instruction digest, not the declared tool schema',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const options={version:'0.9.16',tools:[{name:'list_pending',inputSchema:{type:'object',properties:{free_slots:{type:'integer'}}}}]};
    const current=createWorkerInstructionRelease(db,options);
    for(const worker of ['dot','muse']){
      const owner={...principal,worker};
      const installed=current.pending(owner).instructions;
      assert.match(installed,/use only the live grant/);
      assert.doesNotMatch(installed,/free_slots/,'capacity hints belong to the negotiated tool, not installed guidance');
      const old=createWorkerInstructionRelease(db,{...options,instructions:'Read the current assignment before taking action.'});
      assert.notEqual(old.metadata.instructions_sha256,current.metadata.instructions_sha256);
      assert.equal(old.metadata.schema_sha256,current.metadata.schema_sha256);
      assert.equal(current.refusal(owner,old.metadata,'list_pending'),null);
    }
  }finally{db.close();}
});

test('local status separates last hint, ready jobs and free lanes',()=>{
  const status={worker_pull_offers:{primary:{free_lanes:8,ready_queued_gross:3,last_observed_hint:null},alternate:{free_lanes:8,ready_queued_gross:8,last_observed_hint:{recommended_claims:2}}}};
  const text=formatStatusSummary(status,{home:'/synthetic'});
  assert.match(text,/primary pull: 8 free lanes, 3 ready \(gross, all generations\), last hint unknown/);
  assert.match(text,/alternate pull: 8 free lanes, 8 ready \(gross, all generations\), last hint 2/);
});

test('a worker with any name gets the same owner-bound offer and probe treatment as the original names',()=>{
  const resource='https://fixture.invalid/mcp';
  const store={activeConnection:worker=>({resource,connection_id:'grant-'+worker,client_id:'client-'+worker}),connectionIsLive:()=>true};
  const targets=builtinReleaseTargets(store,{issuer:pin.issuer,subject:pin.subject,resource,workers:['dot','agent1']});
  assert.deepEqual(targets.map(t=>t.worker),['dot','agent1']);
  for(const worker of ['dot','agent1']){
    const p={...pin,worker,client_id:'client-'+worker,connection_id:'grant-'+worker,builtin:true,scopes:new Set(['dalan.work'])};
    assert.equal(ownerBoundPullWorker(p,targets),true,worker);
    assert.equal(ownerBoundPullWorker({...p,connection_id:'borrowed'},targets),false,worker);
    const request_id='release_probe_'+'a'.repeat(44);
    const payload=JSON.stringify({request_id,schema_version:1,execution_scope:'read-only',brief:RELEASE_PROBE_BRIEF,expected_output:RELEASE_PROBE_OUTPUT,inputs:[]});
    const row={request_id,target_worker:worker,execution:'none',delivery:'none',payload};
    assert.equal(isReleaseProbeRow(row),true,worker);
    assert.equal(isReleaseProbeRow({...row,payload:payload.replace('read-only','write')}),false,worker);
  }
});
