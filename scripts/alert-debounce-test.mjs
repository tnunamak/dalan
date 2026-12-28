import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {checkAlerts,publishAlert,warningLead} from '../src/alerts.mjs';
import {bindOwnerAttention,ownerAttention} from '../src/owner-attention.mjs';
import {dropEmptyPost54FixtureState} from '../src/test-support/pre-worker-fixture.mjs';

const MIN=60_000,HOUR=60*MIN,origin=Date.parse('2026-10-27T12:00:00Z');
async function fixture(run) {
  const root=await mkdtemp(path.join(os.tmpdir(),'dalan-alert-'));
  const originalFile=process.env.DOT_BRIDGE_ALERTS_FILE,originalFetch=globalThis.fetch;
  const alertsFile=path.join(root,'alerts.env'),dbFile=path.join(root,'bridge.db');
  process.env.DOT_BRIDGE_ALERTS_FILE=alertsFile;
  let now=origin,store,skipped=0,pause=0,mode='ok',recoveryPoint=null,publicAddress=null;
  let stale={count:0,max_idle_ms:0},denied={count:0,request_ids:[]};
  const attempts=[],accepted=[],logged=[],closedBodies=[];
  const response=status=>new Response(new ReadableStream({
    cancel() {
      closedBodies.push(status);
      if(status===503)throw new Error('fixture body close failure');
    },
  }),{status});
  globalThis.fetch=async(url,options)=>{
    assert.equal(url,'http://publisher.invalid/fixture','no external requests');
    const notice={title:options.headers.Title,body:options.body,contentType:options.headers['Content-Type'],authorization:options.headers.Authorization,key:options.headers['X-Idempotency-Key']};attempts.push(notice);
    if(mode==='lost'){accepted.push(notice);throw new Error('publisher reply lost');}
    if(mode==='fail')return response(503);
    accepted.push(notice);return response(200);
  };
  const configure=(enabled,extra='')=>writeFile(alertsFile,enabled?'NTFY_URL=http://publisher.invalid/fixture\n'+extra:'',{mode:0o600});
  const queued=()=>store.db.prepare("SELECT count(*) n FROM assignments WHERE status='queued' AND target_worker='dot'").get().n;
  function open() {
    store=new Store(dbFile,{now:()=>now});
    store.status=()=>({counts:[{status:'queued',count:queued()}],
      queue_classes:{pause_suspected:pause,transport_failing:0},
      skipped_by_worker:{count:skipped,request_ids:skipped?['fixture-job']:[]},
      claimed_outer_count:0,max_claimed_outer_assignments:2,
      subscription:{expires_at:null,auth_failures:0},subscriptions_active:1,
      stale_claims:stale,claim_denied:denied,unclaimed_after_reannounce:{count:0,oldest_age_ms:0},worker_silence_ms:0});
    store.overEstimate=()=>[];
    store.denialNotes=()=>({matches:[]});store.ackDenialNotes=()=>{};
  }
  const h={
    get store(){return store;},get now(){return now;},set now(value){now=value;},
    advance:ms=>{now+=ms;},skip:value=>{skipped=value;},pause:value=>{pause=value;},
    stale:value=>{stale=value;},denied:value=>{denied=value;},
    publisher:value=>{mode=value;},recoveryPoint:value=>{recoveryPoint=value;},publicAddress:value=>{publicAddress=value;},configure,attempts,accepted,logged,closedBodies,
    removeConfig:()=>rm(alertsFile,{force:true}),
    // Drive the alert loop with the test publisher. Owner-thread routing and its receipts are tested separately.
    tick:()=>checkAlerts(store,notice=>logged.push(notice),{alert:(title,message,idempotencyKey)=>
      publishAlert(title,message,notice=>logged.push(notice),{idempotencyKey,skipLog:idempotencyKey.startsWith('alert:uncertain:')})},{recoveryPoint,publicAddress,home:'/dalan'}),
    reopen:()=>{store.db.close();open();},
    queue:id=>store.submit({schema_version:1,request_id:id,brief:'fixture queued work',inputs:[],expected_output:'report',execution_scope:'read-only'},{mode:'none'},null,'owner'),
    count:(title,prefix)=>accepted.filter(n=>n.title===`Dalan ${title}`&&n.body.startsWith(prefix)).length,
    // Local log events carry only the closed alert class, never the title or text. A recovery notice has no class of its own.
    logCount:(title,prefix)=>logged.filter(n=>n.kind==='alert'&&n.alert_class===(title==='attention'?prefix.replace(/:$/,''):'attention')).length,
    row:()=>store.db.prepare("SELECT * FROM alert_episodes WHERE condition='skipped_by_worker'").get()
  };
  try {await configure(true);open();await run(h);}
  finally {
    store?.db.close();globalThis.fetch=originalFetch;
    if(originalFile===undefined)delete process.env.DOT_BRIDGE_ALERTS_FILE;else process.env.DOT_BRIDGE_ALERTS_FILE=originalFile;
    await rm(root,{recursive:true,force:true});
  }
}

