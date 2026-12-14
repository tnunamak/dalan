import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ownerReceiptFile} from './paths.mjs';
import {recentJobCliOptions, recentOwnedJobs, recentReceiptProofs} from './recent-requester-jobs.mjs';
import {EventEmitter} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {cliError,handleFrame} from './mcp-stdio.mjs';
import {adminRequestContext,requesterTransportFields} from './requester-advice.mjs';

test('VS Code Copilot requester config is print-only and launches the ordinary tool profile', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-vscode-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const copilot = path.join(root, '.copilot');
  const existing = path.join(copilot, 'mcp-config.json');
  const before = '{"mcpServers":{"other":{"type":"stdio","command":"/fixture/other","tools":["*"]}}}\n';
  fs.mkdirSync(copilot);
  fs.writeFileSync(existing, before);
  const bridge = path.join(root, 'selected bridge');
  const env = { PATH: process.env.PATH, HOME: root, USERPROFILE: root, COPILOT_HOME: copilot, DALAN_NO_FOLLOW: '1' };
  const bin = fileURLToPath(new URL('../bin/dalan.mjs', import.meta.url));
  const cli = (args, input='', entry=bin, extraEnv={}) => childProcess.spawnSync(process.execPath,
    [entry, ...args],
    { env: { ...env, ...extraEnv }, input, encoding: 'utf8', timeout: 12000 });
  const config = cli(['setup', '--client', 'vscode-copilot', '--command', bin, '--home', bridge]);
  assert.equal(config.status, 0, config.error?.message ?? config.stderr);
  const snippet = JSON.parse(config.stdout);
  assert.deepEqual(snippet, { mcpServers: { dalan: {
    type: 'stdio', command: bin, args: ['mcp', '--client', 'vscode-copilot'],
    tools: ['*'], env: { DALAN_HOME: bridge },
  } } });
  assert.equal(fs.readFileSync(existing, 'utf8'), before);
  assert.equal(fs.existsSync(bridge), false, 'printing must not initialize a bridge');
  const ordinary = cli(['setup', '--client', 'vscode-copilot', '--command', process.execPath]);
  assert.equal(ordinary.status, 0, ordinary.stderr);
  assert.equal(Object.hasOwn(JSON.parse(ordinary.stdout).mcpServers.dalan, 'env'), false);
  for (const args of [['setup', '--client', 'unknown', '--command', process.execPath],
    ['setup', '--client', 'vscode-copilot', '--command', 'relative/dalan'],
    ['setup', '--client', 'vscode-copilot', '--command', process.execPath, '--home', '~/bridge'],
    ['mcp', '--client', 'unknown']]) {
    const invalid = cli(args);
    assert.equal(invalid.status, 2, invalid.error?.message ?? invalid.stderr);
    assert.equal(invalid.stdout, '');
  }

  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
  };
  const frame = (id, method, params={}) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const input = [
    frame(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'vscode-fixture', version: '0' } }),
    frame(2, 'tools/list'),
    frame(3, 'tools/list', { _meta: meta }),
    frame(4, 'tools/call', { _meta: meta, name: 'dalan_delegate', arguments: {} }),
    frame(5, 'tasks/get', { _meta: meta, taskId: 'never-accessed-fixture' }),
    frame(7, 'server/discover', { _meta: meta }),
  ].join('\n') + '\n';
  const { command, args, env: serverEnv } = snippet.mcpServers.dalan;
  const cliRun = cli(args, input, command, serverEnv);
  assert.equal(cliRun.status, 0, cliRun.error?.message ?? cliRun.stderr);
  const replies = new Map(cliRun.stdout.trim().split('\n').map(line => { const f=JSON.parse(line); return [f.id, f]; }));
  assert.deepEqual(replies.get(1).result.capabilities, { tools: {} });
  assert.match(replies.get(1).result.instructions, /wait or check the same request ID/i);
  for (const id of [2,3]) {
    const names = replies.get(id).result.tools.map(tool => tool.name);
    for (const name of ['dalan_submit','dalan_wait','dalan_result','dalan_questions','dalan_answer','dalan_work_follow','dalan_work_questions']) assert.ok(names.includes(name), name);
    assert.ok(!names.includes('dalan_delegate'));
  }
  for (const id of [4,5]) assert.equal(replies.get(id).error.code, -32021);
  const discovery = replies.get(7).result;
  assert.ok(discovery, JSON.stringify(replies.get(7)));
  assert.ok(!JSON.stringify(discovery).includes('io.modelcontextprotocol/tasks'));
  const generic = cli(['mcp'], frame(6, 'tools/list', { _meta: meta })+'\n');
  assert.equal(generic.status, 0, generic.stderr);
  assert.ok(JSON.parse(generic.stdout).result.tools.some(tool => tool.name === 'dalan_delegate'));
});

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
    assert.ok(capped.items.length<=1);
  }
});

