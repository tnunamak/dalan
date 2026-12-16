#!/usr/bin/env node
import { preWorkerFixture } from '../src/test-support/pre-worker-fixture.mjs';
// Claim epochs, the lease, resume/abandon/takeover and fencing of stale holders, at store level with a fake clock.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { openWitnessedDb } from '../src/test-support/witnessed-db.mjs';

// These cases cover the plain claim contract; the resume wake (idle own claims rotate on claim) is covered by resume-wake-test.
process.env.DOT_BRIDGE_RESUME_IDLE_MS='0';

const MIN=60000, LEASE=60*MIN, dir=mkdtempSync(join(tmpdir(),'dalan-bridge-claim-epoch-'));
let now=Date.parse('2026-10-08T00:00:00.000Z');
const limits={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:LEASE};
const open=(name,options={})=>new Store(join(dir,`${name}.db`),{now:()=>now,random:()=>0.5,capacity:6,limits,...options});
const payload=id=>({schema_version:1,request_id:id,brief:`epoch test ${id}`,inputs:[],expected_output:'one result',execution_scope:'read-only'});
const row=(s,id)=>s.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
const status=(s,id)=>s.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id).status;
const activity=(s,id)=>row(s,id).last_claim_activity_at;
const pass=message=>console.log(`PASS ${message}`);

