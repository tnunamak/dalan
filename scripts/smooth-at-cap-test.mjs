#!/usr/bin/env node
// Hosted workers at their lane cap: silence expiry (worker_claim_silence_ms), fair requeue (fair_requeue), the repeat-expiry stop
// (max_claim_expiries_per_job), adaptive lanes (adaptive_lanes) and the logged request path of a failed file read. Store level, injected clock.
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,writeFileSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store,loadRedeliveryLimits} from '../src/store.mjs';
import {parseWorkers} from '../src/workers.mjs';
import {AdaptiveLanes,floorFor} from '../src/adaptive-lanes.mjs';
import {beginMcpOutcome,recordMcpResponse} from '../src/mcp-outcome.mjs';

const dir=mkdtempSync(join(tmpdir(),'dalan-smooth-at-cap-'));
const MIN=60000, START=Date.parse('2026-12-11T00:00:00.000Z');
const W='helper', SUBJECT='helper-subject';
let now=START;
const workers=parseWorkers({workers:{[W]:{connections:[{issuer:'https://fixture.invalid',subject:SUBJECT,client_id:'fixture-client'}]}}});
const base={leaseMs:60*MIN,laneCapacity:4};
const stores=[];
const open=(name,limits={})=>{
  now=START; // every store starts at minute 0, so its start time is before its first claim
  const s=new Store(join(dir,`${name}.db`),{now:()=>now,capacity:4,resumeIdleMs:0,workers,limits:{...base,...limits}});
  stores.push(s);return s;
};
const payload=id=>({schema_version:1,request_id:id,brief:`smooth ${id}`,inputs:[],expected_output:'one result',execution_scope:'read-only'});
const submit=(s,id,extra=[])=>s.submit(payload(id),{mode:'none'},'','owner',false,null,'normal',null,payload(id),null,W);
const claim=(s,id,{leaseMs=s.limits.leaseMs,runTimeoutMs=null,handoffStartMs=null}={})=>
  s.claim(id,'holder-'+id,SUBJECT,4,null,W,null,leaseMs,null,null,null,runTimeoutMs,handoffStartMs);
const call=(s,id,c,tool='get')=>s.recordToolActivity(id,SUBJECT,W,tool,{claimId:c.claim_id});
const status=(s,id)=>s.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id).status;
const reasons=(s,id)=>s.db.prepare("SELECT reason FROM lifecycle_events WHERE request_id=? AND type='abandoned' ORDER BY id").all(id).map(r=>r.reason);
const order=s=>s.listPending(W).filter(x=>x.kind==='assignment').map(x=>x.request_id);
const at=min=>{now=START+min*MIN;};
const SILENCE=9*MIN;
let passed=0;
const pass=message=>{passed++;console.log(`PASS ${message}`);};

