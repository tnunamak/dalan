import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ownerReceiptFile} from './paths.mjs';
import {recentJobCliOptions, recentOwnedJobs, recentReceiptProofs, recentJobsPartialWarning} from './recent-requester-jobs.mjs';
import {EventEmitter} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {test} from 'node:test';
import {TOOLS,cliError,handleFrame} from './mcp-stdio.mjs';
import {adminRequestContext,requesterTransportFields} from './requester-advice.mjs';

function startWait(t,{seconds=1,signal}={}) {
  const child = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = () => {};
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const kills = [];
  child.kill = signal => {
    kills.push(signal);
    child.emit('close', null, signal);
    return true;
  };
  const spawn = childProcess.spawn;
  childProcess.spawn = (_file, args) => {
    assert.deepEqual(args.slice(1), ['wait', 'req_transport_fixture', '--timeout', String(seconds), '--json']);
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  });
  const pending = handleFrame({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: {name: 'dalan_wait', arguments: {request_id: 'req_transport_fixture', timeout_seconds: seconds}},
  },{signal});
  return {child, pending, kills};
}

test('a child deadline wins over parseable output already received', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {child,pending,kills} = startWait(t);
  child.stdout.emit('data', '{"status":"timeout"}\n');
  child.stderr.emit('data', '{"error":"partial diagnostic"}\n');
  t.mock.timers.tick(31_000);
  const {result} = await pending;
  assert.deepEqual(kills, ['SIGKILL']);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.code, 'cli_deadline');
  assert.equal(result.structuredContent?.retryable, true);
  assert.match(result.structuredContent?.error ?? '', /did not answer within 31s/);
});

test('a child exec failure is a distinct non-retryable tool error', async t => {
  const {child,pending,kills} = startWait(t);
  child.emit('error', Object.assign(new Error('fixture executable missing'), {code:'ENOENT'}));
  const {result} = await pending;
  assert.deepEqual(kills, []);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.code, 'cli_exec_failed');
  assert.equal(result.structuredContent?.retryable, false);
});

test('a completed wait returning timeout is a normal tool result', async t => {
  const {child,pending,kills} = startWait(t);
  child.stdout.emit('data', '{"status":"timeout","request_id":"req_transport_fixture"}\n');
  child.emit('close', 124, null);
  const {result} = await pending;
  assert.deepEqual(kills, []);
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {status:'timeout',request_id:'req_transport_fixture'});
});

test('an explicit 1800 second owner wait outlives the old clamp and returns a question immediately',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {child,pending,kills}=startWait(t,{seconds:1800});
  t.mock.timers.tick(1_799_999);
  assert.deepEqual(kills,[]);
  child.stdout.emit('data','{"status":"question","request_id":"req_transport_fixture","blocker_text":"Choose."}\n');
  child.emit('close',3,null);
  const {result}=await pending;
  assert.equal(result.structuredContent.status,'question');
  assert.deepEqual(kills,[]);
});
test('explicit wait uses an 1830-second process deadline and has ordinary terminal early return',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {pending,kills}=startWait(t,{seconds:1800});
  t.mock.timers.tick(1_829_999);assert.deepEqual(kills,[]);
  t.mock.timers.tick(1);
  const {result}=await pending;
  assert.equal(result.structuredContent.code,'cli_deadline');
  assert.deepEqual(kills,['SIGKILL']);
});
test('interruption aborts only the original wait; same-handle recovery remains an ordinary read',async t=>{
  const controller=new AbortController();
  const {pending,kills}=startWait(t,{seconds:1800,signal:controller.signal});
  controller.abort();
  const {result}=await pending;
  assert.deepEqual(kills,['SIGTERM']);
  assert.equal(result.structuredContent.code,'wait_interrupted');
  assert.equal(result.structuredContent.cancellation_requested,false);
  assert.equal(result.structuredContent.request_id,'req_transport_fixture');
  const handle='sg_inert_transport_fixture_handle';
  let recovered=0;
  await handleFrame({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'dalan_work_recover',
    arguments:{request_id:'req_transport_fixture',subagent_id:handle}}},{requesterWork:(name,args)=>{
    recovered++;
    assert.equal(name,'dalan_work_recover');
    assert.deepEqual(args,{request_id:'req_transport_fixture',subagent_id:handle});
    return {content:[{type:'text',text:'original fixture result'}]};
  }});
  assert.equal(recovered,1);
});
test('terminal owner receipt can return before the long deadline',async t=>{
  const {child,pending,kills}=startWait(t,{seconds:1800});
  child.stdout.emit('data','{"status":"finished","request_id":"req_transport_fixture","receipt_id":"receipt-fixture","report_result":"exact fixture"}\n');
  child.emit('close',0,null);
  const {result}=await pending;
  assert.equal(result.structuredContent.receipt_id,'receipt-fixture');
  assert.equal(result.structuredContent.report_result,'exact fixture');
  assert.deepEqual(kills,[]);
});

