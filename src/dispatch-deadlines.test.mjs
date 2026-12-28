import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DispatchDeadlines, migrateDispatchDeadlines } from './dispatch-deadlines.mjs';
import { checkAlerts } from './alerts.mjs';
import { Store } from './store.mjs';
import { parseWorkers } from './workers.mjs';
import { formatStatusSummary } from './status-summary.mjs';

const T=1_200_000,origin=Date.parse('2026-12-10T08:00:00Z');
function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  migrateDispatchDeadlines(db);
  const d=new DispatchDeadlines(db), jobs=new Map(), claims=new Set(), allStarted=new Set();
  let now=origin;
  const at=()=>new Date(now).toISOString();
  const advance=ms=>now+=ms;
  const close=row=>jobs.get(row.request_id)?.closed??null;
  const active=row=>claims.has(row.claim_id);
  const capacity=n=>({state:n===null?'unknown':'known',free_lanes:n});
  const waiting=worker=>[...jobs.values()].filter(j=>j.worker===worker&&!j.closed&&!j.claimed);
  const add=(request_id,worker='dot')=>jobs.set(request_id,{request_id,worker});
  const wake=(id='wake1',n=8,worker='dot',state='delivered')=>{
    if(state==='delivered') d.wake({worker,jobs:waiting(worker),capacity:capacity(n),wakeId:id,at:at(),bound:T});
  };
  const claim=(requestId,worker='dot',observable=true)=>{
    const claimId='claim-'+requestId;
    jobs.get(requestId).claimed=true;
    claims.add(claimId);
    d.claim({requestId,claimId,worker,at:at(),bound:T,observable});
    return claimId;
  };
  const swept=()=>d.sweep(at(),{pickupClosure:close,claimStillActive:active,allLanesStarted:w=>allStarted.has(w)});
  const view=(worker='dot',n=8)=>d.view(worker,waiting(worker),capacity(n),now,close,active);
  const row=id=>db.prepare('SELECT * FROM pickup_deadlines WHERE request_id=? ORDER BY id DESC LIMIT 1').get(id);
  return {db,d,at,advance,add,wake,claim,swept,view,row,allStarted,jobs,claims};
}
test('poll and exit leaves all eligible jobs lapsed, while one early start leaves seven lapsed',t=>{
  const h=fixture(t);
  for(let i=0;i<8;i++)h.add('job'+i);
  h.wake();
  h.view(); // The caller can observe everything without satisfying a single deadline.
  h.advance(T);
  h.swept();
  assert.equal(h.view().pickup.lapsed,8);
  const h2=fixture(t);
  for(let i=0;i<8;i++)h2.add('job'+i);
  h2.wake();
  const started=h2.claim('job0');
  h2.d.started(started,h2.at());
  h2.advance(T);h2.swept();
  assert.equal(h2.view().pickup.lapsed,7);
  assert.equal(h2.view().start.lapsed,0);
  assert.equal(h2.row('job0').claim_id,started);
});
test('without a verified full-place observation pending starts warn but do not themselves pause pickup',t=>{
  const h=fixture(t);
  h.add('waiting');
  for(let i=0;i<8;i++)h.add('job'+i);
  h.wake();
  for(let i=0;i<8;i++)h.claim('job'+i);
  h.advance(T);h.swept();
  assert.equal(h.view('dot',0).start.lapsed,8);
  assert.equal(h.view('dot',0).pickup.lapsed,1);
});
test('verified claimed places pause pickup while their independently observable starts still lapse',t=>{
  const h=fixture(t); h.add('waiting');
  for(let i=0;i<8;i++)h.add('held-'+i);
  h.wake(); for(let i=0;i<8;i++)h.claim('held-'+i);
  h.allStarted.add('dot'); h.d.clock('dot',h.at(),true);
  h.advance(T); h.swept();
  assert.equal(h.view('dot',0).start.lapsed,8);
  assert.equal(h.view('dot',0).pickup.lapsed,0);
});
test('only all lanes holding claimed work pause the clock; an old grant with a free lane does not',t=>{
  const h=fixture(t);h.add('waiting');h.wake();h.advance(T/4);
  h.allStarted.add('dot');h.d.clock('dot',h.at(),true);
  h.advance(2*T);h.swept();
  assert.equal(h.view('dot',0).pickup.lapsed,0);
  h.allStarted.clear();h.d.clock('dot',h.at(),false);
  h.advance(3*T/4);h.swept();
  assert.equal(h.view().pickup.lapsed,1);
  assert.equal(h.row('waiting').paused_ms,2*T);
  const first=h.row('waiting').lapsed_at;
  h.advance(T);h.swept();assert.equal(h.row('waiting').lapsed_at,first);
});
test('progress-only and non-observable starts are not confused',t=>{
  const h=fixture(t);h.add('with-workspace');h.add('without-workspace');h.wake();
  h.claim('with-workspace');h.claim('without-workspace','dot',false);
  h.advance(T);h.swept();
  assert.equal(h.view().start.lapsed,1);
  assert.equal(h.view().start.not_observable,1);
});
test('cancellation, withdrawal, expiry and reroute close without a pickup alert',t=>{
  const h=fixture(t);
  for(const reason of ['cancelled','withdrawn','expired','rerouted'])h.add(reason);
  h.wake();
  for(const [id,job] of h.jobs) job.closed=id;
  h.advance(T);h.swept();
  assert.equal(h.view().pickup.lapsed,0);
  for(const reason of ['cancelled','withdrawn','expired','rerouted'])assert.equal(h.row(reason).closed_reason,reason);
});
test('new eligibility needs a new answered wake; refused, absent and uncertain routes do not fabricate deadlines',t=>{
  const h=fixture(t);h.add('late');
  h.wake('while-full',0);
  assert.equal(h.view('dot',0).pickup.eligible_not_woken,0);
  h.advance(T);
  assert.equal(h.view('dot',1).pickup.eligible_not_woken,1);
  for(const state of ['refused','uncertain'])h.wake(state,1,'dot',state);
  assert.equal(h.row('late'),undefined);
  h.wake('fresh',1);
  assert.equal(h.row('late').opened_at,h.at());
  h.advance(T/2);h.wake('repeat',1);
  assert.equal(h.row('late').wake_id,'fresh');
  // Without capacity evidence a free lane is not proven, so a wake opens no pickup deadline (it could never pause either).
  h.add('no-capacity-evidence','muse');h.wake('muse-wake',null,'muse');
  assert.equal(h.row('no-capacity-evidence'),undefined);
});
test('the 81-to-82 Store migration retains queue rows and status includes a second worker',t=>{
  const root=mkdtempSync(join(tmpdir(),'dalan-deadlines-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'bridge.db');
  let now=origin;
  const identity=worker=>({issuer:'inert',subject:worker+'_subject',client_id:'fixture'});
  const workers=parseWorkers({workers:Object.fromEntries(['dot','muse'].map(worker=>[worker,{connections:[identity(worker)]}])),default_execution:'none'});
  const make=()=>new Store(file,{now:()=>now,workers});
  let store=make();
  const submit=(id,worker)=>{
    const job={schema_version:1,request_id:id,brief:'fixture waiting job',inputs:[],expected_output:'fixture',execution_scope:'read-only'};
    store.submit(job,{mode:'none'},null,'owner',false,null,'normal',null,job,null,worker);
  };
  submit('job-preserve','dot');submit('job-muse','muse');
  store.db.exec('DROP TABLE pickup_deadlines; DROP TABLE start_deadlines; PRAGMA user_version=81;');
  store.db.close();store=make();t.after(()=>store.db.close());
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,92);
  assert.equal(store.get('job-preserve').status,'queued');
  assert.equal(store.get('job-muse').status,'queued');
  const sub='muse-sub';
  store.subscribe(sub,'https://muse.invalid/fixture','fixture-sig',new Date(now+10*T).toISOString(),identity('muse').subject,'muse',identity('muse'));
  const wake=store.due().find(row=>row.subscription_id===sub&&row.kind==='event');
  assert.ok(wake,'a real queue wake is prepared');
  const attempt=store.startAttempt(wake.id,null);
  store.finishAttempt(wake.id,attempt.attempt_id,'delivered');
  store.recordWorkerCall(identity('muse').subject,'list_pending','muse');
  const status=store.status();
  assert.equal(status.by_worker.muse.pickup.open,1);
  assert.equal(status.by_worker.muse.start.open,0);
  assert.match(formatStatusSummary(status,{home:root}),/Worker muse: .*pickup: 1 open.*start: 0 open/);
  const granted=store.claim('job-muse','fixture-muse',identity('muse').subject,6,undefined,'muse');
  assert.ok(granted.claim_id,'a missing owner destination is not an admission gate');
  const muse=store.status().by_worker.muse;
  assert.equal(muse.pickup.open,0);
  assert.equal(muse.start.not_observable,1,'no workspace keeps the lease without inventing a start deadline');
});

test('deadline attention re-pages only after material growth and only for a witnessed lapse', async t=>{
  const root=mkdtempSync(join(tmpdir(),'dalan-deadline-attention-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'bridge.db');
  let now=origin, count=0, witnessed=true, store;
  const open=()=>{
    const s=new Store(file,{now:()=>now});
    const getStatus=s.status.bind(s);
    s.status=options=>({...getStatus(options),by_worker:{w1:{start:{lapsed:count}}}});
    s.deadlines.lapsedStarts=()=>witnessed&&count?[{request_id:'witness',opened_at:new Date(origin-T).toISOString()}]:[];
    return s;
  };
  store=open();
  t.after(()=>{if(store?.db.isOpen)store.db.close();});
  const pages=[];
  const attempted=[];
  let accept=true;
  const owner={alert:async (_title,message,key,options)=>{
    if(key.startsWith('alert:dispatch_deadline:w1:')) {
      assert.equal(options?.routine,false,'missed start deadline is a critical alert');
      assert.equal(options?.deadline,true,'and it never takes all of the places kept for faults');
      attempted.push({key,message});
      if(accept)pages.push({key,message});
    }
    return accept;
  }};
  const tick=async(n,hasWitness=true)=>{count=n;witnessed=hasWitness;now+=1000;await checkAlerts(store,()=>{},owner);};
  await tick(1,false);
  assert.equal(pages.length,0);
  await tick(1);
  assert.equal(pages.length,1);
  await tick(2,false);
  assert.equal(pages.length,1);
  await tick(2);
  assert.equal(pages.length,2,'a second witnessed lapse doubles the first page count');
  assert.notEqual(pages[0].key,pages[1].key);
  await tick(3);
  assert.equal(pages.length,3);
  store.db.close(); store=open();
  await tick(4);
  assert.equal(pages.length,3,'a smaller increase is suppressed across restart');
  accept=false;
  await tick(5);
  assert.equal(pages.length,3);
  const lost=attempted.at(-1);
  accept=true;
  await tick(6);
  assert.deepEqual(attempted.at(-1),lost,'a retry reuses the persisted key and message');
  assert.equal(pages.length,4);
  await tick(0);
  await tick(1);
  assert.equal(pages.length,5,'clearing the backlog opens a fresh episode');
  accept=false;
  await tick(5);
  assert.equal(pages.length,5);
  const peak=attempted.at(-1);
  accept=true;
  await tick(2);
  assert.equal(pages.length,6,'retry remains due when current growth is material even below the attempted peak');
  assert.deepEqual(attempted.at(-1),peak,'lower-count retry keeps the same key and historical message');
  // A record of an earlier version counted missed pickups too: 9 then hides a rise from 2 to 6 missed starts.
  store.db.prepare("UPDATE bridge_state SET value=json_remove(json_set(value,'$.sent',9),'$.of') WHERE key='dispatch_deadline:w1:page_count'").run();
  await tick(2);
  assert.equal(pages.length,6,'the count is learned again without an alert');
  await tick(6);
  assert.equal(pages.length,7);
});

test('many missed pickups do not hide a missed start',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());migrateDispatchDeadlines(db);
  const early='2026-12-01T00:00:00.000Z',later='2026-12-01T01:00:00.000Z';
  for(let i=0;i<25;i++)db.prepare("INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms,lapsed_at) VALUES(?,'w1','w','known',?,1,?)").run('p'+i,early,early);
  db.prepare("INSERT INTO start_deadlines(claim_id,request_id,worker,opened_at,bound_ms,observable,lapsed_at) VALUES('c','late-start','w1',?,1,1,?)").run(later,later);
  assert.deepEqual(new DispatchDeadlines(db).lapsedStarts('w1').map(row=>row.request_id),['late-start']);
});
test('a damaged pause time counts as no pause, and stops nobody',t=>{
  const h=fixture(t);h.add('hurt');h.add('well','other');
  h.wake('w1',8);h.wake('w2',8,'other');
  h.allStarted.add('dot').add('other');h.swept();
  h.db.prepare("UPDATE pickup_deadlines SET paused_since='not a time' WHERE request_id='hurt'").run();
  h.advance(5_000);h.allStarted.clear();h.swept();
  assert.deepEqual(['hurt','well'].map(id=>[h.row(id).paused_since,h.row(id).paused_ms]),[[null,0],[null,5_000]]);
  h.advance(T);h.swept();
  assert.ok(h.row('hurt').lapsed_at&&h.row('well').lapsed_at);
});
test('a fault in one worker undoes only its own part; its clock then stands still until a pass succeeds',t=>{
  const h=fixture(t);h.add('gone');h.add('late');h.add('well','other');
  h.wake('w1',8);h.wake('w2',8,'other');
  const faults=[],pass=()=>h.d.sweep(h.at(),{pickupClosure:row=>h.jobs.get(row.request_id).closed??null,claimStillActive:row=>h.claims.has(row.claim_id),
    allLanesStarted:()=>false,onFault:worker=>faults.push(worker)});
  h.db.exec("CREATE TRIGGER inert_fault BEFORE UPDATE OF lapsed_at ON pickup_deadlines WHEN NEW.worker='dot' BEGIN SELECT RAISE(ABORT,'inert fault'); END");
  h.jobs.get('gone').closed='cancelled';h.advance(T);pass();
  assert.deepEqual(faults,['dot']);
  assert.equal(h.row('gone').closed_at,null,'what the pass wrote for this worker before the fault is undone');
  assert.ok(h.row('well').lapsed_at,'the other worker is counted');
  assert.equal(h.row('late').paused_since,h.at());
  h.db.exec('DROP TRIGGER inert_fault');
  h.advance(60_000);pass();
  assert.equal(h.row('late').paused_ms,60_000,'the time of the fault does not count as waiting');
  assert.ok(h.row('gone').closed_at&&h.row('late').lapsed_at);assert.deepEqual(faults,['dot']);
});
