import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseRequiredCapabilities} from './execution.mjs';
import {createNativeToolAdmission, createToolProof} from './native-tool-proof.mjs';
import {Store} from './store.mjs';
import {parseWorkers} from './workers.mjs';
import {withConsumer} from './test-support/fixture-consumer.mjs';

const plain=id=>({schema_version:1,request_id:id,brief:'A synthetic read job.',inputs:[],expected_output:'short report',execution_scope:'read-only'});
const owner='fixture-owner';
const search='web_search', fetch='web_fetch', both=[search,fetch];
const origin='fixture-only';
const base=Date.parse('2026-09-18T12:00:00Z');
const profile=parseWorkers({default_execution:'none',workers:{dot:{capabilities:both},older:{}}},{builtin:true});
const generationKey='subject:local-principal';

function fixture(t, issuer=true, extraOptions={}) {
  let now=base, generation=1, nonce=0;
  const route=()=>({id:'dot',realm:'fixture-realm',generation,adapterRevision:'fixture-adapter',catalogRevision:'fixture-catalog'});
  const proof=createToolProof({now:()=>now,ttlMs:100,nonce:()=>String(++nonce),
    issuer:issuer?async challenge=>({...challenge,markerVerified:true,origin}):null});
  // Strict resolver, the contract in native-tool-proof.mjs: undefined is the
  // current route only (submit/owner/wake), generationKey is that exact
  // credential's route (list/claim), anything else has no route. A lax
  // resolver returning a stale generation for undefined would mask a submit
  // that queues a job no claim can grant.
  const nativeToolAdmission=createNativeToolAdmission({proof,declaredFor:worker=>profile.workers.get(worker)?.capabilities,
    routeFor:(worker,key)=>worker==='dot'&&(key===undefined||key===generationKey)?route():null});
  const malformedLogged=[];
  const store=new Store(':memory:',{now:()=>now,workers:profile,nativeToolAdmission,
    onMalformedRequiredCapabilities:id=>malformedLogged.push(id),...extraOptions});
  t.after(()=>store.db.close());
  // Every fixture submit names its consumer, as a product submit does; since
  // the 0.9.84 cutover a consumerless submit is refused consumer_required.
  const submit=(id,required=null,worker='dot',payload=plain(id))=>
    store.submit(...withConsumer(Store,[payload,{mode:'none'},null,owner,false,null,'normal',null,payload,null,worker,'none','none',required],'owner-digest'));
  return {store,proof,route,submit,malformedLogged,advance:ms=>{now+=ms;},rotate:()=>{generation++;},
    verify:tool=>proof.observe(route(),tool,both)};
}

test('separate public retrieval requirements are additive and owner declarations are not proof',t=>{
  assert.deepEqual(parseRequiredCapabilities([search]),[search]);
  assert.deepEqual(parseRequiredCapabilities([fetch]),[fetch]);
  assert.deepEqual(parseRequiredCapabilities([search,fetch,search]),[fetch,search]);
  assert.throws(()=>parseRequiredCapabilities(['other_web_tool']),/invalid required_capabilities/);
  assert.deepEqual([...profile.workers.get('dot').capabilities],both);
  const {store,submit}=fixture(t,false);
  assert.deepEqual(store.nativeToolStatus('dot',[search]),[{capability:search,state:'unverified'}]);
  assert.deepEqual(store.nativeToolStatus('older',[search]),[{capability:search,state:'undeclared'}]);
  assert.throws(()=>submit('no_search_tool',[search]),{code:'required_tool_unavailable',required_tools:[search]});
  assert.equal(store.hasAssignment('no_search_tool'),false);
  submit('older_plain_job',null,'older');
  assert.ok(store.listPending('older',{generation:generationKey}).some(row=>row.request_id==='older_plain_job'));
  assert.equal(store.claim('older_plain_job','fixture-worker','local-principal',1,null,'older').assignment.request_id,'older_plain_job');
});