test('an inconsistent wait status returns only the requested job and a diagnostic',async t=>{
  const {child,pending}=startWait(t);
  child.stdout.emit('data','{"status":"timeout","request_id":"req_transport_fixture"}\n');
  child.emit('close',0,null);
  const {result}=await pending;
  assert.equal(result.isError,true);
  assert.equal(result.structuredContent.code,'wait_reply_invalid');
  assert.equal(result.structuredContent.request_id,'req_transport_fixture');
  assert.equal(result.structuredContent.status,undefined);
});

test('only a finished wait can return a receipt',async t=>{
  const {child,pending}=startWait(t);
  child.stdout.emit('data','{"status":"timeout","request_id":"req_transport_fixture","receipt_id":"fixture"}\n');
  child.emit('close',124,null);
  const {result}=await pending;
  assert.equal(result.isError,true);
  assert.equal(result.structuredContent.code,'wait_reply_invalid');
  assert.equal(result.structuredContent.receipt_id,undefined);
});

test('a CLI diagnostic is taken from stderr when stdout is not a wait reply',async t=>{
  const {child,pending}=startWait(t);
  child.stdout.emit('data','diagnostic noise\n');
  child.stderr.emit('data','{"code":"fixture_wait_error","error":"Cannot wait on the fixture."}\n');
  child.emit('close',1,null);
  const {result}=await pending;
  assert.equal(result.isError,true);
  assert.equal(result.structuredContent.code,'fixture_wait_error');
});


const emptyRecentSearch = {
  scope:'supplied_recent_owner_receipts',max_receipts:80,exhaustive_history:false,empty_result:'no_match_in_checked_receipts',
};

test('recent-jobs parses the bounded CLI options and reads only private local receipt headers', t => {
  assert.deepEqual(recentJobCliOptions(['--limit','2','--filter',' Notes ','--json']),{limit:2,filter:'notes'});
  assert.throws(()=>recentJobCliOptions(['--limit','51']),/from 1 to 50/);
  assert.throws(()=>recentJobCliOptions(['--filter','two\nlines']),/one line/);
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-recent-fixture-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const id='-request_owned_fixture', proof='a'.repeat(64);
  // A truncated body makes JSON.parse of the complete receipt fail. Header discovery needs neither the body nor its bytes.
  const file=ownerReceiptFile(directory,id);
  fs.writeFileSync(file, '{"request_id":"'+id+'","token":"'+proof+'","body":', {mode:0o600});
  fs.utimesSync(file,1,1);
  for(let i=0;i<81;i++) fs.writeFileSync(ownerReceiptFile(directory,'request_bad_fixture_'+i),'{}',{mode:0o600});
  assert.deepEqual(recentReceiptProofs(directory),{items:[{id,capability:proof}],partial:false});
  assert.deepEqual(recentReceiptProofs(path.join(directory,'absent')),{items:[],partial:false});
  for(const budget of [{scanMs:0},{maxEntries:1}]) {
    const capped=recentReceiptProofs(directory,budget);
    assert.equal(capped.partial,true,'scan budget returns a partial list instead of failing');
    assert.match(capped.warning,/partial/);
    assert.match(capped.warning,/No match here does not prove an older job never existed/);
    assert.ok(capped.items.length<=1);
  }
});

