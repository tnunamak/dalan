#!/usr/bin/env node
import { createToolRegistry } from '../src/tool-registry.mjs';
import http from 'node:http';
import { readLines } from '../src/request-log.mjs';
import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { syntheticThreadList } from './fixtures/t3-threads.mjs';
import { DatabaseSync } from 'node:sqlite';
import { portFromListeningBanner } from '../src/test-support/port.mjs';

const repo=resolve(new URL('..',import.meta.url).pathname);
const tempRoot=join(os.homedir(),'.tmp');
mkdirSync(tempRoot,{recursive:true});
const home=mkdtempSync(join(tempRoot,'dalan-bridge-t3-'));
process.once('exit',()=>rmSync(home,{recursive:true,force:true}));
let port=null;
const calls=[];
const env={...process.env,DALAN_ENABLE_T3_TOOLS:'1',HOME:home, DALAN_LEGACY_PROFILE: '1',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_PORT:'0',PATH:`${join(home,'bin')}:${process.env.PATH}`,NODE_ENV:'test',DALAN_T3CODE_BIN:join(home,'bin','t3code'),T3CODE_HOME:join(home,'.t3-unused')};

function assert(value,message){if(!value)throw new Error(message);}
function run(argv,input){return new Promise(resolve=>{const child=spawn(argv[0],argv.slice(1),{cwd:repo,env,stdio:['pipe','pipe','pipe']});let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);child.on('close',code=>resolve({code,stdout,stderr}));child.stdin.end(input??'');});}
async function waitFor(predicate,label){const start=Date.now();while(Date.now()-start<7000){if(await predicate())return;await new Promise(r=>setTimeout(r,100));}throw new Error(`timed out waiting for ${label}`);}
const sent={};
async function rpc(secret,name,args={},meta){const body=JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args,...(meta===undefined?{}:{_meta:meta})}});const res=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body});const text=await res.text();sent[name]=(sent[name]??0)+Buffer.byteLength(text);return JSON.parse(text);}
function toolResult(response){assert(!response.result.isError,response.result.content[0].text);return JSON.parse(response.result.content[0].text);}

const ntfy=http.createServer(async(req,res)=>{
  if(req.url==='/.well-known/t3/environment') return res.end(JSON.stringify({orchestrationProtocolVersion:2,serverVersion:'fixture-server',environmentId:'fixture-environment'}));
  let body='';for await(const chunk of req)body+=chunk;calls.push({kind:'ntfy',title:req.headers.title,body});res.writeHead(200).end('ok');});
await new Promise(resolve=>ntfy.listen(0,'127.0.0.1',resolve));

