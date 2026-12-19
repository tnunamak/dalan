import { requesterLocalContextMarker } from '../src/requester-local-context.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { migrateWorkRecovery } from '../src/work-recovery.mjs';
import { LEGACY_PROFILE } from "../src/workers.mjs";

test('ordinary work has a current-claim recovery view, never inferred from a heartbeat',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'checkpoint-journey-'));
  const store=new Store(path.join(dir,'bridge.db'));
  t.after(()=>{store.db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const id='fixture_checkpoint_work';
  store.submit({schema_version:1,request_id:id,brief:'Fixture work',inputs:[],
    expected_output:'One result',execution_scope:'read-only'},{mode:'none'},null,'fixture owner');
  const grant=store.claim(id,'initial');
  const recovery=store.workerRecovery(id,grant.claim_id,'local-principal','dot');
  assert.equal(recovery.kind,'open_work');
  assert.equal(recovery.checkpoint,null);
});

test('fresh recovery without native identity names the missing checkpoint and keeps a finished original terminal after reopen',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'checkpoint-missing-'));
  const file=path.join(dir,'bridge.db'), id='fixture_fresh_without_checkpoint', next=id+'_next', owner='fixture owner';
  let now=Date.parse('2026-11-18T09:00:00Z');
  const open=()=>new Store(file,{now:()=>now,resumeIdleMs:0});
  let store=open();
  t.after(()=>{store.db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const reopen=()=>{store.db.close();store=open();};
  const assignment=request_id=>({schema_version:1,request_id,brief:'Authorized fixture instruction',inputs:[],
    expected_output:'One result',execution_scope:'read-only'});
  store.submit(assignment(id),{mode:'none'},null,owner);
  const first=store.claim(id,'fixture first');
  now=Date.parse(store.get(id).claim.lease_expires_at);
  reopen();
  const fresh=store.claim(id,'fixture fresh');
  assert.equal(fresh.epoch,first.epoch+1);
  assert.equal(fresh.assignment.brief,'Authorized fixture instruction');
  assert.equal(store.workerRecovery(id,first.claim_id,'local-principal','dot'),null);
  const view=store.workerRecovery(id,fresh.claim_id,'local-principal','dot');
  assert.equal(view.continuity,'fresh');
  assert.equal(view.runtime_state,'not_resumed');
  assert.equal(view.context_availability,'no_accepted_checkpoint');
  assert.deepEqual(view.missing_context,['native_conversation','tool_state','unsaved_progress','checkpoint']);
  const finish=()=>store.finish(id,fresh.claim_id,'completed','fixture complete','original result');
  const original=finish();
  // Lose the reply and reopen in a separate process: no identity or result
  // can come from the first process's memory or a native conversation.
  store.db.close();
  const code=`
    import {Store} from ${JSON.stringify(new URL('../src/store.mjs',import.meta.url).href)};
    const [file,id,claim,clock,owner,source]=process.argv.slice(1);
    const s=new Store(file,{now:()=>Number(clock),resumeIdleMs:0});
    try {
      const replay=s.finish(id,claim,'completed','fixture complete','original result');
      const terminal=s.workerRecovery(id,null,'local-principal','dot');
      const a=JSON.parse(source);
      const args=[a,{mode:'none'},null,owner,false,null,'normal',null,a];
      args[22]={prior_id:id,prior_token:owner};
      s.submit(...args);
      console.log(JSON.stringify({replay,terminal}));
    }finally{s.db.close();}
  `;
  const child=spawnSync(process.execPath,['--input-type=module','-e',code,file,id,fresh.claim_id,String(now),owner,
    JSON.stringify(assignment(next))],{encoding:'utf8',timeout:10_000});
  store=open();
  assert.equal(child.status,0,child.stderr);
  const {replay,terminal}=JSON.parse(child.stdout);
  assert.equal(replay.receipt_id,original.receipt_id);
  assert.equal(replay.duplicate,true);
  assert.deepEqual(terminal,{kind:'completed_result',receipt_id:original.receipt_id,outcome:'completed'});
  const follow=store.get(next);
  assert.equal(follow.follows?.request_id,id);
  assert.equal(follow.status,'queued');
  assert.equal(store.get(id).report.receipt_id,original.receipt_id);
});