test('all requirements, same candidate and exact current credential are checked before any payload offer',async t=>{
  const f=fixture(t);
  await f.verify(search);
  assert.throws(()=>f.submit('search_and_fetch',both),{code:'required_tool_unavailable',required_tools:[fetch]});
  await f.verify(fetch);
  f.submit('search_and_fetch',both);
  assert.deepEqual(f.store.listPending('older',{generation:generationKey}),[]);
  assert.deepEqual(f.store.listPending('dot',{generation:'unexpected-credential'}),[]);
  assert.throws(()=>f.store.listPending('dot',{generation:null}),{code:'principal_unverified'});
  assert.deepEqual(f.store.ordinaryBatchReady('dot',1,'unexpected-credential'),[]);
  assert.equal(f.store.ordinaryBatchReady('dot',1,generationKey)[0].request_id,'search_and_fetch');
  const grant=f.store.claim('search_and_fetch','fixture-worker','local-principal',1,null,'dot');
  assert.equal(grant.assignment.request_id,'search_and_fetch');
});

test('expiry at the boundary hides the payload but keeps owned queued state and refuses a fresh claim',async t=>{
  const f=fixture(t);
  await f.verify(search);
  f.submit('expired_read_tool',[search]);
  assert.equal(f.store.listPending('dot',{generation:generationKey})[0].request_id,'expired_read_tool');
  f.advance(100);
  const before=f.store.get('expired_read_tool');
  assert.equal(before.status,'queued');
  assert.deepEqual(f.store.nativeToolStatus('dot',[search]),[{capability:search,state:'unverified'}]);
  assert.deepEqual(f.store.listPending('dot',{generation:generationKey}),[]);
  assert.deepEqual(f.store.ordinaryBatchReady('dot',1,generationKey),[]);
  assert.throws(()=>f.store.claim('expired_read_tool','fixture-worker','local-principal',1,null,'dot'),{code:'required_tool_unavailable'});
  const after=f.store.get('expired_read_tool');
  assert.equal(after.claim,undefined);
  assert.equal(after.valid_until,before.valid_until);
  assert.equal(after.status,'queued');
  assert.equal(after.report,null);
});

test('a provider generation change discards old proof without moving an existing job',async t=>{
  const f=fixture(t);
  await f.verify(fetch);
  f.submit('rotated_read_tool',[fetch]);
  f.rotate();
  assert.throws(()=>f.store.claim('rotated_read_tool','fixture-worker','local-principal',1,null,'dot'),{code:'required_tool_unavailable'});
  assert.equal(f.store.get('rotated_read_tool').target_worker,'dot');
  assert.equal(f.store.get('rotated_read_tool').claim,undefined);
  await f.verify(fetch);
  assert.equal(f.store.claim('rotated_read_tool','fixture-worker','local-principal',1,null,'dot').assignment.request_id,'rotated_read_tool');
});

test('undefined connection is the current route only: stale-generation proof refuses submit, another credential cannot claim',async t=>{
  const f=fixture(t);
  await f.verify(search);
  // Submit (undefined) and owner status judge the current verified route.
  assert.deepEqual(f.store.nativeToolStatus('dot',[search]).map(x=>x.state),['verified_until']);
  f.submit('current_route_job',[search]);
  // Claim/list judge the exact generation: another credential sees no proof.
  assert.deepEqual(f.store.listPending('dot',{generation:'subject:other-principal'}),[]);
  assert.throws(()=>f.store.claim('current_route_job','fixture-worker','other-principal',1,null,'dot'),{code:'required_tool_unavailable'});
  assert.equal(f.store.get('current_route_job').status,'queued');
  // After a generation change the only proof is stale: submit refuses rather
  // than queueing a job no claim could grant, and owner status agrees.
  f.rotate();
  assert.deepEqual(f.store.nativeToolStatus('dot',[search]),[{capability:search,state:'unverified'}]);
  assert.throws(()=>f.submit('stale_route_job',[search]),{code:'required_tool_unavailable',required_tools:[search]});
  assert.equal(f.store.hasAssignment('stale_route_job'),false);
  // Null/false connections never resolve a route.
  assert.deepEqual(f.store.nativeToolStatus('dot',[search],null),[{capability:search,state:'unverified'}]);
  assert.deepEqual(f.store.nativeToolStatus('dot',[search],false),[{capability:search,state:'unverified'}]);
});

