import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectOwnerOffer } from '../src/owner-offer-inspection.mjs';
import { requesterEvidenceOffer } from '../src/requester-evidence-offer.mjs';
import {createRequesterWorkRoute, handleFrame, withoutRepeatedRepository, workOfferRepositoryRefusal} from '../src/mcp-stdio.mjs';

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


test('CLI receipt recovery guidance is reserved for exact accepted work without a saved receipt',async t=>{
  const {args}=fixture(t), ids={request_id:assignment.request_id,subagent_id};
  const offer=(reply)=>requesterEvidenceOffer(args,{work:async name=>{
    assert.equal(name,'dalan_work_offer','the wrapper never recovers or reoffers on its own');
    return reply;
  }});
  const saved=await offer({structuredContent:{...ids,status:'queued',cli_receipt:'saved',private_payload:'fake owner receipt body'}});
  assert.deepEqual(saved,{exitCode:0,value:{...ids,status:'queued',cli_receipt:'saved'}});

  const unavailable=await offer({structuredContent:{...ids,status:'queued',cli_receipt:'unavailable',
    receipt_recovery:{tool:'wrong_fixture_tool'},private_payload:'fake owner receipt body'}});
  assert.equal(unavailable.exitCode,0);
  const {receipt_recovery:accepted,...publicFields}=unavailable.value;
  assert.deepEqual(publicFields,{...ids,status:'queued',cli_receipt:'unavailable'});
  assert.deepEqual(accepted.arguments,ids);
  assert.equal(accepted.tool,'dalan_work_recover');
  assert.match(accepted.instruction,/accepted.*not saved.*Keep both IDs.*same authorized requester.*Do not submit again/);
  assert(Object.keys(accepted).length===3&&accepted.instruction.length<=200);

  for(const answer of [
    null,
    {structuredContent:{...ids,request_id:'another_fixture_offer',cli_receipt:'unavailable'}},
    {isError:true,structuredContent:{...ids,request_certainty:'unconfirmed',cli_receipt:'unavailable'}},
  ]) {
    const uncertain=await offer(answer);
    assert.equal(uncertain.exitCode,1);
    assert.equal(uncertain.value.request_certainty,'unconfirmed');
    assert.equal(uncertain.value.recovery.arguments.request_id,ids.request_id);
    assert.equal(uncertain.value.receipt_recovery,undefined);
    assert.equal(uncertain.value.cli_receipt,undefined);
  }

  const refused=await offer({isError:true,structuredContent:{...ids,code:'offer_refused',
    request_certainty:'declined',cli_receipt:'unavailable'}});
  assert.deepEqual(refused,{exitCode:1,value:{code:'offer_refused',request_certainty:'declined',remedy:'review_refusal',
    error:'The offer was refused. No new work was created.'}});
});

test('a duplicate or wrong execution flag never calls the owner route',async t=>{
  const {args}=fixture(t);
  for(const invalid of [[...args,'--worker','muse'],args.map(x=>x==='none'?'worker':x)]){
    const result=await requesterEvidenceOffer(invalid,{work:()=>assert.fail('invalid CLI must not call owner route')});
    assert.equal(result.exitCode,2);
    assert.equal(result.value.request_certainty,'not_sent');
  }
});