function continuationLeaseFixture(t,id) {
  let now=Date.parse('2026-11-18T09:00:00Z');
  const store=new Store(':memory:',{now:()=>now,resumeIdleMs:0});
  t.after(()=>store.db.close());
  store.submit({schema_version:1,request_id:id,brief:'Fixture work',inputs:[],
    expected_output:'One result',execution_scope:'read-only'},{mode:'none'},null,'fixture owner');
  let grant=store.claim(id,'first fixture run');
  const progress=note=>store.progress(id,grant.claim_id,note);
  const deadline=()=>Date.parse(store.get(id).claim.lease_expires_at);
  return {
    progress,
    marker:()=>store.db.prepare('SELECT claim_id FROM claim_progress_dedup WHERE request_id=?').get(id)?.claim_id??null,
    claimId:()=>grant.claim_id,
    finish:()=>store.finish(id,grant.claim_id,'completed','Fixture complete','Fixture result'),
    cancel:()=>store.cancel(id,'fixture cancellation'),
    abandon:()=>store.abandon(id),
    resume:()=>{grant=store.resume(id);},
    checkpoint:(key,summary)=>progress('CHECKPOINT v1: '+JSON.stringify({key,summary,artifact_ids:[]})),
    deadline,
    advance:ms=>{now+=ms;},
    recorded:()=>store.db.prepare('SELECT note FROM progress WHERE request_id=? ORDER BY id').all(id).map(row=>row.note),
    expire:()=>{now=deadline()+1;},
    sweepExpired:()=>store.sweepStaleLeases(),
    regrant:()=>{grant=store.claim(id,'second fixture run');},
  };
}

test('each new continuation checkpoint renews, but replay and conflict do not',t=>{
  const f=continuationLeaseFixture(t,'fixture_distinct_checkpoint_lease');
  const initial=f.deadline();
  f.advance(30_000);
  const first=f.checkpoint('first','Saved first fixture result.');
  assert.equal(first.duplicate,false);
  assert.ok(f.deadline()>initial,'first accepted checkpoint extends the lease');
  const firstDeadline=f.deadline();
  f.advance(30_000);
  const second=f.checkpoint('second','Saved second fixture result.');
  assert.ok(second.checkpoint.sequence>first.checkpoint.sequence);
  assert.ok(f.deadline()>firstDeadline,'later accepted checkpoint extends the lease too');
  const secondDeadline=f.deadline();
  f.advance(30_000);
  assert.deepEqual(f.checkpoint('second','Saved second fixture result.'),{...second,duplicate:true});
  assert.equal(f.deadline(),secondDeadline,'exact checkpoint replay does not renew the lease');
  assert.throws(()=>f.checkpoint('second','Different fixture result.'),/work_checkpoint_key_conflict/);
  assert.equal(f.deadline(),secondDeadline,'conflicting checkpoint does not renew the lease');
  assert.deepEqual(f.recorded(),Array(2).fill('A continuation checkpoint was accepted.'),'only fixed text reaches the legacy progress log');
});

test('ordinary progress repeats remain observations across blank and dispatch notes, not across claim epochs',t=>{
  const f=continuationLeaseFixture(t,'fixture_repeat_progress_lease');
  f.advance(30_000);
  f.progress('Reviewed fixture A.');
  const firstDeadline=f.deadline();
  for (const noise of ['   ','dispatched_at=2026-11-18T09:02:00Z']) {
    f.advance(30_000);
    f.progress(noise);
    assert.equal(f.deadline(),firstDeadline,'non-work note does not renew the lease');
    f.advance(30_000);
    f.progress('  Reviewed fixture A.  ');
    assert.equal(f.deadline(),firstDeadline,'non-work note does not make repeated progress renew again');
  }
  f.advance(30_000);
  f.progress('Reviewed fixture B.');
  assert.ok(f.deadline()>firstDeadline,'different ordinary progress still renews');
  assert.equal(f.recorded().length,6,'all original observations remain in the progress log');
  assert.equal(f.marker(),f.claimId());
  f.expire();
  assert.deepEqual(f.sweepExpired(),['fixture_repeat_progress_lease']);
  assert.equal(f.marker(),null,'an expired lease leaves no repeat marker when swept');
  f.regrant();
  assert.equal(f.marker(),null,'a new claim has not posted any progress yet');
  const secondClaimDeadline=f.deadline();
  f.advance(30_000);
  f.progress('Reviewed fixture B.');
  assert.ok(f.deadline()>secondClaimDeadline,'repeat marker does not carry into a new claim');
  assert.equal(f.marker(),f.claimId());
});

