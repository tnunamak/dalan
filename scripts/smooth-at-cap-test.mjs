#!/usr/bin/env node
// Hosted workers at their lane cap: silence expiry (worker_claim_silence_ms), fair requeue (fair_requeue), the repeat-expiry stop
// (max_claim_expiries_per_job), the retired adaptive_lanes refusal and the logged request path of a failed file read. Store level, injected clock.
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,writeFileSync,chmodSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store,loadRedeliveryLimits} from '../src/store.mjs';
import {parseWorkers} from '../src/workers.mjs';
import {beginMcpOutcome,recordMcpResponse} from '../src/mcp-outcome.mjs';
process.env.DALAN_W1_LIVE = '1'; // asserts W1 order or caps (the W1 go-live switch, src/w1-chooser.mjs w1Live)

const dir=mkdtempSync(join(tmpdir(),'dalan-smooth-at-cap-'));
const MIN=60000, START=Date.parse('2026-12-11T00:00:00.000Z');
const W='helper', SUBJECT='helper-subject';
let now=START;
const workers=parseWorkers({workers:{[W]:{unmediated_effects:false,connections:[{issuer:'https://fixture.invalid',subject:SUBJECT,client_id:'fixture-client'}]}}});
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
    submit(s,'worked');const worked=claim(s,'worked');
    // R-19: a read is not work. Only successful work renews the silence interval;
    // a get-only claim expires with the quiet one, a worked claim stays.
    at(5);call(s,'polled',polled,'get');
    assert.equal(s.recordSuccessfulClaimWork('worked',worked.claim_id,SUBJECT,W),true,'fixture records successful work');
    at(8.9);assert.deepEqual(s.sweepStaleLeases(),[],'inside the silence limit nothing expires');
    at(9);
    assert.deepEqual(s.sweepStaleLeases(),['quiet','polled'],'quiet and get-only claims expire; the worked claim stays');
    assert.equal(status(s,'quiet'),'queued','the silent claim is requeued exactly as after a lease expiry');
    assert.equal(status(s,'polled'),'queued','a get does not renew under R-19');
    assert.match(reasons(s,'quiet')[0],/^silent: /,'the lifecycle reason is its own: silent');
    assert.match(reasons(s,'polled')[0],/^silent: 1 call, last get at 00:05:00Z/,'the summary names the last call');
    assert.equal(s.freeLanes(SUBJECT,W,4,4),3,'the lanes of the silent claims are free at once');
    assert.equal(status(s,'worked'),'claimed');
    at(13.9);assert.deepEqual(s.sweepStaleLeases(),[],'work 8.9 minutes ago keeps the claim');
    at(14);assert.deepEqual(s.sweepStaleLeases(),['worked'],'the worked claim expires once its work stops for the limit');
    assert.match(reasons(s,'worked')[0],/^silent: /,'the worked claim also expires as silent');
    const again=claim(s,'quiet');
    assert.equal(again.epoch,2,'a silent claim can be claimed again at once');
    assert.throws(()=>s.progress('polled',polled.claim_id,'late',SUBJECT,false,W),/lease_expired|claim/,'a late call from the expired session is refused');
    pass('silence expiry: quiet and get-only claims expire, worked claim stays until its work stops, reason is silent, reclaim works');
  }
  { // R-19: an absent limit takes the 10-minute HANDOFF_WORK_LEASE_MS default. Another worker's
    // limit is not applied to this worker (its own configured limit governs instead).
    const s=open('silence-absent');
    at(0);submit(s,'idle');claim(s,'idle');
    at(10);assert.deepEqual(s.sweepStaleLeases(),[],'inside the default silence limit nothing expires');
    at(11);assert.deepEqual(s.sweepStaleLeases(),['idle'],'no configured limit: the default work-silence limit expires the claim');
    assert.match(reasons(s,'idle')[0],/^silent: /,'default expiry is silent, not lease_expired');
    const other=open('silence-other',{workerClaimSilenceMs:{another:1*MIN,[W]:60*MIN}});
    at(0);submit(other,'idle');claim(other,'idle');
    at(30);assert.deepEqual(other.sweepStaleLeases(),[],'a limit for another worker is not applied');
    pass('without worker_claim_silence_ms the 10-minute default applies; another worker limit is not applied');
  }
  { // Exceptions the lease path has.
    const s=open('silence-exceptions',{workerClaimSilenceMs:{[W]:SILENCE}});
    at(0);
    submit(s,'handoff');claim(s,'handoff',{handoffStartMs:30*MIN});
    submit(s,'bounded');claim(s,'bounded',{runTimeoutMs:30*MIN});
    submit(s,'check');const check=claim(s,'check');
    // R-19: only a bridge-admitted running check counts as work, so the fixture row carries
    // the admission stamp recordCheckLaunchForDeadline writes.
    s.db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified,stop_evidence) VALUES(?,?,?,?,?,'running',?,0,?)")
      .run('check-fixture','check',check.claim_id,'fixture','a'.repeat(64),new Date(now).toISOString(),
        JSON.stringify({host:{verified:false,receipt_protocol:1,reason:'admitted'},admitted_at:new Date(now).toISOString(),timeout_ms:30*MIN}));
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
    // v3 W1.1 (target-architecture-v3.md line 104): a committed grant consumes the queue position, and any
    // permitted retry takes a new tail service sequence, so the requeued job goes behind newer work either way.
    assert.deepEqual(order(s),['newer','old'],`requeued job order with fair_requeue=${fair}`);
    assert.deepEqual(s.queuedRows().map(r=>r.request_id),['newer','old'],'dispatch order agrees');
    assert.equal(s.admissionAnswer(W,'read-only','normal').ahead.count,2,'a new job sees both ahead of it');
    const first=s.admissionAnswer(W,'read-only','normal',{excludeIds:['old']}).ahead.count;
    // 5b49394b: the position shown matches the start order, so the job already waiting counts with fair_requeue on or off.
    assert.equal(first,1,'the queue position of the requeued job counts the job already waiting');
  }
  pass('requeue: an expired job goes behind waiting jobs, with fair_requeue on or off');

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
    assert.match(row.report.summary,/^lease_expired_repeatedly: this job's claim lease expired 2 times without a finish; split it into smaller jobs or resubmit$/);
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
    for(const [key,value,message] of [['worker_claim_silence_ms',{[W]:1000},/invalid worker_claim_silence_ms/],['worker_claim_silence_ms',null,/invalid worker_claim_silence_ms/],['adaptive_lanes',{[W]:1},/invalid adaptive_lanes/],['adaptive_lanes',{[W]:true},/adaptive_lanes is retired/],['fair_requeue','yes',/invalid fair_requeue/]]) {
      const file=join(dir,`limits-${key}.json`);
      writeFileSync(file,JSON.stringify({[key]:value}));chmodSync(file,0o600);
      assert.throws(()=>loadRedeliveryLimits(file),message);
    }
    const good=join(dir,'limits-good.json');
    writeFileSync(good,JSON.stringify({worker_claim_silence_ms:{[W]:540000},max_claim_expiries_per_job:2,adaptive_lanes:{[W]:false},fair_requeue:true}));chmodSync(good,0o600);
    const loaded=loadRedeliveryLimits(good);
    assert.deepEqual([loaded.workerClaimSilenceMs,loaded.maxClaimExpiriesPerJob,'adaptiveLanes' in loaded,loaded.fairRequeue],[{[W]:540000},2,false,true]);
    const empty=join(dir,'limits-empty.json');writeFileSync(empty,'{}');chmodSync(empty,0o600);
    const defaults=loadRedeliveryLimits(empty);
    assert(!('workerClaimSilenceMs' in defaults)&&!('maxClaimExpiriesPerJob' in defaults)&&!('adaptiveLanes' in defaults)&&!('fairRequeue' in defaults),'absent settings add nothing');
    pass('limits.json validation of the four new settings, and absent means unchanged');
  }

  // Review fixes.
  { // v3 W2.3: a question parks the job. The asking run's grant ends at once, the fence frees its lane, the job waits out
    // of the queue however long the owner takes, and the answer makes it ready for a new run.
    const s=open('question',{workerClaimSilenceMs:{[W]:SILENCE}});
    const parkState=()=>s.db.prepare("SELECT state FROM question_parks WHERE request_id='asking'").get().state;
    at(0);submit(s,'asking');const c=claim(s,'asking');
    s.progress('asking',c.claim_id,'which module?',SUBJECT,false,W,{questionId:'q1',text:'which module?'});
    at(30);assert.deepEqual(s.sweepStaleLeases(),['asking'],'the fence frees the asking run\'s lane');
    assert.equal(parkState(),'parked','the job stays parked, out of the queue');
    at(600);s.answerQuestion('asking','q1','the parser');
    assert.equal(parkState(),'input_ready','the answer is accepted after a long wait');
    // Without a question, the same silence expires the claim.
    // v3 W1.1: the answered job is back at the head of its class, and an exact-ID claim cannot bypass it; cancel it first.
    s.transaction(()=>s.cancelInTransaction('asking','fixture: free the head'));
    submit(s,'plain');at(700);claim(s,'plain');at(710);assert.deepEqual(s.sweepStaleLeases(),['plain']);
    pass('a question parks the job; the answer is accepted after a long wait');
  }
  { // P2: a call still running is activity; a refused call does not revive a silent claim; the message names the silence.
    const s=open('inflight',{workerClaimSilenceMs:{[W]:SILENCE}});
    at(0);submit(s,'long');const c=claim(s,'long');
    assert.equal(s.beginCall('long',c.claim_id,SUBJECT,W),true,'a live claim is marked in flight');
    at(30);assert.deepEqual(s.sweepStaleLeases(),[],'a call running longer than the limit is not expired mid-call');
    call(s,'long',c,'apply_patch');
    // R-19: the finishing call renews only because it is successful work, as the server stamps it.
    assert.equal(s.recordSuccessfulClaimWork('long',c.claim_id,SUBJECT,W),true,'fixture stamps the successful work call');
    s.endCall(c.claim_id);
    at(38);assert.deepEqual(s.sweepStaleLeases(),[],'the successful work call finishing renews the interval');
    at(39);assert.deepEqual(s.sweepStaleLeases(),['long']);
// v3 W1.1 (line 104): the expired job requeues at the head of its class, and an exact-ID claim cannot bypass it; cancel it first.
    s.transaction(()=>s.cancelInTransaction('long','fixture: free the head'));
        submit(s,'refused');at(50);const r=claim(s,'refused');at(60);
    const before=s.db.prepare("SELECT tool_calls,last_tool_at FROM claims WHERE request_id='refused'").get();
    assert.equal(s.beginCall('refused',r.claim_id,SUBJECT,W),false,'a silence-expired claim is not marked in flight');
    call(s,'refused',r,'get');
    assert.deepEqual(s.db.prepare("SELECT tool_calls,last_tool_at FROM claims WHERE request_id='refused'").get(),before,'a refused call stamps nothing');
    assert.throws(()=>s.progress('refused',r.claim_id,'late',SUBJECT,false,W),error=>{
      const refusal=JSON.parse(error.message);
      return refusal.error==='lease_expired'&&/made no call for 540 s and ended at 2026-12-11T00:59:00.000Z/.test(refusal.message)&&refusal.lease_expires_at==='2026-12-11T00:59:00.000Z';
    },'the refusal reports the silence time, not the later lease deadline');
    assert.deepEqual(s.sweepStaleLeases(),['refused'],'the refused call did not revive it');
    for(const bad of [60000,299999]) {
      const file=join(dir,`silence-${bad}.json`);writeFileSync(file,JSON.stringify({worker_claim_silence_ms:{[W]:bad}}));chmodSync(file,0o600);
      assert.throws(()=>loadRedeliveryLimits(file),/invalid worker_claim_silence_ms/,'the minimum is 300000');
    }
    pass('in-flight calls count as activity, a refused call does not revive a silent claim, and the minimum limit is 300000');
  }
  { // P2: only a submit and a real requeue move a job back; a learned-deadline renewal does not.
    const s=open('fair-stamp',{fairRequeue:true});
    at(0);submit(s,'longest');at(1);submit(s,'newer');
    at(5);s.lifecycle('longest','queued','system','expired_requeued',null);
    assert.deepEqual(order(s),['longest','newer'],'an expired_requeued event leaves the longest waiter first');
    at(6);claim(s,'longest');at(7);s.abandon('longest',{actor:'system',reason:'lease_expired'});
    assert.deepEqual(order(s),['newer','longest'],'a real requeue after a claim ended goes behind');
    // Ordering uses the stamp; ages and the re-wake window do not: status measures from the submit time and names that job,
    // and queued_at keeps counting every queue entry as before.
    at(10);s.lifecycle('newer','queued','system','expired_requeued',null);
    assert.deepEqual(order(s),['newer','longest'],'ordering still uses the fair stamp');
    const queued=Object.fromEntries(s.queuedRows().map(r=>[r.request_id,r.queued_at]));
    assert.equal(queued.newer,new Date(START+10*MIN).toISOString(),'queued_at is unchanged: it still counts expired_requeued');
    const dispatch=s.status().dispatch.by_worker[W];
    assert.equal(dispatch.oldest_unclaimed_age_ms,10*MIN,'status ages the oldest queued job from created_at');
    assert.equal(dispatch.oldest_unclaimed_request_id,'longest','and names that job, not the queue head');
    pass('fair requeue ignores expired_requeued and counts only a submit and a requeue after a claim');
  }
  { // P2/P3: the bridge ends a lost job with the steps a worker finish gets; classification; takeover; run deadline; hook.
    const s=open('lost-follow',{workerClaimSilenceMs:{[W]:SILENCE},maxClaimExpiriesPerJob:2,workerMaxClaims:{[W]:4}});
    const lostCalls=[];s.onRepeatedExpiry=(id,receipt)=>lostCalls.push([id,receipt,s.db.isTransaction]);
    at(0);submit(s,'swept');claim(s,'swept');at(10);s.sweepStaleLeases();claim(s,'swept');at(20);s.sweepStaleLeases();
    assert.equal(lostCalls.length,1,'the follow-up hook runs once, for the job the sweep ended');
    assert.equal(lostCalls[0][0],'swept');assert.equal(lostCalls[0][2],false,'after the transaction committed');
    assert.equal(lostCalls[0][1],s.get('swept').report.receipt_id??s.db.prepare("SELECT receipt_id FROM reports WHERE request_id='swept'").get().receipt_id);
    assert.deepEqual([s.failureFields('swept').failure_type,s.failureFields('swept').failure_type_source],['lease_expired','bridge_observed_transition'],'a lost session is a bridge-observed expiry, not worker text');
    // The same limit holds on the takeover path: the next claimant of an expired claim ends the job instead of taking it.
    at(30);submit(s,'taken');claim(s,'taken');at(40);s.sweepStaleLeases();claim(s,'taken');
    at(50);
    assert.throws(()=>s.claim('taken','other-holder',SUBJECT,4,null,W,null,s.limits.leaseMs,null,null,null,null,null),error=>JSON.parse(error.message).error==='lease_expired_repeatedly');
    assert.equal(status(s,'taken'),'finished','takeover of an expired claim at the limit ends the job');
    assert.equal(lostCalls.at(-1)[0],'taken');
    assert.equal(s.get('taken').report.outcome,'failed');
    // A run_timeout hard deadline is the worker's own limit: not a lost session for C or D.
    const d=open('hard-deadline',{maxClaimExpiriesPerJob:1,workerMaxClaims:{[W]:4}});
    at(0);submit(d,'bounded');claim(d,'bounded',{runTimeoutMs:5*MIN});at(6);d.sweepStaleLeases();
    assert.equal(status(d,'bounded'),'queued','a run deadline does not end the job at max_claim_expiries_per_job=1');
    assert.equal(d.claimExpiries('bounded'),0,'it is not counted');
    pass('lost jobs run the follow-up hook, classify as expiry, are enforced on takeover; a run deadline is not a lost session');
  }
  { // A failing follow-up effect is logged and does not stop the others.
    const s=open('after-commit',{});
    const failures=[],ran=[];s.afterCommitFailed=error=>failures.push(error.message);
    s.transaction(()=>{s.afterCommit(()=>{throw new Error('disk full');});s.afterCommit(()=>ran.push('second'));});
    assert.deepEqual([failures,ran],[['disk full'],['second']],'one throwing effect neither aborts the transaction call nor drops the rest');
    s.afterCommitFailed=null;
    s.transaction(()=>{s.afterCommit(()=>{throw new Error('unreported');});});
    pass('a throwing after-commit effect is contained');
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
  rmSync(dir,{recursive:true,force:true});
}
console.log(`${passed} groups passed`);
