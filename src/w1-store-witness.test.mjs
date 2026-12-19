// v3 W1.3 rows W1-35, W1-36, W1-37: the Store is the one writer of W1 charge state. A second connection or a raw sqlite3
// writer cannot insert, change or delete claims and holds, and history cannot be deleted or backdated.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Store } from './store.mjs';
import { ownerIssuerFingerprint } from './w1-retirement.mjs';
import { W1_PROTECTED_WRITES } from './w1-store-witness.mjs';
import { poolStatus } from './w1-pool.mjs';

import { scratchDir } from './test-support/scratch.mjs';
const home=scratchDir('dalan-w1-witness-');
const MIN=60000,HOUR=3600000;
const base={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:HOUR,laneCapacity:3,rewakeMs:90000,rewakeWindowMs:2*HOUR,breakSilenceMs:20*MIN,breakProbeMs:30*MIN,maxClaimsPerHour:30,maxToolCallsPerHour:330,maxResponseBytesPerHour:2500000,maxDispatchPerHour:30,providerPhysicalCeiling:{['dot']:8}};
const payload=id=>({schema_version:1,request_id:id,brief:`witness ${id}`,inputs:[],expected_output:'findings',execution_scope:'read-only'});
let n=0;
// opaque: the hold's fence refusal is one the bridge cannot clear (as for a native protocol job), so expiry holds the claim.
function fixture({opaque=true}={}) {
  const clock={now:Date.parse('2026-12-14T00:00:00.000Z')};
  const file=join(home,`s${n++}.db`);
  const s=new Store(file,{now:()=>clock.now,capacity:3,limits:base,ownerIssuer:ownerIssuerFingerprint('fixture-operator-key')});
  if(opaque) s.fenceRefusal=()=>'native_protocol_job';
  s.startedMs=clock.now-HOUR;
  return {s,clock,file};
}
const claim=(s,id,acq)=>s.claim(id,'dot','local-principal',3,null,'dot',acq);
const submit=(s,id)=>s.submit(payload(id),{mode:'none'},'','owner');
const raw=file=>new DatabaseSync(file);
// A second connection has no witness function at all; the Store's own connection meets the transition rules in the triggers.
const refused=(db,sql,...args)=>assert.throws(()=>db.prepare(sql).run(...args),/no such function: w1_|requires|retained|append-only|keeps|cannot|advance|immutable|must/,sql);
function heldClaim(s,clock,id) {
  submit(s,id); const c=claim(s,id,`acq-${id}`);
  clock.now+=HOUR+MIN;
  assert.deepEqual(s.sweepStaleLeases().held,[id]);
  return c;
}

test('a second connection cannot insert, update or delete claims or holds, though it can read them', ()=>{
  const {s,clock,file}=fixture();
  const c=heldClaim(s,clock,'a');
  const other=raw(file);
  try {
    assert.equal(other.prepare('SELECT count(*) n FROM claims').get().n,1,'reads are open');
    refused(other,"UPDATE claims SET state='abandoned' WHERE request_id='a'");
    refused(other,'UPDATE claims SET lease_deadline_at=? WHERE request_id=?','2099-01-01T00:00:00.000Z','a');
    refused(other,'DELETE FROM claims WHERE request_id=?','a');
    refused(other,"INSERT INTO claims(request_id,claimant,claim_id,claimed_at) VALUES('x','x','x','2026-12-14T00:00:00.000Z')");
    refused(other,'UPDATE stop_unproved_holds SET resolved_at=?,resolution=? WHERE request_id=?','2026-12-14T03:00:00.000Z','stop_proved','a');
    refused(other,'DELETE FROM stop_unproved_holds WHERE request_id=?','a');
    refused(other,"INSERT INTO stop_unproved_holds(request_id,claim_id,epoch,worker,subject,reason,held_at) VALUES('a','zz',9,'dot','s','r','2030-01-01T00:00:00.000Z')");
    refused(other,"UPDATE w1_debt_reviews SET state='retained' WHERE request_id='a'");
    refused(other,"UPDATE w1_retirement_policy SET enabled=1");
    refused(other,"INSERT INTO w1_retirement_policy(pool,generation,updated_at,updated_by) VALUES('dot',1,'2026-12-14T00:00:00.000Z','operator')");
    refused(other,"UPDATE w1_pools SET cap_k=64");
  } finally { other.close(); }
  const row=s.db.prepare('SELECT state,epoch,claim_id FROM claims WHERE request_id=?').get('a');
  assert.deepEqual({...row},{state:'active',epoch:1,claim_id:c.claim_id},'nothing changed');
  assert.equal(s.db.prepare('SELECT resolved_at FROM stop_unproved_holds WHERE request_id=?').get('a').resolved_at,null);
});