test('CLI and standard MCP preserve a scoped implementation offer and recover its one receipt', async t=>{
  const {createRequesterWorkRoute,handleFrame}=await import('../src/mcp-stdio.mjs');
  const {captureRequesterLocalContext,decodeRequesterLocalContext}=await import('../src/requester-local-context.mjs');
  const {validateIntegrationPatch}=await import('../src/workspace.mjs');
  const {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync}=await import('node:fs');
  const {dirname}=await import('node:path');
  const parent=realpathSync(tmpdir());
  const home=mkdtempSync(join(parent,'dalan-implementation-evidence-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  assert.equal(dirname(home),parent,'fixture home is inside the canonical disposable parent');
  assert.equal(realpathSync(home),home,'fixture passes the production canonical-root requirement');
  mkdirSync(join(home,'src'));
  writeFileSync(join(home,'src','allowed.js'),'export const fixture = 1;\n');
  writeFileSync(join(home,'Evidence.md'),'Synthetic reproduction notes; no confidential data.');
  writeFileSync(join(home,'credentials.md'),'This dummy file is withheld by fixture policy.');
  writeFileSync(join(home,'too-big.md'),'x'.repeat(129));
  let receiptSaves=0,unavailableReceipt=true;
  const a={schema_version:1,request_id:'fixture_implementation_offer',brief:'Fix the selected fixture.',
    execution_scope:'implementation',inputs:[{github_repo:'fixture/repository',base_sha:'a'.repeat(40)}],
    scope_paths:['src/allowed.js'],expected_output:'scoped patch and tests'};
  const file=join(home,'assignment.json');writeFileSync(file,JSON.stringify(a));
  const durable=new Map();let submits=0;
  const route=createRequesterWorkRoute({
    credential:()=> 'fixture-owner',
    capture:(selection,maxBytes)=>captureRequesterLocalContext({root:home,selection,maxBytes,localRequester:true,
      policy:{excludedPaths:['credentials.md'],credentialPathTerms:[]}}),
    call:async (path,{method,token,payload})=>{
      if(path==='/requester-capabilities')return {selected_context_max_bytes:128};
      assert.equal(token,'fixture-owner');
      if(path.startsWith('/subagent?')) {
        const id=new URL(path,'https://fixture.invalid').searchParams.get('id');
        return {subagent_id:id,work:[]};
      }
      if(path.startsWith('/get?')) {
        const id=new URL(path,'https://fixture.invalid').searchParams.get('id');
        const saved=durable.get(id);
        assert.equal(method,'GET');
        assert.equal(new URL(path,'https://fixture.invalid').searchParams.get('subagent_id'),saved.subagent_id);
        return {request_id:id,subagent_id:saved.subagent_id,status:'queued'};
      }
      assert.equal(path,'/submit');assert.equal(method,'POST');submits++;
      const {assignment,subagent_id,command_key}=payload;
      assert.equal(command_key,assignment.request_id);
      assert.equal(payload.worker,'dot');
      assert.equal(payload.delivery,'none');
      const prior=durable.get(assignment.request_id);
      if(prior)assert.deepEqual(payload,prior);else durable.set(assignment.request_id,payload);
      return {request_id:assignment.request_id,subagent_id,status:'queued',duplicate:!!prior,selected_worker:'dot'};
    },
    remember(id){
      assert(durable.has(id),'the original offer is durable before a local receipt is attempted');
      receiptSaves++;
      if(unavailableReceipt)throw new Error('fictional local receipt storage failure');
    },
  });
  const rpc=async(name,args)=>(await handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},{requesterWork:route})).result;
  const args={assignment:a,worker:'dot',execution:'worker',local_context_file:'Evidence.md',require_local_context:true};
  for(const [over,code] of [
    [{local_context_file:undefined},'context_selection_required'],
    [{local_context_file:'credentials.md'},'context_path_withheld'],
    [{local_context_file:'too-big.md'},'context_too_large'],
    [{worker:undefined},'implementation_worker_required'],
    [{assignment:{...a,inputs:[]}},'implementation_source_required'],
    [{assignment:{...a,scope_paths:[]}},'implementation_writable_scope_required'],
  ]){
    const invalid={...args,...over};
    for(const key of Object.keys(invalid))if(invalid[key]===undefined)delete invalid[key];
    const refused=await rpc('dalan_work_offer',invalid);
    assert.equal(refused.isError,true);assert.equal(refused.structuredContent.code,code);
    assert.equal(refused.structuredContent.request_certainty,'not_sent');
  }
  assert.equal(submits,0);
  const cli=await requesterEvidenceOffer(['--file',file,'--context-file','Evidence.md','--worker','dot','--execution','worker','--json'],{work:route});
  assert.equal(cli.value.cli_receipt,'unavailable');
  const retained=cli.value.receipt_recovery;
  assert.deepEqual(retained.arguments,{request_id:cli.value.request_id,subagent_id:cli.value.subagent_id});
  assert.equal(receiptSaves,1);
  const original=(await rpc(retained.tool,retained.arguments)).structuredContent;
  assert.equal(original.request_id,cli.value.request_id);
  assert.equal(original.subagent_id,cli.value.subagent_id);
  assert.equal(original.cli_receipt,'unavailable');
  assert.equal(submits,1,'recovering the accepted handle did not send another offer');
  unavailableReceipt=false;
  assert.equal(cli.exitCode,0);
  const saved=durable.get(a.request_id);
  assert.equal(saved.execution,'worker');
  assert.equal(saved.assignment.execution_scope,'implementation');
  assert.deepEqual(saved.assignment.inputs,a.inputs);
  assert.deepEqual(saved.assignment.scope_paths,a.scope_paths);
  assert.equal(decodeRequesterLocalContext(saved.assignment.brief).text,'Synthetic reproduction notes; no confidential data.');
  assert(!JSON.stringify(cli.value).includes('Synthetic reproduction notes'));
  const repeat=(await rpc('dalan_work_offer',args)).structuredContent;
  assert.equal(repeat.request_id,cli.value.request_id);assert.equal(repeat.subagent_id,cli.value.subagent_id);
  assert.equal(repeat.duplicate,true);assert.equal(durable.size,1);
  const recovered=(await rpc('dalan_work_recover',{request_id:repeat.request_id,subagent_id:repeat.subagent_id})).structuredContent;
  assert.equal(recovered.request_id,a.request_id);assert.equal(recovered.subagent_id,repeat.subagent_id);
  const fixturePatch=file=>`diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-export const fixture = 1;\n+export const fixture = 2;\n`;
  assert.deepEqual(validateIntegrationPatch(home,fixturePatch('src/allowed.js'),saved.assignment),['src/allowed.js']);
  assert.throws(()=>validateIntegrationPatch(home,fixturePatch('src/ungranted.js'),saved.assignment),/scope|allowed/i);
  const reading={...a,request_id:'fixture_read_only_evidence',execution_scope:'read-only'};
  const readonly=await rpc('dalan_work_offer',{...args,assignment:reading,execution:'none'});
  assert.equal(readonly.structuredContent.request_id,reading.request_id);
  assert.equal(durable.get(reading.request_id).assignment.execution_scope,'read-only');
  writeFileSync(file,JSON.stringify(reading));
  const escalation=await requesterEvidenceOffer(['--file',file,'--context-file','Evidence.md','--worker','dot','--execution','worker','--json'],{work:route});
  assert.equal(escalation.value.code,'implementation_scope_required');
  assert.equal(submits,3);
});