await mkdir(join(env.T3CODE_HOME,'userdata'),{recursive:true});
await writeFile(join(env.T3CODE_HOME,'userdata','server-runtime.json'),JSON.stringify({version:1,origin:`http://127.0.0.1:${ntfy.address().port}`,serverVersion:'fixture-server'}));
await mkdir(join(home,'bin'),{recursive:true});
await mkdir(join(home,'.config','dot-bridge'),{recursive:true});
await writeFile(join(home,'.config','dot-bridge','alerts.env'),`NTFY_URL=http://127.0.0.1:${ntfy.address().port}/alert\n`,{mode:0o600});
await writeFile(join(home,'.config','dot-bridge','limits.json'),JSON.stringify({owner_thread_id:'thread_owner_fixture'}),{mode:0o600});
await writeFile(join(home,'bin','t3code'),`#!/usr/bin/env node
const args=process.argv.slice(2);
const command=args[args.indexOf('threads')+1];
if(command==='send' && args[args.indexOf('--thread')+1]==='thread_epipe') {
  require('fs').writeFileSync(process.env.HOME+'/early-stdin-close','0');
  require('fs').closeSync(0);
  console.error('fixture closed stdin before reading');
  process.exit(2);
}
if(command==='read' && args[args.indexOf('--thread')+1]==='thread_fail') { console.error('forced failure'); process.exit(7); }
let stdin='';
process.stdin.on('data',b=>stdin+=b);
process.stdin.on('end',()=>{
  const command=args[args.indexOf('threads')+1];
  require('fs').appendFileSync(process.env.HOME+'/t3-invocations',command+'\\n');
  if(command==='send' && args[args.indexOf('--thread')+1]==='thread_owner_fixture') {
    if(stdin.includes('for a settled thread')) { console.log(JSON.stringify({ok:false,error:{code:'THREAD_SETTLED',message:'thread is settled',not_sent:true}})); process.exit(1); }
    if(stdin.includes('answer lost')) { console.log(JSON.stringify({ok:false,error:{code:'T3_ERROR',message:'connection lost'}})); process.exit(1); }
    require('fs').appendFileSync(process.env.HOME+'/owner-notices',JSON.stringify({args,stdin})+'\\n');
    return console.log(JSON.stringify({ok:true,data:{written:true}}));
  }
  if(stdin.includes('force failure')) { console.error('forced failure'); process.exit(7); }
  const data={command,args,stdin,runtime:{environmentId:'fixture-environment'},thread:{id:'thread_fake',projectId:'project_fake',latestRun:{runId:'run_fake'}},message:{messageId:'message_fake'}};
  if(command==='list' && args.includes('active')) return import(${JSON.stringify(join(repo,'scripts/fixtures/t3-threads.mjs'))}).then(m=>console.log(JSON.stringify({ok:true,data:{...m.syntheticThreadList(),args,runtime:{environmentId:'fixture-environment'}}})));
  if(command==='list') data.threads=[{id:'thread_a',projectId:'project_fake',updatedAt:'2000-01-01T00:00:00.000Z',limitRecovery:{requestId:'x'}},{id:'thread_b',projectId:'project_fake',updatedAt:'2000-01-01T01:00:00.000Z'}];
  if(command==='wait' && args.includes('--timeout') && args[args.indexOf('--timeout')+1]==='1') { console.log(JSON.stringify({ok:false,error:{code:'THREAD_WAIT_TIMEOUT',message:'timed out'}})); process.exit(6); }
  if(command==='read') data.thread={id:args[args.indexOf('--thread')+1],status:'active',projectId:'project_fake',turns:[{finalMessageId:'final_msg'}]};
  console.log(JSON.stringify({ok:true,data}));
});
`,{mode:0o755});

