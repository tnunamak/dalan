import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {lifecycleMetrics,explainMetrics} from '../src/lifecycle.mjs';
import {registerDestination} from '../src/destinations/index.mjs';

test('result delivery identity survives reopen and never invents an attempt or explicit acknowledgment',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'dalan-result-delivery-fixture-'));
  const db=join(dir,'data.db'),id='fixture_result_delivery';
  let store=new Store(db,{resumeIdleMs:0});
  try {
    store.submit({schema_version:1,request_id:id,brief:'Read an inert fixture.',inputs:[],expected_output:'Fixture result',execution_scope:'read-only'},
      {mode:'none'},null,'fixture-owner');
    const {claim_id}=store.claim(id,'fixture-worker');
    const report=store.finish(id,claim_id,'completed','Fixture summary','Fixture result');
    const first=store.get(id);
    assert.equal(first.result_delivery.report_receipt_id,report.receipt_id);
    assert.equal(first.result_delivery.event_id,first.delivery.find(({kind})=>kind==='wait').id);
    assert.equal(first.result_delivery.attempt_state,'not_attempted');
    assert.equal(first.result_delivery.acknowledgment,'not_observed');
    store.settlement.drain();store.db.close();store=new Store(db,{resumeIdleMs:0});
    assert.deepEqual(store.get(id).result_delivery,first.result_delivery);
    // Model an unrecoverable or expired notification that never started.
    store.db.prepare("UPDATE notifications SET state='suppressed',last_error='assignment expired' WHERE id=?").run(first.result_delivery.event_id);
    const suppressed=store.get(id).result_delivery;
    assert.equal(suppressed.event_id,first.result_delivery.event_id);
    assert.equal(suppressed.attempt_state,'not_attempted');
    assert.equal(suppressed.delivery_state,'suppressed');
    assert.equal(suppressed.acknowledgment,'not_observed');
  } finally {
    store.db.close();await rm(dir,{recursive:true,force:true});
  }
});

const at='2026-12-06T18:00:00.000Z';
const since='2026-12-06T17:00:00Z';
const assignment=(store,id,route,timestamp=at)=>store.db.prepare(`INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,delivery,delivery_adapter)
  VALUES (?, '{}', 'fixture', 'thread-fixture', 'environment-fixture', 'finished', ?, ?, ?)`)
  .run(id,timestamp,route,route?.startsWith('t3:')?'t3':route==='none'?'none':null);
const report=(store,id,route='t3:thread-fixture',timestamp=at)=>{
  assignment(store,id,route,timestamp);
  store.db.prepare(`INSERT INTO reports(request_id,claim_id,result,summary,outcome,created_at,late,receipt_id)
    VALUES (?, 'fixture', 'private report content', 'private summary', 'completed', ?, 0, ?)`).run(id,timestamp,'report-'+id);
};
const notice=(store,work,id,state='delivered',attempts=1,body=null)=>store.db.prepare(
  'INSERT INTO notifications(id,kind,request_id,created_at,state,attempts,body) VALUES (?,?,?,?,?,?,?)')
  .run(id,'t3',work,at,state,attempts,body);
const legacyAck=(store,work,id,receipt='report-'+work)=>store.db.prepare(
  'INSERT INTO legacy_result_acks VALUES (?,?,?,?,?,?)').run(work,id,receipt,'thread-fixture','environment-fixture',at);
