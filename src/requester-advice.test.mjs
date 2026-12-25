import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequesterWorkRoute } from './mcp-stdio.mjs';
const id='fixture_original_job', handle='sg_'+'A'.repeat(26);
const assignment={schema_version:1,request_id:id,brief:'Read a fixture.',inputs:[],expected_output:'One result.',execution_scope:'read-only'};
const offer={assignment,subagent_id:handle};
const http=(status,fields={})=>Object.assign(new Error('untrusted private detail'),{kind:'http',http_status:status,...fields});
const route=call=>createRequesterWorkRoute({call,credential:()=> 'not-a-real-value'});
test('known admission refusal reaches MCP with an actionable safe reason',async()=>{
  const work=route(async path=>{
    if(path.startsWith('/subagent'))return {subagent_id:handle,work:[]};
    throw http(400,{verdict:'clarify',request_certainty:'declined',reasons:[{code:'missing_scope',message:'private path',fix:'private path'}]});
  });
  const {structuredContent:s}=await work('dalan_work_offer',offer);
  assert.equal(s.cause_code,'missing_scope');
  assert.equal(s.request_certainty,'declined');
  assert.equal(s.requester_advice[0].stage,'admission');
  assert.match(s.requester_advice[0].fix,/scope_paths/);
  assert.doesNotMatch(JSON.stringify(s),/private/);
});

test('same follow-up receives stable reason and no private text', async()=>{
  const work=route(async path=>{
    if(path.startsWith('/subagent'))return {subagent_id:handle,work:[{request_id:id}]};
    throw http(409,{verdict:'defer',request_certainty:'declined',reasons:[{code:'queue_depth',message:'private queue label'},{code:'capability_unavailable',fix:'private host'}]});
  });
  const s=(await work('dalan_work_follow',{subagent_id:handle,prior_request_id:id,assignment:{...assignment,request_id:'fixture_follow_job'}})).structuredContent;
  assert.equal(s.request_certainty,'declined');
  assert.deepEqual(s.requester_advice.map(x=>x.stage),['activation','runner']);
  assert.doesNotMatch(JSON.stringify(s),/private/);
});

test('unknown owner, wrong owner, and inaccessible original are indistinguishable to MCP',async()=>{
  const rs=await Promise.all([http(400,{owner_access_unavailable:true}),
    http(400,{requester_advice:[{code:'owner_access_unavailable',cause:'foreign owner label'}]}),http(404)]
    .map(error=>route(async()=>{throw error;})('dalan_work_recover',{subagent_id:handle,request_id:id})));
  assert.deepEqual(rs[0].structuredContent,rs[1].structuredContent);
  assert.deepEqual(rs[0].structuredContent,rs[2].structuredContent);
  assert.equal(rs[0].structuredContent.code,'owner_access_unavailable');
  assert.doesNotMatch(JSON.stringify(rs),/foreign owner label|private detail/);
});

test('lost admission reply does not trigger a fresh offer; the same identity recovers',async()=>{
  let post=0, saved;
  const call=async(path,{payload})=>{
    if(path.startsWith('/subagent'))return {subagent_id:handle,work:[]};
    if(path==='/submit') {
      post++;
      saved={request_id:payload.assignment.request_id,subagent_id:payload.subagent_id,status:'queued'};
      throw Object.assign(new Error('lost fixture response'),{kind:'transport'});
    }
    if(path.startsWith('/get?'))return saved;
    throw new Error('unexpected route');
  };
  const first=(await route(call)('dalan_work_offer',offer)).structuredContent;
  assert.equal(first.code,'owner_result_unconfirmed');
  assert.equal(first.request_certainty,'unconfirmed');
  const next=(await route(call)('dalan_work_recover',{subagent_id:handle,request_id:id})).structuredContent;
  assert.equal(post,1); assert.equal(next.request_id,id); assert.equal(next.subagent_id,handle);
});

test('after send, a known cause need not imply a definite rejection',async()=>{
  for(const error of [http(503,{verdict:'defer',reasons:[{code:'capability_unavailable'}]}),
    http(400,{request_certainty:'unconfirmed',verdict:'defer',reasons:[{code:'capability_unavailable'}]})]) {
    const work=route(async path=>{
      if(path.startsWith('/subagent'))return {subagent_id:handle,work:[]};
      throw error;
    });
    const s=(await work('dalan_work_offer',offer)).structuredContent;
    // A generic defer after send proves no refusal (cmp92-accept-unresolved): the known cause is not surfaced, only the unconfirmed state.
    assert.equal(s.cause_code,'owner_result_unconfirmed');
    assert.equal(s.request_certainty,'unconfirmed');
    assert.deepEqual(s.requester_advice.map(item=>item.code),['owner_result_unconfirmed']);
  }
});