await test('a message whose arrival is unknown is one line in the log, never an alert, also one that waited for a place before an update',()=>fixture(async h=>{
  const sent=[],logged=[],uncertain=id=>{
    const at=new Date(h.now).toISOString();h.queue(id);h.store.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at,state) VALUES(?,'message',?,?,'uncertain_terminal')").run(`notice-${id}`,id,at);
    h.store.db.prepare("INSERT INTO uncertain_delivery_alerts(notification_id,request_id,created_at,reason) VALUES(?,?,?,'fixture')").run(`notice-${id}`,id,at);
  };
  const tick=async()=>{ // what a start of the service does, then one pass
    const {store}=h;store.transaction(()=>bindOwnerAttention(store.db,store.w2Effects,'owner-thread'));
    const alerts=ownerAttention({db:store.db,threadId:'owner-thread',log:()=>{},stamp:()=>new Date(h.now).toISOString(),effects:store.w2Effects,transact:fn=>store.inTransaction(fn),
      sanitize:(title,message)=>({title,message}),send:async({message})=>{sent.push(message);return {accepted:true};}});
    await checkAlerts(store,event=>logged.push(event),alerts);
  };
  const lines=()=>logged.filter(event=>event.alert_class==='uncertain_delivery').length;
  for(let i=0;i<30;i++)uncertain(`old-${i}`);
  await tick();assert.equal(lines(),25);await tick();assert.equal(lines(),30);
  // The version before this one logged it, then tried to send it and found no free place.
  uncertain('waiting');h.store.db.prepare("UPDATE uncertain_delivery_alerts SET logged_at=created_at WHERE notification_id='notice-waiting'").run();
  uncertain('new');h.reopen();h.advance(MIN);await tick();await tick();
  assert.equal(lines(),31);
  assert.deepEqual(sent.filter(message=>/uncertain_delivery/.test(message)),[]);
}));

await test('an alert that found no place is dropped once its cause has ended, and only the one that is true now goes out',()=>fixture(async h=>{
  const tried=[],full=()=>checkAlerts(h.store,()=>{},{alert:(_title,message)=>{tried.push(message.split(':')[0]);return false;}});
  h.skip(1);await full();h.advance(30*MIN);await full();h.advance(HOUR);await full();
  assert.deepEqual(tried,['skipped_by_worker','skipped_by_worker'],'it is tried again while there is no place');
  // That cause ends and another one begins before there is a place again.
  h.skip(0);h.stale({count:1,max_idle_ms:HOUR});await full();
  h.advance(30*MIN);await h.tick();await h.tick();
  assert.deepEqual(h.accepted.map(n=>n.body.split(':')[0]),['stale_claims']);
}));

await test('a queued job that no worker can take, because an earlier message may have arrived, is named, and each such job for itself',()=>fixture(async h=>{
  const count=title=>h.count(title,'delivery_blocks_job'), notice=(id,kind,state)=>h.store.db.prepare('INSERT INTO notifications(id,kind,request_id,created_at,state) VALUES(?,?,?,?,?)').run(`${id}-${kind}`,kind,id,new Date(h.now).toISOString(),state);
  const taken=id=>h.store.db.prepare("INSERT INTO claims(request_id,claim_id,claimant,claimed_at,state) VALUES(?,?,'fixture',?,'abandoned')").run(id,`claim-${id}`,new Date(h.now).toISOString());
  for(const id of ['blocked','never-taken','only-a-wake','still-checked']) h.queue(id);
  for(const id of ['blocked','only-a-wake','still-checked']) taken(id);
  notice('blocked','t3','uncertain_terminal');notice('never-taken','t3','uncertain_terminal');notice('only-a-wake','event','uncertain_terminal');notice('only-a-wake','break','uncertain_terminal');notice('still-checked','t3','uncertain');
  assert.deepEqual(h.store.jobsBlockedByUncertainDelivery(),['blocked']);
  assert.throws(()=>h.store.assertNoUncertainDelivery('blocked'),/reconcile first/);
  await h.tick();assert.equal(count('attention'),0);h.advance(30*MIN);await h.tick();await h.tick();
  assert.equal(count('attention'),1);assert.match(h.accepted.find(n=>n.body.startsWith('delivery_blocks_job')).body,/no worker can take queued job blocked,.*Run dalan reconcile blocked:/);
  // The first job stays blocked; a second one is named all the same.
  h.queue('second');taken('second');notice('second','t3','uncertain_terminal');await h.tick();h.advance(30*MIN);await h.tick();await h.tick();
  assert.equal(count('attention'),2);assert.match(h.accepted.at(-1).body,/queued job second,/);
  h.store.db.prepare("UPDATE notifications SET state='delivered' WHERE request_id='blocked'").run();await h.tick();
  assert.equal(count('recovered'),0,'its end is no news');
  assert.equal(h.store.db.prepare("SELECT active FROM alert_episodes WHERE condition='delivery_blocks_job:blocked'").get().active,0);
  assert.equal(h.logCount('attention','delivery_blocks_job:'),2,'the log names the alert');
}));

