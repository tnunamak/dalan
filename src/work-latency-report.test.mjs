import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {lifecycleMetrics} from './lifecycle.mjs';
import {workLatencyReport} from './work-latency-report.mjs';

const origin=Date.parse('2026-12-01T00:00:00Z');
const at=n=>new Date(origin+n*1000).toISOString();
test('operator metrics separate claim, substantive start and result for each logical job',t=>{
  const s=new Store(':memory:',{now:()=>origin+100000,capacity:8});
  t.after(()=>s.db.close());
  const insert=s.db.prepare(`INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,priority,task_kind,target_worker)
    VALUES(?, '{}','fixture','owner','test',?,?,?,?,'dot')`);
  const event=s.db.prepare(`INSERT INTO lifecycle_events(request_id,type,claim_id,epoch,at,actor,worker,source)
    VALUES(?,?,?,?,?,?,'dot',?)`);
  const report=s.db.prepare(`INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at,late,worker)
    VALUES(?,?,'completed','omitted','private report body',?,?,?, 'dot')`);
  const put=(id,type,time,epoch=1,source='live')=>event.run(id,type,epoch==null?null:`${id}-${epoch}`,epoch,at(time),type==='queued'||type==='cancelled'?'owner':'worker:operator-fixture',source);
  const job=(id,status='finished',kind='implementation',priority='normal',source='live',created=0)=>{
    insert.run(id,status,at(created),priority,kind);
    put(id,'queued',created,null,source);
  };
  for(const n of [1,2,3,4,5]) {
    const id=`build-${n}`;
    job(id);
    put(id,'claimed',n);
    if(n===1) {
      put(id,'working',2); // not evidence of a substantive start
      put(id,'abandoned',3);
      put(id,'work_started',4); // stale former live epoch
      put(id,'claimed',5,2);
      put(id,'work_started',6,2);
      put(id,'work_started',6,2); // replay
    } else put(id,'work_started',n*6);
    const epoch=n===1?2:1;
    put(id,'completed',n*10,epoch);
    report.run(id,`${id}-${epoch}`,`receipt-${id}`,at(n*10),0);
  }
  job('heartbeat','claimed');
  put('heartbeat','claimed',7);
  put('heartbeat','working',8);
  job('cancelled','cancelled');
  put('cancelled','cancelled',9,null);
  report.run('cancelled','cancelled-1','late-receipt',at(11),1);
  job('legacy','finished','implementation','normal','backfill');
  put('legacy','claimed',3,2,'backfill');
  put('legacy','completed',10,2,'backfill');
  report.run('legacy','legacy-2','legacy-receipt',at(10),0);
  job('no-result','finished');
  put('no-result','claimed',11);
  put('no-result','work_started',12);
  put('no-result','completed',13); // orphan completion isn't persisted report evidence
  job('review','queued','review','background');
  job('background-build','queued','implementation','background');
  job('outside','queued','review','normal','live',-1);
  job('future','queued','review','normal','live',101);
  const r=lifecycleMetrics(s,{since:at(0)}).work_latency;
  assert.equal(r.window.since,at(0));
  assert.equal(r.window.until,at(100));
  assert.deepEqual(r.by_class_and_kind.map(x=>[x.priority_class,x.kind,x.jobs]),[
    ['background','implementation',1],['background','review',1],['normal','implementation',9],
  ]);
  const row=r.by_class_and_kind.at(-1);
  assert.deepEqual(row.claimed,{n:7,p50_ms:4000,p90_ms:11000,right_censored:1,unknown:1});
  assert.deepEqual(row.started,{n:6,p50_ms:12000,p90_ms:30000,right_censored:2,unknown:1});
  assert.deepEqual(row.result,{n:5,p50_ms:30000,p90_ms:50000,right_censored:2,unknown:2});
  assert.deepEqual(r.by_class_and_kind[0].result,{n:0,p50_ms:null,p90_ms:null,right_censored:1,unknown:0});
  assert.deepEqual(row.censoring,{
    claimed:{cancelled_before_milestone:1,ongoing_at_cutoff:0,unverified:0},
    started:{cancelled_before_milestone:1,ongoing_at_cutoff:1,unverified:0},
    result:{cancelled_before_milestone:1,ongoing_at_cutoff:1,unverified:0},
  },'the late report does not change the cancellation or count as a result');
  assert.ok(!JSON.stringify(r).includes('private report body'));
});

