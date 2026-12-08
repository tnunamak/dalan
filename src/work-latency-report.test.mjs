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
  const put=(id,type,time,epoch=1,source='live')=>event.run(id,type,epoch==null?null:`${id}-${epoch}`,epoch,at(time),type==='queued'?'owner':'worker:operator-fixture',source);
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
