import assert from 'node:assert/strict';
import {test} from 'node:test';
import {collectWorkTiming,summarizeWorkTiming} from './work-timing.mjs';
import {releaseAdoptionReport} from './worker-adoption-report.mjs';
const clock=h=>'2026-12-05T'+String(h).padStart(2,'0')+':00:00.000Z';
const timed=(j,c,epoch,type,h,worker='worker-a')=>({request_id:j,claim_id:c,epoch,type,at:clock(h),worker,source:'live'});
const job=request_id=>({request_id,caller_waiting:1,owner_bound:true});
const a=[
  timed('regrant','a',1,'claimed',0),timed('regrant','a',1,'work_started',1),timed('regrant','a',1,'work_started',1),
  timed('regrant','a',1,'abandoned',2),timed('regrant','b',2,'claimed',3),timed('regrant','b',2,'work_started',4),
  timed('regrant','b',2,'completed',5),timed('regrant','b',2,'work_started',4,'worker-b'),
];
test('start and end are separate, and an abandoned attempt is not the job end',()=>{
  const t=collectWorkTiming(a);
  const v=summarizeWorkTiming(t,'regrant','finished');
  assert.equal(v.first_substantive_at,clock(1));
  assert.equal(v.ended_at,clock(5));
  assert.deepEqual(v.attempts.map(x=>[x.claimed_at,x.first_substantive_at,x.ended_at]),[[clock(0),clock(1),clock(2)],[clock(3),clock(4),clock(5)]]);
});
test('journal order separates genuine starts from stale starts tied with abandonment',()=>{
  const before=[timed('before','a',1,'claimed',0),timed('before','a',1,'work_started',1),timed('before','a',1,'abandoned',1)];
  const after=[timed('after','a',1,'claimed',0),timed('after','a',1,'abandoned',1),timed('after','a',1,'work_started',1)];
  const timing=collectWorkTiming([...before,...after]);
  assert.equal(summarizeWorkTiming(timing,'before','queued').first_substantive_at,clock(1));
  assert.equal(summarizeWorkTiming(timing,'after','queued').first_substantive_at,null);
  assert.equal(summarizeWorkTiming(timing,'after','queued').attempts[0].ended_at,clock(1));
});
test('legacy, active and queued work are not given a fabricated time',()=>{
  const t=collectWorkTiming([timed('live','a',1,'claimed',0),{...timed('live','a',1,'work_started',1),source:'backfill'}]);
  assert.equal(summarizeWorkTiming(t,'live','claimed').first_substantive_at,null);
  assert.equal(summarizeWorkTiming(t,'live','claimed').ended_at,null);
  assert.deepEqual(summarizeWorkTiming(t,'queued','queued'),{first_substantive_at:null,ended_at:null,attempts:[]});
  assert.equal(summarizeWorkTiming(t,'live','finished').ended_at,null);
});
test('window clips work, two concurrently occupied slots both count, and failed start remains unknown',()=>{
  const events=[...a,
    timed('parallel','p',1,'claimed',1),timed('parallel','p',1,'work_started',2),
    timed('missing','m',1,'claimed',1),timed('missing','m',1,'cancelled',2)];
  // This compatibility report only accepts the existing durable worker IDs.
  const reportWorker={ 'worker-a':'dot', 'worker-b':'muse' };
  const r=releaseAdoptionReport({day:'2026-12-05',now:Date.parse(clock(4)),jobs:['regrant','parallel','missing'].map(job),
    events:events.map(e=>({...e,worker:reportWorker[e.worker]})),
    claims:[{request_id:'parallel',worker:reportWorker['worker-a'],claim_id:'p',epoch:1,state:'active',lease_deadline_at:clock(6)}]});
  const primary=r.workers[reportWorker['worker-a']];
  assert.equal(primary.claimed_slot_hours,7);
  assert.equal(primary.observed_substantive_slot_hours,3);
  assert.equal(primary.unknown_substantive_starts,1);
});
test('cancellation with no claim remains a known job end but no start',()=>{
  const t=collectWorkTiming([timed('c',null,null,'cancelled',2,'unknown')]);
  assert.deepEqual(summarizeWorkTiming(t,'c','cancelled'),{first_substantive_at:null,ended_at:clock(2),attempts:[]});
});

test('a later completed job does not invent the missing end of an older attempt',()=>{
  const t=collectWorkTiming([
    timed('j','a',1,'claimed',0),timed('j','a',1,'work_started',1),
    timed('j','b',2,'claimed',2),timed('j','b',2,'completed',3),
  ]);
  assert.deepEqual(summarizeWorkTiming(t,'j','finished').attempts.map(x=>x.ended_at),[null,clock(3)]);
});

test('soft refusal and unconfigured checks do not journal a start, but an actual completed check does',async t=>{
  const {Store}=await import('./store.mjs');
  const {skippedCheckActivity}=await import('./check-response.mjs');
  let now=Date.parse('2030-01-01T00:00:00Z');
  const store=new Store(':memory:',{now:()=>now});
  t.after(()=>store.db.close());
  const id='check-activity-fixture', worker='dot', subject='local-principal';
  store.submit({schema_version:1,request_id:id,execution_scope:'implementation',brief:'Synthetic fixture',
    inputs:[],expected_output:'Synthetic result'},{mode:'none'},null,worker);
  const {claim_id:claimId}=store.claim(id,'fixture',subject,worker);
  const startCount=()=>store.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='work_started'").get(id).n;
  const call=result=>store.recordToolActivity(id,subject,worker,'run_check',{workspace:true,claimId,
    error:skippedCheckActivity('run_check',result)});
  now+=1000;
  call({status:'capability_not_available',reason:'execution=none'});
  assert.equal(startCount(),0);
  call({skipped:true,reason:'no_check_configured'});
  assert.equal(startCount(),0);
  now+=1000;
  call({status:'completed',check_run_id:'fixture-run'});
  call({status:'completed',check_run_id:'fixture-run'});
  assert.equal(startCount(),1);
  assert.equal(store.get(id).timing.first_substantive_at,new Date(now).toISOString());
});