test('owned recent jobs sort by creation, bound the first line and never return the receipt or whole payload', () => {
  const db=new DatabaseSync(':memory:'), proof='a'.repeat(64);
  try {
    db.exec("CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT,target_worker TEXT,created_at TEXT,payload TEXT);"+
      "CREATE TABLE claims(request_id TEXT PRIMARY KEY,worker TEXT);"+
      "CREATE TABLE policy_work_orders(request_id TEXT PRIMARY KEY,state TEXT,worker TEXT,created_at TEXT,payload TEXT,routing TEXT,child_request_id TEXT);");
    const old='-request_owned_older', recent='request_owned_recent', long='request_owned_long';
    const expired='request_expired_fixture', denied='request_denied_fixture', failed='request_store_failed';
    const insert=db.prepare('INSERT INTO assignments(request_id,status,target_worker,created_at,payload) VALUES (?,?,?,?,?)');
    insert.run(old,'finished','dot','2026-01-01T00:00:00.000Z',JSON.stringify({brief:'Older notes\nomitted second line'}));
    insert.run(long,'claimed','dot','2026-01-02T00:00:00.000Z',JSON.stringify({brief:'A'.repeat(700)}));
    db.prepare('INSERT INTO policy_work_orders VALUES (?, ?, NULL, ?, ?, ?, NULL)').run(recent,'queued','2026-01-03T00:00:00.000Z',
      JSON.stringify({objective:'Newer notes\u2028omitted second line'}),JSON.stringify({deadline_at:'2026-01-05T00:00:00.000Z'}));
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
      {request_id:recent,status:'queued',worker:null,created_at:'2026-01-03T00:00:00.000Z',summary:'Newer notes'},
      {request_id:long,status:'claimed',worker:'dot',created_at:'2026-01-02T00:00:00.000Z',summary:null},
      {request_id:old,status:'finished',worker:'dot',created_at:'2026-01-01T00:00:00.000Z',summary:'Older notes'},
    ]);
    assert.equal(recentOwnedJobs(store,{items,limit:1,filter:'OLDER'}).jobs[0]?.request_id,old);
    assert.deepEqual(recentOwnedJobs(store,{items,filter:'2026-01-03'}).jobs.map(row=>row.request_id),[recent]);
    assert.throws(()=>recentOwnedJobs(store,{items:[...items,{id:failed,capability:proof}]}),/fixture store failure/);
    assert.deepEqual(recentOwnedJobs(store,{items,filter:'omitted second line'}),{jobs:[]});
    assert.deepEqual(recentOwnedJobs(store,{items:[]}),{jobs:[]});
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
  child.stdout.emit('data','{"jobs":[]}\n');
  child.emit('close',0,null);
  const reply=await pending;
  assert.deepEqual(JSON.parse(reply.result.content[0].text),{jobs:[]});
  const bad=await frame('dalan_work_recover',{subagent_id:'not-a-work-handle'});
  assert.match(JSON.stringify(bad), /dalan_jobs.*dalan_result/);
  const badRequest=await frame('dalan_result',{request_id:'bad'});
  assert.match(JSON.stringify(badRequest), /dalan_jobs/);
});
