import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { projectLegacyResult } from '../src/delegated-result-fields.mjs';
import { Store } from '../src/store.mjs';
import { requirePublicationTarget } from '../src/delegated-frozen-requirements.mjs';
import { fixturePublicationLedger } from './lib/w4-publication-fixture.mjs';
import { Workspace } from '../src/workspace.mjs';
import { readFrozenRequirements, readFrozenPlanUnavailable, isCheckStillPermitted } from '../src/delegated-frozen-requirements.mjs';
import { formatGetSummary } from '../src/get-summary.mjs';
import { ownerReportProjection } from '../src/owner-report-return.mjs';
import { FINISH_MATERIALIZATION } from '../src/delegated-materialized-candidate.mjs';

const owner='fixture-owner', subject='fixture-subject', worker='dot';
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dalan-delegated-results-'));
  const path=join(dir,'isolated.sqlite');
  let store=new Store(path);
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  return {get store(){return store;}, reopen(){store.settlement.drain();store.db.close();store=new Store(path);return store;}};
}
function start(store,id) {
  const p={schema_version:1,request_id:id,brief:'Observe atomic recording of result fields',
    inputs:[],execution_scope:'implementation',expected_output:'fixture'};
  store.submit(p,{mode:'none'},null,owner,false,null,'normal',null,p,null,worker,'worker');
  return store.claim(id,'fixture',subject,10,null,worker,'first',10000).claim_id;
}
const finalDiff='a'.repeat(64),diffMarker='diff_sha256='+finalDiff+';';
const finish=(store,id,claim,evidence=null)=>store.finish(id,claim,'blocked',
  'reason: tests_not_runnable, diagnostic fixture','exact result',subject,null,worker,null,evidence?()=>evidence:null);
const counts=store=>['reports','delegated_results','delegated_result_obligations'].map(table=>
  store.db.prepare('SELECT count(*) AS n FROM '+table).get().n);

test('a failure creating obligations rolls back the report and terminal notification',t=>{
  const {store}=fixture(t), id='record-atomic', claim=start(store,id);
  const events=()=>store.db.prepare("SELECT id,state FROM notifications WHERE request_id=? ORDER BY id").all(id);
  const originalEvents=events();
  store.db.exec(`CREATE TEMP TRIGGER abort_obligation BEFORE INSERT ON delegated_result_obligations
    WHEN NEW.kind='delivery' BEGIN SELECT RAISE(ABORT,'interruption inside result transaction'); END;`);
  assert.throws(()=>finish(store,id,claim),/interruption inside result transaction/);
  assert.deepEqual(counts(store),[0,0,0]);
  assert.deepEqual(events(),originalEvents);
  assert.equal(store.get(id).status,'claimed');
  store.db.exec('DROP TRIGGER abort_obligation');
  const done=finish(store,id,claim);
  assert.deepEqual(counts(store),[1,1,1]);
  assert.equal(finish(store,id,claim).receipt_id,done.receipt_id);
  assert.deepEqual(counts(store),[1,1,1]);

  const {report, result_delivery}=store.get(id);
  const {outcome,blocked_reason,summary,result,delegated_result}=report;
  assert.equal(outcome,'blocked');
  assert.equal(blocked_reason,'tests_not_runnable');
  assert.equal(summary,'reason: tests_not_runnable, diagnostic fixture');
  assert.equal(result,'exact result');
  assert.deepEqual(projectLegacyResult(delegated_result),{outcome,reason:blocked_reason});
  assert.equal(delegated_result.verification.state,'not_run');
  assert.equal(delegated_result.verification.reason,'host_execution_not_used');
  assert.deepEqual(delegated_result.landing,{state:'not_requested'});
  assert.deepEqual(delegated_result.obligations.map(o=>o.kind),['delivery']);
  for(const [kind,state] of [['verification','refused'],['landing','done']]) store.db.prepare(`
    INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,receipt,created_at,updated_at)
    VALUES(?,?,?,?,?,NULL,?,?)`).run(done.receipt_id,id,kind,state,`historical:${kind}`,report.created_at,report.created_at);
  assert.deepEqual(store.get(id).report.delegated_result.obligations.map(o=>o.kind),['delivery']);
  const delivery=()=>store.get(id).report.delegated_result.obligations.find(o=>o.kind==='delivery');
  assert.equal(delivery().operation_id,result_delivery.event_id);
  const newRead=store.get(id), oldRead={...newRead,report:{...report}};
  delete oldRead.report.delegated_result;
  const ownerOld=ownerReportProjection(oldRead,true), ownerNew=ownerReportProjection(newRead,true);
  const {delegated_result: exposed,...preserved}=ownerNew.report;
  assert.deepEqual(exposed,delegated_result);
  assert.equal(JSON.stringify(preserved),JSON.stringify(ownerOld.report));
  assert.equal(formatGetSummary(newRead,{id,cli:'dalan'}),formatGetSummary(oldRead,{id,cli:'dalan'}));
  assert.equal(delivery().state,'open');
  // Observe the existing legacy waiter delivery, without opening a socket or
  // notifying anyone. Completing the report is not completing its delivery.
  const attention=store.claimWaiterDelivery(id,0);
  assert.equal(attention.id,result_delivery.event_id);
  assert.equal(delivery().state,'open');
  assert.equal(store.beginWaiterResponse(attention.id,attention.attempt_id),true);
  store.settleWaiterDelivery(attention.id,true,[],attention.attempt_id);
  assert.equal(delivery().state,'done');
  assert.deepEqual(delivery().receipt,{event_id:attention.id,notification_state:'delivered',attempts:0});
  assert.equal(delivery().operation_id,result_delivery.event_id);
});

