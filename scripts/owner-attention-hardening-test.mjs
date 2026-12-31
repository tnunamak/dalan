import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {attentionStatus,bindOwnerAttention} from '../src/owner-attention.mjs';
import { migrateAgentMessages } from '../src/agent-messages.mjs';
import {loadRedeliveryLimits} from '../src/store.mjs';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {migrateW2Effects,createW2Effects} from '../src/w2-effects.mjs';
import {ownerAttention as realOwnerAttention,backfillAttentionReceipts} from '../src/owner-attention.mjs';
const ledgerFor=(db,clock)=>{
  migrateW2Effects(db);
  const effects=createW2Effects({db,clock,rootOf:id=>id,readyOf:()=>null,gates:{check:()=>null}});
  const transact=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}};
  return {effects,transact};
};
const ownerAttention=o=>{if(o.threadId)o.effects.bind({owner:'owner',kind:'attention',route:'t3:'+o.threadId,enabled:true,maxUnitCost:0});return realOwnerAttention({admit:id=>o.db.prepare('INSERT INTO agent_message_places(message_id,place) VALUES(?,?)').run(id,placeKey({client:'t3',thread:o.threadId})),where:id=>({state:o.db.prepare('SELECT state FROM agent_messages WHERE message_id=?').get(id).state==='delivered'?'handed_over':'waiting',reason:null}),...o});};
import {migrateAgentCalls,placeKey} from '../src/agent-calls.mjs';
import {DispatchDeadlines,migrateDispatchDeadlines} from '../src/dispatch-deadlines.mjs';

const memory=t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  migrateAgentCalls(db,0);
  return db;
};
const log=()=>{};
const sanitize=(title,message)=>({title,message});
const notice=t=>{const db=memory(t);return {db,log,sanitize,stamp:()=>new Date().toISOString(),...ledgerFor(db,(()=>{let n=Date.UTC(2026,11,1);return ()=>n+=1000;})())};};

test('a definite non-send retries once when the approved route comes up, not on concurrent duplicate calls',async t=>{
  const fixture=notice(t);
  let sends=0;
  const send=async()=>{sends++;return {state:'accepted'};};
  const noRoute=ownerAttention({...fixture,threadId:null,send});
  assert.equal(await noRoute.alert('Notice','synthetic','same'),false);
  const nowRouted=ownerAttention({...fixture,threadId:'fixture-approved',send});
  await Promise.all([nowRouted.alert('Notice','synthetic','same'),nowRouted.alert('Notice','synthetic','same')]);
  assert.equal(await nowRouted.alert('Notice','synthetic','same'),true);
  assert.equal(sends,1);
});

test('unknown and off receipts never count as delivery; unresolved alert remains visible after a good send',async t=>{
  const fixture=notice(t);
  let answer={},sends=0;
  const send=async()=>{sends++;return answer;};
  const attention=ownerAttention({...fixture,threadId:'fixture-approved',send});
  assert.equal(await attention.alert('Notice','unknown','unknown'),false);
  assert.equal(await attention.alert('Notice','unknown','unknown'),false);
  assert.equal(sends,1);
  answer={off:true};
  assert.equal(await attention.alert('Notice','off','off'),false);
  answer={written:true};
  assert.equal(await attention.alert('Notice','good','good'),true);
  assert.equal(attentionStatus(fixture.db,'fixture-approved').state,'unresolved');
  assert.equal(await attention.alert('Notice','off','off'),true);
  assert.equal(await attention.alert('Notice','unknown','unknown'),false);
});

test('a noisy wake cannot open a pickup deadline without verified free capacity',t=>{
  const db=memory(t);
  migrateDispatchDeadlines(db);
  const deadlines=new DispatchDeadlines(db);
  const wake={worker:'fixture',jobs:[{request_id:'synthetic'}],wakeId:'one',at:'2026-12-01T00:00:00Z',bound:20};
  deadlines.wake({...wake,capacity:{state:'unknown',free_lanes:8}});
  assert.equal(db.prepare('SELECT count(*) n FROM pickup_deadlines').get().n,0);
  deadlines.wake({...wake,capacity:{state:'known',free_lanes:0}});
  assert.equal(db.prepare('SELECT count(*) n FROM pickup_deadlines').get().n,0);
  deadlines.wake({...wake,capacity:{state:'known',free_lanes:1}});
  assert.equal(db.prepare('SELECT count(*) n FROM pickup_deadlines').get().n,1);
});

test('a send cut off before its result was written shows as unresolved and is not sent again',async t=>{
  const fixture=notice(t);
  let sends=0;
  const send=async()=>{sends++;return {accepted:true};};
  const key='attention:receipt:'+createHash('sha256').update('crashed').digest('hex');
  fixture.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)').run(key,JSON.stringify({condition:'crashed',state:'logged',at:'2026-12-01T00:00:00Z',reason:null}));
  backfillAttentionReceipts(fixture.db);
  const attention=ownerAttention({...fixture,threadId:'fixture-approved',send});
  assert.equal(await attention.alert('Notice','synthetic','crashed'),false);
  assert.equal(sends,0);
  const status=attentionStatus(fixture.db,'fixture-approved');
  assert.equal(status.state,'unresolved');
  assert.equal(status.reason,'send_unconfirmed');
});

const liveRoute='fixture-current-route';
const counterStamp=()=>{let n=0;return ()=>new Date(Date.UTC(2026,11,1,0,0,n++)).toISOString();};

