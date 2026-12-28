// Node24. Real Store lifecycle facts; no synthesized protocol events.
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {spawn} from 'node:child_process';
import {EventEmitter,once} from 'node:events';
import {runInNewContext} from 'node:vm';
import http from 'node:http';
import {fixtureEnv} from '../src/test-support/fixture-env.mjs';
import {adminSocketPath} from '../src/admin-socket.mjs';
import {migrateDurableWaiters,createDurableWaiters} from '../src/durable-waiters.mjs';
import { withConsumer } from './lib/test-consumer.mjs';
const dir=mkdtempSync(join(tmpdir(),'waiter-native-')),file=join(dir,'store.sqlite');
let now=Date.UTC(2026,0,1),store;
try {
  const open=()=>new Store(file,{now:()=>now});
  store=open();
  const payload={schema_version:1,request_id:'native-waiters',brief:'Offline waiter regression',
    inputs:[],execution_scope:'read-only',expected_output:'fixture'};
  const owner='fixture-owner',subject='fixture-subject',job=payload.request_id;
  // Select a real result consumer; the Store's current admission contract requires one.
  const submitArgs=[payload,{mode:'none'},null,owner,false,null,'normal',null,payload,null,'dot','worker'];
  submitArgs[28]='owner-digest'; // consumer, after w2Horizon
  store.submit(...submitArgs);
  const claim=store.claim(job,'fixture',subject,10,null,'dot','waiter-acquisition',10000);
  const schema=store.db.prepare('PRAGMA user_version').get().user_version;
  store.transaction(()=>migrateDurableWaiters(store.db));
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,schema);
  const events=()=>store.db.prepare('SELECT rowid AS native_seq,* FROM lifecycle_events WHERE request_id=? ORDER BY rowid').all(job);
  // Identity and sequence derive only from durable native rows, never timestamps.
  // Keep native type/reason; do not rename notes into answers or ACK into consumed.
  const readEvents=({job,afterSeq})=>store.db.prepare('SELECT rowid AS native_seq,* FROM lifecycle_events WHERE request_id=? AND rowid>? ORDER BY rowid')
    .all(job,afterSeq).map(row=>({id:'native-lifecycle:'+row.native_seq,job:row.request_id,seq:row.native_seq,native:{...row}}));
  const create=()=>createDurableWaiters({db:store.db,clock:()=>now,
    authorize:c=>{try{store.owner(c.job,c.owner);return true;}catch{return false;}},
    readEvents,predicates:{
      terminal:e=>e.native.type==='completed'||e.native.type==='cancelled',
      question:e=>e.native.type==='waiting'&&e.native.reason?.startsWith('question:ask:')===true,
      answer:e=>e.native.type==='waiting'&&e.native.reason?.startsWith('question:answer:')===true
    }});
  let waiters=create();
  const cursor=events().at(-1).native_seq,deadline=now+500;
  const a={job,owner,waiter:'A',key:'register-A',predicate:'terminal',afterSeq:cursor,expiresAt:deadline};
  const b={...a,waiter:'B',key:'register-B'};
  const q={...a,waiter:'Q',key:'register-Q',predicate:'question'};
  const answer={...a,waiter:'ANSWER',key:'register-answer',predicate:'answer'};
  for(const w of [a,b,q,answer])store.transaction(()=>waiters.register(w));
  assert.deepEqual(store.transaction(()=>waiters.register(a)),a);
  assert.throws(()=>store.transaction(()=>waiters.register({...a,afterSeq:0})),/registration_conflict/);
  store.progress(job,claim.claim_id,'Working on fixture',subject,false,'dot');
  store.askQuestion(job,claim.claim_id,'q1','Which fixture?',subject,'dot');
  store.transaction(()=>{waiters.materialize(a);waiters.materialize(q);});
  assert.equal(waiters.inbox(a).length,0);
  assert.equal(waiters.inbox(q).length,1);
  const beforeNote=events();
  store.owner(job,owner);store.note(job,'Ordinary owner note, not a structured answer.');
  assert.deepEqual(events(),beforeNote,'ordinary note must not be invented as answer lifecycle');
  store.transaction(()=>waiters.materialize(answer));
  assert.deepEqual(waiters.inbox(answer),[]);
  store.owner(job,owner);store.answerQuestion(job,'q1','Fixture A');
  store.transaction(()=>waiters.materialize(answer));
  assert.equal(waiters.inbox(answer).length,1);
  // The question parked the asking run: release is its stop proof, and the successor run consumes the answer.
  store.releaseWorkerClaim(job,claim.claim_id,claim.epoch,undefined,{subject,worker:'dot'});
  const resumed=store.claim(job,'fixture',subject,10,null,'dot','waiter-acquisition-2',10000);
  store.consumeAnswer(job,resumed.claim_id,'q1',subject,'dot');
  // The successor's claim already delivered the earlier note, so a fresh note is the unread one.
  store.owner(job,owner);store.note(job,'Ordinary owner note after the successor started.');
  const deferred=store.transaction(()=>store.finishOnce(job,resumed.claim_id,'completed','fixture','native result',subject,null,'dot'));
  assert.equal(deferred.deferred,true,'an unread ordinary note defers completion');
  assert.equal(store.get(job).report,null);
  assert.deepEqual(waiters.inbox(a),[],'a deferred finish creates no terminal delivery');
  store.markNotesSeen(job,subject,'dot');
  const beforeFinish=events();
  assert.throws(()=>store.transaction(()=>{
    store.finishOnce(job,resumed.claim_id,'completed','fixture','native result',subject,null,'dot');
    waiters.materialize(a);waiters.materialize(b);
    throw Error('rollback-finish-and-inboxes');
  }),/rollback-finish-and-inboxes/);
  assert.deepEqual(events(),beforeFinish);
  assert.equal(store.get(job).report,null);
  assert.deepEqual(waiters.inbox(a),[]);
  const result=store.transaction(()=>{
    const done=store.finishOnce(job,resumed.claim_id,'completed','fixture','native result',subject,null,'dot');
    assert.equal(waiters.materialize(a).added,1);
    assert.equal(waiters.materialize(b).added,1);
    return done;
  });
  const [da]=waiters.inbox(a),[db]=waiters.inbox(b);
  assert.equal(da.eventId,db.eventId);assert.notEqual(da.delivery,db.delivery);
  const nativeCompleted=events().find(e=>e.type==='completed');
  assert.equal(da.eventSeq,nativeCompleted.native_seq);
  assert.deepEqual(da.fact.native,{...nativeCompleted});
  assert.equal(store.get(job).report.receipt_id,result.receipt_id);
  const nativeBeforeAck=JSON.stringify({events:events(),report:store.get(job).report,delivery:store.get(job).delivery});
  assert.throws(()=>store.transaction(()=>waiters.ack({...a,delivery:db.delivery})),/delivery_not_found/);
  const ack=store.transaction(()=>waiters.ack({...a,delivery:da.delivery}));
  assert.deepEqual(store.transaction(()=>waiters.ack({...a,delivery:da.delivery})),ack);
  assert.equal(waiters.inbox(a).length,0);assert.equal(waiters.inbox(b).length,1);
  assert.equal(JSON.stringify({events:events(),report:store.get(job).report,delivery:store.get(job).delivery}),nativeBeforeAck);
  assert.equal(events().some(e=>e.type==='consumed'),false,'waiter ACK is not native job consumption');
  store.db.close();store=open();waiters=create();
  assert.equal(waiters.inbox(a).length,0);assert.equal(waiters.inbox(b).length,1);
  assert.throws(()=>waiters.inbox({...b,owner:'wrong-owner'}),/unauthorized/);
  const atEnd={...a,waiter:'AFTER',key:'after-result',afterSeq:nativeCompleted.native_seq};
  store.transaction(()=>waiters.register(atEnd));
  assert.equal(store.transaction(()=>waiters.materialize(atEnd)).added,0);
  now=deadline;
  assert.throws(()=>store.transaction(()=>waiters.register({...a,waiter:'EXPIRED',key:'expired'})),/waiter_expired/);
  assert.deepEqual(store.transaction(()=>waiters.materialize(b)),{expired:true,added:0});
  assert.equal(waiters.inbox(b).length,1,'expiry preserves committed pending delivery');
  assert.throws(()=>store.transaction(()=>{
    waiters.ack({...b,delivery:db.delivery});throw Error('rollback-ack');
  }),/rollback-ack/);
  assert.equal(waiters.inbox(b).length,1);
  console.log('real Store durable waiter component integration passed; HTTP/T36 unqualified');
} finally {store?.db.close();rmSync(dir,{recursive:true,force:true});}