test('the Store still runs claim, finish, lease expiry hold, cancel and retirement', ()=>{
  const {s,clock}=fixture();
  submit(s,'done'); const c=claim(s,'done','acq-done');
  assert.ok(s.finish('done',c.claim_id,'completed','done','result').receipt_id);
  submit(s,'gone'); claim(s,'gone','acq-gone');
  s.cancel('gone','owner stop');
  const held=heldClaim(s,clock,'held');
  assert.equal(s.db.prepare('SELECT resolved_at FROM stop_unproved_holds WHERE request_id=?').get('held').resolved_at,null);
  s.setRetirementPolicy('dot',{generation:0,actor:'operator',enabled:true});
  const review=s.db.prepare("SELECT * FROM w1_debt_reviews WHERE request_id='held'").get();
  clock.now=Date.parse(review.cooling_until)+MIN;
  const out=s.retire(review.review_id,{actor:'operator',generation:1,issuer:s.ownerIssuer});
  assert.equal(out.review.state,'retired_risk_accepted');
  // M-087: retirement settles the job terminal; its held epoch stays on the record and no takeover follows.
  assert.equal(s.db.prepare("SELECT status FROM assignments WHERE request_id='held'").get().status,'cancelled');
  assert.equal(s.db.prepare("SELECT epoch FROM claims WHERE request_id='held'").get().epoch,held.epoch);
});

test('every charge transition leaves an append-only log row with its previous state', ()=>{
  const {s,clock,file}=fixture();
  const c=heldClaim(s,clock,'a');
  const log=s.db.prepare('SELECT * FROM w1_store_witness_log WHERE request_id=? ORDER BY seq').all('a').map(r=>r.operation);
  assert.deepEqual(log,['claim_grant','hold_open']);
  s.releaseWorkerClaim('a',c.claim_id,c.epoch,'giving it back');
  claim(s,'a','acq-2');
  const ops=s.db.prepare('SELECT operation,previous_epoch,epoch,witness FROM w1_store_witness_log WHERE request_id=? ORDER BY seq').all('a');
  assert.ok(ops.some(r=>r.operation==='claim_takeover'&&r.previous_epoch===1&&r.epoch===2));
  assert.ok(ops.every(r=>['store_transaction','store_connection'].includes(r.witness)));
  assert.ok(ops.some(r=>r.operation==='hold_resolve'));
  refused(s.db,"UPDATE w1_store_witness_log SET operation='x'");
  refused(s.db,'DELETE FROM w1_store_witness_log');
  const other=raw(file);
  try { refused(other,"INSERT INTO w1_store_witness_log(at,witness,operation,subject_table,request_id) VALUES('t','w','o','claims','a')"); } finally { other.close(); }
});