test('recovery guidance distinguishes all five attention states without reading a remote channel',async t=>{
  const fixtures={...notice(t),stamp:counterStamp()};
  let calls=0;
  let answer;
  const send=async()=>{calls++;return answer;};
  const current=ownerAttention({...fixtures,threadId:liveRoute,send});
  const off=ownerAttention({...fixtures,threadId:liveRoute,available:()=>false,send});
  assert.deepEqual(ownerAttention({...fixtures,threadId:null,send}).status().recovery,
    {state:'no_route',next_step:'read_queue'});
  assert.deepEqual(off.status().recovery,{state:'inactive_route',next_step:'read_queue'});
  assert.deepEqual(current.status().recovery,{state:'unknown',next_step:'read_queue'});
  assert.equal(calls,0);
  answer={state:'queued'};
  assert.equal(await current.alert('Notice','synthetic','queued'),true);
  assert.deepEqual(current.status().recovery,{state:'reader_unverified',next_step:'read_queue'});
  answer={state:'refused'};
  assert.equal(await current.alert('Notice','synthetic','refused'),false);
  assert.deepEqual(current.status().recovery,{state:'definite_non_send',next_step:'read_queue'});
  answer={};
  assert.equal(await current.alert('Notice','synthetic','unconfirmed'),false);
  answer={state:'written'};
  assert.equal(await current.alert('Notice','synthetic','written-after-uncertainty'),true);
  assert.equal(calls,4);
  assert.deepEqual(current.status().recovery,
    {state:'ambiguous_send',next_step:'reconcile_send',reference:'unconfirmed'});
  const {at,...unconfirmed}=current.status().items[1];
  assert.ok(at);
  assert.deepEqual(unconfirmed,{condition:'unconfirmed',state:'unresolved',reason:'send_unconfirmed'});
  assert.equal(calls,4,'status did not make an additional send');
});

test('older, historically unbound and unavailable receipts cannot advise reconciliation or current acknowledgment',async t=>{
  const fixture={...notice(t),stamp:counterStamp()};
  const old=ownerAttention({...fixture,threadId:'fixture-older-route',send:async()=>({written:true})});
  await old.alert('Notice','synthetic','older-accepted');
  assert.deepEqual(attentionStatus(fixture.db,liveRoute).recovery,{state:'unknown',next_step:'read_queue'});
  const logged={condition:'older-unbound',state:'logged',at:'2026-12-01T00:01:00.000Z',reason:null};
  const insert=fixture.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)');
  insert.run('attention:receipt:'+createHash('sha256').update(logged.condition).digest('hex'),JSON.stringify(logged));
  backfillAttentionReceipts(fixture.db);
  const before=fixture.db.prepare('SELECT effect_key,state FROM w2_effects ORDER BY effect_key').all();
  fixture.effects.bind({owner:'owner',kind:'attention',route:'t3:'+liveRoute,enabled:true,maxUnitCost:0});
  fixture.db.exec('PRAGMA query_only=ON');
  const fail=()=>assert.fail('status must not contact transport, enqueue, or log');
  const current=ownerAttention({...fixture,threadId:liveRoute,log:fail,send:fail,ledger:{send:fail}});
  const status=current.status();
  assert.deepEqual(status.recovery,{state:'unknown',next_step:'read_queue'});
  assert.deepEqual(status.items[0],{condition:'older-unbound',state:'unresolved',at:logged.at,reason:'send_unconfirmed'},'a legacy logged receipt reads as an unconfirmed send');
  assert.deepEqual(fixture.db.prepare('SELECT effect_key,state FROM w2_effects ORDER BY effect_key').all(),before);
  assert.deepEqual(attentionStatus(undefined,liveRoute).recovery,{state:'unknown',next_step:'read_queue'});
});

test('a pending receipt on the current route exposes only an already-visible local reference',async t=>{
  const fixture={...notice(t),stamp:counterStamp()};
  let settle;
  const owner=ownerAttention({...fixture,threadId:liveRoute,send:()=>new Promise(resolve=>{settle=resolve;})});
  const pending=owner.alert('Notice','synthetic','local:pending-session');
  const status=owner.status();
  assert.deepEqual(status.recovery,{state:'ambiguous_send',next_step:'reconcile_send',reference:'local:pending-session'});
  assert.equal(status.items[0].condition,status.recovery.reference);
  assert.equal(Object.hasOwn(status.items[0],'route_binding'),false);
  assert.equal(JSON.stringify(status).includes(liveRoute),false);
  settle({state:'written'});
  await pending;
  assert.deepEqual(owner.status().recovery,{state:'reader_unverified',next_step:'read_queue'});
});

test('local attention emits only a closed class; the explicitly addressed owner send keeps its content',async t=>{
  const fixture=notice(t),entries=[],messages=[];
  const sentinel='synthetic private prose for this fixture';
  bindOwnerAttention(fixture.db,fixture.effects,'fixture-approved');
  fixture.db.exec('CREATE TABLE messages(message_id TEXT)');migrateAgentMessages(fixture.db);
  const configured=ownerAttention({...fixture,threadId:'fixture-approved',log:entry=>entries.push(entry),
    send:async({message})=>{messages.push(message);return {state:'accepted'};}});
  assert.equal(await configured.alert('synthetic title','uncertain_delivery: '+sentinel,'fixture-notice'),true);
  assert.deepEqual(entries,[{kind:'alert',alert_class:'uncertain_delivery'}]);
  assert.equal(messages[0],'synthetic title\nuncertain_delivery: '+sentinel);
  assert.equal((await configured.notify('dot',sentinel,'fixture-owner-note')).state,'handed_over');
  assert.equal(messages.length,2);assert.match(messages[1],new RegExp(`^Message from your agent "dot" .*\\n\\n> ${sentinel}\\n`));
  assert.deepEqual(entries,[{kind:'alert',alert_class:'uncertain_delivery'}]);
});

