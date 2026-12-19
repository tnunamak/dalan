import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {projectWorkerStatus} from './worker-status-read.mjs';
import {requesterLocalContextMarker} from './requester-local-context.mjs';

const id='fixture_worker_response',subject='local-principal',worker='dot';
const sentinel='SYNTHETIC_PRIVATE_STATUS_FACET';
function fixture(t) {
  let time=Date.parse('2026-12-19T00:00:00.000Z');
  const store=new Store(':memory:',{now:()=>time});
  t.after(()=>store.db.close());
  store.submit({schema_version:1,request_id:id,brief:'Inert response fixture.',inputs:[],
    expected_output:'Result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  const claim=store.claim(id,'fixture-holder',subject,8);
  const live=new Set(['pair-original','pair-other']);
  store.db.prepare('UPDATE claims SET connection_id=? WHERE request_id=?').run('pair-original',id);
  store.connectionIsLive=connection=>live.has(connection);
  store.destinationProfile=()=>({legacy:true});
  const authority={claimId:claim.claim_id,subject,worker,connectionId:'pair-original'};
  const row={...store.get(id),owner_notes:[{id:'note',text:sentinel,receipt:'OWNER_RECEIPT'}],
    lifecycle_events:[{reason:sentinel}],apply:{detail:sentinel},futureRecoveryFacet:{secret:sentinel}};
  store.db.prepare('INSERT INTO owner_notes(id,request_id,at,text) VALUES(?,?,?,?)').run('fixture-note',id,store.stamp(),sentinel);
  let questionReads=0;
  store.questions=()=>{questionReads++;return [{text:sentinel,answer:sentinel,claim_id:claim.claim_id,subject}];};
  const delivered=()=>store.db.prepare('SELECT count(*) n FROM note_deliveries WHERE request_id=?').get(id).n;
  return {store,row,authority,live,delivered,questionReads:()=>questionReads,advance:()=>{time+=3_600_000;}};
}
test('before exact holder disclosure, replacement, mismatch, closed, expired and revoked views are status-only',t=>{
  const f=fixture(t);
  const read=(row,auth)=>{
    const output=projectWorkerStatus(f.store,row,auth,()=>assert.fail('status-only caller cannot read private facets'));
    assert.doesNotMatch(JSON.stringify(output),new RegExp(sentinel));
    assert.equal(output.report,null);
    assert.equal(output.checks_pending,undefined);
  };
  for(const auth of [{connectionId:'pair-other'},{subject:'other-subject'},{claimId:'older-grant'},{worker:'other-worker'}])
    read(f.row,{...f.authority,...auth});
  for(const row of [{status:'finished',report:{receipt_id:sentinel}},{status:'cancelled'},{cancellation_requested:true},{target_worker:'other-worker'}])
    read({...f.row,...row},f.authority);
  f.live.delete('pair-original');
  read(f.row,f.authority);
  f.live.add('pair-original');
  f.advance();
  read(f.row,f.authority);
  assert.equal(f.delivered(),0);
  assert.equal(f.questionReads(),0);
});
test('authorized holder retains notes and answers, but not claim or owner delivery receipts',t=>{
  const f=fixture(t);
  const reply=projectWorkerStatus(f.store,f.row,{...f.authority,claimId:undefined},grant=>{
    assert.equal(grant.claim_id,f.authority.claimId);
    return {...f.row,other:{origin_claim_id:'PRIVATE_CAPABILITY',safe:'existing metadata'}};
  });
  assert.equal(reply.owner_notes[0].text,sentinel);
  assert.equal(reply.questions[0].answer,sentinel);
  assert.equal(reply.questions[0].subject,undefined);
  assert.equal(reply.owner_notes[0].receipt,undefined);
  assert.equal(reply.other,undefined,'undeclared holder response fields are not a contract');
  assert.equal(f.delivered(),1);
  assert.equal(f.questionReads(),1);
  const next='fixture-next-grant';
  f.store.db.prepare('UPDATE claims SET claim_id=?,epoch=2 WHERE request_id=?').run(next,id);
  const epochTwo=f.store.workerStatusRow(id);
  projectWorkerStatus(f.store,epochTwo,{...f.authority,claimId:undefined},()=>assert.fail('request id cannot recover rotated grant'));
  assert.equal(f.questionReads(),1);
  projectWorkerStatus(f.store,epochTwo,f.authority,()=>assert.fail('old claim ID is not current'));
  projectWorkerStatus(f.store,epochTwo,{...f.authority,claimId:next},()=>f.row);
  assert.equal(f.questionReads(),2);
});
test('queued status keeps assignment compatibility but withholds requester context and historical facets',t=>{
  const f=fixture(t);
  const queued={...f.row,status:'queued',assignment:{...f.row.assignment,brief:'public intent'+requesterLocalContextMarker+sentinel}};
  assert.equal(f.store.workerStatusRow(id).assignment,undefined);
  assert.equal(f.store.workerStatusRow(id).owner_notes,undefined);
  const output=projectWorkerStatus(f.store,queued,f.authority,()=>assert.fail('queued status is not a grant'));
  assert.equal(output.assignment.brief,'public intent');
  assert.doesNotMatch(JSON.stringify(output),new RegExp(sentinel));
});

test('holder projection is closed at the top and inside admitted inputs, notes, check metadata and questions',t=>{
  const f=fixture(t), privateMarker='SYNTHETIC_FUTURE_FACET';
  f.store.questions=()=>[{question_id:'fixture-question',answer:'fixture-answer',future_question:privateMarker,park:{state:'consumed',route:privateMarker}}];
  const got=projectWorkerStatus(f.store,f.row,f.authority,()=>({
    ...f.row,thread_id:privateMarker,environment_id:privateMarker,delivery_mode:privateMarker,parent_generation:privateMarker,
    destination_approval:{route:privateMarker},result_delivery:{other:privateMarker},report:{receipt_id:privateMarker},
    future_field:{note:privateMarker},artifacts:[{id:'fixture-art',kind:'upload',owner_route:privateMarker}],
    owner_notes:[{id:'fixture-note',text:'Retained owner note',receipt:privateMarker,future:privateMarker}],
    assignment:{...f.row.assignment,inputs:[{github_repo:'fixture/repo',base_sha:'a'.repeat(40),private_path:privateMarker}],parent:privateMarker,
      protocol:{profile:'job-v0',destination:privateMarker},input_files:[{alias:'fixture-spec',kind:'repo_file',repo:'fixture/repo',path:'fixture.md',route:privateMarker}]},
    checks_pending:true,check_run_id:'fixture-check',
    available_checks:['default'],available_check_runnable:{default:{runnable:true,route:privateMarker},undeclared:{runnable:false,reason:privateMarker}},
  }));
  assert.doesNotMatch(JSON.stringify(got),new RegExp(privateMarker));
  assert.equal(got.assignment.inputs[0].github_repo,'fixture/repo');
  assert.equal(got.assignment.protocol.profile,'job-v0');
  assert.equal(got.assignment.input_files[0].alias,'fixture-spec');
  assert.equal(got.owner_notes[0].text,'Retained owner note');
  assert.equal(got.questions[0].answer,'fixture-answer');
  assert.equal(got.check_run_id,'fixture-check');
  assert.equal(got.available_check_runnable.default.runnable,true);
  assert.equal(got.artifacts[0].id,'fixture-art');
  assert.equal(got.report,null);
});

test('status-only tool wrapper cannot update the current grant diagnostics through an old claim ID',async t=>{
  const f=fixture(t), source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const i=source.indexOf('async function tool('), j=source.indexOf('\nfunction claimObservation',i);
  assert.ok(i>=0&&j>i);
  const wrapper=new Function('store','dispatchTool','toolNames','skippedCheckActivity','redactNote',
    'disabled','t3Tools','notifyTools','absentId',
    'let admittedInFlight=0; const sealing=()=>false,quiescing=()=>false;'+source.slice(i,j)+'\nreturn tool;')(
    f.store,async()=>({holds_your_slot:false}),new Set(['get']),()=>null,String,new Set(),new Set(),new Set(),'absent');
  const get=()=>f.store.db.prepare('SELECT tool_calls,last_tool_at,last_seen_note_seq FROM claims WHERE request_id=?').get(id);
  const before=get();
  const reply=await wrapper('get',{request_id:id,claim_id:'fixture-old-claim'},{builtin:true,worker,subject,connection_id:'pair-original'});
  assert.equal(reply.holds_your_slot,false);
  assert.deepEqual(get(),before);
});

test('generic, policy and legacy GET dispatch do not run expiry maintenance',async()=>{
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const start=source.indexOf('  const worker=principal.worker;',source.indexOf('async function dispatchTool('));
  const end=source.indexOf('  const touchedLease=',start);
  assert.ok(start>=0&&end>start);
  let sweeps=0;
  const store={pullQueue:{row:id=>id==='fixture-policy'?{}:null,get:()=>({policy:true})},
    hasAssignment:()=>false,mayAct:()=>true,isProtocolJob:id=>id==='fixture-native',
    assertProtocolAvailable:()=>{},sweepStaleLeases:()=>{}};
  const entry=new Function('store','PULL_PAGE_PREFIX','validate','oauth','sweepExpired','policyPage',
    'admitPolicyWorker','absentId','repairArguments','disabled','catalogProfile',
    'return async(name,a,principal,registryDefinition)=>{'+source.slice(start,end)+'\nreturn {strictJob};}')(
    store,'page:',()=>{},false,()=>{sweeps++;},()=>({page:true}),()=>{},'absent',(_,args)=>({args}),
    new Set(),'protocol-v0');
  for(const request_id of ['fixture-native','fixture-legacy','fixture-policy','page:fixture'])
    await entry('get',{request_id},{worker,subject});
  assert.equal(sweeps,0,'reading a status must not sweep another job');
  await entry('claim',{request_id:'fixture-legacy'},{worker,subject});
  assert.equal(sweeps,1,'the existing action still performs its maintenance');
});

test('only the exact holder sees bounded unavailable diagnostics for declared check IDs',t=>{
  const f=fixture(t), privateReason='SYNTHETIC_PRIVATE_CHECK_REASON';
  const cards=Array.from({length:80},(_,i)=>'case-'+i);
  const build=(_grant,declare)=>{
    declare?.(['ready','blocked','invalid','future','/invalid/private',...cards]);
    return {...f.row,available_checks:['ready','blocked'],
      available_check_errors:{invalid:privateReason,unlisted:privateReason},
      available_check_details:{ready:'existing public descriptor',blocked:privateReason,invalid:privateReason},
      available_check_runnable:{ready:{runnable:true},blocked:{runnable:false,reason:'dependencies_unsupported'},
        invalid:{runnable:false,reason:'owner_check_invalid'},future:{runnable:false,reason:privateReason},
        unlisted:{runnable:false,reason:'owner_check_invalid'},'/invalid/private':{runnable:false,reason:'owner_check_invalid'},
        ...Object.fromEntries(cards.map(id=>[id,{runnable:false,reason:'host_execution_unavailable'}]))},
      available_checks_error:privateReason,host_execution_unavailable_reason:privateReason};
  };
  const got=projectWorkerStatus(f.store,f.row,f.authority,build);
  assert.deepEqual(got.available_check_runnable.blocked,{runnable:false,reason:'dependencies_unsupported'});
  assert.deepEqual(got.available_check_runnable.invalid,{runnable:false,reason:'owner_check_invalid'});
  assert.deepEqual(got.available_check_runnable.future,{runnable:false,reason:'check_unavailable'});
  assert.deepEqual(got.available_check_errors,{invalid:'owner_check_invalid'});
  assert.equal(got.available_check_runnable.unlisted,undefined);
  assert.equal(Object.keys(got.available_check_runnable).length,65);
  assert.deepEqual(got.available_check_details,{ready:'existing public descriptor'});
  assert.equal(got.available_checks_error,'check_unavailable');
  assert.doesNotMatch(JSON.stringify(got),new RegExp(privateReason+'|invalid/private'));
  const closed=projectWorkerStatus(f.store,f.row,{...f.authority,connectionId:'pair-other'},()=>assert.fail('private diagnostics not requested'));
  assert.equal(closed.available_check_runnable,undefined);
});


test('workspace declaration provenance reaches exact-holder diagnostics without host execution',async t=>{
  const {Workspace}=await import('./workspace.mjs');
  const f=fixture(t), workspace=Object.create(Workspace.prototype);
  const privateReason='SYNTHETIC_INVALID_OWNER_CHECK_SETTING';
  workspace.availableChecksFor=(_assignment,_worker,invalid)=>{
    invalid.set('owner-invalid',{reason:privateReason});
    return ['configured'];
  };
  const assignment={...f.row.assignment,inputs:[{github_repo:'fixture/repo'}]};
  const got=projectWorkerStatus(f.store,f.row,f.authority,(_grant,declareCheckIds)=>({
    ...f.row,...workspace.availableChecksResponse(assignment,null,'none',worker,{declareCheckIds}),
  }));
  assert.deepEqual(got.available_check_runnable,{
    configured:{runnable:false,reason:'host_execution_unavailable'},
    'owner-invalid':{runnable:false,reason:'owner_check_invalid'},
  });
  assert.deepEqual(got.available_check_errors,{'owner-invalid':'owner_check_invalid'});
  assert.doesNotMatch(JSON.stringify(got),new RegExp(privateReason));
});