test('wake surfaces do not wake a worker for a job it cannot see',async t=>{
  const f=fixture(t,true,{connectionIsLive:()=>true});
  await f.verify(search);
  f.submit('wake_tool_job',[search]);
  assert.equal(f.store.hasQueuedFor(['dot']),true);
  assert.equal(f.store.hasWakeFor('dot'),true);
  f.store.subscribe('fixture-sub','http://127.0.0.1/hook','fixture-signing-value',new Date(base+3600_000).toISOString(),'local-principal','dot',{builtin:true,issuer:'fixture',connection_id:'fixture-connection',connection:{worker:'dot'}});
  const wakes=()=>f.store.db.prepare("SELECT count(*) n FROM notifications WHERE request_id='wake_tool_job'").get().n;
  const before=wakes();
  // Proof expires: list hides the job, and every wake path goes quiet too.
  f.advance(100);
  assert.deepEqual(f.store.listPending('dot',{generation:generationKey}),[]);
  assert.equal(f.store.hasQueuedFor(['dot']),false);
  assert.equal(f.store.hasWakeFor('dot'),false);
  assert.equal(f.store.queueEvent('wake_tool_job',{id:'fixture-sub'},true),null);
  const pendingWake=f.store.db.prepare("SELECT id,state FROM notifications WHERE request_id='wake_tool_job' ORDER BY rowid DESC LIMIT 1").get();
  assert.equal(f.store.startAttempt(pendingWake.id,null),null,'a wake queued while verified is held once proof expires');
  assert.equal(f.store.db.prepare('SELECT state FROM notifications WHERE id=?').get(pendingWake.id).state,'pending');
  assert.deepEqual(f.store.rewakeCandidates('fixture-sub').map(row=>row.request_id),[]);
  assert.equal(wakes(),before);
  // Fresh proof wakes again through the same paths.
  await f.verify(search);
  assert.equal(f.store.hasQueuedFor(['dot']),true);
  assert.ok(f.store.startAttempt(pendingWake.id,null),'the held wake sends once proof is fresh again');
  f.store.db.prepare("UPDATE notifications SET state='delivered' WHERE request_id='wake_tool_job'").run();
  assert.ok(f.store.queueEvent('wake_tool_job',{id:'fixture-sub'},true));
});