test('MCP diagnostics report a fixed class rather than tool error text or a path',async()=>{
  const {EventEmitter}=await import('node:events');
  const {beginMcpOutcome,recordMcpResponse}=await import('../src/mcp-outcome.mjs');
  const res=Object.assign(new EventEmitter(),{statusCode:200,headersSent:true}), logs=[];
  const trace=beginMcpOutcome({method:'POST',headers:{}},res,e=>logs.push(e),new Set(['read_file']),false);
  trace.identify({method:'tools/call',params:{name:'read_file',arguments:{request_id:'fixture-request',path:'synthetic-private/path'}}});
  recordMcpResponse(res,{jsonrpc:'2.0',result:{isError:true,content:[{type:'text',text:'file not found: synthetic-private/path'}]}},220);
  res.emit('finish');
  assert.equal(logs.at(-1).tool_error_class,'file_not_found');
  assert.doesNotMatch(JSON.stringify(logs),/synthetic-private/);
});

test('submit telemetry keeps only closed labels and numeric size telemetry',async()=>{
  const {submissionLogLabels,logReasonCodes,logSubmissionBytes,t3AuditFailure}=await import('../src/diagnostic-events.mjs');
  const prose='synthetic private metadata fixture';
  const unknown=submissionLogLabels({assignment:{request_id:prose},meta:{source:{nested:prose},task_kind:prose,objective_key:prose,revision:prose}});
  assert.equal(unknown.request_id,null);
  assert.equal(unknown.source,null);
  assert.equal(unknown.task_kind,null);
  assert.match(unknown.objective_key_sha256,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(unknown),/synthetic private/);
  const known=submissionLogLabels({assignment:{request_id:'fixture-request'},meta:{source:'agent',task_kind:'review'}});
  assert.equal(known.request_id,'fixture-request');
  assert.equal(known.source,'agent');
  assert.equal(known.task_kind,'review');
  assert.deepEqual(logReasonCodes([{code:'sensitive_path_hard',message:prose},{code:prose}]),['sensitive_path_hard','refused']);
  assert.deepEqual(logSubmissionBytes({brief:12,after_expansion:{brief:20,other:prose},over_by:{instructions:3,other:prose}}),
    {brief:12,after_expansion:{brief:20},over_by:{instructions:3}});
  assert.equal(t3AuditFailure({code:'THREAD_NOT_FOUND',message:prose}),'error: THREAD_NOT_FOUND');
  assert.equal(t3AuditFailure({code:prose,message:prose}),'error: unavailable');
});

test('startup held-job diagnostic projects a closed shape instead of copying an exception',async()=>{
  const {readFileSync}=await import('node:fs');
  const helpers=await import('../src/diagnostic-events.mjs');
  // Observe only the actual server log statement with a fake sink. No server is started.
  const source=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const first=source.indexOf('for(const item of bootRevokedHeld) log('),last=source.indexOf('\nif(bootRevokedHeld.length)',first);
  assert.ok(first>=0&&last>first);
  const emitted=[];
  new Function('bootRevokedHeld','log','startupHeldLogEvent',source.slice(first,last))([
    {request_id:'fixture-job',worker:'fixture-worker',status:'claimed',error:'synthetic private explanation',extra:'synthetic arbitrary field'},
    {request_id:null,worker:null,error:'synthetic scan exception',status:'synthetic-open-status'},
  ],entry=>emitted.push(entry),helpers.startupHeldLogEvent);
  assert.deepEqual(emitted,[
    {kind:'worker_authority_revoked_held',request_id:'fixture-job',worker:'fixture-worker',status:'claimed',error_class:'settlement_unavailable'},
    {kind:'worker_authority_revoked_held',request_id:null,worker:null,status:null,error_class:'scan_unavailable'},
  ]);
});

const pause=()=>{let resolve;const done=new Promise(r=>{resolve=r;});return {done,resolve};};

test('owner attention returns uncertain when a late positive cannot change the durable effect',async t=>{
  const fixture=notice(t), entered=pause(), release=pause();
  let sends=0;
  const attention=ownerAttention({...fixture,threadId:'fixture-approved',send:async()=>{
    sends++; entered.resolve(); await release.done; return {state:'accepted'};
  }});
  const pending=attention.alertResult('Notice','synthetic body','late-attention');
  await entered.done;
  const {effect_key:key}=fixture.db.prepare("SELECT effect_key FROM w2_effects WHERE state='sending'").get();
  assert.equal(fixture.effects.transition(key,'sending','uncertain','fixture-recovery'),true);
  release.resolve();
  assert.deepEqual(await pending,{ok:false,disposition:'uncertain'});
  assert.equal(fixture.effects.get(key).state,'uncertain');
  assert.equal(await attention.alert('Notice','synthetic body','late-attention'),false);
  assert.equal(sends,1);
});

