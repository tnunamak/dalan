#!/usr/bin/env node
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
const fetch=fetchForPublicHost('dot-bridge.example.test');
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DotBridgeAdapter } from './conformance/adapter-dot-bridge.mjs';

const questionNames=new Set(['ask_question','consume_answer']);
const encode=catalog=>JSON.stringify(catalog,null,1)+'\n';
const snapshot=async adapter=>{
  const call=async(method,params={})=>{
    const response=await fetch(`http://127.0.0.1:${adapter.port}/${adapter.secret}/mcp`,{
      method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${adapter.token('W1')}`},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(5000),
    });
    assert.equal(response.status,200);
    const reply=await response.json();assert(!reply.error,JSON.stringify(reply.error));return reply.result;
  };
  const catalog={discover:await call('server/discover'),initialize:await call('initialize',{protocolVersion:'2025-11-25'}),tools:await call('tools/list'),events:await call('events/list')};
  // An authenticated tools/list also names the bridge's current worker release (r091-harness-claim-freshness), and its schema digest
  // differs by profile by design. The frozen catalog is everything else, so each snapshot keeps the release block aside, unenumerated.
  const release=catalog.tools._meta?.['dev.dalan/worker-release'];
  delete catalog.tools._meta;
  Object.defineProperty(catalog,'release',{value:release,enumerable:false});
  return catalog;
};
const adapters=[];
async function start(profile){
  const adapter=new DotBridgeAdapter({serverEnv:{DOT_BRIDGE_CATALOG_PROFILE:profile}});adapters.push(adapter);
  await adapter.init();await adapter.reset();return adapter;
}
try {
  // Undefined removes the adapter's test opt-in and exercises the service default.
  const stable=await start(undefined),stableCatalog=await snapshot(stable);
  assert(!stableCatalog.tools.tools.some(tool=>questionNames.has(tool.name)));
  const golden=JSON.parse(fs.readFileSync(new URL('./fixtures/catalog.golden.json',import.meta.url),'utf8'));
  const {version}=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  golden.discover._meta['io.modelcontextprotocol/serverInfo'].version=version;
  golden.initialize.serverInfo.version=version;
  // The OAuth fixture uses a 60-second configured lease maximum. All other fields
  // must match the frozen no-auth golden, including order and descriptions.
  for(const tool of golden.tools.tools){
    if(tool.name==='claim')tool.inputSchema.properties.lease_ms.maximum=60000;
    const read=['list_pending','get','list_files','read_file','workspace_result','list_tools','call_tool_read','t3_thread_list','t3_thread_read'].includes(tool.name);
    // External issuers advertise the legacy scope names, matching the protected-resource metadata and challenge.
    tool.securitySchemes=[{type:'oauth2',scopes:[read?'dot-bridge.read':'dot-bridge.work']}];
  }
  const {release}=stableCatalog;
  assert(release&&release.version===version&&/^[a-f0-9]{64}$/.test(release.release_id)&&/^[a-f0-9]{64}$/.test(release.instructions_sha256)&&
    /^[a-f0-9]{64}$/.test(release.schema_sha256)&&release.event_id==='release_'+release.release_id,'authenticated tools/list names the current worker release');
  assert.equal(encode(stableCatalog),encode(golden),'default OAuth catalog diverged from stable profile');
  const before=JSON.stringify(stable.q('SELECT * FROM job_questions'));
  for(const name of questionNames){
    const response=await stable.mcp('W1',name,{request_id:'req_hidden_profile',claim_id:'hidden',question_id:'Q',...(name==='ask_question'?{text:'hidden'}:{})});
    assert.match(response.error,/unknown tool/);
  }
  assert.equal(JSON.stringify(stable.q('SELECT * FROM job_questions')),before);
  const explicit=await start('stable');assert.equal(encode(await snapshot(explicit)),encode(stableCatalog));
  const submitWorkerFixture=async label=>{
    const id=stable.requestId(label);
    const queued=await stable.admin('POST','/submit',{
      assignment:{schema_version:1,request_id:id,brief:'Queue a read-only release fixture',inputs:[],expected_output:'answer',execution_scope:'read-only'},
      delivery:'none',owner_token:stable.ownerToken(label),
    });
    assert.ok(queued.value,JSON.stringify(queued.error??null));
    const claim=await stable.mcp('W1','claim',{request_id:id,claimant:label});
    assert.ok(claim.value?.claim_id,JSON.stringify(claim.error??null));
    return {id,claim:claim.value};
  };
  const handoff=await submitWorkerFixture('release-once');
  const releaseArgs={request_id:handoff.id,claim_id:handoff.claim.claim_id,epoch:handoff.claim.epoch,note:'Left a continuity note. '+ '配'.repeat(3000)};
  const deniedRelease=await stable.mcp('W1','release',{...releaseArgs,epoch:releaseArgs.epoch+1});
  assert.match(deniedRelease.error,/epoch/);
  const released=await stable.mcp('W1','release',releaseArgs);
  assert.equal(released.value?.released,true);
  assert.equal(released.value?.duplicate,false);
  const savedContinuity=stable.q1('SELECT note FROM progress WHERE request_id=? ORDER BY rowid DESC LIMIT 1',handoff.id)?.note;
  assert.ok(savedContinuity?.startsWith('Left a continuity note.'));
  assert.ok(Buffer.byteLength(savedContinuity)<=4096&&savedContinuity.endsWith(' [note truncated]'),'schema-valid multibyte note does not prevent release');
  const repeated=await stable.mcp('W1','release',releaseArgs);
  assert.equal(repeated.value?.duplicate,true);
  const successor=await stable.mcp('W1','claim',{request_id:handoff.id,claimant:'release-successor'});
  assert.equal(successor.value?.epoch,releaseArgs.epoch+1);
  assert.ok((await stable.mcp('W1','finish',{request_id:handoff.id,claim_id:successor.value.claim_id,outcome:'completed',result:'Successor finished.'})).value?.receipt_id);
  const ordinary=await submitWorkerFixture('ordinary-finish');
  const finished=await stable.mcp('W1','finish',{request_id:ordinary.id,claim_id:ordinary.claim.claim_id,outcome:'completed',result:'Original worker finished.'});
  // After the job ends the worker's get is status-only; the owner view carries the report.
  assert.equal((await stable.mcp('W1','get',{request_id:ordinary.id})).value?.report,null);
  const retrieved=await stable.admin('GET',`/get?id=${encodeURIComponent(ordinary.id)}&peek=1`,undefined,stable.ownerToken('ordinary-finish'));
  assert.equal(retrieved.value?.report?.receipt_id,finished.value?.receipt_id);
  assert.ok(finished.value?.receipt_id);
  assert.equal(retrieved.value?.report?.result,'Original worker finished.');
  const enabled=await start('questions-v1'),enabledCatalog=await snapshot(enabled);
  const batch=await start('batch-claim-v1'),batchCatalog=await snapshot(batch);
  const finishEvidence={runs:{type:'array',maxItems:8,items:{type:'object'},description:'Worker run receipts: command, exit_code, optional output_tail and source_pin. Set kind to check for an actual verification command, or source_validation for checkout validation alone.'},session:{type:'object'},run_limit:{type:'string',maxLength:1024}};
  function withoutFinishEvidence(catalog) {
    const tools=structuredClone(catalog.tools);
    const {properties,required}=tools.tools.find(tool=>tool.name==='finish').inputSchema;
    for(const [field,schema] of Object.entries(finishEvidence)) {
      assert.deepEqual(properties[field],schema,`finish evidence ${field}`);
      assert(!required.includes(field),`finish evidence ${field} must be optional`);
      delete properties[field];
    }
    return tools;
  }
  const batchSchema=name=>batchCatalog.tools.tools.find(tool=>tool.name===name).inputSchema;
  for (const [name,field,schema] of [
    ['list_pending','free_slots',{type:'integer',minimum:0,maximum:8}],
    ['claim','heartbeat_ms',{type:'integer',minimum:10000,maximum:300000}],
    ['claim','run_timeout_ms',{type:'integer',minimum:10000,maximum:60000}],
    ['get','input_offset',{type:'integer',minimum:0,maximum:524288}],
  ]) {
    assert.deepEqual(batchSchema(name).properties[field],schema);
    assert(!batchSchema(name).required.includes(field));
  }
  // Lock every prior definition to the old digest and pin the new additive
  // descriptor independently across the modern OAuth profiles.
  // checkpoint is a second additive descriptor, pinned to the golden the same way as release.
  const withoutRelease=tools=>({...tools,tools:tools.tools.filter(tool=>!['release','checkpoint'].includes(tool.name))});
  for(const name of ['release','checkpoint']) {
    const additive=golden.tools.tools.find(tool=>tool.name===name);
    assert.ok(additive,name+' is in the golden');
    for(const snapshot of [stableCatalog,enabledCatalog,batchCatalog]) assert.deepEqual(snapshot.tools.tools.find(tool=>tool.name===name),additive);
  }
  // batch-claim-v1 advertises the typed question tools with the questions-v1
  // definitions, and its progress description points at ask_question, not a note.
  for(const name of questionNames)
    assert.deepEqual(batchCatalog.tools.tools.find(tool=>tool.name===name),
      enabledCatalog.tools.tools.find(tool=>tool.name===name),name+' on batch-claim-v1');
  assert.equal(batchCatalog.tools.tools.find(tool=>tool.name==='progress').description,
    'Append progress. A note over 4096 bytes is cut. A note that starts with BLOCKED: or QUESTION: only notifies the owner; it is not a question the requester can answer. To ask the requester, call ask_question, then release your claim.');
  const catalogHashes=Object.fromEntries(Object.entries({stable:withoutRelease(stableCatalog.tools),questions:withoutRelease(withoutFinishEvidence(enabledCatalog)),batch:withoutRelease(withoutFinishEvidence(batchCatalog))})
    .map(([name,tools])=>[name,createHash('sha256').update(encode(tools)).digest('hex')]));
  console.log('native tools/list',JSON.stringify(catalogHashes));
  assert.deepEqual(catalogHashes,{
    stable:'ae847c807e104317420373d0083159f46fe757ad1bf20b1be02dd3aa5769520b',
    questions:'201fbb5affb708abfd6d2e97693b25b23ef515f0f5107d5fe7b97c45a1d7aa2c',
    batch:'5f89c58c3acb10f1a78df9018c5fa6f9303644385ff98f95b8f6521d00283645',
  });
  const strict=await start('protocol-v0'),strictCatalog=await snapshot(strict);
  assert(strictCatalog.tools.tools.some(tool=>tool.name==='renew_claim'));
  const priorProfile=structuredClone(strictCatalog);
  priorProfile.tools.tools=priorProfile.tools.tools.filter(tool=>tool.name!=='renew_claim');
  for(const tool of priorProfile.tools.tools) {
    for(const field of ['command_key','expected_revision','epoch']) delete tool.inputSchema.properties[field];
    if(tool.name==='artifact_chunk') delete tool.inputSchema.properties.size;
  }
  // release and checkpoint are not advertised to protocol jobs, which cannot use them; compare everything else.
  const enabledWithoutRelease=structuredClone(enabledCatalog);
  enabledWithoutRelease.tools.tools=enabledWithoutRelease.tools.tools.filter(tool=>!['release','checkpoint'].includes(tool.name));
  assert.equal(encode(priorProfile),encode(enabledWithoutRelease),'protocol profile changed an existing definition beyond command fields');
  const hiddenRenew=await stable.mcp('W1','renew_claim',{request_id:'req_hidden_profile',claim_id:'hidden',lease_ms:100});
  assert.match(hiddenRenew.error,/unknown tool/);
  for(const adapter of [stable,enabled]) {
    const denied=await adapter.admin('POST','/submit',{
      assignment:{schema_version:1,request_id:'req_protocol_hidden',brief:'strict profile admission',inputs:[],expected_output:'none',execution_scope:'read-only',protocol:{profile:'job-v0',source:'git:base',scope:'read:fixture',policy:'P0',destination:'owner-inbox',retain_until_ms:Date.now()+60000}},
      delivery:'none',owner_token:'fixture-owner',
    });
    assert.match(denied.error,/protocol jobs require DALAN_CATALOG_PROFILE=protocol-v0/);
    assert.equal(adapter.q1('SELECT count(*) n FROM assignments WHERE request_id=?','req_protocol_hidden').n,0);
  }
  assert.deepEqual(enabledCatalog.tools.tools.filter(tool=>questionNames.has(tool.name)).map(tool=>tool.name),[...questionNames]);
  const enabledTools=withoutFinishEvidence(enabledCatalog);
  enabledTools.tools=enabledTools.tools.filter(tool=>!questionNames.has(tool.name));
  assert.equal(encode({...enabledCatalog,tools:enabledTools}),encode(stableCatalog),'opt-in changed an existing definition beyond finish evidence');
  const id=enabled.requestId('profile_enabled'),owner=enabled.ownerToken('profile_enabled');
  let response=await enabled.admin('POST','/submit',{assignment:{schema_version:1,request_id:id,brief:'profile test',inputs:[],expected_output:'one answer',execution_scope:'read-only'},delivery:'none',owner_token:owner});assert(response.value);
  const grant=(await enabled.mcp('W1','claim',{request_id:id,claimant:'W1'})).value;assert(grant);
  response=await enabled.mcp('W1','ask_question',{request_id:id,claim_id:grant.claim_id,question_id:'Q',text:'Which?'});assert(response.value);
  response=await enabled.admin('POST','/answer',{id,question_id:'Q',text:'A'},owner);assert(response.value);
  // The question parked the asking run: it can no longer consume, release is its stop proof, and a successor claim reads the answer.
  assert.match((await enabled.mcp('W1','consume_answer',{request_id:id,claim_id:grant.claim_id,question_id:'Q'})).error,/question_parked/);
  response=await enabled.mcp('W1','release',{request_id:id,claim_id:grant.claim_id,epoch:grant.epoch});assert(response.value,JSON.stringify(response));
  const nativeNext=(await enabled.mcp('W1','claim',{request_id:id,claimant:'W1'})).value;assert(nativeNext?.claim_id);
  response=await enabled.mcp('W1','consume_answer',{request_id:id,claim_id:nativeNext.claim_id,question_id:'Q'});assert.equal(response.value.answer,'A');
  const questions=(await batch.mcp('W1','list_tools',{})).value.tools.filter(tool=>questionNames.has(tool.name));
  assert.deepEqual(questions.map(tool=>[tool.name,tool.class]),[['ask_question','write'],['consume_answer','write']]);
  for (const tool of questions) assert.match(tool.schema_hash,/^[a-f0-9]{64}$/);
  const registryId=batch.requestId('registry_question'),registryOwner=batch.ownerToken('registry_question');
  response=await batch.admin('POST','/submit',{assignment:{schema_version:1,request_id:registryId,brief:'Registry question fixture',inputs:[],expected_output:'one answer',execution_scope:'read-only'},delivery:'none',owner_token:registryOwner});
  assert(response.value,JSON.stringify(response));
  const callQuestion=(subject,tool,key,args,hash=questions.find(item=>item.name===tool).schema_hash)=>batch.mcp(subject,'call_tool_write',{
    tool,schema_hash:hash,idempotency_key:key,arguments:{request_id:registryId,question_id:'Q',...args},
  });
  const ask=(subject,args,key='ask',hash)=>callQuestion(subject,'ask_question',key,{text:'Which?',...args},hash);
  const consume=(subject,args,key='consume')=>callQuestion(subject,'consume_answer',key,args);
  assert.match((await ask('W1',{})).error,/^invalid_arguments: check the tool schema and idempotency_key requirements$/);
  assert.match((await ask('W1',{claim_id:'ungranted'})).error,/invalid claim|assignment not found|tool_unavailable: tool unavailable/);
  const held=(await batch.mcp('W1','claim',{request_id:registryId,claimant:'W1'})).value;
  assert.ok(held?.claim_id,JSON.stringify(held));
  // A compact pickup reply points to the claimed job. The question tools remain
  // discoverable through the registry and must still obey the exact grant.
  assert.match(held.guidance,/Read the assignment, its scope and notes with get using the request ID and claim ID/);
  assert.deepEqual(held.assignment,{request_id:registryId});
  const opened=(await batch.mcp('W1','get',{request_id:registryId,claim_id:held.claim_id})).value;
  assert.equal(opened?.assignment?.brief,'Registry question fixture');
  assert.equal(opened?.assignment?.execution_scope,'read-only');
  const claim={claim_id:held.claim_id};
  assert.match((await ask('W1',claim,'ask','0'.repeat(64))).error,/stale_registry/);
  assert.match((await ask('W2',claim)).error,/invalid claim|assignment not found|tool_unavailable: tool unavailable/);
  assert.match((await ask('W2',{...claim,subject:'W1'})).error,/invalid_arguments: check the tool schema and idempotency_key requirements/);
  assert.equal(batch.q1('SELECT count(*) n FROM job_questions WHERE request_id=?',registryId).n,0);
  const asked=await ask('W1',claim);
  assert.equal(asked.value?.question_id,'Q',JSON.stringify(asked));
  // A lost reply to the ask is replayed from the park; the fenced run learns the question already parked.
  const askedAgain=await ask('W1',claim);
  assert.deepEqual(askedAgain.value,asked.value,'the keyed replay returns the original parked reply');
  assert.match((await ask('W1',{...claim,text:'Different text'})).error,/question_parked|idempotency_conflict/);
  // The asking run's grant ended when the question parked: it cannot consume, only release.
  assert.match((await consume('W1',claim)).error,/question_parked|tool_unavailable: tool unavailable/);
  response=await batch.admin('POST','/answer',{id:registryId,question_id:'Q',text:'Use option A.'},registryOwner);
  assert(response.value,JSON.stringify(response));
  response=await batch.mcp('W1','release',{request_id:registryId,claim_id:held.claim_id,epoch:held.epoch});
  assert(response.value,JSON.stringify(response));
  const registryNext=(await batch.mcp('W1','claim',{request_id:registryId,claimant:'W1'})).value;
  assert.ok(registryNext?.claim_id,JSON.stringify(registryNext));
  claim.claim_id=registryNext.claim_id;
  const consumed=await consume('W1',claim);
  // The same question again from the run that asked it, with a new key, after the next run used the answer: the same answer, not a refusal.
  const late=await ask('W1',{claim_id:held.claim_id},'ask-late');
  assert.deepEqual([late.value?.duplicate,late.value?.question_id,late.value?.parked?.state],[true,'Q','consumed'],JSON.stringify(late));
  assert.ok((await ask('W1',{claim_id:held.claim_id,text:'Different text'},'ask-late-other')).error);
  assert.ok((await ask('W2',{claim_id:held.claim_id},'ask-late-w2')).error);
  assert.equal(consumed.value?.answer,'Use option A.',JSON.stringify(consumed));
  assert.match((await consume('W2',claim)).error,/invalid claim|assignment not found|tool_unavailable: tool unavailable/);
  assert.match((await consume('W1',{claim_id:'wrong-grant'})).error,/invalid claim|assignment not found|tool_unavailable: tool unavailable/);
  assert.deepEqual((await consume('W1',claim)).value,consumed.value);
  const durable=batch.q1('SELECT * FROM job_questions WHERE request_id=?',registryId);
  assert.equal(durable.subject,'W1');
  assert.equal(durable.claim_id,held.claim_id,'the question stays bound to the run that asked it');
  assert.equal(durable.answer,'Use option A.');
  assert.ok(durable.consumed_at);
  await batch.control({op:'restart'});
  assert.equal((await batch.mcp('W1','list_tools',{})).value.tools.find(tool=>tool.name==='consume_answer').schema_hash,questions[1].schema_hash);
  assert.deepEqual((await consume('W1',claim)).value,consumed.value);
  assert.deepEqual(batch.q1('SELECT * FROM job_questions WHERE request_id=?',registryId),durable);
  assert.equal(batch.q1("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND reason='question:consume:Q'",registryId).n,1);
  // A process can stop after the question store commits and before the registry settles its key.
  await batch.killServer();
  const db=new DatabaseSync(batch.dbFile);
  try {
    assert.equal(db.prepare(`UPDATE tool_idempotency SET state='pending',
      outcome=json_object('binding',json_extract(outcome,'$.binding')), completed_at=NULL,lease_expires_at=NULL
      WHERE worker='dot' AND tool='consume_answer' AND key='consume'`).run().changes,1);
  } finally {db.close();}
  await batch.startServer();
  assert.match((await consume('W1',{...claim,question_id:'different'})).error,/idempotency_conflict/);
  const recovered=await consume('W1',claim);
  assert.equal(recovered.value?.answer,'Use option A.',JSON.stringify(recovered));
  assert.equal(recovered.value.duplicate,true);
  assert.deepEqual(batch.q1('SELECT * FROM job_questions WHERE request_id=?',registryId),durable);
  assert.equal(batch.q1("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND reason='question:consume:Q'",registryId).n,1);
  response=await batch.admin('POST','/cancel',{id:registryId,reason:'fixture complete'},registryOwner);
  assert(response.value,JSON.stringify(response));
  assert.match((await consume('W1',claim)).error,/assignment is terminal|invalid claim|tool_unavailable: tool unavailable/);
  console.log('PASS batch registry question, answer, fenced replay and durable consume');
  const invalid=new DotBridgeAdapter({serverEnv:{DOT_BRIDGE_CATALOG_PROFILE:'question-typo'}});adapters.push(invalid);await invalid.init();
  await assert.rejects(invalid.reset(),/DALAN_CATALOG_PROFILE must be stable, questions-v1, protocol-v0, legacy-v46 or batch-claim-v1/);
  assert.equal(fs.existsSync(invalid.home+'/.local/share/dot-bridge/bridge.db'),false,'invalid profile opened the Store');
  console.log('PASS stable and questions catalogs, protocol-only command fields and renew, strict admission gate, direct-call refusal, native question flow and invalid profile refusal');
} finally {for(const adapter of adapters.reverse())await adapter.close();}