await test('a routine alert says nothing when it is over; a real fault does',()=>fixture(async h=>{
  let over=[{name:'fixture_limit',used:3,limit:2}];h.store.overEstimate=()=>over;h.pause(1);h.queue('waiting');
  await h.tick();h.advance(30*MIN);await h.tick();
  assert.deepEqual([h.count('attention','usage_over_estimate'),h.count('attention','pause_suspected')],[1,1]);
  over=[];h.pause(0);await h.tick();
  assert.deepEqual([h.count('recovered','usage_over_estimate'),h.count('recovered','pause_suspected')],[0,1]);
  over=[{name:'fixture_limit',used:3,limit:2}];await h.tick();h.advance(30*MIN);await h.tick();
  assert.equal(h.count('attention','usage_over_estimate'),2,'the next occurrence is a new one');
}));

await test('ntfy basic auth uses the configured owner publisher',()=>fixture(async h=>{
  await h.configure(true,'NTFY_USERNAME=fixture-user\nNTFY_PASSWORD=fixture-password\n');
  assert.equal(await publishAlert('Notice','fixture',()=>{},{requirePublisher:true}),true);
  assert.equal(h.accepted.length,1);
  assert.equal(h.accepted[0].authorization,'Basic '+Buffer.from(['fixture-user','fixture-password'].join(':')).toString('base64'));
}));

await test('a closed public address tells the owner once, with the command that opens it, and says when it is open again',()=>fixture(async h=>{
  await h.configure(true);const count=title=>h.count(title,'public_address_closed'), at=state=>h.publicAddress(state&&{state,origin:'https://a.example.test'});
  at('closed');await h.tick();h.advance(MIN);await h.tick();assert.equal(count('attention'),0);
  h.advance(MIN);await h.tick();h.advance(HOUR);await h.tick();assert.equal(count('attention'),1);
  assert.match(h.accepted.at(-1).body,/https:\/\/a\.example\.test is closed.*keeps running.*dalan service open-address --home/);
  h.reopen();at(null);await h.tick();assert.deepEqual([count('attention'),count('recovered')],[1,0]);
  at('open');await h.tick();assert.equal(count('recovered'),1);
  h.advance(HOUR);at('renamed');await h.tick();h.advance(2*MIN);await h.tick();assert.equal(count('attention'),2);assert.match(h.accepted.at(-1).body,/another name/);
}));

await test('a backup check that cannot prove a backup tells the owner once, across restarts, and says when it is over',()=>fixture(async h=>{
  await h.configure(true);const count=title=>h.count(title,'backup_unproved');
  h.recoveryPoint({state:'held',message:'The settings entry could not be verified.'});await h.tick();h.advance(29*MIN);await h.tick();assert.equal(count('attention'),0);
  h.advance(MIN);await h.tick();await h.tick();assert.equal(count('attention'),1);assert.match(h.accepted.at(-1).body,/no backup that it has proved.*settings entry/);
  h.reopen();h.recoveryPoint({state:'checking'});await h.tick();h.recoveryPoint({state:'held'});h.advance(HOUR);await h.tick();assert.deepEqual([count('attention'),count('recovered')],[1,0]);
  h.recoveryPoint({state:'verified'});await h.tick();await h.tick();assert.equal(count('recovered'),1);
  h.recoveryPoint({state:'held'});await h.tick();h.advance(5*MIN);h.recoveryPoint({state:'verified'});await h.tick();h.advance(HOUR);await h.tick();assert.equal(count('attention'),1,'a short hold tells nobody');
  h.recoveryPoint({state:'held'});await h.tick();h.advance(HOUR);await h.tick();assert.equal(count('attention'),2);
  h.recoveryPoint({state:'not_required'});await h.tick();assert.equal(count('recovered'),2,'a check that is no longer needed ends it');
}));

