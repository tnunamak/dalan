import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {nativeContinuingHandle,parseNativeFollow,prepareAssignmentWithContext} from '../src/acp-bridge.mjs';
import {createRequesterWorkRoute,handleFrame} from '../src/mcp-stdio.mjs';
import {captureRequesterLocalContext,decodeRequesterLocalContext} from '../src/requester-local-context.mjs';
import {materialize} from '../src/patch-apply.mjs';
import {WORK_CONTRACT_VERSION} from '../src/contract-versions.mjs';
import {answerReceiptProof} from '../src/answer-owner-receipt.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const owner='inert-owner-receipt', old='fixture_portable_original';
const handle=nativeContinuingHandle('fixture-native-session');
const request=(request_id,brief)=>({request_id,brief,schema_version:1,inputs:[],
  expected_output:'Plain text',execution_scope:'read-only'});

test('portable owner operations preserve one work/handle identity without requiring Git for text',async t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'portable-continuation-fixture-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const contents='Original selected note.\r\n  Preserve whitespace.\n';
  fs.writeFileSync(path.join(root,'Portable note.md'),contents);
  const prior={request_id:old,subagent_id:handle,status:'finished',offer:{state:'completed'},
    report:{receipt_id:'fixture-original-receipt',outcome:'completed',result:'Answer.\r\n  Original document.\n'}};
  const trace=[], submissions=[];
  fs.mkdirSync(path.join(root,'receipts'),{mode:0o700});
  const route=createRequesterWorkRoute({
    answerReceiptsDir:path.join(root,'receipts'),
    credential:subagent=>{assert.equal(subagent,handle);return owner;},
    capture:(selection,maxBytes)=>captureRequesterLocalContext({root,selection,maxBytes,localRequester:true,
      policy:{excludedPaths:[],credentialPathTerms:[]}}),
    complete:async args=>({args,filled:[]}),
    call:async(raw,{token,payload,method})=>{
      const url=new URL(raw,'https://fixture.invalid'), endpoint=url.pathname;
      trace.push([endpoint,method]);
      if(endpoint==='/requester-capabilities')return {selected_context_max_bytes:4096};
      if(endpoint==='/status')return {owner_features:{active_correction:1}};
      assert.equal(token,owner);
      if(endpoint==='/subagent'){
        assert.equal(url.searchParams.get('id'),handle);
        return {subagent_id:handle,work:[prior]};
      }
      if(endpoint==='/submit'){
        assert.equal(payload.subagent_id,handle);
        assert.equal(payload.owner_token,owner);
        assert.equal(payload.command_key,payload.assignment.request_id);
        submissions.push(payload);
        return {request_id:payload.assignment.request_id,subagent_id:handle,status:'queued',
          ...(payload.revises?{withdraw_prior:true,require_active_prior:true}:{})};
      }
      if(endpoint==='/get'){
        assert.equal(url.searchParams.get('id'),old);
        return prior;
      }
      if(endpoint==='/questions') {
        // The model-answer readback names the exact question, its epoch and this handle, so a lost reply can be reconciled.
        if(url.searchParams.get('model_answer_replay')==='1')return {request_id:old,subagent_id:handle,question_id:'fixture-question',epoch:2,model_answer_replay:1,state:'open',purpose:'clarification'};
        return {request_id:old,questions:[{question_id:'fixture-question',epoch:2}]};
      }
      if(endpoint==='/answer'){
        assert.deepEqual(payload.authority,{request_id:old,question_id:'fixture-question',epoch:2,answer_digest:sha('Yes.')});
        return {request_id:old,question_id:'fixture-question',answered:true,accepted:true,answer_receipt:answerReceiptProof(payload)};
      }
      if(endpoint==='/cancel-if-queued'){
        assert.deepEqual(payload,{id:old,command_key:'fixture-withdraw'});
        return {request_id:old,disposition:'already_terminal'};
      }
      if(endpoint==='/use'){
        assert.deepEqual(payload,{id:old,subagent_id:handle,use:'useful_no_change'});
        // The exact receipt shape the requester route accepts (r091-harness-operation-contract): contract version, recorded time, duplicate flag.
        return {request_id:old,subagent_id:handle,contract_version:WORK_CONTRACT_VERSION,use:'useful_no_change',duplicate:false,
          recorded_at:'2026-12-18T00:00:00.000Z',receipt_id:'fixture-use-receipt'};
      }
      assert.fail('unexpected fixture owner operation '+endpoint);
    },
  });
  const call=async(name,args={})=>{
    const response=await handleFrame({jsonrpc:'2.0',id:7,method:'tools/call',params:{name,
      arguments:{subagent_id:handle,...args}}},{requesterWork:route});
    assert.equal(response.error,undefined,JSON.stringify(response));
    const result=response.result;
    assert.ok(!result.isError,JSON.stringify(result));
    return result.structuredContent;
  };
  const offer=request('fixture_portable_offer','Review the selected note.');
  await call('dalan_work_offer',{assignment:offer,local_context_file:'Portable note.md',require_local_context:true});
  const chosen=decodeRequesterLocalContext(submissions[0].assignment.brief);
  assert.deepEqual(submissions[0].assignment.inputs,[]);
  assert.equal(chosen.text,contents);
  assert.equal(chosen.manifest.sha256,sha(contents));
  assert.ok(!JSON.stringify(submissions[0]).includes(root));
  assert.equal((await call('dalan_work_recover')).work[0].request_id,old);
  const original=await call('dalan_work_recover',{request_id:old});
  assert.deepEqual(original.report,prior.report);
  assert.equal((await call('dalan_work_answer',{request_id:old,question_id:'fixture-question',text:'Yes.'})).accepted,true);

  // Native authority and MCP are separate. Compare their available input
  // mapping here, not imaginary installed transports or native effects.
  const native=parseNativeFollow('Follow-up '+old+'\nKeep the original document unchanged.');
  assert.equal(native.prior,old);
  const next=await prepareAssignmentWithContext({requestId:'fixture_portable_follow',brief:native.brief}, {}, {});
  await call('dalan_work_follow',{assignment:request(next.assignment.request_id,native.brief),prior_request_id:native.prior});
  assert.deepEqual(submissions[1].follows,{prior_id:old,prior_token:owner});
  assert.deepEqual(submissions[1].assignment.inputs,next.assignment.inputs);
  assert.equal(submissions[1].subagent_id,handle);
  await call('dalan_work_correct',{assignment:request('fixture_portable_correct','Fix the exact earlier answer.'),prior_request_id:old});
  assert.deepEqual(submissions[2].revises,{prior_id:old,prior_token:owner,withdraw_prior:true,require_active_prior:true});
  assert.equal((await call('dalan_work_withdraw',{request_id:old,command_key:'fixture-withdraw'})).disposition,'already_terminal');
  assert.equal((await call('dalan_work_use',{request_id:old,use:'useful_no_change'})).receipt_id,'fixture-use-receipt');

  // A recovered text result is not authorization to apply or draft anything.
  await assert.rejects(materialize({id:old,got:{...prior,assignment:request(old,'Original note.')},dir:root,
    grantFile:path.join(root,'nonexistent-grant'),download:()=>assert.fail('no original patch to read'),
    recheck:()=>assert.fail('no publication was entered')}),/one repository and a sealed patch/);
  const input={...request(old,'Separate repository work.'),
    inputs:[{github_repo:'fixture/repo',base_sha:'a'.repeat(40)}]};
  const stale={...prior,assignment:input,report:{...prior.report,workspace_evidence:{
    base_sha:'b'.repeat(40),patch_artifact:{artifact_id:'art_fixture_exact',sha256:'c'.repeat(64),size:15}}}};
  await assert.rejects(materialize({id:old,got:stale,dir:root,grantFile:path.join(root,'nonexistent-grant'),
    download:()=>assert.fail('wrong base is refused before download'),
    recheck:()=>assert.fail('wrong base is refused before publication')}),/one consistent pinned base/);
  assert.deepEqual(trace.map(([path])=>path),['/requester-capabilities','/subagent','/submit',
    '/subagent','/get','/questions','/answer','/subagent','/submit','/status','/subagent','/submit',
    '/get','/cancel-if-queued','/use']);
});
