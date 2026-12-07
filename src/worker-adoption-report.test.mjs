import assert from 'node:assert/strict';
import {test} from 'node:test';
import {releaseAdoptionReport,collectReleaseAdoption} from './worker-adoption-report.mjs';
const a='2026-12-04T23:00:00.000Z', b='2026-12-05T01:00:00.000Z', c='2026-12-05T02:00:00.000Z';
const d='2026-12-05T03:00:00.000Z',e='2026-12-05T04:00:00.000Z';
const probe='release_probe_'+ 'a'.repeat(44);
const jobs=['alpha','beta','missing','filler',probe].map(id=>({
  request_id:id,caller_waiting:1, owner_bound:true, durable_offer:id==='alpha',classification:id==='filler'?'fleet_filler':null,
}));
const event=(id,cl,epoch,type,at,worker='dot')=>({request_id:id,claim_id:cl,epoch,type,at,worker,source:'live'});
test('crossing and concurrent claims, known replay exclusions and unknown coverage',()=>{
  const result=releaseAdoptionReport({day:'2026-12-05',now:Date.parse(e),jobs,events:[
    event('alpha','x',1,'claimed',a),event('alpha','x',1,'claimed',a),event('alpha','x',1,'abandoned',c),
    event('alpha','y',2,'claimed',b),event('alpha','y',2,'completed',d),event('beta','b',1,'claimed',b,'muse'),
    event('missing','m',1,'claimed',b),event('filler','f',1,'claimed',b),event(probe,'p',1,'claimed',b)],
    claims:[{request_id:'beta',claim_id:'b',epoch:1,state:'active',lease_deadline_at:d,worker:'muse'}],handoffs:[
      {id:'routed',at:b,eligible:true,route:'dalan',request_id:'alpha'},
      {id:'routed',at:b,eligible:true,route:'dalan',request_id:'alpha'},
      {id:'local',at:b,eligible:true,route:'local'},
      {id:'no durable evidence',at:b,eligible:true,route:'dalan',request_id:'beta'},
      {id:'fake-probe',at:b,eligible:true,route:'dalan',request_id:probe,kind:'probe'},
      {id:'outside day',at:a,eligible:true,route:'local'},
    ]});
  assert.equal(result.workers['dot'].claimed_slot_hours,3);
  assert.equal(result.workers.muse.claimed_slot_hours,2);
  assert.equal(result.workers['dot'].unknown_attempt_ends,1);
  assert.equal(result.excluded_attempts,2);
  assert.deepEqual(Object.values(result.handoffs).slice(0,5),[3,1,1,1,null]);
  assert.doesNotMatch(JSON.stringify(result),/alpha|fake-probe|request_id/);
});

test('historical report counts the in-day portion of a claim that completed just after midnight',async()=>{
  const {Store}=await import('./store.mjs');
  const claimAt='2026-12-05T23:59:30.000Z';
  let wall=Date.parse(claimAt);
  const store=new Store(':memory:',{now:()=>wall});
  const request_id='fixture_caller_bound';
  try{
    const payload={schema_version:1,request_id,inputs:[],brief:'Caller private text, inert fixture',
      expected_output:'one fixture',execution_scope:'read-only'};
    store.submit(payload,{mode:'none'},null,'fixture-owner',false,null,'normal',null,payload,null,'dot','worker','worker',
      null,null,'original-command',null,null,null,null,null,null,null,true);
    const claim=store.claim(request_id,'fixture-worker','fixture-subject',4);
    assert.equal(store.get(request_id).timing.first_substantive_at,null);
    wall+=1_000;
    store.recordToolActivity(request_id,'fixture-subject','dot','read_file',{workspace:true,claimId:'wrong'});
    assert.equal(store.get(request_id).timing.first_substantive_at,null);
    store.recordToolActivity(request_id,'fixture-subject','dot','read_file',{workspace:true,claimId:claim.claim_id});
    const first=new Date(wall).toISOString();
    assert.equal(store.get(request_id).timing.first_substantive_at,first);
    wall+=1_000;
    store.recordToolActivity(request_id,'fixture-subject','dot','read_file',{workspace:true,claimId:claim.claim_id});
    assert.equal(store.get(request_id).timing.first_substantive_at,first);
    assert.equal(store.get(request_id).timing.ended_at,null);
    wall+=58_000;
    store.finish(request_id,claim.claim_id,'completed','fixture summary','owner private output, inert fixture','fixture-subject');
    store.db.prepare("UPDATE claims SET state='abandoned' WHERE request_id=?").run(request_id);
    const report=collectReleaseAdoption(store.db,{day:'2026-12-05',now:wall+60_000,handoffs:[{
      id:'known handoff',at:claimAt,eligible:true,route:'dalan',request_id,
    }]});
    assert.equal(report.workers['dot'].claimed_ms,30_000);
    assert.equal(report.workers['dot'].observed_substantive_ms,29_000);
    assert.equal(store.get(request_id).timing.ended_at,new Date(wall).toISOString());
    assert.equal(report.handoffs.verified_dalan,1);
    assert.doesNotMatch(JSON.stringify(report),/private text|private output|fixture_caller/);
  }finally{store.db.close();}
});
