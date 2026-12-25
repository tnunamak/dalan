import test from 'node:test';
import {parsedCommandOptions} from '../src/cli-options.mjs';
import assert from 'node:assert/strict';
import {openAttemptLedger as open,planNextAttempt as move,assertCurrentAttemptGrant as assertGrant,fenceAttemptExpiry as fence} from '../src/same-job-attempt-core.mjs';
const A={worker:'a',relationship:'r',repoGrant:'repo-a',scope:'read',reader:'reader',execution:'worker',capabilities:'read-only'};
const B={...A,worker:'b',repoGrant:'repo-b'};
const seed={enabled:true,job:'fixture',revision:1,deadline:20,cap:2,routes:[A,B],firstRoute:A,
  writesFenced:true,ownerConsent:true,externalActions:false,attachments:false};
const plan={job:'fixture',revision:1,now:10,consent:true,route:B,available:true,generation:'g2',
  observation:{generation:'g2',ready:true,checkedAt:9,validThrough:10,route:B},
  retirement:{job:'fixture',number:1,kind:'durable_never_disclosed'}};
const grant={claim:'fixture-c',epoch:2,worker:'a'};
const running=()=>({...open(seed),attempts:[{number:1,route:A,stage:'running',disclosed:true,grant}]});
test('default off, public read-only opt-in and scope frozen',()=>{
  for(const x of [{enabled:false},{ownerConsent:false},{attachments:true},{externalActions:true},
    {routes:[A,{...B,relationship:'foreign'}]},{routes:[A,{...B,reader:'wider'}]}])
    assert.throws(()=>open({...seed,...x}),{code:'attempt_scope_not_approved'});
});
test('queued-only move with exact current eligible route, cap and consent',()=>{
  const prior=open(seed),result=move(prior,plan);
  assert.equal(result.revision,2);
  assert.deepEqual(result.attempts.map(a=>[a.number,a.stage]),[[1,'ended'],[2,'queued']]);
  assert.equal(result.attempts[1].grant,undefined);
  assert.equal(prior.attempts[0].stage,'queued');
  for(const x of [{consent:false},{revision:2},{available:false},{now:20},{generation:'old'},{route:{...B,capabilities:'wider'}}])
    assert.throws(()=>move(prior,{...plan,...x}),{code:'attempt_route_not_approved'});
  assert.throws(()=>move(open({...seed,pinned:'a'}),plan),{code:'attempt_route_not_approved'});
});
test('old epoch cannot expire or release current, expiry itself stays held',()=>{
  const s=running(),k={job:'fixture',attempt:1,grant,revision:1,now:10,currentAuthority:true};
  assert.doesNotThrow(()=>assertGrant(s,k));
  assert.throws(()=>fence(s,{...k,grant:{...grant,epoch:1},qualifiedSignal:'claim_work_silence'}),{code:'stale_attempt_authority'});
  assert.throws(()=>fence(s,{...k,qualifiedSignal:'notice'}),{code:'stale_attempt_authority'});
  const held=fence(s,{...k,qualifiedSignal:'lease_or_run_end'});
  assert.equal(held.attempts[0].stage,'held');
  assert.equal(held.attempts[0].grant.epoch,2);
  assert.throws(()=>assertGrant(held,{...k,revision:held.revision}),{code:'stale_attempt_authority'});
  assert.throws(()=>move(held,{...plan,revision:held.revision}),{code:'attempt_release_unproved'});
  const retirement={job:'fixture',number:1,kind:'accepted_release',basis:'verified_stop',grant};
  const next=move(held,{...plan,revision:held.revision,retirement});
  assert.equal(next.attempts[1].stage,'queued');
  assert.throws(()=>assertGrant(next,{...k,revision:next.revision}),{code:'stale_attempt_authority'});
});
test('disclosed offer without a grant still requires exact non-start evidence',()=>{
  const prior=open(seed);prior.attempts[0]={...prior.attempts[0],stage:'offered',disclosed:true,offer:'o2'};
  assert.throws(()=>move(prior,plan),{code:'attempt_release_unproved'});
  const retirement={job:'fixture',number:1,kind:'verified_non_start',offer:'o2'};
  assert.throws(()=>move(prior,{...plan,retirement:{...retirement,offer:'o1'}}),{code:'attempt_release_unproved'});
  assert.equal(move(prior,{...plan,retirement}).attempts[1].stage,'queued');
});