test('the original notify callback cannot settle a successor reservation with the same clock',async t=>{
  const fs=await import('node:fs'), os=await import('node:os'), path=await import('node:path');
  const {NotifyLedger}=await import('../src/notify-ledger.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'notify-attempt-fixture-'));
  const file=path.join(dir,'notify.db');
  fs.closeSync(fs.openSync(file,'wx',0o600));
  const legacy=new DatabaseSync(file);
  const legacyKey=createHash('sha256').update(JSON.stringify(['fixture-worker','caller','old-key'])).digest('hex');
  legacy.exec("CREATE TABLE sent(key_sha256 TEXT PRIMARY KEY,result_json TEXT,state TEXT NOT NULL DEFAULT 'delivered',sent_at INTEGER NOT NULL,reconcile_evidence TEXT) WITHOUT ROWID");
  legacy.prepare("INSERT INTO sent VALUES(?,'{}','pending',7,NULL)").run(legacyKey);
  legacy.close();
  const original=new NotifyLedger(file), other=new NotifyLedger(file);
  t.after(()=>{original.close();other.close();fs.rmSync(dir,{recursive:true,force:true});});
  t.mock.method(Date,'now',()=>12345);
  assert.deepEqual(original.pending(),[{key_sha256:legacyKey,reserved_at:7}]);
  other.reconcile({key_sha256:legacyKey,outcome:'sent',evidence:'synthetic legacy fixture observation'});
  assert.deepEqual(await original.send('fixture-worker','synthetic','old-key',()=>assert.fail('must replay the migrated result')),{notified:true});
  const entered=pause(), release=pause(), enteredNext=pause(), releaseNext=pause();
  let hash;
  const first=original.send('fixture-worker','synthetic','same-key',async key=>{
    hash=key;entered.resolve();await release.done;return true;
  });
  await entered.done;
  const durable=other.pending()[0];
  assert.equal(durable.key_sha256,hash);
  other.reconcile({key_sha256:hash,outcome:'unsent',evidence:'synthetic fixture observation'});
  const successor=other.send('fixture-worker','synthetic','same-key',async key=>{
    assert.equal(key,hash);enteredNext.resolve();await releaseNext.done;return true;
  });
  await enteredNext.done;
  release.resolve();
  try {
    await assert.rejects(first,{code:'notification_attempt_conflict',notifyOutcome:'uncertain'});
    assert.deepEqual(other.pending(),[durable],'the late result must not settle the successor');
  } finally { releaseNext.resolve(); await successor.catch(()=>{}); }
  assert.deepEqual(await successor,{notified:true});
  assert.deepEqual(await original.send('fixture-worker','synthetic','same-key',()=>assert.fail('must replay durable result')),{notified:true});
});

test('the owner thread can be any T3 thread, also one that a program started, and gets the alert',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dalan-owner-thread-')),file=join(dir,'limits.json');t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const load=owner_thread_id=>{writeFileSync(file,JSON.stringify({owner_thread_id}),{mode:0o600});return loadRedeliveryLimits(file).ownerThreadId;};
  for(const bad of ['',' x','a b','a/b','-x',':x','a\nb','x'.repeat(1025),7])assert.throws(()=>load(bad),/invalid owner_thread_id/);
  for(const id of ['a','00000000-0000-4000-8000-000000000001','mcp:launch:0f0f','thread:delegated-task:command%3Amcp%3A1:ordinal.1']) {
    const fixture=notice(t),sent=[],threadId=load(id);assert.equal(threadId,id);
    bindOwnerAttention(fixture.db,fixture.effects,threadId);
    const attention=realOwnerAttention({...fixture,threadId,send:async message=>{sent.push(message.threadId);return {accepted:true,state:'accepted'};}});
    assert.equal(await attention.alert('Notice','synthetic','alert:attention:backup_unproved:2026-12-01T00:00:00.000Z'),true);
    assert.deepEqual(sent,[id]);assert.equal(attentionStatus(fixture.db,threadId).state,'accepted');
  }
});

test('same-kind owner alerts collect on the durable route, drop a settled member and count a grouped send once',async t=>{
  const db=memory(t);let now=Date.UTC(2026,11,1), sent=[];
  const fixture={db,log,sanitize,stamp:()=>new Date(now).toISOString(),...ledgerFor(db,()=>now),threadId:'fixture-approved',send:async({message})=>{sent.push(message);return {accepted:true};}};
  let attention=ownerAttention(fixture);
  const raise=(id,kind='delivery_blocks_job')=>attention.alertResult('Dalan attention',`${kind}: job ${id}`,`alert:${kind}:${id}`,{groupKind:kind,routine:true});
  attention.beginGroupPass();
  for(let n=0;n<10;n++) await raise(`job${n}`);
  await raise('other','worker_silent');
  assert.equal(sent.length,2,'first of each kind at once');
  now+=10*60_000;
  attention=ownerAttention(fixture); // same durable DB, new process-local pass
  attention.beginGroupPass();
  for(let n=1;n<9;n++) await raise(`job${n}`); // job9 settled
  await attention.flushGroups();
  assert.equal(sent.length,3);
  for(let n=1;n<9;n++)assert.match(sent[2],new RegExp(`job${n}\\b`));
  assert.doesNotMatch(sent[2],/job9\b/);
  assert.equal((await raise('job1')).ok,true,'member receipt follows accepted group');
  assert.equal(db.prepare("SELECT count(*) n FROM w2_effects WHERE state='host_accepted'").get().n,3);
});