await test('a backup check that a restart ended says so, not that no backup is proved',()=>fixture(async h=>{
  await h.configure(true);
  h.recoveryPoint({state:'held',interrupted:true,next_check_at:'2026-12-25T23:15:00.000Z',message:'unused'});
  await h.tick();h.advance(30*MIN);await h.tick();
  assert.match(h.accepted.at(-1).body,/^backup_check_interrupted: .* tries again by itself/);
  assert.equal(h.count('attention','backup_unproved'),0);
  // The next check really fails: that is news, although the owner heard about the interruption before.
  h.recoveryPoint({state:'held',message:'The backup contents could not be verified.'});
  await h.tick();h.advance(30*MIN);await h.tick();
  assert.equal(h.count('attention','backup_unproved'),1);
  assert.equal(h.count('recovered','backup_check_interrupted'),0,'nothing recovered: the check failed');
  h.recoveryPoint({state:'held',interrupted:true,message:'unused'});await h.tick();h.advance(30*MIN);await h.tick();
  h.recoveryPoint({state:'verified'});await h.tick();
  assert.equal(h.count('recovered','backup_check_interrupted'),1,'a proved backup is told');
}));

await test('a delivered wake keeps its deadline through a second wake and restart',()=>fixture(async h=>{
  const job='dispatch-test-queued';
  const sub=(id)=>h.store.subscribe(id,'https://subscriber.invalid/'+id,['fixture','signature'].join('-'),new Date(h.now+86_400_000).toISOString());
  const deliver=(subId)=>{
    const next=h.store.due().find(row=>row.kind==='event'&&row.subscription_id===subId);
    assert.ok(next,'an eligible queue wake exists');
    const attempt=h.store.startAttempt(next.id,null);
    assert.ok(attempt);
    h.store.finishAttempt(next.id,attempt.attempt_id,'delivered');
    return next.id;
  };
  sub('dispatch-fixture-a');h.queue(job);
  const first=deliver('dispatch-fixture-a');
  const [opened]=h.store.dispatchObligations();
  assert.equal(opened.id,first);
  h.advance(10*MIN);
  sub('dispatch-fixture-b');deliver('dispatch-fixture-b');
  h.store.recordWorkerCall('fixture-worker','list_tools','dot');
  h.reopen();
  assert.equal(h.store.dispatchObligations()[0].opened_at,opened.opened_at);
  h.advance(10*MIN);
  h.store.sweepDispatchDeadlines();
  assert.equal(h.store.dispatchObligations()[0].state,'overdue');
  h.store.recordWorkerCall('fixture-worker','list_pending','dot');
  assert.equal(h.store.dispatchObligations()[0].state,'overdue');
  h.advance(MIN);
  sub('dispatch-fixture-c');deliver('dispatch-fixture-c');
  assert.equal(h.store.dispatchObligations().length,1);
  h.store.cancel(job,'fixture owner stopped');
  await h.tick();
  assert.deepEqual(h.store.dispatchObligations(),[]);
  assert.equal(h.store.db.prepare("SELECT count(*) AS count FROM bridge_state WHERE key GLOB 'dispatch:open:*'").get().count,0);
}));

await test('publisher uses UTF-8 text and bounded ASCII title headers without splitting characters',()=>fixture(async h=>{
  const publish=(title,body)=>publishAlert(title,body,notice=>h.logged.push(notice));
  const decode=title=>title.split(' ').map(word=>{
    assert.ok(word.length<=75);
    const match=/^=\?UTF-8\?B\?([a-zA-Z0-9+/=]+)\?=$/.exec(word);
    assert.ok(match,'title uses ASCII encoded words');
    return Buffer.from(match[1],'base64').toString('utf8');
  }).join('');
  const title='Café — alert 🚦';
  assert.equal(await publish(title,'Back online — café 🚦'),true);
  assert.equal(h.accepted[0].contentType,'text/plain; charset=utf-8');
  assert.equal(h.accepted[0].body,'Back online — café 🚦');
  assert.equal(decode(h.accepted[0].title),title);
  assert.deepEqual(h.logged[0],{kind:'alert',alert_class:'attention'},'logs carry only the alert class, never the title');
  const long='🚦'.repeat(2000);
  assert.equal(await publish(long,long),true);
  const bounded=h.accepted[1],displayTitle=decode(bounded.title);
  assert.ok(Buffer.byteLength(bounded.title)<=1024);
  assert.ok(Buffer.byteLength(displayTitle)<=512);
  assert.ok(Buffer.byteLength(bounded.body)<=4096);
  assert.match(displayTitle,/^🚦+…$/u);
  assert.match(bounded.body,/^🚦+…$/u);
}));

await test('lost attention response reuses the durable episode key across restart',()=>fixture(async h=>{
  h.skip(1);await h.tick();h.advance(30*MIN);h.publisher('lost');
  await assert.rejects(h.tick(), /publisher reply lost/);
  h.reopen();h.publisher('ok');await h.tick();
  assert.equal(h.attempts.length,2);
  assert.ok(h.attempts[0].key,'attention must carry an idempotency key');
  assert.equal(h.attempts[0].key,h.attempts[1].key);
  assert.ok(h.row().attention_sent_at);
}));