test('history cannot be deleted or backdated, and generations only move forward', ()=>{
  const {s,clock}=fixture();
  heldClaim(s,clock,'a');
  refused(s.db,'DELETE FROM claims WHERE request_id=?','a');
  refused(s.db,'DELETE FROM stop_unproved_holds WHERE request_id=?','a');
  refused(s.db,'DELETE FROM w1_debt_reviews WHERE request_id=?','a');
  refused(s.db,'DELETE FROM w1_pool_audit');
  refused(s.db,"UPDATE claims SET epoch=0 WHERE request_id='a'");
  refused(s.db,"UPDATE claims SET epoch=epoch+2,claim_id='zz' WHERE request_id='a'");
  refused(s.db,"UPDATE claims SET epoch=epoch+1 WHERE request_id='a'");
  refused(s.db,"UPDATE claims SET claimed_at='2020-01-01T00:00:00.000Z' WHERE request_id='a'");
  refused(s.db,"UPDATE stop_unproved_holds SET held_at='2020-01-01T00:00:00.000Z' WHERE request_id='a'");
  refused(s.db,"UPDATE stop_unproved_holds SET epoch=9 WHERE request_id='a'");
  refused(s.db,"UPDATE stop_unproved_holds SET resolved_at='2020-01-01T00:00:00.000Z',resolution='stop_proved' WHERE request_id='a'");
  refused(s.db,"UPDATE w1_debt_reviews SET decided_at='2020-01-01T00:00:00.000Z',state='retained' WHERE request_id='a'");
  // A resolved hold (not a returned holder) is immutable.
  s.db.prepare("UPDATE stop_unproved_holds SET resolved_at=?,resolution='owner_released',resolved_by='owner' WHERE request_id='a'").run(s.stamp());
  refused(s.db,"UPDATE stop_unproved_holds SET resolution='stop_proved' WHERE request_id='a'");
  refused(s.db,"UPDATE stop_unproved_holds SET resolved_at=NULL,resolution=NULL WHERE request_id='a'");
  // Retirement policy: one generation step, no backdating, owner authority, only inside the configuration witness.
  s.setRetirementPolicy('dot',{generation:0,actor:'operator',enabled:true});
  refused(s.db,"UPDATE w1_retirement_policy SET enabled=0,generation=generation+1,updated_by='operator',updated_at='2030-01-01T00:00:00.000Z'");
  refused(s.db,"UPDATE w1_pools SET generation=generation+5");
  assert.equal(s.retirementPolicy('dot').generation,1);
  // The trusted-time high-water only moves forward.
  s.settlement.readClock();
  const hw=s.db.prepare('SELECT high_water_ms h FROM settlement_clock WHERE id=1').get();
  if(hw) { refused(s.db,'UPDATE settlement_clock SET high_water_ms=? WHERE id=1',hw.h-1); refused(s.db,'DELETE FROM settlement_clock'); }
  else assert.ok(s.db.prepare("SELECT 1 FROM sqlite_master WHERE name='w1_clock_high_water_forward'").get(),'the high-water guard is installed');
});

test('an owner configuration write needs owner authority and the expected generation', ()=>{
  const {s}=fixture();
  assert.throws(()=>s.setRetirementPolicy('dot',{generation:0,actor:'worker',enabled:true}),/not_owner/);
  s.setRetirementPolicy('dot',{generation:0,actor:'owner',enabled:true});
  assert.throws(()=>s.setRetirementPolicy('dot',{generation:0,actor:'owner',enabled:false}),/stale_generation/);
  assert.equal(s.retirementPolicy('dot').enabled,true);
  // Even with the Store's own handle, a row written without the configuration witness or under another authority is refused.
  refused(s.db,"INSERT INTO w1_retirement_policy(pool,generation,updated_at,updated_by) VALUES('zz',1,'2026-12-14T00:00:00.000Z','operator')");
});

test('the inventory names a guard that exists for every protected table', ()=>{
  const {s}=fixture();
  const triggers=new Set(s.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map(r=>r.name));
  for(const entry of W1_PROTECTED_WRITES) {
    assert.ok(['store_witness','pool_config','not_guarded'].includes(entry.guard),entry.table);
    assert.ok(entry.writers.length>0&&entry.rules,entry.table);
    if(entry.guard==='not_guarded') continue;
    for(const table of entry.table.split(' / ')) assert.ok([...triggers].some(name=>name.includes(table)),`${table} has a guard trigger`);
  }
});

test('the schema number refuses an older binary that cannot register the witness', ()=>{
  const {s}=fixture();
  assert.ok(s.db.prepare('PRAGMA user_version').get().user_version>=88);
});

