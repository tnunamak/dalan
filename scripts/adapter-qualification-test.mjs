#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createHash,sign} from 'node:crypto';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';
import {parseWorkers} from '../src/workers.mjs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

// Validate the actual shipped schema, not a parallel hand-written predicate.
function testQualificationSchema() {
  const readJSON = relative => JSON.parse(fs.readFileSync(new URL(relative, import.meta.url), 'utf8'));
  const ajv = new Ajv2020({allErrors:true});
  addFormats(ajv);
  const validate = ajv.compile(readJSON('../contracts/adapter-qualification.schema.json'));
  for (const name of ['protocol-v0', 'mcp']) {
    assert.equal(validate(readJSON('../qualification/' + name + '.json')), true,
      name + ': ' + JSON.stringify(validate.errors));
  }
  const fixture = {
    schema_version:1,
    record_kind:'draft_internal_qualification_record_not_wire_protocol',
    adapter_id:'synthetic',
    observed_on:'2026-11-15',
    pins:{dalan_commit:'fixture-commit', requester_ref:'fixture-requester',
      worker_host_ref:'fixture-worker', protocol:'fixture-protocol',
      sdk:null, catalog_fingerprint:'fixture-catalog'},
    roles:['worker'], continuity:'unknown', activation:'unknown',
    capabilities:[{name:'synthetic-capability', declared:'yes', observed:'passed', required:true}],
    qualification:{state:'passed_for_declared_scope', evidence_level:'deterministic_component', run_refs:['fixture-run']},
    limits:['Synthetic schema fixture only; not qualification evidence.'],
  };
  const check = (label, mutate, expected) => {
    const record = structuredClone(fixture);
    mutate(record);
    assert.equal(validate(record), expected, label + ': ' + JSON.stringify(validate.errors));
  };
  check('valid synthetic passed record', () => {}, true);
  for (const pin of ['dalan_commit', 'requester_ref', 'worker_host_ref', 'protocol']) {
    for (const value of [null, '']) {
      check(pin + ' rejects ' + JSON.stringify(value), r => { r.pins[pin] = value; }, false);
    }
    check(pin + ' must be present', r => { delete r.pins[pin]; }, false);
  }
  check('unknown pin rejected', r => { r.pins.extra = 'fixture'; }, false);
  for (const value of [null, '']) {
    check('passed requires catalog fingerprint', r => { r.pins.catalog_fingerprint = value; }, false);
  }
  check('sdk string accepted', r => { r.pins.sdk = 'fixture-sdk'; }, true);
  check('sdk number rejected', r => { r.pins.sdk = 1; }, false);
  for (const observed of ['failed', 'not_tested', 'blocked', 'inconclusive']) {
    check('required capability must pass: ' + observed, r => { r.capabilities[0].observed = observed; }, false);
    check('optional capability need not pass: ' + observed, r => {
      r.capabilities[0].required = false; r.capabilities[0].observed = observed;
    }, true);
  }
  check('passed requires at least one run reference', r => { r.qualification.run_refs = []; }, false);
  check('not-run may lack evidence', r => {
    r.qualification.state = 'not_run'; r.qualification.run_refs = [];
    r.pins.catalog_fingerprint = null; r.capabilities[0].observed = 'not_tested';
  }, true);
  for (const date of ['2026-1-15', '2026-11-5', '2026/11/15', '2026-02-30']) {
    check('invalid observed_on: ' + date, r => { r.observed_on = date; }, false);
  }
}
testQualificationSchema();

