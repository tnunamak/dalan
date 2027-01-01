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
import {TOOLS,cliError,handleFrame,RESULT_CAP_BYTES,unreadMessages} from './mcp-stdio.mjs';
import {adminRequestContext,requesterTransportFields} from './requester-advice.mjs';

// The tools name the session that reads. A run outside every agent has none, and then the command line gets one more option.
for(const key of ['CODEX_THREAD_ID','T3CODE_THREAD_ID'])delete process.env[key];
process.env.CLAUDE_CODE_SESSION_ID='00000000-0000-4000-8000-000000000001';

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

test('only an identified Codex session gets callback instructions on submit, without starting a wait', async t => {
  const request_id = 'req_callback_offer';
  const calls = recordSpawns(t, () => ({request_id, status:'queued', verdict:'admissible'}));
  const args = {assignment:{schema_version:1,request_id,brief:'x',inputs:[],expected_output:'x',execution_scope:'read-only'},worker:'dot',execution:'none'};
  const send = async meta => (await handleFrame({jsonrpc:'2.0', id:1, method:'tools/call',
    params:{name:'dalan_submit', arguments:args, _meta:meta}}, {clientProfile:{id:'codex-cli',toolTimeoutSec:340}, callbacks:{beforeSubmit:async()=>{}}})).result;
  const id = '00000000-0000-7000-8000-000000000001';
  const reply = await send({sessionId:id, threadId:id});
  assert.match(reply.structuredContent.result_return, /req_callback_offer.*call_me_back true.*turn.*plan/);
  assert.doesNotMatch(JSON.stringify(await send({})), /call_me_back/);
  assert.ok(calls.every(({args}) => ['submit','status'].includes(args[0])));
});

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

test('dalan_submit pass_result needs a plain literal brief, refused before anything is sent', async t => {
  const calls=recordSpawns(t,()=>({request_id:'req_pass_result_1',status:'held',verdict:'admissible'}));
  const frame=arguments_=>handleFrame({jsonrpc:'2.0',id:8,method:'tools/call',params:{name:'dalan_submit',arguments:arguments_}});
  const base={schema_version:1,request_id:'req_pass_result_1',inputs:[],expected_output:'x',execution_scope:'read-only'};
  const structured=await frame({assignment:{...base,objective:'Inspect one point.',stop_rule:'Stop after one observation.'},worker:'dot',after:'req_prior_job_1',pass_result:true});
  assert.equal(structured.result.isError,true);
  assert.match(JSON.stringify(structured),/pass_result.*plain literal brief.*assignment\.objective/s);
  assert.match(JSON.stringify(structured),/put the objective and stop rule into.*brief.*omit pass_result/s);
  assert.equal(calls.length,0,'structured pass_result was not sent to the CLI');
  const plain=await frame({assignment:{...base,brief:'Next step.'},worker:'dot',after:'req_prior_job_1',pass_result:true});
  assert.notEqual(plain.result.isError,true,JSON.stringify(plain));
  const submit=calls.find(c=>c.args[0]==='submit');
  assert.ok(submit,'plain-brief pass_result reached the CLI');
  assert.ok(submit.args.includes('--after')&&submit.args.includes('--pass-result'));
  const description=TOOLS.find(tool=>tool.name==='dalan_submit').inputSchema.properties.pass_result.description;
  assert.match(description,/plain literal brief/);
  assert.match(description,/assignment\.objective\/stop_rule/);
});

async function call(t,name,args,body,code=0) {
  const spawn=childProcess.spawn;
  childProcess.spawn=()=>{
    const child=new EventEmitter();
    child.stdin=new EventEmitter(); child.stdout=new EventEmitter(); child.stderr=new EventEmitter();
    child.stdin.end=()=>queueMicrotask(()=>{child.stdout.emit('data',JSON.stringify(body)+'\n'); child.emit('close',code,null);});
    return child;
  };
  syncBuiltinESMExports();
  try { return (await handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})).result; }
  finally { childProcess.spawn=spawn; syncBuiltinESMExports(); }
}
function valid(result) {
  const text=result.content[0].text;
  assert.ok(Buffer.byteLength(text)<=RESULT_CAP_BYTES,'output cap');
  assert.ok(result.structuredContent,'structured reply');
  // For these synthetic reads no report notice is present.
  assert.deepEqual(JSON.parse(text.split("\n").at(-1)),result.structuredContent);
  return result.structuredContent;
}
const status=(count=1,extra='')=>({
  by_worker:Object.fromEntries(Array.from({length:count},(_,i)=>[`worker-${i}`,{last_call_at:new Date().toISOString(),queued_waiting:i,active_claims:1,capacity:{free_lanes:7},details:extra}])),
  paused:false,worker_break:null,default_worker:null,version:'0.9.142',supported_assignment_versions:[1,2],
});