test('every W1 table is in the inventory with a guard, and route widths are witnessed', ()=>{
  const {s,file}=fixture();
  const listed=new Set(W1_PROTECTED_WRITES.flatMap(e=>e.table.split(' / ')));
  const tables=s.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'w1\\_%' ESCAPE '\\'").all().map(r=>r.name);
  assert.deepEqual(tables.filter(name=>!listed.has(name)),[],'a W1 table with no inventory entry');
  // Route widths (seat/profile enrollment): the owner witness, one generation step, no backdating, no raw write.
  const set=s.setRouteWidth('dot',2,{evidence:'measured: two starts from one poll',expectedGeneration:0,actor:'operator'});
  assert.equal(set.width,2);
  refused(s.db,"UPDATE w1_route_widths SET width=8 WHERE worker='dot'");
  refused(s.db,"INSERT INTO w1_route_widths(worker,width,generation,evidence,set_by,set_at) VALUES('zz',8,1,'x','operator','2026-12-14T00:00:00.000Z')");
  refused(s.db,"INSERT INTO w1_route_width_audit(worker,generation,width,evidence,actor,at) VALUES('dot',9,8,'x','operator','2026-12-14T00:00:00.000Z')");
  s.withPoolWitness(()=>{
    refused(s.db,"UPDATE w1_route_widths SET width=8,generation=generation+1,set_by='worker:x' WHERE worker='dot'");
    refused(s.db,"UPDATE w1_route_widths SET width=8,generation=generation+5,set_by='operator' WHERE worker='dot'");
    refused(s.db,"UPDATE w1_route_widths SET width=8,generation=generation+1,set_by='operator',set_at='2020-01-01T00:00:00.000Z' WHERE worker='dot'");
  });
  assert.throws(()=>s.setRouteWidth('dot',8,{evidence:'x',expectedGeneration:1,actor:'worker:x'}),/config_authority_required/);
  assert.equal(s.setRouteWidth('dot',null,{expectedGeneration:1,actor:'operator'}).width,1,'the owner write still works');
  // A second connection reaches neither.
  const other=raw(file);
  try {
    refused(other,"UPDATE w1_route_widths SET width=8");
  } finally { other.close(); }
});

// M-133: the inventory names the real allocator-hold writer, and assignments.service_sequence cannot be backdated.
test('service_sequence only moves to a new tail or the order admission sequence', ()=>{
  const {s,file}=fixture();
  const writers=W1_PROTECTED_WRITES.flatMap(e=>e.writers);
  assert.ok(writers.includes('recordAllocatorHold'),'inventory names recordAllocatorHold');
  assert.ok(!writers.includes('openAllocatorHold'),'inventory does not name a missing writer');
  submit(s,'first'); submit(s,'second');
  const seq=id=>s.db.prepare('SELECT service_sequence FROM assignments WHERE request_id=?').get(id).service_sequence;
  const first=seq('first'),second=seq('second');
  assert.ok(second>first);
  const other=raw(file);
  try {
    // A second connection cannot backdate, clear, or invent a sequence; the value is unchanged.
    refused(other,'UPDATE assignments SET service_sequence=? WHERE request_id=?',first,'second');
    refused(other,'UPDATE assignments SET service_sequence=NULL WHERE request_id=?','second');
    refused(other,'UPDATE assignments SET service_sequence=? WHERE request_id=?',second+100,'second');
    assert.equal(seq('second'),second);
    // Even the Store connection cannot backdate outside the tail/admission moves.
    refused(s.db,'UPDATE assignments SET service_sequence=? WHERE request_id=?',first,'second');
    assert.equal(seq('second'),second);
    // A return to queued by any writer still takes a new tail sequence (the enqueue/requeue triggers).
    const c=claim(s,'first','acq-first');
    assert.ok(c.claim_id);
    other.prepare("UPDATE assignments SET status='queued' WHERE request_id='first'").run();
    assert.ok(seq('first')>second,'requeue takes the tail');
  } finally { other.close(); }
  // The pull-order child keeps its admission sequence: order queued and unlinked, child just took the tail.
  s.db.prepare(`INSERT INTO policy_work_orders(work_order_id,request_id,intent_digest,owner_hash,payload,options,routing,approvals,created_at,priority,state)
    VALUES('wo-1','child','d','h','{}','{}','{}','{}','2026-12-14T00:00:00.000Z','normal','queued')`).run();
  const admission=s.db.prepare("SELECT service_sequence FROM policy_work_orders WHERE request_id='child'").get().service_sequence;
  submit(s,'later');
  // Acquisition inserts the child with the order's owner hash, then moves it to the admission sequence.
  const childArgs=[payload('child'),{mode:'none'},'','owner',false,null,'normal',null,payload('child'),null,undefined,null,'host',null,null,null,null,null,'h'];
  childArgs[28]='owner-digest'; childArgs[29]='Read the fixture result.';
  s.transaction(()=>s.submitInTransaction(...childArgs));
  const tail=seq('child');
  assert.ok(tail>admission);
  s.db.prepare('UPDATE assignments SET service_sequence=? WHERE request_id=?').run(admission,'child');
  assert.equal(seq('child'),admission,'admission sequence allowed inside acquisition');
  // Once acquired (order linked), backdating to the admission sequence after a requeue is refused.
  s.db.prepare("UPDATE policy_work_orders SET state='acquired',child_request_id='child' WHERE request_id='child'").run();
  s.db.prepare("UPDATE assignments SET status='claimed' WHERE request_id='child'").run();
  s.db.prepare("UPDATE assignments SET status='queued' WHERE request_id='child'").run();
  assert.ok(seq('child')>tail,'requeue takes a new tail');
  refused(s.db,'UPDATE assignments SET service_sequence=? WHERE request_id=?',admission,'child');
});

