import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { withConsumer } from '../src/test-support/fixture-consumer.mjs';
import { Workspace } from '../src/workspace.mjs';
import { gitEnv } from '../src/git-env.mjs';
import { verifyMaterializedCandidate } from '../src/delegated-candidate-verifier.mjs';
import { createFirstPartyBuildCache } from '../src/delegated-build-output-cache.mjs';
import { FINISH_MATERIALIZATION, SEALED_PATCH_MAX_BYTES, materializeDelegatedCandidate, materializeDelegatedCandidateInWorker, recheckDelegatedCandidate, removeDelegatedCandidate, sweepDelegatedCandidateOrphans } from '../src/delegated-materialized-candidate.mjs';
import { readPrivateMaterializedCandidate, verificationObligationState } from '../src/delegated-results-store.mjs';
import { freezeRequirements, isCheckStillPermitted, readFrozenRequirements, recordFrozenRequirements, verificationLaunchRefusal } from '../src/delegated-frozen-requirements.mjs';
import { normalizeCheck } from '../src/projects.mjs';
import { scheduleCommittedVerification } from '../src/delegated-verification-followup.mjs';
import { parseHostBudget, runHostBudget } from '../src/host-budget.mjs';
import { hostReadiness } from '../src/execution.mjs';
import { workspaceRoot } from '../src/paths.mjs';
import { withRequesterLocalContext } from '../src/requester-local-context.mjs';
import { delegatedInputs } from '../src/delegated-receipts-store.mjs';
import { ownerReportProjection } from '../src/owner-report-return.mjs';
import { verificationEvidence } from '../src/forge-verification.mjs';

const subject='fixture-subject', worker='dot', sha='a'.repeat(64), lock='b'.repeat(64);
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dalan-delegated-receipts-'));
  const path=join(dir,'isolated.sqlite');
  let store=new Store(path);
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  return {get store(){return store;}, reopen(){store.settlement.drain();store.db.close();store=new Store(path);return store;}};
}
function start(store,id) {
  const payload={schema_version:1,request_id:id,brief:'Record local structured receipt fixtures',
    inputs:[],execution_scope:'implementation',expected_output:'fixture',scope_paths:['src']};
  store.submit(...withConsumer(Store,[payload,{mode:'none'},null,'fixture-owner',false,null,'normal',null,payload,null,worker,'worker'],'owner-digest'));
  return store.claim(id,'fixture',subject,10,null,worker,'first',10000);
}
// The bridge turns back the first blocked finish of a sealed patch once per claim (it should be filed as completed);
// these fixtures keep the blocked outcome, so they finish again as a worker that keeps its caveat does.
const finish=(store,id,claim,evidence=null)=>{
  const call=()=>store.finish(id,claim.claim_id,'blocked','reason: tests_not_runnable, diagnostic fixture','exact result',subject,evidence,worker);
  const first=call();
  return first?.reason==='sealed_patch_is_completed'?call():first;
};
const receipts=(store,id)=>store.get(id).report.delegated_result.receipts;
const evidence={patch_artifact:{artifact_id:'art_workspace_fixture',kind:'patch',size:17,sha256:sha},
  diff_bytes:17,diff_sha256:sha,diff_omissions_total:0};
function artifact(store,id,claim,{epoch=claim.epoch,sealed=1}={}) {
  store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,
    origin_claim_id,origin_epoch) VALUES(?,?,?,'patch','fixture-only',17,?,?,?,?,?)`)
    .run(evidence.patch_artifact.artifact_id,id,claim.claim_id,sha,sealed,store.stamp(),claim.claim_id,epoch);
}
function job(store,id,claim,{run='check-fixture',phase='check',facts=null,status='completed',hash=sha}={}) {
  const at=store.stamp();
  // No host process is launched. These are persisted metadata fixtures.
  store.db.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,delegated_finish_facts)
    VALUES(?,?,?,'unit',?,?,?,?)`).run(run,id,claim.claim_id,hash,status,at,facts===null?null:JSON.stringify(facts));
  if(phase) store.db.prepare(`INSERT INTO check_runs(id,request_id,claim_id,check_id,exit_code,timed_out,
    output_artifact_id,output_sha256,duration_ms,created_at,diff_sha256,phase)
    VALUES(?,?,?,'unit',0,0,'fixture-output',?,14,?,?,?)`).run(run,id,claim.claim_id,sha,at,hash,phase);
}
test('native workspace shape binds stored sealed artifacts and keeps receipts separate from verification',t=>{
  const {store}=fixture(t),id='receipt-all',claim=start(store,id);
  artifact(store,id,claim);
  const startAt=store.stamp();
  store.db.prepare('INSERT INTO offer_start_evidence(request_id,epoch,at) VALUES(?,?,?)').run(id,claim.epoch,startAt);
  job(store,id,claim,{run:'prior-patch-check',hash:lock,facts:{preparation:{state:'prepared',duration_ms:900},environment:{lock_sha256:sha},host_invoked:true}});
  job(store,id,claim,{run:'standalone-check'});
  job(store,id,claim,{run:'refused-before-launch',phase:null,status:'busy'});
  job(store,id,claim,{facts:{preparation:{state:'reused',duration_ms:7},environment:{lock_sha256:lock},host_invoked:true}});
  const done=finish(store,id,claim,evidence);
  assert.equal(finish(store,id,claim,evidence).receipt_id,done.receipt_id);
  const value=receipts(store,id);
  const result=store.get(id);
  assert.deepEqual(value.candidate,{artifact_id:evidence.patch_artifact.artifact_id,sha256:sha,size:17,diff_bytes:17,scope_paths:['src']});
  assert.deepEqual(value.environment,{check_run_id:'check-fixture',lock_sha256:lock});
  assert.deepEqual(value.preparation,{check_run_id:'check-fixture',state:'reused',duration_ms:7});
  assert.equal(value.plan,'none');
  assert.equal(value.queue.submitted_at,result.created_at);
  assert.equal(value.queue.claimed_at,result.claim.claimed_at);
  assert.equal(value.queue.first_action_at,startAt);
  assert.equal(value.queue.finished_at,result.report.created_at);
  assert.deepEqual(new Set(value.side_effects.check_run_ids),new Set(['prior-patch-check','standalone-check','check-fixture']));
  assert.deepEqual(value.delivery,{notification_id:result.result_delivery.event_id});
  assert.equal(result.report.delegated_result.verification.state,'not_run');
  assert.equal(result.report.delegated_result.not_applied.length,1);
  assert.equal(value.use,undefined);
  const accepted=store.decide(id,'accepted');
  assert.deepEqual(receipts(store,id).use,{decision:'accepted',at:accepted.at});
  const reservation=store.reserveApply(id);
  assert.deepEqual(receipts(store,id).use,{decision:'accepted',at:accepted.at},'a reservation is not an apply');
  const applied=store.confirmApply(id,{attempt:reservation.attempt});
  assert.deepEqual(receipts(store,id).use,{decision:'applied',at:applied.at});
  assert.equal(store.confirmApply(id,{attempt:reservation.attempt}).duplicate,true);
  assert.deepEqual(receipts(store,id).use,{decision:'applied',at:applied.at});
});