test('the delivery obligation follows the result notification, and a retryable failure stays open',t=>{
  const f=fixture(t), id='delivery-states', claim=start(f.store,id);
  const {store}=f;
  finish(store,id,claim);
  const eventId=store.get(id).result_delivery.event_id;
  const delivery=()=>store.get(id).report.delegated_result.obligations.find(o=>o.kind==='delivery');
  const set=state=>store.db.prepare('UPDATE notifications SET state=? WHERE id=?').run(state,eventId);
  for(const [state,expected,receipt] of [['failed','open',true],['pending','open',false],['uncertain','unresolved',true],
    ['uncertain_terminal','indeterminate',true],['suppressed','refused',true],['quarantined','refused',true],['delivered','done',true]]) {
    set(state);
    assert.equal(delivery().state,expected,state);
    assert.equal(delivery().receipt?.notification_state??null,receipt?state:null,state);
  }
  // Another notification on the same request never moves the result's delivery obligation.
  store.db.prepare('INSERT INTO notifications(id,kind,request_id,created_at,state) VALUES(?,?,?,?,?)').run('evt_other','event',id,new Date().toISOString(),'pending');
  store.db.prepare("UPDATE notifications SET state='failed' WHERE id='evt_other'").run();
  assert.equal(delivery().state,'done');
  assert.equal(store.db.prepare("UPDATE notifications SET state='future_other' WHERE id='evt_other'").run().changes,1);
  store.db.exec('DROP TRIGGER delegated_result_delivery_state_guard');
  const reopened=f.reopen();
  assert.throws(()=>reopened.db.prepare('UPDATE notifications SET state=? WHERE id=?').run('future_delivery',eventId),
    /unrecognized delegated result delivery state/);
  assert.equal(reopened.db.prepare('SELECT state FROM notifications WHERE id=?').get(eventId).state,'delivered');
  assert.equal(reopened.get(id).report.delegated_result.obligations.find(o=>o.kind==='delivery').state,'done');
});

test('opening a v78 store twice preserves the existing result and lifecycle',t=>{
  const f=fixture(t), id='old-result', claim=start(f.store,id);
  finish(f.store,id,claim);
  const rawReport=()=>f.store.db.prepare('SELECT * FROM reports WHERE request_id=?').get(id);
  const lifecycle=()=>f.store.db.prepare('SELECT * FROM lifecycle_events WHERE request_id=? ORDER BY id').all(id);
  const reportBefore=JSON.stringify(rawReport()), lifecycleBefore=JSON.stringify(lifecycle());
  const {delegated_result,check_evidence_scope,...before}=f.store.get(id).report;
  // The migration is additive; remove exactly its objects to recreate a v78
  // database with an existing report, claim, notification and lifecycle.
  f.store.db.exec(`DROP TRIGGER delegated_result_delivery_state_guard; DROP TRIGGER delegated_result_delivery_state; DROP TABLE delegated_result_obligations;
    DROP TABLE delegated_result_receipts; DROP TABLE delegated_results;
    DROP TABLE frozen_requirements;
    ALTER TABLE check_jobs DROP COLUMN delegated_finish_facts; PRAGMA user_version=78;`);
  for(let i=0;i<2;i++) {
    const store=f.reopen();
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,90);
    assert.equal(JSON.stringify(rawReport()),reportBefore);
    assert.equal(JSON.stringify(lifecycle()),lifecycleBefore);
    assert.equal(JSON.stringify(store.get(id).report),JSON.stringify(before));
    assert.deepEqual(counts(store),[1,0,0]);
    assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(),[]);
  }
});