// R-060 (v3:210, 240): a raw move of an old row onto the current tail would duplicate the tail sequence and reorder the queue.
test('service_sequence: an old row cannot be moved onto the sequence the tail row already holds', ()=>{
  const {s}=fixture();
  submit(s,'first'); submit(s,'second'); submit(s,'third');
  const seq=id=>s.db.prepare('SELECT service_sequence FROM assignments WHERE request_id=?').get(id).service_sequence;
  const first=seq('first'),tail=seq('third');
  refused(s.db,'UPDATE assignments SET service_sequence=? WHERE request_id=?',tail,'first');
  assert.equal(seq('first'),first,'nothing moved');
  assert.equal(new Set(['first','second','third'].map(seq)).size,3,'sequences stay unique');
  // The writers still take a fresh tail: a claim and return to queued works as before.
  claim(s,'first','acq-first');
  s.db.prepare("UPDATE assignments SET status='queued' WHERE request_id='first'").run();
  assert.ok(seq('first')>tail,'requeue takes a new tail');
});

// R-060 (v3:210, 240): a raw move of a job to a free spot at the back of the queue, a value past the counter that nobody holds, is tied to the counter too.
test('service_sequence: an old row cannot be moved to a free value beyond the queue counter', ()=>{
  const {s}=fixture();
  submit(s,'first'); submit(s,'second');
  const seq=id=>s.db.prepare('SELECT service_sequence FROM assignments WHERE request_id=?').get(id).service_sequence;
  const first=seq('first'),last=s.db.prepare('SELECT last FROM w1_service_counter WHERE singleton=1').get().last;
  for(const free of [last+1,last+1000]) {
    refused(s.db,'UPDATE assignments SET service_sequence=? WHERE request_id=?',free,'first');
    assert.equal(seq('first'),first,'nothing moved');
  }
  assert.equal(s.db.prepare('SELECT last FROM w1_service_counter WHERE singleton=1').get().last,last,'the counter did not move');
  // The same move inside the transaction that bumps the counter to that value is a legitimate new tail.
  s.db.exec('BEGIN IMMEDIATE');
  s.db.prepare('UPDATE w1_service_counter SET last=last+1 WHERE singleton=1').run();
  s.db.prepare('UPDATE assignments SET service_sequence=(SELECT last FROM w1_service_counter WHERE singleton=1) WHERE request_id=?').run('first');
  s.db.exec('COMMIT');
  assert.equal(seq('first'),last+1);
});

