import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {freezeRequirements,recordFrozenRequirements} from '../src/delegated-frozen-requirements.mjs';
import {settleVerificationWithoutRun} from '../src/delegated-results-store.mjs';
import * as verify from '../src/forge-verification.mjs';
import {formatWaitLine} from '../src/get-summary.mjs';
import {buildInbox,formatInbox} from '../src/inbox.mjs';
import {buildResultText} from '../src/acp-bridge.mjs';

const now=1_800_000_000_000, repo='fixture/forge', head='a'.repeat(40), patch='b'.repeat(64), id='req_forge_fixture';
const managed={id:'dalan-checks-enable',version:3};
const authored={id:'my-exact-owner-plan',version:2};
function job(verification,{status='finished',planUnavailable=null}={}) {
  return {request_id:id,status,target_worker:'fixture',assignment:{inputs:[{github_repo:repo}]},
    report:{summary:'Original report label',workspace_evidence:{patch_artifact:{artifact_id:'artifact-fixture',size:10,sha256:patch}},
      delegated_result:{verification,...(planUnavailable?{requirements:{plan_unavailable:planUnavailable}}:{})}},
    worker_runs:[{kind:'check',command:'inert worker report',exit_code:0}]};
}
const notRun=(reason,plan=null)=>({state:'not_run',reason,plan,checks:[]});
const pass=plan=>({state:'passed',plan,checks:[{check_id:'fixture tests',state:'passed'}]});

test('managed, manual, unreadable and absent plans keep distinct remedies',()=>{
  const cases=[
    [job(notRun('owner_plan_not_recorded')),'not_recorded',/dalan checks enable fixture\/forge/,/add a verification_plan/],
    [job(notRun('owner_plan_empty',managed)),'managed',/dalan checks enable fixture\/forge/,/hand-authored/],
    [job(notRun('owner_plan_empty',authored)),'owner_defined',/edit.*checks\.json/i,/dalan checks enable fixture\/forge/],
    [job(notRun('owner_verification_config_unavailable'),{planUnavailable:'owner_verification_config_unavailable'}),
      'unavailable',/checks\.json/,/add a verification_plan/],
  ];
  for(const [row,state,yes,no] of cases) {
    const view=verify.verificationEvidence(row);
    assert.equal(view.owner_plan?.state,state);
    const remedy=view.reasons.flatMap(r=>r.fix).join(' ');
    assert.match(remedy,yes); assert.doesNotMatch(remedy,no);
    assert.equal(view.evidence.at(-1).label,'worker_attested');
    assert.equal(view.label,'not_run');
  }
});

test('pending exact owner plan is observable without serving a report promise or querying the forge',()=>{
  const row=job(notRun('verification_pending',managed),{status:'checking'});
  const unexpected=()=>assert.fail('pending reads cannot invoke forge callbacks');
  const view=verify.readJobVerification(row,{grantFile:'/fixture/no-file',read:unexpected,readHead:unexpected,now});
  assert.equal(view?.label,'bridge_pending');
  assert.equal(view.owner_plan.state,'managed');
  assert.equal(view.owner_plan.id,managed.id);
  assert.match(formatWaitLine({status:'timeout',verification_evidence:view},{id,cli:'dalan',seconds:3}),/owner.*check.*pending/i);
  assert.doesNotMatch(buildResultText(row,'Pending content must not be returned',null),/Pending content|artifact-fixture/);
});