// General offers reject malformed repository shapes without touching the bridge. A missing base or scope is filled
// in by the requester defaults, so it is not refused here.
const sha='a'.repeat(40);
const pin={github_repo:'fixture/repo',base_sha:sha};
const scope_paths=['docs'];
const cases=[
  ['second repository',{assignment:{inputs:[pin,{...pin,github_repo:'fixture/another'}],scope_paths}},'multiple_repository_inputs',/separate jobs/],
  ['aliases without inputs',{repo:pin.github_repo,base:sha,assignment:{scope_paths}},'invalid_repository_inputs',/github_repo(?:,| and) base_sha/],
  ['mixed aliases with inputs',{repo:pin.github_repo,base:sha,assignment:{inputs:[pin],scope_paths}},'invalid_repository_inputs',/github_repo(?:,| and) base_sha/],
  ['unpaired alias',{base:sha,assignment:{inputs:[],scope_paths}},'invalid_repository_inputs',/github_repo(?:,| and) base_sha/],
  ['base without repository',{assignment:{inputs:[{base_sha:sha}],scope_paths}},'invalid_repository_inputs',/github_repo(?:,| and) base_sha/],
  ['scope without pin',{assignment:{inputs:[],scope_paths}},'invalid_repository_inputs',/github_repo(?:,| and) base_sha/],
  ['repository inside the assignment',{assignment:{repo:pin.github_repo,inputs:[]}},'invalid_repository_inputs',/top level/],
];

