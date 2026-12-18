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
