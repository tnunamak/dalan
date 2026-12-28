import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {checkAlerts} from '../src/alerts.mjs';
import {parseWorkers} from '../src/workers.mjs';
import {declareWorkerMode} from '../src/worker-mode.mjs';

// A lost wake-up channel is a fact in the status and one sentence in the alert about waiting jobs. It has no alert of its own.
const at=ms=>new Date(ms).toISOString();
const conn=worker=>({issuer:'inert',subject:worker+'_subject',client_id:'fixture'});
const job=id=>({schema_version:1,request_id:id,brief:'Inert alert input',inputs:[],execution_scope:'read-only',expected_output:'one observation'});

function fixture(names) {
  const dir=mkdtempSync(join(tmpdir(),'dalan-push-alert-'));
  let now=Date.parse('2026-12-14T00:00:00.000Z');
  const workers=parseWorkers({workers:Object.fromEntries(names.map(w=>[w,{connections:[conn(w)]}])),default_execution:'none'});
  const store=new Store(join(dir,'bridge.db'),{workers,now:()=>now});
  const h={store,
    get now(){return now;},advance:ms=>{now+=ms;},
    submit:(id,w)=>store.submit(job(id),{mode:'none'},null,'fixture owner',false,null,'normal',null,job(id),null,w),
    subscribe:(w,ms)=>store.subscribe('sub_'+w,'https://fixture.invalid/hook','inert fixture secret',at(now+ms),conn(w).subject,w,conn(w)),
    sent:[],
    tick:()=>checkAlerts(store,()=>{},{
      alert:async(title,message,key)=>{h.sent.push({title,message,key});return true;},
      alertResult:async(title,message,key)=>{h.sent.push({title,message,key});return {ok:true,disposition:'host_accepted'};}}),
    open:()=>store.db.prepare("SELECT condition FROM alert_episodes WHERE active=1 AND condition LIKE 'worker_push_missing:%'").all().map(r=>r.condition),
    done:()=>{store.db.close();rmSync(dir,{recursive:true,force:true});}};
  return h;
}

test('a channel is lost only when it was there before, ended, and nothing else replaces it',()=>{
  const all=['never','live','expired','revoked','refused','chosen','signal','runner','stopped'], h=fixture(all);
  try {
    for(const w of all.slice(1)) h.subscribe(w,w==='live'?3_600_000:w==='revoked'||w==='refused'?3_600_000:1_000);
    h.store.unsubscribe('sub_revoked');
    h.store.db.prepare("UPDATE subscriptions SET auth_failures=3 WHERE id='sub_refused'").run();
    declareWorkerMode(h.store.db,'chosen','poll',h.now);
    h.store.signalPollSubject=worker=>worker==='signal'?'inert':null;
    h.store.runnerState=worker=>({runner:'running',stopped:'stopped'})[worker]??null;
    h.advance(2_000);
    h.store.recordWorkerCall(conn('never').subject,'list_pending','never');
    const lost=all.filter(w=>h.store.lostWakeChannel(w));
    assert.deepEqual(lost,['expired','revoked','refused','stopped']);
    const why=h.store.status().by_worker;
    assert.deepEqual(['never','expired','live'].map(w=>why[w].capacity.unknown_reason),['no_active_subscription','connection_lost',undefined]);
    h.subscribe('expired',3_600_000);
    assert.equal(h.store.lostWakeChannel('expired'),null,'a new channel ends it');
  } finally {h.done();}
});

test('ready jobs without a channel: the status says it, and no alert of that kind goes out',async()=>{
  const h=fixture(['w']);
  try {
    h.subscribe('w',1_000);h.submit('j1','w');h.advance(2_000);
    for(let i=0;i<4;i++) {await h.tick();h.advance(40*60_000);}
    const push=h.store.status().by_worker.w.event_subscription;
    assert.equal(push.state,'expired');assert.equal(push.eligible_queued,1);assert.equal(push.verified_live_subscriptions,0);
    assert.deepEqual(h.open(),[]);
    assert.equal(h.sent.some(x=>x.message.includes('worker_push_missing')),false);
  } finally {h.done();}
});

test('an alert of the old kind that is open at the update ends without a word and does not come back',async()=>{
  const h=fixture(['w','gone']);
  try {
    h.submit('j1','w');
    const open=h.store.db.prepare('INSERT INTO alert_episodes(condition,active,started_at,last_change_at,attention_sent_at) VALUES(?,1,?,?,?)');
    open.run('worker_push_missing:w',at(h.now),at(h.now),at(h.now));
    open.run('worker_push_missing:gone',at(h.now),at(h.now),null);
    for(let i=0;i<3;i++) {await h.tick();assert.deepEqual(h.open(),[]);h.advance(40*60_000);}
    assert.equal(h.sent.some(x=>/worker_push_missing/.test(x.message+x.key)),false);
  } finally {h.done();}
});