for(const terminal of ['finish','cancel','abandon']) {
  test(`a claim's repeat marker is removed on ${terminal}`,t=>{
    const f=continuationLeaseFixture(t,`fixture_repeat_progress_${terminal}`);
    const note='Reviewed the fixture.';
    f.progress(note);
    assert.equal(f.marker(),f.claimId());
    f[terminal]();
    assert.equal(f.marker(),null);
    assert.deepEqual(f.recorded(),[note],'repeat-marker removal leaves the progress history alone');
  });
}

test('resuming a claim removes the old repeat marker before the new claim writes',t=>{
  const f=continuationLeaseFixture(t,'fixture_repeat_progress_resume');
  const priorClaim=f.claimId(),note='Reviewed the fixture.';
  f.progress(note);
  assert.equal(f.marker(),priorClaim);
  assert.throws(f.resume,/claim_busy/);
  assert.equal(f.marker(),priorClaim,'a refused resume leaves current progress alone');
  f.expire();
  f.resume();
  assert.notEqual(f.claimId(),priorClaim);
  assert.equal(f.marker(),null);
  const resumedDeadline=f.deadline();
  f.advance(30_000);
  f.progress(note);
  assert.equal(f.marker(),f.claimId());
  assert.ok(f.deadline()>resumedDeadline,'the same note counts on the new claim');
});

