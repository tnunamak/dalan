import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {EventEmitter} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import dns from 'node:dns/promises';
import https from 'node:https';
import * as transport from './webhooks.mjs';

test('only a possibly dispatched interrupted webhook is held; durable ACK wins',async t=>{
  const {sendWebhook,webhookFailureState}=transport;
  let mode='wire',posts=0;
  t.mock.method(dns,'lookup',async()=>[{address:'203.0.113.80',family:4}]);
  t.mock.method(https,'request',(_url,_options,response)=>{
    const req=new EventEmitter();
    req.destroy=()=>{};
    req.end=()=>queueMicrotask(()=>{
      const socket=new EventEmitter();
      req.emit('socket',socket);
      if(mode==='before_wire') { req.emit('error',Object.assign(Error('untrusted mock certificate'),{code:'CERT_HAS_EXPIRED'}));return; }
      socket.authorized=true; socket.emit('secureConnect');posts++;
      if(mode==='wire') {req.emit('error',Error('mock write interrupted'));return;}
      const res=new EventEmitter();res.statusCode=200;response(res);res.emit('aborted');
    });
    return req;
  });
  const fakeSend=()=>sendWebhook('https://webhook.invalid/event','fixture-secret','event-id','sub-id','{}',{deadlineMs:500});
  const errorOf=async()=>await fakeSend().then(()=>assert.fail('expected interruption'),error=>error);
  const interrupted=await errorOf();
  assert.equal(webhookFailureState(interrupted),'uncertain',interrupted.stack);
  assert.equal(webhookFailureState(interrupted,{ackDurablyRecorded:true}),'delivered');
  mode='before_wire';
  const before=await errorOf();
  assert.equal(webhookFailureState(before),'failed');
  assert.equal(webhookFailureState(before,{ordinary:true}),'uncertain');
  assert.equal(webhookFailureState(before,{positiveAckObserved:true}),'uncertain');
  assert.equal(posts,1);
  mode='response';
  assert.equal(webhookFailureState(await errorOf()),'uncertain');
  assert.equal(posts,2);
});

test('stable ID alone is never proof of nonordinary webhook acceptance or permission to repeat it',()=>{
  const key={eventId:'event-id',bindingSha256:'current-binding',bodySha256:'exact-bytes'};
  const stored={...key,bodySha256:'older-bytes'};
  const ledger={
    has:k=>k.eventId===stored.eventId&&k.bindingSha256===stored.bindingSha256,
    acknowledgedAt:k=>ledger.has(k)&&k.bodySha256===stored.bodySha256?'fixture-time':null,
  };
  const observe=transport.observeWebhookAcceptance;
  assert.equal(observe(ledger,key),'hold');
  assert.equal(observe(ledger,key,{reconciling:true}),'hold');
  assert.equal(observe(ledger,key,{ordinary:true}),'accepted');
  assert.equal(observe(ledger,stored,{reconciling:true}),'accepted');
  const absent={...key,bindingSha256:'different-binding'};
  assert.equal(observe(ledger,absent),'send');
  assert.equal(observe(ledger,absent,{reconciling:true}),'hold');
});