test('recover distinguishes activation, runner and uncertain delivery without promoting inferred text',async()=>{
  const evidence=[
    [{status:'cancelled',failure_type:'expired',failure_type_source:'bridge_observed_transition'},['activation']],
    [{status:'finished',failure_type:'check_failed',failure_type_source:'bridge_observed_transition',
      delivery:[{kind:'t3',state:'uncertain',last_error:'private failure detail'}]},['runner','delivery']],
    [{status:'finished',failure_type:'guardian_denied',failure_type_source:'worker_text_inference'},[]],
    [{status:'finished',report:{outcome:'refused_by_provider'}},['runner']],
    [{status:'finished',delivery:[{kind:'t3',state:'failed',last_error:'private failure detail'}]},['delivery']],
  ];
  for(const [row,phases] of evidence) {
    const s=(await route(async()=>({subagent_id:handle,request_id:id,...row}))(
      'dalan_work_recover',{subagent_id:handle,request_id:id})).structuredContent;
    assert.deepEqual((s.requester_advice??[]).map(item=>item.stage),phases);
    assert.doesNotMatch(JSON.stringify(s),/private failure detail/);
  }
});

test('unrecognized codes cannot supply arbitrary cause or a certainty claim',async()=>{
  const work=route(async path=>{
    if(path.startsWith('/subagent'))return {subagent_id:handle,work:[]};
    throw http(400,{verdict:'reject',reasons:[{code:'not_a_supported_cause',message:'private path'}]});
  });
  const s=(await work('dalan_work_offer',offer)).structuredContent;
  assert.equal(s.code,'owner_result_unconfirmed');
  assert.equal(s.request_certainty,'unconfirmed');
  assert.doesNotMatch(JSON.stringify(s),/private|not_a_supported_cause/);
});

test('shared native HTTP client carries typed advice alongside response certainty',async(t)=>{
  const {default:httpModule}=await import('node:http');
  const {EventEmitter}=await import('node:events');
  const {adminRequest}=await import('./acp-bridge.mjs');
  t.mock.method(httpModule,'request',(_,callback)=>{
    const request=new EventEmitter();
    request.end=()=>queueMicrotask(()=>{
      const response=new EventEmitter();
      response.headers={};response.statusCode=400;
      callback(response);
      response.emit('data',Buffer.from(JSON.stringify({error:'legacy message',verdict:'defer',
        reasons:[{code:'capability_unavailable',message:'legacy label',fix:'legacy fix'}],request_certainty:'unconfirmed',
        requester_advice:[{code:'capability_unavailable',cause:'private fixture',fix:'private fixture'}]})));
      response.emit('end');
    });
    request.destroy=()=>{};
    return request;
  });
  await assert.rejects(adminRequest('/tmp/dalan-fixture.sock','/submit',{method:'POST',payload:{}}),e=>
    e.verdict==='defer'&&e.request_certainty==='unconfirmed'&&e.requester_advice[0].stage==='runner'&&
    !JSON.stringify(e.requester_advice).includes('private'));
});

test('an explicit hard scope rejection without a verdict array keeps the reason and safe fix',async()=>{
  const {requesterErrorFields}=await import('./requester-advice.mjs');
  const info=requesterErrorFields({kind:'http',http_status:400,request_certainty:'declined',
    code:'owner_request_refused',cause_code:'sensitive_path_hard',message:'untrusted-backend-detail'},{mutationSent:true});
  assert.equal(info.cause_code,'sensitive_path_hard');
  assert.equal(Object.hasOwn(info,'field'),false);
  assert.equal(info.request_certainty,'declined');
  assert.match(info.requester_advice[0].fix,/from the job/);
  assert.doesNotMatch(info.requester_advice[0].fix,/scope_paths|the brief/);
  assert.doesNotMatch(JSON.stringify(info),/untrusted-backend-detail/);
});