import {DatabaseSync} from 'node:sqlite';
import {moveAttemptInTransaction} from '../src/same-job-attempt-core.mjs';
test('writer CAS preserves original on denial and rejects delayed planning replay',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE same_job_attempt_ledgers(job TEXT PRIMARY KEY,revision INTEGER,body TEXT)');
  db.prepare('INSERT INTO same_job_attempt_ledgers VALUES(?,?,?)').run(seed.job,seed.revision,JSON.stringify(open(seed)));
  const moveNow=readFacts=>moveAttemptInTransaction(db,{job:seed.job,expectedRevision:seed.revision,readFacts});
  assert.throws(()=>moveNow(()=>plan),{code:'attempt_writer_required'});
  db.exec('BEGIN IMMEDIATE');
  assert.throws(()=>moveNow(()=>({...plan,consent:false})),{code:'attempt_route_not_approved'});
  assert.equal(db.prepare('SELECT revision FROM same_job_attempt_ledgers').get().revision,1);
  assert.equal(moveNow(()=>plan).attempts[1].stage,'queued');
  db.exec('COMMIT');
  db.exec('BEGIN IMMEDIATE');
  assert.throws(()=>moveNow(()=>plan),{code:'attempt_revision_changed'});
  db.exec('ROLLBACK');
  assert.equal(db.prepare('SELECT revision FROM same_job_attempt_ledgers').get().revision,2);
  db.close();
});

import fs from 'node:fs';
const read=p=>fs.readFileSync(new URL('../'+p,import.meta.url),'utf8');
const cli=read('bin/dot-worker.mjs'),mcp=read('src/mcp-stdio.mjs');
const fail=(message,detail)=>Object.assign(new Error(message),{detail});
const slice=(s,a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)));
let controls={};
try{controls=await import('../src/assignment-attempt-controls.mjs');}
catch(error){if(error.code!=='ERR_MODULE_NOT_FOUND')throw error;}