test('real store lifecycle on different submission and journal ticks stays in the live cohort',t=>{
  let clock=origin;
  const s=new Store(':memory:',{now:()=>clock++,capacity:8});
  t.after(()=>s.db.close());
  const submit=id=>s.submit({schema_version:1,request_id:id,brief:'latency fixture',inputs:[],
    expected_output:'one result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  submit('done');
  submit('waiting');
  const claim=s.claim('done','dot','fixture-subject',8);
  s.recordToolActivity('done','fixture-subject','dot','read_file',{workspace:true,claimId:claim.claim_id});
  s.finish('done',claim.claim_id,'completed','done','result','fixture-subject');
  const row=lifecycleMetrics(s,{since:at(0)}).work_latency.by_class_and_kind[0];
  assert.equal(row.jobs,2);
  for(const key of ['claimed','started','result']){
    assert.equal(row[key].n,1);
    assert.equal(row[key].right_censored,1);
    assert.equal(row[key].unknown,0);
  }
  assert.ok(row.claimed.p50_ms<row.started.p50_ms&&row.started.p50_ms<row.result.p50_ms);
});

test('a missing middle grant is unknown rather than no observed start yet',()=>{
  const job={request_id:'gap',priority:'normal',kind:'review',status:'claimed',created_at:at(0)};
  const events=[['queued',0,null],['claimed',1,1],['abandoned',2,1],['claimed',3,3],['work_started',4,3]]
    .map(([type,sec,epoch])=>({request_id:job.request_id,type,epoch,at:at(sec),ms:origin+sec*1000,
      claim_id:epoch===null?null:'claim-'+epoch,worker:'dot',actor:epoch===null?'owner':'worker:fixture',
      source:'live',reason:null}));
  const db={prepare:()=>({all:()=>[job]})};
  const {by_class_and_kind:[row]}=workLatencyReport(db,new Map([[job.request_id,events]]),{since:at(0),until:at(100)});
  assert.equal(row.claimed.n,1);
  assert.deepEqual(row.started,{n:0,p50_ms:null,p90_ms:null,right_censored:0,unknown:1});
});

const cancelledBefore={cancelled_before_milestone:1,ongoing_at_cutoff:0,unverified:0};
const ongoing={cancelled_before_milestone:0,ongoing_at_cutoff:1,unverified:0};
const uncertain={cancelled_before_milestone:0,ongoing_at_cutoff:0,unverified:1};
const none={cancelled_before_milestone:0,ongoing_at_cutoff:0,unverified:0};
function latencyRow(status, steps, {historicalStatus=()=>status}={}) {
  const job={request_id:'fixture-job',priority:'normal',kind:'review',status,created_at:at(0)};
  const events=steps.map(([type,sec,epoch=null,opts={}])=>({
    request_id:job.request_id,type,epoch,at:at(sec),ms:origin+sec*1000,
    claim_id:epoch===null?null:'claim-'+epoch,worker:'fixture-worker',
    actor:type==='queued'||type==='cancelled'||type==='withdraw_work'?'owner':'worker:fixture',
    source:'live',reason:null,...opts,
  }));
  const db={prepare:()=>({all:()=>[job]})};
  return workLatencyReport(db,new Map([[job.request_id,events]]),{since:at(0),until:at(100),statusAt:historicalStatus}).by_class_and_kind[0];
}

test('explicit live cancellation belongs to the still-unreached exact milestones only',()=>{
  const queued=['queued',0], claim=['claimed',2,1], start=['work_started',3,1], cancel=['cancelled',4,1];
  for(const {steps,expected,seen} of [
    {steps:[queued,['cancelled',4]],expected:[cancelledBefore,cancelledBefore,cancelledBefore],seen:[0,0,0]},
    {steps:[queued,claim,['withdraw_work',3,1,{outcome:'done',scope:'job:fixture-job'}],cancel],
      expected:[none,cancelledBefore,cancelledBefore],seen:[1,0,0]},
    {steps:[queued,claim,start,cancel],expected:[none,none,cancelledBefore],seen:[1,1,0]},
  ]){
    const row=latencyRow('cancelled',steps);
    for(const [i,key] of ['claimed','started','result'].entries()){
      assert.equal(row[key].n,seen[i],key);
      assert.deepEqual(row.censoring[key],expected[i],key);
      assert.equal(Object.values(row.censoring[key]).reduce((sum,n)=>sum+n,0),row[key].right_censored,key);
    }
  }
});

test('ongoing cutoff is separate from legacy gaps, mismatched claims and weak terminal events',()=>{
  const queued=['queued',0], claim=['claimed',2,1];
  const active=latencyRow('claimed',[queued,claim,['cancelled',101,1]],{historicalStatus:()=> 'claimed'});
  assert.deepEqual(active.censoring,{claimed:none,started:ongoing,result:ongoing});
  const live=latencyRow('queued',[queued]);
  assert.deepEqual(live.censoring,{claimed:ongoing,started:ongoing,result:ongoing});
  const legacy=latencyRow('cancelled',[
    ['queued',0,null,{source:'backfill'}],['cancelled',4,null,{source:'backfill'}],
  ]);
  assert.equal(legacy.result.unknown,1);
  assert.deepEqual(legacy.censoring.result,none);
  for(const steps of [
    [queued,claim,['cancelled',4,2]], // the cancel references an unobserved grant
    [queued,claim,['work_started',3,2],['cancelled',4,1]], // unmatched start
    [queued,claim,['completed',3,1],['cancelled',4,1]], // a contradictory earlier close
    [queued,claim,['withdraw_work',4,1,{outcome:'done',scope:'job:fixture-job'}]], // no exact cancel event
  ]){
    const row=latencyRow('cancelled',steps);
    assert.equal(row.result.right_censored,1);
    assert.deepEqual(row.censoring.result,uncertain);
  }
});