// R-061: an older database that holds the admission-less trigger gets the current one when the Store opens, once.
test('the service_sequence trigger is replaced when its stored definition differs, and left alone otherwise', ()=>{
  const {s,file}=fixture();
  s.db.close();
  const old=raw(file);
  const name='w1_assignments_service_sequence_forward';
  const sqlOf=db=>db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name)?.sql;
  const current=sqlOf(old);
  assert.match(current,/policy_work_orders/,'the current trigger knows the order admission sequence');
  old.exec(`DROP TRIGGER ${name}; CREATE TRIGGER ${name} BEFORE UPDATE OF service_sequence ON assignments
    WHEN NOT (NEW.service_sequence IS OLD.service_sequence OR NEW.service_sequence IS (SELECT last FROM w1_service_counter WHERE singleton=1))
    BEGIN SELECT RAISE(ABORT,'old trigger'); END;`);
  assert.doesNotMatch(sqlOf(old),/policy_work_orders/);
  old.close();
  const reopened=new Store(file,{now:()=>Date.parse('2026-12-14T00:00:00.000Z'),capacity:3,limits:base,ownerIssuer:ownerIssuerFingerprint('fixture-operator-key')});
  assert.equal(sqlOf(reopened.db),current,'the stale trigger was replaced by the current definition');
  reopened.db.close();
  const again=raw(file); const before=sqlOf(again); again.close();
  const third=new Store(file,{now:()=>Date.parse('2026-12-14T00:00:00.000Z'),capacity:3,limits:base,ownerIssuer:ownerIssuerFingerprint('fixture-operator-key')});
  assert.equal(sqlOf(third.db),before,'an up-to-date trigger is not touched');
  third.db.close();
});

test('ConfigWritesRequireScopedWitness: startup K follows the consumed snapshot across reopen',()=>{
  const {s,file,clock}=fixture();
  const effective=(max)=>({...base,workerMaxClaims:{dot:max},ignored:'do-not-record-fixture-secret'});
  s.limits=effective(2);
  assert.equal(s.pools().pools.find(p=>p.pool==='dot').cap_k,2,'the accounting change must not change K');
  assert.deepEqual(s.bindW1StartupConfig(),{source:'startup',scope:'bridge',generation:1});
  assert.equal(s.bindW1StartupConfig().generation,1,'same effective snapshot is idempotent');
  const view=()=>s.pools().pools.find(p=>p.pool==='dot');
  assert.equal(view().cap_k_config_generation,1);
  const generations=db=>db.prepare('SELECT * FROM w1_config_generations ORDER BY generation').all();
  assert.equal(generations(s.db).length,1);
  assert.doesNotMatch(JSON.stringify(generations(s.db)),/do-not-record-fixture-secret/);
  const other=raw(file);
  try { refused(other,"INSERT INTO w1_config_generations VALUES('startup','bridge',2,'fake','fake','now')"); } finally {other.close();}
  s.withPoolWitness(()=>refused(s.db,"INSERT INTO w1_config_generations VALUES('startup','bridge',2,'fake','fake','now')"));
  refused(s.db,"UPDATE w1_config_generations SET recorded_at='old'");
  refused(s.db,"DELETE FROM w1_config_generations");
  s.db.close();

  clock.now-=1000;
  const next=new Store(file,{now:()=>clock.now,capacity:3,limits:effective(5),ownerIssuer:ownerIssuerFingerprint('fixture-operator-key')});
  try {
    assert.equal(next.pools().pools.find(p=>p.pool==='dot').cap_k_config_generation,undefined,'disk history alone is not current authority');
    assert.equal(next.bindW1StartupConfig().generation,2);
    const pool=next.pools().pools.find(p=>p.pool==='dot');
    assert.deepEqual([pool.cap_k,pool.cap_k_config_generation],[5,2]);
    const [first,second]=generations(next.db);
    assert.equal(second.previous_digest,first.digest);
    assert.notEqual(second.digest,first.digest);
    assert.ok(second.recorded_at>=first.recorded_at);
    clock.now+=2000;
    const configured=next.setPoolCap('dot',4,pool.generation,'operator');
    assert.equal(configured.cap_k,4);
    assert.equal(configured.cap_k_config_generation,undefined,'a separately witnessed K has its own generation');
  } finally {next.db.close();}
});