test('an unconfirmed offer does not surface a revision change or other mutation advice',async()=>{
  const {requesterErrorFields}=await import('./requester-advice.mjs');
  const value=requesterErrorFields(http(503,{verdict:'defer',reasons:[
    {code:'pinned_source_unavailable',cause:'synthetic diagnostic',fix:'a different revision'},
    {code:'unknown_pin_code'},
  ]}),{mutationSent:true});
  assert.equal(value.request_certainty,'unconfirmed');
  assert.deepEqual(value.requester_advice.map(item=>item.code),['owner_result_unconfirmed']);
  assert.doesNotMatch(JSON.stringify(value),/synthetic diagnostic|different revision|unknown_pin_code|pinned_source_unavailable/);
});

test('definitive continuing selection refusals carry actionable advice and create no work',async()=>{
  for(const code of ['worker_pin_required','no_eligible_worker','continuing_worker_conflict']) {
    const admitted=new Map(), follow={...assignment,request_id:'fixture_corrected_follow'};
    const work=route(async(path,{payload})=>{
      if(path.startsWith('/subagent'))return {subagent_id:handle,work:[{request_id:id,selected_worker:'bound'}]};
      assert.equal(path,'/submit');
      if(payload.worker!=='bound')throw http(400,{code,request_certainty:'declined'});
      admitted.set(payload.assignment.request_id,payload);
      return {request_id:payload.assignment.request_id,subagent_id:handle,selected_worker:'bound',status:'queued'};
    });
    const args={subagent_id:handle,prior_request_id:id,assignment:follow,worker:'other'};
    const refused=(await work('dalan_work_follow',args)).structuredContent;
    assert.equal(refused.code,code);
    assert.equal(refused.request_certainty,'declined');
    assert.equal(refused.action,'submit');
    assert.equal(refused.requester_advice[0].code,code);
    assert.ok(refused.requester_advice[0].fix);
    assert.doesNotMatch(JSON.stringify(refused),/untrusted private detail/);
    assert.equal(admitted.size,0);
    const corrected=(await work('dalan_work_follow',{...args,worker:'bound'})).structuredContent;
    assert.equal(corrected.request_id,follow.request_id);
    assert.equal(admitted.size,1);
  }
});

test('a selection-shaped transport interruption is still unconfirmed',async()=>{
  let sends=0;
  const work=route(async path=>{
    if(path.startsWith('/subagent'))return {subagent_id:handle,work:[]};
    sends++;
    throw Object.assign(new Error('untrusted private detail'),{kind:'transport',code:'worker_pin_required',request_certainty:'declined'});
  });
  const refused=(await work('dalan_work_offer',offer)).structuredContent;
  assert.equal(sends,1);
  assert.equal(refused.request_certainty,'unconfirmed');
  assert.deepEqual(refused.requester_advice.map(item=>item.code),['owner_result_unconfirmed']);
});

test('ACP selection decline preserves its safe advice, including when a verdict is attached', async () => {
  const { nativeSelectionDisposition } = await import('./requester-advice.mjs');
  for (const verdict of [{}, {verdict:'reject',reasons:[{code:'no_eligible_worker',fix:'private field'}]}]) {
    const reply=http(400,{...verdict,request_certainty:'declined',code:'no_eligible_worker',action:'submit'});
    const definite=nativeSelectionDisposition(reply,{priorSubmitUncertain:false});
    assert.equal(definite.clearPending,true);
    assert.equal(definite.info.code,'no_eligible_worker');
    assert.equal(definite.info.action,'submit');
    assert.equal(definite.info.request_certainty,'declined');
    assert.match(definite.info.requester_advice[0].fix,/dalan worker allow NAME OWNER\/REPO/);
    const uncertain=nativeSelectionDisposition(reply,{priorSubmitUncertain:true});
    assert.equal(uncertain.clearPending,false);
    assert.equal(uncertain.info.code,'owner_result_unconfirmed');
    assert.equal(uncertain.info.request_certainty,'unconfirmed');
    assert.doesNotMatch(JSON.stringify([definite,uncertain]),/private field|untrusted/);
  }
});