await test('lost recovery response reuses the durable episode key across restart',()=>fixture(async h=>{
  h.skip(1);await h.tick();h.advance(30*MIN);await h.tick();
  h.skip(0);h.publisher('lost');
  await assert.rejects(h.tick(), /publisher reply lost/);
  assert.equal(h.row().active,1);
  h.reopen();h.publisher('ok');await h.tick();
  const [attention,first,retry]=h.attempts;
  assert.ok(first.key,'recovery must carry an idempotency key');
  assert.equal(retry.key,first.key);
  assert.notEqual(first.key,attention.key);
  assert.equal(h.row().active,0);
}));

await test('publisher response bodies are canceled on success and refusal',()=>fixture(async h=>{
  h.skip(1);await h.tick();h.advance(30*MIN);h.publisher('fail');
  await assert.rejects(h.tick(), /ntfy HTTP 503/);
  h.publisher('ok');await h.tick();
  assert.deepEqual(h.closedBodies,[503,200]);
  assert.ok(h.row().attention_sent_at);
}));

await test('five-minute skipped episode sends neither attention nor recovery',()=>fixture(async h=>{
  h.skip(1);await h.tick();h.advance(5*MIN);await h.tick();
  assert.equal(h.accepted.length,0,'five-minute condition must stay quiet');
  h.skip(0);await h.tick();await h.tick();
  assert.equal(h.accepted.length,0,'an unsent attention cannot produce recovery');
}));

await test('30-minute attention and 35-minute recovery publish once across restart',()=>fixture(async h=>{
  h.skip(1);await h.tick();h.advance(30*MIN-1);await h.tick();
  assert.equal(h.accepted.length,0,'no attention at 29:59.999');
  h.reopen();await h.tick();assert.equal(h.accepted.length,0,'restart must not send early');
  h.advance(1);await h.tick();await h.tick();
  assert.equal(h.count('attention','skipped_by_worker:'),1);
  assert(h.row().attention_sent_at,'successful attention is durable');
  h.reopen();await h.tick();assert.equal(h.accepted.length,1,'success stops retries');
  h.advance(5*MIN);h.skip(0);await h.tick();await h.tick();h.reopen();await h.tick();
  assert.equal(h.count('recovered','skipped_by_worker resolved'),1);
  assert.equal(h.accepted.length,2);
}));

for(const missingFile of [false,true]) {
  await test(`log-only attention is not owner delivery (missing file: ${missingFile})`,()=>fixture(async h=>{
    if(missingFile){h.advance(24*60*MIN);await h.removeConfig();}else await h.configure(false);
    h.skip(1);h.queue('log-only-break-work');h.store.setBreak('log-only fixture break');
    await h.tick();h.advance(30*MIN);await h.tick();h.reopen();await h.tick();
    assert.equal(h.logCount('attention','skipped_by_worker:'),1);
    assert.equal(h.logCount('attention','worker_break:'),1);
    assert.equal(h.row().attention_sent_at,null,'only a publisher can deliver attention');
    assert.equal(h.attempts.length,0);
    await assert.rejects(publishAlert('Notice','fixture',()=>{},{requirePublisher:true}), /no owner alert channel configured/);
    h.skip(0);h.store.clearBreak();await h.tick();
    assert.equal(h.row().active,0);
    assert.equal(h.logCount('recovered','skipped_by_worker resolved'),0,'do not recover an alert nobody received');
    assert.equal(h.logCount('recovered','worker_break resolved:'),0);
  }));
}

await test('published attention recovery waits for a real channel when its publisher disappears',()=>fixture(async h=>{
  h.skip(1);h.queue('recovery-sink-work');h.store.setBreak('publisher removed');
  await h.tick();h.advance(30*MIN);await h.tick();
  assert.equal(h.count('attention','skipped_by_worker:'),1);
  assert.equal(h.count('attention','worker_break:'),1);
  await h.removeConfig();h.skip(0);h.store.clearBreak();await h.tick();h.reopen();await h.tick();
  assert.equal(h.row().active,1,'log-only recovery must not close a delivered episode');
  assert.equal(h.attempts.length,2,'do not POST without a publisher');
  await h.configure(true);await h.tick();await h.tick();
  assert.equal(h.count('recovered','skipped_by_worker resolved'),1);
  assert.equal(h.count('recovered','worker_break resolved:'),1);
  assert.equal(h.row().active,0);
}));

await test('failed break attention and recovery POSTs retry on the next tick',()=>fixture(async h=>{
  h.queue('retry-break-work');h.store.setBreak('publisher failure');
  await h.tick();h.advance(30*MIN);h.publisher('fail');
  for(let i=0;i<2;i++){await assert.rejects(h.tick(),/ntfy HTTP 503/);h.advance(MIN);}
  assert.equal(h.attempts.length,2);assert.equal(h.accepted.length,0);
  h.reopen();h.publisher('ok');await h.tick();await h.tick();
  assert.equal(h.count('attention','worker_break:'),1);assert.equal(h.attempts.length,3);
  h.store.clearBreak();h.publisher('fail');
  for(let i=0;i<2;i++){await assert.rejects(h.tick(),/ntfy HTTP 503/);h.advance(MIN);}
  assert.equal(h.attempts.length,5);
  h.reopen();h.publisher('ok');await h.tick();await h.tick();
  assert.equal(h.count('recovered','worker_break resolved:'),1);assert.equal(h.attempts.length,6);
}));