for (const [label,args,code,hint] of cases) {
  test(`offer ${label} is refused before any credential or transport use`,async()=>{
    const forbidden=()=>assert.fail('preflight attempted I/O');
    const offer=createRequesterWorkRoute({call:forbidden,credential:forbidden,capture:forbidden,remember:forbidden});
    const result=await offer('dalan_work_offer',{...args,assignment:{request_id:'fixture_preflight',schema_version:1,brief:'Read the scoped docs',expected_output:'A summary',execution_scope:'read-only',...args.assignment}});
    assert.equal(result.isError,true);
    assert.equal(result.structuredContent.code,code);
    assert.equal(result.structuredContent.request_certainty,'not_sent');
    assert.match(result.structuredContent.error,/This offer was not sent\./);
    assert.match(result.structuredContent.fix,hint);
    assert.equal(result.structuredContent.recovery,undefined);
  });
}

test('valid repository, compatible shorthand, and non-repository offers are not changed by preflight',()=>{
  const valid=[
    {assignment:{inputs:[pin],scope_paths}},
    {assignment:{inputs:[{...pin,head_sha:'b'.repeat(40)}],scope_paths}},
    {repo:pin.github_repo,base:sha,assignment:{inputs:[],scope_paths}},
    {assignment:{inputs:[]}},
    {assignment:{inputs:[pin]}},
    {assignment:{inputs:[{github_repo:pin.github_repo}],scope_paths}},
  ];
  for (const offer of valid) {
    const before=structuredClone(offer);
    assert.equal(workOfferRepositoryRefusal(offer),null);
    assert.deepEqual(offer,before);
  }
});

test('a top-level repo repeated as the only input, with no commit, is the shorthand; any other input is kept as sent',()=>{
  const repeated={repo:pin.github_repo,assignment:{inputs:[{github_repo:pin.github_repo}]}};
  const before=structuredClone(repeated);
  const dropped=withoutRepeatedRepository(repeated);
  assert.deepEqual(dropped.assignment.inputs,[]);
  assert.equal(workOfferRepositoryRefusal(dropped),null);
  assert.deepEqual(repeated,before);
  for (const kept of [
    {repo:pin.github_repo,assignment:{inputs:[pin]}},
    {repo:pin.github_repo,assignment:{inputs:[{github_repo:'fixture/another'}]}},
    {repo:pin.github_repo,assignment:{inputs:[{github_repo:pin.github_repo},{github_repo:pin.github_repo}]}},
    {repo:pin.github_repo,assignment:{inputs:[{github_repo:pin.github_repo,path:'docs'}]}},
    {assignment:{inputs:[{github_repo:pin.github_repo}]}},
  ]) assert.equal(withoutRepeatedRepository(kept),kept);
});

test('uncertain CLI offer preserves only the matching canonical recovery fingerprint',async t=>{
  const {args}=fixture(t);
  const {createHash}=await import('node:crypto');
  const request_id=assignment.request_id;
  const subagent_id='sg_'+createHash('sha256').update(request_id).digest('base64url');
  const key={request_id,subagent_id,offer_fingerprint:'f'.repeat(64)};
  let calls=0;
  const offer=(recovery)=>requesterEvidenceOffer(args,{work:async name=>{
    calls++; assert.equal(name,'dalan_work_offer');
    return {isError:true,structuredContent:{code:'owner_result_unconfirmed',request_certainty:'unconfirmed',
      recovery,retryable:true,fix:'resend this offer',private_body:'inert private text'}};
  }});
  const exact=await offer({tool:'dalan_work_recover',arguments:{...key,opaque_private:'inert private text'}});
  assert.deepEqual(exact.value.recovery,{tool:'dalan_work_recover',arguments:key});
  assert.equal(exact.value.remedy,'recover_exact_offer');
  assert.equal(exact.value.request_certainty,'unconfirmed');
  assert.doesNotMatch(JSON.stringify(exact),/retryable|resend|inert private text/);
  const wrong=await offer({tool:'dalan_work_recover',arguments:{...key,subagent_id:'sg_'+'a'.repeat(43)}});
  assert.equal(wrong.value.remedy,'inspect_original_id');
  assert.equal(wrong.value.recovery.arguments.offer_fingerprint,undefined);
  assert.equal(calls,2,'the wrapper never resubmits or recovers on its own');
});