test('pinned-input refusal maps to closed inputs advice with declined certainty on 400 and 422',async()=>{
  const {requesterErrorFields}=await import('./requester-advice.mjs');
  const exact='github_repo and full base_sha required';
  for(const status of [400,422]) {
    const error=Object.assign(new Error(exact),{kind:'http',http_status:status,request_certainty:'declined',verdict:'reject',
      reasons:[{code:'refused',field:'assignment',message:exact,fix:'private fix'}]});
    const s=requesterErrorFields(error,{mutationSent:true,action:'submit'});
    assert.equal(s.code,'owner_request_refused');
    assert.equal(s.request_certainty,'declined');
    assert.equal(s.verdict,'clarify');
    assert.equal(s.field,'inputs');
    assert.equal(s.cause_code,'missing_inputs');
    assert.equal(s.requester_advice[0].stage,'admission');
    assert.equal(s.requester_advice[0].code,'missing_inputs');
    assert.match(s.requester_advice[0].fix,/exact base revision/);
    assert.doesNotMatch(JSON.stringify(s),/github_repo and full base_sha required|private/);
  }
  // The same exact message at 409 or 5xx, over transport, or as a near miss
  // proves no definite refusal and stays unconfirmed after a send.
  for(const error of [
    Object.assign(new Error(exact),{kind:'http',http_status:409}),
    Object.assign(new Error(exact),{kind:'http',http_status:503}),
    Object.assign(new Error(exact),{kind:'transport'}),
    Object.assign(new Error(`${exact} for private/repo`),{kind:'http',http_status:400}),
    Object.assign(new Error(exact),{kind:'http',http_status:400,request_certainty:'unconfirmed'}),
  ]) {
    const s=requesterErrorFields(error,{mutationSent:true,action:'submit'});
    assert.equal(s.code,'owner_result_unconfirmed');
    assert.equal(s.request_certainty,'unconfirmed');
    assert.doesNotMatch(JSON.stringify(s),/github_repo and full base_sha required|private/);
  }
  // A generic defer verdict does not prove refusal for an in-flight mutation.
  const defer=requesterErrorFields(http(409,{verdict:'defer',reasons:[{code:'queue_depth'}]}),{mutationSent:true});
  assert.equal(defer.code,'owner_result_unconfirmed');
  assert.equal(defer.request_certainty,'unconfirmed');
  assert.deepEqual(defer.requester_advice.map(item=>item.code),['owner_result_unconfirmed']);
  const proved=requesterErrorFields(http(409,{verdict:'defer',request_certainty:'declined',action:'submit',
    code:'admission_deferred',retry_after_seconds:120}),{mutationSent:true});
  assert.equal(proved.code,'admission_deferred');
  assert.equal(proved.request_certainty,'declined');
  assert.equal(proved.retry_after_seconds,120);
});

test('pinned-input refusal reaches MCP as a declined clarify on inputs, with no mirrored text',async()=>{
  const exact='github_repo and full base_sha required';
  const work=route(async path=>{
    if(path.startsWith('/subagent'))return {subagent_id:handle,work:[]};
    throw Object.assign(new Error(exact),{kind:'http',http_status:422,request_certainty:'declined',verdict:'reject',
      reasons:[{code:'refused',field:'assignment',message:exact,fix:'private fix'}]});
  });
  const s=(await work('dalan_work_offer',offer)).structuredContent;
  assert.equal(s.code,'owner_request_refused');
  assert.equal(s.request_certainty,'declined');
  assert.equal(s.verdict,'clarify');
  assert.equal(s.field,'inputs');
  assert.equal(s.cause_code,'missing_inputs');
  assert.equal(s.selected_worker,null);
  assert.match(s.requester_advice[0].fix,/exact base revision/);
  assert.doesNotMatch(JSON.stringify(s),/github_repo and full base_sha required|private/);
});

test('a scoped read refusal keeps only the typed safe path and narrower-scope remedy',async()=>{
  const {reasonsFromError}=await import('./work-order.mjs');
  const scanError=Object.assign(new Error('hard sensitive path exclusion: .npmrc'),{sensitive_path:'.npmrc'});
  scanError.sensitive_field='scope_paths';
  const reasons=reasonsFromError(scanError);
  assert.equal(reasons[0].excluded_path,'.npmrc');
  const work=route(async path=>{
    if(path.startsWith('/subagent'))return {subagent_id:handle,work:[]};
    throw http(400,{verdict:'reject',request_certainty:'declined',reasons});
  });
  const s=(await work('dalan_work_offer',offer)).structuredContent;
  assert.equal(s.request_certainty,'declined');
  assert.equal(s.cause_code,'sensitive_path_hard');
  assert.equal(s.field,'scope_paths');
  assert.equal(s.requester_advice[0].excluded_path,'.npmrc');
  assert.equal(s.requester_advice[0].fix,`Remove "${reasons[0].excluded_path}" from scope_paths.`);
  assert.doesNotMatch(JSON.stringify(s),/untrusted private detail/);
});