test('170KiB status preserves compatibility facts and every worker in structured output',async t=>{
  const value=status(200,'x'.repeat(800));
  const got=valid(await call(t,'dalan_status',{},value));
  assert.equal(got.version,'0.9.142');assert.deepEqual(got.supported_assignment_versions,[1,2]);
  assert.equal(got.paused,false);assert.equal(got.worker_break,null);assert.equal(got.default_worker,null);
  assert.equal(Object.keys(got.by_worker).length,200);assert.equal(got.by_worker['worker-199'].active_claims,1);
  assert.equal(got.by_worker['worker-199'].queued_waiting,199);assert.equal(got.by_worker['worker-199'].capacity.free_lanes,7);
  assert.ok(got.verdict);assert.match(got.output_truncated.next,/dalan status --json/);
  assert.ok(got.output_truncated.shortened_fields.includes('by_worker'));
});

test('status below cap stays whole and large multi-byte source fields are omitted whole', async t=>{
  const small=status(1,'small'); const got=valid(await call(t,'dalan_status',{},small));
  const {verdict,...rest}=got; assert.deepEqual(rest,small);
  const big={...small,extra:'🦑'.repeat(10000)}; const trimmed=valid(await call(t,'dalan_status',{},big));
  assert.equal(trimmed.extra,undefined);assert.ok(trimmed.output_truncated.omitted_fields.includes('extra'));
});

test('large list read tools return whole rows and exact continuation',async t=>{
  const rows=Array.from({length:50},(_,i)=>({id:`row-${i}`,description:'x'.repeat(1200)}));
  for (const [tool,args,key,command] of [
    ['dalan_jobs',{limit:50},'jobs','dalan recent-jobs'],
    ['dalan_questions',{id:'req_cap_fixture'},'questions','dalan questions req_cap_fixture'],
    ['dalan_tools',{},'tools','dalan tool saved'],
  ]) {
    const got=valid(await call(t,tool,args,{[key]:rows}));
    assert.ok(got[key].length>0&&got[key].length<rows.length,tool);
    assert.deepEqual(got[key],rows.slice(0,got[key].length));
    assert.equal(got.output_truncated.omitted_rows[key],rows.length-got[key].length);
    assert.ok(got.output_truncated.next.includes(command));
  }
});


test('exact byte cap stays whole, one excess byte leaves a whole field out', async t=>{
  const body={...status(),padding:''};
  const baseline=await call(t,'dalan_status',{},body);
  body.padding='a'.repeat(RESULT_CAP_BYTES-Buffer.byteLength(baseline.content[0].text));
  const exact=await call(t,'dalan_status',{},body);
  assert.equal(Buffer.byteLength(exact.content[0].text),RESULT_CAP_BYTES);
  assert.equal(valid(exact).padding,body.padding);
  body.padding+='a';
  const over=valid(await call(t,'dalan_status',{},body));
  assert.ok(over.output_truncated.omitted_fields.includes('padding'));
  assert.equal(over.padding,undefined);
});

test('200 disconnected workers and unusually long fields disclose any missing rows',async t=>{
  const value=status(200,'🦑'.repeat(300));
  for(const worker of Object.values(value.by_worker)) worker.last_call_at='2020-01-01T00:00:00Z';
  const got=valid(await call(t,'dalan_status',{},value));
  assert.equal(got.version,'0.9.142');
  assert.equal(Object.keys(got.by_worker).length+got.output_truncated.omitted_rows.by_worker,200);
  assert.ok(got.output_truncated.shortened_fields.includes('by_worker'));
});