test('an alert about one job is not collected, so the limit for that job still holds',async t=>{
  const db=memory(t);const now=Date.UTC(2026,11,1),sent=[];
  const a=ownerAttention({db,log,sanitize,stamp:()=>new Date(now).toISOString(),...ledgerFor(db,()=>now),threadId:'fixture-approved',send:async({message})=>{sent.push(message);return {accepted:true};}});
  a.beginGroupPass();
  const raise=n=>a.alertResult('Dalan attention',`fault ${n}`,`alert:fault:${n}`,{groupKind:'fault',requestId:'one-job'});
  assert.equal((await raise(1)).ok,true);assert.equal((await raise(2)).ok,true);
  assert.match((await raise(3)).disposition,/attention_cap_chain/);assert.equal(sent.length,2);
});

test('a sent group answers for its members for thirty days, then its records go; one of unknown outcome stays',async t=>{
  for(const lost of [false,true]) {
    const db=memory(t);let now=Date.UTC(2026,11,1),calls=0;
    const a=ownerAttention({db,log,sanitize,stamp:()=>new Date(now).toISOString(),...ledgerFor(db,()=>now),threadId:'fixture-approved',send:async()=>{if(++calls===2&&lost)throw new Error('lost reply');return {accepted:true};}});
    const pass=async ids=>{a.beginGroupPass();for(const id of ids)await a.alertResult('Dalan attention',`worker_silent: ${id}`,`alert:worker_silent:${id}`,{groupKind:'worker_silent'});await a.flushGroups();};
    const records=()=>db.prepare("SELECT count(*) n FROM bridge_state WHERE key GLOB 'attention:group-window:*' OR key GLOB 'attention:group-index:*'").get().n;
    await pass(['first','second']);now+=10*60_000;await pass(['first','second']);assert.equal(calls,2);
    now+=29*24*60*60_000;await pass(['first','second']);assert.equal(calls,2,'still one alert after 29 days');
    now+=2*24*60*60_000;await pass([]);assert.equal(records(),lost?2:0);
  }
});

test('unknown grouped send is not sent again after a new process and repeated member',async t=>{
  const db=memory(t);let now=Date.UTC(2026,11,1),calls=0;
  const options={db,log,sanitize,stamp:()=>new Date(now).toISOString(),...ledgerFor(db,()=>now),threadId:'fixture-approved',send:async()=>{if(++calls===2)throw new Error('lost reply');return {accepted:true};}};
  let a=ownerAttention(options);const raise=id=>a.alertResult('Dalan attention',`worker_silent: ${id}`,`alert:worker_silent:${id}`,{groupKind:'worker_silent'});
  a.beginGroupPass();await raise('first');await raise('second');now+=10*60_000;a.beginGroupPass();await raise('second');await a.flushGroups();
  assert.equal(calls,2);
  a=ownerAttention(options);now+=10*60_000;a.beginGroupPass();assert.equal((await raise('second')).disposition,'uncertain');await a.flushGroups();assert.equal(calls,2);
  assert.ok(a.status().items.some(x=>x.state==='unresolved'&&x.condition.startsWith('alert:group:')));
});

test('a grouped routine page respects the daily ceiling and keeps members held',async t=>{
  const db=memory(t);let now=Date.UTC(2026,11,1),calls=0;
  const a=ownerAttention({db,log,sanitize,stamp:()=>new Date(now).toISOString(),...ledgerFor(db,()=>now),threadId:'fixture-approved',send:async()=>{calls++;return {accepted:true};}});
  for(let i=0;i<39;i++)await a.alert('Attention','prior',`routine-${i}`,{routine:true});
  const raise=id=>a.alertResult('Dalan attention',`worker_unread_message: ${id}`,`alert:worker_unread_message:${id}`,{groupKind:'worker_unread_message',routine:true});
  a.beginGroupPass();await raise('first');await raise('second');await raise('second');assert.equal(calls,40);
  now+=10*60_000;a.beginGroupPass();await raise('second');await a.flushGroups();assert.equal(calls,40);
  assert.ok(a.status().grouped.some(x=>x.condition==='alert:worker_unread_message:second'&&x.state==='suppressed'));
});

test('ten independent owner occurrences yield one immediate and one nine-member page; over 20 names are bounded',async t=>{
  const db=memory(t);let now=Date.UTC(2026,11,1),sent=[];
  const a=ownerAttention({db,log,sanitize,stamp:()=>new Date(now).toISOString(),...ledgerFor(db,()=>now),threadId:'fixture-approved',send:async({message})=>{sent.push(message);return {accepted:true};}});
  const raise=(kind,i)=>a.alertResult('Dalan attention',`${kind}: job-${i}`,`alert:${kind}:${i}`,{groupKind:kind});
  a.beginGroupPass();for(let i=0;i<10;i++)await raise('delivery_blocks_job',i);
  for(let i=0;i<24;i++)await raise('worker_silent',i);
  assert.equal(sent.length,2);
  now+=10*60_000;a.beginGroupPass();for(let i=1;i<10;i++)await raise('delivery_blocks_job',i);
  for(let i=1;i<24;i++)await raise('worker_silent',i);
  await a.flushGroups();assert.equal(sent.length,4);
  const nine=sent.find(body=>body.includes('9 more alerts'));assert.equal(nine.split('\n').length,11);
  const bounded=sent.find(body=>body.includes('23 more alerts'));assert.match(bounded,/and 3 more/);assert.ok(!bounded.includes('job-23'));
});

