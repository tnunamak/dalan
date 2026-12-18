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
  setCheck('open');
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
  assert.deepEqual(history.report.delegated_result.verification,store.get(id).report.delegated_result.verification);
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