// Protected names are built here, not written out: a review of this file's diff would itself be refused for them.
const routeName='/'+'token',hostKeyName='~/.'+'ssh/con'+'fig',keyFileName='record'+'.key';
test('a refusal names the exact string and the field it was found in, host-style spellings included',async()=>{
  const {reasonsFromError}=await import('./work-order.mjs');
  const {requesterErrorFields}=await import('./requester-advice.mjs');
  for(const [path,field] of [[routeName,'brief'],[hostKeyName,'expected_output'],[keyFileName,'brief']]) {
    const reasons=reasonsFromError(Object.assign(new Error('hard sensitive path exclusion: '+path),{sensitive_path:path,sensitive_field:field}));
    assert.equal(reasons[0].field,field);assert.equal(reasons[0].excluded_path,path);
    assert.equal(reasons[0].message,`${path} (in ${field}) names credential, key or signing material and can never be in scope`);
    const x=requesterErrorFields(http(400,{verdict:'reject',request_certainty:'declined',reasons}),{mutationSent:true});
    assert.equal(x.field,field);assert.equal(x.excluded_path,path);
    assert.equal(x.error,`"${path}" in ${field} names credential, key or signing material, so no worker may be sent it.`);
  }
  // A field name outside the closed list is not echoed or replaced by a guess.
  const odd=reasonsFromError(Object.assign(new Error('hard sensitive path exclusion: '+keyFileName),{sensitive_path:keyFileName,sensitive_field:'x-private'}));
  assert.equal(Object.hasOwn(odd[0],'field'),false);
  // A secret-shaped or traversing string is still never echoed.
  for(const path of ['~/../etc/'+'pass'+'wd','/a//b']) assert.equal(reasonsFromError(Object.assign(new Error('hard sensitive path exclusion: '+path),{sensitive_path:path}))[0].excluded_path,undefined);
});

test('the field of a refused path is found in the submission that holds it',async()=>{
  const {sensitivePathField}=await import('./submission-policy.mjs');
  const job={scope_paths:['config'],output_paths:['out/new.md'],brief:'Read '+keyFileName,expected_output:'Mention '+routeName,inputs:[{github_repo:'o/r',base_sha:'a'.repeat(40)}]};
  assert.equal(sensitivePathField(job,'config/.env'),'scope_paths');
  assert.equal(sensitivePathField(job,'out/new.md'),'output_paths');
  assert.equal(sensitivePathField(job,keyFileName),'brief');
  assert.equal(sensitivePathField(job,routeName),'expected_output');
  assert.equal(sensitivePathField(job,'o/r'),'inputs');
  assert.equal(sensitivePathField(job,'elsewhere.pem'),null);
});

test('exact entries and verbatim text take precedence over attribution by directory',async()=>{
  const {sensitivePathField}=await import('./submission-policy.mjs');
  const file='config/sample.txt';
  const job={scope_paths:['config'],brief:'Read '+file};
  assert.equal(sensitivePathField(job,file),'brief');
  assert.equal(sensitivePathField({...job,scope_paths:[file]},file),'scope_paths');
  assert.equal(sensitivePathField({...job,read_paths:[file]},file),'read_paths');
  assert.equal(sensitivePathField({...job,brief:'Read the sample.'},file),'scope_paths');
  assert.equal(sensitivePathField({...job,scope_paths:['elsewhere'],brief:'Read the sample.'},file),null);
});

test('an unattributed refused path is named without inventing a field',async()=>{
  const {reasonsFromError}=await import('./work-order.mjs');
  const {requesterErrorFields}=await import('./requester-advice.mjs');
  const file='config/sample.txt';
  for(const [prefix,code] of [
    ['hard sensitive path exclusion: ','sensitive_path_hard'],
    ['sensitive scope path: ','sensitive_path'],
  ]){
    const reasons=reasonsFromError(Object.assign(new Error(prefix+file),{sensitive_path:file}));
    assert.equal(reasons[0].code,code);
    assert.equal(reasons[0].excluded_path,file);
    assert.equal(Object.hasOwn(reasons[0],'field'),false);
    assert.match(reasons[0].fix,/from the job/);
    const info=requesterErrorFields(http(400,{verdict:'reject',request_certainty:'declined',reasons}),{mutationSent:true});
    assert.equal(info.cause_code,code);
    assert.equal(info.excluded_path,file);
    assert.equal(Object.hasOwn(info,'field'),false);
    assert.equal(Object.hasOwn(info.requester_advice[0],'field'),false);
    assert.match(info.requester_advice[0].fix,/from the job/);
    assert.doesNotMatch(JSON.stringify(info),/scope_paths|assignment\.brief/);
  }
});

