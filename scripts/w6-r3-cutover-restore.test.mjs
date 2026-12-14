import assert from 'node:assert/strict';
import test from 'node:test';
import { createCutoverFixture, createCutoverJournal, doctorFixture, assessRestoreFixture, restoreActionFixture } from '../src/w6-cutover-journal.mjs';

const old={ owner:'owner-a',home:'home-a',lineage:'fixture-lineage',release:'old',generation:1,fragment:'owned-old' };
const plan={ owner:old.owner,home:old.home,lineage:old.lineage,expectedRelease:'old',expectedGeneration:1,
  expectedFragment:'owned-old',candidate:'candidate',replacementFragment:'owned-new',approvedDigest:'fixture-plan',
  approved:true,local:true,supervisor:'fixture-supported' };
const safe={ oldWriterFenced:true,releaseMatches:true,originMatches:true,noNewCommitObserved:true };
const refuse={status:'refused'};

test('CutoverRecoversOneWriterAtEachCrashCut',()=>{
  for(const evidenceKind of ['authority','result','revocation']) {
    const journal=createCutoverJournal(old);
    const get=()=>createCutoverFixture(old,{enabled:true,journal});
    const steps=['prepare','fence-old','stage','verify','first-commit','activate'];
    const states=['prepared','fenced','staged','held','new-history','active'];
    for(let i=0;i<steps.length;i++){
      const input={...safe,evidenceKind};
      const prior=get().status();
      assert.equal(get().transition(plan,steps[i],input,'before-commit').status,'interrupted');
      assert.deepEqual(get().status(),prior);
      assert.equal(get().transition(plan,steps[i],input,'after-commit').status,'interrupted');
      const state=get().status();
      assert.equal(state.phase,states[i]);
      assert.ok(state.writers.length<=1,'ServeSharedHomeTwice');
      assert.equal(state.writers.at(0),i===0?'old':i===5?'candidate':undefined);
      assert.deepEqual(get().transition(plan,steps[i],input),state);
      assert.deepEqual(get().transition({...plan,approvedDigest:'unreviewed'},steps[i],input),refuse);
      if(i===4)assert.deepEqual(get().transition(plan,'rollback',safe),{status:'forward-recovery'},'RollbackPastNewCommit');
    }
  }
  const g=createCutoverFixture(old,{enabled:true});
  assert.equal(g.transition(plan,'prepare',safe).phase,'prepared');
  assert.equal(g.transition(plan,'fence-old',safe).phase,'fenced');
  assert.deepEqual(g.transition(plan,'rollback',{noNewCommitObserved:false}),refuse);
  const rollback=g.transition(plan,'rollback',safe);
  assert.equal(rollback.phase,'rolled-back');
  assert.deepEqual(rollback.writers,['old']);
  assert.equal(rollback.fragment,'owned-old');
  assert.deepEqual(g.transition(plan,'fence-old',safe),{status:'fixture-historical',phase:'rolled-back'});
  assert.deepEqual(g.status().writers,['old']);
});

test('ManagedConfigAndTopologyFailClosed',()=>{
  const model=createCutoverFixture(old,{enabled:true});
  for(const delta of [{local:false},{supervisor:'unknown'},{synced:true},{shared:true},
    {expectedFragment:'someone-else'},{expectedRelease:'unreviewed'},{owner:'foreign'}])
    assert.deepEqual(model.transition({...plan,...delta},'prepare',safe),refuse);
  assert.deepEqual(model.transition(plan,'fence-old',safe),refuse);
  assert.equal(model.transition(plan,'prepare',safe).phase,'prepared');
  assert.deepEqual(model.transition(plan,'fence-old',{oldWriterFenced:false}),refuse);
  assert.deepEqual(model.status().writers,['old']);
});

const backup={ owner:'owner-a',home:'home-a',lineage:'fixture-lineage',schema:'fixture-schema',
  issuerGeneration:1,sequence:7,historyDigest:'fixture-history',sealed:true,ownerKey:true };