test('recovery migration prunes old markers and keeps the live claim fingerprint',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT NOT NULL);
    CREATE TABLE claims(request_id TEXT PRIMARY KEY REFERENCES assignments(request_id),claim_id TEXT NOT NULL,state TEXT NOT NULL);
    INSERT INTO assignments VALUES ('live','claimed'),('rotated','claimed'),('released','queued'),
      ('done','finished'),('cancelled','cancelled'),('no_claim','queued');
    INSERT INTO claims VALUES ('live','claim_current','active'),('rotated','claim_current_rotation','active'),
      ('released','claim_released','abandoned'),('done','claim_done','active'),('cancelled','claim_cancelled','active');
    CREATE TABLE claim_progress_dedup(
      request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
      claim_id TEXT NOT NULL,note_digest TEXT NOT NULL
    );
    INSERT INTO claim_progress_dedup VALUES ('live','claim_current','current digest'),
      ('rotated','claim_old_rotation','old digest'),('released','claim_released','old digest'),
      ('done','claim_done','old digest'),('cancelled','claim_cancelled','old digest'),('no_claim','claim_missing','old digest');`);
  migrateWorkRecovery(db);
  const markers=()=>db.prepare('SELECT request_id,claim_id,note_digest FROM claim_progress_dedup ORDER BY request_id').all()
    .map(row=>[row.request_id,row.claim_id,row.note_digest]);
  assert.deepEqual(markers(),[['live','claim_current','current digest']]);
  migrateWorkRecovery(db);
  assert.deepEqual(markers(),[['live','claim_current','current digest']],'opening again does not clear live progress');
});

test('expired-host recovery carries only the accepted checkpoint and keeps original result separate',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'checkpoint-interrupted-'));
  const dbPath=path.join(dir,'bridge.db');
  let now=Date.parse('2026-11-18T10:00:00Z');
  const open=()=>new Store(dbPath,{now:()=>now,resumeIdleMs:0});
  let store=open();
  t.after(()=>{store.db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const work='fixture_interrupted_checkpoint';
  store.submit({schema_version:1,request_id:work,brief:'Fixture work',inputs:[],
    expected_output:'One result',execution_scope:'read-only'},{mode:'none'},null,'fixture owner');
  const old=store.claim(work,'first host','fixture subject',8);
  const artifact_id='art_fixture_saved_notes';
  const file=path.join(dir,'artifact-notes');
  fs.writeFileSync(file,'fixture notes');
  store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,origin_claim_id,origin_epoch)
    VALUES(?,?,?,'upload',?,13,?,1,?,?,?)`).run(artifact_id,work,old.claim_id,file,'c'.repeat(64),store.stamp(),old.claim_id,old.epoch);
  const note=(key,summary,artifact_ids=[])=>'CHECKPOINT v1: '+JSON.stringify({key,summary,artifact_ids});
  const report=note('stable-1','Finished the first section; start at the second.',[artifact_id]);
  const save=(grant,value)=>store.progress(work,grant.claim_id,value,'fixture subject');
  assert.throws(()=>save(old,note('wrong','Wrong artifact',['art_unbound_fixture'])),/artifact_not_bound/);
  const accepted=save(old,report);
  assert.equal(save(old,report).duplicate,true);
  assert.throws(()=>save(old,note('stable-1','Changed intent')),/key_conflict/);
  // An asked question would park this run and end its grant, so recovery here is about a run that stopped renewing without asking.
  assert.ok(!store.get(work).progress.some(row=>row.note?.includes('Finished the first section')));
  const deadline=Date.parse(store.get(work).claim.lease_expires_at);
  now=deadline;
  assert.equal(store.workerRecovery(work,old.claim_id,'fixture subject','dot'),null);
  assert.throws(()=>save(old,note('late','An expired update')),/lease_expired/);
  store.db.close();
  store=open();
  const again=store.claim(work,'new host','fixture subject',8);
  assert.equal(again.epoch,old.epoch+1);
  const fresh=()=>store.workerRecovery(work,again.claim_id,'fixture subject','dot');
  const recovery=fresh();
  assert.equal(recovery.kind,'open_work');
  assert.equal(recovery.prior_runtime_stop,'not_observed_by_bridge_lease');
  assert.equal(recovery.checkpoint.sequence,accepted.checkpoint.sequence);
  assert.equal(recovery.checkpoint.summary,'Finished the first section; start at the second.');
  assert.equal(recovery.checkpoint.artifacts[0].availability,'owner_artifact_lookup_required');
  assert.deepEqual(recovery.questions,[]);
  assert.equal(store.workerRecovery(work,old.claim_id,'fixture subject','dot'),null);
  assert.equal(store.workerRecovery(work,again.claim_id,'other subject','dot'),null);
  assert.throws(()=>save(old,note('detached-heartbeat','Can no longer change the recovery view')),/claim_superseded|invalid claim/);
  assert.throws(()=>store.finish(work,old.claim_id,'completed','old cook','old result','fixture subject'),/claim_superseded|invalid claim/);
  assert.deepEqual(fresh(),recovery);
  store.db.prepare('DELETE FROM artifacts WHERE id=?').run(artifact_id);
  assert.equal(fresh().checkpoint.artifacts[0].availability,'retained_artifact_unavailable');
  now=Date.parse(store.get(work).claim.lease_expires_at);
  assert.equal(fresh(),null,'the second expired claim no longer has recovery authority');
  store.db.close();
  store=open();
  const final=store.claim(work,'third host','fixture subject',8);
  const latest=()=>store.workerRecovery(work,final.claim_id,'fixture subject','dot');
  assert.equal(final.epoch,again.epoch+1);
  assert.equal(store.get(work).assignment.request_id,work);
  assert.equal(latest().checkpoint.sequence,accepted.checkpoint.sequence);
  assert.equal(latest().checkpoint.artifacts[0].availability,'retained_artifact_unavailable');
  assert.equal(fresh(),null);
  assert.throws(()=>store.finish(work,again.claim_id,'completed','stale result','discarded output','fixture subject'),/claim_superseded|invalid claim/);
  const finish=()=>store.finish(work,final.claim_id,'completed','actual result','durable result','fixture subject');
  const finished=finish();
  const replay=finish();
  assert.equal(replay.duplicate,true);
  assert.equal(replay.receipt_id,finished.receipt_id);
  assert.deepEqual(latest(),{kind:'completed_result',receipt_id:finished.receipt_id,outcome:'completed'});
  assert.equal(store.get(work).report.result,'durable result');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM reports WHERE request_id=?').get(work).n,1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM assignments').get().n,1);
});