const child=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});
let ready=false,output='';child.stdout.on('data',b=>{output+=String(b);port=portFromListeningBanner(output);if(port)ready=true;});child.stderr.on('data',b=>process.stderr.write(b));
try {
  await waitFor(()=>ready,'service');
  const secret=(await readFile(join(home,'.config','dot-bridge','env'),'utf8')).match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  const scopedSynthetic=syntheticThreadList().threads.filter(t=>t.id.length<=128).slice(0,51);
  const dbPath=join(home,'.local/share/dot-bridge/bridge.db'), fixtureEnvironment='fixture-environment';
  const store=new Store(dbPath);
  // Each destination keeps one claimed job open. The owner's worker cap sets the worker's pool cap K (src/w1-pool.mjs).
  store.limits={...store.limits,workerMaxClaims:{dot:1000}};
  const destinations=['thread_a','thread_b','thread_fake','thread_epipe','thread_after_epipe','thread_fail','thread_after_failure',...scopedSynthetic.map(t=>t.id)];
  for(const [index,thread] of destinations.entries()) {
    const payload={schema_version:1,request_id:`req_fixture_${index}`,brief:'fixture',inputs:[],expected_output:'result',execution_scope:'read-only'};
    store.submit(payload,thread,fixtureEnvironment,'owner');store.claim(payload.request_id,'fixture','local-principal',1000,null,'dot');
  }
  store.db.close();
  const approvedSend=args=>{
    const approval=new Store(dbPath);
    try {createToolRegistry({store:approval}).grant('t3_thread_send','dot',{version:1,
      request_id:`req_fixture_${destinations.indexOf(args.threadId)}`,thread_id:args.threadId,
      environment_id:fixtureEnvironment,arguments:args},{for:'10m'});}
    finally {approval.db.close();}
    return rpc(secret,'t3_thread_send',args);
  };
  // t3_thread_list returns the compact shape, never the raw t3code payload
  const list=toolResult(await rpc(secret,'t3_thread_list',{status:'all'}));
  assert(JSON.stringify(list.threads.map(t=>t.id))==='["thread_b","thread_a"]'&&list.total===2&&list.shown===2&&list.truncated===false,'compact list: '+JSON.stringify(list));
  assert(!('args' in list)&&!('command' in list)&&!('limitRecovery' in list.threads[1]),'raw fields leaked: '+JSON.stringify(list));
  assert(JSON.stringify(list.projects)==='[{"id":"project_fake","title":null,"count":2}]','projects: '+JSON.stringify(list.projects));
  const before=sent.t3_thread_list, large=toolResult(await rpc(secret,'t3_thread_list',{status:'active'})), largeBytes=sent.t3_thread_list-before;
  assert(largeBytes<20000&&large.total===scopedSynthetic.length&&large.truncated===true&&large.shown===large.threads.length&&large.shown>=30,`synthetic large list ${largeBytes} bytes, ${large.shown} shown`);
  const read=toolResult(await rpc(secret,'t3_thread_read',{threadId:'thread_fake',turns:2,maxChars:50}));
  assert(read.command==='read','read command');
  assert(read.args.includes('--origin')&&read.args.includes('http://127.0.0.1:3773'),'origin not pinned');
  assert((await rpc(secret,'t3_thread_create',{prompt:'no unscoped creation'})).result.isError,'worker cannot create arbitrary threads');
  const unapproved=(await rpc(secret,'t3_thread_send',{threadId:'thread_fake',message:'x'})).result;
  assert(unapproved.isError&&unapproved.content[0].text.startsWith("tool_unavailable: To leave the owner's agent a message, use notify_owner."),'an unapproved send names the way that works: '+JSON.stringify(unapproved));
  const send=toolResult(await approvedSend({threadId:'thread_fake',mode:'queue',wakeSettled:true,provider:'claudeAgent',model:'claude-haiku-4-5',permission:'full-access',message:'hello send',idempotency_key:'approved'}));
  assert(send.command==='send'&&send.stdin==='hello send'&&send.args.includes('--wake-settled'),'send stdin wake');
  const partial=toolResult(await rpc(secret,'t3_thread_wait',{threadId:'thread_fake',timeoutMs:2500}));
  assert(partial.still_running===true&&partial.partial.thread.id==='thread_fake','wait partial');
  assert((await rpc(secret,'t3_thread_set',{threadId:'thread_fake',provider:'claudeAgent',model:'claude-haiku-4-5'})).result.isError,'set has no supported standing effect');
  const ownerNotices=async()=>(await readFile(join(home,'owner-notices'),'utf8')).trim().split('\n').map(JSON.parse);
  // One notify scenario: concurrent/sequential retries replay the first success.
  const notices=(await Promise.all([rpc(secret,'notify_owner',{text:'short alert'}),rpc(secret,'notify_owner',{text:'short alert'})])).map(toolResult);
  notices.push(toolResult(await rpc(secret,'notify_owner',{text:'short alert'})));
  assert(notices.every(result=>result.state==='handed_over'&&JSON.stringify(result)===JSON.stringify(notices[0])),'notify identical first result');
  const [first,...duplicates]=await ownerNotices();
  assert(duplicates.length===0&&first.stdin.startsWith(`Message from your agent "dot" (${notices[0].message_id}). `)&&first.stdin.includes('\n> short alert\n')&&first.args[first.args.indexOf('--if-busy')+1]==='queue','notify does not queue exactly once');
  const meta={'dot-bridge/idempotencyKey':'fixture-notice'};
  const keyed=toolResult(await rpc(secret,'notify_owner',{text:'keyed alert'},meta));
  const replay=toolResult(await rpc(secret,'notify_owner',{text:'keyed alert'},meta));
  const reused=await rpc(secret,'notify_owner',{text:'changed payload for same key'},meta);
  assert(reused.result.isError&&reused.result.content[0].text.includes('idempotency_key_reused'),'a key with another text is refused with the reason');
  assert(toolResult(await rpc(secret,'notify_owner',{text:'answer lost'})).state==='waiting','a send without an answer is never repeated');
  assert(toolResult(await rpc(secret,'notify_owner',{text:'for a settled thread'})).state==='waiting','a send that ended before the hand-over waits for the next try');
  assert(JSON.stringify(keyed)===JSON.stringify(replay)&&(await ownerNotices()).length===2,'notify key did not replay first result');
  for(const key of ['',null,123,'x'.repeat(257)]) {
    const invalid=await rpc(secret,'notify_owner',{text:'must not send'},{'dot-bridge/idempotencyKey':key});
    assert(invalid.result.isError,'invalid explicit notify key accepted');
  }
  assert((await ownerNotices()).length===2&&calls.length===0,'invalid key or ntfy fallback caused another effect');
  const failed=await approvedSend({threadId:'thread_fake',message:'force failure',idempotency_key:'existing-failure'});
  assert(failed.result.isError,'expected t3 failure');
  const epiped=await approvedSend({threadId:'thread_epipe',message:'x'.repeat(262144),idempotency_key:'existing-early-close'});
  assert(epiped.result.isError && epiped.result.content[0].text.includes('may have been accepted'),'early-close fixture not reached: '+JSON.stringify(epiped));
  assert(await readFile(join(home,'early-stdin-close'),'utf8')==='0','early-close child consumed stdin');
  assert(toolResult(await rpc(secret,'t3_thread_read',{threadId:'thread_after_epipe'})).thread.id==='thread_after_epipe','service did not survive child stdin closure');
  assert((await rpc(secret,'t3_thread_read',{threadId:'thread_fail'})).result.isError,'expected t3 read failure');
  assert(toolResult(await rpc(secret,'t3_thread_read',{threadId:'thread_after_failure'})).thread.id==='thread_after_failure','service did not survive child stdin closure');

  const tell=await run([process.execPath,'bin/dot-worker.mjs','tell','hello worker','--json']);
  assert(tell.code===0,tell.stderr);
  const msg=JSON.parse(tell.stdout);
  const pending=toolResult(await rpc(secret,'list_pending',{}));
  assert(pending.assignments.some(item=>item.kind==='message'&&item.request_id===msg.message_id),'message pending');
  const got=toolResult(await rpc(secret,'get',{request_id:msg.message_id}));
  assert(got.message.text==='hello worker','message get');
  const ack=toolResult(await rpc(secret,'ack_message',{message_id:msg.message_id}));
  assert(ack.message.status==='acknowledged','message ack');

  const audit=await run([process.execPath,'bin/dot-worker.mjs','audit','--json']);
  assert(audit.code===0,audit.stderr);
  const entries=JSON.parse(audit.stdout).entries;
  for(const tool of ['t3_thread_list','t3_thread_read','t3_thread_send','t3_thread_wait','notify_owner']) assert(entries.some(row=>row.tool===tool&&row.result_status==='success'),`missing audit ${tool}`);
  assert(entries.some(row=>row.tool==='t3_thread_send'&&row.result_status.startsWith('error:')),'missing failure audit');
  assert(entries.some(row=>row.tool==='t3_thread_send'&&row.text_sha256===createHash('sha256').update('hello send').digest('hex')&&row.text_preview===null),'missing send text digest audit');
  const listAudit=entries.find(row=>row.tool==='t3_thread_list'&&row.result_status==='success'&&row.args_summary.status==='all');
  assert(listAudit.t3_ids.threadIds.includes('thread_a')&&listAudit.t3_ids.threadIds.includes('thread_b'),'list thread ids missing');
  const activeAudit=entries.find(row=>row.tool==='t3_thread_list'&&row.result_status==='success'&&row.args_summary.status==='active');
  assert(activeAudit.t3_ids.threadIds.length===large.shown&&large.threads.every(t=>activeAudit.t3_ids.threadIds.includes(t.id)),'active list audit ids are not the shown threads');
  // response-byte accounting: per tool, the bytes the client received
  const db=new DatabaseSync(join(home,'.local/share/dot-bridge/bridge.db'),{readOnly:true});
  const rows=Object.fromEntries(db.prepare('SELECT tool,sum(count) count,sum(bytes) bytes FROM worker_calls GROUP BY tool').all().map(r=>[r.tool,r]));db.close();
  for(const [tool,bytes] of Object.entries(sent)) assert(rows[tool]?.bytes===bytes,`${tool} bytes ${rows[tool]?.bytes} != received ${bytes}`);
  assert(rows.t3_thread_list.count===2&&rows.t3_thread_read.count===4&&rows.t3_thread_send.count===4,'per-tool counts: '+JSON.stringify(rows));
  // t3_read_tools=off: list and read answer with a short stub, never run t3code, and are audited and logged as blocked.
  const limits=join(home,'.config','dot-bridge','limits.json');
  await writeFile(limits,JSON.stringify({t3_read_tools:'off'}),{mode:0o600});
  const invocations=async()=>(await readFile(join(home,'t3-invocations'),'utf8')).split('\n').filter(Boolean).length;
  const ranBefore=await invocations();
  for(const [tool,args] of [['t3_thread_list',{status:'all'}],['t3_thread_read',{threadId:'thread_fake'}]]) {
    const response=await rpc(secret,tool,args);
    assert(response.result.content[0].text.length<=130,`${tool} stub is ${response.result.content[0].text.length} bytes`);
    assert(toolResult(response).message==="To leave the owner's agent a message, use notify_owner. Listing and reading threads is off.",`${tool} stub text`);
  }
  assert(await invocations()===ranBefore,'t3code ran while t3_read_tools=off');
  const blocked=JSON.parse((await run([process.execPath,'bin/dot-worker.mjs','audit','--json'])).stdout).entries.filter(row=>row.result_status==='blocked: t3_read_tools=off');
  assert(JSON.stringify(blocked.map(row=>row.tool).sort())==='["t3_thread_list","t3_thread_read"]','blocked audit rows: '+JSON.stringify(blocked));
  const blockedLog=[...readLines(join(home,'.local/state/dot-bridge/requests.jsonl'))].filter(line=>line.includes('"t3_read_tool_blocked"'));
  assert(blockedLog.length===2,'blocked log lines: '+blockedLog.length);
  // The switch is reread per call: on again without a restart.
  await writeFile(limits,JSON.stringify({t3_read_tools:'on'}),{mode:0o600});
  assert(toolResult(await rpc(secret,'t3_thread_list',{status:'all'})).total===2,'list after t3_read_tools=on');
  console.log(`PASS t3_read_tools=off stub, audit and log; on again without restart`);
  console.log(`PASS T3 tools, compact list (${largeBytes} bytes for ${scopedSynthetic.length} granted of 512 synthetic threads), message queue, notify_owner, audit, response bytes per tool`);
} finally {
  if(child.exitCode===null&&child.signalCode===null) { child.kill('SIGTERM'); await new Promise(resolve=>child.once('exit',resolve)); }
  await new Promise(resolve=>ntfy.close(resolve));
  await rm(home,{recursive:true,force:true});
}