test('a changed withdrawal key is a typed refusal, not a lost reply or a retry hint',async()=>{
  const {ownerProblem}=await import('../src/owner-http-problems.mjs');
  const key={request_id:'r091_fixture_key_conflict',subagent_id:'sg_'+'w'.repeat(32),command_key:'r091-wrong-fixture-key'};
  const raw={code:'withdrawal_key_conflict',request_certainty:'declined'};
  const route=createRequesterWorkRoute({credential:()=> 'inert-owner-capability',call:async(url,{method})=>{
    if(url.startsWith('/get?'))return {request_id:key.request_id,subagent_id:key.subagent_id,offer:{state:'accepted'}};
    assert.equal(url,'/cancel-if-queued'); assert.equal(method,'POST');
    throw Object.assign(new Error('inert private error'),{kind:'http',http_status:409,...raw});
  }});
  const result=await route('dalan_work_withdraw',key);
  assert.equal(result.isError,true);
  assert.equal(result.structuredContent.code,'withdrawal_key_conflict');
  assert.equal(result.structuredContent.remedy,'inspect_original_withdrawal');
  assert.equal(result.structuredContent.request_certainty,'declined');
  assert.doesNotMatch(JSON.stringify(result),/retry|recovery|inert private error|r091-wrong-fixture-key/);
  const problem=ownerProblem(409,{...raw,error:'inert private error'});
  assert.equal(problem.status,409);
  assert.match(problem.type,/withdrawal-key-conflict$/);
  assert.doesNotMatch(JSON.stringify(problem),/inert private error|retry/);
});

test('absolute or traversal context selectors are refused before reading work files or resolving an offer',async t=>{
  const {root,args}=fixture(t);
  let read=0,work=0,complete=0,bridge=0,capture=0;
  const route=createRequesterWorkRoute({
    complete:async params=>{complete++;return {args:params,filled:[]};},
    credential:()=> 'inert-owner',
    call:async()=>{bridge++;return {};},
    capture:()=>{capture++;throw new Error('owned fixture must not be read');},
  });
  for(const selector of [join(root,'evidence.md'),'C:/fixture/evidence.md','../evidence.md','file:///fixture/evidence.md']) {
    const cliArgs=args.map(x=>x==='evidence.md'?selector:x);
    const adapters={read:()=>{read++;return assignment;},work:async()=>{work++;return {};}};
    const cli=await requesterEvidenceOffer(cliArgs,adapters);
    const follow=await requesterEvidenceOffer([subagent_id,'fixture_prior_1206','--file',args[1],'--context-file',selector,'--json'],
      {...adapters,follow:true});
    const direct=await route('dalan_work_offer',{
      assignment,worker:'dot',execution:'none',local_context_file:selector,require_local_context:true,
    });
    assert.deepEqual({read,work,complete,bridge,capture},{read:0,work:0,complete:0,bridge:0,capture:0});
    assert.equal(cli.exitCode,2);
    assert.equal(cli.value.code,'context_invalid_selection');
    assert.equal(cli.value.request_certainty,'not_sent');
    assert.deepEqual(follow,cli);
    assert.equal(direct.structuredContent.code,'context_invalid_selection');
    assert.equal(direct.structuredContent.request_certainty,'not_sent');
    assert.equal(JSON.stringify([cli,direct]).includes(selector),false,'refusal must not copy the selector');
  }
});

