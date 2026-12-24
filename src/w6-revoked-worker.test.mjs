import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runInNewContext} from 'node:vm';
import {Store} from './store.mjs';
import {homeOwnerTokens} from './owner-capability.mjs';
import {publicOwnerDenial} from './requester-advice.mjs';
import {parseWorkers} from './workers.mjs';

const requester='fixture-requester-bearer';
const held='fixture-revoked-held', queued='fixture-revoked-queued', done='fixture-before-revoke';
const secret='fixture-owner-separate-proof-0123456789abcdef';
const worker='dot',subject='fixture-worker-subject',connection='fixture-connection';
function fixture(t,{connected=false}={}) {
  const dir=mkdtempSync(join(tmpdir(),'dal-w6-scope-')),ownerSecretFile=join(dir,'secret');
  writeFileSync(ownerSecretFile,secret,{mode:0o600});
  let live=true;
  const profile=parseWorkers({workers:{dot:{}}},{builtin:true,builtinConnectionIds:()=>live?[connection]:[]});
  const store=new Store(':memory:',{ownerSecretFile,...(connected?{workers:profile,destinationProfile:()=>profile}:{})});
  if(connected)store.connectionIsLive=id=>live&&id===connection;
  t.after(()=>{store.db.close();rmSync(dir,{force:true,recursive:true});});
  const relation='fixture-link';
  store.db.prepare(`INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at)
    VALUES(?, '["requester"]', ?, 'service_native','retained_native','none',?)`).run(relation,worker,store.stamp());
  const submit=id=>{
    const data={schema_version:1,request_id:id,brief:'Inert fixture',inputs:[],expected_output:'One report',execution_scope:'read-only'};
    return store.submit(data,{mode:'none'},null,requester);
  };
  const conn=connected?connection:null;
  const claim=id=>store.claim(id,'fixture',subject,8,null,worker,'acq-'+id,60_000,null,conn);
  const finish=(id,c,text='fixture text',token=conn)=>store.finish(id,c.claim_id,'completed','fixture summary',text,subject,null,worker,null,
    ()=>{if(text==='late-private')throw new Error('late capture must not happen');return null;},token);
  return {store,relation,submit,claim,finish,close:()=>{live=false;}};
}

test('worker removal fences exact old grants even when settling their jobs fails',t=>{
  const f=fixture(t);
  f.submit(done);
  const old=f.claim(done);const accepted=f.finish(done,old,'committed result');
  f.submit(held);f.submit(queued);
  const grant=f.claim(held),cancel=f.store.cancelInTransaction.bind(f.store);
  f.store.cancelInTransaction=(id,...args)=>{
    if(id===held||id===queued)throw new Error('inert fixture settlement unavailable');
    return cancel(id,...args);
  };
  const outcome=f.store.settleRevokedWorkerJobsReport({worker});
  assert.deepEqual(new Set(outcome.held.map(x=>x.request_id)),new Set([held,queued]));
  assert.equal(f.store.get(held).status,'claimed');
  assert.throws(()=>f.finish(held,grant,'late-private'),{code:'worker_authority_revoked'});
  assert.throws(()=>f.finish(held,grant,'late-private','foreign-connection'),/^Error: invalid claim$/);
  assert.equal(f.store.mayAct(worker,queued),false,'same worker name must not reopen a revoked job');
  assert.throws(()=>f.claim(queued),/assignment not found/);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM late_evidence').get().n,0);
  assert.equal(f.store.get(done).report.receipt_id,accepted.receipt_id);
  assert.equal(f.store.get(done).report.result,'committed result');
  assert.equal(f.store.get(held).compute_stopped,false);
  f.store.workerEnrollmentLive=()=>false;
  assert.throws(()=>f.submit('fixture-unenrolled-new'),{code:'worker_authority_revoked'});
  f.store.workerEnrollmentLive=()=>true;
  assert.equal(f.submit('fixture-reenrolled-new').status,'queued');
  assert.equal(f.store.mayAct(worker,queued),false,'enrollment only permits genuinely new work');
});