test('an alert that waits in a group is sent to the new owner thread when the thread changes, and once',async t=>{
  const db=memory(t);let now=Date.UTC(2026,11,1);const sent=[];const ledger=ledgerFor(db,()=>now);
  const to=threadId=>ownerAttention({db,log,sanitize,stamp:()=>new Date(now).toISOString(),...ledger,threadId,send:async message=>{sent.push([threadId,message.message]);return {accepted:true};}});
  const pass=async(a,ids)=>{a.beginGroupPass();for(const id of ids)await a.alertResult('Dalan attention',`worker_silent: ${id}`,`alert:worker_silent:${id}`,{groupKind:'worker_silent'});await a.flushGroups();};
  const old=to('fixture-old'), next=to('fixture-new');
  await pass(old,['first','second','third']);assert.deepEqual(sent.map(([thread])=>thread),['fixture-old']);
  now+=60_000;for(let n=0;n<3;n++)await pass(next,['first','second','third']);
  now+=10*60_000;for(let n=0;n<3;n++)await pass(next,['first','second','third']);
  const told=sent.filter(([thread])=>thread==='fixture-new').map(([,text])=>text).join('\n');
  for(const id of ['second','third'])assert.equal(told.split(`worker_silent: ${id}`).length-1,1,id);assert.doesNotMatch(told,/first/);
  // Back on the old thread its group must not send them a second time.
  const before=sent.length;await pass(old,['first','second','third']);assert.equal(sent.length,before);
  now+=31*24*60*60_000;await pass(next,[]);
  assert.equal(db.prepare("SELECT count(*) n FROM bridge_state WHERE key GLOB 'attention:group-*'").get().n,0,'nothing of the old thread stays for good');
});

test('one group that cannot be read does not hold back the others, and its fault is reported',async t=>{
  const db=memory(t);let now=Date.UTC(2026,11,1);const sent=[];
  const a=ownerAttention({db,log,sanitize,stamp:()=>new Date(now).toISOString(),...ledgerFor(db,()=>now),threadId:'fixture-approved',send:async({message})=>{sent.push(message);return {accepted:true};}});
  const raise=async kind=>{for(const id of ['one','two'])await a.alertResult('Dalan attention',`${kind}: ${id}`,`alert:${kind}:${id}`,{groupKind:kind});};
  a.beginGroupPass();await raise('kind_a');now+=1000;await raise('kind_b');assert.equal(sent.length,2);
  now+=11*60_000;a.beginGroupPass();await raise('kind_a');await raise('kind_b');
  const [first]=db.prepare("SELECT key FROM bridge_state WHERE key GLOB 'attention:group-window:*' ORDER BY key").all();
  db.prepare("UPDATE bridge_state SET value='{' WHERE key=?").run(first.key);
  await assert.rejects(a.flushGroups(),SyntaxError);assert.equal(sent.length,3);assert.match(sent[2],/kind_b: two/);
});

const groupBench=t=>{
  const db=memory(t), sent=[], ledger=ledgerFor(db,()=>bench.now);
  const bench={db,sent,ledger,now:Date.UTC(2026,11,1),
    to:(threadId='fixture-approved',effects=ledger.effects)=>ownerAttention({db,log,sanitize,stamp:()=>new Date(bench.now).toISOString(),...ledger,effects,threadId,
      send:async({message})=>{sent.push(`${threadId} ${message}`);if(bench.lost)throw new Error('no answer');return {accepted:true};}}),
    raise:(a,id)=>a.alertResult('Dalan attention',`worker_silent: ${id}.`,`alert:worker_silent:${id}`,{groupKind:'worker_silent'}),
    async pass(a,ids){a.beginGroupPass();for(const id of ids)await bench.raise(a,id);await a.flushGroups();},
    times:id=>sent.join('\n').split(`worker_silent: ${id}.`).length-1,
    record:kind=>db.prepare('SELECT key FROM bridge_state WHERE key GLOB ? ORDER BY key').all(`attention:group-${kind}:*`)[0].key,
    spoil:kind=>db.prepare("UPDATE bridge_state SET value='{' WHERE key=?").run(bench.record(kind))};
  return bench;
};

test('an unreadable group record never stops an alert: it is sent alone, once',async t=>{
  for(const kind of ['window','current','index']) {
    const b=groupBench(t), a=b.to();
    await b.pass(a,['first','second']);assert.equal(b.sent.length,1);
    b.spoil(kind);
    // Reported at most once by the pass itself; raising an alert never throws.
    a.beginGroupPass();for(const id of ['first','second','third'])await b.raise(a,id);
    if(kind==='window')await assert.rejects(a.flushGroups(),SyntaxError);else await a.flushGroups();
    for(let n=0;n<3;n++){b.now+=11*60_000;await b.pass(a,['first','second','third','fourth']);}
    for(const id of ['first','second','third','fourth'])assert.equal(b.times(id),1,`${kind}: ${id}`);
  }
});

