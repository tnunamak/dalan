import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {workOfferFingerprint} from '../src/owner-capability.mjs';
import {inspectJournalFile, answerContinuingModel} from '../src/answer-journal.mjs';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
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

test('a lost model-answer response resumes the exact saved attempt without a second mutation',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'model-answer-replay-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const work='fixture-answer-job', question='exact:q', text='Choose Cedar';
  let ownerProof=true, epoch=1, state='parked', committed=null, lost=true, commitOnLost=true;
  const posts=[];
  const bridge=(route,{method,payload})=>{
    if(!ownerProof)throw Object.assign(new Error('owner unavailable'),{owner_access_unavailable:true});
    if(method==='GET')return {request_id:work,subagent_id:handle,questions:[{question_id:question,epoch}],
      question_id:question,epoch,state,purpose:'clarification',model_answer_replay:1,...(committed?{model_receipt:committed}:{})};
    assert.equal(route,'/answer');
    posts.push(structuredClone(payload));
    if(!lost||commitOnLost) committed={epoch,answer_digest:payload.authority.answer_digest};
    if(lost){lost=false;throw Object.assign(new Error('fixture lost reply'),{kind:'transport'});}
    return {request_id:work,question_id:question,answered:true};
  };
  const dispatch=(answer=text,directory=dir)=>createRequesterWorkRoute({credential:()=>owner,call:bridge,answerReceiptsDir:directory})('dalan_work_answer',
    {subagent_id:handle,request_id:work,question_id:question,text:answer});
  const first=await dispatch();
  assert.equal(first.isError,true);
  const second=await dispatch();
  assert.equal(posts.length,1,'committed lost reply must be recovered by owner readback');
  assert.equal(second.structuredContent.confirmed,true);
  const filenames=fs.readdirSync(path.join(dir,work+'.answers'));
  assert.equal(filenames.length,1);
  assert.match(filenames[0],/^\+model\+/);
  assert.equal(inspectJournalFile(dir,work,filenames[0],{validateLegacy:true}).state,'committed');
  assert.doesNotMatch(fs.readFileSync(path.join(dir,work+'.answers',filenames[0]),'utf8'),/Choose Cedar/);
  assert.equal((await dispatch('Choose Birch')).structuredContent.code,'answer_text_mismatch');
  ownerProof=false;
  assert.equal((await dispatch()).isError,true,'a saved answer cannot bypass current scope');
  assert.equal(posts.length,1);

  ownerProof=true;epoch=2;state='parked';committed=null;lost=true;commitOnLost=false;
  const pending=path.join(dir,'pending');
  assert.equal((await dispatch(text,pending)).isError,true);
  const exact=posts.at(-1);
  assert.equal((await dispatch(text,pending)).structuredContent.answered,true);
  assert.deepEqual(posts.at(-1),exact,'proved pending may reuse only the saved envelope');
  assert.ok(exact.command_key);
  assert.equal(exact.expected_revision,2);

  epoch=3;state='parked';committed=null;lost=true;
  const stale=path.join(dir,'stale');
  assert.equal((await dispatch(text,stale)).isError,true);
  const attempted=posts.length;
  epoch=4;state='parked';
  assert.equal((await dispatch(text,stale)).structuredContent.disposition,'stale');
  assert.equal(posts.length,attempted,'a fresh epoch must not silently receive the old answer');
});

