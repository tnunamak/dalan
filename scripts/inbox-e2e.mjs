#!/usr/bin/env node
// `dot-worker inbox` against a real bridge in an isolated HOME: producer scope, --all, finished-unread until `get`, questions,
// expiry cancellations, bridge restart, and no 'consumed' events from the inbox's reads.
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { buildInbox, formatInbox, listedState } from '../src/inbox.mjs';
import { completionFacts } from '../src/build-test-summary.mjs';
import { readLines } from '../src/request-log.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';
import { startAdapter } from './acp-client.mjs';

// Deterministic state-machine fixture, before any disposable bridge is started.
{
  const at='2032-02-03T00:00:00.000Z', old='2032-01-03T00:00:00.000Z';
  const row=(request_id,fields={},finished_at=at)=>({
    request_id,status:'finished',inbox:{target_worker:'dot',brief:'fixture',finished_at,decision:null,...fields},
  });
  const states=[
    row('notice-only',{delivered_t3:true,consumed:false,held_wake:{kind:'notice',reason:'fixture held',since:at}}),
    row('consumed-only',{delivered_t3:false,consumed:true}),
    row('notice-and-consumed',{delivered_t3:true,consumed:true}),
    row('legacy-without-observations'),
    row('corrected-unread',{delivered_t3:false,consumed:false,superseded_by:'correction',held_wake:{kind:'notice',reason:'fixture held',since:at}}),
    row('already-decided',{delivered_t3:true,consumed:false,decision:'expired'}),
    row('consumed-and-decided',{delivered_t3:false,consumed:true,decision:'accepted'}),
    row('older-never-notified-decision',{delivered_t3:false,consumed:false,decision:'expired'},old),
    row('older-notice',{delivered_t3:true,consumed:false},old),
    {request_id:'unavailable-owner-state',error:'fixture unavailable'},
  ];
  const projected=buildInbox(states,'owner fixture',{cutoff:Date.parse(at)});
  assert.deepEqual(buildInbox(states.map(listedState),'owner fixture',{cutoff:Date.parse(at)}),projected,'a shortened row lists and counts the same');
  assert.deepEqual(listedState(states.find(x=>x.request_id==='consumed-and-decided')),{request_id:'consumed-and-decided',settled:true});
  const lookup=id=>projected.items.find(item=>item.request_id===id);
  assert.equal(lookup('notice-only')?.group,'finished_unread','transport notice is not a read');
  assert.deepEqual(lookup('notice-only').next,['dalan get notice-only']);
  assert.deepEqual(lookup('notice-only').wake_held,{kind:'notice',reason:'fixture held',detail:undefined,since:at});
  assert.equal(projected.items.filter(item=>item.request_id==='notice-only').length,1);
  for(const [id,group,notice_delivered,result_consumed] of [
    ['notice-only','finished_unread',true,false],
    ['consumed-only','undecided',false,true],
    ['notice-and-consumed','undecided',true,true],
    ['legacy-without-observations','finished_unread',null,null],
  ]) {
    const observed=lookup(id);
    assert.deepEqual({group:observed.group,notice_delivered:observed.notice_delivered,result_consumed:observed.result_consumed},
      {group,notice_delivered,result_consumed},id);
  }
  // Nobody was told of it, so the inbox is the only place that names it.
  assert.equal(lookup('corrected-unread')?.group,'finished_unread','a corrected result that nobody read stays listed');
  assert.equal(lookup('corrected-unread').superseded_by,'correction','and it names its correction');
  assert.equal(projected.items.length,5);
  assert.equal(lookup('already-decided'),undefined);
  assert.equal(lookup('consumed-and-decided'),undefined);
  assert.equal(projected.hidden_older,2,'existing never-notified/older results still count against the window');
  const withStream=buildInbox(states,'owner fixture',{
    cutoff:Date.parse(at),streamIds:new Set(['older-notice']),
  });
  assert.equal(lookup('older-notice'),undefined);
  assert.ok(withStream.items.some(item=>item.request_id==='older-notice'),'an old stream row is listed before the page is acknowledged');
  assert.equal(withStream.hidden_older,1,'the remaining old receipt still follows the age window');
  assert.equal(projected.delivered_t3,3,'legacy aggregate still includes old and decided transport-only rows');
  assert.deepEqual(projected.unknown,['unavailable-owner-state']);
  assert.match(formatInbox(projected),/notice-only .*notice delivered; result read not observed/);
  // T9: outside what the bridge still knows, the limit is stated, never "inbox empty".
  assert.match(formatInbox(projected),/1 receipt the bridge does not recognise, so its work is not listed: unavailable-owner-state/);
  const lost=buildInbox([{request_id:'gone-1',error:'not_owned'},{request_id:'gone-2',error:'not_owned'}],'owner fixture');
  assert.equal(lost.total,0);
  assert.match(formatInbox(lost),/^2 receipts the bridge does not recognise, so their work is not listed: gone-1, gone-2$/);
  assert.notEqual(formatInbox(lost),'inbox empty');
  const many=buildInbox(Array.from({length:7},(_,i)=>({request_id:`gone-${i}`,error:'not_owned'})),'owner fixture');
  assert.match(formatInbox(many),/7 receipts .*: gone-0, gone-1, gone-2, gone-3, gone-4 and 2 more$/);
  const parked={...lost,unknown:[],inbox_gaps:[{requestId:'gap-fixture',reason:'unavailable'}],
    inbox_parked_effects:[{requestId:'parked-fixture',state:'parked',kind:'notice',reason:'unknown'}],inbox_parked_more:3};
  assert.match(formatInbox(parked),/parked-fixture[^\n]*\nand 3 more parked$/);
  // A full page of damaged events can have no parked-effect rows at all.
  const damaged={...lost,unknown:[],inbox_gaps:Array.from({length:64},(_,i)=>({
    requestId:`gap-fixture-${i}`,reason:'unavailable'})),inbox_parked_more:1};
  const damagedText=formatInbox(damaged);
  assert.equal(damagedText.split('\n').filter(line=>line.startsWith('gap  ')).length,64);
  assert.match(damagedText,/gap-fixture-63[^\n]*\nand 1 more parked$/);
  for(const summary of ['Partially addressed','Partially resolved','Partially working','Partial results','Partial fixes','Partial/incomplete','Partial [2/3]','Partial implementation of the parser','PARTIAL done, tests are now green',
    'Partial implementation is now blocked on the remaining work','PARTIAL work was already incomplete',
    'Partial implementation is now only half complete','PARTIAL implementation is now blocked and the tests are now green'])
    assert.ok(completionFacts({report:{outcome:'completed',summary}}).partial,summary);
  for(const summary of ['Partial fix for refunds was already there','Partially completed orders can now be cancelled','Partial progress is now shown'])
    assert.equal(completionFacts({report:{outcome:'completed',summary}}).partial,null,summary);
}

