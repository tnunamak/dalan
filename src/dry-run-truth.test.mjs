import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';
import {Store} from './store.mjs';
import {createT3Destination} from './destinations/t3.mjs';

const req='req_dry_fixture';
const noProbe=()=>assert.fail('fixture must not touch a transport');
const fixtureEnv={DALAN_T3_DRY_RUN:'1'};
const row={request_id:req,status:'claimed',thread_id:'fixture-thread',environment_id:'fixture-env',delivery_mode:'t3:fixture-thread',revision:0};
const item={id:'fixture-notice',kind:'blocker',request_id:req,body:'{"note":"inert"}'};

test('direct fixture adapter cannot simulate acceptance or poll held or uncertain rows',async()=>{
  const destination=createT3Destination({env:fixtureEnv,store:{get:()=>row,heldDeliveries:noProbe},callT3:noProbe,inspectThread:noProbe,reconcileMarker:noProbe});
  assert.deepEqual(await destination.send(item,{started:{attempts:0}}),{state:'preview',reason:'T3 fixture dry run; nothing sent',sendStarted:false});
  assert.deepEqual(await destination.releaseHeld(),[]);
  assert.equal((await destination.reconcile(item,row)).state,'deferred');
});

test('an exact locally kept W2 ACK can still reconcile, with no remote observation',async()=>{
  let repaired=0;
  const destination=createT3Destination({env:fixtureEnv,store:{get:()=>row},reconcileMarker:noProbe,
    ackLedger:{key:()=> 'exact',has:key=>key==='exact',exactEffect:()=> 'same-effect'},
    w2Wake:{settleAcknowledgedThread: details=>{assert.equal(details.eventId,item.id);repaired++;return {ok:true};}}});
  assert.equal((await destination.reconcile(item,row)).state,'confirmed');
  assert.equal(repaired,1);
});

test('dry run filters before cap and reservation, preserves sending evidence, selects same-job webhook',()=>{
  const db=new Store(':memory:');
  const saved=process.env.DALAN_T3_DRY_RUN;
  try {
    process.env.DALAN_T3_DRY_RUN='1';
    db.submit({schema_version:1,request_id:req,brief:'Inert',expected_output:'None',execution_scope:'read-only',inputs:[]},{mode:'t3',threadId:row.thread_id},row.environment_id,'fixture-owner');
    const insert=db.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at,state) VALUES(?,?,?,'2026-01-01',?)");
    for(let i=0;i<12;i++)insert.run('a'+i,'blocker',req,'pending');
    insert.run('z-webhook','event',req,'pending');
    insert.run('old-attempt','blocker',req,'sending');
    assert.deepEqual(db.due().map(n=>n.id),['z-webhook']);
    assert.equal(db.startAttempt('a1',[]),null);
    db.recoverSends();
    assert.deepEqual(db.db.prepare("SELECT id,state,attempts FROM notifications WHERE id IN ('old-attempt','a1','z-webhook') ORDER BY id").all().map(x=>[x.id,x.state,x.attempts]),[['a1','pending',0],['old-attempt','sending',0],['z-webhook','pending',0]]);
    assert(!db.get(req).lifecycle_events.some(e=>e.type==='delivery_sent'||e.type==='delivery_uncertain'));
    for(let i=0;i<30;i++)insert.run('uncertain-'+String(i).padStart(2,'0'),'blocker',req,'uncertain');
    insert.run('z-webhook-uncertain','event',req,'uncertain');
    assert.deepEqual(db.uncertainBatch(undefined,25,{excludeFixtureT3:true}).map(n=>n.id),['z-webhook-uncertain']);
    const first=db.fixtureT3AckBatch();
    assert.equal(first.length,25);
    assert.equal(db.fixtureT3AckBatch(first.at(-1).id).length,5);
  } finally { if(saved===undefined)delete process.env.DALAN_T3_DRY_RUN;else process.env.DALAN_T3_DRY_RUN=saved;db.db.close(); }
});

function fragment(file,start,end){
  const text=readFileSync(new URL(file,import.meta.url),'utf8');
  const from=text.indexOf(start),to=text.indexOf(end,from);
  assert(from>=0&&to>from);
  return text.slice(from,to);
}

test('routed preview envelope says the bypassed admission gates were not checked',()=>{
  const projection=fragment('./server.mjs','const policyReceipt=result=>{','  if(old)return policyReceipt');
  const run=(dryRun,result)=>vm.runInNewContext(projection+'\nJSON.stringify(policyReceipt(result))',{dryRun,result,identity:{},execution:'worker',checkPreparation:()=>null});
  const receipt=JSON.parse(run(true,{dry_run:true,stored:false,verdict:'admissible'}));
  assert.equal(receipt.verdict,'defer');
  assert.equal(receipt.preview.status,'conditional');
  assert.equal(receipt.dry_run,true);
  assert.equal(receipt.stored,false);
  assert.deepEqual(receipt.preview.unchecked,['bridge_open','recovery_point_open','destination_approval','repository_readiness']);
  assert.deepEqual(JSON.parse(run(false,{status:'queued'})),{status:'queued',execution:'worker'});
});

test('materialize CLI JSON keeps plan-only flags and strips result branch for unpublished preview',()=>{
  const projection=fragment('../bin/dot-worker.mjs','      const newOperationNoEffect=newOperationNote','      if(!json) {\n        const reason=refused');
  const run=dryRun=>{
    const result={published:false,branch:'mock-branch',decision:{reason:'inert'}};
    const parsed=new Set(dryRun?['--dry-run']:[]);
    vm.runInNewContext(projection,{result,parsed,newOperationNote:()=>null});
    return result;
  };
  assert.deepEqual(run(true),{published:false,dry_run:true,decision:{reason:'inert'}});
  assert.deepEqual(run(false),{decision:{reason:'inert'}});
});