test('inaccessible old connection cannot supply late bytes or hints, a retained worker may report after requester revocation',t=>{
  const revoked=fixture(t,{connected:true});
  revoked.submit(held);
  const old=revoked.claim(held);
  revoked.store.settleRevokedWorkerJobsReport({worker});
  revoked.close();
  assert.throws(()=>revoked.finish(held,old,'late-private'),/^Error: invalid claim$/);
  assert.equal(revoked.store.db.prepare('SELECT count(*) n FROM late_evidence').get().n,0);
  const retained=fixture(t);
  retained.submit(held);const exact=retained.claim(held);
  retained.store.endRelationship(retained.relation);
  assert.throws(()=>retained.finish(held,exact,'late-private'),/audit evidence only/);
  assert.equal(retained.store.get(held).report,null);
  assert.equal(retained.store.db.prepare('SELECT result FROM late_evidence WHERE request_id=?').get(held).result,'late-private');
  assert.equal(retained.store.get(held).compute_stopped,false);
});

test('old requester readback and unsent return stop, while current W2 owner and recorded old effect survive',t=>{
  const f=fixture(t);
  f.submit(done);const old=f.claim(done);const accepted=f.finish(done,old,'original requester result');
  const notification=f.store.db.prepare('SELECT id FROM notifications WHERE request_id=? AND kind=\'wait\'').get(done);
  const add=f.store.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at,state,uncertain_reason) VALUES(?,'t3',?,?,?,?)");
  add.run('fixture-effect-in-flight',done,f.store.stamp(),'uncertain','accepted-unknown fixture');
  const before=f.store.db.prepare("SELECT * FROM notifications WHERE id='fixture-effect-in-flight'").get();
  assert.equal(f.store.readW2Inbox(done,requester).state,'terminal');
  f.store.endRelationship(f.relation);
  for(const operation of [()=>f.store.owner(done,requester),()=>f.store.readW2Inbox(done,requester),()=>f.store.submit(
    {schema_version:1,request_id:done,brief:'Inert fixture',inputs:[],expected_output:'One report',execution_scope:'read-only'},{mode:'none'},null,requester)]) {
    assert.throws(operation,error=>error.owner_access_unavailable===true&&!error.message.includes(done));
  }
  const current=homeOwnerTokens(secret,done)[0];
  assert.throws(()=>f.store.owner(done,current),error=>error.owner_access_unavailable===true,'no general role expansion');
  assert.equal(f.store.readW2Inbox(done,current).receipt_id,accepted.receipt_id);
  assert.equal(f.store.db.prepare('SELECT state FROM notifications WHERE id=?').get(notification.id).state,'suppressed');
  assert.deepEqual(f.store.db.prepare("SELECT * FROM notifications WHERE id='fixture-effect-in-flight'").get(),before);
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const wait=source.slice(source.indexOf('function waitSummary('),source.indexOf('function notifyAttachedWaiter('));
  const refused=runInNewContext(wait+'\nwaitSummary(done)',{done,publicOwnerDenial,store:f.store});
  assert.deepEqual(JSON.parse(JSON.stringify(refused)),publicOwnerDenial());
  assert.doesNotMatch(JSON.stringify(refused),/original requester result|fixture-before-revoke/);
});

test('live roster removal refuses old claim effects before any durable settlement',t=>{
  const f=fixture(t,{connected:true});
  f.submit(held);
  const grant=f.claim(held);
  let enrollment=false;
  f.store.workerEnrollmentLive=()=>enrollment;
  const assertNoEffect=code=>{
    assert.throws(()=>f.finish(held,grant,'late-private'),{code});
    assert.throws(()=>f.store.assertWorkerConnection(held,grant.claim_id,subject,worker,connection),{code});
    const claim=f.store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(held);
    assert.throws(()=>f.store.assertMutationConnection(held,claim,connection),{code});
    assert.equal(claim.state,'active');
    f.store.lentRunHoldingClaim=()=>true;
    assert.equal(f.store.hasWorkingLentClaim(claim),true,'missing effect authority is not stop evidence for a still-connected run');
    assert.equal(f.store.get(held).report,null);
    assert.equal(f.store.get(held).compute_stopped,false);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM worker_authority_fences').get().n,0);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM late_evidence').get().n,0);
  };
  assertNoEffect('worker_authority_revoked');
  assert.throws(()=>f.finish(held,grant,'late-private','foreign'),/^Error: invalid claim$/);
  enrollment=null;
  assertNoEffect('worker_authority_unconfirmed');
  f.store.workerEnrollmentLive=()=>{throw new Error('private inaccessible roster');};
  assertNoEffect('worker_authority_unconfirmed');
  assert.throws(()=>f.finish(held,grant,'late-private'),error=>!error.message.includes('private inaccessible'));
  f.store.workerEnrollmentLive=()=>true;
  assert.equal(typeof f.finish(held,grant,'current retained worker').receipt_id,'string');
});