await test('failed sends and lost replies never manufacture success',()=>fixture(async h=>{
  h.skip(1);await h.tick();h.advance(30*MIN);h.publisher('fail');
  await assert.rejects(h.tick(),/ntfy HTTP 503/);assert.equal(h.row().attention_sent_at,null);
  h.advance(MIN);await assert.rejects(h.tick(),/ntfy HTTP 503/);
  assert.equal(h.attempts.length,2,'failed POST must retry on the next tick');
  assert.equal(h.row().attention_sent_at,null);
  h.publisher('lost');await assert.rejects(h.tick(),/publisher reply lost/);
  assert.equal(h.row().attention_sent_at,null,'ambiguous acceptance remains retryable');
  h.publisher('ok');await h.tick();const attempts=h.attempts.length;
  h.reopen();await h.tick();assert.equal(h.attempts.length,attempts,'recorded success stops transport retries');
  assert.equal(h.count('attention','skipped_by_worker:'),2,'lost reply can duplicate physical transport');
  h.skip(0);h.publisher('fail');await assert.rejects(h.tick(),/ntfy HTTP 503/);
  h.reopen();h.publisher('ok');await h.tick();const recoveredAttempts=h.attempts.length;
  h.reopen();await h.tick();assert.equal(h.attempts.length,recoveredAttempts,'recorded recovery stops retries');
  assert.equal(h.count('recovered','skipped_by_worker resolved'),1);
}));

await test('invalid, future and backward timestamps never send early',()=>fixture(async h=>{
  h.skip(1);await h.tick();
  const set=value=>h.store.db.prepare("UPDATE alert_episodes SET started_at=? WHERE condition='skipped_by_worker'").run(value);
  set('invalid');h.advance(60*MIN);await h.tick();assert.equal(h.accepted.length,0);
  set(new Date(h.now+MIN).toISOString());await h.tick();assert.equal(h.accepted.length,0);
  set(new Date(h.now).toISOString());const since=h.now;
  h.now-=MIN;await h.tick();assert.equal(h.accepted.length,0,'backward clock cannot age the condition');
  h.now=since+30*MIN-1;h.reopen();await h.tick();assert.equal(h.accepted.length,0);
  h.advance(1);await h.tick();assert.equal(h.accepted.length,1);
}));

await test('break without queued work is quiet and a queue gap resets its observation',()=>fixture(async h=>{
  h.store.setBreak('fixture break');await h.tick();h.advance(35*MIN);await h.tick();
  assert.equal(h.count('attention','worker_break:'),0,'idle breaks must stay quiet');
  h.queue('queue-before-gap');await h.tick();h.advance(20*MIN);
  h.store.cancel('queue-before-gap','owner');await h.tick();
  h.advance(15*MIN);await h.tick();assert.equal(h.count('attention','worker_break:'),0);
  h.queue('queue-after-gap');await h.tick();h.advance(30*MIN-1);await h.tick();
  assert.equal(h.count('attention','worker_break:'),0,'queue gap must reset the 30-minute interval');
  h.reopen();h.advance(1);await h.tick();await h.tick();
  assert.equal(h.count('attention','worker_break:'),1);
  h.store.clearBreak();await h.tick();await h.tick();
  assert.equal(h.count('recovered','worker_break resolved:'),1);
}));

await test('resolved unpaged breaks never catch up with attention/recovered pairs',()=>fixture(async h=>{
  h.queue('short-break-work');h.store.setBreak('short fixture break');await h.tick();
  h.advance(5*MIN);h.store.clearBreak();await h.tick();
  assert.equal(h.accepted.length,0,'five-minute break stays quiet');
  h.store.setBreak('break ended between checks');await h.tick();
  h.advance(35*MIN);h.store.clearBreak();await h.tick();
  assert.equal(h.accepted.length,0,'an ended unpaged condition does not page retroactively');
}));

await test('inferred breaks also require a sustained queued-work interval',()=>fixture(async h=>{
  h.queue('inferred-break-work');
  h.store.startBreak({since:h.store.stamp(),reason:'fixture inferred break',source:'inferred'});
  await h.tick();h.advance(5*MIN);await h.tick();assert.equal(h.accepted.length,0);
  h.advance(25*MIN);await h.tick();await h.tick();
  assert.equal(h.count('attention','worker_break:'),1);
  h.store.clearBreak();await h.tick();assert.equal(h.count('recovered','worker_break resolved:'),1);
}));