test('admission freezes owner requirements, rejects unauthorized checks, and keeps older reports unchanged',()=>{
  const repo='fixture/repository', base_sha='a'.repeat(40);
  let current={};
  const store=new Store(':memory:',{readOwnerVerificationConfig:()=>current});
  const submit=(request_id,required_acceptance_checks,execution='host')=> {
    const payload={schema_version:1,request_id,brief:'Validation fixture mentioning a prose-only check',
      inputs:[{github_repo:repo,base_sha}],execution_scope:'implementation',expected_output:'fixture',
      ...(required_acceptance_checks===undefined?{}:{required_acceptance_checks})};
    return store.submit(payload,{mode:'none'},null,owner,false,null,'normal',null,payload,null,worker,execution);
  };
  try {
    submit('pre_plan');
    current={[repo]:{
      checks:{unit:{argv:['node','unit.mjs']},acceptance:{argv:['node','acceptance.mjs']},other:{argv:['node','other.mjs']}},
      verification_plan:{id:'pinned',version:1,checks:['unit'],acceptance_checks:['acceptance']}
    }};
    assert.throws(()=>submit('refused',['other']),error=>error.code==='acceptance_check_not_authorized');
    assert.equal(store.hasAssignment('refused'),false);
    assert.equal(readFrozenRequirements(store.db,'refused'),null);

    // W4 whole route: only a host job runs owner acceptance checks, so another route is refused, not spliced.
    assert.throws(()=>submit('worker_acceptance',['acceptance'],'worker'),
      error=>error.code==='route_unsupported'&&error.reason==='checks_need_host');
    assert.equal(store.hasAssignment('worker_acceptance'),false);
    submit('frozen',['acceptance']);
    const frozen=readFrozenRequirements(store.db,'frozen');
    assert.deepEqual(frozen.plan,{id:'pinned',version:1,checks:['unit']});
    assert.deepEqual(frozen.acceptance,['acceptance']);
    assert.equal(isCheckStillPermitted(frozen,current,'unit'),true);
    assert.equal(isCheckStillPermitted(frozen,current,'acceptance'),true);
    assert.equal(isCheckStillPermitted(frozen,current,'other'),false);

    current[repo].verification_plan.version=2;
    current[repo].verification_plan.checks=['unit','other'];
    assert.equal(isCheckStillPermitted(frozen,current,'unit'),true);
    current[repo].checks.unit.argv[1]='changed.mjs';
    current[repo].verification_plan.acceptance_checks=[];
    assert.equal(isCheckStillPermitted(frozen,current,'unit'),false);
    assert.equal(isCheckStillPermitted(frozen,current,'acceptance'),false);
    assert.deepEqual(readFrozenRequirements(store.db,'frozen'),frozen);
    // This is a retry, not a new submission or a replacement plan.
    submit('frozen',['acceptance']);
    assert.deepEqual(readFrozenRequirements(store.db,'frozen'),frozen);

    for(const id of ['pre_plan','frozen']) {
      const claim=store.claim(id,'fixture',subject,10,null,worker,'first',10000).claim_id;
      finish(store,id,claim);
    }
    // A job admitted with no check plan still has its publication policy frozen at admission (W3-11), and no plan.
    assert.deepEqual(store.get('pre_plan').report.delegated_result.requirements,{base_advance:'allow_same_ref'});
    assert.deepEqual(store.get('frozen').report.delegated_result.requirements,{
      base_advance:'allow_same_ref',plan:{id:'pinned',version:1,checks:['unit']},acceptance:['acceptance']
    });
  } finally {store.db.close();}
});

const planRepo='fixture/planned';
const pinnedAcceptance=(id,checks)=>({
  schema_version:1,request_id:id,brief:'Admission fixture',
  inputs:[{github_repo:planRepo,base_sha:'b'.repeat(40)}],
  execution_scope:'implementation',expected_output:'one fixture result',
  ...(checks===undefined?{}:{required_acceptance_checks:checks})
});
const plannedConfig=()=>({[planRepo]:{
  checks:{unit:{argv:['node','check.mjs']}},
  verification_plan:{id:'rev',version:1,checks:['unit'],acceptance_checks:['unit']}
}});
const planSubmit=(store,payload,execution)=>store.submit(payload,{mode:'none'},null,owner,
  false,null,'normal',null,payload,null,worker,execution);