test('a group or member record with one field of another type loses no alert and sends none twice, before and after the send',async t=>{
  const fields={window:['eventId','route','kind','due','members','selected'],index:['group','sent']};
  const odd=[null,7,'x',{},{length:1},[null],[7],[{}],[{index:1}],[{index:'x'}]];
  const text=v=>typeof v==='string', good={due:v=>typeof v==='number',members:()=>false,selected:v=>Array.isArray(v)&&v.every(text)};
  for(const after of [false,true])for(const kind of ['window','index'])for(const field of fields[kind])for(const value of [undefined,...odd]) {
    // A sent group keeps its members without their words, so that shape is right there.
    if((good[field]??text)(value)||value===undefined&&['selected','sent'].includes(field)||after&&value?.[0]?.index==='x')continue;
    const b=groupBench(t), a=b.to(), all=['first','second','third'], what=`${kind}.${field}=${JSON.stringify(value)} after=${after}`;
    await b.pass(a,all);if(after){b.now+=11*60_000;await b.pass(a,all);assert.equal(b.times('second'),1,what);}
    const key=b.record(kind), record=JSON.parse(b.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(key).value);
    b.db.prepare('UPDATE bridge_state SET value=? WHERE key=?').run(JSON.stringify({...record,[field]:value}),key);
    let reported=0;
    for(let n=0;n<4;n++){try{await b.pass(a,[...all,'fourth']);}catch(error){assert.match(error.message,/another shape/,what);reported++;}b.now+=11*60_000;}
    assert.equal(reported,kind==='window'?1:0,what);
    for(const id of [...all,'fourth'])assert.equal(b.times(id),1,`${what}: ${id}`);
  }
});

test('the status page leaves out only the damaged group of alerts',async t=>{
  for(const odd of ['{','null','{"members":[null]}','"x"']) {
    const b=groupBench(t), a=b.to(), shown=()=>a.status().grouped.map(x=>x.condition).sort();
    await b.pass(a,['first','second','third']);b.now+=11*60_000;await b.pass(a,['first','second','third']);
    const before=shown();assert.ok(before.length,'the sound group is listed');
    b.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)').run(`${b.record('window')}:damaged`,odd);
    assert.deepEqual(shown(),before,odd);
  }
});

test('a stored record of another shape holds back no group; it is reported once and gone',async t=>{
  for(const odd of ['{"members":"x"}','{"members":[null]}','{"selected":42}','{"members":[{"index":1}]}','[]','7']) {
    const b=groupBench(t), a=b.to();
    b.db.prepare("INSERT INTO bridge_state(key,value) VALUES('attention:group-window:0:odd',?)").run(odd);
    await assert.rejects(b.pass(a,['first','second','third']),/another shape/);b.now+=11*60_000;
    await b.pass(a,['first','second','third']);
    for(const id of ['first','second','third'])assert.equal(b.times(id),1,`${odd}: ${id}`);
    b.now+=11*60_000;await b.pass(a,['first','fourth','fifth']);b.now+=11*60_000;await b.pass(a,['first','fourth','fifth']);
    for(const id of ['fourth','fifth'])assert.equal(b.times(id),1,`${odd}: ${id}`);
  }
});

test('a damaged record never sends an alert again that its group has carried',async t=>{
  for(const lost of [false,true]) for(const kind of ['window','index']) {
    const b=groupBench(t), a=b.to(), ids=['first','second','third'];
    await b.pass(a,ids);b.now+=11*60_000;b.lost=lost;await b.pass(a,ids);b.lost=false;
    assert.equal(b.sent.length,2);b.spoil(kind);
    a.beginGroupPass();
    for(const id of ids)assert.equal((await b.raise(a,id)).disposition,lost&&id!=='first'?'uncertain':'host_accepted',`${kind}: ${id}`);
    if(kind==='window')await assert.rejects(a.flushGroups(),SyntaxError);else await a.flushGroups();
    for(let n=0;n<3;n++){b.now+=11*60_000;await b.pass(a,ids);}
    assert.equal(b.sent.length,2,`${kind} ${lost}`);
  }
});

test('a group that was reserved but never sent goes out later, once, and its records go after thirty days',async t=>{
  // `stop` ends the process between the two steps; `fence` is a route that was changed between them.
  for(const how of ['stop','fence']) for(const next of ['fixture-approved','fixture-other']) {
    const b=groupBench(t);
    await b.pass(b.to(),['first','second','third']);b.now+=11*60_000;
    const startSending=()=>{if(how==='stop')throw new Error('stopped');return {ok:false,reason:'epoch_fenced'};};
    const broken=b.pass(b.to('fixture-approved',{...b.ledger.effects,startSending}),['first','second','third']);
    if(how==='stop')await assert.rejects(broken,/stopped/);else await broken;
    assert.equal(b.sent.length,1);
    const a=b.to(next);
    for(let n=0;n<4;n++){await b.pass(a,['first','second','third']);b.now+=11*60_000;}
    for(const id of ['second','third'])assert.equal(b.times(id),1,`${how} ${next}: ${id}`);
    assert.equal(b.db.prepare("SELECT count(*) n FROM w2_effects WHERE state='reserved'").get().n,0);
    b.now+=31*24*60*60_000;await b.pass(a,[]);
    assert.equal(b.db.prepare("SELECT count(*) n FROM bridge_state WHERE key GLOB 'attention:group-*'").get().n,0,`${how} ${next}`);
  }
});