test('malformed capability rows are logged and shown separately; only public-tool rows fail closed',async t=>{
  const f=fixture(t);
  await f.verify(search);
  f.submit('malformed_plain_job',null);
  f.submit('malformed_tool_job',[search]);
  const corrupt=(id,value)=>f.store.db.prepare('UPDATE assignments SET required_capabilities=? WHERE request_id=?').run(value,id);
  corrupt('malformed_plain_job','{"legacy":true}');
  corrupt('malformed_tool_job','["web_search",');
  // Non-tool malformed row: visible, claimable, logged once, shown separately.
  assert.ok(f.store.listPending('dot',{generation:generationKey}).some(row=>row.request_id==='malformed_plain_job'));
  assert.equal(f.store.hasQueuedFor(['dot']),true,'the plain malformed job still wakes its worker');
  const plainRead=f.store.get('malformed_plain_job');
  assert.equal(plainRead.required_capabilities_malformed,true);
  assert.deepEqual(plainRead.required_capabilities,[]);
  assert.equal(f.store.claim('malformed_plain_job','fixture-worker','local-principal',1,null,'dot').assignment.request_id,'malformed_plain_job');
  // Public-tool malformed row: hidden and refused even with verified proof.
  assert.ok(!f.store.listPending('dot',{generation:generationKey}).some(row=>row.request_id==='malformed_tool_job'));
  assert.throws(()=>f.store.claim('malformed_tool_job','fixture-worker','local-principal',1,null,'dot'),{code:'required_tool_unavailable',required_tools:[search]});
  const toolRead=f.store.get('malformed_tool_job');
  assert.equal(toolRead.required_capabilities_malformed,true);
  assert.deepEqual(toolRead.required_capabilities,[search]);
  assert.equal(toolRead.status,'queued');
  assert.deepEqual([...f.malformedLogged].sort(),['malformed_plain_job','malformed_tool_job']);
});
test('ten gated wakes do not delay later ordinary notifications',async t=>{
  const f=fixture(t,true,{connectionIsLive:()=>true});
  await f.verify(search);
  for(let i=0;i<10;i++) f.submit('review_wait_'+i,[search]);
  f.submit('review_ordinary',null);
  for(let i=0;i<11;i++){
    const id=i===10?'review_ordinary':'review_wait_'+i;
    const sub='review-sub-'+i;
    f.store.subscribe(sub,'http://127.0.0.1/hook'+i,'fixture-signing-value',new Date(base+3600_000).toISOString(),'local-principal','dot',{builtin:true,issuer:'fixture',connection_id:'fixture-connection',connection:{worker:'dot'}});
    f.store.queueEvent(id,{id:sub},true);
    assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM notifications WHERE request_id=? AND subscription_id=?').get(id,sub).n,1);
  }
  f.store.db.prepare("UPDATE notifications SET state='delivered'").run();
  for(let i=0;i<11;i++) f.store.db.prepare("UPDATE notifications SET state='pending',next_at=? WHERE request_id=? AND subscription_id=?").run(i,i===10?'review_ordinary':'review_wait_'+i,'review-sub-'+i);
  f.advance(100);
  const due=f.store.due();
  assert.ok(due.some(row=>row.request_id==='review_ordinary'),'a persistently gated prefix must not monopolize the delivery batch');
  assert.deepEqual(due.map(row=>row.request_id),['review_ordinary']);
  assert.ok(f.store.startAttempt(due[0].id,null),'the later ordinary wake can proceed');
  const held=f.store.db.prepare("SELECT id,request_id,state,attempts FROM notifications WHERE state='pending' AND subscription_id LIKE 'review-sub-%' AND request_id LIKE 'review_wait_%' ORDER BY next_at").all();
  assert.equal(held.length,10);
  for(const row of held) {
    assert.equal(f.store.startAttempt(row.id,null),null,'a direct send still rechecks exact proof');
    assert.equal(row.state,'pending');
    assert.equal(row.attempts,0);
  }
  assert.deepEqual(f.store.due(),[],'held rows cannot spin through the batch');
  await f.verify(search);
  const restored=f.store.due();
  assert.deepEqual(restored.map(row=>row.id),held.map(row=>row.id),'new proof restores the existing queue rows');
  assert.ok(f.store.startAttempt(restored[0].id,null));
  assert.equal(f.store.startAttempt(restored[0].id,null),null,'the existing notification has only one attempt');
});

test('an owner read is enough to log a malformed capability row exactly once',async t=>{
  const f=fixture(t);
  await f.verify(search);
  f.submit('malformed_read_first',[search]);
  f.store.db.prepare('UPDATE assignments SET required_capabilities=? WHERE request_id=?').run('["web_search",','malformed_read_first');
  assert.deepEqual(f.malformedLogged,[]);
  const job=f.store.get('malformed_read_first');
  assert.deepEqual(job.required_capabilities,[search]);
  assert.equal(job.required_capabilities_malformed,true);
  assert.deepEqual(f.malformedLogged,['malformed_read_first']);
  assert.equal(f.store.get('malformed_read_first').required_capabilities_malformed,true);
  assert.deepEqual(f.store.listPending('dot',{generation:generationKey}),[]);
  assert.deepEqual(f.malformedLogged,['malformed_read_first'],'later owner and worker reads share the diagnostic dedupe');
});