test('only a current same-recipient claim can read the authoritative prior result',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'checkpoint-prior-'));
  let now=Date.parse('2026-11-18T10:00:00Z'),live=true;
  const connection='fixture registered connection', subject='fixture authenticated subject';
  const store=new Store(path.join(dir,'bridge.db'),{now:()=>now,resumeIdleMs:0,
    connectionIsLive:id=>id===connection&&live,destinationProfile:()=>LEGACY_PROFILE});
  t.after(()=>{store.db.close();fs.rmSync(dir,{recursive:true,force:true});});
  store.db.prepare('INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES(?,?,?,?,?,?,?)')
    .run('fixture relation','requester','dot','outbound_only','checkpoint_replay','none',store.stamp());
  const handle='sg_'+ 'j'.repeat(30), token='fixture owner', independent='sg_'+ 'k'.repeat(30);
  const make=(id,h=handle,previous=null)=>{
    const a={schema_version:1,request_id:id,brief:'Resolve the fixture work.',inputs:[],expected_output:'One result',execution_scope:'read-only'};
    const follows=previous?{prior_id:previous,prior_token:token}:null;
    return store.submit(a,{mode:'none'},null,token,false,null,'normal',null,a,null,'dot',null,'none',
      null,null,null,null,null,null,null,'fixture relation',null,follows,undefined,{id:h});
  };
  const claim=id=>store.claim(id,'fixture native run',subject,8,null,'dot',null,store.limits.leaseMs,null,connection);
  const result=(id,grant,summary,text)=>store.finish(id,grant.claim_id,'completed',summary,text,subject,null,'dot',null,null,connection);
  const current=(id,grant)=>store.workerRecovery(id,grant.claim_id,subject,'dot',connection);
  const before='fixture_prior_original',after='fixture_prior_followup',foreign='fixture_other_subagent';
  make(before);
  const prev=claim(before);
  const originalText='Original answer with exact whitespace.\r\n  Continue here.\n';
  const finished=result(before,prev,'Original summary.',originalText);
  make(after,handle,before);
  const next=claim(after);
  const view=current(after,next);
  assert.equal(view.kind,'open_work');
  assert.equal(view.checkpoint,null);
  assert.equal(view.predecessor.kind,'prior_result_reference');
  assert.equal(view.predecessor.receipt_id,finished.receipt_id);
  assert.equal(view.predecessor.result,originalText);
  assert.equal(view.predecessor.result_sha256,createHash('sha256').update(originalText).digest('hex'));
  assert.equal(view.predecessor.runtime_state,'not_resumed');
  assert.ok(!Object.hasOwn(store.get(after),'predecessor'));
  assert.equal(store.workerRecovery(after,null,subject,'dot',connection),null);
  assert.equal(store.workerRecovery(after,prev.claim_id,subject,'dot',connection),null);
  assert.equal(store.workerRecovery(after,next.claim_id,subject,'dot','different connection'),null);
  make(foreign,independent);
  const unrelated=claim(foreign);
  assert.equal(current(foreign,unrelated).predecessor,undefined);
  assert.equal(store.workerRecovery(foreign,next.claim_id,subject,'dot',connection),null);
  const expired=Date.parse(store.get(after).claim.lease_expires_at);
  live=false;
  assert.equal(current(after,next),null);
  live=true;
  now=expired;
  assert.equal(current(after,next),null);
  const reclaimed=claim(after);
  assert.equal(current(after,reclaimed).predecessor.result,originalText);
  // Simulate retention/withholding policies on the exact historical receipt.
  // The result bytes themselves must never be echoed in omission views.
  const change=store.db.prepare('UPDATE reports SET result=? WHERE request_id=?');
  change.run('a'.repeat(8193),before);
  assert.deepEqual(current(after,reclaimed).predecessor,{kind:'prior_result_omitted',reason:'size_limit',runtime_state:'not_resumed'});
  change.run('already withheld [redacted secret]',before);
  assert.deepEqual(current(after,reclaimed).predecessor,{kind:'prior_result_omitted',reason:'redaction',runtime_state:'not_resumed'});
  change.run('',before);
  assert.equal(current(after,reclaimed).predecessor.reason,'unavailable');
  change.run(originalText,before);
  // Same-connection continuation may use a result made with selected text.
  // A standing publication grant still cannot publish either job's output.
  const originalPayload=store.get(before).assignment;
  const selectedText={...originalPayload,brief:originalPayload.brief+requesterLocalContextMarker+'fixture selected text'};
  store.db.prepare('UPDATE assignments SET payload=? WHERE request_id=?').run(JSON.stringify(selectedText),before);
  assert.equal(store.publicationAuthority(after).publish_restriction,'attachment_standing_publication_forbidden');
  assert.equal(current(after,reclaimed).predecessor.result,originalText);
  store.db.prepare('INSERT INTO local_attachment_bindings(work,identity,binding) VALUES(?,?,?)')
    .run(before,'fixture lineage marker','{}');
  assert.equal(current(after,reclaimed).predecessor.reason,'unpublished_lineage_withheld');
  store.db.prepare('DELETE FROM local_attachment_bindings WHERE work=?').run(before);
  // Replacing the prior claim's registered recipient does not widen a continuing handle.
  store.db.prepare('UPDATE claims SET connection_id=? WHERE request_id=?').run('different registered route',before);
  assert.equal(current(after,reclaimed).predecessor.reason,'recipient_unavailable');
  store.db.prepare('UPDATE claims SET connection_id=? WHERE request_id=?').run(connection,before);
  store.db.prepare('UPDATE relationships SET ended_at=? WHERE relationship_id=?').run(store.stamp(),'fixture relation');
  // A revoked relationship now fails closed: the recovery view is withheld altogether (revoked-worker row), stricter than the former omission reason.
  assert.equal(current(after,reclaimed),null);
});