test('a definitively refused model answer can be revised; ended and answered states settle clearly',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'model-answer-refused-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const work='fixture-refused-job', question='exact:q';
  let state='parked', committed=null, refuse=true, legacy=false;
  const posts=[];
  const bridge=(route,{method,payload})=>{
    if(method==='GET'){
      if(legacy) return {request_id:work,questions:[{question_id:question,epoch:1}]};
      return {request_id:work,subagent_id:handle,question_id:question,epoch:1,state,
        purpose:'clarification',model_answer_replay:1,...(committed?{model_receipt:committed}:{})};
    }
    posts.push(structuredClone(payload));
    if(refuse) throw Object.assign(new Error('model_answer_not_opted_in: owner has not opted in'),
      {kind:'http',http_status:403,code:'model_answer_not_opted_in'});
    committed={epoch:1,answer_digest:payload.authority.answer_digest};
    return {request_id:work,question_id:question,answered:true};
  };
  const dispatch=(answer,directory=dir)=>createRequesterWorkRoute({credential:()=>owner,call:bridge,answerReceiptsDir:directory})('dalan_work_answer',
    {subagent_id:handle,request_id:work,question_id:question,text:answer});
  const savedState=()=>{
    const file=fs.readdirSync(path.join(dir,work+'.answers')).find(name=>name.startsWith('+model+'));
    return inspectJournalFile(dir,work,file).state;
  };
  assert.equal((await dispatch('Choose Cedar')).isError,true,'definitive refusal surfaces');
  assert.equal(savedState(),'stale','a definitive refusal settles the saved attempt');
  refuse=false;
  const revised=await dispatch('Choose Birch');
  assert.equal(revised.structuredContent.answered,true,'revised text supersedes the refused journal');
  assert.equal(posts.at(-1).text,'Choose Birch');
  assert.equal(savedState(),'committed');
  // A differing recorded receipt is a conflict, not unknown.
  committed={epoch:1,answer_digest:'0'.repeat(64)};
  assert.equal((await dispatch('Choose Birch',path.join(dir,'other'))).structuredContent.code,'answer_conflict');
  committed=null;
  for(const ended of ['timed_out','superseded']){
    state=ended;
    assert.equal((await dispatch('Choose Cedar',path.join(dir,ended))).structuredContent.disposition,'stale',ended);
  }
  for(const answeredState of ['answered','input_ready']){
    state=answeredState;
    assert.equal((await dispatch('Choose Cedar',path.join(dir,answeredState))).structuredContent.code,'answer_conflict',answeredState);
  }
  state='parked';legacy=true;
  const legacyReply=await dispatch('Choose Cedar',path.join(dir,'legacy'));
  assert.equal(legacyReply.structuredContent.code,'answer_replay_unsupported');
  assert.match(legacyReply.structuredContent.error,/upgrade the bridge/);
});

test('two different answers cannot replace the same journal while the first post is in flight', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'model-answer-race-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const work='fixture-model-race', question='race:q', sent=[];
  let refuse=true, committed, sawFirst, resume;
  const firstPosted=new Promise(resolve=>{sawFirst=resolve;});
  const firstWaits=new Promise(resolve=>{resume=resolve;});
  const call=async (_route,{method,payload})=>{
    if(method==='GET') return {request_id:work,subagent_id:handle,question_id:question,epoch:1,state:'parked',
      purpose:'clarification',model_answer_replay:1,...(committed?{model_receipt:committed}:{})};
    if(refuse) throw Object.assign(new Error('model_answer_not_opted_in'),{kind:'http',http_status:403});
    sent.push(payload.text);
    if(payload.text==='Cedar'){sawFirst();await firstWaits;}
    committed={epoch:1,answer_digest:payload.authority.answer_digest};
    return {request_id:work,question_id:question,answered:true};
  };
  const dispatch=text=>createRequesterWorkRoute({credential:()=>owner,call,answerReceiptsDir:dir})('dalan_work_answer',
    {subagent_id:handle,request_id:work,question_id:question,text});
  assert.equal((await dispatch('Seed')).isError,true);
  refuse=false;
  const first=dispatch('Cedar');
  let rival;
  try { await firstPosted; rival=await dispatch('Birch'); }
  finally { resume(); }
  assert.equal((await first).structuredContent.answered,true);
  assert.equal(rival.structuredContent.code,'answer_busy');
  assert.deepEqual(sent,['Cedar']);
  // After release the busy rival reaches a definitive outcome, not busy again:
  // its different text is refused against the recorded answer and nothing reposts.
  assert.equal((await dispatch('Birch')).structuredContent.code,'answer_text_mismatch','busy rival retry settles after release');
  assert.deepEqual(sent,['Cedar']);
  assert.equal((await dispatch('Cedar')).structuredContent.confirmed,true,'retry reads the same answer once the lock releases');
});

test('same answer digest from an earlier epoch is stale without rewriting the prepared journal',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'model-answer-old-epoch-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const work='fixture-old-model-epoch', question='epoch:q';
  let epoch=1, receipt, posts=0;
  const call=async (_route,{method,payload})=>{
    if(method==='GET') return {request_id:work,subagent_id:handle,question_id:question,epoch,state:'parked',
      purpose:'clarification',model_answer_replay:1,...(receipt?{model_receipt:receipt}:{})};
    posts++;
    receipt={epoch:1,answer_digest:payload.authority.answer_digest};
    throw Object.assign(new Error('lost fixture reply'),{kind:'transport'});
  };
  const dispatch=()=>createRequesterWorkRoute({credential:()=>owner,call,answerReceiptsDir:dir})('dalan_work_answer',
    {subagent_id:handle,request_id:work,question_id:question,text:'Cedar'});
  assert.equal((await dispatch()).isError,true);
  const directory=path.join(dir,work+'.answers');
  const file=fs.readdirSync(directory).find(name=>name.startsWith('+model+'));
  const before=fs.readFileSync(path.join(directory,file),'utf8');
  epoch=2;
  assert.equal((await dispatch()).structuredContent.disposition,'stale');
  assert.equal(fs.readFileSync(path.join(directory,file),'utf8'),before);
  assert.equal(posts,1);
});