const witness={ ...backup, source:'external-owner-custody',authoritative:true,completeLatestTail:true,oldWriterFenced:true };
const restoreIntent=Object.freeze({
  source:'fixture-owner-intent',approved:true,owner:'owner-a',home:'home-a',lineage:'fixture-lineage',
  schema:'fixture-schema',issuerGeneration:1,sequence:7,historyDigest:'fixture-history',
});
test('MissingOrStaleWitnessIsArchiveOnly',()=>{
  for(const w of [undefined,{...witness,source:'candidate-home'},{...witness,sequence:6},
    {...witness,historyDigest:'wrong'},{...witness,completeLatestTail:false},{...witness,oldWriterFenced:false}])
    assert.deepEqual(assessRestoreFixture(backup,w,restoreIntent),{status:'archive-only'},'TrustWitnessFromCandidateHome');
  assert.deepEqual(assessRestoreFixture({...backup,ownerKey:false},witness,restoreIntent),{status:'new-home-required'});
  assert.deepEqual(assessRestoreFixture(backup,witness,restoreIntent),{status:'fixture-held-restore',lineage:backup.lineage,sequence:7});
});


test('RestoreRequiresAnIndependentApprovedTarget',()=>{
  for(const intent of [
    undefined,{...restoreIntent,approved:false},{...restoreIntent,source:'candidate-home'},
    {...restoreIntent,home:''},{...restoreIntent,issuerGeneration:0},{...restoreIntent,sequence:-1},
  ]) assert.deepEqual(assessRestoreFixture(backup,witness,intent),refuse,'unapproved target cannot enter held restore');
  assert.deepEqual(assessRestoreFixture({...backup,ownerKey:false},witness,undefined),refuse,
    'unapproved target does not reveal owner-key status');
  assert.deepEqual(assessRestoreFixture(backup,witness,restoreIntent),
    {status:'fixture-held-restore',lineage:backup.lineage,sequence:backup.sequence});
});

test('ConsistentForeignOrStaleRestoreCannotRebindTheReviewedTarget',()=>{
  for(const delta of [
    {owner:'foreign-fixture-owner'},{home:'other-fixture-home'},{lineage:'other-fixture-lineage'},
    {schema:'other-fixture-schema'},{issuerGeneration:2},{sequence:6},{historyDigest:'other-fixture-history'},
  ]) {
    assert.deepEqual(assessRestoreFixture({...backup,...delta},{...witness,...delta},restoreIntent),
      {status:'archive-only'},Object.keys(delta)[0]);
  }
  assert.deepEqual(assessRestoreFixture({...backup,home:'other-fixture-home',ownerKey:false},
    {...witness,home:'other-fixture-home'},restoreIntent),{status:'archive-only'});
});

test('RestoreDoesNotExtendDeadlineOrResurrectRights',()=>{
  const original=Object.freeze({deadline:2000,owner:'owner-a',op:'fixture-op'});
  const action={ ...original,currentAuthority:true,clockTrusted:true,now:1999 };
  assert.deepEqual(restoreActionFixture(action,original),{status:'fixture-held',deadline:2000});
  for(const delta of [{now:2000},{clockTrusted:false},{currentAuthority:false},{possiblyRevoked:true}])
    assert.deepEqual(restoreActionFixture({...action,...delta},original),refuse,'RestoreOldAuthority');
  assert.deepEqual(restoreActionFixture({...action,currentAuthority:false,retainedRead:true},original),refuse);
  assert.deepEqual(restoreActionFixture({...action,retainedRead:true},original),{status:'fixture-recoverable-read'});
  assert.deepEqual(restoreActionFixture({...action,deadline:2100,now:2050},original),refuse);
  assert.deepEqual(restoreActionFixture({...action,op:'another'},original),refuse);
  assert.deepEqual(restoreActionFixture(action,undefined),refuse);
});

test('DoctorReadsImmutableProjectionWithoutEffects',()=>{
  const trip=()=>assert.fail('DoctorWritesStore');
  const snapshot=Object.freeze({schema:1,home:'home-a',fresh:true,readiness:'held',
    open:trip,lock:trip,register:trip,wake:trip,provider:trip,secret:'fixture-not-visible'});
  assert.deepEqual(doctorFixture(snapshot,'home-a'),{status:'fixture-observed',home:'home-a',readiness:'held'});
  for(const x of [undefined,{...snapshot,fresh:false},{...snapshot,schema:2},{...snapshot,home:'home-b'}])
    assert.deepEqual(doctorFixture(x,'home-a'),{status:'unknown'});
});
