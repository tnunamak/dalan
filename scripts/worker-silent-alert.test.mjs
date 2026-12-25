import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {checkAlerts} from '../src/alerts.mjs';
import {declareWorkerMode} from '../src/worker-mode.mjs';
import {parseWorkers} from '../src/workers.mjs';
import {formatStatusScreen} from '../src/status-summary.mjs';

const MIN=60_000, conn={issuer:'inert',subject:'w_subject',client_id:'fixture'};
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dalan-silent-alert-'));
  let now=Date.parse('2026-12-14T00:00:00.000Z');
  const store=new Store(join(dir,'bridge.db'),{workers:parseWorkers({workers:{w:{connections:[conn]}},default_execution:'none'}),now:()=>now});
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const sent=[];
  const h={store,sent,get now(){return now;},
    call:()=>store.recordWorkerCall(conn.subject,'list_pending','w'),
    tick:()=>checkAlerts(store,()=>{},{alert:async(title,body)=>{if(/worker_silent/.test(body))sent.push([title,body]);return true;}}),
    // One minute at a time, as the alert timer does.
    pass:async(minutes,{calls=false}={})=>{for(let i=0;i<minutes;i++){now+=MIN;if(calls)h.call();await h.tick();}},
    screen:()=>formatStatusScreen(store.status(),{home:'fixture',now})};
  return h;
}

test('a worker that asked regularly and stops is reported once with no job waiting, and once when it is back',async t=>{
  const h=fixture(t);
  await h.pass(40,{calls:true});
  await h.pass(14);
  assert.equal(h.store.status().by_worker.w.stopped_asking,undefined);
  await h.pass(3);
  assert.match(h.screen(),/^Dalan is running, but w asked for jobs regularly and stopped\. A new job for it waits\.\n/);
  assert.deepEqual(h.sent,[]);
  await h.pass(5);
  assert.equal(h.sent.length,1);
  assert.equal(h.sent[0][0],'Dalan attention');
  assert.match(h.sent[0][1],/^worker_silent: worker w asked Dalan for jobs regularly and stopped\. Its last call was \d+ min ago, at 2026-12-14T00:40:00\.000Z\./);
  // The record of its regular calls is pruned after two days. That is not a return.
  h.store.db.exec('DELETE FROM worker_calls');
  await h.pass(60);
  assert.equal(h.sent.length,1);
  await h.pass(1,{calls:true});
  assert.deepEqual(h.sent.slice(1),[['Dalan recovered','worker_silent:w resolved']]);
  assert.doesNotMatch(h.screen(),/asked for jobs regularly and stopped/);
});

test('no message for a worker that is called now and then, is on a break, is paused, or was declared manual',async t=>{
  const quiet=async(name,before,after=()=>{})=>{
    const h=fixture(t);
    await before(h); await after(h); await h.pass(60);
    assert.deepEqual([h.sent,h.store.status().by_worker.w.stopped_asking],[[],undefined],name);
  };
  const regular=h=>h.pass(40,{calls:true});
  await quiet('a few calls',async h=>{for(let i=0;i<19;i++){await h.pass(1,{calls:true});await h.pass(1);}});
  await quiet('break',regular,h=>h.store.setBreak('fixture',null,undefined,'w'));
  await quiet('pause',regular,h=>h.store.setPause('fixture',24*60*MIN));
  await quiet('a job in its hands',regular,h=>{
    const job={schema_version:1,request_id:'job_in_hand',brief:'Inert alert input',inputs:[],execution_scope:'read-only',expected_output:'one observation'};
    h.store.submit(job,{mode:'none'},null,'fixture owner',false,null,'normal',null,job,null,'w');
    h.store.claim('job_in_hand','claimer',conn.subject,8,undefined,'w');});
  await quiet('manual',regular,h=>declareWorkerMode(h.store.db,'w','manual',h.now));
});

test('a worker that comes back before the message goes out causes none',async t=>{
  const h=fixture(t);
  await h.pass(40,{calls:true}); await h.pass(17); await h.pass(1,{calls:true}); await h.pass(10);
  assert.deepEqual(h.sent,[]);
});

test('a pause that starts before the message holds it back until the pause ends',async t=>{
  const h=fixture(t);
  await h.pass(40,{calls:true}); await h.pass(17);
  h.store.setPause('fixture',30*MIN); await h.pass(20);
  assert.deepEqual(h.sent,[]);
  await h.pass(15);
  assert.equal(h.sent.length,1);
});

test('a worker that the owner removes is not reported, and its open episode ends without a word',async t=>{
  const h=fixture(t);
  await h.pass(40,{calls:true}); await h.pass(25);
  assert.equal(h.sent.length,1);
  h.store.workers.workers.delete('w');
  await h.pass(3);
  assert.equal(h.sent.length,1);
  assert.equal(h.store.db.prepare("SELECT count(*) n FROM alert_episodes WHERE active=1 AND condition='worker_silent:w'").get().n,0);
});