test('owned recent jobs sort by creation, bound the first line and never return the receipt or whole payload', () => {
  const db=new DatabaseSync(':memory:'), proof='a'.repeat(64);
  try {
    db.exec("CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT,target_worker TEXT,created_at TEXT,payload TEXT);"+
      "CREATE TABLE claims(request_id TEXT PRIMARY KEY,worker TEXT);"+
      "CREATE TABLE policy_work_orders(request_id TEXT PRIMARY KEY,state TEXT,worker TEXT,created_at TEXT,payload TEXT,routing TEXT,child_request_id TEXT);"+
      "CREATE TABLE frozen_publication(request_id TEXT PRIMARY KEY,fields TEXT);");
    const old='-request_owned_older', recent='request_owned_recent', long='request_owned_long';
    const expired='request_expired_fixture', denied='request_denied_fixture', failed='request_store_failed';
    const outside='request_outside_recent_fixture';
    const insert=db.prepare('INSERT INTO assignments(request_id,status,target_worker,created_at,payload) VALUES (?,?,?,?,?)');
    insert.run(old,'finished','dot','2026-01-01T00:00:00.000Z',JSON.stringify({brief:'Older notes\nomitted second line'}));
    insert.run(long,'claimed','dot','2026-01-02T00:00:00.000Z',JSON.stringify({brief:'A'.repeat(700)}));
    // M-509: the target branch frozen at admission is listed with the job; a job that named none lists null.
    db.prepare('INSERT INTO frozen_publication VALUES (?,?)').run(long,JSON.stringify({publication:'draft',base_ref:'release/1',base_advance:'refuse'}));
    insert.run(outside,'finished','alpha','2025-01-01T00:00:00.000Z',JSON.stringify({brief:'Outside-window fixture text'}));
    insert.run(denied,'queued','alpha','2026-01-04T00:00:00.000Z',JSON.stringify({brief:'Unauthorized fixture text'}));
    db.prepare('INSERT INTO policy_work_orders VALUES (?, ?, NULL, ?, ?, ?, NULL)').run(recent,'queued','2026-01-03T00:00:00.000Z',
      JSON.stringify({objective:'Newer notes\u2028omitted second line',inputs:[{github_repo:'acme/app',base_sha:'b'.repeat(40),base_ref:'topic'}]}),JSON.stringify({deadline_at:'2026-01-05T00:00:00.000Z'}));
    const authenticated=new Set();
    const store={nowMs:()=>Date.parse('2026-01-04T00:00:00.000Z'),owner(id,token){
      assert.equal(token,proof);
      if(id===expired) throw Object.assign(new Error('TOMBSTONE'),{code:'TOMBSTONE'});
      if(id===denied) throw Object.assign(new Error('not available'),{owner_access_unavailable:true});
      if(id===failed) throw new Error('fixture store failure');
      authenticated.add(id);
    },db:{prepare(sql){const statement=db.prepare(sql);return {get(...binds){assert.ok(authenticated.has(binds.at(-1)));return statement.get(...binds);}};}}};
    const items=[expired,denied,old,recent,long].map(id=>({id,capability:proof}));
    assert.deepEqual(recentOwnedJobs(store,{items,limit:3}).jobs,[
      {request_id:recent,status:'queued',worker:null,created_at:'2026-01-03T00:00:00.000Z',summary:'Newer notes',target_branch:'topic'},
      {request_id:long,status:'claimed',worker:'dot',created_at:'2026-01-02T00:00:00.000Z',summary:null,target_branch:'release/1'},
      {request_id:old,status:'finished',worker:'dot',created_at:'2026-01-01T00:00:00.000Z',summary:'Older notes',target_branch:null},
    ]);
    assert.equal(recentOwnedJobs(store,{items,limit:1,filter:'OLDER'}).jobs[0]?.request_id,old);
    assert.deepEqual(recentOwnedJobs(store,{items,filter:'2026-01-03'}).jobs.map(row=>row.request_id),[recent]);
    assert.throws(()=>recentOwnedJobs(store,{items:[...items,{id:failed,capability:proof}]}),/fixture store failure/);
    for(const filter of ['omitted second line','Outside-window fixture text','Unauthorized fixture text']){
      const result=recentOwnedJobs(store,{items,filter});
      assert.deepEqual(result,{jobs:[],search:emptyRecentSearch});
      assert.doesNotMatch(JSON.stringify(result),new RegExp([denied,outside,proof,filter].join('|')));
    }
    assert.equal(authenticated.has(denied),false,'denied receipt never licenses a row read');
    assert.equal(authenticated.has(outside),false,'the search does not discover jobs without a proof');
    assert.deepEqual(recentOwnedJobs(store,{items:[]}),{jobs:[],search:emptyRecentSearch});
    const visible=recentOwnedJobs(store,{items,limit:1});
    assert.deepEqual(visible.search,{scope:'supplied_recent_owner_receipts',max_receipts:80,exhaustive_history:false});
    assert.doesNotMatch(JSON.stringify(visible),new RegExp([denied,outside,proof].join('|')));
    assert.throws(()=>recentOwnedJobs(store,{items:[{id:recent}]}),/owner receipt proofs/);
  } finally { db.close(); }
});

