import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DispatchDeadlines, migrateDispatchDeadlines } from './dispatch-deadlines.mjs';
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
test('claiming every lane without work opens start deadlines but does not pause waiting jobs',t=>{
  const h=fixture(t);
  h.add('waiting');
  for(let i=0;i<8;i++)h.add('job'+i);
  h.wake();
  for(let i=0;i<8;i++)h.claim('job'+i);
  h.advance(T);h.swept();
  assert.equal(h.view('dot',0).start.lapsed,8);
  assert.equal(h.view('dot',0).pickup.lapsed,1);
});
test('only all lanes holding started work pause the clock; an old grant with a free lane does not',t=>{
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
    const job={schema_version:1,request_id:id,brief:'fixture waiting job',inputs:[],expected_output:'fixture'};
    store.submit(job,{mode:'none'},null,'owner',false,null,'normal',null,job,null,worker);
  };
  submit('job-preserve','dot');submit('job-muse','muse');
  store.db.exec('DROP TABLE pickup_deadlines; DROP TABLE start_deadlines; PRAGMA user_version=81;');
  store.db.close();store=make();t.after(()=>store.db.close());
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,82);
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