// Two simultaneous owner waits share a terminal result, not an exclusive waiter slot.
if (!process.argv.includes('--store-only')) {
{
  const home=mkdtempSync(join(tmpdir(),'owner-wait-http-'));
  const env=fixtureEnv(home,{DOT_BRIDGE_PORT:'0',DOT_BRIDGE_BIND_HOST:'127.0.0.1',
    DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_T3_DRY_RUN:'1'});
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:new URL('..',import.meta.url),env,stdio:['ignore','pipe','pipe']});
  const exited=once(child,'exit');
  let log='',port;
  child.stderr.on('data',chunk=>{log+=chunk;});
  child.stdout.on('data',chunk=>{log+=chunk;port=Number(/MCP listening on 127\.0\.0\.1:(\d+)/.exec(log)?.[1]);});
  const until=async(predicate,label,attempts=120)=>{
    for(let i=0;i<attempts;i++){if(await predicate())return;await new Promise(r=>setTimeout(r,25));}
    throw Error(label);
  };
  try {
    // A real bridge needs several seconds to open its stores on a busy host; wait for it to listen, and say what it printed if it never does.
    await until(()=>port||child.exitCode!==null,'fixture bridge did not start',1200);
    assert.ok(port,'fixture bridge did not start: '+log);
    const homes=['dalan','dot-bridge'];
    const socketPath=homes.map(x=>adminSocketPath(join(home,'.local','share',x))).find(existsSync);
    assert.ok(socketPath,'fixture admin socket is available');
    const envFile=homes.map(x=>join(home,'.config',x,'env')).find(existsSync);
    const secret=/^BRIDGE_PATH_SECRET=(.+)$/m.exec(readFileSync(envFile,'utf8'))[1];
    const owner='synthetic-waiter-test-owner',job='req_multi_owner_wait';
    const admin=(route,payload)=>new Promise((resolve,reject)=>{
      const req=http.request({socketPath,path:route,method:payload?'POST':'GET',
        headers:{'x-owner-capability':owner,'content-type':'application/json'}},res=>{
        let body='';res.on('data',chunk=>body+=chunk);
        res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(body)}));
      });req.on('error',reject);req.setTimeout(5000,()=>req.destroy(Error('fixture wait timeout')));
      req.end(payload?JSON.stringify(withConsumer(route,payload)):undefined);
    });
    const call=async(name,args)=>{
      const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',
        headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
      const result=(await r.json()).result;assert.equal(result.isError,false);
      return JSON.parse(result.content[0].text);
    };
    assert.equal((await admin('/submit',{delivery:'none',owner_token:owner,assignment:{
      request_id:job,schema_version:1,brief:'Synthetic concurrent wait test',inputs:[],expected_output:'One result',execution_scope:'read-only'
    }})).status,200);
    const grant=await call('claim',{request_id:job,claimant:'fixture-worker'});
    const first=admin('/wait?id='+job+'&timeout=4');
    const second=admin('/wait?id='+job+'&timeout=4');
    first.catch(()=>{});second.catch(()=>{});
    await until(async()=>(await admin('/status')).body.owner_waiter_count===2,'two waits must attach');
    await call('finish',{request_id:job,claim_id:grant.claim_id,outcome:'completed',summary:'one final summary',result:'fixture'});
    const replies=await Promise.all([first,second]);
    assert.deepEqual(replies.map(x=>[x.status,x.body.status,x.body.report_summary]),
      [[200,'finished','one final summary'],[200,'finished','one final summary']]);
  } finally {child.kill('SIGKILL');await exited;rmSync(home,{recursive:true,force:true});}
}