test('old host jobs tolerate optional bad config; worker jobs do not read it',()=>{
  let reads=0, mode='malformed';
  const warnings=[];
  const store=new Store(':memory:',{readOwnerVerificationConfig:()=>{
    reads++;
    if(mode==='unreadable') throw new Error('opaque detail');
    return {[planRepo]:{verification_plan:{id:'invalid',checks:['unit']}}};
  },onVerificationConfigWarning:(id,code)=>warnings.push([id,code])});
  try {
    planSubmit(store,pinnedAcceptance('optional_bad_plan'),'host');
    assert.equal(store.get('optional_bad_plan').status,'queued');
    assert.equal(readFrozenRequirements(store.db,'optional_bad_plan'),null);
    assert.deepEqual(warnings,[['optional_bad_plan','owner_verification_plan_invalid']]);
    assert.equal(readFrozenPlanUnavailable(store.db,'optional_bad_plan'),'owner_plan_invalid');
    mode='unreadable';
    planSubmit(store,pinnedAcceptance('optional_unreadable_worker'),'worker');
    planSubmit(store,pinnedAcceptance('optional_unreadable_none'),'none');
    assert.equal(reads,1);
    planSubmit(store,pinnedAcceptance('optional_unreadable_host'),'host');
    assert.equal(reads,2);
    assert.deepEqual(warnings.at(-1),['optional_unreadable_host','owner_verification_config_unavailable']);
    assert.equal(readFrozenRequirements(store.db,'optional_unreadable_host'),null);
    assert.equal(readFrozenPlanUnavailable(store.db,'optional_unreadable_host'),'owner_verification_config_unavailable');
    assert.equal(readFrozenPlanUnavailable(store.db,'optional_unreadable_worker'),null);
    assert.throws(()=>planSubmit(store,pinnedAcceptance('explicit_unreadable',['unit']),'host'),
      error=>error.code==='owner_verification_config_unavailable'&&!error.message.includes('opaque'));
    assert.equal(store.hasAssignment('explicit_unreadable'),false);
  } finally {store.db.close();}
});

test('a host job whose owner plan was unreadable at admission settles not_run with that reason, not owner_plan_not_recorded',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dalan-plan-unavailable-'));
  const store=new Store(join(dir,'isolated.sqlite'),{readOwnerVerificationConfig:()=>{throw new Error('EACCES');}});
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const id='plan_unreadable_result';
  planSubmit(store,pinnedAcceptance(id),'host');
  const claim=store.claim(id,'fixture',subject,10,null,worker,'first',10000).claim_id;
  finish(store,id,claim,{diff_sha256:finalDiff});
  const v=store.get(id).report.delegated_result.verification;
  assert.deepEqual([v.state,v.reason],['not_run','owner_verification_config_unavailable']);
});

test('preview and submit both gate explicit scope; duplicates and equivalent defaults are not new requirements',()=>{
  const current=plannedConfig();
  const store=new Store(':memory:',{readOwnerVerificationConfig:()=>current});
  try {
    const bad=pinnedAcceptance('unauthorized_preview',['different']);
    for(const attempt of [()=>store.verificationRequirements(bad,'host',{warn:false}),()=>planSubmit(store,bad,'host')])
      assert.throws(attempt,error=>error.code==='acceptance_check_not_authorized');
    assert.equal(store.hasAssignment('unauthorized_preview'),false);
    const duplicate=pinnedAcceptance('deduped',['unit','unit']);
    assert.deepEqual(store.verificationRequirements(duplicate,'host').acceptance,['unit']);
    planSubmit(store,duplicate,'host');
    const frozen=readFrozenRequirements(store.db,'deduped');
    assert.deepEqual(frozen.acceptance,['unit']);

    current[planRepo].verification_plan.version=2;
    current[planRepo].verification_plan.acceptance_checks=[];
    current[planRepo].checks.unit.timeout_ms=120000;
    assert.equal(isCheckStillPermitted(frozen,current,'unit'),true,'same normalized command, still in owner plan');
    current[planRepo].verification_plan.id='replacement';
    assert.equal(isCheckStillPermitted(frozen,current,'unit'),false);
    current[planRepo].verification_plan.id='rev';
    current[planRepo].verification_plan.acceptance_checks=['unit'];
    current[planRepo].checks.unit.argv=[];
    assert.throws(()=>planSubmit(store,pinnedAcceptance('invalid_authorized',['unit']),'host'),
      error=>error.code==='owner_verification_plan_invalid');
    assert.equal(store.hasAssignment('invalid_authorized'),false);
  } finally {store.db.close();}
});

