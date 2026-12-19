import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {parkQuestionInTransaction} from '../src/w2-question-park.mjs';
import {migrateProtocolStopObserver,createProtocolStopObserver} from '../src/protocol-stop-observer.mjs';

const dir=mkdtempSync(join(tmpdir(),'protocol-observer-')),file=join(dir,'store.sqlite');
let now=1800000000000,store,observer;
const authority=Object.freeze({observer:true}),evidence=new Map();
const open=()=>new Store(file,{now:()=>now});
const create=()=>createProtocolStopObserver(store,{
  authorize:({authority:a})=>a===authority?'observer-1':null,
  resolveEvidence:async(b,label)=>evidence.get(label)??null
});
// v3 W1.1 (line 191): protocol jobs are granted in their own FIFO, so a job this test left queued would hold the next
// exact-ID claim back. Each new job starts with no older queued job: the earlier ones have served their checks.
const clearQueued=()=>store.transaction(()=>{for(const {request_id} of store.db.prepare("SELECT request_id FROM assignments WHERE status='queued'").all())store.cancelInTransaction(request_id,'fixture: checks done');});
function job(id,retention=100000,{inputs=[],execution_scope='read-only'}={}) {
  clearQueued();
  const p={schema_version:1,request_id:id,brief:'Inert observation fixture',inputs,
    execution_scope,expected_output:'evidence',
    protocol:{profile:'job-v0',source:'source',scope:'scope',policy:'policy',destination:'owner',retain_until_ms:now+retention}};
  store.submit(p,{mode:'none'},null,'owner',false,null,'normal',null,p,null,'dot','worker');
  const c=store.claim(id,'fixture','subject',20,null,'dot','acq-'+id,1000,
    {key:'claim',revision:store.protocolRevision(id),epoch:0});
  const b=observer.enroll(id,authority,{claim:c.claim_id,epoch:c.epoch,invocation:'invocation-'+id,scope:'inert-test-execution'});
  return {id,c,b};
}
const input=(id,key,stop='confirmed',label='E1')=>({key,revision:store.protocolRevision(id),stop,evidence:label});
function snapshot(id) {
  return JSON.stringify({
    assignment:store.db.prepare('SELECT * FROM assignments WHERE request_id=?').get(id),
    claim:store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id),
    revision:store.protocolRevision(id),events:store.protocolFacts(id),
    observations:store.db.prepare('SELECT * FROM protocol_stop_observations WHERE job=?').all(id),
    receipts:store.db.prepare('SELECT * FROM protocol_stop_receipts WHERE job=? ORDER BY command_key').all(id),
    reports:store.db.prepare('SELECT * FROM reports WHERE request_id=?').all(id)});
}
async function refused(id,fn,pattern) {const before=snapshot(id);await assert.rejects(fn,pattern);assert.equal(snapshot(id),before);}
const valid=b=>({binding:{...b},verified:true,stopped:true,remaining_pids:[]});
try {
  store=open();const version=store.db.prepare('PRAGMA user_version').get().user_version;
  store.transaction(()=>migrateProtocolStopObserver(store.db));
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,version);
  observer=create();
  const {id,c,b}=job('stop-observation');
  assert.equal(observer.getObservation(id),null);
  store.cancel(id,'cancel',{key:'cancel',revision:store.protocolRevision(id)},'owner');
  assert.ok(store.chargesWithoutStopProof('dot').some(row=>row.request_id===id));
  const terminal=store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
  const originalClaim=store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
  store.db.close();store=open();observer=create();
  assert.equal(observer.getObservation(id),null);
  await refused(id,()=>observer.observeStop(id,'W1',input(id,'forged')),/unauthorized/);
  await refused(id,()=>observer.observeStop(id,authority,{...input(id,'extra'),principal:'service'}),/invalid_input/);
  await refused(id,()=>observer.observeStop(id,authority,input(id,'bare')),/stop_evidence_invalid/);
  // A denied/unobservable physical stop is an observation, never a new slot.
  evidence.set('not-stopped',{binding:b,verified:true,stopped:false,remaining_pids:[]});
  await observer.observeStop(id,authority,input(id,'denied-stop','unverified','not-stopped'));
  assert.ok(store.chargesWithoutStopProof('dot').some(row=>row.request_id===id));
  assert.equal(store.stopUnprovedHold(id,c.claim_id).resolved_at,null);
  evidence.set('E1',valid(b));
  for(const [key,value] of [['job','wrong'],['claim','wrong'],['epoch',c.epoch+1],
      ['invocation','wrong'],['scope','wrong'],['observer','wrong']]) {
    evidence.set('bad',{...valid(b),binding:{...b,[key]:value}});
    await refused(id,()=>observer.observeStop(id,authority,input(id,'wrong-'+key,'confirmed','bad')),/stop_evidence_invalid/);
  }
  evidence.set('bad',{...valid(b),verified:false});
  await refused(id,()=>observer.observeStop(id,authority,input(id,'unverified-proof','confirmed','bad')),/stop_evidence_invalid/);
  evidence.set('bad',{...valid(b),remaining_pids:[42]});
  await refused(id,()=>observer.observeStop(id,authority,input(id,'survivor','confirmed','bad')),/stop_evidence_invalid/);
  await refused(id,()=>observer.observeStop(id,authority,{...input(id,'stale'),revision:0}),/revision_conflict/);
  const realEvent=store.protocolEventInTransaction;
  store.protocolEventInTransaction=function(...args){realEvent.apply(this,args);throw Error('injected-commit-failure');};
  await refused(id,()=>observer.observeStop(id,authority,input(id,'rollback')),/injected-commit-failure/);
  store.protocolEventInTransaction=realEvent;
  now+=1001; // A terminal enrolled observation does not revive or require a live lease.
  const cmd=input(id,'confirmed'),beforeRevision=store.protocolRevision(id),beforeEvents=store.protocolFacts(id).length;
  const reply=await observer.observeStop(id,authority,cmd);
  assert.equal(reply.revision,beforeRevision+1);assert.equal(reply.stop,'confirmed');
  assert.ok(!store.chargesWithoutStopProof('dot').some(row=>row.request_id===id));
  assert.equal(store.protocolFacts(id).length,beforeEvents+1);
  assert.equal(store.protocolFacts(id).at(-1).type,'stop_observed');
  assert.equal(store.protocolFacts(id).at(-1).state,'cancelled');
  assert.equal(observer.getObservation(id).scope,'inert-test-execution');
  assert.deepEqual(store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id),terminal);
  assert.deepEqual(store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id),originalClaim);
  assert.equal(store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(id).n,0);
  const after=snapshot(id);
  assert.deepEqual(await observer.observeStop(id,authority,cmd),reply);assert.equal(snapshot(id),after);
  await refused(id,()=>observer.observeStop(id,authority,{...cmd,evidence:'other'}),/command_conflict/);
  evidence.set('running',{binding:b,verified:true,stopped:false,remaining_pids:[42]});
  await refused(id,()=>observer.observeStop(id,authority,input(id,'regress','unverified','running')),/stop_regression/);
  store.db.close();store=open();observer=create();
  assert.equal(observer.getObservation(id).stop,'confirmed');
  assert.deepEqual(await observer.observeStop(id,authority,cmd),reply);
  await refused(id,()=>observer.observeStop(id,{},cmd),/unauthorized/);
  const next=job('new-epoch');
  now+=1001;
  // v3 W1.2: an expired native epoch is held until real stop proof; a confirmed observation of the held epoch is that proof.
  assert.deepEqual(store.sweepStaleLeases().held,[next.id]);
  await assert.rejects(async()=>store.claim(next.id,'next','subject',20,null,'dot','next-acq',1000,
    {key:'next',revision:store.protocolRevision(next.id),epoch:next.c.epoch}),/stop_unproved/);
  evidence.set('held',{binding:next.b,verified:true,stopped:false,remaining_pids:[42]});
  await observer.observeStop(next.id,authority,input(next.id,'held-running','unverified','held'));
  assert.equal(store.stopUnprovedHold(next.id,next.c.claim_id).resolved_at,null,'an unverified stop keeps the hold');
  evidence.set('held-stop',valid(next.b));
  await observer.observeStop(next.id,authority,input(next.id,'held-stop','confirmed','held-stop'));
  const proved=store.db.prepare('SELECT * FROM stop_unproved_holds WHERE request_id=?').get(next.id);
  assert.equal(proved.resolution,'stop_proved');assert.match(proved.resolved_by,/^observer:observer-1: held-stop/);
  const c2=store.claim(next.id,'next','subject',20,null,'dot','next-acq',1000,
    {key:'next',revision:store.protocolRevision(next.id),epoch:next.c.epoch});
  evidence.set('old',valid(next.b));
  await refused(next.id,()=>observer.observeStop(next.id,authority,input(next.id,'old','confirmed','old')),/stale_observer/);
  assert.equal(observer.getObservation(next.id),null);
  observer.enroll(next.id,authority,{claim:c2.claim_id,epoch:c2.epoch,invocation:'new-invocation',scope:'inert-test-execution'});
  assert.equal(observer.getObservation(next.id),null);
  now+=100001;
  await assert.rejects(()=>observer.observeStop(id,authority,cmd),/tombstone|retention|expired/i);
  // v3:195 and v3:412: a native holder past its fixed deadline never revives, before or after the lease sweep.
  // Its confirmed stop is still stop proof, and that frees the lane.
  {
    const late=job('late-holder');
    now+=1001;
    const progress=key=>store.progress(late.id,late.c.claim_id,'still here','subject',false,'dot',null,{key,revision:store.protocolRevision(late.id)});
    const renew=key=>store.renewClaim(late.id,late.c.claim_id,1000,{key,revision:store.protocolRevision(late.id)},'subject','dot');
    const stillExpired=phase=>{
      assert.throws(()=>progress(phase+'-progress'),/lease_expired/,phase+': continue');
      assert.throws(()=>renew(phase+'-renew'),/lease_expired/,phase+': renew');
      const claim=store.db.prepare("SELECT claim_id,epoch,state FROM claims WHERE request_id=?").get(late.id);
      assert.deepEqual({...claim},{claim_id:late.c.claim_id,epoch:late.c.epoch,state:'active'},phase+': the grant is neither reopened nor freed');
    };
    stillExpired('before the sweep');
    assert.ok(!store.stopUnprovedHold(late.id,late.c.claim_id),'no sweep has held it yet');
    assert.ok(store.sweepStaleLeases().held.includes(late.id));
    stillExpired('after the sweep');
    const hold=store.stopUnprovedHold(late.id,late.c.claim_id);
    assert.equal(hold.fence_refused,'native_protocol_job');assert.equal(hold.resolved_at,null,'a refused call is not the holder returning');
    const heldLanes=store.freeLanes('subject','dot',20,20);
    await refused(late.id,()=>observer.observeStop(late.id,null,input(late.id,'outside-stop')), /unauthorized/);
    await refused(late.id,()=>observer.observeStop(late.id,authority,input(late.id,'missing-stop','confirmed','missing-proof')), /stop_evidence_invalid/);
    evidence.set('not-stopped',{...valid(late.b),stopped:false,remaining_pids:[42]});
    assert.equal((await observer.observeStop(late.id,authority,input(late.id,'unverified-stop','unverified','not-stopped'))).stop,'unverified');
    assert.equal(store.stopUnprovedHold(late.id,late.c.claim_id).resolved_at,null);
    assert.equal(store.freeLanes('subject','dot',20,20),heldLanes,'unverified stop keeps its lane charged');
    assert.ok(!store.listPending('dot').some(row=>row.request_id===late.id));
    evidence.set('late-stop',valid(late.b));
    await observer.observeStop(late.id,authority,input(late.id,'late-stop','confirmed','late-stop'));
    assert.equal(store.db.prepare('SELECT resolution FROM stop_unproved_holds WHERE request_id=?').get(late.id).resolution,'stop_proved');
    assert.ok(store.sweepStaleLeases().includes(late.id),'stop proof frees the lane');
    assert.equal(store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(late.id).status,'queued');
  }
  // The held native holder's terminal finish is still accepted at its own epoch while no newer epoch exists (V08).
  {
    const ends=job('late-finish');
    now+=1001;
    assert.ok(store.sweepStaleLeases().held.includes(ends.id));
    assert.throws(()=>store.renewClaim(ends.id,ends.c.claim_id,1000,{key:'late-renew',revision:store.protocolRevision(ends.id)},'subject','dot'),/lease_expired/);
    store.finish(ends.id,ends.c.claim_id,'completed','Finished',JSON.stringify({source:'source',policy:'policy'}),'subject',null,'dot',
      {key:'late-finish',revision:store.protocolRevision(ends.id),epoch:ends.c.epoch,args:{artifact_ids:[]}});
    assert.equal(store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(ends.id).status,'finished');
    assert.equal(store.db.prepare('SELECT claim_id FROM reports WHERE request_id=?').get(ends.id).claim_id,ends.c.claim_id);
    assert.ok(store.stopUnprovedHold(ends.id,ends.c.claim_id)?.resolved_at??store.db.prepare('SELECT resolved_at FROM stop_unproved_holds WHERE request_id=?').get(ends.id).resolved_at,'the finish ends the hold');
  }
  // The same when the worker's run cap ended the grant: the finish ends the epoch, so the cap does not refuse it.
  {
    store.limits.workerRunCapMs={dot:60000};
    const capped=job('late-finish-cap',200000);
    assert.ok(store.db.prepare('SELECT run_cap_deadline_at FROM claims WHERE request_id=?').get(capped.id).run_cap_deadline_at,'the claim has a run cap');
    now+=60001;
    assert.ok(store.sweepStaleLeases().held.includes(capped.id));
    // A finish that fails after the in-transaction revive rolls it back: the job stays held, its lease and cap unchanged.
    const state=()=>JSON.stringify({claim:{...store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(capped.id)},
      hold:{...store.db.prepare('SELECT * FROM stop_unproved_holds WHERE request_id=?').get(capped.id)},
      status:store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(capped.id).status,
      progress:store.db.prepare('SELECT count(*) n FROM progress WHERE request_id=?').get(capped.id).n,
      reports:store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(capped.id).n});
    const before=state();
    assert.throws(()=>store.finish(capped.id,capped.c.claim_id,'completed','Finished','not json','subject',null,'dot',
      {key:'late-finish-cap-bad',revision:store.protocolRevision(capped.id),epoch:capped.c.epoch,args:{artifact_ids:[]}}),/invalid_result_json/);
    assert.equal(state(),before,'a rolled-back late finish leaves the job held with its lease and run cap unchanged');
    assert.equal(JSON.parse(before).status,'claimed');assert.equal(JSON.parse(before).hold.resolved_at,null);
    assert.ok(JSON.parse(before).claim.run_cap_deadline_at,'the ended run cap is still on the claim');
    store.finish(capped.id,capped.c.claim_id,'completed','Finished',JSON.stringify({source:'source',policy:'policy'}),'subject',null,'dot',
      {key:'late-finish-cap',revision:store.protocolRevision(capped.id),epoch:capped.c.epoch,args:{artifact_ids:[]}});
    assert.equal(store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(capped.id).status,'finished');
    const hold=store.db.prepare('SELECT resolution,resolved_by FROM stop_unproved_holds WHERE request_id=?').get(capped.id);
    assert.deepEqual([hold.resolution,hold.resolved_by],['holder_returned','late_finish: worker:subject']);
    store.limits.workerRunCapMs={};
  }
  // A rejected report must not commit the revive needed to reach the terminal writer.
  {
    const failures=[];
    const oldWorkspaceReads=store.workspaceReadsAvailable;
    store.workspaceReadsAvailable=()=>true;
    const input=[{github_repo:'acme/fixture',base_sha:'a'.repeat(40),head_sha:'a'.repeat(40)}];
    const body=JSON.stringify({source:'source',policy:'policy'});
    const sha='b'.repeat(64), patch={diff_bytes:1,diff_sha256:sha,patch_artifact:{kind:'patch',size:1,sha256:sha}};
    const counts=(table,id)=>store.db.prepare(`SELECT count(*) n FROM ${table} WHERE request_id=?`).get(id).n;
    const heldState=({id})=>JSON.stringify({
      claim:store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id),
      hold:store.db.prepare('SELECT * FROM stop_unproved_holds WHERE request_id=?').get(id),
      assignment:store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id),
      revision:store.protocolRevision(id), events:store.protocolFacts(id),
      progress:counts('progress',id), reports:counts('reports',id),
      receipts:store.db.prepare('SELECT * FROM claim_command_receipts WHERE job=? ORDER BY command_key').all(id),
    });
    const runFinish=(job,key,outcome,summary,finishEvidence=null,capture=null)=>store.finish(
      job.id,job.c.claim_id,outcome,summary,body,'subject',finishEvidence,'dot',
      {key,revision:store.protocolRevision(job.id),epoch:job.c.epoch,args:{artifact_ids:[]}},capture);
    for(const [tag,scope,workspaceEvidence,notePrefix,pattern] of [
      ['unread','read-only',null,'note_bridge_unread_',/workspace was never read/],
      ['sealed','implementation',patch,'note_bridge_patch_',/has a sealed patch/],
    ]) {
      const item=job('held-'+tag,100000,{inputs:input,execution_scope:scope});
      now+=1001; assert.ok(store.sweepStaleLeases().held.includes(item.id));
      const before=heldState(item);
      try {
        const reply=runFinish(item,'turn-back','blocked','reason: tests_not_runnable, fixture checks unavailable',workspaceEvidence);
        assert.equal(reply.terminal,false); assert.equal(reply.deferred,true); assert.match(reply.guidance,pattern);
        assert.equal(heldState(item),before,'lease, cap, stop hold, journal, progress and report unchanged');
        assert.equal(store.db.prepare('SELECT count(*) n FROM immutable_result_bindings WHERE job=?').get(item.id).n,0);
        const note=store.db.prepare('SELECT text FROM owner_notes WHERE id=? AND request_id=?').get(notePrefix+item.c.claim_id,item.id);
        assert.match(note?.text??'',pattern);
      } catch(error) { failures.push(tag+': '+error.message); }
      const terminal=runFinish(item,'corrected','completed','Finished after correcting the report');
      assert.equal(terminal.terminal,true);
      assert.equal(store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(item.id).status,'finished');
    }
    // The same command key repeated after a turn-back: the first attempt stored no receipt, so there is nothing to replay
    // and no identity to conflict with. The guidance marker is once per claim, so the repeat is accepted as the worker's answer.
    for(const [tag,scope,workspaceEvidence] of [['unread','read-only',null],['sealed','implementation',patch]]) {
      const item=job('retry-'+tag,100000,{inputs:input,execution_scope:scope});
      now+=1001; assert.ok(store.sweepStaleLeases().held.includes(item.id));
      const before=heldState(item);
      const args=['turn-back','blocked','reason: tests_not_runnable, fixture checks unavailable',workspaceEvidence];
      assert.equal(runFinish(item,...args).terminal,false);
      assert.equal(heldState(item),before,'turned back: held state and receipts unchanged');
      const keys=()=>store.db.prepare('SELECT command_key FROM claim_command_receipts WHERE job=? AND command_key=?').all(item.id,'turn-back').length;
      assert.equal(keys(),0,'no stored receipt for the turned-back key');
      const repeat=runFinish(item,...args);
      assert.equal(repeat.terminal,true,'the repeated key is accepted, not replayed or refused');
      assert.equal(keys(),1);
    }
    store.workspaceReadsAvailable=oldWorkspaceReads;

    const late=job('held-facade-cutoff');
    now+=1001; assert.ok(store.sweepStaleLeases().held.includes(late.id));
    const due=now+5;
    store.db.prepare('INSERT INTO facade_withdrawals(request_id,intent,due_ms) VALUES(?,?,?)').run(late.id,'fixture-cutoff',due);
    try {
      assert.throws(()=>runFinish(late,'cutoff','completed','Finished too late',null,()=>{ now=due; return null; }),/assignment_cancelled/);
      assert.equal(store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(late.id).status,'cancelled');
      assert.equal(counts('reports',late.id),0);
      assert.equal(counts('late_evidence',late.id),1);
      assert.equal(store.db.prepare('SELECT count(*) n FROM immutable_result_bindings WHERE job=?').get(late.id).n,0,'no result binding');
      assert.equal(store.db.prepare('SELECT count(*) n FROM claim_command_receipts WHERE job=? AND command_key=?').get(late.id,'cutoff').n,0,'no receipt for the finish key');
      assert.ok(store.protocolFacts(late.id).some(e=>e.type==='cancelled'),'the cancel is journalled');
      assert.equal(store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(late.id).status,'cancelled','terminal, so no revived lease sits on a live job');
    } catch(error) { failures.push('cutoff: '+error.message); }
    assert.deepEqual(failures,[]);

    // A held epoch that is also park-held meets the park refusal, not turn-back guidance, and nothing changes.
    for(const [tag,scope,workspaceEvidence] of [['unread','read-only',null],['sealed','implementation',patch]]) {
      store.workspaceReadsAvailable=()=>true;
      const parked=job('held-parked-'+tag,100000,{inputs:input,execution_scope:scope});
      // The park is what an asking run leaves behind: its lease ends now and the stop hold carries the park reason.
      store.transaction(()=>parkQuestionInTransaction(store,store.db.prepare("SELECT * FROM claims WHERE request_id=? AND state='active'").get(parked.id),{questionId:'q1'}));
      assert.equal(store.stopUnprovedHold(parked.id,parked.c.claim_id)?.reason,'question_parked');
      assert.ok(store.heldNativeEpoch(parked.id,parked.c.claim_id));
      const before=heldState(parked);
      assert.throws(()=>runFinish(parked,'parked-finish','blocked','reason: tests_not_runnable, fixture checks unavailable',workspaceEvidence),/question_parked/);
      assert.equal(heldState(parked),before,'park-held state unchanged');
      assert.equal(store.db.prepare("SELECT count(*) n FROM owner_notes WHERE request_id=? AND id LIKE 'note_bridge_%'").get(parked.id).n,0,'no guidance note');
      // The turn-back writers check the holder themselves, so a park-held epoch is refused there too and no note is written.
      assert.throws(()=>store.transaction(()=>store.assertFinishNoteClaim(parked.id,parked.c.claim_id,'subject','dot',null)),/question_parked/);
      assert.throws(()=>store.transaction(()=>store.turnBackSealedPatch(parked.id,parked.c.claim_id,'subject','dot',null)),/question_parked/);
      assert.equal(store.db.prepare("SELECT count(*) n FROM owner_notes WHERE request_id=? AND id LIKE 'note_bridge_%'").get(parked.id).n,0,'no guidance note');
      assert.equal(heldState(parked),before,'park-held state unchanged after the direct checks');
    }
    store.workspaceReadsAvailable=oldWorkspaceReads;
  }
  console.log('PASS inert native stop observer authority, evidence, CAS, restart, rollback and retention; no physical cessation claim');
} finally {store?.db.close();rmSync(dir,{recursive:true,force:true});}
