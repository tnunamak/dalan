import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../src/store.mjs';
import * as pr from '../src/pr-preflight.mjs';
const {preflightPR}=pr;
const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-pr-commit-'));
let now=Date.now();
const store=new Store(path.join(home,'bridge.db'),{now:()=>now});
const assignment=request_id=>({schema_version:1,request_id,brief:'Inspect README.md',expected_output:'findings',execution_scope:'read-only',inputs:[{github_repo:'fixture/repo',base_sha:'b'.repeat(40),head_sha:'a'.repeat(40),pr_number:1}],prepared_at:new Date(now).toISOString(),valid_until:new Date(now+30000).toISOString()});
try {
  const a=assignment('req_pr_commit_fixture');
  const evidence=await preflightPR(a,{now:()=>now,read:async()=>({state:'open',draft:false,head:{sha:'a'.repeat(40),repo:{full_name:'fixture/repo'}},base:{sha:'b'.repeat(40),repo:{full_name:'fixture/repo'}}})});
  for(const bad of [null,{...evidence,head_sha:'c'.repeat(40)},{...evidence,checked_at:new Date(now-16000).toISOString()}]) {
    assert.throws(()=>store.submit(a,{mode:'none'},null,'owner',false,bad),/preflight/);
    assert.equal(store.hasAssignment(a.request_id),false,'refused submit leaked its transactional insert');
  }
  store.submit(a,{mode:'none'},null,'owner',false,evidence);
  now+=16000;
  assert.throws(()=>store.claim(a.request_id,'worker','subject',1,evidence),/preflight/);
  assert.equal(store.get(a.request_id).claim,undefined,'stale proof created a claim');
  assert.deepEqual(store.get(a.request_id).pr_preflights.map(row=>row.phase),['submit']);
  now+=14001;
  assert.throws(()=>store.claim(a.request_id,'worker','subject',1,{...evidence,checked_at:new Date(now).toISOString()}),/expired/);
  assert.equal(store.get(a.request_id).status,'queued');
  assert.equal(store.get(a.request_id).claim,undefined,'expiry at commit created a claim');
  assert.deepEqual(store.get(a.request_id).pr_preflights.map(row=>row.phase),['submit']);

  const stale=assignment('req_pr_stale_uncertain_fixture');
  const stalePreflight=await preflightPR(stale,{now:()=>now,read:async()=>({state:'open',draft:false,head:{sha:'a'.repeat(40),repo:{full_name:'fixture/repo'}},base:{sha:'b'.repeat(40),repo:{full_name:'fixture/repo'}}})});
  store.submit(stale,{mode:'none'},null,'owner',false,stalePreflight);
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,body,state,created_at) VALUES('fixture-pr-uncertain','result',?,'{}','uncertain',?)")
    .run(stale.request_id,new Date(now).toISOString());
  assert.equal(store.recordPrClaimMismatch(stale.request_id,{pinned:'a'.repeat(40),observed:'c'.repeat(40)}),false);
  const block=()=>store.db.prepare('SELECT pinned,observed,checked_at FROM pr_claim_blocks WHERE request_id=?').get(stale.request_id);
  const terminalEvents=()=>store.db.prepare("SELECT reason FROM lifecycle_events WHERE request_id=? AND type='cancelled'").all(stale.request_id).map(({reason})=>({reason}));
  const originalBlock=block();
  assert.equal(originalBlock?.pinned,'a'.repeat(40));
  assert.deepEqual(store.sweepPrClaimMismatches(),[]);
  assert.deepEqual(block(),originalBlock);
  assert.equal(store.get(stale.request_id).status,'queued');
  assert.deepEqual(terminalEvents(),[]);
  // Reconcile only this disposable fixture's delivery state.
  store.db.prepare("UPDATE notifications SET state='delivered' WHERE id='fixture-pr-uncertain'").run();
  assert.deepEqual(store.sweepPrClaimMismatches(),[stale.request_id]);
  assert.equal(store.get(stale.request_id).cancelled_reason,'pr_head_mismatch');
  assert.deepEqual(store.sweepPrClaimMismatches(),[]);
  const once=events=>assert.deepEqual(events,[{reason:'pr_head_mismatch'}]);
  const terminal=terminalEvents();
  once(terminal);
  assert.throws(()=>once([...terminal,...terminal]),{code:'ERR_ASSERTION'});
  // All observations below are injected, not live GitHub reads. Use the
  // same submit pin and the same transactional claim as a normal review.
  const verified=input=>({number:input.pr_number,merged:false,state:'open',draft:false,
    head:{sha:input.head_sha,repo:{full_name:input.github_repo}},base:{sha:input.base_sha,repo:{full_name:input.github_repo}}});
  const submitReview=async(name,number,review=true)=>{
    const candidate=assignment(name);
    candidate.inputs[0].pr_number=number;
    const proof=await preflightPR(candidate,{now:()=>now,read:async input=>verified(input)});
    store.submit(candidate,{mode:'none'},null,'owner',review,proof);
    return {candidate,proof};
  };
  const moved=await submitReview('req_pr_watch_moved',11);
  const merged=await submitReview('req_pr_watch_merged',12);
  const stays=await submitReview('req_pr_watch_untouched',13);
  const build=await submitReview('req_pr_watch_nonreview',14,false);
  const reads=[],notices=[];
  assert.equal(typeof pr.createQueuedPrReviewWatch,'function','a watch runs without a worker claim');
  const check=pr.createQueuedPrReviewWatch(store,{now:()=>now,onWithdraw:id=>notices.push(id),read:async input=>{
    reads.push(input.pr_number);
    const row=verified(input);
    if(input.pr_number===11)row.head.sha='c'.repeat(40);
    if(input.pr_number===12){row.state='closed';row.merged=true;}
    if(input.pr_number===13){row.number=99;row.head.sha='c'.repeat(40);}
    return row;
  }});
  assert.deepEqual((await check()).sort(),[merged.candidate.request_id,moved.candidate.request_id].sort());
  assert.deepEqual(reads.sort(),[11,11,12,12,13],'do not poll queued builds or earlier expired/terminal rows; a stale candidate is re-observed once before withdrawal');
  assert.deepEqual(notices.sort(),[merged.candidate.request_id,moved.candidate.request_id].sort());
  assert.equal(store.get(moved.candidate.request_id).cancelled_reason,'pr_head_mismatch');
  assert.equal(store.get(merged.candidate.request_id).cancelled_reason,'pr_closed');
  for(const {candidate} of [stays,build]){
    assert.equal(store.get(candidate.request_id).status,'queued');
    assert.equal(store.get(candidate.request_id).claim,undefined);
  }

  // FI8: the watch mirrors claim-time refusal: a PR closed without merging
  // (same head) and an open PR whose base moved both withdraw, even though
  // neither moves the pinned head.
  const closedSameHead=await submitReview('req_pr_watch_closed_same_head',17);
  const baseMoved=await submitReview('req_pr_watch_base_moved',18);
  // A PR closed / base-moved at first observation but reopened / restored by
  // the re-observation immediately before withdrawal stays queued: claim-time
  // preflight would accept it now, so the stale evidence must not withdraw it.
  const flapClosed=await submitReview('req_pr_watch_flap_closed',19);
  const flapBase=await submitReview('req_pr_watch_flap_base',20);
  const seen=new Map();
  const checkStale=pr.createQueuedPrReviewWatch(store,{now:()=>now,read:async input=>{
    const row=verified(input);
    const nth=(seen.get(input.pr_number)??0)+1; seen.set(input.pr_number,nth);
    if(input.pr_number===17)row.state='closed';
    if(input.pr_number===18)row.base.sha='c'.repeat(40);
    if(input.pr_number===19&&nth===1)row.state='closed';
    if(input.pr_number===20&&nth===1)row.base.sha='c'.repeat(40);
    return row;
  }});
  assert.deepEqual((await checkStale()).sort(),[baseMoved.candidate.request_id,closedSameHead.candidate.request_id].sort());
  assert.equal(store.get(closedSameHead.candidate.request_id).cancelled_reason,'pr_closed');
  assert.equal(store.get(baseMoved.candidate.request_id).cancelled_reason,'pr_base_mismatch','a moved base is named as such, not as a moved head');
  for(const {candidate} of [flapClosed,flapBase]){
    assert.equal(store.get(candidate.request_id).status,'queued','restored before withdrawal: not withdrawn on stale evidence');
    assert.equal(store.get(candidate.request_id).cancelled_reason,null);
  }
  assert.equal(seen.get(19),2,'stale candidate re-observed before withdrawal');
  assert.equal(seen.get(20),2,'stale candidate re-observed before withdrawal');

  // Fair claim order grants one worker's jobs oldest first. This race is about the claim, not the queue, so the
  // older jobs this fixture left queued are cancelled and the race job is the oldest one the worker can be given.
  for(const id of store.db.prepare("SELECT request_id FROM assignments WHERE status='queued' ORDER BY rowid").all().map(r=>r.request_id))store.cancel(id,'fixture: the race job is the oldest queued');
  assert.equal(store.db.prepare("SELECT count(*) n FROM assignments WHERE status='queued'").get().n,0);
  const race=await submitReview('req_pr_watch_claim_race',15);
  let resolveRead,markRead;
  const started=new Promise(resolve=>{markRead=resolve;});
  let raceReads=0;
  const raceWatch=pr.createQueuedPrReviewWatch(store,{now:()=>now,read:input=>{
    if(input.pr_number!==15)return Promise.resolve(verified(input));
    if(++raceReads>1)return Promise.resolve({...verified(input),head:{sha:'c'.repeat(40),repo:{full_name:input.github_repo}}});
    markRead();
    return new Promise(resolve=>{resolveRead=()=>resolve({...verified(input),head:{sha:'c'.repeat(40),repo:{full_name:input.github_repo}}});});
  },onWithdraw:()=>assert.fail('a claimed review was withdrawn')});
  const checking=raceWatch();
  await started;
  assert.deepEqual(await raceWatch(),[],'no overlapping observations');
  const won=store.claim(race.candidate.request_id,'runner','subject',1,race.proof);
  assert.ok(won.claim_id);
  resolveRead();
  assert.deepEqual(await checking,[]);
  assert.equal(store.get(race.candidate.request_id).status,'claimed');
  assert.equal(store.get(race.candidate.request_id).claim.claim_id,won.claim_id);

  const late=await submitReview('req_pr_watch_old_evidence',16);
  const snapshot=store.queuedPrReviews().find(x=>x.request_id===late.candidate.request_id);
  const observed=await pr.observeQueuedPrReview(late.candidate,{now:()=>now,read:async input=>
    ({...verified(input),head:{sha:'c'.repeat(40),repo:{full_name:input.github_repo}}})});
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,body,state,created_at) VALUES('fixture-watch-uncertain','result',?,'{}','uncertain',?)")
    .run(late.candidate.request_id,new Date(now).toISOString());
  assert.equal(store.withdrawQueuedPrReview(snapshot,observed),false,'uncertain delivery stays available for normal reconciliation');
  assert.equal(block()?.pinned,'a'.repeat(40),'the legacy block was unaffected');
  assert.equal(store.db.prepare('SELECT 1 FROM pr_claim_blocks WHERE request_id=?').get(late.candidate.request_id),undefined);
  store.db.prepare("UPDATE notifications SET state='delivered' WHERE id='fixture-watch-uncertain'").run();
  now+=16000;
  assert.equal(store.withdrawQueuedPrReview(snapshot,observed),false,'stale evidence cannot withdraw even while the job itself is live');
  assert.equal(store.get(late.candidate.request_id).status,'queued');
  console.log('PASS queued PR watch: exact verified evidence, no overlapped read, and the claim wins a race with a late observation');
  console.log('PASS PR commit guards: invalid/stale/missing proof rolls back submit, stale and expired first claim leave no claim or observation');
}finally {store.db.close();fs.rmSync(home,{recursive:true,force:true});}