const nativeObservation=(store,id,claim,{checkId='unit',phase=null,timedOut=0,state='failed',error=null,finishReceipt=false,diff=finalDiff,suffix='native'}={})=>{
  const at=store.stamp(), run=`${id}-${suffix}`;
  store.db.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,error,delegated_finish_facts)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(run,id,claim,checkId,diff,state,at,error,finishReceipt?'{}':null);
  if(phase) store.db.prepare(`INSERT INTO check_runs(id,request_id,claim_id,check_id,exit_code,timed_out,
    output_artifact_id,output_sha256,duration_ms,created_at,phase)
    VALUES(?,?,?,?,?,?,'fixture-output',?,0,?,?)`).run(run,id,claim,checkId,timedOut?125:0,timedOut,'b'.repeat(64),at,phase);
};
const reasons = [
  ['dependency_preparation_timed_out',(s,i,c)=>nativeObservation(s,i,c,{phase:'install',timedOut:1,error:'budget exceeded: wall',finishReceipt:true}),'unit'],
  ['scope_paths_read_isolation_unavailable',(s,i,c)=>s.lifecycle(i,'check_skipped','system',diffMarker+'check_id=unit;scope_paths_read_isolation_unavailable: fixture',{claim_id:c}),'unit'],
  ['no_check_for_changed_paths',(s,i,c)=>s.lifecycle(i,'check_skipped','system',diffMarker+'no_default_check',{claim_id:c})],
  ['check_not_allowlisted',(s,i,c)=>s.lifecycle(i,'check_skipped','system',diffMarker+'check_id=unit;host_check_not_allowlisted: fixture',{claim_id:c}),'unit'],
  ['host_busy',(s,i,c)=>nativeObservation(s,i,c,{state:'busy',error:'check_busy'}),'unit'],
  ['host_execution_not_used',(s,i)=>s.db.prepare("UPDATE assignments SET execution='none' WHERE request_id=?").run(i)],
  ['worker_started_check_only',(s,i,c)=>nativeObservation(s,i,c,{phase:'check',state:'completed'}),'unit'],
  ['owner_plan_not_recorded',()=>{}]
];
for(const [expected,observe,checkId] of reasons) {
  test(`stored bridge facts explain not_run: ${expected}`,t=>{
    const {store}=fixture(t), id='notrun-fixture', c=start(store,id);
    store.db.prepare("UPDATE assignments SET execution='host' WHERE request_id=?").run(id);
    observe(store,id,c);
    finish(store,id,c,{diff_sha256:finalDiff});
    const v=store.get(id).report.delegated_result.verification;
    assert.equal(v.state,'not_run');
    assert.equal(v.reason,expected);
    assert.deepEqual(v.checks,checkId?[{check_id:checkId,state:'not_run',reason:expected,check_run_id:null,receipt_ids:[],evidence:'none'}]:[]);
  });
}

test('workspace finish records the no-default-check fact on the final diff',async t=>{
  const {store}=fixture(t), id='notrun-workspace-finish', claim=start(store,id);
  const input={github_repo:'fixture/repo',base_sha:'a'.repeat(40)};
  store.db.prepare("UPDATE assignments SET execution='host',payload=json_set(payload,'$.inputs',json(?)) WHERE request_id=?")
    .run(JSON.stringify([input]),id);
  // Stub repository preparation, not the check path or lifecycle write.
  const workspace=Object.assign(Object.create(Workspace.prototype),{store,
    checkEffects:new Map(),activeChecks:new Set(),
    ensure:()=>({dir:'/fixture',input}),
    diff:()=>({sha256:finalDiff,paths:['fixture.mjs']}),
    finishCheckChoice:()=>null
  });
  const actor=store.db.prepare("SELECT actor,reason,scope FROM lifecycle_events WHERE request_id=? AND type='check_skipped' ORDER BY id DESC");
  await workspace.checkBeforeFinish(id,claim,subject,worker);
  await workspace.checkBeforeFinish(id,claim,subject,worker);
  assert.deepEqual(actor.all(id).map(event=>({...event})),[{actor:`worker:${subject}`,reason:'no_default_check',scope:'check-input:'+finalDiff}]);
  finish(store,id,claim,{diff_sha256:finalDiff});
  const result=store.get(id).report.delegated_result.verification;
  assert.equal(result.state,'not_run');
  assert.equal(result.reason,'no_check_for_changed_paths');
});
test('stored E5 diagnostics follow reason precedence and are not recomputed on read',t=>{
  const {store}=fixture(t), id='notrun-priority', claim=start(store,id);
  store.db.prepare("UPDATE assignments SET execution='host' WHERE request_id=?").run(id);
  store.lifecycle(id,'check_skipped','system',diffMarker+'check_id=unit;host_check_not_allowlisted',{claim_id:claim});
  nativeObservation(store,id,claim,{phase:'install',timedOut:1,finishReceipt:true});
  finish(store,id,claim,{diff_sha256:finalDiff});
  const v=store.get(id).report.delegated_result.verification;
  assert.equal(v.reason,'dependency_preparation_timed_out');
  assert.equal(v.checks[0].reason,'dependency_preparation_timed_out');
  // An already-written historical result is a preserved record, not a join at read time.
  store.db.prepare("UPDATE delegated_results SET fields=json_set(fields,'$.verification.reason','owner_plan_not_recorded','$.verification.checks',json('[]')) WHERE request_id=?").run(id);
  assert.equal(store.get(id).report.delegated_result.verification.reason,'owner_plan_not_recorded');
});