// Exercise the actual server wait handlers with controlled storage and a deferred destination.
{
  const src=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const begin=src.indexOf('const terminalWaiters=new Map();');
  const end=src.indexOf('// Stored only for this process',begin);
  assert.ok(begin>=0&&end>begin);
  const breakBegin=src.indexOf('function activeBreakWait(row');
  const breakEnd=src.indexOf('function hostCheckSummary(',breakBegin);
  assert.ok(breakBegin>=0&&breakEnd>breakBegin);
  const handlers=src.slice(breakBegin,breakEnd)+src.slice(begin,end)+'\n;({attachTerminalWaiter,attachWaiter})';
  const replies=[], timers=[], attributed=[], logged=[];
  let consumedCalls=0;
  const waiters=new Map();
  let status='claimed', failRecord=false, failBreakRead=false, now=0, activeBreak=null;
  let enteredDestination=false, resumeDestination;
  const destination=new Promise(resolve=>{resumeDestination=resolve;});
  const store={
    verificationSettling:()=>false,
    requesterRelationshipEnded:()=>false,
    get:id=>({request_id:id,target_worker:'dot',status,delivery_mode:'none'}),
    holdingBreak:()=>{if(failBreakRead)throw Error('synthetic break storage fault');return activeBreak;},
    recordFetched(){if(failRecord)throw Error('synthetic storage fault');},
    recordConsumed(){consumedCalls++;},
    continuingAttribution(id){attributed.push(id);return {};},
    ownerQuestionFields:()=>({}),
  };
  const {attachTerminalWaiter,attachWaiter}=runInNewContext(handlers,{
    store,waiters,performance:{now:()=>now},ownerWaitResponses:{check:()=>true,current:()=>true},requesterStatus:status=>status,verificationFields:()=>({}),requesterReadyLook:()=>({}),log:entry=>logged.push({...entry}),queuedRepositoryBlocker:()=>null,sealing:()=>false,
    breakWaitReply:()=>({status:'break',report_summary:'worker usage break'}),
    destinations:{for(){enteredDestination=true;return destination;}},
    json:(res,code,value)=>replies.push([code,value.status,value.report_summary]),
    waitSummary:()=>({status,report_summary:'one final summary'}),
    setTimeout(fn){timers.push(fn);return {unref(){}};},clearTimeout(){},
  });
  const req=new EventEmitter(), res=new EventEmitter();
  waiters.set('storage-fault',{}); // somebody waits already
  attachTerminalWaiter(req,res,'storage-fault',1000,true);
  assert.equal(timers.length,1);
  status='finished';failRecord=true;
  timers.shift()();
  // The reply is built and sent first; the read is marked only after the response finished (row r091-doc-parent-foreground-stop).
  // A storage fault in that mark neither changes the reply nor consumes the result: it is logged and a later wait retries.
  assert.deepEqual(replies.shift(),[200,'finished','one final summary']);
  assert.equal(req.listenerCount('aborted'),0);
  waiters.clear();
  assert.deepEqual(logged,[]);
  res.emit('finish');
  assert.deepEqual(JSON.stringify(logged),JSON.stringify([{kind:'wait_read_mark_failed',request_id:'storage-fault'}]));
  assert.equal(consumedCalls,0,'a failed read mark must not consume the result');

  status='claimed';failRecord=false;
  const waiting=attachWaiter(Object.assign(new EventEmitter(),{headers:{}}),new EventEmitter(),'pending-destination',1000,true);
  assert.equal(enteredDestination,true);
  status='finished';
  resumeDestination({});
  await waiting;
  assert.deepEqual(replies.shift(),[200,'finished','one final summary']);
  assert.equal(waiters.size,0);
  assert.equal(timers.length,0);

  status='claimed';activeBreak={id:'fixture-break'};
  const breakReq=new EventEmitter(),breakRes=new EventEmitter();
  waiters.set('break-at-deadline',{}); // somebody waits already
  attachTerminalWaiter(breakReq,breakRes,'break-at-deadline',1000,true);
  assert.equal(timers.length,1);
  now=1001;timers.shift()();
  assert.deepEqual(replies.shift(),[200,'break','worker usage break']);
  assert.equal(breakReq.listenerCount('aborted'),0);

  failBreakRead=true;
  const faultReq=new EventEmitter(),faultRes=new EventEmitter();
  waiters.set('break-read-fault',{}); // somebody waits already
  attachTerminalWaiter(faultReq,faultRes,'break-read-fault',1000,true);
  assert.equal(timers.length,1);
  now=2002;assert.doesNotThrow(()=>timers.shift()());
  assert.deepEqual(replies.shift(),[200,'timeout',null]);
  assert.equal(faultReq.listenerCount('aborted'),0);
  assert.equal(faultRes.listenerCount('close'),0);
  assert.deepEqual(attributed,['break-at-deadline','break-read-fault']);
}
// A failed summary must not consume a result or strand the notification claim.
{
  const src=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const from=src.indexOf('const terminalWaiters=new Map();');
  const to=src.indexOf('// Stored only for this process',from);
  const notifyFrom=src.indexOf('function notifyAttachedWaiter(');
  const notifyTo=src.indexOf('// Cancel queued assignments',notifyFrom);
  assert.ok(from>=0&&to>from&&notifyFrom>=0&&notifyTo>notifyFrom);
  const handlers=src.slice(notifyFrom,notifyTo)+src.slice(from,to)+'\n;({attachTerminalWaiter,attachWaiter,notifyAttachedWaiter})';
  for(const path of ['secondary','immediate','post-destination','deadline','attention']) {
    const replies=[],timers=[],waiters=new Map(),calls=[];
    let status=path==='immediate'?'finished':'claimed',failSummary=true,offerAttention=false;
    const report={status:'finished',report_summary:'original report',outcome:'provider_refusal',report_result:'exact refusal text'};
    const store={
      verificationSettling:()=>false,
      requesterRelationshipEnded:()=>false,
      ownerQuestionFields:()=>({}),
      get:()=>({request_id:'fixture',status,target_worker:'dot',delivery_mode:'none'}),
      recordFetched:()=>calls.push('fetched'),
      recordConsumed:()=>calls.push('consumed'),
      claimWaiterDelivery:()=>offerAttention?{id:'fixture-delivery'}:null,
      releaseWaiterDelivery:()=>calls.push('released'),
      settleWaiterDelivery:()=>calls.push('settled'),
      continuingAttribution:()=>({}),
    };
    let resolveDestination;
    const destination=path==='post-destination'?new Promise(resolve=>{resolveDestination=resolve;}):{};
    const {attachTerminalWaiter,attachWaiter,notifyAttachedWaiter}=runInNewContext(handlers,{
      store,waiters,performance:{now:()=>0},queuedRepositoryBlocker:()=>null,activeBreakWait:()=>null,sealing:()=>false,admittedInFlight:0,
      ownerWaitResponses:{check:()=>true,current:()=>true},requesterStatus:status=>status,verificationFields:()=>({}),requesterReadyLook:()=>({}),log:()=>{},
      destinations:{for:()=>destination},readEnv:()=>undefined,runDrain:()=>{},
      json:(res,code,value)=>{replies.push([code,value]);res.emit('finish');},
      waitSummary:()=>{if(failSummary){failSummary=false;throw Error('fixture summary read failed');}return report;},
      setTimeout(fn){timers.push(fn);return {unref(){}};},clearTimeout(){},
    });
    const request=()=>Object.assign(new EventEmitter(),{headers:{}}), response=()=>new EventEmitter();
    if(path==='immediate') await assert.rejects(attachWaiter(request(),response(),'fixture',1000),/fixture summary read failed/);
    else if(path==='post-destination') {
      const attached=attachWaiter(request(),response(),'fixture',1000);
      status='finished';resolveDestination({});
      await assert.rejects(attached,/fixture summary read failed/);
    } else if(path==='secondary') {
      waiters.set('fixture',{});
      attachTerminalWaiter(request(),response(),'fixture',1000,true);
      waiters.delete('fixture');
      status='finished';timers.shift()();
    } else {
      await attachWaiter(request(),response(),'fixture',1000);
      status='finished';
      if(path==='attention'){offerAttention=true;notifyAttachedWaiter('fixture');}
      else timers.shift()();
    }
    assert.deepEqual(calls,path==='attention'?['released']:[],path+' left consumption and delivery intact');
    assert.equal(waiters.size,0,path+' detached the failed waiter');
    await attachWaiter(request(),response(),'fixture',1000,false);
    assert.deepEqual(replies.at(-1),[200,report],path+' preserves typed refusal');
    assert.equal(calls.filter(c=>c==='consumed').length,0,path+' peek is not consumption');
    await attachWaiter(request(),response(),'fixture',1000,true);
    assert.deepEqual(replies.at(-1),[200,report],path+' can retry the result');
    assert.equal(calls.filter(c=>c==='consumed').length,1,path+' consumes exactly once');
  }
}
await import('./protocol-delivery-driver-test.mjs');

}
