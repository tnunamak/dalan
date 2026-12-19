import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequesterWorkRoute, handleFrame } from './mcp-stdio.mjs';
import { freezeRequirements } from './delegated-frozen-requirements.mjs';
import { reasonsFromError } from './work-order.mjs';
import { requesterErrorFields } from './requester-advice.mjs';

const args={consumer:'owner-digest',assignment:{request_id:'check_ids_fixture',schema_version:1,brief:'Read the result.',inputs:[],
  expected_output:'A note.',execution_scope:'read-only',required_acceptance_checks:['a free text instruction']}};

const rejectOffer = error => createRequesterWorkRoute({
  credential:()=>'fixture-only',
  complete:async args=>({args,filled:[]}),
  call: async (path,{payload}={})=> {
    if(path==='/submit') {
      assert.deepEqual(payload.assignment.required_acceptance_checks,args.assignment.required_acceptance_checks);
      throw error;
    }
    assert.match(path,/^\/subagent\?/);
    const id=new URLSearchParams(path.split('?')[1]).get('id');
    return {subagent_id:id,work:[]};
  },
})('dalan_work_offer',args);

test('the work offer preserves the named bridge refusal and does not send the requester to a missing job',async()=>{
  let error;
  assert.throws(()=>freezeRequirements(args.assignment,{}),e=>{error=e;return e.code==='invalid_acceptance_checks';});
  const [{verdict,...reason}]=reasonsFromError(error);
  const result=await rejectOffer({kind:'http',http_status:400,request_certainty:'declined',verdict,reasons:[reason]});
  const reply=result.structuredContent;
  assert.equal(result.isError,true);
  assert.equal(reply.code,reason.code);
  // The requester is shown a fixed sentence naming the malformed entry, never the bridge's own prose (row fxl-acc91-check-format);
  // the entry's index and the authorized IDs travel as structured fields.
  assert.equal(reply.error,'required_acceptance_checks[0] must contain named owner check IDs, not commands or free text.');
  assert.equal(reply.field,'required_acceptance_checks[0]');
  assert.equal(reply.acceptance_check.index,0);
  assert.doesNotMatch(reply.error,new RegExp(reason.message.slice(0,40).replace(/[[\]]/g,'\\$&')));
  assert.equal(reply.request_certainty,'declined');
  assert.equal(reply.acceptable,'yes_after_fix');
  assert.match(reply.requester_advice[0].fix,/remove/i);
  assert.match(reply.requester_advice[0].fix,/verification_plan\.acceptance_checks/);
  assert.equal(reply.recovery,undefined);
  assert.doesNotMatch(JSON.stringify(reply),/dalan get|dalan_result/);
});

test('a typed decline never repeats untrusted bridge prose or turns an unknown decline into a readback',async()=>{
  const base={kind:'http',http_status:400,request_certainty:'declined',verdict:'reject'};
  const untrusted='untrusted-response-marker';
  const reply=(await rejectOffer({...base,reasons:[{code:'invalid_acceptance_checks',message:untrusted}]})).structuredContent;
  assert.doesNotMatch(JSON.stringify(reply),new RegExp(untrusted));
  const fallback=(await rejectOffer({...base,reasons:[{code:'unknown_fixture_issue',message:untrusted}]})).structuredContent;
  assert.doesNotMatch(JSON.stringify(fallback),/dalan get|dalan_result|untrusted-response-marker/);
  const uncertain=(await rejectOffer({...base,request_certainty:'unconfirmed',reasons:[{code:'invalid_acceptance_checks',message:untrusted}]})).structuredContent;
  assert.equal(uncertain.request_certainty,'unconfirmed');
  assert.equal(uncertain.recovery.tool,'dalan_work_recover');
});

test('the work offer schema separates owner check IDs from acceptance prose',async()=>{
  const listed=await handleFrame({jsonrpc:'2.0',id:1,method:'tools/list'});
  const {required_acceptance_checks:check}=listed.result.tools.find(t=>t.name==='dalan_work_offer').inputSchema.properties.assignment.properties;
  assert.equal(check.type,'array');
  assert.equal(check.items.type,'string');
  assert.match(check.description,/check IDs/i);
  assert.match(check.description,/verification_plan\.acceptance_checks/);
  assert.match(check.description,/free.text.*brief/i);
  const accepted=new RegExp(check.items.pattern);
  assert.equal(accepted.test('named/unit-v2'),true);
  assert.equal(accepted.test('run a test'),false);
});

test('a definite code-only check refusal keeps its code, verdict and field with safe advice',async()=>{
  const reply=(await rejectOffer({kind:'http',http_status:400,request_certainty:'declined',
    code:'invalid_acceptance_checks',verdict:'reject',field:'required_acceptance_checks',
    message:'untrusted-response-marker'})).structuredContent;
  assert.equal(reply.code,'invalid_acceptance_checks');
  assert.equal(reply.cause_code,'invalid_acceptance_checks');
  assert.equal(reply.verdict,'reject');
  assert.equal(reply.field,'required_acceptance_checks');
  assert.equal(reply.request_certainty,'declined');
  assert.match(reply.requester_advice[0].fix,/verification_plan\.acceptance_checks/);
  assert.doesNotMatch(JSON.stringify(reply),/untrusted-response-marker|dalan get|dalan_result/);
});

const typedCheckDecline={kind:'http',http_status:422,request_certainty:'declined',
  code:'invalid_acceptance_checks',message:'untrusted-response-marker'};

test('a code-only check refusal retains its exact reason from the error action',()=>{
  for(const action of [undefined,'resume']) {
    const reply=requesterErrorFields({...typedCheckDecline,action:'submit',verdict:'reject'},{mutationSent:true,action});
    assert.equal(reply.code,'invalid_acceptance_checks');
    assert.equal(reply.cause_code,'invalid_acceptance_checks');
    assert.equal(reply.verdict,'reject');
    assert.equal(reply.field,'required_acceptance_checks');
    assert.equal(reply.request_certainty,'declined');
    assert.match(reply.requester_advice[0].fix,/verification_plan\.acceptance_checks/);
    assert.doesNotMatch(JSON.stringify(reply),/untrusted-response-marker/);
  }
});

test('a check refusal omits unsupported or missing verdicts without inventing reject',()=>{
  for(const verdict of [undefined,'unknown_fixture_verdict']) {
    const reply=requesterErrorFields({...typedCheckDecline,verdict},{mutationSent:true,action:'submit'});
    assert.equal(reply.code,'invalid_acceptance_checks');
    assert.equal(reply.request_certainty,'declined');
    assert.equal(Object.hasOwn(reply,'verdict'),false);
  }
});

test('the error action alone does not establish a definite submit refusal',()=>{
  for(const variation of [{kind:'transport'},{http_status:409},{http_status:500},{request_certainty:'unconfirmed'}]) {
    const reply=requesterErrorFields({...typedCheckDecline,action:'submit',...variation},{mutationSent:true});
    assert.notEqual(reply.code,'invalid_acceptance_checks');
    assert.equal(reply.request_certainty,variation.http_status===409?'declined':'unconfirmed');
  }
});