test('not_run ignores unbound and superseded attempts, while preserving a final typed refusal',t=>{
  const {store}=fixture(t), id='notrun-final-diff', claim=start(store,id);
  store.db.prepare("UPDATE assignments SET execution='host' WHERE request_id=?").run(id);
  nativeObservation(store,id,claim,{phase:'install',timedOut:1,diff:'e'.repeat(64),suffix:'previous-diff'});
  nativeObservation(store,id,claim,{phase:'install',timedOut:1,suffix:'retry-replaced'});
  nativeObservation(store,id,claim,{phase:'check',state:'completed',finishReceipt:true,suffix:'final-check'});
  store.lifecycle(id,'check_skipped','worker:fixture-subject',
    diffMarker+'check_id=foreign;scope_paths_read_isolation_unavailable',{claim_id:claim});
  store.lifecycle(id,'check_skipped','system',
    'check_id=older-unbound;no_default_check',{claim_id:claim});
  store.lifecycle(id,'check_skipped','system',
    diffMarker+'check_id=final-gate;scope_paths_read_isolation_unavailable',{claim_id:claim});
  store.lifecycle(id,'check_skipped','system',
    diffMarker+'check_id=final-gate;host_check_not_allowlisted',{claim_id:claim});
  finish(store,id,claim,{diff_sha256:finalDiff});
  const v=store.get(id).report.delegated_result.verification;
  assert.equal(v.state,'not_run');
  assert.equal(v.reason,'check_not_allowlisted');
  assert.deepEqual(v.checks.map(x=>x.check_id),['final-gate']);
});

test('ReadOnlyResultSaysNoChangeToCheck: a job with no change never blames a missing owner plan',t=>{
  const {store}=fixture(t), id='read-only-no-change';
  const p={schema_version:1,request_id:id,brief:'Review only',inputs:[],execution_scope:'read-only',expected_output:'fixture'};
  store.submit(p,{mode:'none'},null,owner,false,null,'normal',null,p,null,worker,'worker');
  const claim=store.claim(id,'fixture',subject,10,null,worker,'first',10000).claim_id;
  store.finish(id,claim,'completed','review done','findings',subject,null,worker,null,null);
  const {verification}=store.get(id).report.delegated_result;
  assert.deepEqual([verification.state,verification.reason,verification.plan,verification.checks],['not_run','no_change_to_check',null,[]]);
});

// A branch job is not admitted by this build (no qualified route; r091 publication source). The landing ledger under test handles
// results that exist anyway, so this fixture Store admits the job with its target but never overrides the production write fence.
class HistoricalIntakeStore extends Store {
  requirePublicationAdmission(payload) {
    requirePublicationTarget(payload,{ownerPrBase:this.ownerPrBaseAtAdmission(payload)});
  }
}