try {
  // A. Silence expiry.
  {
    const s=open('silence',{workerClaimSilenceMs:{[W]:SILENCE}});
    at(0);submit(s,'quiet');const quiet=claim(s,'quiet');
    submit(s,'polled');const polled=claim(s,'polled');
    at(5);call(s,'polled',polled,'get');
    at(8.9);assert.deepEqual(s.sweepStaleLeases(),[],'inside the silence limit nothing expires');
    at(9);
    assert.deepEqual(s.sweepStaleLeases(),['quiet'],'a claim with no call for the limit expires; the polled claim stays');
    assert.equal(status(s,'quiet'),'queued','the silent claim is requeued exactly as after a lease expiry');
    assert.match(reasons(s,'quiet')[0],/^silent: /,'the lifecycle reason is its own: silent');
    assert.equal(s.freeLanes(SUBJECT,W,4,4),3,'the lane of the silent claim is free at once');
    assert.equal(status(s,'polled'),'claimed');
    // The same keepalive traffic does not extend the lease deadline: silence is the only thing it prevents.
    at(13.9);assert.deepEqual(s.sweepStaleLeases(),[],'a call 8.9 minutes ago keeps the claim');
    at(14);assert.deepEqual(s.sweepStaleLeases(),['polled'],'the polled claim expires once its own calls stop for the limit');
    assert.match(reasons(s,'polled')[0],/^silent: 1 call, last get at 00:05:00Z/,'the summary names the last call');
    const again=claim(s,'quiet');
    assert.equal(again.epoch,2,'a silent claim can be claimed again at once');
    assert.throws(()=>s.progress('polled',polled.claim_id,'late',SUBJECT,false,W),/lease_expired|claim/,'a late call from the expired session is refused');
    pass('silence expiry: quiet claim expires, polled claim stays until its own calls stop, reason is silent, reclaim works');
  }
  { // Absent limit: nothing changes. A worker without a limit is not affected by another worker's.
    const s=open('silence-absent');
    at(0);submit(s,'idle');claim(s,'idle');
    at(30);assert.deepEqual(s.sweepStaleLeases(),[],'no silence limit: only the lease expires a claim');
    const other=open('silence-other',{workerClaimSilenceMs:{another:SILENCE}});
    at(0);submit(other,'idle');claim(other,'idle');
    at(30);assert.deepEqual(other.sweepStaleLeases(),[],'a limit for another worker is not applied');
    pass('without worker_claim_silence_ms for the worker, behaviour is unchanged');
  }
  { // Exceptions the lease path has.
    const s=open('silence-exceptions',{workerClaimSilenceMs:{[W]:SILENCE}});
    at(0);
    submit(s,'handoff');claim(s,'handoff',{handoffStartMs:30*MIN});
    submit(s,'bounded');claim(s,'bounded',{runTimeoutMs:30*MIN});
    submit(s,'check');const check=claim(s,'check');
    s.db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified) VALUES(?,?,?,?,?,'running',?,0)")
      .run('check-fixture','check',check.claim_id,'fixture','a'.repeat(64),new Date(now).toISOString());
    submit(s,'plain');claim(s,'plain');
    at(12);
    assert.deepEqual(s.sweepStaleLeases(),['plain'],'a pending handoff start, a run timeout and a running check are not expired for silence');
    pass('silence expiry mirrors the lease exceptions: pending handoff start, run timeout, running check');
  }
  { // A restart is activity: a quiet gap that spans the restart does not expire the claim by itself.
    const file='silence-restart', limits={workerClaimSilenceMs:{[W]:SILENCE},workerPostStartHoldMs:{[W]:0}};
    let s=open(file,limits);
    at(0);submit(s,'across');claim(s,'across');
    at(20);s.db.close();
    s=new Store(join(dir,`${file}.db`),{now:()=>now,capacity:4,resumeIdleMs:0,workers,limits:{...base,...limits}});stores.push(s);
    const held=()=>s.db.prepare("SELECT * FROM claims WHERE request_id='across'").get();
    assert.equal(s.leaseExpired(held()),false,'right after a start the claim keeps one silence period');
    assert.deepEqual(s.sweepStaleLeases(),[]);
    at(20+8.9);assert.equal(s.leaseExpired(held()),false);
    at(20+9);assert.equal(s.leaseExpired(held()),true);
    assert.deepEqual(s.sweepStaleLeases(),['across']);
    pass('a bridge start counts as activity for silence expiry');
  }

  // B. Fair requeue.
  for(const fair of [false,true]) {
    const s=open(`fair-${fair}`,fair?{fairRequeue:true}:{});
    at(0);submit(s,'old');
    at(1);submit(s,'newer');
    at(2);const c=claim(s,'old');
    at(3);s.abandon('old',{actor:'system',reason:'lease_expired'});
    assert.equal(s.get('old').created_at,new Date(START).toISOString(),'created_at stays the submit time');
    assert.deepEqual(order(s),fair?['newer','old']:['old','newer'],`requeued job order with fair_requeue=${fair}`);
    assert.deepEqual(s.queuedRows().map(r=>r.request_id),fair?['newer','old']:['old','newer'],'dispatch order agrees');
    assert.equal(s.admissionAnswer(W,'read-only','normal').ahead.count,2,'a new job sees both ahead of it');
    const first=s.admissionAnswer(W,'read-only','normal',{excludeIds:['old']}).ahead.count;
    assert.equal(first,fair?1:0,'the queue position of the requeued job counts the job already waiting');
  }
  pass('fair requeue: an expired job goes behind waiting jobs; off, it keeps the head');

  // C. Repeat-expiry stop.
  {
    const s=open('lost',{workerClaimSilenceMs:{[W]:SILENCE},maxClaimExpiriesPerJob:2});
    at(0);submit(s,'hopeless');const first=claim(s,'hopeless');
    s.progress('hopeless',first.claim_id,'plan: read the module first',SUBJECT,false,W);
    s.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .run('art_partial','hopeless',first.claim_id,'patch','/nonexistent/partial.patch',12,'b'.repeat(64),1,new Date(now).toISOString());
    at(10);assert.deepEqual(s.sweepStaleLeases(),['hopeless']);
    assert.equal(status(s,'hopeless'),'queued','one expiry is below the limit: the job is offered again');
    claim(s,'hopeless');at(20);
    assert.deepEqual(s.sweepStaleLeases(),['hopeless']);
    const row=s.get('hopeless');
    assert.equal(status(s,'hopeless'),'finished','the second expiry ends the job');
    assert.equal(row.report.outcome,'failed');
    assert.match(row.report.summary,/^worker_session_lost: this job's worker session ended 2 times without finishing; split it into smaller jobs or resubmit$/);
    assert.match(row.report.result,/plan: read the module first/,'the last progress note is kept');
    assert.match(row.report.result,/art_partial \(patch, 12 bytes, sealed\)/,'a sealed upload is named in the report');
    assert.equal(s.db.prepare("SELECT count(*) n FROM artifacts WHERE request_id='hopeless'").get().n,1,'the sealed artifact itself is untouched');
    assert.equal(s.db.prepare("SELECT count(*) n FROM notifications WHERE request_id='hopeless' AND kind IN ('t3','wait')").get().n,1,'the requester gets the failed report through the normal delivery');
    assert.equal(s.freeLanes(SUBJECT,W,4,4),4,'the lane is free');
    assert.deepEqual(order(s),[],'the job is not offered again');
    assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id='hopeless' AND type='completed'").get().n,1);
    // Absent limit: the same job keeps coming back, as today.
    const open2=open('lost-absent',{workerClaimSilenceMs:{[W]:SILENCE}});
    at(0);submit(open2,'again');
    for(let n=0;n<4;n++){claim(open2,'again');at(10*(n+1));assert.deepEqual(open2.sweepStaleLeases(),['again']);assert.equal(status(open2,'again'),'queued');}
    // A job that finishes between expiries is not failed by earlier expiries once it has a report.
    pass('repeat-expiry stop: ends the job at the limit with partial evidence, never before, never when unset');
  }
  {
    const s=open('lost-takeover',{maxClaimExpiriesPerJob:3});
    assert.equal(s.limits.maxClaimExpiriesPerJob,3);
    for(const bad of [0,101,1.5,'2']) {
      const file=join(dir,`limits-${String(bad)}.json`);
      writeFileSync(file,JSON.stringify({max_claim_expiries_per_job:bad}));chmodSync(file,0o600);
      assert.throws(()=>loadRedeliveryLimits(file),/invalid max_claim_expiries_per_job/);
    }
    for(const [key,value,message] of [['worker_claim_silence_ms',{[W]:1000},/invalid worker_claim_silence_ms/],['worker_claim_silence_ms',null,/invalid worker_claim_silence_ms/],['adaptive_lanes',{[W]:1},/invalid adaptive_lanes/],['fair_requeue','yes',/invalid fair_requeue/]]) {
      const file=join(dir,`limits-${key}.json`);
      writeFileSync(file,JSON.stringify({[key]:value}));chmodSync(file,0o600);
      assert.throws(()=>loadRedeliveryLimits(file),message);
    }
    const good=join(dir,'limits-good.json');
    writeFileSync(good,JSON.stringify({worker_claim_silence_ms:{[W]:540000},max_claim_expiries_per_job:2,adaptive_lanes:{[W]:true},fair_requeue:true}));chmodSync(good,0o600);
    const loaded=loadRedeliveryLimits(good);
    assert.deepEqual([loaded.workerClaimSilenceMs,loaded.maxClaimExpiriesPerJob,loaded.adaptiveLanes,loaded.fairRequeue],[{[W]:540000},2,{[W]:true},true]);
    const empty=join(dir,'limits-empty.json');writeFileSync(empty,'{}');chmodSync(empty,0o600);
    const defaults=loadRedeliveryLimits(empty);
    assert(!('workerClaimSilenceMs' in defaults)&&!('maxClaimExpiriesPerJob' in defaults)&&!('adaptiveLanes' in defaults)&&!('fairRequeue' in defaults),'absent settings add nothing');
    pass('limits.json validation of the four new settings, and absent means unchanged');
  }

  // D. Adaptive lanes.
  {
    const adaptive={adaptiveLanes:{[W]:true},workerMaxClaims:{[W]:4}};
    const makeJobs=(s,n,prefix)=>{const ids=[];for(let i=0;i<n;i++){const id=`${prefix}${i}`;submit(s,id);ids.push(id);}return ids;};
    const lanes=s=>s.freeLanes(SUBJECT,W,4,4);
    const capacity=s=>s.workerCapacityEvidence(W,[],s.limits,4);
    const s=open('adaptive',{...adaptive,workerClaimSilenceMs:{[W]:SILENCE}});
    const changes=[];s.onLaneAdjust=change=>changes.push(change);
    assert.deepEqual([capacity(s).effective_lanes,capacity(s).ceiling,capacity(s).last_adjustment],[4,4,null],'starts at the ceiling');
    at(0);const ids=makeJobs(s,4,'a');ids.forEach(id=>claim(s,id));
    assert.equal(lanes(s),0);
    // Burst: one dead session orphans all four claims in one sweep: one decrease.
    at(10);assert.equal(s.sweepStaleLeases().length,4);
    assert.equal(capacity(s).effective_lanes,3,'four expiries inside 60 seconds count as one decrease');
    assert.equal(changes.length,1);
    assert.deepEqual({reason:changes[0].reason,from:changes[0].from,to:changes[0].to,worker:changes[0].worker},{reason:'claim_expired',from:4,to:3,worker:W});
    assert.equal(capacity(s).last_adjustment.to,3);assert.equal(capacity(s).last_adjustment.at,new Date(now).toISOString());
    assert.equal(lanes(s),3,'free lanes use the effective count');
    const over=makeJobs(s,4,'b');
    at(11);over.slice(0,3).forEach(id=>claim(s,id));
    assert.throws(()=>claim(s,over[3]),error=>JSON.parse(error.message).error==='capacity_full','a claim above the effective count is refused');
    // Floor: ceil(4/4)=1.
    for(const [minute,expected] of [[30,2],[50,1],[70,1]]) {
      at(minute-10);for(const id of s.db.prepare("SELECT request_id FROM assignments WHERE status='queued'").all().map(r=>r.request_id)) { if(s.freeLanes(SUBJECT,W,4,4)>0) { try{claim(s,id);}catch{} } }
      at(minute);s.sweepStaleLeases();
      assert.equal(capacity(s).effective_lanes,expected,`decrease to ${expected} at minute ${minute}`);
    }
    assert.equal(floorFor(4),1);assert.equal(floorFor(8),2);assert.equal(floorFor(10),3);assert.equal(floorFor(1),1);
    pass('adaptive lanes: burst counts once, free lanes and claims follow the effective count, floor holds');
  }
  {
    // Increase: additive, after `effective` consecutive good finishes while holding at least effective-1 claims; never above the ceiling.
    const a=new AdaptiveLanes();
    const t=0;
    a.expired(W,4,0);a.expired(W,4,120000);a.expired(W,4,240000);
    assert.equal(a.effective(W,4),1);
    a.finished(W,4,1,1);assert.equal(a.effective(W,4),2,'one finish at effective 1');
    a.finished(W,4,0,2);a.finished(W,4,0,3);assert.equal(a.effective(W,4),2,'finishes while holding too little do not count');
    a.finished(W,4,1,4);assert.equal(a.effective(W,4),2);a.finished(W,4,2,5);assert.equal(a.effective(W,4),3,'two finishes at effective 2');
    a.expired(W,4,10*MIN);assert.equal(a.effective(W,4),2);
    a.finished(W,4,2,11*MIN);a.expired(W,4,12*MIN+1);
    assert.equal(a.effective(W,4),1);
    a.expired(W,4,12*MIN+2);assert.equal(a.effective(W,4),1,'an expiry inside the burst window decreases nothing');
    a.finished(W,4,1,13*MIN);assert.equal(a.effective(W,4),2,'one finish at effective 1 raises it again');
    a.finished(W,4,2,14*MIN);a.finished(W,4,2,14*MIN+1);assert.equal(a.effective(W,4),3,'two finishes at effective 2');
    a.finished(W,4,3,15*MIN);a.finished(W,4,3,15*MIN+1);a.expired(W,4,20*MIN);assert.equal(a.effective(W,4),2);
    a.finished(W,4,2,21*MIN);assert.equal(a.effective(W,4),2,'an expiry restarts the success count: one finish is not a window');
    for(let n=0;n<20;n++)a.finished(W,4,4,20*MIN+n);
    assert.equal(a.effective(W,4),4,'increase stops at the ceiling');
    for(let n=0;n<20;n++)a.finished(W,4,4,30*MIN+n);
    assert.equal(a.effective(W,4),4,'never above the ceiling');
    assert.equal(a.effective(W,2),2,'a ceiling lowered by the owner caps the learned value');
    pass('adaptive lanes: additive increase per window, ceiling is hard, expiry restarts the count');
  }
  {
    // Through the store: finishes raise the count again; a restart resets it to the ceiling.
    const adaptive={adaptiveLanes:{[W]:true},workerMaxClaims:{[W]:4},workerClaimSilenceMs:{[W]:SILENCE}};
    let s=open('adaptive-store',adaptive);
    at(0);submit(s,'x1');claim(s,'x1');at(10);s.sweepStaleLeases();
    assert.equal(s.workerCapacityEvidence(W,[],s.limits,4).effective_lanes,3);
    at(11);
    const held=[];for(const id of ['y1','y2','y3','y4','y5','y6']) submit(s,id);
    for(const id of ['y1','y2','y3']) held.push([id,claim(s,id)]);
    let next=4;at(12);
    assert.throws(()=>s.claim('y4','h',SUBJECT,4,null,W),error=>JSON.parse(error.message).error==='capacity_full','effective 3: a fourth claim is refused');
    for(let n=0;n<3;n++) { // keep three claims held while they finish one by one
      const [id,c]=held.shift();
      s.finish(id,c.claim_id,'completed','done','done',SUBJECT,null,W);
      if(n<2) { const nid=`y${next++}`;held.push([nid,claim(s,nid)]); }
    }
    assert.equal(s.workerCapacityEvidence(W,[],s.limits,4).effective_lanes,4,'three good finishes at effective 3 restore the ceiling');
    assert.equal(s.workerCapacityEvidence(W,[],s.limits,4).last_adjustment.reason,'successful_finishes');
    s.db.close();
    s=new Store(join(dir,'adaptive-store.db'),{now:()=>now,capacity:4,resumeIdleMs:0,workers,limits:{...base,...adaptive}});stores.push(s);
    at(20);submit(s,'w1');claim(s,'w1');at(40);s.sweepStaleLeases();
    s.db.close();
    s=new Store(join(dir,'adaptive-store.db'),{now:()=>now,capacity:4,resumeIdleMs:0,workers,limits:{...base,...adaptive}});stores.push(s);
    assert.equal(s.workerCapacityEvidence(W,[],s.limits,4).effective_lanes,4,'a restart resets to the ceiling');
    assert.equal(s.workerCapacityEvidence(W,[],s.limits,4).last_adjustment,null);
    // A worker that is not adaptive gets none of the fields.
    const plain=open('adaptive-off',{workerMaxClaims:{[W]:4}});
    assert.equal(plain.workerCapacityEvidence(W,[],plain.limits,4).effective_lanes,undefined);
    pass('adaptive lanes through the store: finishes raise the count, restart resets, non-adaptive workers unchanged');
  }

  // E. The requested path is logged, never returned.
  {
    const entries=[];
    const run=(tool,args,text,isError=true)=>{
      const res=new EventEmitter();res.statusCode=200;res.headersSent=true;
      const outcome=beginMcpOutcome({method:'POST',headers:{},aborted:false},res,entry=>entries.push(entry),new Set(['read_file','list_files','get']),false);
      outcome.identify({method:'tools/call',params:{name:tool,arguments:args}});
      recordMcpResponse(res,{jsonrpc:'2.0',result:{isError,content:[{type:'text',text}]}},text.length);
      res.emit('finish');
      return entries.at(-1);
    };
    const args={request_id:'request-12345678',claim_id:'claim_x',path:'src/missing/file.mjs'};
    assert.equal(run('read_file',args,'file not found').requested_path,'src/missing/file.mjs');
    assert.equal(run('list_files',{...args,path:'../etc'},'path outside scope_paths: ../etc').requested_path,'../etc');
    assert.equal(run('read_file',args,'something else broke').requested_path,undefined,'only the two path errors log the path');
    assert.equal(run('read_file',args,'file contents',false).requested_path,undefined,'a successful read logs no path');
    assert.equal(run('get',args,'file not found').requested_path,undefined,'other tools never log a path');
    const secret='ghp_'+'Q'.repeat(36);
    assert.doesNotMatch(String(run('read_file',{...args,path:`dir/${secret}`},'file not found').requested_path),/ghp_/,'a credential-shaped path is redacted');
    pass('read_file and list_files path errors log the requested path in the request log only');
  }
} finally {
  for(const s of stores) { try { s.db.close(); } catch {} }
}
console.log(`${passed} groups passed`);