const sha256=text=>createHash('sha256').update(text,'utf8').digest('hex');
const modelView=(work,question,extra={})=>({request_id:work,subagent_id:handle,question_id:question,epoch:1,
  state:'parked',purpose:'clarification',model_answer_replay:1,...extra});
const answerDispatch=(dir,work,question,call)=>text=>createRequesterWorkRoute(
  {credential:()=>owner,call,answerReceiptsDir:dir})('dalan_work_answer',
  {subagent_id:handle,request_id:work,question_id:question,text});
const savedModelState=(dir,work)=>{
  const file=fs.readdirSync(path.join(dir,work+'.answers')).find(name=>name.startsWith('+model+'));
  return inspectJournalFile(dir,work,file).state;
};

test('killing the lock holder mid-post frees the rival, which then answers exactly once',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'model-answer-crash-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const work='fixture-model-crash', question='crash:q';
  let committed, posts=0;
  const call=async (_route,{method,payload})=>{
    if(method==='GET') return modelView(work,question,committed?{model_receipt:committed}:{});
    posts++; committed={epoch:1,answer_digest:payload.authority.answer_digest};
    return {request_id:work,question_id:question,answered:true};
  };
  const dispatch=answerDispatch(dir,work,question,call);
  const script=`
    const {answerContinuingModel}=await import(process.env.FXL3_JOURNAL);
    await answerContinuingModel({receiptsDir:process.env.FXL3_DIR,job:process.env.FXL3_JOB,
      handle:process.env.FXL3_HANDLE,questionId:'crash:q',text:'Cedar',
      readQuestion:async()=>({request_id:process.env.FXL3_JOB,subagent_id:process.env.FXL3_HANDLE,
        question_id:'crash:q',epoch:1,state:'parked',purpose:'clarification',model_answer_replay:1}),
      post:async()=>{process.stdout.write('IN-POST\\n');setInterval(()=>{},1000);await new Promise(()=>{});}});`;
  const child=spawn(process.execPath,['--input-type=module','-e',script],{env:{...process.env,
    FXL3_JOURNAL:new URL('../src/answer-journal.mjs',import.meta.url).pathname,
    FXL3_DIR:dir,FXL3_JOB:work,FXL3_HANDLE:handle},stdio:['ignore','pipe','pipe']});
  t.after(()=>{try{child.kill('SIGKILL');}catch{}});
  let stderr=''; child.stderr.on('data',chunk=>{stderr+=chunk;});
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('holder never reached post: '+stderr)),15_000);
    child.stdout.on('data',chunk=>{if(String(chunk).includes('IN-POST')){clearTimeout(timer);resolve();}});
    child.on('exit',()=>{clearTimeout(timer);reject(new Error('holder exited early: '+stderr));});
  });
  assert.equal((await dispatch('Cedar')).structuredContent.code,'answer_busy','rival is busy while the holder is in the post');
  child.kill('SIGKILL');
  await new Promise(resolve=>child.on('exit',resolve));
  assert.equal((await dispatch('Cedar')).structuredContent.answered,true,'rival succeeds after the holder is killed');
  assert.equal(posts,1,'the saved attempt is posted exactly once');
  assert.equal((await dispatch('Cedar')).structuredContent.confirmed,true);
  assert.equal(posts,1);
});