const protocolFinish=(store,job,settings,receipt='report-'+job,timestamp=at)=>{
  store.db.prepare('INSERT INTO protocol_jobs VALUES (?, ?)').run(job,JSON.stringify(settings));
  store.db.prepare("INSERT INTO protocol_events VALUES (?,1,'finished',?,1,1,'finished',?)")
    .run(job,timestamp,JSON.stringify({receipt_id:receipt}));
};
const native=(store,job,destination='t3:thread-fixture')=>{
  protocolFinish(store,job,{destination});
  store.db.prepare("INSERT INTO protocol_events VALUES (?,2,'questioned',?,1,1,'finished','{}')").run(job,at);
  for(const [waiter,event,seq] of [['one','1',1],['two','1',1],['two','2',2]]) {
    store.db.prepare("INSERT OR IGNORE INTO durable_waiters(job,owner,waiter,command_key,predicate,after_seq,expires_at) VALUES (?,'owner',?,?,'any',0,2000000000000)").run(job,waiter,waiter);
    const add=store.db.prepare("INSERT OR IGNORE INTO durable_waiter_deliveries(delivery_id,job,owner,waiter,event_id,event_seq,fact) VALUES (?,?,'owner',?,?,?,'{}')");
    assert.equal(add.run('delivery-'+waiter+event,job,waiter,job+':'+event,seq).changes,1);
    // Duplicate event for this waiter cannot create a second logical delivery.
    assert.equal(add.run('replay-'+waiter+event,job,waiter,job+':'+event,seq).changes,0);
  }
};

test('operator metrics bind terminal receipt evidence and never equate transport acceptance with a host receipt',()=>{
  const store=new Store(':memory:',{now:()=>Date.parse(at)+60000});
  try {
    report(store,'accepted'); notice(store,'accepted','evt-accepted');
    report(store,'retried'); notice(store,'retried','evt-retry','delivered',2);
    notice(store,'retried','evt-redundant','delivered',1);
    report(store,'observed'); notice(store,'observed','evt-observed','uncertain',1); legacyAck(store,'observed','evt-observed');
    report(store,'wrong'); notice(store,'wrong','evt-wrong'); legacyAck(store,'wrong','evt-wrong','different-report');
    report(store,'missing'); notice(store,'missing','evt-question','delivered',1,'{"question":"not a result"}');
    report(store,'old','t3:thread-fixture','2026-12-05T18:00:00.000Z'); notice(store,'old','evt-old');
    const metrics=lifecycleMetrics(store,{since});
    const delivery=metrics.uncertain_deliveries;
    assert.equal(delivery.n,5);
    assert.deepEqual(delivery.by_route.t3,{receipt_observed:1,uncertain:3,evidence_missing:1});
    const byId=Object.fromEntries(delivery.rows.map(x=>[x.work_id,x]));
    assert.deepEqual(byId.retried.delivery_ids,['evt-redundant','evt-retry']);
    assert.equal(byId.retried.state,'uncertain');
    assert.equal(byId.accepted.state,'uncertain');
    assert.equal(byId.observed.evidence,'bound_legacy_host_ack');
    assert.equal(byId.wrong.state,'uncertain');
    assert.equal(byId.missing.state,'evidence_missing');
    assert.equal(byId.old,undefined);
    assert.doesNotMatch(JSON.stringify(delivery),/private report content|private summary|thread-fixture|not a result/);
    assert.match(explainMetrics(metrics),/result_delivery=receipt:1,uncertain:3,missing:1/);
  } finally { store.db.close(); }
});

test('durable waiters use persisted work/event/delivery binding and retain independently acknowledged waiters',()=>{
  const store=new Store(':memory:',{now:()=>Date.parse(at)+60000});
  try {
    report(store,'native'); native(store,'native');
    notice(store,'native','native-shadow');
    store.db.prepare("INSERT INTO protocol_delivery_attempts VALUES ('delivery-one1','{}','pending','second-attempt')").run();
    store.db.prepare("UPDATE durable_waiter_deliveries SET acknowledged_at=? WHERE delivery_id='delivery-two1'").run(Date.parse(at)+500);
    const d=lifecycleMetrics(store,{since}).uncertain_deliveries;
    assert.equal(d.n,2);
    assert.deepEqual(d.by_route.t3,{receipt_observed:1,uncertain:1,evidence_missing:0});
    assert.deepEqual(d.rows.map(x=>[x.delivery_ids[0],x.event_id,x.state]),[
      ['delivery-one1','native:1','uncertain'],['delivery-two1','native:1','receipt_observed'],
    ]);
  } finally { store.db.close(); }
});

