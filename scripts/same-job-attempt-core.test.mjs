import test from 'node:test';
import assert from 'node:assert/strict';
import {openAttemptLedger as open,planNextAttempt as move,assertCurrentAttemptGrant as assertGrant,fenceAttemptExpiry as fence} from '../src/same-job-attempt-core.mjs';
const A={worker:'a',relationship:'r',repoGrant:'repo-a',scope:'read',reader:'reader',execution:'worker',capabilities:'read-only'};
const B={...A,worker:'b',repoGrant:'repo-b'};
const seed={enabled:true,job:'fixture',revision:1,deadline:20,cap:2,routes:[A,B],firstRoute:A,
  publicReadOnly:true,ownerConsent:true,externalActions:false,attachments:false};
const plan={job:'fixture',revision:1,now:10,consent:true,route:B,available:true,generation:'g2',
  observation:{generation:'g2',ready:true,checkedAt:9,validThrough:10,route:B},
  retirement:{job:'fixture',number:1,kind:'durable_never_disclosed'}};
const grant={claim:'fixture-c',epoch:2,worker:'a'};
const running=()=>({...open(seed),attempts:[{number:1,route:A,stage:'running',disclosed:true,grant}]});
test('default off, public read-only opt-in and scope frozen',()=>{
  for(const x of [{enabled:false},{ownerConsent:false},{attachments:true},{externalActions:true},
    {routes:[A,{...B,relationship:'foreign'}]},{routes:[A,{...B,reader:'wider'}]}])
    assert.throws(()=>open({...seed,...x}),{code:'attempt_scope_not_approved'});
});
test('queued-only move with exact current eligible route, cap and consent',()=>{
  const prior=open(seed),result=move(prior,plan);
  assert.equal(result.revision,2);
  assert.deepEqual(result.attempts.map(a=>[a.number,a.stage]),[[1,'ended'],[2,'queued']]);
  assert.equal(result.attempts[1].grant,undefined);
  assert.equal(prior.attempts[0].stage,'queued');
  for(const x of [{consent:false},{revision:2},{available:false},{now:20},{generation:'old'},{route:{...B,capabilities:'wider'}}])
    assert.throws(()=>move(prior,{...plan,...x}),{code:'attempt_route_not_approved'});
  assert.throws(()=>move(open({...seed,pinned:'a'}),plan),{code:'attempt_route_not_approved'});
});
test('old epoch cannot expire or release current, expiry itself stays held',()=>{
  const s=running(),k={job:'fixture',attempt:1,grant,revision:1,now:10,currentAuthority:true};
  assert.doesNotThrow(()=>assertGrant(s,k));
  assert.throws(()=>fence(s,{...k,grant:{...grant,epoch:1},qualifiedSignal:'claim_work_silence'}),{code:'stale_attempt_authority'});
  assert.throws(()=>fence(s,{...k,qualifiedSignal:'notice'}),{code:'stale_attempt_authority'});
  const held=fence(s,{...k,qualifiedSignal:'lease_or_run_end'});
  assert.equal(held.attempts[0].stage,'held');
  assert.equal(held.attempts[0].grant.epoch,2);
  assert.throws(()=>assertGrant(held,{...k,revision:held.revision}),{code:'stale_attempt_authority'});
  assert.throws(()=>move(held,{...plan,revision:held.revision}),{code:'attempt_release_unproved'});
  const retirement={job:'fixture',number:1,kind:'accepted_release',basis:'verified_stop',grant};
  const next=move(held,{...plan,revision:held.revision,retirement});
  assert.equal(next.attempts[1].stage,'queued');
  assert.throws(()=>assertGrant(next,{...k,revision:next.revision}),{code:'stale_attempt_authority'});
});
test('disclosed offer without a grant still requires exact non-start evidence',()=>{
  const prior=open(seed);prior.attempts[0]={...prior.attempts[0],stage:'offered',disclosed:true,offer:'o2'};
  assert.throws(()=>move(prior,plan),{code:'attempt_release_unproved'});
  const retirement={job:'fixture',number:1,kind:'verified_non_start',offer:'o2'};
  assert.throws(()=>move(prior,{...plan,retirement:{...retirement,offer:'o1'}}),{code:'attempt_release_unproved'});
  assert.equal(move(prior,{...plan,retirement}).attempts[1].stage,'queued');
});

import {DatabaseSync} from 'node:sqlite';
import {moveAttemptInTransaction} from '../src/same-job-attempt-core.mjs';
test('writer CAS preserves original on denial and rejects delayed planning replay',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE same_job_attempt_ledgers(job TEXT PRIMARY KEY,revision INTEGER,body TEXT)');
  db.prepare('INSERT INTO same_job_attempt_ledgers VALUES(?,?,?)').run(seed.job,seed.revision,JSON.stringify(open(seed)));
  const moveNow=readFacts=>moveAttemptInTransaction(db,{job:seed.job,expectedRevision:seed.revision,readFacts});
  assert.throws(()=>moveNow(()=>plan),{code:'attempt_writer_required'});
  db.exec('BEGIN IMMEDIATE');
  assert.throws(()=>moveNow(()=>({...plan,consent:false})),{code:'attempt_route_not_approved'});
  assert.equal(db.prepare('SELECT revision FROM same_job_attempt_ledgers').get().revision,1);
  assert.equal(moveNow(()=>plan).attempts[1].stage,'queued');
  db.exec('COMMIT');
  db.exec('BEGIN IMMEDIATE');
  assert.throws(()=>moveNow(()=>plan),{code:'attempt_revision_changed'});
  db.exec('ROLLBACK');
  assert.equal(db.prepare('SELECT revision FROM same_job_attempt_ledgers').get().revision,2);
  db.close();
});