test('a sealed publication uses only the bound head and preserves independent negative evidence',t=>{
  const dir=mkdtempSync(join(tmpdir(),'forge-labels-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const grantFile=join(dir,'materialize.json'), pr=`https://github.com/${repo}/pull/1`;
  verify.recordPublication(grantFile,{request_id:id,repo,patch_sha256:patch,branch:'fixture-draft',pr_url:pr,head_sha:head},new Date(now));
  let calls=0;
  const get=(row,read,at=now)=>verify.readJobVerification(row,{grantFile,now:at,read:(input)=>{
    assert.deepEqual(input,{repo,headSha:head});calls++;return read();
  },readHead:input=>{assert.deepEqual(input,{repo,branch:'fixture-draft'});return head;}});
  const bad=()=>{throw new Error('fixture forge unreadable');};
  const both=get(job(pass(managed)),bad);
  assert.equal(both.label,'bridge_verified');
  assert.ok(both.reasons?.some(row=>row.reason==='forge_ci_unreadable'));
  const late=job(notRun('grant_ended_before_finish',authored));
  const onlyForge=get(late,()=>({checkRuns:{total_count:2,check_runs:[{head_sha:'c'.repeat(40),status:'completed',conclusion:'failure',name:'other head CI'},
    {head_sha:head,status:'completed',conclusion:'success',name:'fixture CI'}]},status:{sha:head,total_count:0,statuses:[]}}));
  assert.equal(onlyForge.label,'forge_ci');
  assert.equal(onlyForge.state,'passed');
  assert.ok(onlyForge.reasons?.some(row=>row.reason==='grant_ended_before_finish'));
  const empty=()=>({checkRuns:{total_count:0,check_runs:[]},status:{sha:head,total_count:0,statuses:[]}});
  assert.equal(get(late,empty,now+verify.FORGE_START_GRACE_MS-1).state,'pending');
  const expired=get(late,empty,now+verify.FORGE_START_GRACE_MS);
  assert.equal(expired.label,'not_run');
  assert.ok(expired.reasons.some(row=>row.reason==='forge_ci_none'));
  assert.equal(calls,4);
});

test('owner get, wait, inbox and ACP agree on source labels without independent probes',()=>{
  const row=job(pass(managed)), view=verify.requesterVerification(row);
  assert.equal(view.label,'bridge_verified');
  assert.ok(view.evidence.some(e=>e.label==='worker_attested'));
  assert.ok(view.reasons.some(r=>r.reason==='forge_ci_not_observed'));
  assert.match(formatWaitLine({status:'finished',verification_evidence:view},{id,cli:'dalan',seconds:3}),/bridge_verified/);
  const inbox=buildInbox([{request_id:id,status:'finished',verification_evidence:view,inbox:{target_worker:'fixture',brief:'inert job'}}],'owner');
  assert.equal(inbox.items[0].verification_evidence.label,view.label);
  assert.match(formatInbox(inbox),/bridge_verified/);
  assert.match(buildResultText({...row,verification_evidence:view},'Original result text',null),/bridge_verified/);
});

test('the real owner read model projects exact pending metadata then the original finished receipt after a fake deadline',t=>{
  let clock=now;
  const store=new Store(':memory:',{now:()=>clock});
  t.after(()=>store.db.close());
  const p={request_id:id,schema_version:1,brief:'Fixture pending owner check',inputs:[],execution_scope:'implementation',
    scope_paths:['src'],expected_output:'Inert patch'};
  store.submit(p,{mode:'none'},null,'fixture owner',false,null,'normal',null,p,null,'dot','worker');
  const claim=store.claim(id,'fixture','fixture worker',10,null,'dot','fixture-acquisition',10_000);
  store.transaction(()=>recordFrozenRequirements(store.db,id,freezeRequirements(
    {execution_scope:'implementation',inputs:[{github_repo:repo,base_sha:head}]},
    {[repo]:{verification_plan:{...managed,checks:['unit']},checks:{unit:{argv:['never-invoked-fixture-command']}}}})));
  const artifact={artifact_id:'art_fixture_projection',kind:'patch',size:17,sha256:patch};
  store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,origin_claim_id,origin_epoch)
    VALUES(?,?,?,'patch','fixture-only',17,?,1,?,?,?)`).run(artifact.artifact_id,id,claim.claim_id,patch,store.stamp(),claim.claim_id,claim.epoch);
  const finish=()=>store.finish(id,claim.claim_id,'blocked','reason: tests_not_runnable, inert fixture','Original report bytes',
    'fixture worker',{patch_artifact:artifact,diff_bytes:17,diff_sha256:patch,diff_omissions_total:0},'dot');
  const first=finish(), receipt=first.reason==='sealed_patch_is_completed'?finish():first;
  const pending=store.requesterVerificationFor(id);
  assert.equal(pending.label,'bridge_pending');
  assert.equal(pending.owner_plan.id,managed.id);
  assert.doesNotMatch(JSON.stringify(pending),/Original report|art_fixture_projection/);
  const inbox=buildInbox([{request_id:id,status:'checking',verification_evidence:pending,inbox:store.ownerInbox(id)}],'owner');
  assert.equal(inbox.items.length,0);
  assert.match(formatInbox(inbox),/owner check pending/);
  const original=store.get(id).report;
  clock+=60*60_000;
  assert.equal(store.requesterVerificationFor(id).state,'pending','a read or elapsed time alone cannot settle the durable result');
  store.transaction(()=>settleVerificationWithoutRun(store.db,id,receipt.receipt_id,'verification_interrupted',store.stamp()));
  const completed=store.requesterVerificationFor(id);
  assert.equal(completed.label,'not_run');
  assert.ok(completed.reasons.some(item=>item.reason==='verification_interrupted'));
  assert.equal(store.get(id).report.receipt_id,original.receipt_id);
  assert.equal(store.get(id).report.result,original.result);
});
