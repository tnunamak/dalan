import assert from 'node:assert/strict';
import {test} from 'node:test';
import {workOfferFingerprint} from '../src/owner-capability.mjs';
import {requesterEvidenceOffer} from '../src/requester-evidence-offer.mjs';
import {Store} from '../src/store.mjs';
import {createRequesterWorkRoute,handleFrame} from '../src/mcp-stdio.mjs';
import {heldView,submitAfter} from '../src/held-followups.mjs';

const handle='sg_'+ 'a'.repeat(43), old='fixture-active-prior', next='fixture-active-next';
const owner='fixture-owner-token', worker='dot', delivery={mode:'none'};
const assignment=(request_id,brief)=>({request_id,schema_version:1,brief,inputs:[],expected_output:'One label',execution_scope:'read-only'});
const fixture=(t,{authorized=true,supported=true,dropReply=false,decline=false,loseReply=false}={})=>{
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const initial=assignment(old,'Choose Cedar.');
  store.submit(initial,delivery,null,owner,false,null,'normal',null,initial,null,worker,null,'none',...Array(11).fill(undefined),{id:handle});
  const held=store.claim(old,'fixture-worker');
  assert.ok(held.claim_id);
  let writes=0;
  const offers=new Map(), gets=[];
  const route=createRequesterWorkRoute({credential:()=>authorized?owner:'foreign-fixture-token',call:async(path,o)=>{
    if(path==='/status') return {owner_features:{continuing_subagents:1,...(supported?{active_correction:1}:{})}};
    if(path.startsWith('/subagent?'))return store.subagentHistory(handle,o.token,0);
    if(path.startsWith('/get?')) {
      gets.push(path);
      const q=new URLSearchParams(path.slice('/get?'.length)), id=q.get('id');
      assert.equal(o.method,'GET');
      assert.equal(o.token,owner);
      assert.equal(q.get('peek'),'1');
      assert.equal(q.get('receive'),'recover');
      if(!store.hasAssignment(id)) throw {code:'unknown_request'};
      const fingerprint=q.get('offer_fingerprint');
      const verified=fingerprint!==null&&fingerprint===offers.get(id)&&q.get('subagent_id')===handle;
      if(fingerprint!==null&&!verified) throw {code:'work_offer_unverified'};
      const view=store.get(id);
      return {request_id:id,subagent_id:handle,status:view.status,report:view.report,
        progress:view.progress,selected_worker:worker,offer_identity_verified:verified};
    }
    assert.equal(path,'/submit');
    ++writes;
    const p=o.payload;
    assert.equal(p.continuing_worker_selection,true);
    assert.equal(p.subagent_id,handle);
    assert.equal(p.follows,undefined);
    if(decline) throw {kind:'http',http_status:400,request_certainty:'declined',code:'invalid_action',
      error:'invalid_action: fixture refusal before the Store write'};
    const scope={id:p.subagent_id,offerFingerprint:workOfferFingerprint(p,o.token)};
    const grant=store.checkSubagentSubmission(p.assignment.request_id,p.owner_token,scope,[p.revises?.prior_id]);
    assert.equal(grant.binding.target_worker,worker);
    const r=store.submit(p.assignment,delivery,null,p.owner_token,false,null,'normal',null,p.assignment,null,
      grant.binding.target_worker,null,'none',null,null,p.command_key,null,null,null,null,null,p.revises,null,undefined,scope);
    offers.set(p.assignment.request_id,workOfferFingerprint(p,o.token));
    if(dropReply&&writes===1) throw Object.assign(new Error('fixture: reply dropped after Store commit'),{kind:'transport'});
    if (loseReply) throw new Error('fixture lost correction reply after commit');
    return {...r,...store.continuingAttribution(p.assignment.request_id)};
  }});
  const dispatch=(brief,id=next,parent=old)=>handleFrame({jsonrpc:'2.0',id:5,method:'tools/call',params:{name:'dalan_work_correct',
    arguments:{subagent_id:handle,prior_request_id:parent,assignment:assignment(id,brief)}}},{requesterWork:route});
  return {store,held,dispatch,route,gets,writes:()=>writes};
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
test('a lost held correction reply replays the exact replacement receipt by get, not submit',async t=>{
  const f=fixture(t,{loseReply:true});
  const uncertain=(await f.dispatch('Choose Birch.')).result;
  assert.equal(uncertain.isError,true);
  assert.equal(uncertain.structuredContent.request_certainty,'unconfirmed');
  const {tool,arguments:args}=uncertain.structuredContent.recovery;
  assert.equal(tool,'dalan_work_recover');
  const recovered=await f.route(tool,args);
  assert.equal(recovered.isError,undefined,JSON.stringify(recovered));
  assert.equal(recovered.structuredContent.request_id,next);
  assert.equal(recovered.structuredContent.subagent_id,handle);
  assert.equal(recovered.structuredContent.status,'queued');
  assert.equal(f.writes(),1);
  assert.equal(f.store.get(old).authority_revoked,true);
  assert.equal(f.store.get(old).revised_by.request_id,next);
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

test('a version 2 correction carries its action, and a missing action is refused with typed advice',async t=>{
  // Job format version 2 requires an action; dalan_work_correct must accept and forward it.
  const sent=[];
  const v2=(request_id,brief)=>({...assignment(request_id,brief),schema_version:2});
  const route=createRequesterWorkRoute({credential:()=>owner,call:async(path,o)=>{
    if(path==='/status') return {owner_features:{continuing_subagents:1,active_correction:1}};
    if(path.startsWith('/subagent?'))return {subagent_id:handle,work:[],next:0};
    sent.push(o.payload);
    if(o.payload.action===undefined) throw {kind:'http',http_status:400,request_certainty:'declined',code:'action_required',
      error:'action_required: this job says nothing about what will be done with its result',
      fix:['say what the consumer will do with the result: pass --action TEXT, or `action` in the tool call']};
    return {subagent_id:handle,request_id:o.payload.assignment.request_id,status:'queued',duplicate:false,withdraw_prior:true,require_active_prior:true,selected_worker:worker};
  }});
  const call=args=>handleFrame({jsonrpc:'2.0',id:7,method:'tools/call',params:{name:'dalan_work_correct',arguments:args}},{requesterWork:route});
  const base={subagent_id:handle,prior_request_id:old};
  const ok=(await call({...base,assignment:v2(next,'Choose Birch.'),action:'Read the label and record it.'})).result;
  assert.equal(ok.isError,undefined,JSON.stringify(ok));
  assert.equal(sent.at(-1).action,'Read the label and record it.');
  assert.equal(sent.at(-1).revises.prior_id,old);
  const refused=(await call({...base,assignment:v2('fixture-active-v2-none','Choose Birch.')})).result;
  assert.equal(refused.isError,true);
  assert.equal(refused.structuredContent.cause_code,'action_required');
  assert.equal(refused.structuredContent.request_certainty,'declined');
  assert.equal(refused.structuredContent.requester_advice[0].acceptable,'yes_after_fix');
});

test('an action inside the assignment is refused before sending, with where it belongs',async t=>{
  // Two lanes put action inside assignment on 12-15; the bridge dropped it and the reply had no reason.
  const sent=[];
  const route=createRequesterWorkRoute({credential:()=>owner,call:async(path,o)=>{
    if(path==='/status') return {owner_features:{continuing_subagents:1,active_correction:1}};
    if(path.startsWith('/subagent?'))return {subagent_id:handle,work:[],next:0};
    sent.push(path); return {};
  }});
  const misplaced={...assignment('fixture-misplaced-action','Choose Birch.'),schema_version:2,action:'Read the label.'};
  for(const [name,extra] of [['dalan_work_offer',{}],['dalan_work_correct',{subagent_id:handle,prior_request_id:old}]]) {
    const r=(await handleFrame({jsonrpc:'2.0',id:9,method:'tools/call',params:{name,arguments:{...extra,assignment:misplaced}}},{requesterWork:route})).result;
    assert.equal(r.isError,true,name);
    assert.equal(r.structuredContent.code,'action_required',name);
    assert.equal(r.structuredContent.request_certainty,'not_sent',name);
    assert.match(r.structuredContent.error,/top level/,name);
  }
  assert.deepEqual(sent.filter(p=>p==='/submit'),[]);
});

test('every consumer and action refusal from the bridge reaches the requester as typed advice',async t=>{
  for(const code of ['action_required','invalid_action','consumer_required','invalid_consumer','consumer_changed','action_changed']) {
    const route=createRequesterWorkRoute({credential:()=>owner,call:async(path)=>{
      if(path==='/status') return {owner_features:{continuing_subagents:1,active_correction:1}};
      if(path.startsWith('/subagent?'))return {subagent_id:handle,work:[],next:0};
      throw {kind:'http',http_status:400,request_certainty:'declined',code,error:`${code}: fixture refusal`};
    }});
    const r=(await handleFrame({jsonrpc:'2.0',id:11,method:'tools/call',params:{name:'dalan_work_correct',
      arguments:{subagent_id:handle,prior_request_id:old,assignment:{...assignment('fixture-typed-'+code.replaceAll('_','-'),'Choose Birch.'),schema_version:2},action:'Read the label.'}}},{requesterWork:route})).result;
    assert.equal(r.isError,true,code);
    assert.equal(r.structuredContent.cause_code,code,code);
    assert.equal(r.structuredContent.request_certainty,'declined',code);
    assert.equal(r.structuredContent.requester_advice[0].acceptable,'yes_after_fix',code);
  }
});

test('an inner action is still sent on format 1, and beside a top-level action on format 2',async t=>{
  // Only a format 2 call with no top-level action fails at the bridge, so only that call is refused locally.
  const sent=[];
  const route=createRequesterWorkRoute({credential:()=>owner,call:async(path,o)=>{
    if(path==='/status') return {owner_features:{continuing_subagents:1,active_correction:1}};
    if(path.startsWith('/subagent?'))return {subagent_id:handle,work:[],next:0};
    sent.push(o.payload);
    return {subagent_id:handle,request_id:o.payload.assignment.request_id,status:'queued',duplicate:false,withdraw_prior:true,require_active_prior:true,selected_worker:worker};
  }});
  const call=args=>handleFrame({jsonrpc:'2.0',id:13,method:'tools/call',params:{name:'dalan_work_correct',
    arguments:{subagent_id:handle,prior_request_id:old,...args}}},{requesterWork:route});
  const v1=(await call({assignment:{...assignment('fixture-inner-v1','Choose Birch.'),action:'Read the label.'}})).result;
  assert.equal(v1.isError,undefined,JSON.stringify(v1));
  const both=(await call({assignment:{...assignment('fixture-inner-v2-both','Choose Birch.'),schema_version:2,action:'Read the label.'},action:'Read the label.'})).result;
  assert.equal(both.isError,undefined,JSON.stringify(both));
  assert.equal(sent.at(-1).action,'Read the label.');
  const v2only=(await call({assignment:{...assignment('fixture-inner-v2-only','Choose Birch.'),schema_version:2,action:'Read the label.'}})).result;
  assert.equal(v2only.isError,true);
  assert.equal(v2only.structuredContent.code,'action_required');
  assert.equal(v2only.structuredContent.request_certainty,'not_sent');
  assert.equal(sent.length,2);
});


test('a lost correction reply is unconfirmed, but retries the same linked replacement without orphaning the prior',async t=>{
  const f=fixture(t,{dropReply:true});
  const lost=(await f.dispatch('Choose Birch.')).result;
  assert.equal(lost.isError,true);
  assert.equal(lost.structuredContent.request_certainty,'unconfirmed');
  assert.equal(lost.structuredContent.code,'owner_result_unconfirmed');
  assert.equal(lost.structuredContent.recovery.tool,'dalan_work_recover');
  const recovery=lost.structuredContent.recovery.arguments;
  assert.equal(recovery.request_id,next);
  assert.equal(recovery.subagent_id,handle);
  assert.match(recovery.offer_fingerprint,/^[a-f0-9]{64}$/);
  const linked=()=>{
    const a=f.store.get(old), b=f.store.get(next);
    assert.equal(a.status,'cancelled');
    assert.equal(a.cancelled_reason,'revised');
    assert.equal(a.revised_by.request_id,next);
    assert.equal(b.revises.request_id,old);
    assert.equal(a.lifecycle_events.filter(event=>event.type==='withdraw_work').length,1);
    assert.deepEqual(f.store.db.prepare('SELECT request_id FROM job_revisions WHERE prior_id=?').all(old)
      .map(row=>row.request_id),[next]);
  };
  linked();
  // Replay the exact advised tuple, not just its shape: dalan_work_recover must
  // send that fingerprint to /get and return the committed successor's receipt.
  const recover=args=>handleFrame({jsonrpc:'2.0',id:17,method:'tools/call',params:{name:'dalan_work_recover',
    arguments:args}},{requesterWork:f.route});
  const recovered=(await recover(recovery)).result;
  assert.equal(recovered.isError,undefined,JSON.stringify(recovered));
  assert.equal(recovered.structuredContent.request_id,next);
  assert.equal(recovered.structuredContent.subagent_id,handle);
  assert.equal(recovered.structuredContent.status,f.store.get(next).status);
  assert.equal(f.gets.length,1);
  const getQuery=new URLSearchParams(f.gets[0].slice('/get?'.length));
  assert.equal(getQuery.get('id'),recovery.request_id);
  assert.equal(getQuery.get('peek'),'1');
  assert.equal(getQuery.get('receive'),'recover');
  assert.equal(getQuery.get('subagent_id'),recovery.subagent_id);
  assert.equal(getQuery.get('offer_fingerprint'),recovery.offer_fingerprint);
  const tampered=(await recover({...recovery,offer_fingerprint:'0'.repeat(64)})).result;
  assert.equal(tampered.isError,true);
  assert.equal(tampered.structuredContent.code,'work_offer_unverified');
  const replay=(await f.dispatch('Choose Birch.',recovery.request_id)).result;
  assert.equal(replay.isError,undefined);
  assert.equal(replay.structuredContent.request_id,next);
  assert.equal(replay.structuredContent.prior_request_id,old);
  assert.equal(replay.structuredContent.duplicate,true);
  linked();
  assert.equal(f.writes(),2,'two sends, one committed successor');
});

test('a definite refusal is not a lost reply, and does not change the original',async t=>{
  const f=fixture(t,{decline:true});
  const refused=(await f.dispatch('Choose Birch.')).result;
  assert.equal(refused.isError,true);
  assert.equal(refused.structuredContent.request_certainty,'declined');
  assert.equal(refused.structuredContent.cause_code,'invalid_action');
  assert.equal(refused.structuredContent.recovery,undefined);
  assert.equal(f.writes(),1);
  assert.equal(f.store.get(old).status,'claimed');
  assert.equal(f.store.get(old).authority_revoked,false);
  assert.equal(f.store.get(old).revised_by,null);
  assert.equal(f.store.hasAssignment(next),false);
});

test('if the successor link cannot commit, the original keeps its active grant',async t=>{
  const f=fixture(t);
  f.store.db.exec(`CREATE TEMP TRIGGER fixture_link_write_fails BEFORE INSERT ON job_revisions
    BEGIN SELECT RAISE(ABORT,'fixture could not record correction link'); END;`);
  const failed=(await f.dispatch('Choose Birch.')).result;
  assert.equal(failed.isError,true);
  assert.equal(f.store.get(old).status,'claimed');
  assert.equal(f.store.get(old).authority_revoked,false);
  assert.equal(f.store.get(old).revised_by,null);
  assert.equal(f.store.hasAssignment(next),false);
  f.store.db.exec('DROP TRIGGER fixture_link_write_fails');
  assert.equal((await f.dispatch('Choose Birch.')).result.isError,undefined);
  assert.equal(f.store.get(old).status,'cancelled');
  assert.equal(f.store.get(old).revised_by.request_id,next);
});

test('a waiting --after row does not gain an implicit continuing-correction route',async t=>{
  const f=fixture(t);
  const waiting='fixture-after-waiting', candidate='fixture-after-candidate';
  const after={prior_id:old,prior_token:owner};
  const request={assignment:assignment(waiting,'Choose Violet.'),owner_token:owner,after,consumer:'owner-digest'};
  assert.equal(submitAfter(f.store,request).status,'held');
  const before=heldView(f.store.db,waiting);
  assert.throws(()=>submitAfter(f.store,{...request,assignment:assignment(candidate,'Choose Plum.'),
    revises:{prior_id:waiting,prior_token:owner}}),/after cannot be combined with revises/);
  assert.equal((await f.dispatch("Choose Plum.",candidate,waiting)).result.isError,true);
  assert.equal(f.store.hasAssignment(waiting),false);
  assert.equal(f.store.hasAssignment(candidate),false);
  assert.equal(heldView(f.store.db,candidate),null);
  assert.deepEqual(heldView(f.store.db,waiting),before);
});