// M-477: the receipt names the plan frozen at admission; 'none' is only for a job with no frozen record.
test('receipt records the frozen owner plan, and its unavailability, instead of none',t=>{
  const repo='fixture/repo', unit={argv:['node','--test','scripts/example-test.mjs']};
  const owner={[repo]:{verification_plan:{id:'plan',version:1,checks:['unit'],acceptance_checks:['named/1']},
    checks:{unit,'named/1':unit}}};
  const frozen=fixture(t), id='receipt-plan', claim=start(frozen.store,id);
  frozen.store.transaction(()=>recordFrozenRequirements(frozen.store.db,id,freezeRequirements(
    {execution_scope:'implementation',inputs:[{github_repo:repo,base_sha:'a'.repeat(40)}],
     required_acceptance_checks:['named/1']},owner)));
  finish(frozen.store,id,claim);
  assert.deepEqual(receipts(frozen.store,id).plan,
    {repo,id:'plan',version:1,checks:['unit'],acceptance:['named/1']});
  const unavailable=fixture(t), id2='receipt-plan-unavailable', claim2=start(unavailable.store,id2);
  unavailable.store.transaction(()=>recordFrozenRequirements(unavailable.store.db,id2,
    {repo,plan_unavailable:'owner_plan_invalid'}));
  finish(unavailable.store,id2,claim2);
  assert.deepEqual(receipts(unavailable.store,id2).plan,{repo,plan_unavailable:'owner_plan_invalid'});
});
// R-026, R-028: a frozen record that is there but unreadable or malformed is typed as unavailable, never reported as no plan; a reason no reader
// recognizes is mapped to the typed fallback.
test('receipt never reports an existing but unreadable frozen record as no plan',t=>{
  const repo='fixture/repo';
  const cases=[
    ['rec-notobj','"just a string"',{repo:null,plan_unavailable:'owner_plan_invalid'}],
    ['rec-array','[]',{repo:null,plan_unavailable:'owner_plan_invalid'}],
    ['rec-empty',JSON.stringify({repo}),{repo,plan_unavailable:'owner_plan_invalid'}],
    ['rec-badplan',JSON.stringify({repo,plan:{id:7,checks:'x'},acceptance:[]}),{repo,plan_unavailable:'owner_plan_invalid'}],
    ['rec-foreign',JSON.stringify({repo,plan_unavailable:'stale_foreign_reason'}),{repo,plan_unavailable:'owner_plan_invalid'}],
    ['rec-known',JSON.stringify({repo,plan_unavailable:'owner_verification_config_unavailable'}),{repo,plan_unavailable:'owner_verification_config_unavailable'}]];
  for(const [id,fields,expected] of cases) {
    const {store}=fixture(t), claim=start(store,id);
    store.transaction(()=>store.db.prepare('INSERT INTO frozen_requirements(request_id,fields) VALUES(?,?)').run(id,fields));
    finish(store,id,claim);
    assert.deepEqual(receipts(store,id).plan,expected,id);
  }
  const {store}=fixture(t), claim=start(store,'rec-none');
  finish(store,'rec-none',claim);
  assert.equal(receipts(store,'rec-none').plan,'none','no frozen record at all is still none');
});
// M-477/S-29: a decision is per request, so its use receipt lands on every receipt row for the
// request rather than the single report a scalar subquery happens to pick.
test('later use is recorded on every receipt for the request, not one assumed report',t=>{
  const {store}=fixture(t),id='receipt-use-all',claim=start(store,id);
  finish(store,id,claim);
  store.db.exec('PRAGMA foreign_keys=OFF');
  store.db.prepare('INSERT INTO delegated_result_receipts(report_id,request_id,body) VALUES(?,?,?)')
    .run('report_second_fixture',id,'{}');
  store.db.exec('PRAGMA foreign_keys=ON');
  const accepted=store.decide(id,'accepted');
  const bodies=store.db.prepare('SELECT body FROM delegated_result_receipts WHERE request_id=? ORDER BY report_id')
    .all(id).map(row=>JSON.parse(row.body));
  assert.equal(bodies.length,2);
  for(const body of bodies) assert.deepEqual(body.use,{decision:'accepted',at:accepted.at});
});

test('unverified and stale-epoch descriptors are not candidate receipts',t=>{
  for(const shape of [{sealed:0},{otherEpoch:true}]) {
    const {store}=fixture(t),id='receipt-no-candidate',claim=start(store,id);
    artifact(store,id,claim,shape.otherEpoch?{epoch:claim.epoch+1}:shape);
    finish(store,id,claim,{...evidence,patch_artifact:{...evidence.patch_artifact,sealed:true}});
    const value=receipts(store,id);
    assert.equal(value.candidate,'none');
    assert.equal(value.environment,'none');
    assert.equal(value.preparation,'none');
    assert.equal(value.side_effects,'none');
    assert.equal(value.queue.first_action_at,null);
  }
});

test('failed preparation is recorded without claiming the check actually launched',t=>{
  const {store}=fixture(t),id='receipt-prep-failed',claim=start(store,id);
  artifact(store,id,claim);
  job(store,id,claim,{phase:null,status:'failed',facts:{preparation:{state:'failed',duration_ms:18},environment:null,host_invoked:false}});
  finish(store,id,claim,evidence);
  assert.deepEqual(receipts(store,id).preparation,{check_run_id:'check-fixture',state:'failed',duration_ms:18});
  assert.equal(receipts(store,id).side_effects,'none');
});

test('the busy settlement keeps prepared telemetry without claiming a host start',t=>{
  const {store}=fixture(t),id='receipt-prep-busy',claim=start(store,id);
  artifact(store,id,claim);
  job(store,id,claim,{phase:null,status:'running'});
  const result=Workspace.prototype.recordHostBudgetBusy.call({store},{check_busy:true,busy_retries:1},{
    requestId:id,claimId:claim.claim_id,checkId:'unit',checkRunId:'check-fixture',
    finishFacts:{preparation:{state:'prepared',duration_ms:11},environment:{lock_sha256:lock},host_invoked:false}
  });
  assert.equal(result.status,'busy');
  finish(store,id,claim,evidence);
  const value=receipts(store,id);
  assert.deepEqual(value.preparation,{check_run_id:'check-fixture',state:'prepared',duration_ms:11});
  assert.deepEqual(value.environment,{check_run_id:'check-fixture',lock_sha256:lock});
  assert.equal(value.side_effects,'none');
});

test('the side effects receipt keeps only the latest 32 observed check starts',t=>{
  const {store}=fixture(t),id='receipt-cap',claim=start(store,id);
  for(let i=0;i<36;i++) job(store,id,claim,{run:`check-${String(i).padStart(2,'0')}`});
  finish(store,id,claim);
  const side=receipts(store,id).side_effects;
  assert.equal(side.truncated,true);
  assert.equal(side.check_run_ids.length,32);
  assert.equal(side.check_run_ids[0],'check-04');
  assert.equal(side.check_run_ids.at(-1),'check-35');
});

test('a stored scope_paths value that is not a JSON array never fails a finish',t=>{
  const {store}=fixture(t),id='receipt-bad-scope',claim=start(store,id);
  artifact(store,id,claim);
  store.db.prepare("UPDATE assignments SET payload=json_set(payload,'$.scope_paths','[oops') WHERE request_id=?").run(id);
  assert.equal(finish(store,id,claim,evidence).duplicate,false);
  assert.equal(store.get(id).status,'finished');
  assert.ok(receipts(store,id));
});