test('recent jobs never reports an uncertain mutation for a read failure', () => {
  const run={code:null,stdout:'',stderr:''};
  assert.equal(cliError({...run,termination:'deadline',timeoutMs:1000},'recent-jobs').value.retryable,true);
  assert.equal(cliError(run,'recent-jobs').value.code,'owner_response_unavailable');
  const context=adminRequestContext('/owner-recent-jobs','POST',{items:[]});
  assert.equal(context.mutation,false);
  const fromCli=cliError({code:1,stderr:JSON.stringify(requesterTransportFields(context))},'recent-jobs');
  assert.equal(fromCli.value.code,'owner_response_unavailable');
});

test('the local requester jobs tool invokes the receipt-scoped CLI, and recovery explains how to find a lost ID', async t => {
  const child=new EventEmitter();
  child.stdin=new EventEmitter(); child.stdin.end=()=>{};
  child.stdout=new EventEmitter(); child.stderr=new EventEmitter();
  const spawn=childProcess.spawn;
  childProcess.spawn=(_file,args)=>{
    assert.deepEqual(args.slice(1),['recent-jobs','--limit','2','--filter','notes','--json']);
    return child;
  };
  syncBuiltinESMExports();
  t.after(()=>{childProcess.spawn=spawn;syncBuiltinESMExports();});
  const frame=(name,arguments_)=>handleFrame({jsonrpc:'2.0',id:42,method:'tools/call',params:{name,arguments:arguments_}});
  const pending=frame('dalan_jobs',{limit:2,filter:'notes'});
  // The CLI owns scan-budget knowledge. The MCP response carries it without pretending the owner projector has it.
  const bounded={jobs:[],search:emptyRecentSearch,partial:true,warning:recentJobsPartialWarning};
  child.stdout.emit('data',JSON.stringify(bounded)+'\n');
  child.emit('close',0,null);
  const reply=await pending;
  assert.deepEqual(JSON.parse(reply.result.content[0].text),bounded);
  assert.deepEqual(reply.result.structuredContent,bounded);
  const bad=await frame('dalan_work_recover',{subagent_id:'not-a-work-handle'});
  assert.match(JSON.stringify(bad), /dalan_jobs.*dalan_result/);
  const badRequest=await frame('dalan_result',{request_id:'bad'});
  assert.match(JSON.stringify(badRequest), /dalan_jobs/);
});

function recordSpawns(t,replies) {
  const calls=[], spawn=childProcess.spawn;
  childProcess.spawn=(_file,args)=>{
    const child=new EventEmitter();
    child.stdin=Object.assign(new EventEmitter(),{end:input=>{child.input=input;},write(){}});
    child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.kill=()=>true;
    calls.push({args:args.slice(1),child});
    setImmediate(()=>{child.stdout.emit('data',JSON.stringify(replies(args.slice(1)))+'\n');child.emit('close',0,null);});
    return child;
  };
  syncBuiltinESMExports();
  t.after(()=>{childProcess.spawn=spawn;syncBuiltinESMExports();});
  return calls;
}

test('dalan_submit forwards saved tool names as --use-tool flags and dalan_tools lists them', async t => {
  const calls=recordSpawns(t,args=>args[0]==='tool'?{tools:[{name:'print_receipt',class:'write',description:'Prints a receipt.'}]}:{request_id:'req_saved_tool_1',verdict:'admissible'});
  const frame=(name,arguments_)=>handleFrame({jsonrpc:'2.0',id:7,method:'tools/call',params:{name,arguments:arguments_}});
  const listed=await frame('dalan_tools',{});
  assert.deepEqual(calls[0].args,['tool','saved','--json']);
  assert.equal(listed.result.structuredContent.tools[0].name,'print_receipt');
  const assignment={schema_version:1,request_id:'req_saved_tool_1',brief:'x',inputs:[],expected_output:'x',execution_scope:'read-only'};
  await frame('dalan_submit',{assignment,worker:'dot',tools:['print_receipt','other_tool'],execution:'none'});
  const submit=calls.find(c=>c.args[0]==='submit');
  assert.ok(submit,'submit CLI was run');
  const flags=submit.args, at=flags.indexOf('--use-tool');
  assert.deepEqual([flags[at],flags[at+1],flags[at+2],flags[at+3]],['--use-tool','print_receipt','--use-tool','other_tool']);
  assert.ok(flags.includes('--worker'));
  const schema=TOOLS.find(tool=>tool.name==='dalan_submit').inputSchema.properties.tools;
  assert.equal(schema.maxItems,8);
  assert.equal(new RegExp(schema.items.pattern).test('Bad Name'),false);
});

