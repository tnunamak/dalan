import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requesterEvidenceOffer } from '../src/requester-evidence-offer.mjs';

const handle='sg_'+'a'.repeat(43);
const prior='fixture_prior_done';
const next='fixture_follow_new';
const briefArgs=[handle,prior,'--request-id',next,'--brief','Summarize the same work.','--json'];
const success=(duplicate=false)=>({structuredContent:{subagent_id:handle,request_id:next,status:'queued',selected_worker:'muse',cli_receipt:'saved',duplicate}});
test('CLI follow keeps the supplied handle, inherits worker, and reuses exact owner intent',async()=>{
  const calls=[];
  for(const duplicate of [false,true]){
    const r=await requesterEvidenceOffer(briefArgs,{follow:true,work:async(name,body)=>{calls.push({name,body});return success(duplicate);}});
    assert.equal(r.exitCode,0);
    assert.equal(r.value.subagent_id,handle);
    assert.equal(r.value.selected_worker,'muse');
    assert.equal(r.value.cli_receipt,'saved');
    assert.equal(r.value.duplicate,duplicate||undefined);
  }
  assert.deepEqual(calls[0],calls[1]);
  assert.equal(calls[0].name,'dalan_work_follow');
  assert.equal(calls[0].body.prior_request_id,prior);
  assert.equal(calls[0].body.assignment.request_id,next);
  assert.equal(calls[0].body.subagent_id,handle);
  assert.equal(calls[0].body.worker,undefined);
});
test('file and optional evidence are explicit; no output copies the evidence',async()=>{
  const args=[handle,prior,'--file','assignment.json','--context-file','next.md','--json'];
  const r=await requesterEvidenceOffer(args,{follow:true,read:()=>({request_id:next}),work:async(name,body)=>{
    assert.equal(name,'dalan_work_follow');
    assert.equal(body.local_context_file,'next.md');
    assert.equal(body.require_local_context,true);
    return {...success(),content:[{type:'text',text:'do not expose fixture'}]};
  }});
  assert.equal(r.exitCode,0);
  assert.ok(!JSON.stringify(r).includes('do not expose fixture'));
});
test('implementation follow selects evidence, keeps the owner-bound worker and replays exact intent',async()=>{
  const assignment={schema_version:1,request_id:next,brief:'Implement the approved change.',
    expected_output:'one patch',execution_scope:'implementation',scope_paths:['src/allowed'],
    inputs:[{github_repo:'fixture/allowed',base_sha:'a'.repeat(40)}]};
  const args=[handle,prior,'--file','assignment.json','--context-file','plan.md','--execution','worker','--json'];
  const calls=[];
  for(const duplicate of [false,true]){
    const r=await requesterEvidenceOffer(args,{follow:true,read:()=>assignment,work:async(name,body)=>{
      calls.push({name,body});return success(duplicate);
    }});
    assert.equal(r.value.selected_worker,'muse');
    assert.equal(r.value.duplicate,duplicate||undefined);
  }
  assert.deepEqual(calls,[0,1].map(()=>({name:'dalan_work_follow',body:{
    assignment,execution:'worker',subagent_id:handle,prior_request_id:prior,
    local_context_file:'plan.md',require_local_context:true,
  }})));
  for(const invalid of [args.filter(x=>x!=='--context-file'&&x!=='plan.md'),[
    ...briefArgs.slice(0,-1),'--context-file','plan.md','--execution','worker','--json',
  ]]){
    const r=await requesterEvidenceOffer(invalid,{follow:true,work:()=>assert.fail('must not offer')});
    assert.equal(r.value.code,'invalid_follow_arguments');
    assert.equal(r.value.request_certainty,'not_sent');
  }
  const readOnly=await requesterEvidenceOffer(args,{follow:true,read:()=>({...assignment,execution_scope:'read-only'}),
    work:()=>assert.fail('must not offer')});
  assert.equal(readOnly.value.code,'implementation_scope_required');
  assert.equal(readOnly.value.request_certainty,'not_sent');
  const correction=await requesterEvidenceOffer(args,{correct:true,read:()=>assignment,work:()=>assert.fail('must not correct')});
  assert.equal(correction.value.code,'invalid_active_correction_arguments');
});
test('malformed or self-follow fails locally; mismatched receipt stays uncertain',async()=>{
  for(const args of [['invalid',...briefArgs.slice(1)],[handle,prior,'--request-id',prior,'--brief','again','--json']]){
    const r=await requesterEvidenceOffer(args,{follow:true,work:async()=>assert.fail('must not offer')});
    assert.equal(r.value.request_certainty,'not_sent');
  }
  const mismatch=await requesterEvidenceOffer(briefArgs,{follow:true,work:async()=>({structuredContent:{...success().structuredContent,subagent_id:'sg_'+'b'.repeat(43)}})});
  assert.equal(mismatch.value.request_certainty,'unconfirmed');
  const foreign=await requesterEvidenceOffer(briefArgs,{follow:true,work:async()=>({isError:true,structuredContent:{code:'owner_access_unavailable',request_certainty:'not_sent'}})});
  assert.equal(foreign.value.request_certainty,'not_sent');
});
