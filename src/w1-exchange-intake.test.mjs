import assert from 'node:assert/strict';
import { test } from 'node:test';

// v3 W1 (target-architecture-v3.md ~632): W1 may exchange at most one released worker slot after intake commits and
// actual prior effects are stopped/fenced; an intake receipt is not stop proof.
// Store-level joint proof of the W1 exchange ledger and the W5 pending intake. Nothing here starts a process,
// opens a socket or touches the real workspace folder.
process.env.DALAN_WORKSPACE_ROOT='/fixture-w1-exchange-intake';
const { Store }=await import('./store.mjs');
const { Workspace }=await import('./workspace.mjs');
const BASE='1'.repeat(40), SUBJECT='fixture-subject', STAMP='2026-01-01T00:00:00.000Z', DIFF='2'.repeat(64);

function fixture(t) {
  // Capacity 1: the finishing job holds the only lane, so a queued job can start only if that lane is released.
  const store=new Store(':memory:',{now:()=>Date.parse(STAMP),capacity:1}),session=store.db.createSession();
  t.after(()=>{session.close();store.db.close();});
  const submit=id=>{
    const data={schema_version:1,request_id:id,brief:'Inert exchange fixture',execution_scope:'implementation',
      expected_output:'fixture only',inputs:[{github_repo:'fixture/patches',base_sha:BASE}]};
    store.submit(data,{mode:'none'},null,SUBJECT,false,null,'normal',null,data,null,'dot','host');
  };
  submit('finisher');submit('queued');
  const held=store.claim('finisher','fixture',SUBJECT,store.capacity,null,'dot','fixture-finisher',60000);
  // An older effect of the same claim is not proved stopped (stop_verified=0).
  store.db.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified)
    VALUES('older','finisher',?,'default',?,'interrupted',?,0)`).run(held.claim_id,DIFF,STAMP);
  const workspace=Object.create(Workspace.prototype);
  workspace.store=store;workspace.activeChecks=new Set();
  const finish=()=>store.finish('finisher',held.claim_id,'completed','An offline candidate','Exact fictional result',SUBJECT,null,'dot',null,
    rollback=>workspace.snapshotPendingFinishInTransaction('finisher',held.claim_id,SUBJECT,'dot',rollback),null,[]);
  // Mirrors the server's disposeFinishExchange (src/server.mjs:1627-1637): a refused hand-off with no free lane is 'held'.
  const dispose=(row,job)=>{
    const key=row.finish_key,x=store.w1Exchanges;
    if(job) return x.dispose(key,'granted',job.request_id);
    const free=store.laneState(SUBJECT,'dot',store.limits.laneCapacity??6,store.capacity).free_lanes;
    return x.dispose(key,free<=0?'held':'no_matching_work');
  };
  // The server's hand-off asks Store.claim for the queued job; capacity_full is its refusal.
  const handoff=()=>{
    try { return store.claim('queued','fixture',SUBJECT,store.capacity,null,'dot','fixture-queued',60000); }
    catch(error) { return error; }
  };
  return {store,held,finish,dispose,handoff};
}

test('ExchangeIntake: a finish stored while an older effect is unverified holds the slot, then grants once it is stopped',t=>{
  const f=fixture(t),x=f.store.w1Exchanges;
  assert.equal(f.store.freeLanes(SUBJECT),0,'before the finish the only lane is charged');
  const receipt=f.finish();
  assert.equal(receipt.terminal,true);
  assert.equal(f.store.get('finisher').report.receipt_id,receipt.receipt_id,'the intake committed');
  const row=x.open({requestId:'finisher',claimId:f.held.claim_id,epoch:f.held.epoch,worker:'dot',subject:SUBJECT});
  assert.equal(x.mayGrant(row),true);
  assert.equal(f.store.freeLanes(SUBJECT),0,'an intake receipt is not stop proof: the slot stays charged');
  const refused=f.handoff();
  assert.equal(refused instanceof Error,true);
  assert.equal(refused.code,'capacity_full');
  assert.equal(f.store.get('queued').status,'queued');
  assert.equal(f.dispose(row,null),true);
  assert.equal(x.get(row.finish_key).disposition,'held');
  assert.equal(x.get(row.finish_key).taken_request_id,null);
  // Stop proof is the only thing that releases the slot; a later pull may then take the queued job.
  f.store.db.prepare("UPDATE check_jobs SET stop_verified=1 WHERE id='older'").run();
  assert.equal(f.store.freeLanes(SUBJECT),1);
  const granted=f.handoff();
  assert.equal(granted instanceof Error,false,String(granted?.message));
  assert.equal(f.store.get('queued').status,'claimed');
  assert.equal(f.store.freeLanes(SUBJECT),0,'exactly one slot was exchanged');
  assert.equal(x.get(row.finish_key).disposition,'held','the closed exchange row is not rewritten');
});