test('pull-only terminal returns use exact saved routes and report identities without consulting adapters or reads',()=>{
  const store=new Store(':memory:',{now:()=>Date.parse(at)+60000});
  let parses=0,loads=0;
  const adapter='fixture-pull-accounting';
  registerDestination(adapter,{
    routeLabel:'inbox',qualification:'compatibility',readback:'none',
    parse(){parses++;throw new Error('metrics must not parse a destination');},
    load(){loads++;throw new Error('metrics must not load a delivery adapter');},
  });
  try {
    report(store,'pull','none');
    const wait=store.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at,state,attempts) VALUES (?,'wait','pull',?,'pending',0)");
    wait.run('evt-pull-wait',at);
    wait.run('evt-pull-repeat',at);
    report(store,'unknown',null);
    report(store,'not_exact_none','none:private-route-fragment');
    report(store,'custom_route',adapter+':private-route-fragment');
    report(store,'old_pull','none','2026-12-05T18:00:00.000Z');
    report(store,'late_pull','none');
    store.db.prepare("UPDATE reports SET late=1 WHERE request_id='late_pull'").run();
    store.db.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source) VALUES ('unknown','consumed',?,'owner','live')").run(at);

    report(store,'push_pending'); notice(store,'push_pending','evt-pending','pending',0);
    report(store,'push_transport'); notice(store,'push_transport','evt-transport');
    store.db.prepare("UPDATE notifications SET attempt_started_at=?,last_reconciled_at=?,terminal_at=? WHERE id='evt-transport'").run(at,at,at);
    report(store,'push_wrong_ack'); notice(store,'push_wrong_ack','evt-wrong-ack');
    legacyAck(store,'push_wrong_ack','evt-wrong-ack','unmatched-report-receipt');
    report(store,'push_ack'); notice(store,'push_ack','evt-ack'); legacyAck(store,'push_ack','evt-ack');

    report(store,'protocol_pull','none'); protocolFinish(store,'protocol_pull',{destination:'owner-inbox'});
    report(store,'protocol_waiters','none'); native(store,'protocol_waiters','owner-inbox');
    store.db.prepare("UPDATE durable_waiter_deliveries SET acknowledged_at=? WHERE delivery_id='delivery-two1'").run(Date.parse(at)+500);
    report(store,'protocol_unknown','none'); protocolFinish(store,'protocol_unknown',{});
    report(store,'protocol_wrong_receipt','none');
    protocolFinish(store,'protocol_wrong_receipt',{destination:'owner-inbox'},'unmatched-report-receipt');
    report(store,'protocol_future','none');
    protocolFinish(store,'protocol_future',{destination:'owner-inbox'},'report-protocol_future','2026-12-06T18:02:00.000Z');
    assignment(store,'protocol_event_only','none');
    protocolFinish(store,'protocol_event_only',{destination:'owner-inbox'});

    const delivery=lifecycleMetrics(store,{since}).uncertain_deliveries;
    assert.deepEqual(delivery.pull_only_returns,{n:3,legacy:1,protocol:2});
    assert.equal(delivery.n,10);
    assert.deepEqual(delivery.counts,{receipt_observed:2,uncertain:5,evidence_missing:3});
    const byId=Object.fromEntries(delivery.rows.filter(row=>row.work_id!=='protocol_waiters').map(row=>[row.work_id,row]));
    assert.equal(byId.unknown.route,'legacy_unknown');
    assert.equal(byId.unknown.state,'evidence_missing');
    assert.equal(byId.pull.state,'uncertain'); // Existing evidence counts deliberately stay unchanged.
    assert.equal(byId.push_pending.transport[0].state,'pending');
    assert.equal(byId.push_pending.state,'uncertain');
    assert.equal(byId.push_transport.transport[0].state,'delivered');
    assert.equal(byId.push_transport.state,'uncertain');
    assert.equal(byId.push_wrong_ack.state,'uncertain');
    assert.equal(byId.push_ack.evidence,'bound_legacy_host_ack');
    assert.deepEqual(delivery.rows.filter(row=>row.work_id==='protocol_waiters').map(row=>row.state),['uncertain','receipt_observed']);
    assert.deepEqual({parses,loads},{parses:0,loads:0});
    assert.doesNotMatch(JSON.stringify(delivery),/private-route-fragment|private report content|private summary|thread-fixture|unmatched-report-receipt/);
  } finally { store.db.close(); }
});
