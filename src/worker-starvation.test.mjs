import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {lifecycleMetrics} from './lifecycle.mjs';
import {createWorkerStarvation,inspectWorkerStarvation,workerStarvationReport} from './worker-starvation.mjs';

test('two workers measure elapsed evidence, not poll count or unobserved time',t=>{
  const start=Date.parse('2030-01-02T00:00:00Z');
  let now=start;
  const store=new Store(':memory:',{now:()=>now});
  t.after(()=>store.db.close());
  const state=new Map([['reviewer-a',{live:true,ready:'eligible-a',free:1}],['reviewer-b',{live:true,ready:null,free:2}]]);
  const monitor=createWorkerStarvation(store,({worker,slots})=>{
    const s=state.get(worker);
    if(!s.live)return null;
    return {name:s.ready&&s.free>0&&slots>0?'starved':'not_starved',key:JSON.stringify([s,slots])};
  });
  const poll=(worker,slots)=>monitor.observe({worker,subject:'synthetic',connection_id:worker},slots);
  const sample=sec=>{now=start+sec*1000;monitor.sample();};
  poll('reviewer-a',1);
  poll('reviewer-a',1); // a duplicate poll does not add time
  poll('reviewer-b',1); // pending but ineligible work is not in the ready set
  sample(5);
  assert.deepEqual(workerStarvationReport(store,start,now).by_worker['reviewer-a'],
    {starved_ms:5000,starved_minutes:1/12,observed_ms:5000,unobserved_ms:0});
  state.get('reviewer-a').free=0; // lane filled
  state.get('reviewer-b').ready='eligible-b';
  sample(10); sample(15); // each now accumulates independently
  state.get('reviewer-b').live=false; // confirmed outage
  state.get('reviewer-a').ready=null; // eligible request expired
  sample(20);
  state.get('reviewer-a').ready='eligible-a-other';
  state.get('reviewer-a').free=1;
  poll('reviewer-a',0); // no demand even though queue and service allow work
  poll('reviewer-c',undefined); // hosted advice or no authenticated demand
  sample(25); sample(30);
  const report=lifecycleMetrics(store,{since:new Date(start).toISOString()});
  assert.ok(report.lane_utilization.last_24h);
  assert.deepEqual(report.worker_starvation.by_worker['reviewer-a'],
    {starved_ms:5000,starved_minutes:1/12,observed_ms:20000,unobserved_ms:10000});
  assert.deepEqual(report.worker_starvation.by_worker['reviewer-b'],
    {starved_ms:5000,starved_minutes:1/12,observed_ms:10000,unobserved_ms:20000});
  assert.equal(report.worker_starvation.by_worker['reviewer-c'],undefined);
  assert.equal(workerStarvationReport(store,start+2000,start+4000).by_worker['reviewer-a'].starved_ms,2000);
  sample(61); sample(100); // missed sampling and stale demand don't accumulate duration
  monitor.reset(); // process replacement cannot bridge observations
  sample(105);
  assert.equal(workerStarvationReport(store,start,now).by_worker['reviewer-a'].observed_ms,20000);
});

test('no qualifying span gives an unknown value, not a falsely measured zero',t=>{
  const now=Date.parse('2030-01-02T00:00:00Z');
  const store=new Store(':memory:',{now:()=>now});
  t.after(()=>store.db.close());
  const report=workerStarvationReport(store,now-5000,now);
  const [fixtureWorker] = store.workers.workers.keys();
  assert.deepEqual(report.by_worker[fixtureWorker],{starved_ms:null,starved_minutes:null,observed_ms:0,unobserved_ms:5000});
});

test('live scoped subscription and actual batch room fence the operator classification',t=>{
  let now=Date.parse('2030-01-02T00:00:00Z');
  const store=new Store(':memory:',{now:()=>now,capacity:1});
  t.after(()=>store.db.close());
  const [fixtureWorker] = store.workers.workers.keys();
  const demand={worker:fixtureWorker,subject:'local-principal',connection_id:null,slots:1};
  const options={laneCapacity:1,claimCapacity:1,quiescing:()=>false};
  const inspect=(change={})=>inspectWorkerStarvation(store,{...demand,...change},options)?.name;
  const end=now+70000;
  store.subscribe('fixture-route','https://example.invalid/callback','fixture-token',new Date(end).toISOString(),demand.subject,fixtureWorker);
  assert.equal(inspect(),'not_starved');
  assert.equal(inspect({subject:'another-principal'}),undefined);
  const submit=id=>store.submit({schema_version:1,request_id:id,brief:'Synthetic',inputs:[],
    execution_scope:'read-only',expected_output:'fixture output'},{mode:'none'},null,'fixture-owner',false,null,'normal',null,undefined,null,fixtureWorker);
  submit('one');submit('two');
  assert.equal(inspect(),'starved');
  assert.equal(inspect({slots:0}),'not_starved');
  const grant=store.claim('one','fixture',demand.subject,1,null,fixtureWorker);
  assert.ok(grant.claim_id);
  assert.equal(inspect(),'not_starved'); // second ready item but no eligible lane
  now=end;
  assert.equal(inspect(),undefined); // expired subscription must not look idle
});

test('a fresh poll just past demand expiry cannot stitch the expired interval', t=>{
  const start=Date.parse('2030-01-02T00:00:00Z');
  let now=start;
  const store=new Store(':memory:',{now:()=>now});
  t.after(()=>store.db.close());
  const monitor=createWorkerStarvation(store,()=>({name:'starved',key:'same-capacity-and-queue'}));
  const worker=[...store.workers.workers.keys()][0], principal={worker,subject:'synthetic'};
  monitor.observe(principal,1);
  now=start+55_000; monitor.sample();
  now=start+61_000; monitor.observe(principal,1);
  assert.equal(workerStarvationReport(store,start,now).by_worker[worker].observed_ms,0);
  now=start+66_000; monitor.sample();
  assert.equal(workerStarvationReport(store,start,now).by_worker[worker].starved_ms,5000);
});