const repo=resolve(new URL('..',import.meta.url).pathname);
// Exercise the no-scratch-directory case on every suite run, not just fresh CI hosts.
const fixtureParent=await mkdtemp(join(tmpdir(),'dalan-inbox-'));
const scratch=join(fixtureParent,'.tmp');
await mkdir(scratch,{recursive:true,mode:0o700});
const home=await mkdtemp(join(scratch,'home-'));
let port=null;
const producer='producer-thread-aaaa',other='producer-thread-bbbb';
const env={...process.env,HOME:home,DALAN_HOME:home, DALAN_LEGACY_PROFILE: '1',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_PORT:'0',DOT_DRAINED_INTERVAL_MS:'100',PATH:`${join(home,'bin')}:${process.env.PATH}`,NODE_ENV:'test',DALAN_T3CODE_BIN:join(home,'bin','t3code'),T3CODE_HOME:join(home,'.t3-unused')};
for(const k of ['CLAUDE_CODE_SESSION_ID','CODEX_THREAD_ID','DALAN_CONSUMER']) delete env[k];
// Submits name their consumer by flag; reads speak as nobody, so this file's own reads are not receipts.
const withConsumer=argv=>argv.includes('submit')&&!argv.includes('--consumer')?[...argv,'--consumer','owner-digest']:argv;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function run(argv,input,extra={}) { argv=withConsumer(argv); return new Promise(r=>{const child=spawn(argv[0],argv.slice(1),{cwd:repo,env:{...env,...extra},stdio:['pipe','pipe','pipe']});let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);child.on('close',code=>r({code,stdout,stderr}));child.stdin.end(input);}); }
function start(argv,extra={}) { const child=spawn(argv[0],argv.slice(1),{cwd:repo,env:{...env,...extra},stdio:['ignore','pipe','pipe']});let stdout='',stderr='',exited=false;child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);const done=new Promise(r=>child.on('close',code=>{exited=true;r({code,stdout,stderr});}));return {child,done,get exited(){return exited;}}; }
function adminSubmit(assignment,route='/submit') { return new Promise((resolve,reject)=>{const bytes=JSON.stringify({assignment,owner_token:'synthetic-owner-token-'.padEnd(64,'x'),delivery:'none'});const req=http.request({socketPath:join(home,'.local/share/dot-bridge/admin.sock'),path:route,method:'POST',headers:{'content-type':'application/json','content-length':Buffer.byteLength(bytes)}},res=>{let body='';res.on('data',b=>body+=b);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(body)}));});req.on('error',reject);req.end(bytes);}); }
// 30 s at most, counted from `from` when the awaited thing cannot come earlier.
async function waitFor(test,label,from=0) { for(const end=Math.max(Date.now(),from)+30000;Date.now()<end;await sleep(25)) if(await test()) return; throw new Error(`timed out waiting for ${label}`); }
const cli=(...a)=>run([process.execPath,'bin/dalan.mjs',...a]);
await mkdir(join(home,'.config','dot-bridge'),{recursive:true}); await mkdir(join(home,'bin'),{recursive:true});
await writeFile(join(home,'.config','dot-bridge','limits.json'),JSON.stringify({max_claimed_outer_assignments:10}),{mode:0o600});
await writeFile(join(home,'bin','t3code'),`#!/usr/bin/env node
console.log(JSON.stringify({ok:true,data:{}}));
`,{mode:0o755});
let service;
try {
  async function startService() {
    service=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']}); let ready=false,output='';
    service.stdout.on('data',b=>{output+=String(b);port=portFromListeningBanner(output);if(port)ready=true;}); service.stderr.on('data',b=>process.stderr.write(b));
    await waitFor(()=>ready,'service');
  }
  await startService();
  const serverNoInputs=await adminSubmit({schema_version:1,request_id:`req_${randomUUID()}`,brief:'missing inputs',expected_output:'x',execution_scope:'read-only'});
  assert.equal(serverNoInputs.status,400); assert.match(serverNoInputs.body.error,/inputs must be an array/);
  const serverNoId=await adminSubmit({schema_version:1,brief:'missing id',inputs:[],expected_output:'x',execution_scope:'read-only'});
  assert.equal(serverNoId.status,400); assert.match(serverNoId.body.error,/request_id is required/);
  // Both refusals stay typed (invalid_schema), and a preview answers them with a verdict instead of a 400.
  for(const r of [serverNoInputs,serverNoId]) { assert.equal(r.body.verdict,'reject'); assert.deepEqual(r.body.reasons.map(x=>x.code),['invalid_schema']); }
  const previewNoInputs=await adminSubmit({schema_version:1,request_id:`req_${randomUUID()}`,brief:'missing inputs',expected_output:'x',execution_scope:'read-only'},'/submit-preview');
  assert.equal(previewNoInputs.status,200); assert.equal(previewNoInputs.body.dry_run,true); assert.equal(previewNoInputs.body.verdict,'reject'); assert.deepEqual(previewNoInputs.body.reasons.map(x=>x.code),['invalid_schema']);
  const secret=(await readFile(join(home,'.config','dot-bridge','env'),'utf8')).match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  async function rpc(name,args) { const response=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args}})});const body=await response.json();assert(!body.result.isError,body.result.content[0].text);return JSON.parse(body.result.content[0].text); }
  async function submit(who=producer,brief='inbox test\nsecond line',extra={}) { const request_id=`req_${randomUUID()}`;const r=await run([process.execPath,'bin/dalan.mjs','submit','--deliver','none','--producer-thread',who,'--stdin','--json'],JSON.stringify({schema_version:1,request_id,brief,inputs:[],expected_output:'x',execution_scope:'read-only',...extra}));assert.equal(r.code,0,r.stderr);return request_id; }
  const claim=async request_id=>({request_id,claim_id:(await rpc('claim',{request_id,claimant:'inbox-test'})).claim_id});
  const finish=(item,outcome='completed')=>rpc('finish',{...item,outcome,summary:outcome==='blocked'?'reason: other, fixture blocked':'done',result:'done'});
  const json=r=>JSON.parse(r.stdout.trim());
  // At every step of this file: the short answer the inbox asks for lists exactly what the whole rows list.
  let shortened=0;
  const ownerStates=body=>new Promise((resolve,reject)=>{const req=http.request({socketPath:join(home,'.local/share/dot-bridge/admin.sock'),path:'/owner-states',method:'POST',headers:{'content-type':'application/json'}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>resolve(JSON.parse(b).states));});req.on('error',reject);req.end(JSON.stringify(body));});
  const sameList=async()=>{
    const dir=join(home,'.local/share/dot-bridge/receipts'), items=readdirSync(dir).filter(n=>n.endsWith('.json')).map(n=>JSON.parse(readFileSync(join(dir,n),'utf8'))).map(r=>({id:r.request_id,capability:r.token}));
    const whole=await ownerStates({items}), short=await ownerStates({items,list_only:true});
    assert.deepEqual(short.map(x=>x.request_id),whole.map(x=>x.request_id),'every job is answered');
    assert.deepEqual(buildInbox(short,'all'),buildInbox(whole,'all'));
    shortened+=short.filter(x=>x.settled).length;
  };
  const rawInbox=async(...a)=>{ const r=await cli('inbox','--json',...(a.length?a:['--producer',producer])); assert.equal(r.code,0,r.stderr); await sameList(); return json(r); };
  // Sections 0-9 are about unread work; results the owner read and has not decided yet are the 'undecided' group (section 10).
  const inbox=async(...a)=>{ const box=await rawInbox(...a); const items=box.items.filter(i=>i.group!=='undecided'); return {...box,items,total:items.length}; };
  // One view only: while a job expires, the two views that sameList compares can fall on both sides of the deadline.
  const expiryListed=async()=>json(await cli('inbox','--json','--producer',producer)).counts.cancelled_unread===1;
  const ids=(box,group)=>box.items.filter(i=>i.group===group).map(i=>i.request_id).sort();
  const consumed=()=>{ const db=new DatabaseSync(join(home,'.local/share/dot-bridge/bridge.db'),{readOnly:true}); try { return db.prepare("SELECT count(*) n FROM lifecycle_events WHERE type='consumed'").get().n; } finally { db.close(); } };

  // 0. Empty inbox; a fresh shell without a producer defaults to all receipts on this isolated host.
  const empty=await cli('inbox','--producer',producer); assert.equal(empty.code,0,empty.stderr); assert.match(empty.stdout.trim(),/^inbox empty(\n|$)/);
  assert.notEqual((await cli('inbox','--producer','bad id!')).code,0);
  for(const [body,reason] of [[{schema_version:1,request_id:`req_${randomUUID()}`,brief:'missing inputs',expected_output:'x',execution_scope:'read-only'},/inputs must be an array/],[{schema_version:1,brief:'missing id',inputs:[],expected_output:'x',execution_scope:'read-only'},/request_id is required/]]) {
    const bad=await run([process.execPath,'bin/dalan.mjs','submit','--deliver','none','--stdin','--json'],JSON.stringify(body));
    assert.notEqual(bad.code,0); assert.match(bad.stderr,reason);
  }
  const noProducer=await cli('inbox'); assert.equal(noProducer.code,0,noProducer.stderr); assert.match(noProducer.stdout.trim(),/^inbox empty(\n|$)/);
  // 1. Finished results of two producers; scope isolation and --all.
  const a=await claim(await submit()), b=await claim(await submit()), foreign=await claim(await submit(other));
  await finish(a); await finish(b,'blocked'); await finish(foreign);
  let box=await inbox();
  assert.deepEqual(ids(box,'finished_unread'),[a.request_id,b.request_id].sort());
  assert.equal(box.items.find(i=>i.request_id===b.request_id).status,'blocked');
  const item=box.items.find(i=>i.request_id===a.request_id);
  assert.equal(item.title,'inbox test'); assert.equal(item.worker,'dot'); assert.deepEqual(item.next,[`dalan get ${a.request_id}`]); assert.ok(item.finished_at);
  assert(!box.items.some(i=>i.request_id===foreign.request_id),'another producer leaked into the inbox');
  box=await inbox('--producer',other); assert.deepEqual(ids(box,'finished_unread'),[foreign.request_id]);
  box=await inbox('--all'); assert.deepEqual(ids(box,'finished_unread'),[a.request_id,b.request_id,foreign.request_id].sort());
  // The start-of-session window: the bridge names the requests that changed since a time, newest first, behind the operator key.
  { const key=(await readFile(join(home,'.config','dot-bridge','operator.key'),'utf8')).trim();
    const recent=since=>new Promise((resolve,reject)=>{const req=http.request({socketPath:join(home,'.local/share/dot-bridge/admin.sock'),path:'/owner-inbox/recent?since='+since,method:'GET',headers:{'x-operator-key':key}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(b)}));});req.on('error',reject);req.end();});
    const inWindow=await recent(Date.now()-3600000); assert.equal(inWindow.status,200);
    for(const id of [a.request_id,b.request_id,foreign.request_id]) assert.ok(inWindow.body.ids.includes(id),'a result finished in the window is named');
    assert.deepEqual((await recent(Date.now()+3600000)).body,{ids:[],more:false,more_questions:false},'nothing changed after a future time');
    // The owner stream route pages and acknowledges per installation: an unpaired installation, and a receipt for another one, are refused.
    const stream=(method,path,body)=>new Promise((resolve,reject)=>{const bytes=body?JSON.stringify(body):'';const req=http.request({socketPath:join(home,'.local/share/dot-bridge/admin.sock'),path,method,headers:{'x-operator-key':key,'content-type':'application/json','content-length':Buffer.byteLength(bytes)}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(b)}));});req.on('error',reject);req.end(bytes);});
    const pageReply=await stream('GET','/owner-inbox'); assert.equal(pageReply.status,200);
    assert.equal(pageReply.body.page.installation,'bridge-local'); assert.equal(pageReply.body.page.scope_generation,1);
    assert.ok((await stream('GET','/owner-inbox?installation=not-paired')).status>=400,'an installation that is not paired has no stream');
    const {position,through,limit,witness}=pageReply.body.page;
    const crossed=await stream('POST','/owner-inbox/ack',{receipt:{position,through,limit,witness,installation:'someone-else',scope_generation:1}});
    assert.ok(crossed.status>=400&&/w2_inbox_not_authorized/.test(JSON.stringify(crossed.body)),'a receipt made under another installation is refused'); }
  const freshShell=await cli('inbox','--json'); assert.equal(freshShell.code,0,freshShell.stderr); assert.deepEqual(ids(json(freshShell),'finished_unread'),[a.request_id,b.request_id,foreign.request_id].sort());
  const human=await cli('inbox','--producer',producer); assert.match(human.stdout,/finished_unread {2}req_/); assert.match(human.stdout,/2 items: 2 finished_unread, 0 question, 0 undecided, 0 cancelled_unread, 0 held_wake/);
  const jobStatus = await cli('status','--request',a.request_id,'--json');
  assert.equal(jobStatus.code,0,jobStatus.stderr);
  const jobTiming = json(jobStatus);
  assert.equal(jobTiming.request_id,a.request_id);
  assert.equal(jobTiming.status,'finished');
  const jobPeek = json(await cli('get',a.request_id,'--peek','--json'));
  assert.deepEqual(jobPeek.timing,jobTiming.timing);
  assert.equal(jobTiming.timing.ended_at,jobPeek.lifecycle_events.find(event=>event.type==='completed').at);
  assert.equal(consumed(),0,'inbox and status must not consume the result');
  // 2. A get consumes: the item leaves the inbox, the others stay.
  // These reads speak as a name that is not the job's reader, so each result still asks for a decision (section 10).
  const otherReader=id=>run([process.execPath,'bin/dalan.mjs','get',id,'--json'],undefined,{DALAN_CONSUMER:'t3:another-reader'});
  assert.equal((await otherReader(a.request_id)).code,0);
  box=await inbox(); assert.deepEqual(ids(box,'finished_unread'),[b.request_id]); assert.equal(consumed(),1);
  await otherReader(b.request_id); await otherReader(foreign.request_id);
  assert.equal((await inbox('--all')).total,0,'only undecided items remain');
  // 2b. The bridge, not a receipt file, stores the owner's inbox position; the stream route needs the operator key.
  { const db=new DatabaseSync(join(home,'.local/share/dot-bridge/bridge.db'),{readOnly:true});
    try { const rows=db.prepare('SELECT after_seq,request_id FROM w2_inbox_positions').all(); assert.equal(rows.length,1,'one owner position'); assert.ok(rows[0].after_seq>0); assert.equal(rows[0].request_id,null); } finally { db.close(); } }
  const noKey=await new Promise((resolve,reject)=>{const req=http.request({socketPath:join(home,'.local/share/dot-bridge/admin.sock'),path:'/owner-inbox',method:'GET'},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);req.end();});
  assert.ok(noKey>=400,'owner-inbox without the operator key must be refused');
  // 3. Start at the real owner-scoped lookup for an identified question or a legacy question note.
  const questionSteps=id=>[
    `dalan questions ${id} --json`,
    'If the question has a non-clarification purpose, it is human-only: take the required operator action yourself.',
    `Otherwise, answer the matching open question using its listed question_id: dalan answer ${id} QUESTION_ID "..." --json`,
    `Only for a legacy progress note, after the lookup shows no matching identified question: dalan note ${id} "..." --json`,
  ];
  // A question with an identified human purpose names its question and says only a human can answer it.
  const humanSteps=id=>[`dalan questions ${id} --json`,'A human must take the required operator action.'];
  const identified=await claim(await submit(producer,'identified question fixture'));
  const ask=(await rpc('list_tools',{})).tools.find(tool=>tool.name==='ask_question');
  assert.ok(ask?.schema_hash,'missing native question registration');
  const questionId='fixture-exact-question';
  await rpc('call_tool_write',{tool:ask.name,schema_hash:ask.schema_hash,idempotency_key:randomUUID(),
    arguments:{...identified,question_id:questionId,text:'Choose between the fixture options.',purpose:'human_decision'}});
  const beforeQuestionReads=consumed();
  box=await inbox(); assert.deepEqual(ids(box,'question'),[identified.request_id]);
  const identifiedItem=box.items[0]; assert.equal(identifiedItem.status,'waiting_on_answer');
  assert.deepEqual(identifiedItem.next,humanSteps(identified.request_id));
  // The item carries the exact stored question id for display; it never guesses one into a command line.
  assert.equal(identifiedItem.question_id,questionId,'inbox names the exact stored question ID');
  assert(!identifiedItem.next.some(step=>step.includes(questionId)),'inbox must not put a question ID into a command step');
  const identifiedPlain=await cli('inbox','--producer',producer);
  assert.equal(identifiedPlain.code,0,identifiedPlain.stderr);
  assert(identifiedPlain.stdout.includes(humanSteps(identified.request_id).join(' | ')));
  assert(!identifiedPlain.stdout.split('  -> ').slice(1).join('').includes(questionId),'the next steps never carry a question ID');
  assert(!((await rawInbox('--producer',other)).items.some(i=>i.request_id===identified.request_id)),'foreign inbox saw an identified question');
  const lookup=await cli('questions',identified.request_id,'--json');
  assert.equal(lookup.code,0,lookup.stderr);
  assert.equal(json(lookup).request_id,identified.request_id);
  assert.deepEqual(json(lookup).questions.map(row=>[row.question_id,row.purpose,row.answered_at,row.consumed_at]),
    [[questionId,'human_decision',null,null]]);
  assert.deepEqual(ids(await inbox(),'question'),[identified.request_id],'passive reads must not clear the question');
  assert.equal(consumed(),beforeQuestionReads,'passive reads must not consume a result');
  // Clear only this disposable job before the legacy and blocker cases.
  assert.equal((await cli('cancel',identified.request_id,'--json')).code,0);
  const q=await claim(await submit());
  const hostile='QUESTION: which\u001b]8;;https://evil.invalid\u0007click\u001b]8;;\u0007\u001b[31mred\u001b[0m\u009b2J\u0085\rspoof\nmore\u0007';
  await rpc('progress',{...q,note:hostile,blocker:true});
  box=await inbox(); assert.deepEqual(ids(box,'question'),[q.request_id]);
  const qi=box.items[0]; assert.equal(qi.status,'question'); assert.equal(qi.text,hostile.split('\n')[0]); assert.deepEqual(qi.next,questionSteps(q.request_id));
  const safePlain=await cli('inbox','--producer',producer); assert.equal(safePlain.code,0,safePlain.stderr); assert(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u.test(safePlain.stdout),`plain inbox has terminal controls: ${JSON.stringify(safePlain.stdout)}`); assert.match(safePlain.stdout,/\\u001b\]8;;https:\/\/evil\.invalid\\u0007/); assert.match(safePlain.stdout,/\\rspoof/);
  const logicalJson=await rawInbox('--producer',producer); assert.equal(logicalJson.items.find(i=>i.request_id===q.request_id).text,hostile.split('\n')[0],'JSON preserves logical worker text');
  const legacyLookup=await cli('questions',q.request_id,'--json'); assert.equal(legacyLookup.code,0,legacyLookup.stderr);
  assert.deepEqual(json(legacyLookup).questions,[]);
  assert.equal((await cli('note',q.request_id,'json please')).code,0);
  assert.equal((await inbox()).total,0,'answered question stayed in the inbox');
  await rpc('progress',{...q,note:'BLOCKED: need the schema',blocker:true});
  const blockerItem=(await inbox()).items[0]; assert.equal(blockerItem.status,'blocker');
  assert.deepEqual(blockerItem.next,[`dalan get ${q.request_id} --json`]);
  assert.equal(consumed(),beforeQuestionReads,'questions, legacy notes and blocker guidance do not consume a result');
  // 4. Expiry cancels a queued request; the owner sees the reason until it reads it. An owner cancel is not listed.
  // The deadline leaves room for a slow CLI submit on a busy host; the bridge refuses a deadline that passed before admission.
  const soon=new Date(Date.now()+12000).toISOString(), prepared=new Date(Date.now()-60000).toISOString();
  const expiring=await submit(producer,'expiring task',{prepared_at:prepared,valid_until:soon});
  const mine=await submit(); await cli('cancel',mine,'--json');
  await waitFor(expiryListed,'expiry cancellation to appear',Date.parse(soon));
  box=await inbox(); const ci=box.items.find(i=>i.group==='cancelled_unread');
  assert.equal(ci.request_id,expiring); assert.equal(ci.reason,'expired'); assert.equal(ci.expired,true); assert.equal(ci.failure_type,'expired'); assert.equal(ci.status,'cancelled'); assert(!box.items.some(i=>i.request_id===mine),'owner cancel was listed');
  // 5. Bridge restart between the submit and the inbox: nothing is lost, nothing is consumed.
  const r=await claim(await submit()); await finish(r);
  service.kill('SIGTERM'); await new Promise(res=>service.once('exit',res)); await startService();
  box=await inbox(); assert.deepEqual(ids(box,'finished_unread'),[r.request_id]); assert.deepEqual(ids(box,'cancelled_unread'),[expiring]); assert.deepEqual(ids(box,'question'),[q.request_id]);
  assert.equal(consumed(),3,'restart or inbox changed the consumed count');
  // 6. Reading the cancelled item clears it.
  await cli('get',expiring,'--consumer','owner-digest','--json'); box=await inbox(); assert.deepEqual(ids(box,'cancelled_unread'),[]);
  // 7. Window: an old unread result is not looked up and the inbox says so; --since all shows it; a bad --since fails.
  const writeDb=fn=>{ const db=new DatabaseSync(join(home,'.local/share/dot-bridge/bridge.db')); db.exec('PRAGMA busy_timeout=5000'); try { return fn(db); } finally { db.close(); } };
  const [oldA,oldB,oldC,fresh]=[await claim(await submit()),await claim(await submit()),await claim(await submit()),await claim(await submit())];
  for(const x of [oldA,oldB,oldC,fresh]) await finish(x);
  const ago=h=>new Date(Date.now()-h*3600000).toISOString();
  writeDb(db=>{ const up=db.prepare('UPDATE reports SET created_at=? WHERE request_id=?'); up.run(ago(100),oldA.request_id); up.run(ago(200),oldB.request_id); up.run(ago(300),oldC.request_id); });
  box=await inbox(); assert.deepEqual(ids(box,'finished_unread'),[r.request_id,fresh.request_id].sort()); assert.equal(box.older_unread_continuation.checked,false); assert.equal(box.delivered_t3,0);
  assert.match((await cli('inbox','--producer',producer)).stdout,/older unread results outside this window, and jobs that this Dalan does not know, were not checked and may exist; run .*--since all/);
  box=await inbox('--producer',producer,'--since','all'); assert.deepEqual(ids(box,'finished_unread'),[r.request_id,oldA.request_id,oldB.request_id,oldC.request_id,fresh.request_id].sort()); assert.equal(box.hidden_older,0);
  box=await inbox('--producer',producer,'--since','5d'); assert.deepEqual(ids(box,'finished_unread'),[r.request_id,oldA.request_id,fresh.request_id].sort());
  box=await inbox('--producer',producer,'--since',ago(250)); assert.deepEqual(ids(box,'finished_unread'),[r.request_id,oldA.request_id,oldB.request_id,fresh.request_id].sort());
  assert.notEqual((await cli('inbox','--producer',producer,'--since','soon')).code,0);
  // A job that waited for another one and was ended with it stays listed for its session, however old, until the session looks at everything.
  { const first=await claim(await submit()), waiting=`req_${randomUUID()}`;
    const held=await run([process.execPath,'bin/dalan.mjs','submit','--deliver','none','--producer-thread',producer,'--stdin','--json','--after',first.request_id],JSON.stringify({schema_version:1,request_id:waiting,brief:'waits',inputs:[],expected_output:'x',execution_scope:'read-only'}));
    assert.equal(held.code,0,held.stderr);
    writeDb(db=>db.prepare('UPDATE held_followups SET created_at=? WHERE request_id=?').run(ago(100),waiting));
    await finish(first,'blocked');
    await waitFor(()=>writeDb(db=>db.prepare('SELECT state FROM held_followups WHERE request_id=?').get(waiting).state==='cancelled'),'the end of the waiting job');
    const listed=(await inbox()).items.find(i=>i.request_id===waiting);
    assert.equal(listed?.group,'cancelled_unread'); assert.match(listed.reason,/predecessor_not_completed/);
    writeDb(db=>{ db.prepare("UPDATE held_followups SET reason='cancelled_by_owner' WHERE request_id=?").run(waiting); });
    await cli('get',first.request_id,'--consumer','owner-digest','--json');
  }
  // 8. A transport notice is displayed, but only observed consumption moves a result out of unread.
  const sentOne=await claim(await submit()), uncertainOne=await claim(await submit());
  await finish(sentOne); await finish(uncertainOne);
  writeDb(db=>{ db.prepare("UPDATE notifications SET kind='t3',state='delivered' WHERE request_id=?").run(sentOne.request_id); db.prepare("UPDATE notifications SET kind='t3',state='uncertain' WHERE request_id=?").run(uncertainOne.request_id); });
  const beforeNoticeInbox=consumed();
  box=await inbox('--producer',producer);
  assert.deepEqual(ids(box,'finished_unread'),[r.request_id,fresh.request_id,sentOne.request_id,uncertainOne.request_id].sort());
  assert.equal(box.delivered_t3,1);
  const sentItem=box.items.find(i=>i.request_id===sentOne.request_id);
  assert.equal(sentItem.notice_delivered,true);
  assert.equal(sentItem.result_consumed,false);
  assert.equal(box.items.filter(i=>i.request_id===sentOne.request_id).length,1);
  assert.equal(consumed(),beforeNoticeInbox,'passive notice display must not mark a result read');
  // 9. Bulk mark-read: guards, by id, by --before; writes consumed with via=inbox-mark-read and prints no result.
  for(const bad of [['--mark-read'],['--mark-read','--before','all'],['--mark-read','--before','yesterday'],['--mark-read',fresh.request_id,'--before','1h'],['--before','1h'],[fresh.request_id]]) assert.notEqual((await cli('inbox','--producer',producer,...bad)).code,0,bad.join(' '));
  assert.notEqual((await cli('inbox','--mark-read','--before','1h')).code,0,'mark-read without scope');
  const base=consumed();
  let m=await cli('inbox','--mark-read',oldA.request_id,'--json'); assert.equal(m.code,0,m.stderr); assert.equal(json(m).marked,1); assert(!m.stdout.includes('"result"'));
  m=await cli('inbox','--mark-read',oldA.request_id,'--json'); assert.equal(json(m).marked,0,'second mark counted');
  const via=()=>writeDb(db=>db.prepare("SELECT reason,count(*) n FROM lifecycle_events WHERE type='consumed' AND reason='inbox-mark-read'").get());
  assert.equal(via().n,1); assert.equal(consumed(),base+1);
  m=await cli('inbox','--producer',producer,'--mark-read','--before','72h'); assert.equal(m.code,0,m.stderr); assert.equal(m.stdout.trim(),'marked 2 read');
  box=await inbox('--producer',producer,'--since','all'); assert.deepEqual(ids(box,'finished_unread'),[r.request_id,fresh.request_id,sentOne.request_id,uncertainOne.request_id].sort());
  assert.equal(via().n,3);
  assert.equal(writeDb(db=>db.prepare("SELECT count(*) n FROM assignments WHERE request_id=? AND owner_read_at IS NOT NULL").get(fresh.request_id).n),0);
  // A cancelled-by-expiry row is marked through owner_read_at.
  const secondDue=Date.now()+12000;
  const exp2=await submit(producer,'expiring two',{prepared_at:new Date(Date.now()-60000).toISOString(),valid_until:new Date(secondDue).toISOString()});
  await waitFor(expiryListed,'second expiry',secondDue);
  assert.deepEqual(ids(await inbox(),'cancelled_unread'),[exp2]);
  m=await cli('inbox','--mark-read',exp2,'--json'); assert.equal(json(m).marked,1);
  assert.equal((await inbox()).counts.cancelled_unread,0);
  // 10. Read but undecided: the inbox asks for one word; decide (any word) removes it; the old accept alias does too.
  box=await rawInbox('--all','--since','all'); const und=box.items.filter(i=>i.group==='undecided');
  assert.ok(und.some(i=>i.request_id===a.request_id)&&und.some(i=>i.request_id===foreign.request_id),'read results are asked for a decision');
  assert.ok(und.every(i=>i.next.length===1&&i.next[0]===`dalan decide ${i.request_id} WORD  # WORD: accepted, applied, useful_no_change, useful_negative or not_useful`));
  const humanUndecided=(await cli('inbox','--all','--since','all')).stdout; assert.match(humanUndecided,new RegExp(`undecided {2}${a.request_id}.*dalan decide ${a.request_id} WORD  # WORD: accepted, applied, useful_no_change, useful_negative or not_useful`));
  assert.ok(humanUndecided.indexOf('finished_unread')<humanUndecided.indexOf('undecided  '),'undecided is listed after finished_unread');
  const consumedBefore=consumed();
  assert.equal((await cli('decide',a.request_id,'useful_no_change','--note','confirmed')).code,0);
  assert.equal((await cli('accept',foreign.request_id)).code,0);
  assert.equal(consumed(),consumedBefore,'deciding an already-read result adds no read');
  box=await rawInbox('--all','--since','all'); assert.ok(!box.items.some(i=>[a.request_id,foreign.request_id].includes(i.request_id)),'decided results leave the inbox');
  assert.equal((await cli('decide',a.request_id,'bogus')).code,1);
  // a decision on an unread result also records the read
  const fresh2=await claim(await submit()); await finish(fresh2); const before2=consumed();
  assert.equal((await cli('decide',fresh2.request_id,'useful_negative')).code,0); assert.equal(consumed(),before2+1);
  const tab=writeDb(db=>db.prepare('SELECT decision,actor,via FROM decisions WHERE request_id=? ORDER BY id').all(a.request_id).map(x=>({...x})));
  assert.deepEqual(tab,[{decision:'useful_no_change',actor:'owner',via:'cli'}]);
  // A terminal with no session name reads as owner-digest. That is this job's reader, so a completed read-only answer is
  // accepted by rule and the inbox does not ask about it.
  const owned=await claim(await submit()); await finish(owned);
  assert.equal((await cli('get',owned.request_id,'--consumer','owner-digest','--json')).code,0);
  box=await rawInbox('--all','--since','all'); assert.ok(!box.items.some(i=>i.request_id===owned.request_id),'a result its reader received is not asked about');
  // Synthetic receipts expose only recovery labels, never capability or body.
  const bodySecret='SYNTHETIC_BODY_SECRET_RECOVERY_1026', tokenSecret='SYNTHETIC_TOKEN_SECRET_RECOVERY_1026';
  const noLeak=r=>{ for(const secret of [bodySecret,tokenSecret]) assert(!(r.stdout+r.stderr).includes(secret),'submit leaked a synthetic secret'); };
  const recoverySubmit=(body,flags=[],extra={})=>run([process.execPath,'bin/dalan.mjs','submit','--deliver','none','--stdin',...flags],body,extra);
  const receiptDir=join(home,'.local/share/dot-bridge/receipts');
  await mkdir(receiptDir,{recursive:true,mode:0o700});
  const receiptTemplate={token:tokenSecret,delivery:'none',meta:{source:'agent'}};
  const wrongOwner=await claim(await submit(other,'foreign receipt for owner isolation'));
  await finish(wrongOwner);
  assert((await rawInbox('--producer',other)).items.some(x=>x.request_id===wrongOwner.request_id),'foreign receipt was not seeded');
  for(const bound of [producer,null]) {
    const id=`req_${randomUUID()}`, body={schema_version:1,request_id:id,brief:'recovery fixture '+bodySecret,inputs:[],expected_output:'x',execution_scope:'read-only'};
    const receiptFile=join(receiptDir,createHash('sha256').update(id).digest('hex')+'.json');
    const bodyBytes=JSON.stringify(body);
    const bytes=JSON.stringify({...receiptTemplate,request_id:id,body:bodyBytes,...(bound?{producer:bound}:{})})+'\n';
    await writeFile(receiptFile,bytes,{mode:0o600});
    const initial=await recoverySubmit(bodyBytes,['--json',...(bound?['--producer-thread',bound]:[])]);
    assert.equal(initial.code,0,initial.stderr);noLeak(initial);
    const first=json(initial);assert.equal(first.request_id,id);assert.equal(first.status,'queued');assert.equal(first.duplicate,false);
    assert.equal(first.recovery.producer,bound);assert.equal(first.recovery.get,'dalan get '+id);
    assert.equal(first.recovery.wake,'not_registered_by_this_submit');
    if(bound) assert.equal(first.recovery.inbox,'dalan inbox --producer '+bound);
    else { assert(!Object.hasOwn(first.recovery,'inbox'));assert.equal(first.recovery.binding,'missing'); }
    await finish(await claim(id));const beforeRead=consumed();
    const resumed=await run([process.execPath,'bin/dalan.mjs','inbox','--json'],undefined,{CODEX_THREAD_ID:other});
    assert.equal(resumed.code,0,resumed.stderr);assert(!json(resumed).items.some(x=>x.request_id===id));
    const producerRows=(await rawInbox('--producer',producer)).items;
    assert.equal(producerRows.some(x=>x.request_id===id),bound!==null);
    assert(!producerRows.some(x=>x.request_id===wrongOwner.request_id),'owner inbox included a genuine foreign receipt');
    assert((await rawInbox('--all')).items.some(x=>x.request_id===id));assert.equal(consumed(),beforeRead);
    const retry=await recoverySubmit(bodyBytes,['--json','--producer-thread',other]);
    assert.equal(retry.code,0,retry.stderr);noLeak(retry);assert.equal(json(retry).duplicate,true);
    assert.equal(json(retry).recovery.producer,bound);assert.equal(json(retry).recovery.binding,bound?'different':'missing');
    assert.equal(await readFile(receiptFile,'utf8'),bytes,'retry rewrote capability/binding');
    const human=await recoverySubmit(bodyBytes,['--producer-thread',other]);noLeak(human);
    assert.equal(human.code,0,human.stderr);assert.equal(json(human).duplicate,true);assert(!Object.hasOwn(json(human),'recovery'));
    const hints=human.stderr.trim().split('\n');assert.equal(hints.length,1);assert(hints[0].length<=800);
    // The hint names the CLI as this test runs it: node and the path of bin/dalan.mjs, which is not on PATH here.
    const cliRun=`node '${new URL('../bin/dalan.mjs',import.meta.url).pathname}'`;
    assert.equal(hints[0].split('. List your jobs')[0].split('. No wake is registered')[0],`Next: send your worker the job, then run: ${cliRun} wait ${id} (check it any time with: ${cliRun} get ${id})`);assert(!hints[0].includes('no waiter'));
    if(bound) assert(hints[0].includes('inbox --producer '+bound));else assert(!hints[0].includes('inbox --producer'));
    const conflict=await recoverySubmit(JSON.stringify({...body,brief:body.brief+' changed'}),['--json','--producer-thread',other]);
    assert.notEqual(conflict.code,0);noLeak(conflict);assert.equal(await readFile(receiptFile,'utf8'),bytes);
    const invalid=await recoverySubmit(bodyBytes,['--producer-thread',bodySecret+' invalid']);
    assert.notEqual(invalid.code,0);noLeak(invalid);
    await cli('get',id,'--consumer','owner-digest','--json');assert.equal(consumed(),beforeRead+1);
    await cli('get',id,'--consumer','owner-digest','--json');assert.equal(consumed(),beforeRead+1);
    assert.equal(writeDb(db=>db.prepare('SELECT owner_read_at FROM assignments WHERE request_id=?').get(id).owner_read_at),null);
    const waited=await recoverySubmit(bodyBytes,['--json','--wait','--producer-thread',other]);noLeak(waited);
    assert.equal(waited.code,0,waited.stderr);assert.equal(json(waited).status,'finished');
    assert(Object.hasOwn(json(waited),'report_summary'));assert(Array.isArray(json(waited).artifact_ids));
    assert.equal(json(waited).recovery.wake,'wait_returned');assert.equal(json(waited).recovery.producer,bound);
    assert.equal(await readFile(receiptFile,'utf8'),bytes);assert.equal(consumed(),beforeRead+1);
  }
  await cli('get',wrongOwner.request_id,'--consumer','owner-digest','--json');
  assert.equal((await cli('decide',wrongOwner.request_id,'useful_no_change')).code,0);

  // An admitted native task can lose its facade before a result exists.
  // Recovery reads the existing private requester state and uses the same owner authority.
  {
    const nativeId='dec_native_inbox_fixture';
    const nativeHome=join(home,'native-owner'),stateDir=join(nativeHome,'sessions');
    await mkdir(nativeHome);
    const nativeEnv={...env,DOT_ACP_SOCKET:join(home,'.local/share/dot-bridge/admin.sock'),
      DOT_ACP_SECRET_FILE:join(home,'.config/dot-bridge/acp-secret'),DOT_ACP_STATE_DIR:stateDir,DOT_ACP_WORKER:'dot'};
    const adapter=startAdapter(nativeEnv,nativeHome);
    try {
      assert.ok(await adapter.init());
      const session=(await adapter.newSession(nativeHome)).sessionId;
      const pending=adapter.prompt(session,`[dot-decision:${nativeId}]
Native recovery fixture`);
      pending.catch(()=>{});
      await waitFor(()=>adapter.rawText('agent_message_chunk').includes(nativeId),'native admission');
      adapter.kill('SIGKILL'); await adapter.exited;
      await finish(await claim(nativeId));

      const boundary=(...a)=>run([process.execPath,'bin/dalan.mjs',...a],undefined,nativeEnv);
      const nativeInbox=(...a)=>boundary('inbox','--json',...a);
      const before=consumed();
      const all=await nativeInbox('--all');
      assert.equal(all.code,0,all.stderr);
      assert.deepEqual(json(all).items.filter(i=>i.request_id===nativeId).map(i=>i.group),['finished_unread']);
      const owner=await nativeInbox('--producer',session);
      assert.equal(owner.code,0,owner.stderr);
      assert.deepEqual(ids(json(owner),'finished_unread'),[nativeId]);
      assert(!json(await nativeInbox('--producer',other)).items.some(i=>i.request_id===nativeId));
      const status=await boundary('status','--json');
      assert.equal(status.code,0,status.stderr);
      assert.equal(json(status).native_results_available,1);
      assert.equal(consumed(),before,'native recovery listing must be passive');

      const impostor=randomUUID();
      const bogus=join(stateDir,impostor+'.json');
      await writeFile(bogus,JSON.stringify({id:impostor,pending:{rid:foreign.request_id}}),{mode:0o600});
      const denied=await nativeInbox('--producer',impostor);
      assert.equal(denied.code,0,denied.stderr);
      assert.deepEqual(json(denied).items,[],'the bridge must reject a derived capability for ordinary work');

      const decided=await boundary('decide',nativeId,'useful_no_change');
      assert.equal(decided.code,0,decided.stderr);
      assert.equal(consumed(),before+1);
      assert(!json(await nativeInbox('--all')).items.some(i=>i.request_id===nativeId));
    } finally {
      if(adapter.child.exitCode===null&&adapter.child.signalCode===null) adapter.kill('SIGKILL');
      await adapter.exited;
    }
  }

  // An isolated second Unix socket serves one prompt page and withholds the next.
  // The passive inbox is allowed to show known unread work, but cannot mark it read.
  {
    const slowHome=join(home,'slow');
    const dir=join(slowHome,'.local/share/dot-bridge'), slowReceipts=join(dir,'receipts');
    await mkdir(slowReceipts,{recursive:true});
    const known='req_known_unread', hidden='req_slow_tail', foreignId='req_foreign_scope';
    const fixtures=Array.from({length:501},(_,i)=>({
      id:'req_filler_'+i,
      name:String(i).padStart(4,'0'), producer,
    }));
    fixtures.push({id:foreignId,name:'foreign',producer:other});
    for(const row of fixtures) await writeFile(join(slowReceipts,row.name+'.json'),
      JSON.stringify({request_id:row.id,token:'fixture-capability-'+row.id,producer:row.producer}));
    // Use the directory order the real receipt scan will see; it need not be alphabetical.
    const ownFiles=readdirSync(slowReceipts).filter(name=>name!=='foreign.json');
    assert.equal(ownFiles.length,501);
    for(const [name,id] of [[ownFiles[0],known],[ownFiles[500],hidden]]) {
      await writeFile(join(slowReceipts,name),JSON.stringify({request_id:id,token:'fixture-capability-'+id,producer}));
    }
    const seen=[];
    const delayed=new Set();
    const faux=http.createServer((req,res)=>{
      if(req.url!=='/owner-states'){seen.push(req.url);res.writeHead(404).end('{}');return;}
      let data='';
      req.on('data',chunk=>data+=chunk);
      req.on('end',()=>{
        const {items}=JSON.parse(data);
        for(const item of items) seen.push(item);
        if(items.some(item=>item.id===hidden)){
          const timer=setTimeout(()=>{delayed.delete(timer);res.writeHead(503).end('{"error":"fixture page withheld"}');},3800);
          delayed.add(timer);
          return;
        }
        const states=items.map(item=>item.id===known?{
          request_id:known,status:'finished',inbox:{target_worker:'dot',brief:'Readable fixture',finished_at:new Date().toISOString(),delivered_t3:true,consumed:false,decision:null},
        }:{request_id:item.id,status:'queued',inbox:{target_worker:'dot',brief:'Queued fixture'}});
        res.setHeader('Content-Type','application/json');res.end(JSON.stringify({states}));
      });
    });
    await new Promise((resolve,reject)=>{faux.once('error',reject);faux.listen(join(dir,'admin.sock'),resolve);});
    try {
      const extra={HOME:slowHome,DALAN_HOME:slowHome};
      const jsonRun=await run([process.execPath,'bin/dalan.mjs','inbox','--json','--producer',producer,'--since','all'],undefined,extra);
      assert.notEqual(jsonRun.code,0);
      assert.ok(jsonRun.stdout,'a slow page must not hide the readable result');
      const got=JSON.parse(jsonRun.stdout);
      assert.deepEqual(got.items.map(item=>item.request_id),[known]);
      assert.equal(got.items[0].group,'finished_unread');
      assert.equal(got.items[0].notice_delivered,true);
      assert.equal(got.items[0].result_consumed,false);
      assert.deepEqual(got.partial_read,{failed_pages:[2],unresolved_receipts:1});
      assert.equal(seen.length,501);
      assert.ok(seen.every(item=>item.id!==foreignId&&item.capability==='fixture-capability-'+item.id));
      assert.ok(seen.some(item=>item.id===hidden),'the independent second page was attempted');
    } finally {
      for(const timer of delayed) clearTimeout(timer);
      faux.closeAllConnections?.();
      await new Promise(resolve=>faux.close(resolve));
    }
  }
  assert.ok(shortened>0,'no settled job was ever left out of the short answer');
  console.log('PASS inbox: producer scope, --all, finished unread until get, question until answered, expiry reason, restart, no consumed events, window, notice separate from request read, mark-read');
} finally { if(service&&service.exitCode===null&&service.signalCode===null) { service.kill('SIGTERM'); await new Promise(r=>service.once('exit',r)); } await rm(fixtureParent,{recursive:true,force:true}); }