const adapter=new DotBridgeAdapter();
// Profile connections pin a client as well as a subject; sign the fixture tokens with that same client.
const originalToken=adapter.token.bind(adapter);
adapter.token=subject=>{
  const [header,payload]=originalToken(subject).split('.');
  const claims={...JSON.parse(Buffer.from(payload,'base64url').toString()),azp:'fixture'};
  const input=header+'.'+Buffer.from(JSON.stringify(claims)).toString('base64url');
  return input+'.'+sign('RSA-SHA256',Buffer.from(input),adapter.privateKey).toString('base64url');
};
try {
  await adapter.init();await adapter.reset();await adapter.killServer();
  const connection=subject=>[{issuer:`http://127.0.0.1:${adapter.jwksPort}/realms/fake`,subject,client_id:'fixture'}];
  const profile={workers:{qualified:{adapter:'protocol-v0',unmediated_effects:false,connections:connection('W1')},plain:{connections:connection('W2')},unqualified:{adapter:'mcp',connections:connection('W3')}}};
  fs.writeFileSync(path.join(adapter.home,'.config/dot-bridge/workers.json'),JSON.stringify(profile),{mode:0o600});
  await adapter.startServer({DALAN_LEGACY_PROFILE:'0'});
  for(const execution of ['none','worker'])for(const worker of ['qualified','plain','unqualified']) {
    const id=`qualification_${execution}_${worker}`;
    const body={assignment:{schema_version:1,request_id:id,brief:'Answer the fixture question',inputs:[],expected_output:'answer',execution_scope:'read-only'},delivery:'none',owner_token:'qualification-owner',worker,execution,required_capabilities:['identified_questions']};
    const result=await adapter.admin('POST','/submit',body);
    const rows=adapter.q('SELECT request_id,required_capabilities FROM assignments WHERE request_id=?',id);
    if(worker==='qualified') {
      assert(result.value,JSON.stringify(result));assert.equal(rows.length,1);
      assert.deepEqual(JSON.parse(rows[0].required_capabilities),['identified_questions']);
      assert((await adapter.admin('POST','/submit',body)).value,'identical retry');
      assert.equal(adapter.q('SELECT count(*) n FROM assignments WHERE request_id=?',id)[0].n,1,'retry stores one assignment');
      const grant=(await adapter.mcp('W1','claim',{request_id:id,claimant:'qualified-fixture',acquisition_id:'first',lease_ms:100})).value;
      assert(grant,'the declared worker authenticates and claims its qualified job');
      const args={request_id:id,claim_id:grant.claim_id};
      assert((await adapter.mcp('W1','ask_question',{...args,question_id:'Q',text:'Which answer?'})).value);
      assert((await adapter.admin('POST','/answer',{id,question_id:'Q',text:'Answer A'},'qualification-owner')).value);
      // The question parked the asking run. This catalog has no release; the worker declares no effects outside Dalan, so the fence is the run's stop proof and a successor
      // claim takes the job and consumes the answer.
      const next=(await adapter.mcp('W1','claim',{request_id:id,claimant:'qualified-fixture',acquisition_id:'second',lease_ms:60000})).value;
      assert.equal(next?.parked_answer?.answer,'Answer A');
      const nextArgs={request_id:id,claim_id:next.claim_id};
      assert.equal((await adapter.mcp('W1','consume_answer',{...nextArgs,question_id:'Q'})).value?.answer,'Answer A');
      assert((await adapter.mcp('W1','finish',{...nextArgs,outcome:'completed',summary:'answered',result:'Answer A'})).value);
      assert.equal(adapter.q('SELECT status FROM assignments WHERE request_id=?',id)[0].status,'finished');
    } else {
      assert.match(result.error,/capability_not_available: identified_questions/);
      assert.equal(rows.length,0,'refusal must precede assignment INSERT');
      for(const table of ['claims','owner_submit_commands','lifecycle_events','notifications'])assert.equal(adapter.q(`SELECT count(*) n FROM ${table} WHERE request_id=?`,id)[0].n,0,table);
    }
  }
  const refused=await adapter.admin('POST','/submit',{assignment:{schema_version:1,request_id:'qualification_all_required',brief:'All capabilities must hold',inputs:[],expected_output:'answer',execution_scope:'read-only'},delivery:'none',owner_token:'qualification-owner',worker:'qualified',execution:'worker',required_capabilities:['identified_questions','private_loopback']});
  assert.match(refused.error,/capability_not_available: private_loopback/);
  assert.equal(adapter.q('SELECT count(*) n FROM assignments WHERE request_id=?','qualification_all_required')[0].n,0);
  const submitQueued = async request_id => {
    const submitted=await adapter.admin('POST','/submit',{
      assignment:{schema_version:1,request_id,brief:'Queued question fixture',inputs:[],expected_output:'answer',execution_scope:'read-only'},
      delivery:'none',owner_token:'qualification-owner',worker:'qualified',execution:'worker',required_capabilities:['identified_questions'],
    });
    assert(submitted.value,JSON.stringify(submitted));
  };
  const downgraded='qualification_adapter_downgrade', changedCatalog='qualification_catalog_downgrade', live='qualification_live_grant';
  for(const id of [live,downgraded,changedCatalog]) await submitQueued(id); // fair order: the claimed job is first
  const claim = request_id => adapter.mcp('W1','claim',{request_id,claimant:'qualified-fixture',acquisition_id:'qualified-claim'});
  const original=await claim(live);
  assert(original.value,JSON.stringify(original));

  await adapter.killServer();
  profile.workers.qualified.adapter='mcp';
  fs.writeFileSync(path.join(adapter.home,'.config/dot-bridge/workers.json'),JSON.stringify(profile),{mode:0o600});
  await adapter.startServer({DALAN_LEGACY_PROFILE:'0'});
  const blockedAdapter=await claim(downgraded);
  assert.match(blockedAdapter.error,/capability_not_available: identified_questions/);
  assert.equal(adapter.q('SELECT count(*) n FROM claims WHERE request_id=?',downgraded)[0].n,0);
  assert.equal(adapter.q('SELECT status FROM assignments WHERE request_id=?',downgraded)[0].status,'queued');
  const retry=await claim(live);
  assert.equal(retry.value?.claim_id,original.value.claim_id,'an exact retry keeps the live grant');
  assert.equal(retry.value?.duplicate,true);

  await adapter.killServer();
  profile.workers.qualified.adapter='protocol-v0';
  fs.writeFileSync(path.join(adapter.home,'.config/dot-bridge/workers.json'),JSON.stringify(profile),{mode:0o600});
  await adapter.startServer({DALAN_LEGACY_PROFILE:'0',DOT_BRIDGE_CATALOG_PROFILE:'stable'});
  const blockedCatalog=await claim(changedCatalog);
  assert.match(blockedCatalog.error,/capability_not_available: identified_questions/);
  assert.equal(adapter.q('SELECT count(*) n FROM claims WHERE request_id=?',changedCatalog)[0].n,0);
  assert.equal(adapter.q('SELECT status FROM assignments WHERE request_id=?',changedCatalog)[0].status,'queued');
  const wrongCatalog=await adapter.admin('POST','/submit',{assignment:{schema_version:1,request_id:'qualification_wrong_catalog',brief:'Question fixture',inputs:[],expected_output:'answer',execution_scope:'read-only'},delivery:'none',owner_token:'qualification-owner',worker:'qualified',execution:'worker',required_capabilities:['identified_questions']});
  assert.match(wrongCatalog.error,/capability_not_available: identified_questions/);
  assert.equal(adapter.q('SELECT count(*) n FROM assignments WHERE request_id=?','qualification_wrong_catalog')[0].n,0);
  // Work requiring keyed questions must reach the same grants as the worker tools.
  await adapter.killServer();
  profile.workers.qualified.adapter='registry-questions-v1';
  fs.writeFileSync(path.join(adapter.home,'.config/dot-bridge/workers.json'),JSON.stringify(profile),{mode:0o600});
  const registryRequest=(id,worker='qualified')=>({
    assignment:{schema_version:1,request_id:id,brief:'Keyed registry question',inputs:[],expected_output:'answer',execution_scope:'read-only'},
    owner_token:'registry-owner',delivery:'none',worker,execution:'none',required_capabilities:['identified_questions'],
  });
  const inspector=path.join(adapter.home,'inspect-fixture');
  fs.writeFileSync(inspector,`#!${process.execPath}
const fs=require('node:fs'),path=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
(async()=>{
  const thread=process.argv.at(-1);
  if(!process.argv.includes('inspect')||!['registry-replay-thread','registry-new-thread'].includes(thread)) process.exit(2);
  const marker=path.join(__dirname,thread);
  let first=false;
  try { fs.closeSync(fs.openSync(marker+'.entered','wx')); first=true; }
  catch(error) { if(error.code!=='EEXIST') throw error; }
  if(first) {
    const end=Date.now()+10000;
    while(!fs.existsSync(marker+'.release')) {
      if(Date.now()>=end) throw new Error('fixture did not release destination inspection');
      await delay(10);
    }
  }
  console.log(JSON.stringify({ok:true,data:{thread:{id:thread},runtime:{environmentId:'registry-fixture'}}}));
})().catch(error=>{console.error(error.message);process.exitCode=1;});
`,{mode:0o700});
  await adapter.startServer({DALAN_LEGACY_PROFILE:'0',DOT_BRIDGE_CATALOG_PROFILE:'batch-claim-v1',DALAN_T3CODE_BIN:inspector});
  const id='registry_qualified_answer';
  const body=registryRequest(id);
  const preview=await adapter.admin('POST','/submit-preview',body);
  assert.equal(preview.value?.verdict,'admissible','qualified registry profile with current grants should admit: '+JSON.stringify(preview.value?.reasons??preview.error));
  assert.equal(adapter.q('SELECT count(*) n FROM assignments WHERE request_id=?',id)[0].n,0);
  assert((await adapter.admin('POST','/submit',body)).value,'qualified registry submit');
  assert.deepEqual(JSON.parse(adapter.q('SELECT required_capabilities FROM assignments WHERE request_id=?',id)[0].required_capabilities),['identified_questions']);
  const listed=(await adapter.mcp('W1','list_tools',{})).value.tools;
  for (const name of ['ask_question','consume_answer']) assert(listed.some(tool=>tool.name===name&&tool.class==='write'));
  const registryCatalogFingerprint=createHash('sha256').update(JSON.stringify(listed)).digest('hex');
  const grant=(await adapter.mcp('W1','claim',{request_id:id,claimant:'registry-qualified-fixture',acquisition_id:'registry-acquisition'})).value;
  assert(grant, 'qualified registry assignment can be claimed');
  const args={request_id:id,claim_id:grant.claim_id,question_id:'registry-q'};
  const call=async (tool,extra={},key=tool)=>adapter.mcp('W1','call_tool_write',{
    tool,schema_hash:listed.find(entry=>entry.name===tool).schema_hash,idempotency_key:key,arguments:{...args,...extra},
  });
  assert((await call('ask_question',{text:'Which label?'})).value);
  assert((await adapter.admin('POST','/answer',{id,question_id:args.question_id,text:'Label A'},'registry-owner')).value);
  // The question parked the asking run; a successor claim consumes the answer (the fence is the old run's stop proof).
  const reclaimed=await adapter.mcp('W1','claim',{request_id:id,claimant:'registry-qualified-fixture',acquisition_id:'registry-acquisition-2'});
  const next=reclaimed.value;
  assert.equal(next?.parked_answer?.answer,'Label A',JSON.stringify(reclaimed));
  args.claim_id=next.claim_id;
  const consumed=await call('consume_answer');
  assert.equal(consumed.value?.answer,'Label A',consumed.error);
  const answered=adapter.q('SELECT answered_at,consumed_at FROM job_questions WHERE request_id=? AND question_id=?',id,args.question_id);
  assert.equal(answered.length,1);
  assert(answered[0].answered_at&&answered[0].consumed_at&&answered[0].answered_at<=answered[0].consumed_at);
  assert.deepEqual((await call('consume_answer')).value,consumed.value,'exact retry reuses the original keyed answer');
  assert((await adapter.mcp('W1','finish',{request_id:id,claim_id:next.claim_id,outcome:'completed',summary:'answered',result:'Label A'})).value);
  const unqualified=await adapter.admin('POST','/submit',registryRequest('registry_generic_refused','unqualified'));
  assert.match(unqualified.error,/capability_not_available: identified_questions/);
  const undeclared=await adapter.admin('POST','/submit',registryRequest('registry_plain_refused','plain'));
  assert.match(undeclared.error,/capability_not_available: identified_questions/);
  const operator=fs.readFileSync(path.join(adapter.home,'.config/dot-bridge/operator.key'),'utf8').trim();
  const registryGrant=(operation,name)=>new Promise((resolve,reject)=>{
    const req=http.request({socketPath:adapter.socket,method:'POST',path:'/tools/'+operation,
      headers:{'x-operator-key':operator,'content-type':'application/json'}},res=>{
      res.resume();res.on('end',()=>resolve(res.statusCode));
    });
    req.on('error',reject);
    req.end(JSON.stringify({name,worker:'qualified'}));
  });
  for(const name of ['ask_question','consume_answer']) {
    assert.equal(await registryGrant('revoke',name),200);
    const deniedId='registry_without_'+name;
    const denied=await adapter.admin('POST','/submit',registryRequest(deniedId));
    assert.match(denied.error,/capability_not_available: identified_questions/);
    assert.equal(adapter.q('SELECT count(*) n FROM assignments WHERE request_id=?',deniedId)[0].n,0);
    assert.equal(await registryGrant('grant',name),200);
  }
  for(const duplicate of [true,false]) {
    const thread=duplicate?'registry-replay-thread':'registry-new-thread';
    const raceId=duplicate?'registry_race_replay':'registry_race_new';
    const body={...registryRequest(raceId),delivery:'t3:'+thread};
    const marker=path.join(adapter.home,thread);
    const delayed=adapter.admin('POST','/submit',body);
    delayed.catch(()=>{});
    let second;
    try {
      const end=Date.now()+5000;
      while(!fs.existsSync(marker+'.entered')) {
        if(Date.now()>=end) assert.fail('initial request did not reach destination inspection');
        await delay(10);
      }
      // An equal send that comes while the first is on its way waits for it, and then gets the same job.
      if(duplicate) { second=adapter.admin('POST','/submit',body); second.catch(()=>{}); }
      else assert.equal(await registryGrant('revoke','ask_question'),200);
    } finally {
      fs.writeFileSync(marker+'.release','');
    }
    let reply=await delayed;
    if(duplicate) {
      assert.equal(reply.value?.request_id,raceId,reply.error);
      assert.equal(reply.value.duplicate,false);
      const waited=await second;
      assert.equal(waited.value?.duplicate,true,waited.error);
      assert.equal(waited.value.request_id,raceId);
      assert.equal(await registryGrant('revoke','ask_question'),200);
      reply=await adapter.admin('POST','/submit',body);
    }
    const count=adapter.q('SELECT count(*) n FROM assignments WHERE request_id=?',raceId)[0].n;
    if(duplicate) {
      assert.equal(reply.value?.duplicate,true,'committed duplicate must survive later revocation: '+reply.error);
      assert.equal(reply.value.request_id,raceId);
      assert.equal(count,1);
    } else {
      assert.match(reply.error,/capability_not_available: identified_questions/);
      assert.equal(count,0);
    }
    assert.equal(await registryGrant('grant','ask_question'),200);
  }
  await adapter.killServer();
  await adapter.startServer({DALAN_LEGACY_PROFILE:'0',DOT_BRIDGE_CATALOG_PROFILE:'stable'});
  const wrongRegistryCatalog=await adapter.admin('POST','/submit',registryRequest('registry_wrong_catalog'));
  assert.match(wrongRegistryCatalog.error,/capability_not_available: identified_questions/);
  for(const value of ['',' ',null,{},[],1,'Protocol-v0','../protocol-v0','unknown','toString'])assert.throws(()=>parseWorkers({workers:{w:{adapter:value}}},{builtin:true}),/adapter/);
  assert.throws(()=>parseWorkers({workers:{w:{route:'protocol-v0'}}},{builtin:true}),/expected object/);
  console.log(`registry-questions-v1 catalog SHA256: ${registryCatalogFingerprint}`);
  console.log('adapter-qualification-test: PASS (real submit, verified/unqualified/absent adapters, no refusal rows, retry, authenticated question/answer/finish)');
} finally {await adapter.close();}
