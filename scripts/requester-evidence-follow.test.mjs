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