test('repo-less prose mentioning an owned filename stays text and does not select the file',async t=>{
  const {root}=fixture(t);
  const prose={...assignment,brief:'Discuss the examples named evidence.md and '+join(root,'evidence.md')+'.'};
  let capture=0, payload;
  const route=createRequesterWorkRoute({
    complete:async args=>({args,filled:[]}),
    credential:()=> 'inert-owner',
    capture:()=>{capture++;throw new Error('prose cannot select bytes');},
    call:async (pathname,options)=>{
      if(pathname.startsWith('/subagent?')) return {subagent_id:new URL(pathname,'https://fixture.invalid').searchParams.get('id'),work:[]};
      assert.equal(pathname,'/submit');
      payload=options.payload;
      return {request_id:assignment.request_id,subagent_id:payload.subagent_id,status:'queued'};
    },
  });
  const result=await route('dalan_work_offer',{assignment:prose,worker:'dot',execution:'none'});
  assert.equal(result.isError,undefined,JSON.stringify(result));
  assert.equal(capture,0);
  assert.equal(payload.assignment.brief,prose.brief);
  assert.deepEqual(payload.assignment.inputs,[]);
  assert.equal(JSON.stringify(payload).includes('x'.repeat(200)),false);
});

test('only the explicitly selected repo-less document crosses the inert owner route',async t=>{
  const {root,args}=fixture(t);
  const {createHash}=await import('node:crypto');
  const {realpathSync}=await import('node:fs');
  const canonicalRoot=realpathSync(root); // The hosted runner may expose tmpdir through an alias.
  const {captureRequesterLocalContext,decodeRequesterLocalContext}=await import('../src/requester-local-context.mjs');
  const selected='Only these synthetic notes were selected.';
  const file=join(root,'evidence.md');
  writeFileSync(file,selected);
  writeFileSync(join(root,'withheld.md'),'Synthetic excluded file, not part of the selected context.');
  const offered={...assignment,brief:'Compare this evidence with the filename withheld.md mentioned here.'};
  writeFileSync(args[1],JSON.stringify(offered));
  let sent=0,selections=[];
  const route=createRequesterWorkRoute({
    complete:async args=>({args,filled:[]}),
    credential:()=> 'inert-owner',
    capture:(selection,maxBytes)=>{
      selections.push(selection);
      return captureRequesterLocalContext({root:canonicalRoot,selection,maxBytes,localRequester:true,
        policy:{excludedPaths:['withheld.md'],credentialPathTerms:[]}});
    },
    call:async (pathname,{payload})=>{
      if(pathname==='/requester-capabilities')return {selected_context_max_bytes:1024};
      if(pathname.startsWith('/subagent?')) return {subagent_id:new URL(pathname,'https://fixture.invalid').searchParams.get('id'),work:[]};
      assert.equal(pathname,'/submit'); sent++;
      const attached=decodeRequesterLocalContext(payload.assignment.brief);
      assert.deepEqual(payload.assignment.inputs,[]);
      assert.deepEqual(attached,{text:selected,manifest:{version:1,kind:'requester_text',display_name:'evidence.md',
        encoding:'utf-8',byte_length:Buffer.byteLength(selected),sha256:createHash('sha256').update(selected).digest('hex')}});
      assert.equal(JSON.stringify(payload).includes(root),false);
      assert.equal(JSON.stringify(payload).includes(canonicalRoot),false);
      assert.equal(JSON.stringify(payload).includes('Synthetic excluded file'),false);
      return {request_id:assignment.request_id,subagent_id:payload.subagent_id,status:'queued'};
    },
  });
  const result=await requesterEvidenceOffer(args,{work:route});
  assert.equal(result.exitCode,0,JSON.stringify(result));
  assert.equal(sent,1);
  assert.deepEqual(selections,['evidence.md']);
});