test('CLI validates and wires only explicit nested attempts',()=>{
  const submit=args=>parsedCommandOptions('submit',args);
  assert.equal(submit(['--attempt-opt-out']).has('--attempt-opt-out'),true);
  assert.equal(submit(['--attempt-pin','muse']).value('--attempt-pin'),'muse');
  assert.ok(cli.includes('applySubmitAttemptFlags(body,parsedOptions)'));
  assert.ok(cli.indexOf('applySubmitAttemptFlags(body,parsedOptions)')<cli.indexOf('await pinRepositoryInputs(body.inputs,'));
  // The same translation the CLI makes: each parsed attempt option becomes one entry.
  const apply=(b,args)=>{
    const parsed=submit(args);
    parsed.assertRequiredValues();
    const options=[...parsed.values('--attempt-pin').map(v=>['--attempt-pin',v]),...parsed.values('--attempt-opt-out').map(()=>['--attempt-opt-out'])];
    return controls.applySubmitAttemptFlags(b,options);
  },b={brief:'fixture'};
  assert.equal(apply(b,[]),b);
  const provided={...b,attempts:{pin:'muse',opt_out:false}};
  assert.equal(apply(provided,[]),provided);
  assert.throws(()=>apply({...b,attempts:{cap:3}},[]),/assignment.attempts/);
  assert.deepEqual(apply(b,['--attempt-opt-out']),{...b,attempts:{opt_out:true}});
  assert.deepEqual(apply(b,['--attempt-pin','muse']),{...b,attempts:{pin:'muse'}});
  assert.deepEqual(apply(b,['--attempt-pin','muse','--attempt-opt-out']),{...b,attempts:{pin:'muse',opt_out:true}});
  for(const args of [['--attempt-pin'],['--attempt-pin','--attempt-opt-out']])
    assert.throws(()=>apply(b,args),{local_code:'missing_option_value'});
  for(const args of [['--attempt-pin','MUSE'],['--attempt-pin','muse','--attempt-pin','dot'],['--attempt-opt-out','--attempt-opt-out']])
    assert.throws(()=>apply(b,args),{code:'invalid_attempt_controls'});
  assert.throws(()=>apply({...b,attempts:{opt_out:false}},['--attempt-pin','muse']),/assignment.*attempts/);
  const also=names=>controls.applySubmitAttemptFlags(b,names.map(name=>['--also-worker',name]));
  assert.deepEqual(also(['muse','kite,wren']),{...b,attempts:{allow:['muse','kite','wren']}});
  for(const names of [['muse','muse'],['MUSE'],['']]) assert.throws(()=>also(names),/assignment\.attempts\.allow must be a list/);
  for(const attempts of [{allow:['muse'],pin:'dot'},{allow:['muse'],opt_out:true}])
    assert.throws(()=>controls.validateAssignmentAttempts(attempts),/cannot be combined/);
  assert.deepEqual(b,{brief:'fixture'});
  assert.match(read('src/cli-help.mjs'),/--attempt-pin WORKER/);
  assert.match(read('src/cli-help.mjs'),/--attempt-opt-out/);
});

test('MCP exposes and passes only valid nested attempts while retaining omission',async()=>{
  const sc=await import('../src/submit-controls.mjs');
  const props=new Function('requestId','workExecutionScopes','assignmentAttemptsSchema','SUBMIT_SCOPES','SUBMIT_EXECUTIONS','SUBMIT_PRIORITIES','SUBMIT_PUBLICATIONS','MAX_STATED_MINUTES',slice(mcp,'const submitProperties =','// The three tools')+'return submitProperties;')({},['read-only','implementation'],controls.assignmentAttemptsSchema,sc.SUBMIT_SCOPES,sc.SUBMIT_EXECUTIONS,sc.SUBMIT_PRIORITIES,sc.SUBMIT_PUBLICATIONS,1440);
  assert.equal(props.assignment.properties.attempts?.additionalProperties,false);
  const tool={name:'dalan_submit',inputSchema:{properties:props}};
  const validate=new Function('fail','shown','validateAssignmentAttempts','validateMcpSubmitControls','validateRequesterCancelReason',slice(mcp,'function validate(tool,','// Run `dalan <args>')+'return validate;')(fail,x=>x,controls.validateAssignmentAttempts,sc.validateMcpSubmitControls,()=>{});
  const normalize=new Function('fail','taskInstructionFields',slice(mcp,'function normalizedAssignment','// A job queued')+'return normalizedAssignment;')(fail,()=>[]);
  const attempts={pin:'muse',opt_out:false};
  assert.deepEqual(normalize(validate(tool,{assignment:{brief:'fixture',attempts}})).attempts,attempts);
  assert.equal(Object.hasOwn(normalize(validate(tool,{assignment:{brief:'fixture'}})),'attempts'),false);
  for(const bad of [null,[],{pin:'--other'},{opt_out:1},{enabled:true},{worker:'muse'}])
    assert.throws(()=>validate(tool,{assignment:{attempts:bad}}),error=>error.detail?.code==='invalid_attempt_controls'&&error.detail.verdict==='reject');
  assert.throws(()=>validate(tool,{attempts}),/unknown argument/);
  assert.match(mcp,/error.detail\?\.code===INVALID_ATTEMPT_CONTROLS/);
  assert.match(mcp,/input: JSON.stringify\(assignment\)/);
});