test('due visits bounded ordered pages, reaches ordinary work and revisits refreshed proof',async t=>{
  const f=fixture(t,true,{connectionIsLive:()=>true});
  await f.verify(search);await f.verify(fetch);
  f.submit('paged_gated_job',[search]);f.submit('paged_middle_job',[fetch]);f.submit('paged_ordinary_job',null);
  const gated=140, ordinary=12, ids=[];
  function insert(i,req) {
    const sub='page-sub-'+i;
    f.store.subscribe(sub,'http://127.0.0.1/fixture'+i,'fixture-signing-value',
      new Date(base+3600_000).toISOString(),'local-principal','dot',
      {builtin:true,issuer:'fixture',connection_id:'fixture-connection',connection:{worker:'dot'}});
    const id=f.store.queueEvent(req,{id:sub},true);
    assert.ok(id);
    f.store.db.prepare('UPDATE notifications SET next_at=? WHERE id=?').run(i,id);
    return id;
  }
  for(let i=0;i<gated+ordinary;i++)
    ids.push(insert(i,i===20?'paged_middle_job':i<gated?'paged_gated_job':'paged_ordinary_job'));
  // Subscription setup also creates normal catch-up rows; retain only the
  // intentionally ordered notices in this discriminator.
  f.store.db.prepare("UPDATE notifications SET state='delivered' WHERE id NOT IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids));
  f.advance(100);
  let examined=0;
  for(const name of ['workerWakeProofReady','workerWakeSourceReady']) {
    const original=f.store[name].bind(f.store);
    f.store[name]=(...args)=>{examined++;return original(...args);};
  }
  const poll=()=>{examined=0;const due=f.store.due();assert.ok(examined<=74,'unavailable history must not monopolize one poll: '+examined);return due;};
  assert.deepEqual(poll(),[]);
  await f.verify(fetch); // A formerly held older row is now behind the cursor.
  const arrival=insert(gated+ordinary,'paged_ordinary_job');
  f.store.db.prepare("UPDATE notifications SET state='delivered' WHERE subscription_id=? AND id<>?").run('page-sub-'+(gated+ordinary),arrival);
  assert.deepEqual(poll(),[]);
  const first=poll();
  assert.deepEqual(first.map(row=>row.id),ids.slice(gated,gated+10),'ordinary work beyond the held prefix is reached in age order');
  for(const row of first) assert.ok(f.store.startAttempt(row.id,null));
  const remainder=poll();
  assert.deepEqual(remainder.map(row=>row.id),ids.slice(gated+10),'the ready rows beyond the dispatch cap cannot be skipped; a later arrival does not extend the current pass');
  for(const row of remainder) assert.ok(f.store.startAttempt(row.id,null));
  assert.equal(f.store.db.prepare('SELECT attempts FROM notifications WHERE id=?').get(arrival).attempts,0);
  assert.deepEqual(poll().map(row=>row.id),[ids[20]],'the wrap revisits proof that refreshed behind the cursor');
  assert.equal(f.store.startAttempt(ids[0],null),null,'send-time proof check is independent of scheduling');
  await f.verify(search);
  const restored=poll();
  assert.deepEqual(restored.slice(0,9).map(row=>row.id),ids.slice(0,9),'new proof reopens the oldest held notices before the cursor');
  assert.equal(restored.length,10);
  assert.ok(ids.indexOf(restored[9].id)>=16,'one proved tail row keeps its turn even after the head recovers');
  f.advance(100);
  assert.equal(f.store.startAttempt(restored[0].id,null),null,'a returned row does not retain proof after it expires');
  assert.deepEqual({...f.store.db.prepare('SELECT state,attempts FROM notifications WHERE id=?').get(ids[0])},{state:'pending',attempts:0});
});
