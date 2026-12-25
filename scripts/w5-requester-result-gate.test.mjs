import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {freezeRequirements,recordFrozenRequirements} from '../src/delegated-frozen-requirements.mjs';

const id='w5-result-gate-fixture', owner='fixture-owner', repo='fixture/repo';
const handle='sg_'+'a'.repeat(43);

function fixture(t) {
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const payload={schema_version:1,request_id:id,brief:'fixture',inputs:[{github_repo:repo,base_sha:'a'.repeat(40)}],
    execution_scope:'implementation',expected_output:'fixture',scope_paths:['src']};
  store.submit(payload,{mode:'none'},null,owner,false,null,'normal',null,payload,null,'dot','worker','host',
    ...Array(11).fill(undefined),{id:handle});
  store.transaction(()=>recordFrozenRequirements(store.db,id,freezeRequirements(payload,{[repo]:{
    verification_plan:{id:'plan',version:1,checks:['unit']},checks:{unit:{argv:['node','--test','fixture.mjs']}},
  }})));
  const claim=store.claim(id,'fixture','fixture-subject',10,null,'dot','first',10000);
  store.finish(id,claim.claim_id,'blocked','reason: tests_not_runnable, diagnostic fixture','kept result','fixture-subject',null,'dot');
  const setCheck=state=>assert.equal(store.db.prepare("UPDATE delegated_result_obligations SET state=? WHERE request_id=? AND kind='verification'").run(state,id).changes,1);
  // The fixture changed no file, so its finish opened no check; give it one in flight.
  store.db.prepare(`INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,receipt,created_at,updated_at)
    SELECT report_id,request_id,'verification','open',report_id||':verification',NULL,?,? FROM delegated_results WHERE request_id=?`).run(store.stamp(),store.stamp(),id);
  assert.equal(store.get(id).status,'finished','the underlying persisted report exists during its check');
  assert.equal(store.verificationSettling(id),true);
  return {store,setCheck};
}

test('requester inbox and consume paths withhold the same pending result until verification settles',t=>{
  const {store,setCheck}=fixture(t);
  assert.equal(store.ownerInbox(id).outcome,null);
  assert.equal(store.ownerInbox(id).finished_at,null);
  assert.equal(store.subagentHistory(handle,owner).work[0].status,'checking');
  assert.equal(store.subagentHistory(handle,owner).work[0].report,null);
  assert.equal(store.markInboxRead(id,'inbox-mark-read'),false);
  assert.equal(store.recordConsumed(id,'get',['owner-digest']),false);
  assert.equal(store.receiveResult(id,['owner-digest'],'recover'),null);
  assert.equal(store.ownerInbox(id).consumed,false);
  assert.deepEqual(store.consumptionFor(id),[]);
  setCheck('failed');
  assert.equal(store.ownerInbox(id).outcome,'blocked');
  assert.ok(store.ownerInbox(id).finished_at);
  const history=store.subagentHistory(handle,owner).work[0];
  assert.equal(history.status,'finished');
  assert.equal(history.report.result,'kept result');
  assert.deepEqual(history.report.delegated_result,{verification:store.ownerInbox(id).verification});
  assert.equal(store.recordConsumed(id,'get',['owner-digest']),true);
  assert.equal(store.ownerInbox(id).consumed,true);
  assert.equal(store.get(id).report.result,'kept result');
  assert.equal(store.recordConsumed(id,'get',['owner-digest']),false,'repeat read does not create another receipt');
});

test('exact owner Get and wait projections carry no report before verification settles',async t=>{
  const {store,setCheck}=fixture(t);
  const {pendingRequesterGet,requesterWaitDisposition}=await import('../src/requester-result-view.mjs');
  store.owner(id,owner);
  const pending=store.get(id);
  assert.equal(pendingRequesterGet(store,pending,{owner}).status,'checking');
  assert.equal(pendingRequesterGet(store,pending,{owner}).report,null);
  assert.equal(JSON.stringify(pendingRequesterGet(store,pending,{owner})).includes('kept result'),false);
  assert.deepEqual(requesterWaitDisposition(store,pending,null),{status:'timeout',checking:true,report:null});
  assert.equal(pendingRequesterGet(store,pending,{operatorPeek:true}),null,'does not redefine the separately fenced diagnostics route');
  setCheck('failed');
  const settled=store.get(id);
  assert.equal(pendingRequesterGet(store,settled,{owner}),null,'owner route resumes its existing full projection');
  const wait=requesterWaitDisposition(store,settled,null);
  assert.equal(wait.status,'finished');
  assert.equal(wait.report.result,'kept result');
  const evidence=settled.report.delegated_result.verification;
  assert.deepEqual(store.ownerInbox(id).verification,{state:evidence.state,evidence:evidence.evidence,reason:evidence.reason});
  const {inboxItem}=await import('../src/inbox.mjs');
  assert.deepEqual(inboxItem({request_id:id,status:'finished',inbox:store.ownerInbox(id)}).verification,store.ownerInbox(id).verification);
});