test('materialize fake child yields only exact own-request receipts and closed fields',async t=>{
  const original=childProcess.spawn, id='fixture-DIR-materialize', other='fixture_other', dir='/fixture/owner checkout';
  const marker='fixture-unused-field';
  const refusal={request_id:id,outcome:'refused_before_write',refusal:'check_failed',patch_available:true,
    decision:{push:false,draft_pr:false,needs_approval:false,reason:'check_failed'}};
  const head={request_id:id,verified_head_sha:'a'.repeat(40),branch:'dalan/fixture',decision:{push:true,unexpected:marker}};
  let next;
  t.after(()=>{childProcess.spawn=original;syncBuiltinESMExports();});
  childProcess.spawn=(_file,args)=>{
    assert.deepEqual(args.slice(1,5),['materialize',id,'--dir',dir]);
    assert(!args.includes('--approve'));
    const child=new EventEmitter();
    child.stdout=new EventEmitter(); child.stderr=new EventEmitter();
    child.stdin=Object.assign(new EventEmitter(),{end(){queueMicrotask(()=>{
      if(next.stdout!==undefined) child.stdout.emit('data',JSON.stringify(next.stdout)+'\n');
      if(next.stderr!==undefined) child.stderr.emit('data',JSON.stringify(next.stderr)+'\n');
      child.emit('close',next.code,next.signal??null);
    });}});
    return child;
  };
  syncBuiltinESMExports();
  const publish=async(response,dry_run=false)=>{
    next=response;
    return (await handleFrame({jsonrpc:'2.0',id:93,method:'tools/call',
      params:{name:'dalan_publish',arguments:{request_id:id,dir,dry_run}}})).result;
  };
  for(const [response,dry] of [
    [{code:1,stdout:{...refusal,request_id:other,receipt_id:marker}}],
    [{code:1,stdout:{...refusal,verified_head_sha:marker}}],
    [{code:1,stderr:{request_id:other,code:'other_error',error:marker}}],
    [{code:0,stdout:{...head,request_id:other,receipt_id:marker}}],
    [{code:0,stdout:{verified_head_sha:marker}}],
    [{code:0,stdout:{...head,request_id:other}},true],
    [{code:0,stdout:{request_id:id,verified_head_sha:{value:marker}}}],
  ]) {
    const result=await publish(response,dry);
    assert.equal(result.isError,true);
    const own=result.structuredContent;
    assert.equal(own.code,'publication_result_unconfirmed');
    assert.equal(own.request_id,id);
    assert.equal(own.request_certainty,'unconfirmed');
    assert.match(own.fix[0],new RegExp('dalan get '+id));
    assert(!Object.hasOwn(own,'outcome'));
    assert.doesNotMatch(JSON.stringify(result),new RegExp(marker+'|'+other));
  }
  const rejected=(await publish({code:1,stdout:{...refusal,unknown:marker}})).structuredContent;
  assert.equal(rejected.code,'not_published');
  assert.equal(rejected.outcome,'refused_before_write');
  assert.equal(rejected.request_id,id);
  assert.match(rejected.fix[0],new RegExp('dalan get '+id));
  assert(rejected.fix[0].includes(dir));
  assert(!JSON.stringify(rejected).includes(marker));
  const exact=await publish({code:0,stdout:{...head,unknown:marker}});
  assert.notEqual(exact.isError,true);
  assert.equal(exact.structuredContent.verified_head_sha,head.verified_head_sha);
  assert.equal(exact.structuredContent.branch,head.branch);
  assert(!JSON.stringify(exact).includes(marker));
  const marked = {...head,publication_record_unconfirmed:true,publication_audit_unconfirmed:true,
    audit_error:marker,warnings:[marker]};
  const observed=await publish({code:0,stdout:marked});
  assert.notEqual(observed.isError,true);
  assert.equal(observed.structuredContent.verified_head_sha,head.verified_head_sha);
  assert.deepEqual(observed.structuredContent.publication_evidence,{
    status:'unconfirmed',bridge_record:'unconfirmed',local_audit:'unconfirmed',
    guidance:'The remote result was verified. Read the original job and its publication evidence before trying again.',
  });
  assert(!JSON.stringify(observed).includes(marker));
  for(const reply of [
    await publish({code:0,stdout:{...marked,verified_head_sha:undefined}}),
    await publish({code:0,stdout:{...marked,request_id:other}}),
    await publish({code:1,stdout:marked}),
    await publish({code:0,stdout:{...marked,publication_record_unconfirmed:marker,publication_audit_unconfirmed:1}}),
    await publish({code:0,stdout:marked},true),
    exact,
  ]) assert.equal(reply.structuredContent.publication_evidence,undefined);
  assert.deepEqual((await publish({code:0,stdout:{...head,publication_audit_unconfirmed:true}}))
    .structuredContent.publication_evidence.local_audit,'unconfirmed');
  const draft=await publish({code:0,stdout:{request_id:id,pr_url:'https://github.com/fixture/repo/pull/7'}});
  assert.equal(draft.structuredContent.pr_url,'https://github.com/fixture/repo/pull/7');
  const preview=await publish({code:0,stdout:{...refusal,extra:marker}},true);
  assert.notEqual(preview.isError,true);
  assert.equal(preview.structuredContent.dry_run,true);
  assert.equal(preview.structuredContent.outcome,'refused_before_write');
  assert.equal(preview.structuredContent.refusal,'check_failed');
  assert.equal(preview.structuredContent.patch_available,true);
  for(const suspect of [
    {...refusal,refusal:marker,decision:{...refusal.decision,reason:marker}},
    {...refusal,verified_head_sha:head.verified_head_sha},
    {...refusal,patch_available:false},
    {...refusal,decision:{...refusal.decision,needs_approval:true}},
  ]) {
    const got=await publish({code:0,stdout:suspect},true);
    assert.equal(got.structuredContent.outcome,undefined);
    assert.equal(got.structuredContent.refusal,undefined);
    assert.equal(got.structuredContent.patch_available,undefined);
  }
  assert(!JSON.stringify(preview).includes(marker));
  const approval=await publish({code:0,stdout:{request_id:id,decision:{push:false,needs_approval:true,extra:marker}}});
  assert.equal(approval.structuredContent.code,'owner_approval_required');
  assert.equal(approval.structuredContent.request_id,id);
  assert(!JSON.stringify(approval).includes(marker));
  const safeFailure=await publish({code:1,stderr:{code:'fixture_error',error:marker,details:{unknown:marker}}});
  assert.equal(safeFailure.isError,true);
  assert(!JSON.stringify(safeFailure).includes(marker));
});