test('the lock is per question and a hung holder releases it at the hold bound',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'model-answer-per-question-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const work='fixture-per-question';
  // Two questions that shared one of the old 256 lock stripes.
  const stripe=question=>sha256(JSON.stringify([work,handle,question])).slice(0,2);
  const first='stripe:0';
  let second; for(let i=1;!second;i++) if(stripe(`stripe:${i}`)===stripe(first)) second=`stripe:${i}`;
  let resume, sawPost;
  const inPost=new Promise(resolve=>{sawPost=resolve;});
  const held=new Promise(resolve=>{resume=resolve;});
  const holder=answerContinuingModel({receiptsDir:dir,job:work,handle,questionId:first,text:'Cedar',
    readQuestion:async()=>modelView(work,first),
    post:async()=>{sawPost();await held;return {request_id:work,question_id:first,answered:true};}});
  await inPost;
  const rival=await answerContinuingModel({receiptsDir:dir,job:work,handle,questionId:second,text:'Birch',
    readQuestion:async()=>modelView(work,second),
    post:async()=>({request_id:work,question_id:second,answered:true})});
  assert.equal(rival.answered,true,'an unrelated question is not wedged by the holder');
  resume();
  assert.equal((await holder).answered,true);
  // A post that never answers cannot hold its question past the bound.
  const hung='fixture-hung-holder';
  await assert.rejects(answerContinuingModel({receiptsDir:dir,job:hung,handle,questionId:'hung:q',text:'Cedar',
    lockHoldTimeoutMs:50,readQuestion:async()=>modelView(hung,'hung:q'),post:()=>new Promise(()=>{})}),
    error=>error.code==='answer_state_unknown');
  const retry=await answerContinuingModel({receiptsDir:dir,job:hung,handle,questionId:'hung:q',text:'Cedar',
    readQuestion:async()=>modelView(hung,'hung:q'),
    post:async()=>({request_id:hung,question_id:'hung:q',answered:true})});
  assert.equal(retry.answered,true,'the question is answerable again after the bound');
});

test('a lock folder or file restored with the wrong mode is repaired; an unsafe one is explained',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'model-answer-lock-mode-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const work='fixture-lock-mode', question='mode:q';
  const call=async (_route,{method})=>method==='GET'?modelView(work,question)
    :{request_id:work,question_id:question,answered:true};
  const lockDir=path.join(dir,'.model-answer-locks');
  fs.mkdirSync(lockDir); fs.chmodSync(lockDir,0o755);
  const lockFile=path.join(lockDir,`${sha256(JSON.stringify([work,handle,question]))}.sqlite`);
  fs.writeFileSync(lockFile,''); fs.chmodSync(lockFile,0o644);
  assert.equal((await answerDispatch(dir,work,question,call)('Cedar')).structuredContent.answered,true,
    'a 0755 lock folder restored from backup does not wedge answers');
  assert.equal(fs.lstatSync(lockDir).mode&0o777,0o700);
  assert.equal(fs.lstatSync(lockFile).mode&0o777,0o600);
  // A symlinked lock folder is not repaired through the link; the refusal
  // names the path and the mode to set.
  const unsafe=path.join(dir,'unsafe');
  fs.mkdirSync(path.join(dir,'elsewhere'));
  fs.mkdirSync(unsafe);
  fs.symlinkSync(path.join(dir,'elsewhere'),path.join(unsafe,'.model-answer-locks'));
  const refused=await answerDispatch(unsafe,work,question,call)('Cedar');
  assert.equal(refused.structuredContent.code,'answer_state_unknown');
  const guidance=[refused.structuredContent.error,...(refused.structuredContent.fix??[])].join(' ');
  assert.match(guidance,/\.model-answer-locks/);
  assert.match(guidance,/0700/);
});

test('a receipt confirming this text at the current epoch settles a mismatched journal',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'model-answer-receipt-settle-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  // Saved revision differs from the current epoch, receipt epoch matches it.
  const work='fixture-receipt-revision', question='receipt:q';
  let epoch=1, receipt, posts=0;
  const call=async (_route,{method,payload})=>{
    if(method==='GET') return modelView(work,question,{epoch,...(receipt?{model_receipt:receipt}:{})});
    posts++; receipt={epoch,answer_digest:payload.authority.answer_digest};
    throw Object.assign(new Error('lost fixture reply'),{kind:'transport'});
  };
  const dispatch=answerDispatch(dir,work,question,call);
  assert.equal((await dispatch('Cedar')).isError,true);
  epoch=2; receipt={epoch:2,answer_digest:sha256('Cedar')};
  assert.equal((await dispatch('Cedar')).structuredContent.confirmed,true,
    'receipt epoch matching the current epoch confirms, despite the saved revision');
  assert.equal(savedModelState(dir,work),'stale','the mismatched entry is settled, not left prepared');
  assert.equal(posts,1);
  // Saved text differs from the confirmed digest.
  const other='fixture-receipt-text';
  let otherReceipt, otherPosts=0;
  const otherCall=async (_route,{method,payload})=>{
    if(method==='GET') return modelView(other,question,otherReceipt?{model_receipt:otherReceipt}:{});
    otherPosts++;
    throw Object.assign(new Error('lost fixture reply'),{kind:'transport'});
  };
  const otherDispatch=answerDispatch(dir,other,question,otherCall);
  assert.equal((await otherDispatch('Cedar')).isError,true);
  otherReceipt={epoch:1,answer_digest:sha256('Birch')};
  assert.equal((await otherDispatch('Birch')).structuredContent.confirmed,true);
  assert.equal(savedModelState(dir,other),'stale','the different-text entry is settled, not left prepared');
  assert.equal(otherPosts,1);
});