function landingFixture(t,{approval=true,publication='branch',observation='confirmed',qualification=true,canonical=false}={}) {
  const dir=mkdtempSync(join(tmpdir(),'dalan-landing-ledger-'));
  const file=join(dir,'result.sqlite'), id='result-with-landing', repo='fixture/repo', base='a'.repeat(40), tree='c'.repeat(64), head='d'.repeat(40);
  let now=Date.parse('2026-12-18T06:00:00Z'), reads=0, current=observation, confirmed=null;
  const deadline=now+(canonical?900_000:30_000);
  let op, observationAt;
  const open=()=>fixturePublicationLedger(new HistoricalIntakeStore(file,{now:()=>now,...(qualification?{readDelegatedLandingProof:exact=>{
    reads++;
    confirmed??={...exact,operation_id:id+'~1',branch_ref:op?.branch_ref??('refs/heads/dalan/v1/'+head),head_sha:head,
      verification_receipt_id:'verify-exact',w4_receipt_id:'qualified-w4',deadline_ms:deadline,authority_until_ms:deadline+10_000};
    return current===null?null:{...confirmed,qualification:'exact_w3_w4',observed_ms:observationAt??now,
      observation:current==='wrong'||current==='wrong-patch'?'confirmed':current,
      ...(current==='wrong'?{operation_id:id+'~2'}:current==='wrong-patch'?{patch_sha256:'9'.repeat(64)}:{})};
  }}:{})}),repo);
  let store=open();
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const p={schema_version:1,request_id:id,brief:'Fixture branch publication',execution_scope:'implementation',
    expected_output:'fixture',publication,inputs:[{github_repo:repo,base_sha:base,base_ref:'main'}]};
  store.submit(p,{mode:'none'},null,owner,false,null,'normal',null,p,null,worker,'worker');
  if(approval) {
    store.db.prepare(`INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at)
      VALUES('fixture-landing-grant','["requester"]','fixture','outbound_only','unknown','none',?)`).run(store.stamp());
    store.setPublishGrant('fixture-landing-grant',['repo:'+repo]);
    store.db.prepare("UPDATE assignments SET relationship_id='fixture-landing-grant' WHERE request_id=?").run(id);
  }
  if(canonical) {
    const reserved=store.publication.reserve({stage:'branch',request_id:id,repo,fields:['fixture','github.com','fixture','repo','fixture','repo','refs/heads/main',base,id,1,head]});
    assert.equal(reserved.ok,true);
    op=reserved.op;
  }
  const grant=store.claim(id,'fixture',subject,10,null,worker,'first',120_000);
  const claim=grant.claim_id, epoch=grant.epoch, report_id='report_00000000-0000-4000-8000-000000000001';
  const patch={artifact_id:'art_landing_patch_fixture',kind:'patch',size:8,sha256:finalDiff};
  store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,origin_claim_id,origin_epoch)
    VALUES(?,?,?,'patch','inert-fixture-only',?,?,1,?,?,?)`)
    .run(patch.artifact_id,id,claim,patch.size,patch.sha256,store.stamp(),claim,epoch);
  const materialization={request_id:id,claim_id:claim,epoch,report_id,base_sha:base,patch_sha256:patch.sha256,
    candidate:{request_id:id,report_id,base_sha:base,patch_sha256:patch.sha256,tree_digest:tree,git_tree:'e'.repeat(40),materialized_path:dir}};
  const complete=()=>store.finish(id,claim,'completed','fixture complete','exact retained result',subject,null,worker,null,
    ()=>({base_sha:base,diff_sha256:patch.sha256,diff_bytes:patch.size,diff_omissions_total:0,patch_artifact:patch,
      [FINISH_MATERIALIZATION]:materialization}));
  const status=()=>store.get(id).report.delegated_result;
  return {get store(){return store;}, id,deadline,complete,status,readCount:()=>reads,
    setObservation(value){current=value;}, setTime(value){now=value;},
    reopen(){store.db.close();store=open();},
    recordLate(){
      const out=store.publication.observe({op_id:op.op_id,kind:'branch_head',head});
      assert.equal(out.op.terminal,'publication_indeterminate');
      const observed=out.op.observations.at(-1);
      observationAt=observed.at_ms;
      return observed;
    }};
}

test('E8 landing needs both branch intent and exact owner authority, without enabling a default route',t=>{
  for(const [options,reason] of [
    [{publication:'patch_only'},'landing_owner_approval_missing'],
    [{approval:false},'landing_owner_approval_missing'],
    [{qualification:false},'landing_route_unqualified'],
    [{observation:'wrong-patch'},'landing_route_unqualified']
  ]) {
    const f=landingFixture(t,options);
    f.complete();
    const view=f.status();
    assert.equal(view.landing.state,'not_requested');
    assert.equal(view.landing.reason,reason);
    assert.match(view.landing.remedy,/Ask the owner/);
    assert(!view.obligations.some(o=>o.kind==='landing'));
    assert.equal(f.readCount(),options.observation==='wrong-patch'?1:0);
  }
});

test('E8 a confirmed exact owner branch and its one outbox commit with the report',t=>{
  const f=landingFixture(t), {db}=f.store;
  db.exec(`CREATE TEMP TRIGGER fail_landing BEFORE INSERT ON delegated_result_obligations WHEN NEW.kind='landing'
    BEGIN SELECT RAISE(ABORT,'landing fixture lost transaction'); END`);
  assert.throws(()=>f.complete(),/landing fixture lost transaction/);
  assert.deepEqual(counts(f.store),[0,0,0]);
  assert.equal(db.prepare("SELECT count(*) n FROM notifications WHERE request_id=? AND kind='wait'").get(f.id).n,0);
  db.exec('DROP TRIGGER fail_landing');
  const done=f.complete();
  f.reopen();
  assert.equal(f.complete().receipt_id,done.receipt_id);
  const view=f.status(), row=f.store.get(f.id);
  assert.equal(row.report.result,'exact retained result');
  assert.equal(view.landing.state,'published');
  assert.equal(view.landing.operation_id,f.id+'~1');
  assert.deepEqual(view.obligations.map(o=>[o.kind,o.state]),[['delivery','open'],['landing','done']]);
  assert.equal(view.obligations[0].operation_id,row.result_delivery.event_id);
  assert.deepEqual(counts(f.store),[1,1,2]);
});

test('E8 uncertain exact operation holds the terminal outbox and settles once from readback or at its original bound',t=>{
  for(const resolution of ['confirmed','unresolved']) {
    const f=landingFixture(t,{observation:'unresolved'});
    const first=f.complete();
    const event=f.store.get(f.id).result_delivery.event_id;
    assert.deepEqual(f.status().completion,{state:'provisional',pending:['landing']});
    assert.equal(f.store.claimWaiterDelivery(f.id,0),null);
    assert.equal(f.store.startAttempt(event),null,'the exact outbox cannot bypass the hold');
    assert.equal(f.store.verificationSettling(f.id),true);
    f.reopen();
    f.setObservation('wrong');
    f.setTime(f.deadline-1);
    assert.equal(f.complete().receipt_id,first.receipt_id);
    assert.equal(f.status().landing.state,'pending','another operation cannot settle this branch');
    assert.equal(f.store.claimWaiterDelivery(f.id,0),null);
    f.setObservation(resolution);
    if(resolution==='unresolved')f.setTime(f.deadline);
    assert.equal(f.status().landing.state,resolution==='confirmed'?'published':'indeterminate');
    assert.deepEqual(f.status().completion,{state:'terminal'});
    const attention=f.store.claimWaiterDelivery(f.id,0);
    assert.equal(attention.id,event);
    assert.equal(f.store.beginWaiterResponse(attention.id,attention.attempt_id),true);
    f.store.settleWaiterDelivery(attention.id,false,[],attention.attempt_id);
    f.reopen();
    f.setObservation('confirmed');
    assert.equal(f.store.claimWaiterDelivery(f.id,0),null);
    assert.equal(f.status().landing.state,resolution==='confirmed'?'published':'indeterminate');
    assert.equal(f.status().obligations.find(o=>o.kind==='delivery').state,'done');
  }
});

test('E8 keeps the original terminal and links one authorized late publication observation',t=>{
  const f=landingFixture(t,{observation:'unresolved',canonical:true});
  const first=f.complete();
  f.setTime(f.deadline);
  assert.equal(f.status().landing.state,'indeterminate');
  const event=f.store.get(f.id).result_delivery.event_id;
  const attention=f.store.claimWaiterDelivery(f.id,0);
  assert.equal(attention.id,event);
  assert.equal(f.store.beginWaiterResponse(attention.id,attention.attempt_id),true);
  f.store.settleWaiterDelivery(attention.id,false,[],attention.attempt_id);
  const prior=f.store.continuingEvents(f.id,owner,{limit:100}).next_cursor;
  const binding={installation:'fixture-poll-only',harness:'fixture-inbox'};
  const read=()=>f.store.readW2InboxPage(f.id,owner,binding,{limit:32});
  const ordinary=read();
  assert(ordinary.events.some(e=>e.kind==='completed'));
  assert.equal(f.store.acknowledgeW2InboxPage(f.id,owner,binding,ordinary).position,ordinary.through);
  assert.equal(f.status().landing.late_evidence,undefined);
  f.setTime(f.deadline+1);
  f.setObservation('confirmed');
  assert.equal(f.status().landing.late_evidence,undefined,'a callback alone is not a retained W3 receipt');
  const observation=f.recordLate();
  f.setObservation('wrong');
  assert.equal(f.status().landing.late_evidence,undefined);
  f.setObservation('confirmed');
  f.reopen();
  const result=f.status();
  assert.equal(result.landing.state,'indeterminate');
  assert.equal(result.completion.state,'terminal');
  assert.deepEqual(result.landing.late_evidence,{operation_id:f.id+'~1',revision:observation.revision,
    observed_at:new Date(f.deadline+1).toISOString(),disposition:'historical_exact_branch'});
  assert.equal(f.complete().receipt_id,first.receipt_id);
  f.reopen();
  assert.deepEqual(f.status().landing.late_evidence,result.landing.late_evidence);
  assert.equal(f.store.claimWaiterDelivery(f.id,0),null);
  assert.throws(()=>f.store.continuingEvents(f.id,'unrelated-owner',{after:prior}),/owner|not found/i);
  const notices=f.store.continuingEvents(f.id,owner,{after:prior}).events;
  assert.deepEqual(notices.map(x=>[x.kind,x.operation,x.revision]),[['publication_evidence',f.id+'~1',observation.revision]]);
  const page=read();
  assert.deepEqual(page.events.map(x=>[x.sequence,x.kind]),[[notices[0].seq,'publication_evidence']]);
  assert.equal(f.store.acknowledgeW2InboxPage(f.id,owner,binding,page).position,page.through);
  assert.deepEqual(read().events,[]);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM delegated_landing_corrections').get().n,1);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM publication_observations WHERE kind=\'branch_head\'').get().n,1);
});