test('ConfigWritesRequireScopedWitness: worker push links the consumed live generation to the exact epoch',()=>{
  const {s}=fixture();
  s.bindW1StartupConfig();
  const c=(()=>{submit(s,'fixture-effect');return claim(s,'fixture-effect','fixture-acquisition');})();
  const edge=s.db.prepare("SELECT generation,kind FROM w1_config_effect_edges WHERE request_id=? AND claim_id=? AND source='startup'").get('fixture-effect',c.claim_id);
  assert.deepEqual({...edge},{generation:1,kind:'grant_exposure'});
  const assignment={...payload('fixture-effect'),execution_scope:'implementation',
    inputs:[{github_repo:'private-fixture/repo',base_sha:'a'.repeat(40)}]};
  s.recordWorkerPushAsk(assignment.request_id,'owner');
  let setting=true,fail=false,reads=0;
  s.destinationProfile=()=>{
    reads++;
    if(fail)throw new Error('fixture reload error');
    return {workers:new Map([['dot',{workerSelfPush:setting}]]),allowsRepo:()=>true,
      repoPolicy:()=>({mode:'exact',repos:['private-fixture/repo']})};
  };
  const guidance=()=>s.publicationGuidanceOptions('dot',assignment,c.claim_id);
  assert.deepEqual(s.publicationGuidanceOptions('dot',assignment),{},'an active row alone is not guidance authority');
  assert.deepEqual(s.publicationGuidanceOptions('dot',assignment,'stale-claim'),{},'the exact epoch must match');
  reads=0;
  try {
    assert.ok(guidance().workerPush);
    assert.equal(reads,1,'decision and receipt use the identical loaded projection');
    const receipts=()=>s.db.prepare("SELECT generation,request_id,claim_id,kind FROM w1_config_effect_edges WHERE source='worker_push' ORDER BY generation").all().map(r=>({...r}));
    assert.deepEqual(receipts(),[{generation:1,request_id:assignment.request_id,claim_id:c.claim_id,kind:'worker_push_guidance'}]);
    assert.ok(guidance().workerPush);
    assert.equal(receipts().length,1);
    fail=true;
    assert.deepEqual(guidance(),{});
    assert.equal(s.db.prepare("SELECT count(*) n FROM w1_config_generations WHERE source='worker_push'").get().n,1);
    fail=false;setting=false;
    assert.deepEqual(guidance(),{});
    assert.equal(receipts().length,1,'off did not disclose a new edge');
    setting=true;
    assert.ok(guidance().workerPush);
    assert.deepEqual(receipts().map(r=>r.generation),[1,3],'the old digest can recur, but the generation cannot');
    assert.doesNotMatch(JSON.stringify(s.db.prepare("SELECT * FROM w1_config_generations").all()),/private-fixture/);
    refused(s.db,"INSERT INTO w1_config_effect_edges VALUES('startup','bridge',1,'q','c','fake','now')");
    refused(s.db,"DELETE FROM w1_config_effect_edges");
  } finally {s.db.close();}
});

test('owner-backed Store grants and tool edges are witnessed without server bootstrap',()=>{
  const {s}=fixture();
  try {
    submit(s,'owner-cfg-unbound');
    const c=claim(s,'owner-cfg-unbound','acq');
    s.db.exec(`INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at)
      VALUES('inert-fixture','fixture','{}','write','{"kind":"inert_fixture"}','fixture',1,'2026-01-01');
      INSERT INTO tool_grants(tool,worker,granted_at) VALUES('inert-fixture','dot','2026-01-01')`);
    assert.equal(s.markWorkerExposure('dot','list_tools'),1);
    const edges=s.db.prepare('SELECT source,claim_id,kind FROM w1_config_effect_edges ORDER BY kind').all().map(r=>({...r}));
    assert.deepEqual(edges,[
      {source:'startup',claim_id:c.claim_id,kind:'grant_exposure'},
      {source:'tools',claim_id:c.claim_id,kind:'tool_exposure'}]);
  } finally {s.db.close();}
});