await test('stale claim notice reports observed inactivity without inferring lease or takeover state',()=>fixture(async h=>{
  h.stale({count:1,max_idle_ms:20*MIN});
  await h.tick();
  h.advance(31*MIN);
  await h.tick();
  assert.equal(h.count('attention','stale_claims:'),1);
  const notice=h.accepted.find(n=>n.body.startsWith('stale_claims:')).body;
  assert.match(notice,/no progress or job-specific tool activity observed for up to 20 min/i);
  assert.doesNotMatch(notice,/leases have expired|take them over|does not abandon/i);
}));

for(const hold of [false,true]) await test(`claim denial notice attributes the report and separates any active hold: ${hold}`,()=>fixture(async h=>{
  const until=new Date(h.now+45*MIN).toISOString();
  h.denied({count:1,request_ids:['fixture-denied'],...(hold?{capacity_hold_until:until}:{})});
  await h.tick();
  h.advance(31*MIN);
  await h.tick();
  assert.equal(h.count('attention','claim_denied:'),1);
  const notice=h.accepted.find(n=>n.body.startsWith('claim_denied:')).body;
  assert.match(notice,/worker reported a claim denial.*fixture-denied/i);
  assert.doesNotMatch(notice,/reviewer|will not retry|no longer re-wakes|capacity overrun/i);
  assert.equal(notice.includes('A bridge re-wake hold is active'),hold);
  if(hold) assert.ok(notice.includes(until));
}));

await test('pause suspicion requires queued work for the whole delay',()=>fixture(async h=>{
  h.pause(1);await h.tick();h.advance(35*MIN);await h.tick();
  assert.equal(h.count('attention','pause_suspected:'),0);
  h.queue('pause-work');await h.tick();h.advance(5*MIN);await h.tick();
  assert.equal(h.count('attention','pause_suspected:'),0);
  h.advance(25*MIN);await h.tick();await h.tick();
  assert.equal(h.count('attention','pause_suspected:'),1);
  h.pause(0);await h.tick();assert.equal(h.count('recovered','pause_suspected resolved'),1);
}));

await test('schema49 episode rows survive additive migration without invented publication',()=>fixture(async h=>{
  const db=h.store.db;
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,92);
  h.store.setBreak('legacy fixture break');h.store.clearBreak();
  // The helper also restores the original break table name, as at that version.
  dropEmptyPost54FixtureState(db);
  db.exec(`ALTER TABLE alert_episodes DROP COLUMN attention_sent_at;
    ALTER TABLE dot_breaks DROP COLUMN alert_first_observed_at;
    ALTER TABLE dot_breaks DROP COLUMN attention_published_at;
    PRAGMA user_version=49;`);
  // Reconstruct the exact old columns to exercise an existing schema49 layout.
  db.prepare('INSERT INTO alert_episodes(condition,active,started_at,last_change_at) VALUES(?,1,?,?)').run('skipped_by_worker',h.store.stamp(),h.store.stamp());
  const before=db.prepare('SELECT * FROM dot_breaks').get();
  h.reopen();
  assert.equal(h.store.db.prepare('PRAGMA user_version').get().user_version,92);
  assert.equal(h.store.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  const after=h.store.db.prepare('SELECT * FROM worker_breaks').get();
  assert.deepEqual({...after,alert_first_observed_at:undefined,attention_published_at:undefined},
    {...before,alert_first_observed_at:undefined,attention_published_at:undefined});
  assert.equal(after.attention_published_at,null);assert.equal(h.row().attention_sent_at,null);
  await h.tick();assert.equal(h.accepted.length,0,'legacy timestamps cannot prove a published attention');
}));

await test('historical migration fixtures retain columns already present on replay',()=>fixture(async h=>{
  h.skip(1);await h.tick();h.advance(30*MIN);await h.tick();
  const row=h.row();assert(row.attention_sent_at);
  // Test-owned legacy fixtures rewind selected schema sections, retaining unrelated columns.
  dropEmptyPost54FixtureState(h.store.db);
  h.store.db.exec('PRAGMA user_version=49;');h.reopen();
  assert.equal(h.store.db.prepare('PRAGMA user_version').get().user_version,92);
  assert.deepEqual(h.row(),row,'replayed migration must preserve existing success evidence');
  await h.tick();assert.equal(h.count('attention','skipped_by_worker:'),1);
}));