test('a timed-out model answer holds its exact saved envelope until the late durable receipt',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'model-answer-inflight-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const work='fixture-late-receipt',question='fixture:q',posts=[];
  let receipt, releaseFirst;
  const pending=new Promise(resolve=>{releaseFirst=resolve;});
  const opts={receiptsDir:dir,job:work,handle,questionId:question,
    readQuestion:async()=>modelView(work,question,receipt?{model_receipt:receipt}:{})};
  const reply={request_id:work,question_id:question,answered:true};
  try{
    await assert.rejects(answerContinuingModel({...opts,text:'Cedar',lockHoldTimeoutMs:50,
      post:async envelope=>{posts.push(envelope);await pending;
        receipt={epoch:envelope.expected_revision,answer_digest:envelope.authority.answer_digest};return reply;}}),
      {code:'answer_state_unknown'});
    assert.equal(savedModelState(dir,work),'prepared');
    const savedDir=path.join(dir,work+'.answers'), savedName=fs.readdirSync(savedDir).find(name=>name.startsWith('+model+'));
    const journal=()=>fs.readFileSync(path.join(savedDir,savedName),'utf8'), original=journal();
    const rejectTransport=async envelope=>{posts.push(envelope);throw Object.assign(new Error('fixture dropped reply'),{kind:'transport'});};
    const different=await answerContinuingModel({...opts,text:'Birch',post:rejectTransport}).catch(e=>e);
    assert.equal(posts.length,1,'no second POST with a differing digest while the first is possible');
    assert.equal(different.code,'answer_state_unknown');
    assert.match(different.message,/same text|original text/);
    assert.equal(journal(),original,'different input cannot replace the prepared journal');
    await assert.rejects(answerContinuingModel({...opts,text:'Cedar',post:rejectTransport}),{kind:'transport'});
    assert.deepEqual(posts[1],posts[0],'same-text retry reuses the full exact envelope and idempotency key');
    assert.equal(journal(),original);
    releaseFirst(); await pending;
    const readOnly={...opts,post:()=>assert.fail('a durable receipt must not repost')};
    assert.deepEqual(await answerContinuingModel({...readOnly,text:'Cedar'}),{...reply,confirmed:true});
    assert.equal(savedModelState(dir,work),'committed');
    await assert.rejects(answerContinuingModel({...readOnly,text:'Birch'}),{code:'answer_text_mismatch'});
    assert.equal(posts.length,2);
  }finally{releaseFirst();}
});

test('a refusal of the same-key retry cannot retire the possible first model answer',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'model-answer-retry-refused-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const work='fixture-retry-refusal',question='fixture:q',sent=[];
  let releaseFirst,receipt;
  const pending=new Promise(resolve=>{releaseFirst=resolve;});
  const opts={receiptsDir:dir,job:work,handle,questionId:question,text:'Cedar',
    readQuestion:async()=>modelView(work,question,receipt?{model_receipt:receipt}:{})};
  const reply={request_id:work,question_id:question,answered:true};
  try{
    await assert.rejects(answerContinuingModel({...opts,lockHoldTimeoutMs:50,post:async envelope=>{
      sent.push(envelope);await pending;receipt={epoch:1,answer_digest:envelope.authority.answer_digest};return reply;
    }}),{code:'answer_state_unknown'});
    await assert.rejects(answerContinuingModel({...opts,post:async envelope=>{
      sent.push(envelope);
      throw Object.assign(new Error('model_answer_not_opted_in: fixture denied this replay'),
        {kind:'http',code:'model_answer_not_opted_in'});
    }}),{code:'model_answer_not_opted_in'});
    assert.deepEqual(sent[1],sent[0]);
    assert.equal(savedModelState(dir,work),'prepared','the other request could still have committed');
    await assert.rejects(answerContinuingModel({...opts,text:'Birch',post:()=>assert.fail('different text must not post')}),
      {code:'answer_state_unknown'});
    releaseFirst(); await pending;
    assert.deepEqual(await answerContinuingModel({...opts,post:()=>assert.fail('readback must not post')}),{...reply,confirmed:true});
    assert.equal(savedModelState(dir,work),'committed');
  }finally{releaseFirst();}
});