test('receipt insert and later-use faults are transactionally atomic',t=>{
  const {store}=fixture(t),id='receipt-atomic',claim=start(store,id);
  store.db.exec(`CREATE TEMP TRIGGER fail_receipts BEFORE INSERT ON delegated_result_receipts
    BEGIN SELECT RAISE(ABORT,'receipt insert failed'); END;`);
  assert.throws(()=>finish(store,id,claim),/receipt insert failed/);
  for(const table of ['reports','delegated_results','delegated_result_obligations','delegated_result_receipts'])
    assert.equal(store.db.prepare('SELECT count(*) n FROM '+table).get().n,0,table);
  assert.equal(store.get(id).status,'claimed');
  store.db.exec('DROP TRIGGER fail_receipts');
  finish(store,id,claim);
  store.db.exec(`CREATE TEMP TRIGGER fail_use BEFORE UPDATE ON delegated_result_receipts
    BEGIN SELECT RAISE(ABORT,'use update failed'); END;`);
  assert.throws(()=>store.decide(id,'accepted'),/use update failed/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM decisions WHERE request_id=?').get(id).n,0);
  assert.equal(receipts(store,id).use,undefined);
});

test('schema 79 upgrade preserves preexisting results, receipts are not invented, and reopening is idempotent',t=>{
  const f=fixture(t),id='receipt-v79',claim=start(f.store,id);
  finish(f.store,id,claim);
  const snap=store=>['reports','delegated_results','delegated_result_obligations','notifications'].map(table=>
    store.db.prepare('SELECT * FROM '+table+' WHERE request_id=? ORDER BY rowid').all(id));
  const before=snap(f.store);
  f.store.db.exec('DROP TABLE delegated_result_receipts; ALTER TABLE check_jobs DROP COLUMN delegated_finish_facts; PRAGMA user_version=79;');
  for(let i=0;i<2;i++) {
    const store=f.reopen();
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,92);
    assert.deepEqual(snap(store),before);
    assert.equal(receipts(store,id),undefined);
    assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(),[]);
  }
  f.store.decide(id,'accepted');
  assert.equal(receipts(f.store,id),undefined);
});

function materializationFixture(t,{links=false}={}) {
  const scratch=realpathSync(mkdtempSync(join(tmpdir(),'dalan-materialization-')));
  const mirror=join(scratch,'local-repo'), root=join(scratch,'private'), workerWorkspace=join(scratch,'working');
  for(const directory of [mirror,root,workerWorkspace]) mkdirSync(directory,{mode:0o700});
  t.after(()=>rmSync(scratch,{recursive:true,force:true}));
  const git=(directory,...args)=>execFileSync('git',args,{cwd:directory,env:gitEnv(),encoding:'utf8'}).trimEnd();
  git(mirror,'init','--quiet','--template=','--object-format=sha1');
  writeFileSync(join(mirror,'example.txt'),'before\n');
  writeFileSync(join(mirror,'fixture.lock'),'lock-v1\n');
  git(mirror,'add','--','example.txt','fixture.lock');
  git(mirror,'-c','user.name=Fixture','-c','user.email=fixture@invalid','commit','--quiet','-m','base');
  let gitlink;
  if(links) {
    gitlink=git(mirror,'rev-parse','HEAD');
    symlinkSync('missing-target',join(mirror,'link'));
    git(mirror,'add','--','link');
    git(mirror,'update-index','--add','--cacheinfo','160000,'+gitlink+',submodule');
    git(mirror,'-c','user.name=Fixture','-c','user.email=fixture@invalid','commit','--quiet','-m','base with links');
  }
  const base_sha=git(mirror,'rev-parse','HEAD');
  writeFileSync(join(mirror,'example.txt'),'after\n');
  git(mirror,'add','--','example.txt');
  const expectedTree=git(mirror,'write-tree');
  const patch=Buffer.from(git(mirror,'diff','--cached','--binary')+'\n');
  writeFileSync(join(workerWorkspace,'example.txt'),'worker\n');
  const request={root,mirror,workerWorkspace,request_id:'fixture',report_id:'report_fixture',base_sha,patch,
    patch_sha256:createHash('sha256').update(patch).digest('hex')};
  return {root,workerWorkspace,expectedTree,request,git,gitlink};
}

test('the sealed patch materializes on its pinned base independently of subsequent worker edits',t=>{
  const {root,workerWorkspace,request,expectedTree}=materializationFixture(t);
  const {candidate,reason}=materializeDelegatedCandidate({...request,areaCoverageRevision:'fixture-revision'});
  assert.equal(reason,null);
  assert.equal(candidate.git_tree,expectedTree);
  assert.equal(readFileSync(join(candidate.materialized_path,'example.txt'),'utf8'),'after\n');
  assert.equal(candidate.base_sha,request.base_sha);
  assert.equal(candidate.patch_sha256,request.patch_sha256);
  assert.deepEqual(candidate.changed_path_receipt,{request_id:request.request_id,report_id:request.report_id,
    base:request.base_sha,tree:expectedTree,tree_digest:candidate.tree_digest,patch_sha256:request.patch_sha256,
    complete:true,planRevision:'fixture-revision',changes:[{path:'example.txt',kind:'modified_regular'}]});
  assert.ok(candidate.materialized_path.startsWith(root+'/candidate-'));
  writeFileSync(join(workerWorkspace,'example.txt'),'worker finished earlier\n');
  assert.deepEqual(recheckDelegatedCandidate(root,candidate),{ok:true,tree_digest:candidate.tree_digest});
  writeFileSync(join(candidate.materialized_path,'example.txt'),'mutated\n');
  assert.equal(recheckDelegatedCandidate(root,candidate).reason,'candidate_changed');
  assert.equal(removeDelegatedCandidate(root,{materialized_path:workerWorkspace}),false);
  assert.equal(removeDelegatedCandidate(root,candidate),true);
  assert.deepEqual(readdirSync(root),[]);
});

function executionDigestOfCopy(root, candidate) {
  const dest=join(root,`execution-${randomUUID()}`);
  cpSync(candidate.materialized_path,dest,{recursive:true,verbatimSymlinks:true,
    filter:source=>basename(source)!=='.git'});
  return dest;
}

function supervisorDigest(directory) {
  const helper=fileURLToPath(new URL('../src/host-budget-content-digest.py',import.meta.url));
  const script=[
    'import importlib.util, sys',
    'spec=importlib.util.spec_from_file_location("e5_digest", sys.argv[1])',
    'module=importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    'print(module.execution_input_sha256(sys.argv[2]))',
  ].join('\n');
  return execFileSync('python3',['-I','-B','-c',script,helper,directory],{encoding:'utf8'}).trim();
}

test('a real private directory copy has the candidate execution source seal',t=>{
  const {root,request}=materializationFixture(t);
  const {candidate}=materializeDelegatedCandidate(request);
  assert.match(candidate.execution_input_sha256,/^[a-f0-9]{64}$/);
  const same=executionDigestOfCopy(root,candidate);
  assert.equal(supervisorDigest(same),candidate.execution_input_sha256);
  const different=executionDigestOfCopy(root,candidate);
  writeFileSync(join(different,'example.txt'),'different fixture content');
  assert.notEqual(supervisorDigest(different),candidate.execution_input_sha256);
  assert.equal(recheckDelegatedCandidate(root,candidate).ok,true,'copies do not change the sealed original');
});

const attestationHostReady=process.platform==='linux'&&process.env.DALAN_HOST_CHECKS==='1'&&hostReadiness().ready;
test('the host input gate permits the matching copy and refuses a different one before launch',{skip:!attestationHostReady},async t=>{
  const {root,request}=materializationFixture(t);
  const {candidate}=materializeDelegatedCandidate(request);
  const phases=[{name:'check',argv:['/runtime/node','-e','process.exit(0)']}];
  const receiptDir=join(root,'receipts');
  const check=(dir,extra={})=>runHostBudget({dir,phases,budgets:parseHostBudget(),
    checkRunId:`check_${randomUUID()}`,receiptDir,...extra});
  const expected={executionInputSha256:candidate.execution_input_sha256};
  const matching=await check(candidate.materialized_path,expected);
  assert.equal(matching.executionInputSha256,candidate.execution_input_sha256);
  assert.equal(matching.phases[0].exit.code,0);
  assert.equal(matching.stop.verified,true);
  const different=executionDigestOfCopy(root,candidate);
  writeFileSync(join(different,'example.txt'),'different fixture content');
  const mismatching=await check(different,expected);
  assert.equal(mismatching.error,'host_execution_input_mismatch');
  assert.deepEqual(mismatching.phases,[]);
  const ordinary=await check(different);
  assert.equal(ordinary.phases[0].exit.code,0);
  assert.equal(Object.hasOwn(ordinary,'executionInputSha256'),false);
});
test('an invalid patch leaves no materialized directory and provides a bounded reason',t=>{
  const {root,request}=materializationFixture(t);
  const patch=Buffer.from(request.patch.toString().replace('-before\n','-unrelated\n'));
  assert.deepEqual(materializeDelegatedCandidate({...request,patch}),{candidate:null,reason:'sealed_patch_invalid'});
  const patch_sha256=createHash('sha256').update(patch).digest('hex');
  assert.deepEqual(materializeDelegatedCandidate({...request,patch,patch_sha256}),
    {candidate:null,reason:'patch_does_not_apply'});
  assert.deepEqual(readdirSync(root),[]);
});