test('oversize forecast, wait, result and inbox have actionable complete continuations',async t=>{
  const rows=Array.from({length:50},(_,i)=>({id:`row-${i}`,description:'z'.repeat(1200)}));
  const forecast=valid(await call(t,'dalan_forecast',{assignment:{schema_version:1,request_id:'req_cap_fixture',brief:'fictional forecast',inputs:[]},execution:'none'},{verdict:'admissible',reasons:rows}));
  assert.equal(forecast.verdict,'admissible');assert.match(forecast.output_truncated.next,/submit --dry-run --stdin --json/);
  const waiting=valid(await call(t,'dalan_wait',{request_id:'req_cap_fixture',timeout_seconds:1},{status:'timeout',request_id:'req_cap_fixture',progress:rows},124));
  assert.equal(waiting.status,'timeout');assert.equal(waiting.output_truncated.omitted_rows.progress,rows.length-waiting.progress.length);assert.match(waiting.output_truncated.next,/get req_cap_fixture --json/);
  const result=valid(await call(t,'dalan_result',{request_id:'req_cap_fixture'},{status:'claimed',request_id:'req_cap_fixture',progress:rows}));
  assert.equal(result.status,'claimed');assert.match(result.output_truncated.next,/get req_cap_fixture --json/);
  const inbox=valid(await call(t,'dalan_inbox',{since:'all'},{scope:'all',items:rows,total:rows.length}));
  assert.equal(inbox.omitted_items,rows.length-inbox.items.length);assert.match(inbox.inbox_continuation.next,/dalan inbox --all --since all --json/);
  const artifact=valid(await call(t,'dalan_artifact',{request_id:'req_cap_fixture',artifact_id:'art_fixture_large'},{request_id:'req_cap_fixture',artifacts:[{id:'art_fixture_large',sha256:'a'.repeat(64),size:600000}]}));
  assert.equal(artifact.code,'work_artifact_inline_limit');assert.match(artifact.next_step,/dalan artifact/);
});

test('a long report keeps its beginning, in valid JSON, and says where it is cut',async t=>{
  const long='The finding: '+'🦑 one more line of evidence.\n'.repeat(3000), rows=Array.from({length:50},(_,i)=>({id:`row-${i}`,description:'z'.repeat(1200)}));
  const report={outcome:'completed',summary:'Read all of it.',result:long};
  for(const body of [{status:'finished',request_id:'req_cap_fixture',progress:rows,report},{status:'finished',request_id:'req_cap_fixture',report:long}]) {
    const got=valid(await call(t,'dalan_result',{request_id:'req_cap_fixture'},body)), shown=got.report.result??got.report;
    assert.ok(shown.startsWith(long.slice(0,15000)),'the beginning is there');assert.ok(shown.isWellFormed());
    assert.ok(shown.endsWith(`[cut here: the whole text has ${Buffer.byteLength(long)} bytes]`));
    if(got.report.result)assert.deepEqual({...got.report,result:null},{outcome:'completed',summary:'Read all of it.',result:null});
    assert.equal(got.status,'finished');assert.ok(got.output_truncated.shortened_fields.includes('report'));
    assert.match(got.output_truncated.next,/dalan get req_cap_fixture --json/);
  }
});