test('fresh attempt restores the same follow-up context and checkpoint, then seals once',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fixture-linked-regrant-'));
  const db=path.join(dir,'fixture.db');
  let now=Date.parse('2026-11-18T10:00:00Z');
  const conn='fixture-connection',owner='fixture owner',subject='fixture-worker-subject';
  const open=()=>new Store(db,{now:()=>now,connectionIsLive:id=>id===conn,destinationProfile:()=>LEGACY_PROFILE,
    limits:{leaseMs:1000}});
  let store=open();
  t.after(()=>{store.db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const handle='sg_'+'r'.repeat(30),prior='fixture_linked_prior',work='fixture_linked_interrupted';
  store.db.prepare('INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES(?,?,?,?,?,?,?)')
    .run('fixture-relation','requester','dot','outbound_only','checkpoint_replay','none',store.stamp());
  const submit=(id,previous=null)=>{
    const a={schema_version:1,request_id:id,brief:'One inert existing work item.',inputs:[],expected_output:'Exact fixture',
      execution_scope:'read-only'};
    store.submit(a,{mode:'none'},null,owner,false,null,'normal',null,a,null,'dot',null,'none',
      null,null,null,null,null,null,null,'fixture-relation',null,previous?{prior_id:previous,prior_token:owner}:null,undefined,{id:handle});
  };
  const claim=(id,attempt)=>store.claim(id,attempt,subject,8,null,'dot',null,store.limits.leaseMs,null,conn);
  const finish=(id,grant,body)=>store.finish(id,grant.claim_id,'completed','Fixture complete',body,subject,null,'dot',null,null,conn);
  submit(prior);
  const priorReceipt=finish(prior,claim(prior,'prior-run'),'Original prior bytes.\r\n');
  submit(work,prior);
  const old=claim(work,'interrupted-run');
  const checkpoint='CHECKPOINT v1: '+JSON.stringify({key:'only-save',summary:'Part one is complete.',artifact_ids:[]});
  store.progress(work,old.claim_id,checkpoint,subject,false,'dot',null,null,conn);
  now=Date.parse(store.get(work).claim.lease_expires_at);
  store.db.close();
  store=open();
  const fresh=claim(work,'fresh-run');
  assert.equal(fresh.epoch,old.epoch+1);
  assert.notEqual(fresh.claim_id,old.claim_id);
  assert.equal(store.workerRecovery(work,old.claim_id,subject,'dot',conn),null);
  const recovered=store.workerRecovery(work,fresh.claim_id,subject,'dot',conn);
  assert.equal(recovered.checkpoint.summary,'Part one is complete.');
  assert.equal(recovered.context_availability,'checkpoint_only_no_runtime_state');
  assert.equal(recovered.prior_runtime_stop,'not_observed_by_bridge_lease');
  assert.equal(recovered.predecessor.receipt_id,priorReceipt.receipt_id);
  assert.equal(recovered.predecessor.result,'Original prior bytes.\r\n');
  assert.equal(recovered.predecessor.runtime_state,'not_resumed');
  assert.throws(()=>finish(work,old,'discard this stale result'),/claim_superseded|invalid claim/);
  const terminal=finish(work,fresh,'Exact final bytes ☕\r\n');
  const history=store.subagentHistory(handle,owner);
  assert.deepEqual(history.work.map(row=>row.request_id),[prior,work]);
  assert.equal(history.work[1].report.receipt_id,terminal.receipt_id);
  assert.equal(history.work[1].report.result,'Exact final bytes ☕\r\n');
  assert.equal(store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(work).n,1);
});
