import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Webhook} from 'standardwebhooks';
import {Store} from './store.mjs';
import {parseWorkers} from './workers.mjs';
import {dispatchWorkerWake,webhookHeaders} from './webhooks.mjs';
import {parseWorkerWakeCloudEvents} from './worker-wake-wire.mjs';

const subscription='sub_'+'a'.repeat(32), other='sub_'+'b'.repeat(32);
const config=JSON.stringify({subscription_id:subscription,connection_id:'fixture-binding-1',source:'fixture-source-01'});
const client={issuer:'fixture',subject:'fixture-subject',client_id:'fixture-client',connection_id:'fixture-binding-1'};
const workers=parseWorkers({workers:{sample:{connections:[{issuer:client.issuer,subject:client.subject,client_id:client.client_id}]}},default_execution:'none'});
const key='whsec_'+Buffer.alloc(32,11).toString('base64'),url='https://callback.invalid/fixture';
const reportId='fixture_dispatch_job';
const assignment={request_id:reportId,schema_version:1,brief:'Notify café ☕ without changing route',inputs:[],execution_scope:'read-only',expected_output:'One observation'};
const withFixture=async (f,run)=>{
  const dir=mkdtempSync(join(tmpdir(),'worker-wake-wire-'));
  const open=profile=>new Store(join(dir,'bridge.db'),{workers,workerWakeCloudEvents:profile});
  let store=open(f);
  try{
    await run({get store(){return store;},restart(profile){store.db.close();store=open(profile);}});
  }finally{store.db.close();rmSync(dir,{recursive:true,force:true});}
};
const submit=store=>store.submit(assignment,{mode:'none'},null,'fixture owner',false,null,'normal',null,assignment,null,'sample');
const subscribe=(store,id=subscription,binding=client,expires=new Date(Date.now()+120_000).toISOString())=>
  store.subscribe(id,url,key,expires,client.subject,'sample',binding);
const begin=store=>{const item=store.due()[0];assert(item);const started=store.startAttempt(item.id,null);assert(started);return started;};
const capture=(records,timestamp=String(Math.floor(Date.now()/1000)))=>async(to,secret,id,sub,body,{contentType})=>{
  records.push({to,body,headers:webhookHeaders(secret,id,sub,body,timestamp,contentType)});
  return {status:200,body:''};
};

test('default, other subscription, and mismatched connection preserve exact ordinary wire',async()=>{
  for(const [profile,id,binding] of [[null,subscription,client],
    [parseWorkerWakeCloudEvents(config),other,client],
    [parseWorkerWakeCloudEvents(config),subscription,{...client,connection_id:'fixture-binding-2'}]]){
    await withFixture(profile,async fixture=>{
      const store=fixture.store;subscribe(store,id,binding);submit(store);
      const item=begin(store),seen=[];
      await dispatchWorkerWake(store,item,capture(seen));
      const expected=JSON.stringify({eventId:item.id,name:'assignment.available',timestamp:JSON.parse(item.body).timestamp,
        data:{request_id:reportId,title:assignment.brief},cursor:null});
      assert.equal(seen[0].body,expected);
      assert.equal(seen[0].headers['content-type'],'application/json');
      assert.equal(seen[0].to,url);
    });
  }
});

test('verified opt-in dispatches signed structured bytes; a lost reply retries the same ID and exact UTF-8 after restart',async()=>{
  await withFixture(parseWorkerWakeCloudEvents(config),async fixture=>{
    subscribe(fixture.store);submit(fixture.store);
    const first=begin(fixture.store),seen=[];
    const receiver=async (...args)=>{await capture(seen)(...args);throw Error('fixture reply lost');};
    await assert.rejects(dispatchWorkerWake(fixture.store,first,receiver),/reply lost/);
    fixture.store.finishAttempt(first.id,first.attempt_id,'failed','fixture reply lost');
    fixture.store.db.prepare('UPDATE notifications SET next_at=0 WHERE id=?').run(first.id);
    // A policy change affects new events, not already committed retry bytes.
    fixture.restart(null);
    const retry=begin(fixture.store);
    await dispatchWorkerWake(fixture.store,retry,capture(seen,String(Math.floor(Date.now()/1000)+1)));
    assert.notEqual(first.attempt_id,retry.attempt_id);
    assert.equal(retry.id,first.id);
    const event=JSON.parse(first.body);
    assert.deepEqual(event,{specversion:'1.0',id:first.id,source:'urn:dalan:worker-wake:fixture-source-01',
      type:'dev.dalan.worker.assignment.available',time:event.time,datacontenttype:'application/json',
      data:{request_id:reportId,title:assignment.brief}});
    assert.equal(event.time,new Date(event.time).toISOString());
    const verifier=new Webhook(key);
    for(const entry of seen){
      const wire=Buffer.from(entry.body);
      assert.deepEqual(verifier.verify(wire,entry.headers),event);
      assert.equal(entry.to,url);
      assert.equal(entry.body,first.body);
      assert.equal(entry.headers['webhook-id'],first.id);
      assert.equal(entry.headers['Idempotency-Key'],first.id);
      assert.equal(entry.headers['X-MCP-Subscription-Id'],subscription);
      assert.equal(entry.headers['content-type'],'application/cloudevents+json');
      assert.equal(entry.headers['content-length'],wire.length);
    }
    assert.notEqual(seen[0].headers['webhook-signature'],seen[1].headers['webhook-signature']);
  });
});

test('operator config never creates authority; missing, expired or revoked binding makes zero invocations',async()=>{
  for(const mode of ['absent','expired','revoked']){
    await withFixture(parseWorkerWakeCloudEvents(config),async fixture=>{
      const store=fixture.store,seen=[];
      if(mode!=='absent')subscribe(store,subscription,client,mode==='expired'?new Date(Date.now()-1000).toISOString():undefined);
      submit(store);
      if(mode==='revoked'){
        const item=begin(store);
        store.unsubscribe(subscription);
        assert.throws(()=>dispatchWorkerWake(store,item,capture(seen)),/authority_lost/);
      }else assert.deepEqual(store.due(),[]);
      assert.deepEqual(seen,[]);
    });
  }
  await withFixture(parseWorkerWakeCloudEvents(config),async fixture=>{
    const store=fixture.store,seen=[];
    subscribe(store);submit(store);
    await dispatchWorkerWake(store,begin(store),async (...args)=>{
      const {canSend}=args.at(-1);
      assert.equal(canSend(),true);
      store.unsubscribe(subscription); // authority changes after an asynchronous destination check
      assert.equal(canSend(),false);
      if(canSend())await capture(seen)(...args);
    });
    assert.deepEqual(seen,[]);
  });
  assert.throws(()=>parseWorkerWakeCloudEvents(config.replace('fixture-source-01','https://somewhere.invalid')),/invalid_worker/);
  assert.throws(()=>parseWorkerWakeCloudEvents(config.replace('source','destination')),/invalid_worker/);
});