test('a lone unread message alerts exactly once over repeated passes with unchanged key', async t=>{
  const db=memory(t);let now=Date.UTC(2026,11,1),calls=0;
  const options={db,log,sanitize,stamp:()=>new Date(now).toISOString(),...ledgerFor(db,()=>now),threadId:'fixture-approved',send:async()=>{calls++;return {accepted:true};}};
  let a=ownerAttention(options);
  for(let i=0;i<8;i++){
    now+=60_000;a.beginGroupPass();await a.alert('Dalan attention','worker_unread_message: worker-a since 11:00: hello','alert:worker_unread_message:one',{routine:true,groupKind:'worker_unread_message'});await a.flushGroups();
    a=ownerAttention(options);
  }
  assert.equal(calls,1);
});

test('a damaged sent group and a damaged member retain quiet time, then clean up only confirmed sends',async t=>{
  for(const lost of [false,true]) for(const kind of ['window','index']){
    const b=groupBench(t), ids=['first','second','third'];let a=b.to();
    await b.pass(a,ids);b.now+=11*60_000;b.lost=lost;await b.pass(a,ids);b.lost=false;
    assert.equal(b.sent.length,2);b.spoil(kind);a=b.to();
    a.beginGroupPass();for(const id of ids)await b.raise(a,id);
    if(kind==='window')await assert.rejects(a.flushGroups(),SyntaxError);else await a.flushGroups();
    b.now+=29*24*60*60_000;await b.pass(b.to(),ids);assert.equal(b.sent.length,2);
    b.now+=2*24*60*60_000;await b.pass(b.to(),[]);
    const records=b.db.prepare("SELECT count(*) n FROM bridge_state WHERE key GLOB 'attention:group-index:*'").get().n;
    assert.equal(records,lost?2:0,`${kind}, uncertain=${lost}`);
    a=b.to();await b.pass(a,ids);b.now+=11*60_000;await b.pass(a,ids);
    assert.equal(b.times('second'),lost?1:2);
    assert.equal(b.times('third'),lost?1:2);
  }
});

test('the quiet period begins no earlier than a delayed confirmed send',async t=>{
  const b=groupBench(t),ids=['first','second'];
  await b.pass(b.to(),ids);
  b.now+=5*24*60*60_000;await b.pass(b.to(),ids);
  assert.equal(b.times('second'),1);
  b.spoil('window');
  const a=b.to();a.beginGroupPass();await b.raise(a,'second');
  await assert.rejects(a.flushGroups(),SyntaxError);
  b.now+=26*24*60*60_000;await b.pass(b.to(),[]);
  await b.pass(b.to(),ids);assert.equal(b.times('second'),1,'window age must not expire the younger receipt');
  b.now+=5*24*60*60_000;await b.pass(b.to(),[]);
  await b.pass(b.to(),ids);assert.equal(b.times('second'),2);
});

test('an intact group keeps thirty days from the delayed confirmed send, not from its due time',async t=>{
  const b=groupBench(t),ids=['first','second'];
  await b.pass(b.to(),ids);
  b.now+=5*24*60*60_000;await b.pass(b.to(),ids);
  assert.equal(b.times('second'),1);
  b.now+=26*24*60*60_000;await b.pass(b.to(),[]);
  assert.equal(b.db.prepare("SELECT count(*) n FROM bridge_state WHERE key GLOB 'attention:group-window:*'").get().n,1,'intact group stays for the younger confirmed send');
  await b.pass(b.to(),ids);assert.equal(b.times('second'),1);
  b.now+=5*24*60*60_000;await b.pass(b.to(),[]);
  await b.pass(b.to(),ids);assert.equal(b.times('second'),2);
});

test('orphan member cleanup visits at most 128 records a pass, reaches those behind records that stay, and stores no position',async t=>{
  const b=groupBench(t),ids=['one','two'];
  await b.pass(b.to(),ids);b.now+=11*60_000;await b.pass(b.to(),ids);
  const read=b.db.prepare("SELECT value FROM bridge_state WHERE key GLOB 'attention:group-index:*'").get().value;
  b.db.prepare("DELETE FROM bridge_state WHERE key=? OR key GLOB 'attention:group-current:*'").run(JSON.parse(read).group);
  const insert=b.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)');
  // Never sent, so never old enough to go: they fill the first pass and part of the second.
  for(let n=0;n<200;n++)insert.run('attention:group-index:!stays-'+String(n).padStart(4,'0'),JSON.stringify({group:'gone',route:'r'}));
  for(let n=0;n<300;n++)insert.run('attention:group-index:orphan-'+String(n).padStart(4,'0'),read);
  const count=what=>b.db.prepare('SELECT count(*) n FROM bridge_state WHERE key GLOB ?').get('attention:group-index:'+what).n;
  const all=()=>JSON.stringify(b.db.prepare('SELECT key,value FROM bridge_state ORDER BY key').all());
  b.now+=31*24*60*60_000;
  const live=b.to(),before=all();
  await b.pass(live,[]);
  assert.equal(all(),before,'a pass that removes nothing changes nothing that a backup would have to hold');
  for(let n=0,last=count('*');n<4;n++){await b.pass(live,[]);const now=count('*');assert.ok(last-now<=128,'one pass visits at most 128 members');last=now;}
  assert.equal(count('orphan-*'),0,'the next pass goes on where the last one stopped');
  assert.equal(count('*'),200);
  assert.equal(b.sent.length,2,'cleaning has no send side effect');
});