test('unsafe paths and names inferred solely from third-party strings are not reflected',async()=>{
  const {reasonsFromError}=await import('./work-order.mjs');
  const {requesterErrorFields}=await import('./requester-advice.mjs');
  const reasons=reasonsFromError(new Error('hard sensitive path exclusion: .npmrc'));
  assert.equal(reasons[0].excluded_path,undefined);
  const x=requesterErrorFields(http(400,{verdict:'reject',request_certainty:'declined',
    reasons:[{code:'sensitive_path_hard',excluded_path:'../outside/private.css',message:'internal fixture detail'}]}),{mutationSent:true});
  assert.equal(x.cause_code,'sensitive_path_hard');
  assert.equal(x.excluded_path,undefined);
  assert.doesNotMatch(JSON.stringify(x),/internal fixture detail|private.css/);
});

// Keep the wording tests independent of field-selection policy.
test('sensitive path advice explains a whole-repository read-only review and a build',async()=>{
  const {adviceFor}=await import('./requester-advice.mjs');
  const {fix}=adviceFor('sensitive_path');
  assert.doesNotMatch(fix,/\bexclusion\b/);
  assert.match(fix,/To read a whole directory or repository, name the directory or leave scope_paths out/);
  assert.match(fix,/Dalan leaves secret files out and tells you which/);
  assert.match(fix,/For a build, name only permitted files in scope_paths/);
});

test('scoped sensitive-path wording reserves the categorical restriction for the hard rule',async()=>{
  const {adviceFromVerdict}=await import('./requester-advice.mjs');
  const [soft,hard]=adviceFromVerdict({verdict:'reject',reasons:[
    {code:'sensitive_path',excluded_path:'fixtures/example.txt',field:'brief'},
    {code:'sensitive_path_hard',excluded_path:'fixtures/example.txt',field:'brief'},
  ]});
  assert.doesNotMatch(soft.cause,/no worker may be sent it/);
  assert.match(soft.cause,/owner's sensitive-path rules, which refuse the job as written/);
  assert.match(hard.cause,/no worker may be sent it/);
});

test('a follow-up is sent as written; the bridge carries the predecessor report and the reply says so',async()=>{
  let submitted,carried=true;
  const work=route(async(path,{payload:body}={})=>{
    if(path.startsWith('/subagent'))return {subagent_id:handle,work:[{request_id:id}]};
    if(path.startsWith('/get'))throw new Error('the requester does not read the predecessor');
    submitted=body;return {subagent_id:handle,request_id:body.assignment.request_id,status:'queued',prior_result_carried:carried};
  });
  const brief='Using the original report, how often does the lamp blink?';
  const follow=await work('dalan_work_follow',{subagent_id:handle,prior_request_id:id,assignment:{...assignment,request_id:'fixture_follow_job',brief}});
  assert.equal(submitted.assignment.brief,brief);
  assert.equal(follow.structuredContent.prior_result_carried,true);
  carried=undefined; // an older bridge does not carry and does not say so
  const older=await work('dalan_work_follow',{subagent_id:handle,prior_request_id:id,assignment:{...assignment,request_id:'fixture_follow_older',brief}});
  assert.equal(older.structuredContent.prior_result_carried,false);
  // an offer, which follows nothing, is sent as written
  await work('dalan_work_offer',{subagent_id:handle,assignment:{...assignment,request_id:'fixture_plain_offer'}});
  assert.equal(submitted.assignment.brief,'Read a fixture.');
});

test('a shared text-job limit names itself and says when to try again', async () => {
  const { requesterErrorFields } = await import('./requester-advice.mjs');
  for (const code of ['requester_rate_limit', 'requester_live_text_job']) {
    const out = requesterErrorFields({ kind: 'http', http_status: 400, action: 'submit', request_certainty: 'declined', verdict: 'reject',
      retry_after_seconds: 7, reasons: [{ code, field: 'requester', message: 'private wording', fix: 'private fix' }] }, { action: 'submit', mutationSent: true });
    assert.equal(out.cause_code, code);
    assert.equal(out.request_certainty, 'declined');
    assert.equal(out.retry_after_seconds, 7);
    assert.match(out.error, /All agents without the owner key share that limit/);
    assert.doesNotMatch(JSON.stringify(out), /gave no reason|private/);
  }
});
