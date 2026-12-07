import assert from 'node:assert/strict';
import {test} from 'node:test';
import {requesterEvidenceOffer} from '../src/requester-evidence-offer.mjs';
import {Store} from '../src/store.mjs';
import {createRequesterWorkRoute,handleFrame} from '../src/mcp-stdio.mjs';

const handle='sg_'+ 'a'.repeat(43), old='fixture-active-prior', next='fixture-active-next';
const owner='fixture-owner-token', worker='dot', delivery={mode:'none'};
const assignment=(request_id,brief)=>({request_id,schema_version:1,brief,inputs:[],expected_output:'One label',execution_scope:'read-only'});
const fixture=(t,{authorized=true,supported=true}={})=>{
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const initial=assignment(old,'Choose Cedar.');
  store.submit(initial,delivery,null,owner,false,null,'normal',null,initial,null,worker,null,'none',...Array(11).fill(undefined),{id:handle});
  const held=store.claim(old,'fixture-worker');
  assert.ok(held.claim_id);
  let writes=0;
  const route=createRequesterWorkRoute({credential:()=>authorized?owner:'foreign-fixture-token',call:async(path,o)=>{
    if(path==='/status') return {owner_features:{continuing_subagents:1,...(supported?{active_correction:1}:{})}};
    if(path.startsWith('/subagent?'))return store.subagentHistory(handle,o.token,0);
    assert.equal(path,'/submit');
    ++writes;
    const p=o.payload;
    assert.equal(p.continuing_worker_selection,true);
    assert.equal(p.subagent_id,handle);
    assert.equal(p.follows,undefined);
    const scope={id:p.subagent_id};
    const grant=store.checkSubagentSubmission(p.assignment.request_id,p.owner_token,scope,[p.revises?.prior_id]);
    assert.equal(grant.binding.target_worker,worker);
    const r=store.submit(p.assignment,delivery,null,p.owner_token,false,null,'normal',null,p.assignment,null,
      grant.binding.target_worker,null,'none',null,null,p.command_key,null,null,null,null,null,p.revises,null,undefined,scope);
    return {...r,...store.continuingAttribution(p.assignment.request_id)};
  }});
  const dispatch=(brief,id=next)=>handleFrame({jsonrpc:'2.0',id:5,method:'tools/call',params:{name:'dalan_work_correct',
    arguments:{subagent_id:handle,prior_request_id:old,assignment:assignment(id,brief)}}},{requesterWork:route});
  return {store,held,dispatch,route,writes:()=>writes};
};
test('active MCP correction fences stale finish, retains handle and worker, and is idempotent',async t=>{
  const f=fixture(t);
  const first=(await f.dispatch('Choose Birch.')).result;
  assert.equal(first.isError,undefined);
  assert.equal(first.structuredContent.withdraw_prior,true);
  assert.equal(first.structuredContent.selected_worker,worker);
  assert.equal(f.store.get(old).authority_revoked,true);
  assert.equal(f.store.get(old).revised_by.request_id,next);
  assert.equal(f.store.get(next).revises.request_id,old);
  assert.throws(()=>f.store.finish(old,f.held.claim_id,'completed','Stale','Stale result.'),/assignment_cancelled/);
  assert.equal(f.store.get(old).report,null);
  assert.equal((await f.dispatch('Choose Birch.')).result.structuredContent.duplicate,true);
  assert.equal((await f.dispatch('Choose Oak.')).result.isError,true);
  assert.equal((await f.dispatch('Choose Oak.','fixture-active-other')).result.isError,true);
  assert.equal(f.store.hasAssignment('fixture-active-other'),false);
  assert.equal(f.store.subagentHistory(handle,owner,0).work.length,2);
});
test('unauthorized or unsupported active correction does not submit or alter prior grant',async t=>{
  for(const options of [{authorized:false},{supported:false}]){
    const f=fixture(t,options);
    assert.equal((await f.dispatch('Choose Birch.')).result.isError,true);
    assert.equal(f.writes(),0);
    assert.equal(f.store.get(old).authority_revoked,false);
    assert.equal(f.store.hasAssignment(next),false);
  }
});

test('CLI correct-active wrapper uses the same running MCP route and returns withdrawal evidence',async t=>{
  const f=fixture(t);
  const args=[handle,old,'--request-id',next,'--brief','Choose Birch.','--json'];
  const first=await requesterEvidenceOffer(args,{correct:true,work:f.route});
  assert.equal(first.exitCode,0);
  assert.equal(first.value.prior_request_id,old);
  assert.equal(first.value.withdraw_prior,true);
  assert.equal(first.value.selected_worker,worker);
  assert.equal(f.store.get(old).authority_revoked,true);
  assert.equal((await requesterEvidenceOffer(args,{correct:true,work:f.route})).value.duplicate,true);
});