try {
  // ---- migration from a v19 database: existing claim_ids stay valid at epoch 1, nothing is abandoned
  {
    const file=join(dir,'migrate.db');
    let s=open('migrate');
    s.submit(payload('req_old_fresh'),{mode:'none'},null,'owner');s.submit(payload('req_old_idle'),{mode:'none'},null,'owner');
    const fresh=s.claim('req_old_fresh','dot','subject_a',6),idle=s.claim('req_old_idle','dot','subject_a',6);
    s.db.close();
    // Rebuild claims with the exact v19 column set, as the live DB has it before this release.
    const raw=openWitnessedDb(file);
    preWorkerFixture({db:raw});
    raw.exec(`PRAGMA foreign_keys=OFF; BEGIN;
      CREATE TABLE claims_v19 (request_id TEXT PRIMARY KEY REFERENCES assignments(request_id), claimant TEXT NOT NULL, claim_id TEXT NOT NULL UNIQUE, claimed_at TEXT NOT NULL, subject TEXT NOT NULL DEFAULT 'local-principal', last_progress_at TEXT, last_claim_activity_at TEXT, last_seen_note_seq INTEGER NOT NULL DEFAULT 0);
      INSERT INTO claims_v19 SELECT request_id,claimant,claim_id,claimed_at,subject,last_progress_at,last_claim_activity_at,last_seen_note_seq FROM claims;
      DROP TABLE claims; ALTER TABLE claims_v19 RENAME TO claims; PRAGMA user_version=19; COMMIT;`);
    assert.deepEqual(raw.prepare("SELECT name FROM pragma_table_info('claims') WHERE name IN ('epoch','state','abandoned_at','abandon_reason')").all(),[],'fixture is not a v19 claims table');
    raw.close();
    now+=2*LEASE; // req_old_idle is far past its lease when the migration runs
    s=open('migrate');
    assert.equal(s.db.prepare('PRAGMA user_version').get().user_version,88);
    for(const [id,c] of [['req_old_fresh',fresh],['req_old_idle',idle]]) {
      const r=row(s,id);
      assert.equal(r.claim_id,c.claim_id,'migration changed a claim_id');assert.equal(r.epoch,1);assert.equal(r.state,'active');assert.equal(r.abandoned_at,null);
      assert.equal(status(s,id),'claimed','migration requeued a claim');
      assert.equal(r.last_successful_work_at,null,'migration did not establish work it could not observe');
    }
    assert.deepEqual(s.claims().map(c=>[c.request_id,c.epoch,c.expired]),[['req_old_fresh',1,true],['req_old_idle',1,true]],'claims() after migration');
    assert.throws(()=>s.progress('req_old_idle',idle.claim_id,'too late','subject_a'),/lease_expired/,'an expired pre-migration claim must be refused at the deadline');
    assert.equal(s.claims().find(c=>c.request_id==='req_old_idle').expired,true,'a refused call did not extend the lease');
    now-=2*LEASE-MIN; // back inside the lease: the pre-migration claim_ids still act
    assert.equal(s.progress('req_old_idle',idle.claim_id,'Reviewed the queued record','subject_a').recorded,true,'pre-migration claim_id rejected');
    assert.equal(row(s,'req_old_idle').lease_deadline_at,new Date(now+LEASE).toISOString(),'substantive progress renews the migrated claim');
    assert.equal(s.claims().find(c=>c.request_id==='req_old_idle').expired,false,'grant remains valid after its accepted progress');
    assert.equal(s.claim('req_old_fresh','dot','subject_a',6).claim_id,fresh.claim_id,'pre-migration claim retry changed the claim_id');
    s.db.close();
    s=open('migrate');assert.equal(s.db.prepare('PRAGMA user_version').get().user_version,88);s.db.close();
  }
  pass('v19 migration keeps claim_ids valid at epoch 1, abandons nothing, reopens cleanly');

  // ---- a matching retry observes activity without moving the grant's original deadline
  {
    const s=open('retry');
    s.submit(payload('req_retry'),{mode:'none'},null,'owner');
    const first=s.claim('req_retry','dot','subject_a',6,null,'dot',null,1000);
    assert.equal(first.epoch,1);assert.equal(first.duplicate,false);
    const original=s.db.prepare('SELECT lease_ms,last_claim_activity_at,lease_deadline_at FROM claims WHERE request_id=?').get('req_retry');
    now+=500;
    const again=s.claim('req_retry','dot','subject_a',6,null,'dot',null,100);
    assert.equal(again.claim_id,first.claim_id);assert.equal(again.duplicate,true);assert.equal(again.epoch,1);
    const retried=s.db.prepare('SELECT lease_ms,last_claim_activity_at,lease_deadline_at FROM claims WHERE request_id=?').get('req_retry');
    assert.equal(retried.lease_ms,original.lease_ms,'retry changed the stored duration');assert.equal(retried.last_claim_activity_at,new Date(now).toISOString(),'exact retry did not refresh activity');
    assert.equal(retried.lease_deadline_at,original.lease_deadline_at,'exact retry renewed the lease');
    now+=499;
    const beforeRival=JSON.stringify(retried);
    assert.throws(()=>s.claim('req_retry','rival','subject_a',6,null,'dot',null,100),/claim_busy|already claimed by another claimant/,'rival took the longer grant early');
    assert.equal(JSON.stringify(s.db.prepare('SELECT lease_ms,last_claim_activity_at,lease_deadline_at FROM claims WHERE request_id=?').get('req_retry')),beforeRival,'failed shorter claim changed the old duration or deadline');
    now+=1;
    const late=s.claim('req_retry','rival','subject_a',6,null,'dot',null,2000);
    assert.notEqual(late.claim_id,first.claim_id,'a retry after the deadline is not a renewal: it starts a new epoch');assert.equal(late.duplicate,false);assert.equal(late.epoch,2);
    assert.equal(s.db.prepare('SELECT lease_ms FROM claims WHERE request_id=?').get('req_retry').lease_ms,2000,'new epoch did not store its requested duration');
    assert.throws(()=>s.progress('req_retry',first.claim_id,'old','subject_a'),/claim_superseded/,'the expired claim_id is fenced');
    assert.throws(()=>s.claim('req_retry','dot','subject_b',6),/^Error: already claimed by another claimant$/,'subject remains part of claim identity');
    s.db.close();
  }
  pass('matching retry retains its duration; a shorter rival cannot change or take the live grant');

  // An ordinary holder mix-up is a typed diagnostic, not a new authority.
  {
    const s=open('mismatch');
    try {
      const target='req_new_work', previous='req_finished_work';
      // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the job claimed first is submitted first.
      for(const id of [previous,target]) s.submit(payload(id),{mode:'none'},null,'owner');
      const old=s.claim(previous,'fixture-holder','subject_a',6);
      s.finish(previous,old.claim_id,'completed','done','done','subject_a');
      const live=s.claim(target,'fixture-holder','subject_a',6);
      const claimBefore=row(s,target);
      const journal=()=>s.db.prepare('SELECT COUNT(*) AS n FROM lifecycle_events WHERE request_id=?').get(target).n;
      const beforeEvents=journal();
      now+=MIN;
      const mismatch=e=>{
        const body=JSON.parse(e.message);
        return body.error==='claim_mismatch'&&body.request_id===target&&body.message.includes('call get')&&
          !e.message.includes(live.claim_id)&&!e.message.includes(old.claim_id);
      };
      assert.throws(()=>s.progress(target,old.claim_id,'fixture note','subject_a'),mismatch);
      assert.throws(()=>s.finish(target,old.claim_id,'completed','done','done','subject_a'),mismatch);
      assert.throws(()=>s.progress(target,'claim_fixture_unknown','fixture note','subject_a'),/^Error: invalid claim$/);
      assert.equal(JSON.parse(s.refuseClaim(target,old.claim_id,'subject_a','dot').message).error,'claim_mismatch');
      assert.throws(()=>s.progress(target,old.claim_id,'fixture note','subject_b'),/^Error: invalid claim$/);
      assert.deepEqual(row(s,target),claimBefore,'no lease, activity or holder change');
      assert.equal(journal(),beforeEvents,'a refusal never changes the journal');
      now+=LEASE+1;
      assert.equal(s.refuseClaim(target,old.claim_id,'subject_a','dot').message,'invalid claim',
        'a stale cross-job claim is not disclosed after the target lease expires');
    } finally {s.db.close();}
  }

  // ---- resume: same subject, new claim_id, next epoch; the old claim_id is fenced for progress/finish/touch
  {
    const s=open('resume');
    s.submit(payload('req_resume'),{mode:'none'},null,'owner');
    const c1=s.claim('req_resume','dot','subject_a',6);
    assert.throws(()=>s.resume('req_resume','subject_b'),/no active claim for this subject/);
    const before=row(s,'req_resume');
    assert.equal(before.claim_id,c1.claim_id,'failed resume changed the claim');
    now+=5*MIN;
    assert.throws(()=>s.resume('req_resume','subject_a'),/prior lease has not expired/,'explicit resume cannot fence a live lease');
    assert.equal(row(s,'req_resume').claim_id,c1.claim_id,'early resume changed the claim');
    now+=LEASE-5*MIN; // exact lease deadline
    const r=s.resume('req_resume','subject_a');
    assert.notEqual(r.claim_id,c1.claim_id);assert.equal(r.epoch,2);assert.equal(r.previous_epoch,1);
    assert.equal(row(s,'req_resume').epoch,2);assert.equal(row(s,'req_resume').claimed_at,new Date(now).toISOString(),'a resumed claim starts a new epoch at the resume time');
    assert.equal(row(s,'req_resume').claimant,before.claimant);assert.equal(row(s,'req_resume').subject,before.subject);
    assert.throws(()=>s.progress('req_resume',c1.claim_id,'stale','subject_a'),/claim_superseded/);
    assert.throws(()=>s.finish('req_resume',c1.claim_id,'completed','stale','stale','subject_a'),/claim_superseded/);
    assert.throws(()=>s.assertClaim('req_resume',c1.claim_id,'subject_a'),/claim_superseded/);
    const lease=activity(s,'req_resume');
    now+=MIN;s.touchClaim('req_resume',c1.claim_id,'subject_a');
    assert.equal(activity(s,'req_resume'),lease,'stale claim_id extended the lease after resume');
    assert.equal(s.claim('req_resume','dot','subject_a',6).claim_id,r.claim_id,'claim retry after resume must return the current claim_id');
    assert.equal(s.progress('req_resume',r.claim_id,'working','subject_a').recorded,true);
    assert.equal(s.finish('req_resume',r.claim_id,'completed','done','done','subject_a').duplicate,false);
    assert.throws(()=>s.resume('req_resume','subject_a'),/assignment finished/);
    s.db.close();
  }
  pass('resume issues a new claim_id and epoch; stale holder rejected for progress/finish/touch');

  // ---- resume starts every field of the new epoch fresh, as a claim() re-grant does
  {
    const s=open('resume-fresh');
    s.submit(payload('req_fresh'),{mode:'none'},null,'owner');
    const c1=s.claim('req_fresh','dot','subject_a',6,null,'dot','acq_old',30*MIN);
    now+=MIN;s.progress('req_fresh',c1.claim_id,'working','subject_a');
    assert.equal(s.recordSuccessfulClaimWork('req_fresh',c1.claim_id,'subject_a','dot'),true);
    s.recordToolActivity('req_fresh','subject_a','dot','read_file',{workspace:true});
    s.recordToolActivity('req_fresh','subject_a','dot','run_tests',{error:'boom'});
    const old=row(s,'req_fresh');
    assert.ok(old.last_progress_at&&old.last_successful_work_at&&old.tool_calls===2&&old.last_tool&&old.last_tool_at&&old.last_tool_error&&old.first_workspace_tool_at&&old.acquisition_id==='acq_old'&&old.lease_ms===30*MIN,'fixture must leave every old-epoch field set');
    now+=30*MIN; // the 30 minute lease has expired
    const r=s.resume('req_fresh','subject_a');
    const at=new Date(now).toISOString(), c=row(s,'req_fresh');
    assert.equal(r.epoch,2);assert.equal(c.epoch,2);
    assert.equal(c.claimed_at,at,'claimed_at');assert.equal(c.last_claim_activity_at,at,'last_claim_activity_at');
    assert.equal(c.last_progress_at,null,'last_progress_at');assert.equal(c.last_successful_work_at,null,'last_successful_work_at');assert.equal(c.tool_calls,0,'tool_calls');
    assert.equal(c.last_tool,null,'last_tool');assert.equal(c.last_tool_at,null,'last_tool_at');assert.equal(c.last_tool_error,null,'last_tool_error');
    assert.equal(c.first_workspace_tool_at,null,'first_workspace_tool_at');assert.equal(c.acquisition_id,'acq_old','acquisition_id kept so the holder can retry its claim exactly');
    assert.equal(c.lease_ms,30*MIN,'resume cannot ask for a lease, so the new epoch keeps the granted length');assert.equal(Date.parse(c.lease_deadline_at),now+30*MIN,'lease deadline restarts from the resume time');
    assert.equal(s.claim('req_fresh','dot','subject_a',6,null,'dot','acq_old').claim_id,r.claim_id,'the holder retrying with its acquisition gets the resumed claim');
    s.db.close();
  }
  pass('resume leaves no old-epoch counters, tool state, acquisition id or lease on the new epoch');

  // ---- a first-epoch holder get observes liveness but cannot renew; stale/foreign events cannot update either
  {
    const s=open('touch',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN+1}}});
    s.submit(payload('req_touch'),{mode:'none'},null,'owner');
    const c=s.claim('req_touch','dot','subject_a',6),lease=activity(s,'req_touch'),deadline=row(s,'req_touch').lease_deadline_at;
    now+=10*MIN;
    s.touchClaim('req_touch','claim_00000000-0000-0000-0000-000000000000','subject_a');
    s.touchClaim('req_touch',c.claim_id,'subject_b');
    s.markNotesSeen('req_touch','subject_a');
    assert.equal(activity(s,'req_touch'),lease,'an unfenced note read or foreign touch extended the lease');
    assert.equal(s.markNotesSeenByHolder('req_touch','subject_b'),false);
    assert.equal(activity(s,'req_touch'),lease);
    assert.equal(s.markNotesSeenByHolder('req_touch','subject_a'),true);
    assert.equal(activity(s,'req_touch'),new Date(now).toISOString(),'first holder get did not record liveness');
    assert.equal(row(s,'req_touch').lease_deadline_at,deadline,'get renewed the lease');
    now+=MIN; // past the work-only interval with no work call: a bare touch no longer records liveness or renews
    s.touchClaim('req_touch',c.claim_id,'subject_a');
    assert.equal(activity(s,'req_touch'),new Date(now-MIN).toISOString(),'holder touch after work-silence recorded liveness');
    assert.equal(row(s,'req_touch').lease_deadline_at,deadline,'touch renewed the lease');
    s.db.close();
  }
  pass('a first-epoch holder get records liveness without renewal; foreign and unfenced reads record neither');

  {
    const id='req_two_clocks', s=open('two-clocks');
    s.submit(payload(id),{mode:'none'},null,'owner');
    const began=now;
    const grant=s.claim(id,'fixture','subject_a',6,null,'dot','timed',MIN,null,null,null,2*MIN);
    assert.equal(Date.parse(row(s,id).lease_deadline_at),began+MIN);
    now=began+MIN-1;
    assert.equal(s.recordSuccessfulClaimWork(id,grant.claim_id,'subject_a','dot'),true);
    assert.equal(Date.parse(row(s,id).lease_deadline_at),began+2*MIN-1);
    now=began+MIN+1;
    s.progress(id,grant.claim_id,'working after a successful read','subject_a');
    assert.equal(Date.parse(row(s,id).lease_deadline_at),began+2*MIN);
    s.db.close();
    const reopened=open('two-clocks');
    now=began+2*MIN;
    assert.throws(()=>reopened.assertClaim(id,grant.claim_id,'subject_a'),/expired/i);
    reopened.touchClaim(id,grant.claim_id,'subject_a');
    assert.equal(Date.parse(row(reopened,id).lease_deadline_at),began+2*MIN);
    reopened.db.close();
  }
  pass('successful work and recent-work progress renew only until the original run ceiling');

  {
    const id='req_progress_only',silentId='req_progress_silent',s=open('progress-only',{
      limits:{...limits,workerClaimLeaseMs:{dot:MIN}},
    });
    try {
      for(const request of [id,silentId])s.submit(payload(request),{mode:'none'},null,'owner');
      const began=now,grant=s.claim(id,'fixture','subject_a',6,null,'dot','progress-only',LEASE,null,null,null,3*MIN);
      s.claim(silentId,'fixture','subject_a',6);
      const deadline=()=>Date.parse(row(s,id).lease_deadline_at);
      const progress=(note,claimId=grant.claim_id)=>s.progress(id,claimId,note,'subject_a');
      now=began+20*1000;
      s.markNotesSeenByHolder(id,'subject_a');
      s.claim(id,'fixture','subject_a',6,null,'dot','progress-only',LEASE,null,null,null,3*MIN);
      progress('   ');
      progress('dispatched_at=fixture-telemetry');
      assert.equal(deadline(),began+MIN,'read, exact claim retry, blank and dispatch telemetry are not substantive');
      now=began+50*1000;
      assert.equal(progress('Reviewed the request handling change.').recorded,true);
      assert.equal(row(s,id).last_progress_at,new Date(now).toISOString());
      assert.equal(row(s,id).last_successful_work_at,null,'no workspace operation was recorded');
      assert.equal(deadline(),now+MIN,'text progress moves the worker-specific idle lease');
      const extended=deadline();
      now=began+65*1000;
      progress('Reviewed the request handling change.');
      assert.equal(deadline(),extended,'an exact repeated progress note is not fresh work');
      assert.deepEqual(s.sweepStaleLeases(),[silentId],'silence still expires at the original worker deadline');
      now=began+105*1000;
      progress('Checked the read-side behavior.');
      now=began+160*1000;
      progress('Wrote the comparison.');
      assert.equal(deadline(),began+3*MIN,'the original absolute run limit still wins');
      now=began+3*MIN;
      assert.deepEqual(s.sweepStaleLeases(),[id]);
      /* // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the swept silent job requeued ahead of this one (new tail sequence), so cancel it; this test is about the epoch, not the queue. */
      s.cancel(silentId);
      const next=s.claim(id,'next','subject_a',6);
      assert.equal(next.epoch,grant.epoch+1);
      const nextDeadline=deadline();
      assert.throws(()=>progress('Late progress from the old grant'),/claim_superseded/);
      assert.equal(deadline(),nextDeadline,'an old epoch cannot renew another holder');
      assert.equal(row(s,id).last_progress_at,null,'the new epoch still has no progress');
    } finally {s.db.close();}
  }
  pass('ordinary text-only progress renews the worker lease; empty/replayed/stale notes and silence do not');

  // ---- expired-lease takeover by another claimant: refused before expiry, fences the old holder after
  {
    const s=open('takeover',{capacity:1,limits:{...limits,workerClaimSilenceMs:{dot:LEASE}}}); // lease-expiry takeover case, not work-silence
    s.submit(payload('req_take'),{mode:'none'},null,'owner');
    const c1=s.claim('req_take','dot','subject_a',1);
    now+=LEASE-1;
    assert.throws(()=>s.claim('req_take','rival','subject_b',1),/^Error: already claimed by another claimant$/);
    assert.equal(row(s,'req_take').claim_id,c1.claim_id);assert.equal(row(s,'req_take').epoch,1);
    assert.equal(s.claims()[0].expired,false);
    assert.equal(s.status().stale_claims.count,1,'idle warning precedes lease expiry without enabling takeover');
    now+=1;
    assert.equal(s.claims()[0].expired,true);assert.equal(s.status().stale_claims.count,1);
    assert.equal(status(s,'req_take'),'claimed','lease expiry alone changed the assignment');
    s.db.prepare('INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at) VALUES(?,?,?,?,?,?,?)').run('check_unverified','req_take',c1.claim_id,'default','d'.repeat(64),'completed',s.stamp());
    assert.throws(()=>s.claim('req_take','rival','subject_b',1),/claim_effects_unverified/,'expired host work without a verified stop blocks regrant');
    s.db.prepare("UPDATE check_jobs SET stop_verified=1 WHERE id='check_unverified'").run();
    const t=s.claim('req_take','rival','subject_b',1); // capacity 1: the request being taken over does not count against it
    assert.equal(t.epoch,2);assert.equal(t.duplicate,false);assert.notEqual(t.claim_id,c1.claim_id);
    const r=row(s,'req_take');
    assert.deepEqual([r.claimant,r.subject,r.state,r.epoch,r.abandoned_at,r.claimed_at],['rival','subject_b','active',2,null,new Date(now).toISOString()]);
    assert.equal(s.status().stale_claims.count,0);
    assert.throws(()=>s.progress('req_take',c1.claim_id,'stale','subject_a'),/^Error: invalid claim$/);
    assert.throws(()=>s.finish('req_take',c1.claim_id,'completed','stale','stale','subject_a'),/^Error: invalid claim$/);
    const lease=activity(s,'req_take');
    now+=MIN;s.touchClaim('req_take',c1.claim_id,'subject_a');
    assert.equal(activity(s,'req_take'),lease,'stale holder extended the new holder lease');
    assert.throws(()=>s.claim('req_take','dot','subject_a',1),/already claimed by another claimant/,'old holder took the claim back inside the new lease');
    assert.equal(s.progress('req_take',t.claim_id,'mine now','subject_b').recorded,true);
    s.db.close();
  }
  pass('takeover refused before lease expiry; after expiry it bumps the epoch and fences the old holder');

  // ---- takeover and abandon refused while a delivery is uncertain or sending, with no state change
  for(const state of ['uncertain','sending']) {
    const s=open(`uncertain-${state}`);
    s.subscribe('sub_a','http://127.0.0.1/hook','whsec_test',new Date(now+48*3600000).toISOString());
    const id=`req_${state}`;
    s.submit(payload(id),'thread_fake','env_fake','owner');
    s.db.prepare("UPDATE notifications SET state='delivered' WHERE request_id=?").run(id);
    const c=s.claim(id,'dot','subject_a',6);
    s.db.prepare('INSERT INTO notifications(id,kind,request_id,state,created_at) VALUES(?,?,?,?,?)').run(`evt_${state}`,'blocker',id,state,s.stamp());
    now+=2*LEASE;
    const snapshot=()=>JSON.stringify({claim:row(s,id),status:status(s,id),notifications:s.db.prepare('SELECT id,state FROM notifications WHERE request_id=? ORDER BY rowid').all(id)});
    const before=snapshot();
    assert.equal(s.claims()[0].uncertain_deliveries,1);
    assert.throws(()=>s.claim(id,'rival','subject_b',6),/^Error: uncertain_delivery: reconcile first$/);
    assert.throws(()=>s.abandon(id,{actor:'operator',reason:'test'}),/^Error: uncertain_delivery: reconcile first$/);
    assert.equal(snapshot(),before,`refused ${state} takeover or abandon changed state`);
    assert.throws(()=>s.progress(id,c.claim_id,'holder past its deadline','subject_a'),/lease_expired/,'the holder lost authority at the deadline although takeover waits for reconcile');
    assert.equal(snapshot(),before,`refused ${state} progress changed state`);
    s.db.prepare("UPDATE notifications SET state='delivered' WHERE id=?").run(`evt_${state}`);
    now+=2*LEASE;
    assert.equal(s.claim(id,'rival','subject_b',6).epoch,2,'takeover after reconcile');
    s.db.close();
  }
  pass('takeover and abandon refused while a delivery is uncertain or sending; nothing changes');

  // ---- review fixes: resume, claim after abandon, re-announce and subscribe all wait for an uncertain delivery; webhook events do not count
  for(const state of ['uncertain','sending']) {
    const s=open(`review-${state}`);
    s.subscribe('sub_a','http://127.0.0.1/hook','whsec_test',new Date(now+48*3600000).toISOString());
    const id=`req_review_${state}`;
    s.submit(payload(id),'thread_fake','env_fake','owner');
    s.db.prepare("UPDATE notifications SET state='delivered' WHERE request_id=?").run(id);
    // A webhook availability event in flight is not an owner delivery.
    s.db.prepare('INSERT INTO notifications(id,kind,request_id,subscription_id,state,created_at) VALUES(?,?,?,?,?,?)').run(`evt_hook_${state}`,'event',id,'sub_a','sending',s.stamp());
    const c=s.claim(id,'dot','subject_a',6);
    now+=LEASE; // reach expiry so delivery uncertainty is the remaining regrant blocker
    assert.equal(s.claims()[0].uncertain_deliveries,0,'webhook event counted as an owner delivery');
    s.db.prepare("UPDATE notifications SET state='delivered' WHERE id=?").run(`evt_hook_${state}`);
    s.db.prepare('INSERT INTO notifications(id,kind,request_id,state,created_at) VALUES(?,?,?,?,?)').run(`evt_blk_${state}`,'blocker',id,'pending',s.stamp());
    // Resume is a new epoch too.
    s.db.prepare("UPDATE notifications SET state=? WHERE id=?").run(state,`evt_blk_${state}`);
    const before=JSON.stringify(row(s,id));
    assert.throws(()=>s.resume(id,'subject_a'),/^Error: uncertain_delivery: reconcile first$/);
    assert.equal(JSON.stringify(row(s,id)),before,'refused resume changed the claim');
    // Abandon while the blocker is still pending, then the blocker starts sending: no new epoch, no re-announce.
    s.db.prepare("UPDATE notifications SET state='pending' WHERE id=?").run(`evt_blk_${state}`);
    assert.equal(s.abandon(id,{actor:'operator',reason:'test'}).status,'queued');
    s.db.prepare("UPDATE notifications SET state='delivered' WHERE request_id=? AND kind='event'").run(id);
    s.db.prepare("UPDATE notifications SET state=? WHERE id=?").run(state,`evt_blk_${state}`);
    assert.throws(()=>s.claim(id,'rival','subject_b',6),/^Error: uncertain_delivery: reconcile first$/);
    assert.equal(status(s,id),'queued');
    const events=()=>s.db.prepare("SELECT count(*) n FROM notifications WHERE request_id=? AND kind='event'").get(id).n;
    const n=events();
    now+=24*3600000;s.recordWorkerCall('subject_a','list_pending');
    s.reannounceQueued(limits);
    s.subscribe('sub_b','http://127.0.0.1/hook2','whsec_test2',new Date(now+48*3600000).toISOString());
    assert.equal(events(),n,'request with an uncertain delivery was re-announced');
    s.db.prepare("UPDATE notifications SET state='delivered' WHERE id=?").run(`evt_blk_${state}`);
    assert.equal(s.claim(id,'rival','subject_b',6).epoch,2,'claim after reconcile');
    assert.notEqual(row(s,id).claim_id,c.claim_id);
    s.db.close();
  }
  pass('resume, claim after abandon, re-announce and subscribe wait for an uncertain or sending owner delivery; webhook events do not block');

  // ---- abandon: requeue, re-announce, fence the old claim_id; claim after abandon bumps the epoch
  {
    const s=open('abandon');
    s.subscribe('sub_a','http://127.0.0.1/hook','whsec_test',new Date(now+48*3600000).toISOString());
    s.submit(payload('req_ab'),'thread_fake','env_fake','owner');
    s.db.prepare("UPDATE notifications SET state='delivered' WHERE request_id='req_ab'").run();
    const events=()=>s.db.prepare("SELECT count(*) n FROM notifications WHERE kind='event' AND request_id='req_ab' AND state='pending'").get().n;
    assert.throws(()=>s.abandon('req_ab'),/no active claim/);
    const c1=s.claim('req_ab','dot','subject_a',6);
    assert.equal(events(),0);
    const abandonedAt=new Date(now).toISOString();
    const result=s.abandon('req_ab',{actor:'operator',reason:'worker lost'});
    assert.throws(()=>s.claim('req_ab','dot','subject_a',6),/prior lease has not expired/,'abandon revokes authority but cannot permit early regrant');
    now+=LEASE; // fake clock to exact expiry; no real TTL wait
    assert.equal(result.status,'queued');assert.deepEqual([result.abandoned.claim_id,result.abandoned.epoch,result.abandoned.reason,result.abandoned.actor],[c1.claim_id,1,'worker lost','operator']);
    assert.equal(status(s,'req_ab'),'queued');
    const r=row(s,'req_ab');
    assert.deepEqual([r.state,r.abandon_reason,r.abandoned_at],['abandoned','worker lost',abandonedAt]);
    assert.equal(events(),1,'abandon did not queue an availability event');
    assert.ok(s.listPending().some(x=>x.request_id==='req_ab'),'abandoned assignment missing from list_pending');
    assert.deepEqual(s.claims(),[],'abandoned claim listed as active');
    assert.equal(s.attention('subject_a').length,0);
    assert.throws(()=>s.progress('req_ab',c1.claim_id,'stale','subject_a'),/^Error: invalid claim$/);
    assert.throws(()=>s.finish('req_ab',c1.claim_id,'completed','stale','stale','subject_a'),/^Error: invalid claim$/);
    assert.throws(()=>s.resume('req_ab','subject_a'),/no active claim for this subject/);
    assert.throws(()=>s.abandon('req_ab'),/no active claim/);
    const c2=s.claim('req_ab','dot','subject_a',6);
    assert.equal(c2.epoch,2);assert.equal(c2.duplicate,false);assert.notEqual(c2.claim_id,c1.claim_id);
    assert.equal(row(s,'req_ab').state,'active');assert.equal(row(s,'req_ab').abandon_reason,null);
    s.finish('req_ab',c2.claim_id,'completed','done','done','subject_a');
    assert.throws(()=>s.abandon('req_ab'),/assignment is terminal/);
    s.submit(payload('req_ab_cancel'),{mode:'none'},null,'owner');s.claim('req_ab_cancel','dot','subject_a',6);s.cancel('req_ab_cancel');
    assert.throws(()=>s.abandon('req_ab_cancel'),/assignment is terminal/);
    s.db.close();
  }
  pass('abandon requeues, queues an availability event and fences the old claim; claim after abandon is epoch 2');


  // A live supervisor is work of this exact epoch, not of an old claim on the same request.
  {
    const s=open('supervised-check',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN}}}), id='req_supervised_check';
    s.submit(payload(id),{mode:'none'},null,'owner');
    const c=s.claim(id,'dot','subject_a',6);
    assert.equal(s.recordSuccessfulClaimWork(id,c.claim_id,'subject_a','dot'),true);
    const check=s.db.prepare('INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_evidence) VALUES(?,?,?,?,?,?,?,?)');
    check.run('check_supervised',id,c.claim_id,'default','d'.repeat(64),'running',s.stamp(),JSON.stringify({host:{verified:false,reason:'admitted'},admitted_at:s.stamp(),timeout_ms:2*LEASE}));
    now+=LEASE+1;
    assert.equal(s.leaseExpired(row(s,id)),false,'a supervised check survives both silence and renewable deadline');
    assert.equal(s.recordSuccessfulClaimWork(id,c.claim_id,'subject_a','dot'),true,'record check work before closing its live receipt');
    s.db.prepare("UPDATE check_jobs SET status='completed',stop_verified=1,finished_at=? WHERE id=?").run(s.stamp(),'check_supervised');
    now+=10*MIN-1;
    assert.equal(s.leaseExpired(row(s,id)),false,'the fresh work interval still runs after check completion');
    now+=2;
    assert.equal(s.leaseExpired(row(s,id)),true,'finished checks do not renew an otherwise silent claim');
    s.db.close();
  }
  pass('a supervised host check keeps its exact claim alive only while it works');

  // ---- rebind: workspace and uploads follow resume, takeover and claim-after-abandon; check evidence keeps its claim_id
  {
    const s=open('rebind');
    s.submit(payload('req_bind'),{mode:'none'},null,'owner');
    const c1=s.claim('req_bind','dot','subject_a',6),at=s.stamp();
    s.db.prepare('INSERT INTO workspaces(request_id,claim_id,base_sha,path,created_at) VALUES(?,?,?,?,?)').run('req_bind',c1.claim_id,'a'.repeat(40),join(dir,'wt-bind'),at);
    const artifact=s.db.prepare('INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES(?,?,?,?,?,?,?,?,?)');
    artifact.run('art_upload_sealed','req_bind',c1.claim_id,'upload',join(dir,'a1'),3,'f'.repeat(64),1,at);
    artifact.run('art_upload_open','req_bind',c1.claim_id,'upload',join(dir,'a2'),1,null,0,at);
    artifact.run('art_check_output','req_bind',c1.claim_id,'check-output',join(dir,'a3'),5,'e'.repeat(64),1,at);
    s.db.prepare('INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at) VALUES(?,?,?,?,?,?,?)').run('check_1','req_bind',c1.claim_id,'default','d'.repeat(64),'completed',at);
    s.db.prepare('UPDATE check_jobs SET stop_verified=1 WHERE id=\'check_1\'').run();
    s.db.prepare('INSERT INTO check_runs(id,request_id,claim_id,check_id,exit_code,timed_out,output_artifact_id,output_sha256,duration_ms,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run('check_1','req_bind',c1.claim_id,'default',0,0,'art_check_output','e'.repeat(64),10,at);
    const bound=()=>({workspace:s.db.prepare('SELECT claim_id FROM workspaces WHERE request_id=?').get('req_bind').claim_id,
      artifacts:Object.fromEntries(s.db.prepare('SELECT id,claim_id FROM artifacts WHERE request_id=? ORDER BY id').all('req_bind').map(x=>[x.id,x.claim_id])),
      job:s.db.prepare('SELECT claim_id FROM check_jobs WHERE id=?').get('check_1').claim_id,run:s.db.prepare('SELECT claim_id FROM check_runs WHERE id=?').get('check_1').claim_id});
    const expect=current=>({workspace:current,artifacts:{art_check_output:c1.claim_id,art_upload_open:c1.claim_id,art_upload_sealed:current},job:c1.claim_id,run:c1.claim_id});
    now+=LEASE; // resume and inherited data are available only after expiry
    const c2=s.resume('req_bind','subject_a');
    assert.deepEqual(bound(),expect(c2.claim_id),'resume rebind');
    now+=LEASE;
    const c3=s.claim('req_bind','rival','subject_b',6);
    assert.deepEqual(bound(),expect(c3.claim_id),'takeover rebind');
    now+=LEASE;
    s.abandon('req_bind',{reason:'test'});
    const c4=s.claim('req_bind','third','subject_c',6);
    assert.equal(c4.epoch,4);
    assert.deepEqual(bound(),expect(c4.claim_id),'claim-after-abandon rebind');
    // finish accepts rebound sealed uploads and bridge-written check output, but not an unsealed upload or another request's artifact
    s.assertSealedArtifacts('req_bind',c4.claim_id,['art_upload_sealed','art_check_output']);
    assert.throws(()=>s.assertSealedArtifacts('req_bind',c4.claim_id,['art_upload_open']),/invalid sealed artifact/);
    assert.throws(()=>s.assertSealedArtifacts('req_bind',c1.claim_id,['art_upload_sealed']),/invalid sealed artifact/,'stale claim_id accepted for an upload');
    s.submit(payload('req_other'),{mode:'none'},null,'owner');
    assert.throws(()=>s.assertSealedArtifacts('req_other',c4.claim_id,['art_upload_sealed']),/invalid sealed artifact/);
    assert.equal(s.finish('req_bind',c4.claim_id,'completed','done','done','subject_c').duplicate,false);
    assert.equal(s.get('req_bind').claim.epoch,4);
    s.db.close();
  }
  pass('workspace and uploads rebind on every new claim_id; check evidence keeps its claim_id; finish accepts rebound sealed artifacts');

  // ---- the queued count in the lane hints leaves out the worker's own idle claim
  {
    process.env.DOT_BRIDGE_RESUME_IDLE_MS='1000';
    const s=open('queued-count');
    s.submit(payload('req_held'),{mode:'none'},null,'owner');
    s.claim('req_held','dot','subject_a',6);
    now+=2*LEASE; // the lease of the held claim has expired
    assert.ok(s.listPending('dot').some(x=>x.request_id==='req_held'&&x.resume===true),'idle claim missing from the listing');
    assert.equal(s.laneState('subject_a','dot').queued,0,'an idle claim the worker holds counted as queued work');
    s.submit(payload('req_wait'),{mode:'none'},null,'owner');
    assert.equal(s.laneState('subject_a','dot').queued,1,'queued assignment not counted');
    s.db.close();
    process.env.DOT_BRIDGE_RESUME_IDLE_MS='0';
  }
  pass('queued count excludes the worker\'s own idle claim');

  // ---- work-renewed lease (a): work, then only reads/heartbeats, loses the slot after the short interval
  {
    const id='req_work_renewed_a',s=open('work-renewed-a',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN}}});
    s.submit(payload(id),{mode:'none'},null,'owner');
    const began=now,grant=s.claim(id,'fixture','subject_a',6,null,'dot',null,LEASE);
    assert.equal(s.recordSuccessfulClaimWork(id,grant.claim_id,'subject_a','dot'),true);
    now=began+5*MIN; // reads/heartbeats only: no work call
    s.touchClaim(id,grant.claim_id,'subject_a');
    s.markNotesSeenByHolder(id,'subject_a');
    s.progress(id,grant.claim_id,'   ','subject_a');
    now=began+11*MIN; // past the short work interval, far inside the 60min lease
    assert.deepEqual(s.sweepStaleLeases(),[id],'reads/heartbeats renewed a work-only lease');
    assert.equal(status(s,id),'queued','no-outside-effect job was not freed');
    assert.equal(s.db.prepare('SELECT resolution FROM stop_unproved_holds WHERE request_id=? AND claim_id=?').get(id,grant.claim_id)?.resolution,'epoch_fenced_no_outside_effect');
    s.db.close();
  }
  pass('work-renewed lease (a): reads/heartbeats do not renew; fenced no-outside-effect job frees');

  // ---- work-renewed lease (b): same silence, but an outside-effect grant stays held_stop_unproved
  {
    const id='req_work_renewed_b',s=open('work-renewed-b',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN}}});
    s.submit(payload(id),{mode:'none'},null,'owner');
    const began=now,grant=s.claim(id,'fixture','subject_a',6,null,'dot',null,LEASE);
    assert.equal(s.recordSuccessfulClaimWork(id,grant.claim_id,'subject_a','dot'),true);
    // Effect-capable authority (push credential) was disclosed to this epoch: the Store's exposure mark.
    s.db.prepare('UPDATE claims SET effect_exposed_at=?,effect_exposed_basis=? WHERE request_id=? AND claim_id=?')
      .run(new Date(began).toISOString(),JSON.stringify({edge:'push_credential',tools:['push']}),id,grant.claim_id);
    now=began+5*MIN;
    s.touchClaim(id,grant.claim_id,'subject_a');
    now=began+11*MIN; // past the short work interval, far inside the 60min lease
    s.sweepStaleLeases();
    assert.notEqual(status(s,id),'queued','outside-effect job was freed without stop proof');
    assert.equal(s.db.prepare('SELECT resolution FROM stop_unproved_holds WHERE request_id=? AND claim_id=?').get(id,grant.claim_id)?.resolution??null,null,'outside-effect hold resolved without stop proof');
    s.db.close();
  }
  pass('work-renewed lease (b): outside-effect job stays held_stop_unproved, nothing freed');

  // ---- work-renewed lease (c): work calls every few minutes keep the lease
  {
    const id='req_work_renewed_c',s=open('work-renewed-c',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN}}});
    s.submit(payload(id),{mode:'none'},null,'owner');
    const began=now,grant=s.claim(id,'fixture','subject_a',6,null,'dot',null,LEASE);
    for(let i=0;i<5;i++){
      now=began+i*5*MIN;
      assert.equal(s.recordSuccessfulClaimWork(id,grant.claim_id,'subject_a','dot'),true);
      s.touchClaim(id,grant.claim_id,'subject_a'); // reads between work calls neither renew nor break it
      assert.deepEqual(s.sweepStaleLeases(),[],'periodic work did not keep the lease');
    }
    now=began+29*MIN; // 9min after last work: still inside the short interval
    assert.deepEqual(s.sweepStaleLeases(),[],'lease lapsed inside the work interval');
    assert.equal(status(s,id),'claimed');
    s.db.close();
  }
  pass('work-renewed lease (c): periodic work calls keep the lease');

  // ---- work-renewed lease: changed substantive progress renews; repeated/blank progress does not
  {
    const id='req_work_renewed_progress',s=open('work-renewed-progress',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN}}});
    s.submit(payload(id),{mode:'none'},null,'owner');
    const began=now,grant=s.claim(id,'fixture','subject_a',6,null,'dot',null,LEASE);
    now=began+5*MIN;
    s.progress(id,grant.claim_id,'implemented the parser and ran its tests','subject_a');
    now=began+9*MIN; // repeated and blank notes are not work
    s.progress(id,grant.claim_id,'implemented the parser and ran its tests','subject_a');
    s.progress(id,grant.claim_id,'   ','subject_a');
    now=began+14*MIN; // 9min after the substantive note: still inside the interval
    assert.deepEqual(s.sweepStaleLeases(),[],'changed substantive progress did not renew the lease');
    now=began+16*MIN; // 11min after it; the +9min repeats must not have renewed
    assert.deepEqual(s.sweepStaleLeases(),[id],'repeated/blank progress renewed a work-only lease');
    s.db.close();
  }
  pass('work-renewed lease: changed substantive progress renews; repeated/blank does not');

  // ---- work-renewed lease (d): declared expected_end exempts silence until declared time (capped); invalid ISO refused
  {
    const id='req_work_renewed_d',s=open('work-renewed-d',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN}}});
    s.submit(payload(id),{mode:'none'},null,'owner');
    const began=now,grant=s.claim(id,'fixture','subject_a',6,null,'dot',null,LEASE);
    assert.equal(s.recordSuccessfulClaimWork(id,grant.claim_id,'subject_a','dot'),true);
    const declared=new Date(began+20*MIN).toISOString();
    s.progress(id,grant.claim_id,'declaring a long silent run','subject_a',false,'dot',undefined,{expected_end:declared});
    assert.equal(row(s,id).declared_expected_end_at,declared,'declared expected_end not recorded');
    now=began+14*MIN;assert.deepEqual(s.sweepStaleLeases(),[],'declared run swept at +14min');
    now=began+19*MIN;assert.deepEqual(s.sweepStaleLeases(),[],'declared run swept at +19min');
    now=began+21*MIN;assert.deepEqual(s.sweepStaleLeases(),[id],'declared run not swept after declared end + silence');
    s.db.close();
  }
  {
    const id='req_work_renewed_d_cap',s=open('work-renewed-d-cap',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN}}});
    s.submit(payload(id),{mode:'none'},null,'owner');
    const began=now,grant=s.claim(id,'fixture','subject_a',6,null,'dot',null,LEASE,null,null,null,30*MIN);
    s.progress(id,grant.claim_id,'declaring beyond the cap','subject_a',false,'dot',undefined,{expected_end:new Date(began+120*MIN).toISOString()});
    assert.ok(Date.parse(row(s,id).declared_expected_end_at)<=began+30*MIN,'declared expected_end not capped to run limit');
    assert.throws(()=>s.progress(id,grant.claim_id,'bad declaration','subject_a',false,'dot',undefined,{expected_end:'not-a-date'}),'invalid expected_end accepted');
    s.db.close();
  }
  pass('work-renewed lease (d): declared expected_end exempts until declared time, is capped, invalid ISO refused');


  // ---- R-19 review fixes: epoch reset clears declaration; blank/repeat cannot declare; lease cap
  {
    const id='req_r19_epoch_reset',s=open('r19-epoch-reset',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN}}});
    s.submit(payload(id),{mode:'none'},null,'owner');
    const began=now,grant=s.claim(id,'fixture','subject_a',6,null,'dot',null,LEASE);
    s.progress(id,grant.claim_id,'declaring long run','subject_a',false,'dot',undefined,{expected_end:new Date(began+120*MIN).toISOString()});
    assert.equal(Date.parse(row(s,id).declared_expected_end_at),began+LEASE,'expected_end not capped to claimed_at+lease_ms');
    s.progress(id,grant.claim_id,'   ','subject_a',false,'dot',undefined,{expected_end:new Date(began+30*MIN).toISOString()});
    s.progress(id,grant.claim_id,'declaring long run','subject_a',false,'dot',undefined,{expected_end:new Date(began+30*MIN).toISOString()});
    assert.equal(Date.parse(row(s,id).declared_expected_end_at),began+LEASE,'blank/repeated progress changed expected_end');
    now=began+61*MIN;
    s.abandon(id);
    const again=s.claim(id,'fixture2','subject_a',6,null,'dot',null,LEASE);
    assert.notEqual(again.claim_id,grant.claim_id);
    assert.equal(row(s,id).declared_expected_end_at,null,'new epoch inherited declared_expected_end_at');
    assert.equal(row(s,id).last_substantive_progress_at,null,'new epoch inherited last_substantive_progress_at');
    now=began+61*MIN+11*MIN;
    assert.deepEqual(s.sweepStaleLeases(),[id],'new epoch silence did not run from new claimed_at');
    s.db.close();
  }
  pass('R-19 P1-1/P2a: epoch reset clears declaration+progress; blank/repeat cannot declare; lease cap applies');

  // ---- R-19 P1-2: consuming an answer after a long wait earns one silence interval, no work stamp
  {
    const id='req_r19_consume',s=open('r19-consume',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN}}});
    s.submit(payload(id),{mode:'none'},null,'owner');
    const began=now,grant=s.claim(id,'fixture','subject_a',6,null,'dot',null,LEASE);
    s.db.prepare('INSERT INTO job_questions(request_id,question_id,claim_id,epoch,worker,subject,text,asked_at,answer,answered_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(id,'Q1',grant.claim_id,grant.epoch,'dot','subject_a','which?',new Date(began).toISOString(),'that',new Date(began+25*MIN).toISOString());
    now=began+30*MIN;
    s.consumeAnswer(id,grant.claim_id,'Q1','subject_a','dot');
    assert.equal(row(s,id).last_successful_work_at,null,'consume stamped last_successful_work_at');
    now=began+39*MIN;assert.deepEqual(s.sweepStaleLeases(),[],'consume did not earn one interval');
    now=began+41*MIN;assert.deepEqual(s.sweepStaleLeases(),[id],'consume interval did not lapse');
    s.db.close();
  }
  pass('R-19 P1-2: answer consume earns one interval without work stamp');

  // ---- R-19 P1-3: only admitted, in-timeout running checks supervise
  {
    const id='req_r19_check',s=open('r19-check',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN}}});
    s.submit(payload(id),{mode:'none'},null,'owner');
    const began=now,grant=s.claim(id,'fixture','subject_a',6,null,'dot',null,LEASE);
    const ins=(cid,started,ev)=>s.db.prepare('INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_evidence) VALUES(?,?,?,?,?,?,?,?)')
      .run(cid,id,grant.claim_id,'tests','d'.repeat(64),'running',new Date(started).toISOString(),JSON.stringify(ev));
    ins('chk_pending',began,{host:{verified:false,reason:'durable_host_admission_pending'},timeout_ms:20*MIN});
    now=began+11*MIN;
    assert.equal(s.hasSupervisedCheck(row(s,id)),false,'admission-pending check supervised');
    s.db.prepare('DELETE FROM check_jobs').run();
    ins('chk_admitted',began,{host:{verified:false,reason:'admitted'},admitted_at:new Date(began).toISOString(),timeout_ms:20*MIN});
    assert.equal(s.hasSupervisedCheck(row(s,id)),true,'admitted in-time check did not supervise');
    assert.deepEqual(s.sweepStaleLeases(),[],'admitted check did not hold silence');
    now=began+21*MIN;
    assert.equal(s.hasSupervisedCheck(row(s,id)),false,'stale check past timeout supervised');
    assert.deepEqual(s.sweepStaleLeases(),[id],'stale check kept the slot');
    s.db.close();
  }
  pass('R-19 P1-3: admission-pending and stale checks do not supervise; admitted in-time does');

  // ---- R-19 P2c restart: reopening after 20min down does not silence-expire at once
  {
    const id='req_r19_restart';let s=open('r19-restart',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN}}});
    s.submit(payload(id),{mode:'none'},null,'owner');
    const began=now,grant=s.claim(id,'fixture','subject_a',6,null,'dot',null,LEASE);
    assert.equal(s.recordSuccessfulClaimWork(id,grant.claim_id,'subject_a','dot'),true);
    s.db.close();
    now=began+20*MIN;s=open('r19-restart',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN}}});
    assert.deepEqual(s.sweepStaleLeases(),[],'restart silence-expired the claim at once');
    now=began+81*MIN;assert.deepEqual(s.sweepStaleLeases(),[id],'restart grace did not lapse after one interval');
    s.db.close();
  }
  pass('R-19 P2c: bridge restart earns one interval from store start');


  // ---- R-19b/c/d lease holes
  {
    // 1: trivially-differing alternating notes are heartbeat, not changed substantive progress
    const id='req_r19b_trivial',s=open('r19b-trivial',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN}}});
    s.submit(payload(id),{mode:'none'},null,'owner');
    const began=now,grant=s.claim(id,'fixture','subject_a',6,null,'dot',null,LEASE);
    now=began+5*MIN; s.progress(id,grant.claim_id,'working','subject_a');
    now=began+9*MIN; s.progress(id,grant.claim_id,'working.','subject_a');
    s.progress(id,grant.claim_id,'Working!','subject_a');
    s.progress(id,grant.claim_id,'still working','subject_a');
    s.progress(id,grant.claim_id,'working','subject_a');
    now=began+20*MIN;
    assert.deepEqual(s.sweepStaleLeases(),[id],'trivial alternating notes renewed a work-only lease');
    s.db.close();
  }
  {
    // 3+6: supervised window runs from host admission; no timeout_ms fails closed (no guessed 30min)
    const id='req_r19b_check_window',s=open('r19b-check-window',{limits:{...limits,workerClaimSilenceMs:{dot:10*MIN}}});
    s.submit(payload(id),{mode:'none'},null,'owner');
    const began=now,grant=s.claim(id,'fixture','subject_a',6,null,'dot',null,LEASE);
    const ins=(cid,started,ev)=>s.db.prepare('INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_evidence) VALUES(?,?,?,?,?,?,?,?)')
      .run(cid,id,grant.claim_id,'tests','d'.repeat(64),'running',new Date(started).toISOString(),JSON.stringify(ev));
    // Row created at began, admitted 15min later, 20min timeout: at +25 it is inside admission window, past creation window.
    ins('chk_late_admit',began,{host:{verified:false,reason:'admitted'},admitted_at:new Date(began+15*MIN).toISOString(),timeout_ms:20*MIN});
    now=began+25*MIN;
    assert.equal(s.hasSupervisedCheck(row(s,id)),true,'supervised window did not start at host admission');
    now=began+36*MIN;
    assert.equal(s.hasSupervisedCheck(row(s,id)),false,'supervised window outlived admission+timeout');
    s.db.prepare('DELETE FROM check_jobs').run();
    ins('chk_no_timeout',began+30*MIN,{host:{verified:false,reason:'admitted'},admitted_at:new Date(began+30*MIN).toISOString()});
    now=began+36*MIN;
    assert.equal(s.hasSupervisedCheck(row(s,id)),false,'missing timeout_ms guessed a supervised window');
    s.db.close();
  }
  {
    // 4: a phase object with no verified flag counts unverified; admission facts do not
    const id='req_r19b_phase',s=open('r19b-phase');
    s.submit(payload(id),{mode:'none'},null,'owner');
    const grant=s.claim(id,'fixture','subject_a',6,null,'dot',null,LEASE);
    s.db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_evidence) VALUES('chk_phase',?,?,'tests','','completed',?,?)")
      .run(id,grant.claim_id,s.stamp(),JSON.stringify({admitted_at:s.stamp(),timeout_ms:60000}));
    s.recordSandboxStop('chk_phase','host',{verified:true,reason:'stopped'});
    assert.equal(s.db.prepare("SELECT stop_verified FROM check_jobs WHERE id='chk_phase'").get().stop_verified,1,'admission facts counted as a phase');
    s.recordSandboxStop('chk_phase','check',{reason:'no flag recorded'});
    assert.equal(s.db.prepare("SELECT stop_verified FROM check_jobs WHERE id='chk_phase'").get().stop_verified,0,'phase with no verified flag was ignored');
    s.db.close();
  }
  {
    // 5+7: invalid expected_end refused even on a blank note; cap follows the current (renewed) lease
    const id='req_r19b_expected',s=open('r19b-expected',{limits:{...limits,workerClaimSilenceMs:{dot:40*MIN}}});
    s.submit(payload(id),{mode:'none'},null,'owner');
    const began=now,grant=s.claim(id,'fixture','subject_a',6,null,'dot',null,LEASE);
    assert.throws(()=>s.progress(id,grant.claim_id,'   ','subject_a',false,'dot',undefined,{expected_end:'not-a-date'}),/expected_end/,'invalid expected_end on blank note silently ignored');
    now=began+30*MIN;
    s.progress(id,grant.claim_id,'halfway: parser done, tests next','subject_a'); // renews lease to began+90
    s.progress(id,grant.claim_id,'declaring the long test run','subject_a',false,'dot',undefined,{expected_end:new Date(began+180*MIN).toISOString()});
    assert.equal(Date.parse(row(s,id).declared_expected_end_at),began+90*MIN,'expected_end cap did not follow the renewed lease');
    s.db.close();
  }
  pass('R-19b/c/d: trivial notes, admission window, missing timeout/verified fail closed, expected_end refused/capped by current lease');

  console.log('PASS claim epoch test');
} catch(error) { console.error(`FAIL ${error.stack||error}`); process.exitCode=1; }
finally { rmSync(dir,{recursive:true,force:true}); }