test('fingerprintless advice is status only and never takes in an earlier result',async t=>{
  const {args}=fixture(t);
  const inconclusive=await requesterEvidenceOffer(args,{work:async()=>{throw new Error('discarded response');}});
  const original=inconclusive.value.recovery;
  assert.equal(original.tool,'dalan_work_recover');
  assert.equal(original.arguments.inspect_only,true,'unbound advice must be explicitly non-consuming');
  const calls=[],marked=[];
  const route=createRequesterWorkRoute({credential:()=> 'inert-owner',remember:(...args)=>marked.push(args),call:async(url,{method})=>{
    calls.push([url,method]);
    const parsed=new URL(url,'http://fixture.invalid');
    if(parsed.searchParams.get('receive'))marked.push('consumed');
    return {request_id:original.arguments.request_id,subagent_id:original.arguments.subagent_id,
      status:'finished',inspection:'status_only',report:{result:'earlier fixture prose'},consumption:[{body:'not ours'}]};
  }});
  const frame=await handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:original.tool,arguments:original.arguments}},
    {requesterWork:route});
  assert.equal(frame.error,undefined);
  const result=frame.result;
  assert.deepEqual(result.structuredContent,{request_id:original.arguments.request_id,subagent_id:original.arguments.subagent_id,
    status:'finished',inspection:'status_only',request_certainty:'unconfirmed',offer_identity_verified:false});
  assert.match(calls[0][0],/^\/owner-offer-inspect\?/);
  assert.doesNotMatch(calls[0][0],/receive|reader|fingerprint/);
  assert.deepEqual(marked,[]);
  assert.doesNotMatch(JSON.stringify(result),/earlier fixture prose|not ours/);
});

test('status-only inspection never falls back to a legacy consuming read; exact recovery remains consuming',async()=>{
  const inner={request_id:'fixture_exact_offer',subagent_id:'sg_'+'s'.repeat(32)},calls=[];
  const route=createRequesterWorkRoute({credential:()=> 'inert-owner',call:async(url)=>{
    calls.push(url);
    if(url.startsWith('/owner-offer-inspect?'))throw Object.assign(new Error('unknown endpoint'),{http_status:404,kind:'http'});
    const parsed=new URL(url,'http://fixture.invalid');
    assert.equal(parsed.searchParams.get('receive'),'recover');
    assert.equal(parsed.searchParams.get('offer_fingerprint'),'f'.repeat(64));
    return {...inner,offer_identity_verified:true,status:'finished',report:{result:'matching original result'}};
  }});
  const inspected=await route('dalan_work_recover',{...inner,inspect_only:true});
  assert.equal(inspected.isError,true);
  assert.equal(inspected.structuredContent.code,'offer_inspection_unavailable');
  assert.equal(calls.length,1);
  const exact=await route('dalan_work_recover',{...inner,offer_fingerprint:'f'.repeat(64)});
  assert.equal(exact.structuredContent.report.result,'matching original result');
  assert.equal(calls.length,2);
});

test('owner inspection authenticates first and reads only matching membership status',()=>{
  const requestId='earlier_fixture_work',subagentId='sg_'+'o'.repeat(32),calls=[];
  const store={
    owner(id,token){calls.push('owner');assert.equal(id,requestId);if(token!=='fixture-owner')throw Error('denied');},
    db:{prepare(sql){calls.push('query');assert.match(sql,/SELECT a.status/);assert.doesNotMatch(sql,/report|artifact|prose|assignment\.payload/);
      return {get(id,handle){assert.equal(id,requestId);return handle===subagentId?{status:'finished',private:'unselected'}:undefined;}};}},
    get(){assert.fail('no full result projection');},
    recordFetched(){assert.fail('no fetch');},
    receiveResult(){assert.fail('no result consumption');},
    settlement:{settleDueOriginal(){assert.fail('no lazy settlement');}},
  };
  assert.throws(()=>inspectOwnerOffer(store,{requestId,subagentId,token:'another-owner'}),/denied/);
  assert.deepEqual(calls,['owner']);
  assert.throws(()=>inspectOwnerOffer(store,{requestId,subagentId:'sg_'+'x'.repeat(32),token:'fixture-owner'}),/assignment not found/);
  assert.deepEqual(inspectOwnerOffer(store,{requestId,subagentId,token:'fixture-owner'}),
    {request_id:requestId,subagent_id:subagentId,status:'finished',inspection:'status_only'});
  assert.deepEqual(calls,['owner','owner','query','owner','query']);
});