test('publication bookkeeping markers come from failed producer callbacks, not warning text',async()=>{
  const source=fs.readFileSync(new URL('./patch-apply.mjs',import.meta.url),'utf8');
  const start=source.indexOf('  let publicationRecordUnconfirmed=false;');
  const end=source.indexOf('\n  // M-048',start);
  assert.ok(start>=0&&end>start);
  const probe=new Function('ledger','ledgerCall','warnings',source.slice(start,end)+
    '\nreturn {evidence,unconfirmed:()=>publicationRecordUnconfirmed};');
  const perform=(reply,action)=>probe({[action]:()=>{}},async()=>reply,[]);
  const done=perform({ok:true},'complete');
  await done.evidence('complete',{});
  assert.equal(done.unconfirmed(),false);
  const refused=perform({ok:false,code:'synthetic_code'},'complete');
  await refused.evidence('complete',{});
  assert.equal(refused.unconfirmed(),true);
  const uncertain=probe({observe:()=>{},peek:()=>{}},async()=>{throw Error('synthetic private reason');},[]);
  await uncertain.evidence('peek',{});
  assert.equal(uncertain.unconfirmed(),false);
  await uncertain.evidence('observe',{});
  assert.equal(uncertain.unconfirmed(),true);

  const auditStart=source.indexOf('      try { recordPublication(grantFile');
  const auditEnd=source.indexOf('\n    }\n    return result;',auditStart);
  assert.ok(auditStart>=0&&auditEnd>auditStart);
  const audit=new Function('recordPublication','result','grantFile','id','repo','art',source.slice(auditStart,auditEnd));
  const remote={verified_head_sha:'a'.repeat(40)};
  audit(()=>{},remote,'/fixture','fixture-request','fixture/repo',{sha256:'b'.repeat(64)});
  assert.equal(remote.publication_audit_unconfirmed,undefined);
  audit(()=>{throw Error('synthetic private audit reason');},remote,'/fixture','fixture-request','fixture/repo',{sha256:'b'.repeat(64)});
  assert.equal(remote.publication_audit_unconfirmed,true);
  assert.doesNotMatch(JSON.stringify(remote),/synthetic private audit reason/);
});