test('OpenAPI submit advertises optional closed controls under assignment',()=>{
  const assignment=JSON.parse(read('docs/api/owner-v1.openapi.json')).components.requestBodies.Submit.content['application/json'].schema.properties.assignment;
  assert.ok(!assignment.required.includes('attempts'));
  const schema=assignment.properties.attempts;
  assert.equal(schema?.type,'object');
  assert.equal(schema.additionalProperties,false);
  assert.deepEqual(Object.keys(schema.properties).sort(),['allow','opt_out','pin']);
  assert.equal(schema.properties.opt_out.type,'boolean');
  assert.equal(schema.properties.pin.pattern,controls.assignmentAttemptsSchema.properties.pin.pattern);
});

test('attempt admission produces a shared typed refusal and parses option tokens only',()=>{
  // A value option takes the next word only when it is not itself an option; use --file=VALUE to pass one literally.
  const parsed=parsedCommandOptions('submit',['--file=--attempt-opt-out','--attempt-pin','muse']);
  assert.equal(parsed.value('--file'),'--attempt-opt-out');
  assert.equal(parsed.has('--attempt-opt-out'),false);
  assert.throws(()=>parsedCommandOptions('submit',['--file','--attempt-opt-out']).assertRequiredValues(),{local_code:'missing_option_value'});
  const options=parsed.values('--attempt-pin').map(v=>['--attempt-pin',v]);
  assert.deepEqual(controls.applySubmitAttemptFlags({},options),{attempts:{pin:'muse'}});
  for(const [attempts,field] of [[null,'assignment.attempts'],[{pin:15},'assignment.attempts.pin'],[{opt_out:'true'},'assignment.attempts.opt_out'],[{enabled:true},'assignment.attempts']]) {
    assert.throws(()=>controls.validateAssignmentAttempts(attempts),error=>error.code==='invalid_attempt_controls'&&
      error.verdict==='reject'&&error.reasons[0].field===field);
  }
});

test('HTTP admission uses the same validator for new submit and preview, and preserves existing replay checks',()=>{
  const http=read('src/server.mjs');
  const gate=slice(http,"      const retry=typeof body.assignment?.request_id", "      let delivery=parseDelivery");
  // This test covers the attempt gate only; the submit-control validator has its own tests.
  const admit=new Function('store','body','validateAssignmentAttemptControls','validateSubmitControls','dryRequested',gate+'return retry;');
  const malformed={request_id:'known-request',attempts:{opt_out:1}};
  const store={hasAssignment:()=>false};
  assert.throws(()=>admit(store,{assignment:malformed},controls.validateAssignmentAttemptControls,()=>{},false),{code:'invalid_attempt_controls'});
  assert.equal(admit({hasAssignment:()=>true},{assignment:malformed},controls.validateAssignmentAttemptControls,()=>{},false),true);
  assert.equal(admit(store,{assignment:{request_id:'ordinary-request'}},controls.validateAssignmentAttemptControls,()=>{},false),false);
  const project=new Function('e','INVALID_ATTEMPT_CONTROLS','dryRequested','json','res','rejected',
    slice(http,'    if(e.code===INVALID_ATTEMPT_CONTROLS)',"    if(e.code===STATED_MINUTES_TOO_LONG)"));
  let refusal;
  try { controls.validateAssignmentAttemptControls(malformed); } catch(error) { refusal=error; }
  const reply=(_,status,value)=>({status,value});
  for(const preview of [false,true]) {
    const out=project(refusal,refusal.code,preview,reply,null,{request_id:malformed.request_id});
    assert.equal(out.status,preview?200:400);
    assert.deepEqual(out.value.reasons,refusal.reasons);
    assert.equal(out.value.code,refusal.code);
    if(preview) assert.equal(out.value.stored,false);
  }
  assert.match(http,/if\(!old\)validateAssignmentAttemptControls\(body.assignment\)/);
  assert.match(read('src/held-followups.mjs'),/validateAssignmentAttemptControls\(body.assignment\)/);
});