test('a mediated tool write paused before dispatch rechecks worker enrollment',async t=>{
  const {createToolRegistry}=await import('./tool-registry.mjs');
  const f=fixture(t);
  let enrolled=true,calls=0;
  f.store.workerEnrollmentLive=()=>enrolled;
  const ready=Promise.withResolvers(),unpause=Promise.withResolvers();
  const registry=createToolRegistry({store:f.store,handlers:{echo:{run:()=>{calls++;return {fixture:'not a real effect'};}}},
    hooks:{afterIdempotencyLookup:()=>{ready.resolve();return unpause.promise;}}});
  registry.register({name:'fixture_write',description:'Inert write sentinel',class:'write',
    inputSchema:{type:'object',properties:{}},handler:{kind:'echo'}});
  registry.grant('fixture_write',worker);
  const call=registry.callTool({worker,tool:'fixture_write',class:'write',args:{},
    schema_hash:registry.listTools(worker).tools[0].schema_hash,idempotency_key:'fixture-raced'});
  const refused=assert.rejects(call,{code:'worker_authority_revoked'});
  await ready.promise;
  enrolled=false;
  unpause.resolve();
  await refused;
  assert.equal(calls,0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM tool_idempotency').get().n,0);
});

test('worker remove CLI distinguishes a durable fence receipt from a failed or mismatched response',async()=>{
  const source=readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
  const fn=source.slice(source.indexOf('async function workerAddRemove('),source.indexOf('function workerSetup()'));
  // Replace only the unrelated presentation import; all actions and paths below are inert.
  const run=runInNewContext(fn.replace("await import('../src/service.mjs')","fixtureService")+'\nworkerAddRemove',
    {path:{join:()=>'/unused'},fs:{existsSync:()=>false},home:'/fixture',removeWorker:()=>{},forgetWakeAddress:()=>{},ownCommands:text=>text,
      fixtureService:{serviceRestartCommand:()=>null}});
  const input=reply=>({action:'remove',name:worker,file:'/unused',root:'/unused',operator:()=>null,
    request:async url=>{if(url==='/worker/removed'){if(reply instanceof Error)throw reply;return reply;}throw new Error('fixture no connection');}});
  for(const reply of [new Error('not observed'),{worker:'unrelated',fence_status:'recorded',fenced:[],held:[]},{worker,fenced:[],held:[]}]) {
    const result=await run(input(reply));
    assert.equal(result.fence_status,'unconfirmed');
    assert.match(result.text,/Keep this worker out of the roster/);
    assert.match(result.text,/does not prove any run stopped/);
  }
  assert.equal((await run(input({worker,fence_status:'recorded',fenced:[],held:[]}))).fence_status,'recorded');
});

test('an unsent registered post stays pending while roster revocation or uncertainty blocks dispatch',async t=>{
  const {createToolRegistry,createT3PostHandler}=await import('./tool-registry.mjs');
  const f=fixture(t);
  let enrolled=false,calls=0;
  f.store.workerEnrollmentLive=()=>enrolled;
  const handler=createT3PostHandler({store:f.store,post:()=>{calls++;}});
  const registry=createToolRegistry({store:f.store,handlers:{t3_post:handler}});
  registry.register({name:'fixture_post',description:'Inert deferred post',class:'write',handler:{kind:'t3_post',thread_id:'fixture'},
    inputSchema:{type:'object',properties:{kind:{type:'string'},text:{type:'string'}},required:['kind','text']}});
  registry.grant('fixture_post',worker);
  f.store.db.prepare('INSERT INTO tool_outbox(tool,worker,kind,text,created_at,thread_id) VALUES(?,?,?,?,?,?)')
    .run('fixture_post',worker,'question','private fixture body',f.store.stamp(),'fixture');
  assert.equal(await handler.flushDue(),0);
  enrolled=null;
  assert.equal(await handler.flushDue(),0);
  assert.equal(calls,0);
  const row=f.store.db.prepare('SELECT sent_at,uncertain_at FROM tool_outbox').get();
  assert.equal(row.sent_at,null); assert.equal(row.uncertain_at,null);
});