test('materialization accepts a sealed patch above the old 16 MiB limit and refuses one above the seal cap',t=>{
  const {root,request,git}=materializationFixture(t);
  const lines=n=>'x'.repeat(63)+'\n';
  writeFileSync(join(request.mirror,'example.txt'),lines().repeat(17*2**14)); // about 17 MiB
  git(request.mirror,'add','--','example.txt');
  const patch=execFileSync('git',['diff','--cached','--binary'],{cwd:request.mirror,env:gitEnv(),maxBuffer:64*2**20});
  assert.ok(patch.length>16*2**20&&patch.length<=SEALED_PATCH_MAX_BYTES,'fixture sits between the old and the shared cap');
  const result=materializeDelegatedCandidate({...request,patch,patch_sha256:createHash('sha256').update(patch).digest('hex')});
  assert.equal(result.reason,null);
  assert.equal(removeDelegatedCandidate(root,result.candidate),true);
  const oversized=Buffer.alloc(SEALED_PATCH_MAX_BYTES+1,97);
  assert.deepEqual(materializeDelegatedCandidate({...request,patch:oversized,patch_sha256:createHash('sha256').update(oversized).digest('hex')}),
    {candidate:null,reason:'sealed_patch_invalid'});
});

for(const scenario of ['exact','unappliable','changed','planned-pass','planned-withdrawn','planned-mutated','deleted']) {
  test(`finish stores the candidate result atomically (${scenario})`,async t=>{
    const {root,request,expectedTree,workerWorkspace}=materializationFixture(t);
    const {store}=fixture(t), id='materialized-finish';
    const claim=start(store,id), report_id=`report_${randomUUID()}`;
    const repo='fixture/repo';
    const ownerConfig={[repo]:{verification_plan:{id:'owner-plan',version:1,checks:['unit'],acceptance_checks:['unit']},
      checks:{unit:{argv:['node','--test','scripts/example-test.mjs']}}}};
    if(scenario.startsWith('planned-')) {
      const accepted=freezeRequirements({execution_scope:'implementation',
        inputs:[{github_repo:repo,base_sha:request.base_sha}],
        ...(scenario==='planned-pass'?{required_acceptance_checks:['unit']}:{})},ownerConfig);
      store.transaction(()=>recordFrozenRequirements(store.db,id,accepted));
    }
    const patch=scenario==='unappliable'?Buffer.from(request.patch.toString().replace('-before\n','-unrelated\n')):request.patch;
    const patch_sha256=createHash('sha256').update(patch).digest('hex');
    assert.equal(store.db.isTransaction,false);
    const prepared={request_id:id,claim_id:claim.claim_id,epoch:claim.epoch,report_id,
      base_sha:request.base_sha,patch_sha256,
      ...materializeDelegatedCandidate({...request,request_id:id,report_id,patch,patch_sha256})};
    const finalBytes=scenario==='changed'?Buffer.from('a different final candidate'):patch;
    const finalHash=createHash('sha256').update(finalBytes).digest('hex');
    const ready={artifact_id:'art_candidate_final',kind:'patch',size:finalBytes.length,sha256:finalHash};
    store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,
      origin_claim_id,origin_epoch) VALUES(?,?,?,'patch','fixture-only',?,?,1,?,?,?)`)
      .run(ready.artifact_id,id,claim.claim_id,ready.size,ready.sha256,store.stamp(),claim.claim_id,claim.epoch);
    // This claim was already turned back once for finishing a sealed patch as blocked, so the blocked finish is accepted.
    store.db.prepare('INSERT INTO owner_notes(id,request_id,at,text) VALUES(?,?,?,?)').run(`note_bridge_patch_${claim.claim_id}`,id,store.stamp(),'fixture turn-back');
    const done=store.finish(id,claim.claim_id,'blocked','reason: tests_not_runnable, fixture',
      'artifact candidate fixture',subject,null,worker,null,()=>{
        assert.equal(store.db.isTransaction,true);
        return {base_sha:request.base_sha,diff_sha256:finalHash,diff_bytes:ready.size,diff_omissions_total:0,
          patch_artifact:ready,[FINISH_MATERIALIZATION]:prepared};
      });
    const report=store.get(id).report, projected=report.delegated_result.candidate;
    assert.equal(done.receipt_id,report_id);
    assert.equal(report.delegated_result.verification.state,'not_run');
    assert.equal(projected.materialized_path,undefined,'public report does not disclose private local directories');
    if(scenario==='exact'||scenario==='deleted'||scenario.startsWith('planned-')) {
      assert.equal(projected.state,'materialized');
      assert.equal(projected.git_tree,expectedTree);
      assert.equal(projected.tree_digest,prepared.candidate.tree_digest);
      const saved=readPrivateMaterializedCandidate(store.db,id);
      assert.equal(saved.artifact_id,ready.artifact_id);
      assert.equal(saved.materialized_path,prepared.candidate.materialized_path);
      if(scenario==='deleted') {
        // R-133: the owner's delete takes the receipts body and the materialized copy of the job's source tree with it.
        const body=()=>store.db.prepare('SELECT body FROM delegated_result_receipts WHERE report_id=?').get(report_id).body;
        assert.notEqual(body(),'{}');
        assert.ok(existsSync(saved.materialized_path));
        store.deleteJob(id,'fixture-owner');
        assert.equal(body(),'{}');
        assert.equal(readPrivateMaterializedCandidate(store.db,id),null,'the stored result no longer names the directory');
        assert.equal(Workspace.prototype.removeDeletedCandidate.call({verificationInFlight:new Set([id])},id,saved,root),false,'a running check keeps its copy for the sweep');
        assert.equal(Workspace.prototype.removeDeletedCandidate.call({},id,saved,root),true);
        assert.equal(existsSync(saved.materialized_path),false,'the copy of the source tree is gone with the job');
        return;
      }
      const obligation=()=>store.db.prepare("SELECT state,receipt FROM delegated_result_obligations WHERE report_id=? AND kind='verification'").get(report_id);
      const current=scenario==='planned-withdrawn'?{}:ownerConfig;
      const frozen=readFrozenRequirements(store.db,id);
      let calls=0;
      const pending=scheduleCommittedVerification(store,{requestId:id,reportId:report_id,
        readRequirements:()=>frozen,stillPermitted:check=>isCheckStillPermitted(frozen,current,check),
        readTreeDigest:()=>recheckDelegatedCandidate(root,saved).tree_digest,
        runCheck:async ({materialized_path})=>{
          calls++;
          assert.equal(materialized_path,saved.materialized_path);
          assert.equal(obligation().state,'open');
          assert.equal(store.get(id).report.delegated_result.verification.state,'not_run');
          if(scenario==='planned-mutated') writeFileSync(join(materialized_path,'example.txt'),'altered during check');
          const execution_input_sha256=scenario==='planned-pass'?supervisorDigest(executionDigestOfCopy(root,saved)):undefined;
          return {state:'exited',exit_code:0,execution_input_sha256};
        }
      });
      assert.equal(obligation()?.state,frozen?'open':undefined,'the committed finish includes the frozen obligation');
      if(scenario==='exact') {
        assert.equal(pending,null,'no frozen owner requirements');
        assert.deepEqual(store.get(id).report.delegated_result,report.delegated_result);
        assert.equal(calls,0);
      } else {
        await pending;
        const savedResult=store.get(id).report.delegated_result;
        const passed=scenario==='planned-pass';
        // Owner leg settles by reason, not as a failed worker, and is recorded
        // on the obligation row without rewriting the intake result/receipts.
        assert.equal(obligation().state,passed?'done':scenario==='planned-withdrawn'?'refused':'indeterminate');
        const leg=JSON.parse(obligation().receipt);
        assert.equal(leg.verification.state,passed?'passed':'not_run');
        assert.equal(JSON.parse(store.db.prepare('SELECT fields FROM delegated_results WHERE report_id=?').get(report_id).fields).verification.state,
          'not_run','intake verification is not rewritten');
        // What a reader sees is the settled leg over the intake record (v3:48): passed reads passed and publication finds the receipts.
        assert.equal(savedResult.verification.state,leg.verification.state);
        assert.equal(savedResult.verification.reason,leg.verification.reason);
        assert.deepEqual(savedResult.receipts.e5_check_runs,leg.receipts);
        assert.equal(calls,scenario==='planned-withdrawn'?0:1);
        assert.equal(leg.receipts.length,calls);
        if(calls) {
          assert.equal(leg.receipts[0].candidate_tree_digest,saved.tree_digest);
          if(passed) {
            assert.equal(leg.receipts[0].execution_input_sha256,saved.execution_input_sha256);
            assert.equal(leg.receipts[0].immutable_input_snapshot,'verified');
          }
          assert.equal(leg.receipts[0].state,passed?'passed':'not_run');
        } else assert.equal(leg.verification.checks[0].reason,'permission_withdrawn');
        if(passed) {
          assert.equal(savedResult.verification.checks[0].check_run_id,savedResult.verification.acceptance[0].check_run_id);
          assert.equal(store.get(id).use_states.verified.value,true);
          assert.equal(verificationEvidence(store.get(id)).label,'bridge_verified');
          assert.equal(store.get(id).use_states.used.value,false,'owner verification did not consume or use the result');
          const amend=store.db.prepare("UPDATE delegated_result_obligations SET receipt=? WHERE report_id=? AND kind='verification'");
          try {
            for(const changed of [
              [],
              leg.receipts.map(row=>({...row,candidate_tree_digest:'f'.repeat(64)})),
              leg.receipts.map(row=>({...row,end_tree_digest:'f'.repeat(64)})),
              leg.receipts.map(row=>({...row,request_id:'other-request'})),
              leg.receipts.map(row=>({...row,report_id:'other-report'})),
              leg.receipts.map(row=>({...row,plan_id:'other-owner-plan'})),
              leg.receipts.map(row=>({...row,execution_input_sha256:'e'.repeat(64)})),
            ]) {
              amend.run(JSON.stringify({...leg,receipts:changed}),report_id);
              const read=store.get(id);
              assert.equal(read.report.receipt_id,report_id);
              assert.equal(read.report.result,report.result);
              assert.equal(read.report.delegated_result.verification.state,'not_run');
              assert.equal(read.report.delegated_result.verification.reason,'verification_receipt_mismatch');
              assert.equal(read.report.delegated_result.obligations.find(row=>row.kind==='verification').receipt.verification,undefined);
              assert.equal(read.report.delegated_result.receipts.e5_check_runs,undefined);
              assert.equal(read.use_states.verified.value,false);
              assert.equal(verificationEvidence(read).label,'not_run');
              assert.equal(read.use_states.used.value,false);
            }
          } finally { amend.run(JSON.stringify(leg),report_id); }
          assert.equal(store.get(id).report.delegated_result.verification.state,'passed');
        }
      }
      if(scenario==='exact') {
        const crashed=join(root,'candidate-crash'), active=join(root,'candidate-active');
        const unrelated=join(root,'other'), link=join(root,'candidate-link');
        for(const dir of [crashed,active,unrelated]) {
          mkdirSync(dir,{mode:0o700});
          writeFileSync(join(dir,'partial'),'left behind');
        }
        symlinkSync(workerWorkspace,link,'dir');
        // M-478: a materialized candidate is live only while its verification
        // obligation is unsettled; once settled the sweep may reclaim it.
        store.db.prepare(`INSERT INTO delegated_result_obligations
          (report_id,request_id,kind,state,operation_id,receipt,created_at,updated_at)
          VALUES(?,?,'verification','open',?,NULL,?,?)`)
          .run(report_id,id,report_id+':verification',store.stamp(),store.stamp());
        const building=new Set(['candidate-active']);
        assert.equal(await sweepDelegatedCandidateOrphans(root,store.db,building),1);
        assert.equal(existsSync(crashed),false);
        for(const dir of [active,unrelated,link,saved.materialized_path]) assert.ok(existsSync(dir),dir);
        building.clear();
        assert.equal(await sweepDelegatedCandidateOrphans(root,store.db,building),1);
        assert.equal(existsSync(active),false);
        assert.ok(existsSync(saved.materialized_path));
        store.db.prepare(`UPDATE delegated_result_obligations SET state='done'
          WHERE report_id=? AND kind='verification'`).run(report_id);
        assert.equal(await sweepDelegatedCandidateOrphans(root,store.db,building),1,
          'settled candidate is reclaimed, not protected forever');
        assert.equal(existsSync(saved.materialized_path),false);
        assert.equal(readFileSync(join(workerWorkspace,'example.txt'),'utf8'),'worker\n');
      }
      assert.equal(removeDelegatedCandidate(root,saved),true);
      assert.equal(readFileSync(join(workerWorkspace,'example.txt'),'utf8'),'worker\n');
    } else {
      assert.deepEqual(projected,{state:'none',reason:scenario==='changed'?'candidate_changed':'patch_does_not_apply'});
      assert.equal(readPrivateMaterializedCandidate(store.db,id),null);
    }
  });
}

test('background materialization takes a sealed fixture snapshot off the finish event loop',async t=>{
  const {root,request}=materializationFixture(t);
  const pending=materializeDelegatedCandidateInWorker({...request,directory_name:'candidate-reserved'});
  assert.ok(pending instanceof Promise);
  const {candidate,reason}=await pending;
  assert.equal(reason,null);
  assert.equal(candidate.materialized_path,join(root,'candidate-reserved'));
  assert.equal(readFileSync(join(candidate.materialized_path,'example.txt'),'utf8'),'after\n');
  assert.equal(recheckDelegatedCandidate(root,candidate).ok,true);
});

test('a frozen launch must use the exact owner command, a host grant and no install',()=>{
  const repo='fixture/repo';
  const unit={argv:['node','--test','scripts/example-test.mjs']};
  const withInstall={argv:['node','--test','scripts/unit-test.mjs'],install_argv:['node','prepare-fixture.mjs']};
  const config={[repo]:{verification_plan:{id:'plan',version:1,checks:['unit','named/1','prepared']},
    checks:{unit,'named/1':unit,prepared:withInstall}}};
  const frozen=freezeRequirements({execution_scope:'implementation',inputs:[{github_repo:repo,base_sha:'a'.repeat(40)}]},config);
  const spec=normalizeCheck(unit,'unit');
  assert.equal(verificationLaunchRefusal(frozen,'unit','host',spec),null);
  assert.equal(verificationLaunchRefusal(frozen,'unit','worker',spec),'host_execution_not_admitted');
  assert.equal(verificationLaunchRefusal(frozen,'named/1','host',normalizeCheck(unit,'named/1')),'verification_definition_changed');
  assert.equal(verificationLaunchRefusal(frozen,'unit','host',{...spec,argv:['node','different-fixture.mjs']}),'verification_definition_changed');
  assert.equal(verificationLaunchRefusal(frozen,'prepared','host',normalizeCheck(withInstall,'prepared')),'verification_install_unsupported');
});

test('a crash-equivalent or full materialization slots settle visible obligations without executing checks',t=>{
  for(const mode of ['startup','at-capacity']) {
    const {store}=fixture(t), id='frozen-'+mode, claim=start(store,id);
    const repo='fixture/repo', owner={[repo]:{verification_plan:{id:'plan',version:1,checks:['unit']},
      checks:{unit:{argv:['node','--test','scripts/example-test.mjs']}}}};
    const requirements=freezeRequirements({execution_scope:'implementation',inputs:[{github_repo:repo,base_sha:'a'.repeat(40)}]},owner);
    store.transaction(()=>recordFrozenRequirements(store.db,id,requirements));
    artifact(store,id,claim);
    const receipt=finish(store,id,claim,evidence);
    const result=()=>store.get(id).report.delegated_result;
    const obligation=()=>result().obligations.find(o=>o.kind==='verification');
    assert.equal(obligation().state,'open');
    const workspace=Object.assign(Object.create(Workspace.prototype),{store,
      materializationInFlight:new Set(['fixture-first','fixture-second'])});
    if(mode==='startup') workspace.recoverUnmaterializedVerification();
    else assert.equal(workspace.scheduleCommittedMaterialization(id,receipt.receipt_id,()=>{throw new Error('unexpected host launch');}),null);
    assert.equal(obligation().state,'failed');
    assert.equal(result().verification.state,'not_run');
    assert.equal(result().verification.reason,mode==='startup'?'verification_materialization_interrupted':'verification_materialization_not_scheduled');
  }
});
test('a frozen job that sealed no change settles as nothing to check, not a materialization failure',async t=>{
  const {store}=fixture(t), id='frozen-no-change';
  const claim=start(store,id), repo='fixture/repo';
  const owner={[repo]:{verification_plan:{id:'plan',version:1,checks:['unit']},
    checks:{unit:{argv:['node','--test','scripts/example-test.mjs']}}}};
  store.transaction(()=>recordFrozenRequirements(store.db,id,
    freezeRequirements({execution_scope:'implementation',inputs:[{github_repo:repo,base_sha:'a'.repeat(40)}]},owner)));
  store.db.prepare('INSERT INTO workspaces(request_id,claim_id,base_sha,path,created_at) VALUES(?,?,?,?,?)')
    .run(id,claim.claim_id,'a'.repeat(40),join(workspaceRoot(),'worktrees',id),store.stamp());
  const receipt=finish(store,id,claim);
  const result=()=>store.get(id).report.delegated_result;
  // Settled at intake (M-342); the later materialization pass changes nothing.
  assert.equal(result().verification.reason,'no_change_to_check');
  const workspace=Object.assign(Object.create(Workspace.prototype),{store});
  let launched=false;
  assert.equal(await workspace.scheduleCommittedMaterialization(id,receipt.receipt_id,async()=>{launched=true;return null;}),null);
  assert.equal(launched,false);
  assert.deepEqual([result().verification.state,result().verification.reason],['not_run','no_change_to_check']);
  assert.equal(result().obligations.find(o=>o.kind==='verification'),undefined);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM delegated_result_obligations WHERE report_id=? AND kind='verification'").get(receipt.receipt_id).n,0);
  // Earlier versions recorded a no-change refusal. Keep that durable row but do not display it as an obligation.
  const at=store.stamp();
  store.db.prepare(`INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,receipt,created_at,updated_at)
    VALUES(?,?,'verification','refused',?,?,?,?)`).run(receipt.receipt_id,id,receipt.receipt_id+':verification',JSON.stringify({state:'not_run',reason:'no_change_to_check'}),at,at);
  assert.equal(result().verification.reason,'no_change_to_check');
  assert.equal(result().obligations.find(o=>o.kind==='verification'),undefined);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM delegated_result_obligations WHERE report_id=? AND kind='verification'").get(receipt.receipt_id).n,1);
});
// M-342: an owner check needs a candidate. Without one the result settles at intake, so it never reads pending.
test('a frozen job with no candidate to check settles at intake as typed not_run',async t=>{
  for(const shape of ['completed-zero-diff','blocked-no-patch','unmaterialized']) await t.test(shape,t=>{
    const {store}=fixture(t), id='frozen-nothing-'+shape;
    const claim=start(store,id), repo='fixture/repo';
    const owner={[repo]:{verification_plan:{id:'plan',version:1,checks:['unit']},
      checks:{unit:{argv:['node','--test','scripts/example-test.mjs']}}}};
    store.transaction(()=>recordFrozenRequirements(store.db,id,
      freezeRequirements({execution_scope:'implementation',inputs:[{github_repo:repo,base_sha:'a'.repeat(40)}]},owner)));
    let expected='no_change_to_check';
    if(shape==='completed-zero-diff')
      store.finish(id,claim.claim_id,'completed','made no change','exact result',subject,
        {diff_sha256:sha,diff_bytes:0,diff_omissions_total:0},worker);
    else if(shape==='blocked-no-patch') finish(store,id,claim);
    else {
      artifact(store,id,claim);
      const base_sha='c'.repeat(40);
      const prepared={request_id:id,claim_id:claim.claim_id,epoch:claim.epoch,report_id:`report_${randomUUID()}`,
        base_sha,patch_sha256:sha,candidate:null,reason:'patch_does_not_apply'};
      finish(store,id,claim,{...evidence,base_sha,[FINISH_MATERIALIZATION]:prepared});
      expected='patch_does_not_apply';
    }
    const result=store.get(id).report.delegated_result;
    assert.deepEqual([result.verification.state,result.verification.reason],['not_run',expected],shape);
    const obligation=result.obligations.find(o=>o.kind==='verification');
    // R-136: an unrun check is not a failed one; intake maps it as the owner check's follow-up does.
    if(expected==='no_change_to_check') assert.equal(obligation,undefined,shape);
    else assert.deepEqual([obligation?.state,obligation?.receipt],['refused',{state:'not_run',reason:expected}],shape);
    assert.equal(store.verificationSettling(id),false,shape);
  });
});
test('a frozen job with a sealed candidate still opens its owner check',t=>{
  const {store}=fixture(t), id='frozen-candidate', claim=start(store,id), repo='fixture/repo';
  const owner={[repo]:{verification_plan:{id:'plan',version:1,checks:['unit']},
    checks:{unit:{argv:['node','--test','scripts/example-test.mjs']}}}};
  store.transaction(()=>recordFrozenRequirements(store.db,id,
    freezeRequirements({execution_scope:'implementation',inputs:[{github_repo:repo,base_sha:'a'.repeat(40)}]},owner)));
  artifact(store,id,claim);
  finish(store,id,claim,evidence);
  const result=store.get(id).report.delegated_result;
  assert.equal(result.verification.reason,'verification_pending');
  assert.equal(result.obligations.find(o=>o.kind==='verification')?.state,'open');
  assert.equal(store.verificationSettling(id),true);
});
test('a frozen job result reaches no requester route until its owner check settles',t=>{
  const {store}=fixture(t), id='frozen-held-delivery';
  const claim=start(store,id), repo='fixture/repo';
  const owner={[repo]:{verification_plan:{id:'plan',version:1,checks:['unit']},
    checks:{unit:{argv:['node','--test','scripts/example-test.mjs']}}}};
  store.transaction(()=>recordFrozenRequirements(store.db,id,
    freezeRequirements({execution_scope:'implementation',inputs:[{github_repo:repo,base_sha:'a'.repeat(40)}]},owner)));
  artifact(store,id,claim);
  const receipt=finish(store,id,claim,evidence);
  const delivery=store.db.prepare(`SELECT n.id,n.kind FROM delegated_result_obligations o JOIN notifications n ON n.id=o.operation_id
    WHERE o.report_id=? AND o.kind='delivery'`).get(receipt.receipt_id);
  assert.ok(delivery);
  const pushed=()=>store.due().some(row=>row.id===delivery.id);
  assert.equal(pushed(),false);
  assert.equal(store.claimWaiterDelivery(id,0),null);
  assert.equal(store.verificationSettling(id),true);
  const workspace=Object.assign(Object.create(Workspace.prototype),{store});
  workspace.finishVerificationNotRun(id,receipt.receipt_id,'verification_materialization_not_scheduled');
  assert.equal(store.verificationSettling(id),false);
  assert.equal(store.get(id).report.delegated_result.verification.reason,'verification_materialization_not_scheduled');
  if(delivery.kind!=='wait') assert.equal(pushed(),true);
  assert.equal(store.claimWaiterDelivery(id,0)?.id,delivery.id);
});
test('materialization cannot start without a matching durable report receipt',async t=>{
  const {store}=fixture(t),id='materialize-no-report';
  start(store,id);
  const workspace=Object.assign(Object.create(Workspace.prototype),{store});
  let launched=false;
  const missing=workspace.scheduleCommittedMaterialization(id,'report-no-commit',async()=>{launched=true;return null;});
  assert.ok(missing instanceof Promise);
  assert.equal(await missing,null);
  assert.equal(launched,false);
  assert.equal(store.db.prepare('SELECT count(*) n FROM artifacts WHERE request_id=?').get(id).n,0);
});

test('the seal rejects exact Git metadata and tree changes before interpreting config',t=>{
  const {root,request}=materializationFixture(t);
  const {candidate}=materializeDelegatedCandidate(request);
  assert.ok(candidate);
  for(const name of ['config','index','HEAD']) {
    const file=join(candidate.materialized_path,'.git',name), before=readFileSync(file);
    writeFileSync(file,Buffer.concat([before,Buffer.from('\n')]));
    assert.equal(recheckDelegatedCandidate(root,candidate).ok,false,name);
    writeFileSync(file,before);
    assert.equal(recheckDelegatedCandidate(root,candidate).ok,true,name);
  }
  assert.equal(recheckDelegatedCandidate(root,{...candidate,git_tree:'0'.repeat(40)}).ok,false);
});

test('raw symlinks and gitlinks are sealed without following or initializing them',t=>{
  const {root,request,expectedTree,git,gitlink}=materializationFixture(t,{links:true});
  const {candidate,reason}=materializeDelegatedCandidate(request);
  assert.equal(reason,null);
  assert.equal(candidate.git_tree,expectedTree);
  const link=join(candidate.materialized_path,'link');
  assert.equal(readlinkSync(link),'missing-target');
  assert.deepEqual(readdirSync(join(candidate.materialized_path,'submodule')),[]);
  assert.equal(recheckDelegatedCandidate(root,candidate).ok,true);
  git(candidate.materialized_path,'update-index','--cacheinfo','160000,'+request.base_sha+',submodule');
  assert.equal(recheckDelegatedCandidate(root,candidate).ok,false);
  git(candidate.materialized_path,'update-index','--cacheinfo','160000,'+gitlink+',submodule');
  // A real Git command can also rewrite index cache metadata. Make a fresh
  // candidate to independently test only the symlink bytes.
  const fresh=materializeDelegatedCandidate(request).candidate;
  const otherLink=join(fresh.materialized_path,'link');
  unlinkSync(otherLink);
  symlinkSync('another-target',otherLink);
  assert.equal(recheckDelegatedCandidate(root,fresh).ok,false);
});

test('a renameable root ancestor, overlapping mirror, or missing cleanup root fails closed',t=>{
  const {root,request}=materializationFixture(t);
  const other=join(root,'embedded-mirror');
  mkdirSync(other,{mode:0o700});
  assert.equal(materializeDelegatedCandidate({...request,mirror:other}).reason,'candidate_root_not_private');
  const shared=join(root,'..','shared'), nested=join(shared,'nested');
  mkdirSync(shared,{mode:0o777});
  chmodSync(shared,0o777);
  mkdirSync(nested,{mode:0o700});
  assert.equal(materializeDelegatedCandidate({...request,root:nested}).candidate,null);
  const {candidate}=materializeDelegatedCandidate(request);
  assert.equal(removeDelegatedCandidate(join(root,'missing'),candidate),false);
  assert.equal(removeDelegatedCandidate(root,candidate),true);
  assert.equal(removeDelegatedCandidate(root,candidate),true);
});

function sealedFixture(t) {
  const {root,request,workerWorkspace}=materializationFixture(t);
  const {candidate,reason}=materializeDelegatedCandidate(request);
  assert.equal(reason,null);
  const readTreeDigest=seal=>{
    // The verifier passes its identity envelope, not the full private
    // materializer record. Preserve the Git tree from the same exact seal.
    for(const field of ['request_id','report_id','base_sha','patch_sha256','tree_digest','materialized_path'])
      assert.equal(seal[field],candidate[field],field);
    return recheckDelegatedCandidate(root,candidate).tree_digest;
  };
  return {candidate,request,root,workerWorkspace,readTreeDigest};
}
const plan=(checks,acceptance=[])=>({plan:{id:'owner-plan',version:1,checks},acceptance});
function tinyCandidateCheck(cwd,expected,mutate=false) {
  const command="const fs=require('node:fs'); const ok=fs.readFileSync('example.txt','utf8').trim()===process.argv[1]; if(process.argv[2]==='true') fs.writeFileSync('example.txt','changed during check\\n'); process.exit(ok?0:3);";
  const status=spawnSync(process.execPath,['-e',command,expected,String(mutate)],{cwd,env:gitEnv(),timeout:5000}).status;
  assert.ok(Number.isInteger(status),'native fixture command must exit');
  return {state:'exited',exit_code:status};
}

test('E5 counts every required and acceptance check, not just the green shard',async t=>{
  const sealed=sealedFixture(t);
  const called=[];
  const runCheck=({materialized_path,check_id})=>{
    called.push(check_id);
    const execution_input_sha256=supervisorDigest(executionDigestOfCopy(sealed.root,sealed.candidate));
    return {...tinyCandidateCheck(materialized_path,check_id==='reject'?'unexpected':'after'),execution_input_sha256};
  };
  const run=(frozen,stillPermitted=()=>true)=>verifyMaterializedCandidate({...sealed,frozen,stillPermitted,runCheck});
  const missing=await run(plan(['green','withdrawn']),id=>id!=='withdrawn');
  assert.equal(missing.receipts[0].state,'passed');
  assert.equal(missing.verification.state,'not_run');
  assert.equal(missing.verification.checks[1].reason,'permission_withdrawn');
  assert.deepEqual(called,['green']);
  const failed=await run(plan(['green'],['reject']));
  assert.equal(failed.verification.state,'failed');
  assert.equal(failed.verification.acceptance[0].state,'failed');
  assert.equal(failed.receipts[1].exit_code,3);
  const good=await run(plan(['green'],['accept']));
  assert.equal(good.verification.state,'passed');
  assert.deepEqual(good.receipts.map(r=>[r.check_id,r.exit_code]),[['green',0],['accept',0]]);
});

test('E5 refuses a green process result if the sealed candidate changes during it',async t=>{
  const sealed=sealedFixture(t);
  const out=await verifyMaterializedCandidate({...sealed,frozen:plan(['green','second']),stillPermitted:()=>true,
    runCheck:({materialized_path})=>{
      // Only the child process’s disposable synthetic file is modified, before exit.
      const execution_input_sha256=supervisorDigest(executionDigestOfCopy(sealed.root,sealed.candidate));
      return {...tinyCandidateCheck(materialized_path,'after',true),execution_input_sha256};
    }
  });
  assert.equal(out.verification.state,'not_run');
  assert.equal(out.verification.reason,'candidate_changed');
  assert.equal(out.receipts[0].exit_code,0);
  assert.notEqual(out.receipts[0].start_tree_digest,out.receipts[0].end_tree_digest);
  assert.equal(out.receipts.length,1,'do not run another check on modified fixture');
});

test('E5 never substitutes stale first-party output for a new candidate on the same lock',async t=>{
  const sealed=sealedFixture(t);
  const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
  const oldPatch=Buffer.from(sealed.request.patch.toString().replace('+after\n','+cached\n'));
  const oldCandidate=materializeDelegatedCandidate({...sealed.request,patch:oldPatch,patch_sha256:sha(oldPatch)}).candidate;
  assert.ok(oldCandidate);
  const oldOutput=readFileSync(join(oldCandidate.materialized_path,'example.txt'));
  const oldLock=readFileSync(join(oldCandidate.materialized_path,'fixture.lock'));
  const sameLock=readFileSync(join(sealed.candidate.materialized_path,'fixture.lock'));
  assert.deepEqual(sameLock,oldLock);
  const stale=oldCandidate.tree_digest,current=sealed.candidate.tree_digest;
  assert.notEqual(stale,current);
  const common={repository:'fixture/repo',package_id:'example',dependency_sha256:sha(sameLock),
    recipe_sha256:sha('fixture recipe'),toolchain_sha256:sha('fixture node'),environment_sha256:sha('fixture env')};
  const previouslyBuilt={artifact_id:'fixture-old-build',sha256:sha(oldOutput)};
  const requested=[];
  const lookup=createFirstPartyBuildCache({
    verifyInputs:({inputs})=>[stale,current].includes(inputs.source_tree_sha256),
    buildAndSeal:({inputs,key})=>{
      requested.push(inputs.source_tree_sha256);
      return inputs.source_tree_sha256===stale ? {...previouslyBuilt,build_key:key} : null;
    },
    verifyArtifact:(artifact,context)=>artifact.artifact_id===previouslyBuilt.artifact_id&&artifact.sha256===previouslyBuilt.sha256&&(!context||artifact.build_key===context.key)
  });
  assert.equal((await lookup({...common,source_tree_sha256:stale})).state,'rebuilt');
  let checks=0;
  const out=await verifyMaterializedCandidate({...sealed,frozen:plan(['needs-build']),stillPermitted:()=>true,
    runCheck:async ({materialized_path})=>{
      const build=await lookup({...common,source_tree_sha256:current});
      if(!build.artifact) return {state:'not_run'};
      checks++;
      const execution_input_sha256=supervisorDigest(executionDigestOfCopy(sealed.root,sealed.candidate));
      return {...tinyCandidateCheck(materialized_path,'after'),execution_input_sha256};
    }
  });
  assert.deepEqual(requested,[stale,current]);
  assert.equal(checks,0,'previous bytes cannot authorize the new candidate’s check');
  assert.equal(out.verification.state,'not_run');
  assert.equal(out.receipts[0].exit_code,null);
});

test('the result receipt names its input identities: repository pins and the selected text manifest, never the text',t=>{
  const {store}=fixture(t),id='receipt-inputs';
  const text='Selected fixture text for input identity.\n';
  const manifest={version:1,kind:'requester_text',display_name:'Plan.md',encoding:'utf-8',
    byte_length:Buffer.byteLength(text),sha256:createHash('sha256').update(text).digest('hex')};
  const plain={schema_version:1,request_id:id,brief:'Summarize the notes.',inputs:[],
    execution_scope:'read-only',expected_output:'fixture'};
  const payload=withRequesterLocalContext(plain,{manifest,text});
  store.submit(payload,{mode:'none'},null,'fixture-owner',false,null,'normal',null,payload,null,worker,'worker');
  const claim=store.claim(id,'fixture',subject,10,null,worker,'first',10000);
  store.finish(id,claim.claim_id,'completed','done','exact result',subject,null,worker);
  const value=receipts(store,id);
  assert.deepEqual(value.inputs,{repositories:[],selected_context:{display_name:'Plan.md',byte_length:manifest.byte_length,sha256:manifest.sha256}});
  assert.ok(!JSON.stringify(value).includes('Selected fixture text'),'the receipt never carries the selected text');
  assert.deepEqual(delegatedInputs(JSON.stringify({inputs:[{github_repo:'o/r',base_sha:sha}],brief:'b'})),
    {repositories:[{github_repo:'o/r',base_sha:sha}],selected_context:'none'});
  assert.equal(delegatedInputs(JSON.stringify({inputs:[],brief:'no inputs'})),'none');
  assert.equal(delegatedInputs('{not json'),'none');
});

test('R-136: intake and the owner check follow-up map a not-run leg to one obligation state',()=>{
  const leg=(state,reason,checks=[])=>({state,reason,checks,acceptance:[]});
  assert.equal(verificationObligationState(leg('passed',null)),'done');
  assert.equal(verificationObligationState(leg('failed','check_failed')),'failed');
  assert.equal(verificationObligationState(leg('not_run','permission_withdrawn')),'refused');
  assert.equal(verificationObligationState(leg('not_run','required_checks_not_run',[{reason:'owner_plan_invalid'}])),'refused');
  assert.equal(verificationObligationState(leg('not_run','candidate_changed')),'indeterminate');
  assert.equal(verificationObligationState(leg('not_run','host_busy')),'unresolved','a later run may settle it');
  assert.equal(verificationObligationState(leg('not_run','no_change_to_check'),{terminal:true}),'refused','nothing can settle it later');
  assert.equal(verificationObligationState(leg('not_run','no_change_to_check')),'unresolved');
});


test('the original repo-less report recovers after a lost finish reply without conflating return and use',t=>{
  const fixtureStore=fixture(t);
  let store=fixtureStore.store;
  const id='fixture-405-context',owner='fixture-owner';
  const text='Two inert observations for the original brief.';
  const manifest={version:1,kind:'requester_text',encoding:'utf-8',display_name:'selected.md',
    byte_length:Buffer.byteLength(text),sha256:createHash('sha256').update(text).digest('hex')};
  const payload=withRequesterLocalContext({schema_version:1,request_id:id,brief:'Write an answer without a repository.',
    inputs:[],execution_scope:'read-only',expected_output:'text'},{manifest,text});
  store.submit(payload,{mode:'none'},null,owner);
  const grant=store.claim(id,'fixture',subject,10,null,worker);
  const bytes='Original answer: one unsent observation.';
  const finish=()=>store.finish(id,grant.claim_id,'completed','Fixture summary.',bytes,subject,null,worker);
  const committed=finish(); // Discard the reply at the caller boundary and reopen the Store.
  store=fixtureStore.reopen();
  assert.throws(()=>store.owner(id,'other-fixture-owner'),/invalid owner capability/);
  store.owner(id,owner);
  const read=ownerReportProjection(store.get(id),true);
  assert.equal(read.report.receipt_id,committed.receipt_id);
  assert.equal(read.report.result,bytes);
  assert.equal(read.report.delegated_result.receipts.candidate,'none');
  const {display_name,byte_length,sha256}=manifest;
  assert.deepEqual(read.report.delegated_result.receipts.inputs,
    {repositories:[],selected_context:{display_name,byte_length,sha256}});
  assert.equal(JSON.stringify(read.report.delegated_result.receipts.inputs).includes(text),false);
  assert.equal(finish().receipt_id,committed.receipt_id);
  assert.equal(read.result_delivery.report_receipt_id,committed.receipt_id);
  assert.equal(read.result_delivery.attempt_state,'not_attempted');
  assert.equal(read.result_delivery.acknowledgment,'not_observed');
  assert.equal(read.use_states.verified.value,false);
  assert.equal(read.use_states.landed.value,false);
  assert.equal(read.use_states.used.value,false);
  store.recordConsumed(id,'get');
  assert.equal(store.get(id).use_states.fetched.value,true);
  assert.equal(store.get(id).use_states.used.value,false,'result recovery is not using the answer in another step');
});