test('a correction by an agent stays with the repository of the job it corrects',async t=>{
  const sha='a'.repeat(40), sent=[], spawn=childProcess.spawn;
  let scope='read-only';
  const earlier=()=>({request_id:'req_first_fixture',status:'claimed',assignment:{execution_scope:scope,scope_paths:['src'],inputs:[{github_repo:'acme/project',base_sha:sha,head_sha:sha}]}});
  childProcess.spawn=(_file,args)=>{
    const child=new EventEmitter(), verb=args[1];
    child.stdin=new EventEmitter(); child.stdout=new EventEmitter(); child.stderr=new EventEmitter(); child.kill=()=>true;
    child.stdin.end=input=>queueMicrotask(()=>{
      if(verb==='submit')sent.push(JSON.parse(input));
      child.stdout.emit('data',JSON.stringify(verb==='submit'?{request_id:JSON.parse(input).request_id,status:'queued'}:earlier())+'\n');child.emit('close',0,null);
    });
    return child;
  };
  syncBuiltinESMExports();
  t.after(()=>{childProcess.spawn=spawn;syncBuiltinESMExports();});
  const correct=async args=>(await handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'dalan_correct',arguments:{revises:'req_first_fixture',brief:'Only the staging part.',...args}}})).result;
  await correct({});
  assert.deepEqual([sent[0].inputs.map(input=>[input.github_repo,input.base_sha]),sent[0].scope_paths,sent[0].execution_scope],[[['acme/project',sha]],undefined,'read-only'],'no paths: the bridge fills in those of the first job');
  scope='implementation';
  const refused=await correct({});
  assert.equal(refused.isError,true);assert.match(refused.structuredContent.error,/could change files in acme\/project.*nothing was sent/);assert.equal(sent.length,1);
  await correct({execution_scope:'implementation'});
  assert.deepEqual([sent[1].execution_scope,sent[1].inputs[0].base_sha,sent[1].scope_paths],['implementation',sha,undefined]);
  await correct({assignment:{inputs:[]}});
  assert.deepEqual(sent[2].inputs,[],'inputs that the agent names itself win');
  // A commit alone is another commit of the same repository: the agent has pushed a repair.
  const repaired='b'.repeat(40), moved=await correct({execution_scope:'implementation',base:repaired});
  assert.deepEqual([sent[3].inputs.map(input=>[input.github_repo,input.base_sha]),sent[3].scope_paths],[[['acme/project',repaired]],undefined]);
  assert.match(JSON.stringify(moved.structuredContent),new RegExp(`acme/project at ${repaired}`));
  // Another repository is new work: it gets the whole repository, as every change job does.
  await correct({execution_scope:'implementation',repo:'acme/other',base:sha}); assert.deepEqual(sent[4].scope_paths,['.']);
  await correct({assignment:{inputs:[{github_repo:'acme/project',base_sha:sha}],execution_scope:'implementation'}}); assert.equal(sent[5].scope_paths,undefined);
});

test('each tool reply checks what still waits, even during a long turn, and a failed look leaves it intact',async()=>{
  let looks=0, line='Dalan: 1 unread message'; const make=(look,env={})=>unreadMessages({env,waitMs:20,look:look??(async()=>{looks++;return line;})});
  const reply=()=>({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text:'{}'}],structuredContent:{status:'finished'}}});
  const say=make(), go=(method,frame)=>say(method)(frame);
  assert.equal((await go('initialize',{result:{instructions:'Welcome.'}})).result.instructions,`${line} Welcome.`);
  const told=await go('tools/call',reply()); assert.equal(looks,2);
  assert.equal(told.result.content.at(-1).text,line); assert.deepEqual(told.result.structuredContent,{status:'finished',unread_messages:line});
  assert.deepEqual(await go('tools/list',{result:{tools:[]}}),{result:{tools:[]}});
  const afterRead=say('tools/call'); line=null; assert.deepEqual(await afterRead(reply()),reply(),'read: nothing to say');
  assert.equal(looks,3);
  for(const look of [()=>new Promise(()=>{}),async()=>{throw new Error('down');}]) assert.deepEqual(await make(look)('tools/call')(reply()),reply());
  assert.equal(await make()('tools/call')(null),null);
  looks=0; for(const env of [{CLAUDE_PLUGIN_ROOT:'/x'},{DALAN_WORKER_RUN:'1'}]) await make(null,env)('initialize')(reply()); assert.equal(looks,0);
  await make(null,{DALAN_WORKER_RUN:'1'})('tools/call')(reply()); assert.equal(looks,0);
  // A Claude Code helper shares the process of the agent that started it, and its read would count as that agent's.
  line='Dalan: 1 waiting'; for(const env of [{CLAUDE_PLUGIN_ROOT:'/x'},{CLAUDECODE:'1'}])
    assert.match((await make(null,env)('tools/call')(reply())).result.content.at(-1).text,/^Dalan: 1 waiting If you are a subagent inside another agent's session, leave these to it/);
});
