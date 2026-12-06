import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requesterEvidenceOffer } from '../src/requester-evidence-offer.mjs';

const assignment={schema_version:1,request_id:'fixture_offer_1206',brief:'Read a selected fixture.',inputs:[],execution_scope:'read-only',expected_output:'report'};
const subagent_id='sg_'+'a'.repeat(24);
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'dalan-evidence-offer-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'assignment.json'),selection='evidence.md';
  writeFileSync(file,JSON.stringify(assignment));
  writeFileSync(join(root,selection),'x'.repeat(200000));
  return {root,args:['--file',file,'--context-file',selection,'--worker','dot','--execution','none','--json']};
}

test('a large selected file is passed by path to the shared requester route, not copied into the CLI brief',async t=>{
  const {root,args}=fixture(t);
  const seen=[];
  const result=await requesterEvidenceOffer(args,{work:async (name,params)=>{
    seen.push({name,params});
    assert.equal(readFileSync(join(root,params.local_context_file)).length,200000);
    return {structuredContent:{request_id:assignment.request_id,subagent_id,status:'queued',selected_worker:'dot',private_body:'not printed'}};
  }});
  assert.deepEqual(seen,[{name:'dalan_work_offer',params:{assignment,local_context_file:'evidence.md',require_local_context:true,worker:'dot',execution:'none'}}]);
  assert.deepEqual(result,{exitCode:0,value:{request_id:assignment.request_id,subagent_id,status:'queued',selected_worker:'dot'}});
});

test('a typed pre-submission refusal preserves certainty and does not echo attachment data',async t=>{
  const {args}=fixture(t);
  let calls=0;
  const result=await requesterEvidenceOffer(args,{work:async()=>{
    calls++;
    return {isError:true,structuredContent:{code:'context_too_large',request_certainty:'not_sent',error:'unneeded fixture detail'}};
  }});
  assert.equal(calls,1);
  assert.equal(result.exitCode,1);
  assert.equal(result.value.code,'context_too_large');
  assert.equal(result.value.request_certainty,'not_sent');
  assert.doesNotMatch(JSON.stringify(result),/unneeded fixture detail/);
});

test('a duplicate or wrong execution flag never calls the owner route',async t=>{
  const {args}=fixture(t);
  for(const invalid of [[...args,'--worker','muse'],args.map(x=>x==='none'?'worker':x)]){
    const result=await requesterEvidenceOffer(invalid,{work:()=>assert.fail('invalid CLI must not call owner route')});
    assert.equal(result.exitCode,2);
    assert.equal(result.value.request_certainty,'not_sent');
  }
});