test('push guidance without a live claim is withheld without a guided mark',()=>{
  const {s}=fixture();
  try {
    s.bindW1StartupConfig();
    submit(s,'not-claimed-yet');
    s.recordWorkerPushAsk('not-claimed-yet','owner');
    s.destinationProfile=()=>({workers:new Map([['dot',{workerSelfPush:true}]]),allowsRepo:()=>true,
      repoPolicy:()=>({mode:'exact',repos:['fixture/repo']})});
    assert.deepEqual(s.publicationGuidanceOptions('dot',{...payload('not-claimed-yet'),
      execution_scope:'implementation',inputs:[{github_repo:'fixture/repo'}]}),{});
    assert.equal(s.db.prepare("SELECT guided_at FROM worker_push_jobs WHERE request_id='not-claimed-yet'").get().guided_at,null);
  } finally {s.db.close();}
});

test('canonical limits keep equivalent collections stable and changed nested policy distinct',()=>{
  const {s}=fixture();
  try {
    const set=(entries)=>{s.limits={...base,fixtureNested:new Map(entries)};return s.bindW1StartupConfig().generation;};
    const first=set([['x',{a:1,b:new Set(['m','n'])}],['y',2]]);
    assert.equal(set([['y',2],['x',{b:new Set(['n','m']),a:1}]]),first);
    assert.equal(set([['x',{a:2,b:new Set(['m','n'])}],['y',2]]),first+1);
    const start=s.pools().pools.find(p=>p.pool==='dot');
    assert.equal(start.cap_k_config_generation,first+1);
    assert.equal(poolStatus(s,'unconfigured-fixture-pool').cap_k_config_generation,undefined,
      'a different pool cannot borrow startup generation even if its cap is a fallback');
    s.limits={...s.limits,workerMaxClaims:{dot:start.cap_k+1}};
    assert.equal(s.pools().pools.find(p=>p.pool==='dot').cap_k_config_generation,undefined);
  } finally {s.db.close();}
});

test('a Store without an issuer is readable but cannot attest or expose an effect-capable tool',()=>{
  const s=new Store(join(home,`legacy-${n++}.db`),{now:()=>Date.parse('2026-12-14T00:00:00.000Z'),capacity:3,limits:base});
  try {
    assert.equal(s.bindW1StartupConfig(),null);
    submit(s,'legacy-no-issuer');
    claim(s,'legacy-no-issuer','acq');
    s.db.exec(`INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at)
      VALUES('inert-fixture','fixture','{}','write','{"kind":"inert_fixture"}','fixture',1,'2026-01-01');
      INSERT INTO tool_grants(tool,worker,granted_at) VALUES('inert-fixture','dot','2026-01-01')`);
    assert.throws(()=>s.markWorkerExposure('dot','list_tools'),{code:'w1_configuration_unverified'});
    assert.equal(s.db.prepare('SELECT effect_exposed_at FROM claims').get().effect_exposed_at,null);
  } finally {s.db.close();}
});

test('the allowance actually consumed at admission has its own request-level edge',()=>{
  const {s}=fixture();
  try {
    s.bindW1StartupConfig();
    const policy=(maxLive)=>({maxLive,maxPerWindow:4,windowMs:HOUR});
    const send=(id,allowance)=>s.submitWithRequesterAllowance(allowance,payload(id),{mode:'none'},'','owner');
    send('allowance-original',policy(1));
    assert.throws(()=>send('allowance-refused',policy(1)),{code:'requester_live_text_job'});
    send('allowance-raised',policy(2));
    send('allowance-raised',policy(1)); // exact retry neither rechecks nor writes a new edge
    assert.deepEqual(s.db.prepare("SELECT request_id,claim_id,generation FROM w1_config_effect_edges WHERE kind='requester_admission' ORDER BY generation").all().map(r=>({...r})),[
      {request_id:'allowance-original',claim_id:'',generation:1},{request_id:'allowance-raised',claim_id:'',generation:2}]);
    assert.equal(s.db.prepare('SELECT count(*) n FROM requester_allowance_events').get().n,2);
    const bind=s.w1ConfigWitness.bind;
    s.w1ConfigWitness.bind=()=>{throw new Error('inert witness refusal');};
    assert.throws(()=>send('allowance-no-witness',policy(3)),/inert witness refusal/);
    s.w1ConfigWitness.bind=bind;
    assert.equal(s.hasAssignment('allowance-no-witness'),false);
    assert.equal(s.db.prepare('SELECT count(*) n FROM requester_allowance_events').get().n,2);

  } finally {s.db.close();}
});