test('a job for a worker that lost its channel and says nothing gets one alert, with the cause; a worker without one gets none',async()=>{
  const h=fixture(['w','never','away']);
  try {
    h.subscribe('w',1_000);h.subscribe('away',1_000);h.advance(2_000);
    h.store.db.prepare("INSERT INTO scoped_worker_breaks(worker,since,reason) VALUES('away',?,'inert')").run(at(h.now));
    for(const w of ['w','never','away']) h.submit('j_'+w,w);
    const pickup=()=>h.sent.filter(x=>/ready job\(s\) waiting/.test(x.message)).map(x=>x.message);
    for(let i=0;i<4;i++) {await h.tick();h.advance(5*60_000);}
    assert.deepEqual(pickup(),[],'not before the usual time');
    for(let i=0;i<20;i++) {await h.tick();h.advance(5*60_000);}
    assert.equal(pickup().length,1);
    assert.match(pickup()[0],/^w: .*j_w \(20 min\).*its wake-up channel no longer works/);
  } finally {h.done();}
});

test('a worker whose runner stopped gets the alert too, and it names the runner',async()=>{
  const h=fixture(['w']);
  try {
    h.subscribe('w',1_000);h.advance(2_000);h.submit('j1','w');
    h.store.runnerState=()=>'stopped';
    for(let i=0;i<8;i++) {await h.tick();h.advance(5*60_000);}
    const sent=h.sent.filter(x=>/ready job\(s\) waiting/.test(x.message));
    assert.equal(sent.length,1);
    assert.match(sent[0].message,/`dalan worker run` is not running/);
    assert.doesNotMatch(sent[0].message,/refresh its connection/);
  } finally {h.done();}
});

test('a damaged worker costs only its own clock: the other one still gets its alert',async()=>{
  const h=fixture(['bad','w']);
  try {
    for(const w of ['bad','w']) h.subscribe(w,1_000);
    h.advance(2_000);
    for(const w of ['bad','w']) h.submit('j_'+w,w);
    const whole=h.store.lostWakeChannel.bind(h.store);
    h.store.lostWakeChannel=worker=>{if(worker==='bad')throw new Error('inert damage');return whole(worker);};
    for(let i=0;i<8;i++) {await h.tick();h.advance(5*60_000);}
    assert.deepEqual(h.sent.filter(x=>/ready job\(s\) waiting/.test(x.message)).map(x=>x.message.split(':')[0]),['w']);
  } finally {h.done();}
});

test('records that are damaged while a job waits stop neither the alert nor the clocks of another worker',async()=>{
  const damages={
    channel:h=>{const whole=h.store.lostWakeChannel.bind(h.store);h.store.lostWakeChannel=worker=>{if(worker==='bad')throw new Error('inert damage');return whole(worker);};},
    eligibility:h=>{const whole=h.store.deadlineEligibleJobs.bind(h.store);h.store.deadlineEligibleJobs=(worker,...rest)=>{if(worker==='bad')throw new Error('inert damage');return whole(worker,...rest);};}};
  for(const [name,damage] of Object.entries(damages)) {
    const h=fixture(['bad','w']);
    try {
      for(const w of ['bad','w']) h.subscribe(w,1_000);
      h.advance(2_000);
      for(const w of ['bad','w']) h.submit('j_'+w,w);
      await h.tick();
      assert.equal(h.store.db.prepare('SELECT count(*) n FROM pickup_deadlines WHERE closed_at IS NULL').get().n,2,name+': both wait');
      damage(h);
      // The status page cannot be read with such a record, and the alerts after it need that page. The pickup alerts come before.
      const pass=()=>h.tick().catch(error=>{if(error.message!=='inert damage')throw error;});
      for(let i=0;i<8;i++) {h.advance(5*60_000);await pass();}
      assert.deepEqual(h.sent.filter(x=>/ready job\(s\) waiting/.test(x.message)).map(x=>x.message.split(':')[0]),['w'],name);
      const lapsed=h.store.db.prepare('SELECT lapsed_at FROM pickup_deadlines WHERE worker=?');
      h.advance(60*60_000);await pass();
      assert.ok(lapsed.get('w').lapsed_at,name+': the sweep still runs for the other worker');
      const faults=[];h.store.sweepDispatchDeadlines(null,worker=>faults.push(worker));
      assert.deepEqual(faults,['bad'],name+': reported once in a pass');
    } finally {h.done();}
  }
});

test('a sweep that fails as a whole costs no pickup alert',async()=>{
  const h=fixture(['w']);
  try {
    h.subscribe('w',1_000);h.advance(2_000);h.submit('j_w','w');await h.tick();
    h.store.sweepDispatchDeadlines=()=>{throw new Error('inert damage');};
    for(let i=0;i<8;i++) {h.advance(5*60_000);await h.tick();}
    assert.equal(h.sent.filter(x=>/ready job\(s\) waiting/.test(x.message)).length,1);
  } finally {h.done();}
});
