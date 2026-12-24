import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {QUESTION_PARK_MAX_MS} from '../src/w2-question-park.mjs';
import {HANDOFF_ACQUISITION_PREFIX,Store,loadRedeliveryLimits} from '../src/store.mjs';
const root=process.env.DOT_BRIDGE_TEST_TMP??path.join(os.homedir(),'.tmp');
fs.mkdirSync(root,{recursive:true});
const dir=fs.mkdtempSync(path.join(root,'claim-guidance-'));
let now=100000;
const store=new Store(path.join(dir,'state.db'),{now:()=>now,limits:{leaseMs:100}});
const make=id=>{
  store.submit({schema_version:1,request_id:id,brief:'guidance',inputs:[],expected_output:'one',execution_scope:'read-only'},{mode:'none'},null,'owner');
  return store.claim(id,'worker','subject',10);
};
function refusal(fn) {
  let error;try{fn();}catch(caught){error=caught;}
  assert(error,'expected refusal');
  try{return JSON.parse(error.message);}catch{return {error:error.code,message:error.message};}
}
try {
  const a=make('expired-question');
  store.askQuestion('expired-question',a.claim_id,'Q','Which?','subject');
  now+=100;
  // A lapsed lease alone no longer makes the answer stale: the parked question stays open until the park itself ends.
  store.sweepStaleLeases();
  assert.equal(store.answerQuestion('expired-question','Q','after the lease lapsed').answered,true);
  // The lapsed job is requeued and is now the oldest waiting job; an exact-ID claim of a newer job waits behind it
  // (v3 W1.1, target-architecture-v3.md line 191). Its part of the test is over, so cancel it.
  store.cancel('expired-question');
  {
    // Past the park's own deadline the refusal is the actionable stale_question, and it changes nothing.
    let parkNow=100000;
    const parked=new Store(path.join(dir,'park.db'),{now:()=>parkNow,elapsedNow:()=>parkNow,limits:{leaseMs:100}});
    try {
      parked.submit({schema_version:1,request_id:'park-expired',brief:'guidance',inputs:[],expected_output:'one',execution_scope:'read-only'},{mode:'none'},null,'owner');
      const grant=parked.claim('park-expired','worker','subject',10);
      parked.askQuestion('park-expired',grant.claim_id,'Q','Which?','subject');
      parked.releaseWorkerClaim('park-expired',grant.claim_id,grant.epoch,undefined,{subject:'subject'});
      parkNow+=QUESTION_PARK_MAX_MS+1;
      parked.settlement.drain();
      const before=JSON.stringify(parked.questions('park-expired'));
      const late=refusal(()=>parked.answerQuestion('park-expired','Q','too late'));
      assert.equal(late.error,'stale_question');
      assert.equal(late.message,'This question is no longer open for answers.');
      assert.equal(JSON.stringify(parked.questions('park-expired')),before);
    } finally {parked.db.close();}
  }
  const cancelled=make('cancelled-and-expired');store.cancel('cancelled-and-expired');now+=100;
  const result=refusal(()=>store.finish('cancelled-and-expired',cancelled.claim_id,'completed','late','late','subject'));
  assert.equal(result.error,'assignment_cancelled');
  assert.equal(store.db.prepare("SELECT count(*) n FROM late_evidence WHERE request_id='cancelled-and-expired'").get().n,0);
  assert.equal(store.db.prepare("SELECT count(*) n FROM reports WHERE request_id='cancelled-and-expired'").get().n,0);
  const live=make('cancelled-live-lease');store.cancel('cancelled-live-lease');
  assert.equal(refusal(()=>store.finish('cancelled-live-lease',live.claim_id,'completed','audit','audit','subject')).error,'assignment_cancelled');
  assert.equal(store.db.prepare("SELECT count(*) n FROM late_evidence WHERE request_id='cancelled-live-lease'").get().n,1,'inside-lease cancellation audit is preserved');
  assert.equal(Object.hasOwn(a,'progress_due_at'),false,'unconfigured claim keeps its original shape');
  assert.doesNotMatch(a.guidance,/short note at least every/);
  const limitsFile=path.join(dir,'limits.json');
  for(const invalid of [null,[],false,5,{dot:'120000'},{dot:0},{dot:604800001},{'invalid worker':120000}]){
    fs.writeFileSync(limitsFile,JSON.stringify({worker_heartbeat_ms:invalid}),{mode:0o600});
    assert.throws(()=>loadRedeliveryLimits(limitsFile),/invalid worker_heartbeat_ms/,JSON.stringify(invalid));
  }
  const valid={dot:60000,configured_worker:604800000};
  fs.writeFileSync(limitsFile,JSON.stringify({}),{mode:0o600});
  assert.equal(Object.hasOwn(loadRedeliveryLimits(limitsFile),'workerHeartbeatMs'),false,'missing heartbeat configuration remains absent');
  fs.writeFileSync(limitsFile,JSON.stringify({worker_heartbeat_ms:valid}),{mode:0o600});
  assert.deepEqual(loadRedeliveryLimits(limitsFile).workerHeartbeatMs,valid);
  const configured=new Store(path.join(dir,'heartbeat.db'),{now:()=>now,limits:{leaseMs:480000,workerHeartbeatMs:{dot:120000}}});
  try {
    configured.submit({schema_version:1,request_id:'heartbeat',brief:'guidance',inputs:[],expected_output:'one',execution_scope:'read-only'},{mode:'none'},null,'owner');
    const first=configured.claim('heartbeat','worker','subject',10);
    assert.equal(first.progress_due_at,new Date(now+120000).toISOString());
    assert.match(first.guidance,/short note at least every 120 seconds/);
    assert.equal(configured.status().by_worker.dot.heartbeat_ms,120000);
    assert.deepEqual(configured.workerHeartbeatFields('other'),{});
    assert.doesNotMatch(configured.guidanceFor('other'),/short note at least every/);
    const initialLease=configured.get('heartbeat').claim.lease_expires_at;
    now+=5000;
    assert.equal(configured.workerGetHeartbeat(configured.get('heartbeat'),'dot','subject',first.claim_id).progress_due_at,first.progress_due_at);
    assert.deepEqual(configured.workerGetHeartbeat(configured.get('heartbeat'),'dot','other-subject'),{});
    assert.equal(configured.get('heartbeat').claim.lease_expires_at,initialLease,'advisory get does not renew a claim');
    const progressed=configured.progress('heartbeat',first.claim_id,'still working','subject');
    assert.equal(progressed.progress_due_at,new Date(now+120000).toISOString());
    configured.finish('heartbeat',first.claim_id,'completed','fixture done','fixture done','subject');
    const next='heartbeat-handoff';
    configured.submit({schema_version:1,request_id:next,brief:'handoff guidance',inputs:[],expected_output:'one',execution_scope:'read-only'},{mode:'none'},null,'owner');
    const acquisition=HANDOFF_ACQUISITION_PREFIX+first.claim_id;
    const workingLeaseMs=configured.handoffWorkingLeaseMs('dot');
    const handed=configured.claim(next,'worker','subject',10,null,'dot',acquisition,workingLeaseMs,null,null,null,null,90000);
    assert.equal(handed.progress_due_at,new Date(now+90000).toISOString());
    const saved=configured.get(next),idleDeadline=saved.claim.lease_expires_at;
    assert.deepEqual(configured.workerGetHeartbeat(saved,'dot','other-subject'),{});
    assert.equal(configured.markNotesSeenByHolder(next,'subject','dot'),true);
    assert.equal(configured.workerGetHeartbeat(saved,'dot','subject').progress_due_at,handed.progress_due_at);
    // A holder read and exact retry are observations, not proof that the handoff started.
    assert.equal(configured.get(next).claim.lease_expires_at,idleDeadline,'holder get leaves the start deadline in place');
    const pendingRetry=configured.claim(next,'worker','subject',10,null,'dot',acquisition,workingLeaseMs);
    assert.equal(pendingRetry.claim_id,handed.claim_id);
    assert.equal(pendingRetry.progress_due_at,handed.progress_due_at,'pending retry still reports the start deadline');
    assert.equal(configured.get(next).claim.lease_expires_at,idleDeadline,'exact retry leaves the start deadline unchanged');

    // Mirror the fenced, successful workspace-read accounting without a real workspace.
    now+=5000;
    assert.equal(configured.recordSuccessfulClaimWork(next,handed.claim_id,'subject','dot'),true);
    configured.recordToolActivity(next,'subject','dot','read_file',{workspace:true,claimId:handed.claim_id});
    const deadline=configured.get(next).claim.lease_expires_at;
    assert.equal(Date.parse(deadline),now+480000,'first successful workspace read restores the configured working lease');
    const retry=configured.claim(next,'worker','subject',10,null,'dot',acquisition,workingLeaseMs);
    assert.equal(retry.claim_id,handed.claim_id);
    assert.equal(retry.progress_due_at,new Date(now+120000).toISOString(),'working handoff retry reports the due time');
    assert.equal(configured.get(next).claim.lease_expires_at,deadline,'exact retry leaves the working deadline unchanged');
    now=Date.parse(configured.get(next).claim.lease_expires_at)+1;
    configured.sweepStaleLeases();
    const fresh=configured.claim(next,'worker','subject',10,null,'dot','fresh-heartbeat',90000);
    const current=configured.get(next);
    assert.notEqual(fresh.claim_id,handed.claim_id);
    assert.deepEqual(configured.workerGetHeartbeat(current,'dot','subject',handed.claim_id),{});
    assert.equal(configured.workerGetHeartbeat(current,'dot','subject',fresh.claim_id).progress_due_at,fresh.progress_due_at);
    assert.equal(configured.db.prepare('SELECT count(*) n FROM claims WHERE request_id=?').get(next).n,1);

    // A working worker sends notes between successfully recorded check groups.
    // A stopped attempt sends nothing. Once its idle deadline passes, polling
    // or a late report from that attempt must leave the replacement's lease alone.
    // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the handoff job
    // above would requeue behind a new tail sequence and head the queue, so cancel it before this unrelated job.
    configured.cancel(next);
    const local='local-checks';
    configured.submit({schema_version:1,request_id:local,brief:'Check in groups',inputs:[],
      expected_output:'Each check result',execution_scope:'read-only'},{mode:'none'},null,'owner');
    const running=configured.claim(local,'local-run','subject',10);
    const originalDeadline=Date.parse(configured.get(local).claim.lease_expires_at);
    const localDeadline=()=>configured.workerGetLease(local,'dot','subject',running.claim_id).claim_lease.lease_expires_at;
    for(let group=1;group<=15;group++){
      now+=120000;
      assert.equal(configured.recordSuccessfulClaimWork(local,running.claim_id,'subject','dot'),true);
      assert.equal(configured.progress(local,running.claim_id,`Finished local check group ${group}`,'subject').recorded,true);
      assert.equal(Date.parse(localDeadline()),now+480000);
    }
    assert.ok(now>originalDeadline,'30 minutes of bounded check groups outlast the first lease');
    const lastDeadline=Date.parse(localDeadline());
    now=lastDeadline-1;
    configured.listPending('dot');
    assert.equal(Date.parse(localDeadline()),lastDeadline,'queue polling grants no extra time');
    now=lastDeadline;
    assert.ok(configured.sweepStaleLeases().includes(local),'a stopped run releases its lane at the idle deadline');
    const resumed=configured.claim(local,'resumed-run','subject',10);
    assert.equal(resumed.epoch,running.epoch+1);
    now+=1;
    const replacement=configured.get(local).claim.lease_expires_at;
    assert.throws(()=>configured.progress(local,running.claim_id,'Late completion from old run','subject'),/claim_superseded|invalid claim/);
    assert.equal(configured.get(local).claim.lease_expires_at,replacement);

  } finally {configured.db.close();}
  console.log('PASS actionable expired question, cancelled-after-expiry reason and unchanged late-output fences');
  {
    // A read-only repository job that would end with no verdict, never having read its workspace, is turned back
    // once per claim with the route that works. Without workspace tools, or after a read, the finish is stored.
    const reads=new Store(path.join(dir,'reads.db'),{now:()=>now});
    try {
      const job=(id,extra={})=>{
        reads.submit({schema_version:1,request_id:id,brief:'Review the change.',expected_output:'verdict',execution_scope:'read-only',
          inputs:[{github_repo:'o/r',base_sha:'a'.repeat(40),head_sha:'b'.repeat(40)}],scope_paths:['src'],...extra},{mode:'none'},null,'owner');
        return reads.claim(id,'worker','subject',10);
      };
      const blocked=(id,claim)=>reads.finish(id,claim.claim_id,'blocked','reason: tests_not_runnable, the clone failed an execution-risk check','no verdict','subject');
      assert.doesNotMatch(reads.guidanceFor('worker',{execution_scope:'read-only',inputs:[{github_repo:'o/r'}]}),/Do not clone/);
      reads.workspaceReads=()=>true;
      assert.match(reads.guidanceFor('worker',{execution_scope:'read-only',inputs:[{github_repo:'o/r'}]}),/read_file; workspace_result shows the change against the base\. Do not clone/);
      assert.doesNotMatch(reads.guidanceFor('worker',{execution_scope:'read-only',inputs:[]}),/Do not clone/);
      const first=job('unread-review');
      const turned=blocked('unread-review',first);
      assert.equal(turned.deferred,true);assert.equal(turned.terminal,false);
      assert.match(turned.guidance,/^Finish not stored: this job has no verdict and its workspace was never read\..*Then finish again\./);
      assert.equal(reads.get('unread-review').status,'claimed');
      assert.equal(reads.db.prepare("SELECT count(*) n FROM owner_notes WHERE request_id='unread-review' AND id GLOB 'note_bridge_unread_*'").get().n,1);
      const stored=blocked('unread-review',first);
      assert.notEqual(stored.deferred,true);
      assert.equal(reads.get('unread-review').report.outcome,'blocked');
      // A worker that gives up in its own words ends the job at once.
      const gaveUp=job('gave-up-review');
      assert.notEqual(reads.finish('gave-up-review',gaveUp.claim_id,'blocked','I cannot do this review.','no verdict','subject').deferred,true);
      assert.equal(reads.get('gave-up-review').status,'finished');
      const read=job('read-review');
      reads.recordToolActivity('read-review','subject','dot','read_file',{workspace:true,claimId:read.claim_id});
      assert.notEqual(blocked('read-review',read).deferred,true);
      // A scope denial, unclear brief or owner decision is stored at once: reading cannot change it.
      const denied=job('denied-review');
      assert.notEqual(reads.finish('denied-review',denied.claim_id,'blocked','reason: scope_denied, the bundle is outside policy','No source bytes returned.','subject').deferred,true);
      // A safety refusal is stored at once: nothing asks that worker to try again.
      for(const [id,outcome,type] of [['refused-review','refused_by_provider'],['guarded-review','blocked','guardian_denied']]) {
        const refused=job(id);
        assert.notEqual(reads.finish(id,refused.claim_id,outcome,'reason: other, not this','no verdict','subject',null,'dot',null,null,null,[],[],type).deferred,true,id);
        assert.equal(reads.get(id).status,'finished');
      }
      const implementation=job('unread-build',{execution_scope:'implementation'});
      assert.notEqual(blocked('unread-build',implementation).deferred,true);
      reads.workspaceReads=()=>false;
      const noTools=job('no-tools-review');
      assert.notEqual(blocked('no-tools-review',noTools).deferred,true);
      reads.workspaceReads=()=>true;
      const done=job('done-review');
      assert.notEqual(reads.finish('done-review',done.claim_id,'completed','merge','verdict: merge','subject').deferred,true);
    } finally {reads.db.close();}
    console.log('PASS an unread read-only repository job is turned back once with the workspace route');
  }
} finally {store.db.close();fs.rmSync(dir,{recursive:true,force:true});}