test('interrupted nonordinary rows leave the retry queue and remain exact-attempt fenced',t=>{
  // Exercise the exact Store methods with a disposable ledger; unrelated Store
  // startup, destinations and listeners are not part of this unit test.
  const source=fs.readFileSync(new URL('./store.mjs',import.meta.url),'utf8');
  const methods=source.slice(source.indexOf('  recoverSends()'),source.indexOf('  releaseAgedUncertain('));
  const opened=[];
  const store=new Function('openNoticeReconcile','RESULT_SETTLED','iso','waiterOwnerGone',
    `return new (class {${methods}})()`)((_store,id)=>opened.push(id),'1',ms=>new Date(ms).toISOString(),()=>false);
  const db=store.db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`CREATE TABLE notifications(id TEXT,kind TEXT,state TEXT,request_id TEXT,subscription_id TEXT,wake_kind TEXT,
    next_at INTEGER,uncertain_reason TEXT,created_at TEXT,last_reconciled_at TEXT,last_error TEXT,attempt_id TEXT,attempt_started_at TEXT,
    body TEXT,argv TEXT); CREATE TABLE subscriptions(id TEXT); CREATE TABLE assignments(request_id TEXT,thread_id TEXT,
    environment_id TEXT,target_worker TEXT,status TEXT,delivery TEXT); CREATE TABLE reports(request_id TEXT,outcome TEXT,summary TEXT,result TEXT);`);
  store.transaction=fn=>{db.exec('BEGIN');try{const out=fn();db.exec('COMMIT');return out;}catch(e){db.exec('ROLLBACK');throw e;}};
  Object.assign(store,{stamp:()=>new Date().toISOString(),nowMs:()=>Date.now(),settleDelegatedLanding:()=>{},
    suppressFinishedQuestions:()=>{},destinationBlockRecheck:()=>()=>false,ordinaryRewake:()=>true,lifecycle:()=>{}});
  const put=db.prepare(`INSERT INTO notifications(id,kind,state,wake_kind,next_at,created_at,attempt_id,attempt_started_at,body)
    VALUES(?,?, 'sending',?,0,'2026-12-19T00:00:00Z','exact','2026-12-19T00:00:00Z','{}')`);
  put.run('nonordinary','event','result');put.run('ordinary','event','submit');put.run('t3','t3',null);
  store.recoverSends();
  assert.deepEqual(opened,['nonordinary','ordinary','t3']);
  assert.deepEqual(db.prepare('SELECT state FROM notifications ORDER BY id').all().map(r=>r.state),['uncertain','uncertain','uncertain']);
  assert.deepEqual(store.due(),[]);
  const item=store.uncertainBatch().find(row=>row.id==='nonordinary');assert(item);
  const fence={attemptId:item.attempt_id,attemptStartedAt:item.attempt_started_at,body:item.body,argv:item.argv,
    threadId:null,environmentId:null,targetWorker:null,assignmentStatus:null,deliveryMode:null,reportSnapshot:'null'};
  assert.equal(store.reconciled(item.id,'delivered','exact acknowledgment',{...fence,attemptId:'other'}),false);
  assert.equal(store.reconciled(item.id,'uncertain','proof unavailable',fence),true);
  assert.deepEqual(store.due(),[]);
  assert.equal(store.reconciled(item.id,'delivered','exact acknowledgment',fence),true);
  assert.equal(db.prepare('SELECT state FROM notifications WHERE id=?').get(item.id).state,'delivered');
});

test('webhook HTTP response does not establish negative acceptance for nonordinary sends', async () => {
  // Load only the drain function. All collaborators are closed fakes.
  const source=fs.readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const drainSource=source.slice(source.indexOf('async function drain() {'),source.indexOf('// W4: one deadline-drain round'));
  for(const ordinary of [false,true]) for(const status of [204,401,410,413,429,503]) for(const traceFails of [false,true]) {
    const item={id:'fixture-event',kind:'event',body:'fixture bytes'};
    const row={id:'fixture-subscription'};
    let attempts=0,posts=0,records=0,trace=null,state='pending';
    const store={
      paused:()=>false,reannounceQueued:()=>{}, due:()=>['pending','failed'].includes(state)?[item]:[],
      startAttempt:()=>{attempts++;return {attempt_id:'fixture-attempt'};},
      db:{prepare:()=>({get:()=>row})},subscriptionActive:()=>true,mayAct:()=>true,
      subscriptionSecret:()=>null,eventResult:()=>{},
      finishAttempt:(id,attempt,next)=>{assert.equal(id,item.id);assert.equal(attempt,'fixture-attempt');state=next;},
    };
    const dependencies={
      delivering:false,quiescing:()=>false,store,redeliveryLimits:{},crashAt:()=>false,
      httpsIpLiteral:()=>false,workerWakeBodyRefusal:()=>false,webhookAckBinding:()=>null,
      callbackEnvironment:()=>null,ackLedger:{key:()=>null,record:()=>{records++;}},
      observeWebhookAcceptance:()=>'send',ordinaryWebhookWake:()=>ordinary,
      sendWebhook:async()=>{posts++;return {status};},phaseTrace:{wake:entry=>{
        trace=entry.state;if(traceFails) throw Error('fixture trace unavailable');
      }},
      WEBHOOK_TRANSPORT_UNSUPPORTED:transport.WEBHOOK_TRANSPORT_UNSUPPORTED,
      webhookFailureState:transport.webhookFailureState,log:()=>{},
    };
    const keys=Object.keys(dependencies);
    const drain=new Function(...keys,`${drainSource}\nreturn drain;`)(...Object.values(dependencies));
    await drain();
    const expected=status===204?'delivered':!ordinary||traceFails&&ordinary?'uncertain'
      :status===410||status===413?'suppressed':'failed';
    assert.equal(state,expected,`HTTP ${status} ordinary=${ordinary} traceFails=${traceFails}`);
    assert.equal(trace,status===204?'delivered':ordinary?'failed':'uncertain');
    assert.equal(records,status===204?1:0);
    if(state==='uncertain') {await drain();assert.equal(posts,1);assert.equal(attempts,1);}
  }
});