test('get, wait and ACP keep the exact owner-host evidence label and never call owner setup offline or pinned',async()=>{
  const {verificationEvidence}=await import('../src/forge-verification.mjs');
  const {buildResultText}=await import('../src/acp-bridge.mjs');
  const {formatGetSummary,formatWaitLine}=await import('../src/get-summary.mjs');
  const delegated_result={verification:{state:'passed',evidence:'attested_exit',checks:[
    {check_id:'unit',state:'passed',evidence:'attested_exit',dependencies:'owner_setup'},
  ]}};
  const row={request_id:id,status:'finished',assignment:{inputs:[]},report:{result:'inert report',delegated_result}};
  const view=verificationEvidence(row);
  assert.equal(view.evidence[0].checks[0].evidence,'attested_exit');
  const get=formatGetSummary({...row,verification_evidence:view},{id,cli:'dalan'});
  const acp=buildResultText(row,'inert report',null);
  const wait=formatWaitLine({status:'finished',delegated_result},{id,cli:'dalan'});
  for(const text of [get,acp]){
    assert.match(text,/attested exit only .*no test cases were observed/);
    assert.match(text,/not pinned, not offline/);
  }
  assert.match(wait,/owner check passed; attested_exit/);
});

test('checking suppresses stale attention and does not expose a recovery result',async t=>{
  const {store}=fixture(t);
  const {pendingRequesterGet,requesterWaitDisposition}=await import('../src/requester-result-view.mjs');
  const {inboxItem}=await import('../src/inbox.mjs');
  const row=store.get(id);
  for(const note of ['BLOCKED: stale fixture','QUESTION: stale fixture']) {
    assert.deepEqual(requesterWaitDisposition(store,row,note),{status:'timeout',checking:true,report:null});
  }
  const pending=pendingRequesterGet({db:store.db,requesterResultStatus:()=> 'checking',
    readW2Inbox:()=>({receipt_id:'fixture-ref',artifact:{artifact_id:'fixture-artifact'},result:'inert old bytes'})},row,{owner});
  assert.equal(pending.target_worker,row.target_worker,'ACP can verify the exact selected worker');
  assert.equal(pending.w2_return,undefined);
  const item=inboxItem({request_id:id,status:'checking',inbox:{...store.ownerInbox(id),unanswered_blocker:{text:'QUESTION: stale fixture'}}});
  assert.equal(item,null,'a check is neither an unread result nor actionable old attention');
});

test('an unresolved verification does not keep a terminal cancellation unread',t=>{
  const {store}=fixture(t);
  // Restore fixture: a terminal cancellation and a retained open verification obligation.
  store.db.prepare("UPDATE assignments SET status='cancelled',cancelled_at=? WHERE request_id=?").run(store.stamp(),id);
  assert.equal(store.verificationSettling(id),true);
  assert.equal(store.markInboxRead(id,'inbox-mark-read'),true);
  assert.equal(store.ownerInbox(id).read,true);
  assert.equal(store.markInboxRead(id,'inbox-mark-read'),false,'replay is not unread again');
  assert.equal(store.receiveResult(id,['owner-digest'],'recover'),null,'cancellation is an acknowledgment, not a report receipt');
  assert.deepEqual(store.consumptionFor(id),[]);
});

test('ACP does not render stored text or build handles while verification is open',async()=>{
  const {buildResultText,materializeBuildResult}=await import('../src/acp-bridge.mjs');
  const row={request_id:id,status:'checking',report:{result:'inert unfinished text',receipt_id:'fixture-ref',
    workspace_evidence:{patch_artifact:{artifact_id:'fixture-artifact'}}}};
  const args=[row,'inert unfinished text','inert patch'];
  assert.doesNotMatch(buildResultText(...args),/inert unfinished text|fixture-artifact|inert patch/);
  assert.doesNotMatch(buildResultText({...row,status:'finished',report:{...row.report,
    delegated_result:{verification:{state:'not_run',reason:'verification_pending'}}}},...args.slice(1)),/inert unfinished text|fixture-artifact/);
  // An open result must exit before entering materialization, even without options.
  assert.match(await materializeBuildResult(...args,null),/still checking/i);
});

test('wait does not label absent, open or malformed verification as settled',async()=>{
  const {formatWaitLine}=await import('../src/get-summary.mjs');
  for(const verification of [{evidence:'attested_exit'},{state:'pending',evidence:'attested_exit'},
    {state:'not_run',reason:'verification_pending',evidence:'none'}]) {
    assert.doesNotMatch(formatWaitLine({status:'finished',delegated_result:{verification}},{id,cli:'dalan'}),/owner check/);
  }
});