await test('unread worker warning uses the owner alert route once, even across repeated service passes',()=>fixture(async h=>{
  const sent=[];
  for(let i=0;i<6;i++){
    const {store}=h;
    store.ownerUnreadMessageWarnings=()=>[{message_id:'unread-fixture',worker:'worker-a',created_at:new Date(origin).toISOString(),preview:'sanitized first words'}];
    store.transaction(()=>bindOwnerAttention(store.db,store.w2Effects,'owner-thread'));
    const attention=ownerAttention({db:store.db,threadId:'owner-thread',log:()=>{},stamp:()=>new Date(h.now).toISOString(),effects:store.w2Effects,transact:fn=>store.inTransaction(fn),sanitize:(title,message)=>({title,message}),send:async({threadId,message})=>{assert.equal(threadId,'owner-thread');sent.push(message);return {accepted:true};}});
    await checkAlerts(store,()=>{},attention);h.advance(MIN);if(i===2)h.reopen();
  }
  const matching=sent.filter(s=>s.includes('worker_unread_message:'));
  assert.equal(matching.length,1);assert.match(matching[0],/worker-a has not read a message since.*sanitized first words/);
}));

await test('a worker that has not read a hundred messages is one alert, a second worker its own, and falling behind again is news',()=>fixture(async h=>{
  const sent=[]; let waiting=[];
  const unread=(worker,n)=>Array.from({length:n},(_,i)=>({message_id:`${worker}-${i}`,worker,created_at:new Date(origin+i*1000).toISOString(),preview:`words ${i}`}));
  const pass=async()=>{
    const {store}=h; store.ownerUnreadMessageWarnings=()=>waiting;
    store.transaction(()=>bindOwnerAttention(store.db,store.w2Effects,'owner-thread'));
    const attention=ownerAttention({db:store.db,threadId:'owner-thread',log:()=>{},stamp:()=>new Date(h.now).toISOString(),effects:store.w2Effects,transact:fn=>store.inTransaction(fn),sanitize:(title,message)=>({title,message}),send:async({message})=>{sent.push(message);return {accepted:true};}});
    await checkAlerts(store,()=>{},attention);h.advance(60*MIN);
  };
  const said=worker=>sent.join('\n').split(`worker_unread_message: ${worker} `).length-1;
  waiting=unread('worker-a',40);await pass();waiting=unread('worker-a',100);await pass();h.reopen();await pass();
  assert.equal(said('worker-a'),1,sent.join('\n'));
  assert.match(sent.join('\n'),new RegExp(`worker-a has not read 40 messages, the oldest from ${new Date(origin).toISOString()}. List them: dalan status --all`));
  waiting=[...waiting,...unread('worker-b',1)];await pass();await pass();
  assert.deepEqual([said('worker-a'),said('worker-b')],[1,1],sent.join('\n'));
  waiting=unread('worker-b',1);await pass();waiting=[...waiting,...unread('worker-a',2)];await pass();await pass();
  assert.deepEqual([said('worker-a'),said('worker-b')],[2,1],sent.join('\n'));
}));

await test('ten delivery blocked jobs are collected durably across Store close and reopen',()=>fixture(async h=>{
  const sent=[];
  for(let i=0;i<10;i++){
    const id=`blocked-group-${i}`;h.queue(id);
    h.store.db.prepare("INSERT INTO claims(request_id,claim_id,claimant,claimed_at,state) VALUES(?,?,'fixture',?,'abandoned')").run(id,`claim-${id}`,new Date(h.now).toISOString());
    h.store.db.prepare('INSERT INTO notifications(id,kind,request_id,created_at,state) VALUES(?,?,?,?,?)').run(`note-${id}`,'t3',id,new Date(h.now).toISOString(),'uncertain_terminal');
  }
  const tick=async()=>{const {store}=h;store.transaction(()=>bindOwnerAttention(store.db,store.w2Effects,'owner-thread'));
    const attention=ownerAttention({db:store.db,threadId:'owner-thread',log:()=>{},stamp:()=>new Date(h.now).toISOString(),effects:store.w2Effects,transact:fn=>store.inTransaction(fn),sanitize:(title,message)=>({title,message}),send:async({message})=>{sent.push(message);return {accepted:true};}});
    await checkAlerts(store,()=>{},attention);
  };
  const pages=()=>sent.filter(m=>m.includes('delivery_blocks_job:'));
  await tick();h.advance(30*MIN);await tick();assert.equal(pages().length,1);
  h.reopen();h.advance(10*MIN);await tick();assert.equal(pages().length,2);
  assert.match(pages()[1],/9 more alerts/);await tick();assert.equal(pages().length,2);
}));

test('a warning time that is not a number is said once in the log, and six hours apply',()=>{
  const said=[], log=row=>said.push(row);
  assert.deepEqual(['6h','6h','-1',undefined,'','0','60000'].map(value=>warningLead(value,log)),[6*HOUR,6*HOUR,6*HOUR,6*HOUR,6*HOUR,0,60_000]);
  assert.deepEqual(said.map(row=>[row.kind,row.setting]),[['alert_setting_refused','ALERT_LEAD_MS'],['alert_setting_refused','ALERT_LEAD_MS']]);
});
