import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {Store,loadRedeliveryLimits} from './store.mjs';
import {lifecycleTypes} from './lifecycle.mjs';
import {recordGrant} from './same-job-attempts.mjs';
import {openAttemptLedger} from './same-job-attempt-core.mjs';
import {formatGetSummary} from './get-summary.mjs';
import {parseWorkers} from './workers.mjs';

const worker='dot', subject='local-principal', silence=540_000;
const start=Date.parse('2026-12-12T22:00:00Z');
const tmp=fs.mkdtempSync(path.join(process.env.HOME,'.tmp','same-job-attempts-'));
test.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));

function fixture(t,{attempts={enabled:true,cap:3,workers:['muse']},file=':memory:',held=false}={}) {
  let now=start,mono=5000;
  const store=new Store(file,{w1QualifiedReservationWidth:8,now:()=>now,elapsedNow:()=>mono,bootId:'fixture-boot'});
  store.limits.workerClaimSilenceMs={[worker]:silence};
  if(attempts) store.limits.sameJobAttempts=attempts;
  // An undeclared worker's expired jobs stay held (stop_unproved): expiry is then not stop proof and the lane stays charged.
  if(held) store.workerUnmediatedEffects=()=>undefined;
  t.after(()=>{try{store.db.close();}catch{}});
  const submit=(id,extra={})=>store.submit({schema_version:1,request_id:id,brief:'A fixture job.',inputs:[],expected_output:'Result',execution_scope:'read-only',...extra},{mode:'none'},null,'owner');
  const claim=(id,acq='run-a')=>store.claim(id,'runner',subject,8,null,worker,acq,3_600_000);
  const ledger=id=>store.db.prepare('SELECT revision,body FROM same_job_attempt_ledgers WHERE job=?').get(id);
  return {store,submit,claim,ledger,tick(ms){now+=ms;mono+=ms;}};
}
const refusal=(fn,code)=>assert.throws(fn,e=>{
  const body=(()=>{try{return JSON.parse(e.message);}catch{return {};}})();
  return e.code===code||body.error===code;
},`expected ${code}`);

test('the setting parses, defaults to off, and rejects bad values',t=>{
  const file=path.join(tmp,'limits.json');
  const write=value=>fs.writeFileSync(file,JSON.stringify(value===undefined?{}:{same_job_attempts:value}),{mode:0o600});
  write(undefined); assert.equal(loadRedeliveryLimits(file).sameJobAttempts,undefined);
  write({enabled:false}); assert.equal(loadRedeliveryLimits(file).sameJobAttempts,undefined);
  write({enabled:true}); assert.deepEqual(loadRedeliveryLimits(file).sameJobAttempts,{enabled:true,cap:3,workers:[]});
  write({enabled:true,cap:2,workers:['muse']}); assert.deepEqual(loadRedeliveryLimits(file).sameJobAttempts,{enabled:true,cap:2,workers:['muse']});
  for(const bad of [null,[],{},{enabled:'yes'},{enabled:true,cap:0},{enabled:true,cap:11},{enabled:true,workers:['A B']},{enabled:true,workers:['muse','muse']},{enabled:true,extra:1}]) {
    write(bad); assert.throws(()=>loadRedeliveryLimits(file),/invalid same_job_attempts/);
  }
});

test('off by default: no ledger, no attempts in the job read, and the legacy late finish still revives a held run',t=>{
  const f=fixture(t,{attempts:null,held:true});
  f.submit('job_off'); const c=f.claim('job_off');
  assert.equal(f.ledger('job_off'),undefined);
  assert.equal('attempts' in f.store.get('job_off'),false);
  f.tick(silence+60_000);
  assert.deepEqual(f.store.sweepStaleLeases(),[]);
  assert.ok(f.store.stopUnprovedHold('job_off',c.claim_id),'expiry held the run without stop proof');
  const done=f.store.finish('job_off',c.claim_id,'completed','Finished','Result',subject,null,worker);
  assert.equal(done.duplicate,false,'legacy: the held run came back and its report was accepted');
});

test('the first grant opens the ledger and every attempt shows in the job read; scope, opt-out and pin',t=>{
  const f=fixture(t);
  f.submit('job_a'); const c=f.claim('job_a');
  const view=f.store.get('job_a').attempts;
  assert.deepEqual(view,{cap:3,hand_over:true,list:[{number:1,worker,stage:'claimed',epoch:1}]});
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id='job_a' AND type='attempt_opened'").get().n,1);
  // Exact retry of the same claim writes nothing.
  const before=f.ledger('job_a').revision;
  assert.equal(f.claim('job_a').duplicate,true);
  assert.equal(f.ledger('job_a').revision,before);
  assert.match(formatGetSummary(f.store.get('job_a'),{id:'job_a',cli:'dalan'}),/Attempts \(1 of at most 3\):\n  1\. dot: claimed/);
  // Implementation work is outside the approved scope: no ledger, legacy behaviour.
  f.submit('job_impl',{execution_scope:'implementation',inputs:[{github_repo:'o/r',base_sha:'a'.repeat(40)}]});
  assert.equal(f.store.get('job_impl').status,'queued');
  // A job can opt out of hand-over (still visible) or pin a worker (pin elsewhere leaves it a legacy job).
  f.submit('job_out',{attempts:{opt_out:true}}); f.claim('job_out','run-b');
  assert.equal(f.store.get('job_out').attempts.hand_over,false);
  f.submit('job_pin',{attempts:{pin:worker}}); f.claim('job_pin','run-c');
  assert.deepEqual([f.store.get('job_pin').attempts.pinned,f.store.get('job_pin').attempts.hand_over],[worker,false]);
  f.submit('job_far',{attempts:{pin:'muse'}}); f.claim('job_far','run-d');
  assert.equal(f.ledger('job_far'),undefined);
  void c;
});

test('a claim can never change the worker of an attempt',t=>{
  const f=fixture(t);
  f.submit('job_w'); f.claim('job_w');
  f.store.db.exec('BEGIN IMMEDIATE');
  try { refusal(()=>recordGrant(f.store,'job_w',{claim_id:'claim_x',epoch:2,worker:'muse'}),'attempt_worker_mismatch'); }
  finally { f.store.db.exec('ROLLBACK'); }
});

test('expiry fences the exact epoch: a late report is refused, the lane stays charged, and nothing is proved stopped',t=>{
  const f=fixture(t,{held:true});
  f.submit('job_e'); const c=f.claim('job_e');
  const reportsBefore=()=>f.store.db.prepare('SELECT count(*) n FROM reports').get().n;
  f.tick(silence+60_000);
  assert.deepEqual(f.store.sweepStaleLeases(),[]);
  const hold=f.store.stopUnprovedHold('job_e',c.claim_id);
  assert.ok(hold&&!hold.resolution,'the run is held without stop proof');
  const view=f.store.get('job_e').attempts.list[0];
  assert.deepEqual([view.stage,view.expired,view.expiry_signal,view.epoch],['held',true,'claim_work_silence',1]);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id='job_e' AND type='attempt_expired'").get().n,1);
  // The ledger recorded no stop and freed no lane: the claim row is still active and the hold still charges the worker.
  assert.equal(f.store.db.prepare("SELECT state FROM claims WHERE request_id='job_e'").get().state,'active');
  assert.equal(f.store.workerOccupiedClaims(worker),1,'the held run still occupies its lane');
  const revision=f.ledger('job_e').revision;
  refusal(()=>f.store.finish('job_e',c.claim_id,'completed','Late','Late result',subject,null,worker),'stale_attempt_authority');
  assert.equal(reportsBefore(),0);
  // The held run cannot come back and keep working either.
  assert.throws(()=>f.store.progress('job_e',c.claim_id,'still here',subject,false,worker),/lease_expired|stale_attempt_authority/);
  assert.ok(f.store.stopUnprovedHold('job_e',c.claim_id)&&!f.store.stopUnprovedHold('job_e',c.claim_id).resolution,'still held after the refused calls');
  assert.equal(f.ledger('job_e').revision,revision,'refused calls changed nothing');
  // Observing the same expiry again, or for another epoch, changes nothing.
  f.tick(1_000);
  assert.deepEqual(f.store.sweepStaleLeases(),[]);
  assert.equal(f.ledger('job_e').revision,revision);
});

test('a stale epoch cannot report; the current epoch can, once; an exact replay reads the receipt; the ledger then closes',t=>{
  const f=fixture(t);
  f.submit('job_s'); const first=f.claim('job_s');
  f.tick(silence+60_000);
  assert.deepEqual(f.store.sweepStaleLeases(),['job_s'],'a declared-safe worker is released at expiry and the job requeues');
  assert.equal(f.store.get('job_s').attempts.list[0].expired,true);
  const second=f.claim('job_s','run-b');
  assert.equal(second.epoch,2);
  assert.deepEqual(f.store.get('job_s').attempts.list,[{number:1,worker,stage:'claimed',epoch:2}],'the same attempt carries the new epoch; nothing carries the old expiry');
  refusal(()=>f.store.finish('job_s',first.claim_id,'completed','Old','Old epoch result',subject,null,worker),'claim_superseded');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM reports').get().n,0);
  const done=f.store.finish('job_s',second.claim_id,'completed','Done','Result',subject,null,worker);
  assert.equal(done.duplicate,false);
  const replay=f.store.finish('job_s',second.claim_id,'completed','Done','Result',subject,null,worker);
  assert.deepEqual([replay.duplicate,replay.receipt_id],[true,done.receipt_id]);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM reports').get().n,1);
  assert.equal(f.store.get('job_s').attempts.closed,true);
  assert.equal(JSON.parse(f.ledger('job_s').body).terminal,true);
});

test('a cancel closes the ledger and a late report is still audit evidence only',t=>{
  const f=fixture(t);
  f.submit('job_c'); const c=f.claim('job_c');
  f.store.cancel('job_c','owner changed their mind');
  assert.equal(f.store.get('job_c').attempts.closed,true);
  assert.throws(()=>f.store.finish('job_c',c.claim_id,'completed','Late','Late result',subject,null,worker),/assignment_cancelled/);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM reports').get().n,0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM late_evidence').get().n,1);
});

test('a new epoch by idle rotation moves the same attempt to the new grant',t=>{
  const f=fixture(t);
  f.submit('job_r'); const c=f.claim('job_r');
  f.store.db.exec('BEGIN IMMEDIATE');
  let next;
  try { next=f.store.startNextEpoch(f.store.db.prepare('SELECT * FROM claims WHERE request_id=?').get('job_r'),'runner','run-r',3_600_000,null); f.store.db.exec('COMMIT'); }
  catch(error) { f.store.db.exec('ROLLBACK'); throw error; }
  assert.deepEqual(f.store.get('job_r').attempts.list,[{number:1,worker,stage:'claimed',epoch:next.epoch}]);
  refusal(()=>f.store.finish('job_r',c.claim_id,'completed','Old','Old',subject,null,worker),'claim_superseded');
});

test('upgrade: a copy of the current schema without attempts or the new event types opens, keeps its rows and then works',t=>{
  const file=path.join(tmp,'upgrade.db');
  const seed=fixture(t,{attempts:null,file});
  seed.submit('job_old'); seed.claim('job_old');
  const eventsBefore=seed.store.db.prepare('SELECT type,at,actor,source,reason,worker FROM lifecycle_events ORDER BY id').all().map(e=>({...e}));
  const version=seed.store.db.prepare('PRAGMA user_version').get().user_version;
  seed.store.db.close();
  // The previous release: no ledger table, and a lifecycle table whose CHECK lists none of the attempt types.
  const raw=new DatabaseSync(file);
  raw.exec('DROP TABLE same_job_attempt_ledgers; DROP TABLE same_job_attempt_gate;');
  for(const [table,column] of [['assignments','target_worker'],['claims','worker']])
    raw.exec(`DROP TRIGGER ${table}_${column}_immutable; CREATE TRIGGER ${table}_${column}_immutable BEFORE UPDATE OF ${column} ON ${table} BEGIN SELECT RAISE(ABORT,'${table}.${column} is immutable'); END;`);
  const oldTypes=lifecycleTypes.filter(type=>!type.startsWith('attempt_'));
  const sql=raw.prepare("SELECT sql FROM sqlite_master WHERE name='lifecycle_events'").get().sql;
  const attached=raw.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='lifecycle_events' AND type IN ('index','trigger') AND sql IS NOT NULL").all().map(r=>r.sql);
  raw.exec('DROP TABLE lifecycle_events');
  raw.exec(sql.replace(/CHECK\(type IN \([^)]*\)\)/,`CHECK(type IN (${oldTypes.map(type=>`'${type}'`).join(',')}))`));
  for(const statement of attached) raw.exec(statement);
  const insert=raw.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source,reason,worker) VALUES('job_old',?,?,?,?,?,?)");
  for(const e of eventsBefore) insert.run(e.type,e.at,e.actor,e.source,e.reason,e.worker);
  assert.throws(()=>raw.exec("INSERT INTO lifecycle_events(request_id,type,at,actor,source) VALUES('x','attempt_opened','t','a','live')"),/CHECK constraint failed/);
  assert.equal(raw.prepare("SELECT 1 FROM sqlite_master WHERE name='same_job_attempt_ledgers'").get(),undefined);
  raw.close();
  const f=fixture(t,{file,attempts:{enabled:true,cap:3,workers:[]}});
  assert.equal(f.store.db.prepare('PRAGMA user_version').get().user_version,version,'no schema number change: the step is additive');
  assert.deepEqual(f.store.db.prepare('SELECT type,at,actor,source,reason,worker FROM lifecycle_events WHERE id<=? ORDER BY id').all(eventsBefore.length).map(e=>({...e})),eventsBefore,'every event survives, in order');
  assert.ok(lifecycleTypes.every(type=>f.store.db.prepare("SELECT sql FROM sqlite_master WHERE name='lifecycle_events'").get().sql.includes(`'${type}'`)));
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM same_job_attempt_ledgers").get().n,0,'a job from before the upgrade has no ledger');
  assert.throws(()=>f.store.db.exec("UPDATE lifecycle_events SET reason='x'"),/append-only/,'the append-only triggers came back');
  // The two immutability triggers were replaced by gated ones: still immutable to anyone else, same value allowed.
  for(const [table,column] of [['assignments','target_worker'],['claims','worker']])
    assert.match(f.store.db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(`${table}_${column}_immutable`).sql,/same_job_attempt_gate/);
  assert.throws(()=>f.store.db.exec("UPDATE assignments SET target_worker='muse' WHERE request_id='job_old'"),/target_worker is immutable/);
  assert.throws(()=>f.store.db.exec("UPDATE claims SET worker='muse' WHERE request_id='job_old'"),/worker is immutable/);
  f.store.db.exec("UPDATE assignments SET target_worker=target_worker WHERE request_id='job_old'");
  f.submit('job_new'); f.claim('job_new');
  assert.equal(f.store.get('job_new').attempts.list.length,1);
  assert.equal('attempts' in f.store.get('job_old'),false,'the old job keeps its legacy read');
});

// Two named workers, each with a live built-in connection, so a job can be handed from dot to muse.
const conn={dot:'conn-dot',muse:'conn-muse'};
function pair(t,{attempts={enabled:true,cap:3,workers:['muse']},second=true,readPickupAttemptEvidence}={}) {
  let now=start;
  const workers=parseWorkers({workers:{dot:{unmediated_effects:false},...(second?{muse:{unmediated_effects:false}}:{})}},
    {builtin:true,builtinConnectionIds:()=>Object.values(conn)});
  const store=new Store(':memory:',{capacity:8,now:()=>now,elapsedNow:()=>now,bootId:'fixture-boot',workers,destinationProfile:()=>workers,
    connectionIsLive:id=>Object.values(conn).includes(id),readPickupAttemptEvidence});
  store.limits.workerClaimSilenceMs={dot:silence,muse:silence};
  if(attempts) store.limits.sameJobAttempts=attempts;
  for(const w of second?['dot','muse']:['dot'])
    store.subscribe(`sub-${w}`,`https://inert-${w}.invalid/hook`,'synthetic-fixture-key',new Date(now+86_400_000).toISOString(),subject,w,
      {builtin:true,issuer:'fixture',connection_id:conn[w],connection:{worker:w}});
  t.after(()=>{try{store.db.close();}catch{}});
  const submit=(id,extra={})=>{
    const a={schema_version:1,request_id:id,brief:'A fixture job.',inputs:[],expected_output:'Result',execution_scope:'read-only',...extra};
    store.submit(a,{mode:'none'},null,'owner',false,null,'normal',null,a,null,'dot','worker','worker');
  };
  const claim=(w,id,acq)=>store.claim(id,`runner-${w}`,subject,8,null,w,acq,3_600_000,null,conn[w]);
  const listed=w=>store.listPending(w).map(x=>x.request_id);
  return {store,submit,claim,listed,tick(ms){now+=ms;}};
}

test('a run that went quiet and was released hands the job to the next approved worker, in one transaction, with every attempt visible',t=>{
  const f=pair(t);
  f.submit('job_h'); const first=f.claim('dot','job_h','acq-1');
  f.tick(silence+60_000);
  assert.deepEqual(f.store.sweepStaleLeases(),['job_h']);
  const job=f.store.get('job_h');
  assert.equal(job.target_worker,'muse');
  assert.equal(job.status,'queued');
  assert.deepEqual(job.attempts.list,[
    {number:1,worker:'dot',stage:'ended',expired:true,expiry_signal:'claim_work_silence',epoch:1,end_reason:'worker_dark'},
    {number:2,worker:'muse',stage:'queued'}]);
  assert.deepEqual(f.listed('muse'),['job_h']);
  assert.deepEqual(f.listed('dot'),[]);
  const types=f.store.db.prepare("SELECT type,reason FROM lifecycle_events WHERE request_id='job_h' AND type IN ('attempt_ended','queued') ORDER BY id").all().map(x=>[x.type,x.reason]);
  assert.deepEqual(types.slice(-2),[['attempt_ended','attempt 1: worker_dark'],['queued','handed_over to muse']].map(x=>x));
  // The old worker cannot claim it again or report on it; the new worker's claim is a new epoch of attempt 2.
  assert.throws(()=>f.claim('dot','job_h','acq-1b'),/not found|invalid claim|claimed/);
  refusal(()=>f.store.finish('job_h',first.claim_id,'completed','Old','Old result',subject,null,'dot'),'stale_attempt_authority');
  const second=f.claim('muse','job_h','acq-2');
  assert.equal(second.epoch,2);
  assert.equal(f.store.db.prepare("SELECT worker FROM claims WHERE request_id='job_h'").get().worker,'muse');
  assert.deepEqual(f.store.get('job_h').attempts.list.map(a=>[a.number,a.worker,a.stage,a.end_reason??null]),[[1,'dot','ended','worker_dark'],[2,'muse','claimed',null]]);
  const done=f.store.finish('job_h',second.claim_id,'completed','Done','Result',subject,null,'muse',null,null,conn.muse);
  assert.equal(done.duplicate,false);
  assert.equal(f.store.get('job_h').attempts.closed,true);
});

test('an authenticated release hands the job back; the cap, an opt-out, a pin, a missing worker and a held run each stop a hand-over',t=>{
  const f=pair(t);
  f.submit('job_b'); const c=f.claim('dot','job_b','acq-b');
  f.store.releaseWorkerClaim('job_b',c.claim_id,c.epoch,'cannot run this here',{subject,worker:'dot',connectionId:conn.dot});
  assert.deepEqual(f.store.get('job_b').attempts.list.map(a=>[a.number,a.worker,a.stage,a.end_reason??null]),[[1,'dot','ended','handed_back'],[2,'muse','queued',null]]);
  assert.equal(f.store.get('job_b').target_worker,'muse');
  // The second worker's run also goes quiet: no untried approved worker is left, so the job stays queued for muse.
  f.claim('muse','job_b','acq-b2'); f.tick(silence+60_000);
  assert.deepEqual(f.store.sweepStaleLeases(),['job_b']);
  assert.equal(f.store.get('job_b').target_worker,'muse');
  assert.deepEqual(f.store.get('job_b').attempts.list.map(a=>[a.number,a.stage]),[[1,'ended'],[2,'held']]);
  // Cap of one attempt: nothing to open.
  const capped=pair(t,{attempts:{enabled:true,cap:1,workers:['muse']}});
  capped.submit('job_cap'); capped.claim('dot','job_cap','a'); capped.tick(silence+60_000);
  assert.deepEqual(capped.store.sweepStaleLeases(),['job_cap']);
  assert.deepEqual([capped.store.get('job_cap').target_worker,capped.store.get('job_cap').attempts.list.length],['dot',1]);
  // Opt-out, a pin, and a worker the bridge does not know.
  for(const [id,extra,second] of [['job_out',{attempts:{opt_out:true}},true],['job_pin',{attempts:{pin:'dot'}},true],['job_none',{},false]]) {
    const g=pair(t,{second}); g.submit(id,extra); g.claim('dot',id,'a'); g.tick(silence+60_000);
    assert.deepEqual(g.store.sweepStaleLeases(),[id]);
    assert.equal(g.store.get(id).target_worker,'dot',id);
    assert.equal(g.store.get(id).attempts.list.length,1,id);
  }
  // A run that expires with no release basis stays held with its worker: expiry alone moves nothing.
  const held=pair(t); held.store.workerUnmediatedEffects=()=>undefined;
  held.submit('job_held'); held.claim('dot','job_held','a'); held.tick(silence+60_000);
  assert.deepEqual(held.store.sweepStaleLeases(),[]);
  assert.deepEqual([held.store.get('job_held').target_worker,held.store.get('job_held').status,held.store.get('job_held').attempts.list.length],['dot','claimed',1]);
});


function pickupMoveFixture(t,{condition='valid',mode='offered'}={}) {
  const id='pickup-move';
  let reads=0;
  const f=pair(t,{readPickupAttemptEvidence:facts=>{
    reads++;
    const {job,attempt,wake}=facts;
    if(condition==='unverified')return null;
    if(condition==='throws')throw new Error('inert authority unavailable');
    if(condition==='async')return Promise.resolve({});
    return {...facts,ownerConsent:condition!=='consent',reason:{type:'handed_back'},
      ...(condition==='wrong-revision'?{revision:facts.revision-1}:{}),
      ...(condition==='wrong-wake'?{wake:'unrelated'}:{}),
      ...(condition==='wrong-next'?{nextRoute:{...facts.nextRoute,execution:'host'}}:{}),
      ...(condition==='wrong-generation'?{generation:'earlier-boot'}:{}),
      retirement:{job,number:attempt,
        ...(mode==='offered'?{kind:'verified_non_start',offer:condition==='wrong-offer'?'unrelated':wake}:
          {kind:'durable_never_disclosed'})}};
  }});
  const {store}=f;
  f.submit(id,condition==='pinned'?{attempts:{pin:'dot'}}:condition==='opted-out'?{attempts:{opt_out:true}}:{});
  store.deadlineEligibleJobs=()=>[{request_id:id}]; // inert eligibility seam; actual pickup sweep owns the deadline cut
  const wake='fixture-wake';
  store.db.prepare("INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms) VALUES(?,'dot',?,'known',?,1000)")
    .run(id,wake,new Date(start).toISOString());
  const route=worker=>({worker,relationship:'none',repoGrant:worker+'/none',scope:'read-only',reader:'owner',execution:'worker',capabilities:'none'});
  const firstRoute=route('dot'), nextRoute=route('muse');
  const ledger=openAttemptLedger({enabled:true,ownerConsent:true,publicReadOnly:true,externalActions:false,attachments:false,
    job:id,revision:1,deadline:start+30_000,cap:2,routes:[firstRoute,nextRoute],firstRoute});
  if(mode==='offered')Object.assign(ledger.attempts[0],{stage:'offered',disclosed:true,offer:wake});
  if(condition!=='no-ledger')store.db.prepare('INSERT INTO same_job_attempt_ledgers VALUES(?,?,?)').run(id,1,JSON.stringify(ledger));
  if(condition==='off')delete store.limits.sameJobAttempts;
  if(condition==='no-reader')delete store.readPickupAttemptEvidence;
  if(condition==='removed-route')store.limits.sameJobAttempts.workers=[];
  if(condition==='missing-profile')store.workers=parseWorkers({workers:{dot:{unmediated_effects:false}}},{builtin:true});
  if(condition==='old-claim'){
    f.claim('dot',id,'inert-grant');
    store.db.prepare("UPDATE assignments SET status='queued' WHERE request_id=?").run(id);
    store.db.prepare("UPDATE pickup_deadlines SET closed_at=NULL,closed_reason=NULL WHERE request_id=?").run(id);
  }
  return {...f,id,reads:()=>reads,row:()=>store.db.prepare('SELECT * FROM pickup_deadlines WHERE request_id=?').get(id)};
}

test('pickup lapse moves the same never-claimed job only with exact owner authority and qualified non-start',t=>{
  const f=pickupMoveFixture(t);
  const before=f.store.get(f.id);
  f.tick(750); f.store.sweepDispatchDeadlines();
  assert.equal(f.row().lapsed_at,null);
  assert.equal(f.reads(),0);
  f.tick(250); f.store.sweepDispatchDeadlines();
  const after=f.store.get(f.id);
  assert.equal(after.target_worker,'muse');
  assert.equal(after.status,'queued');
  assert.equal(after.request_id,before.request_id);
  assert.equal(after.valid_until,before.valid_until);
  assert.equal(after.claim??null,null);
  assert.equal(after.report,null);
  assert.equal(f.row().closed_reason,'re_placed');
  assert.deepEqual(after.attempts.list,[{number:1,worker:'dot',stage:'ended',end_reason:'handed_back'},{number:2,worker:'muse',stage:'queued'}]);
  assert.equal(f.store.db.prepare('SELECT revision FROM same_job_attempt_ledgers WHERE job=?').get(f.id).revision,2);
  f.store.sweepDispatchDeadlines();
  assert.equal(f.reads(),1,'only the original open row can move this attempt');
});

test('pickup lapse can retire an exact never-disclosed queued attempt, but never by absence of claim alone',t=>{
  const f=pickupMoveFixture(t,{mode:'queued'});
  f.tick(1000); f.store.sweepDispatchDeadlines();
  assert.equal(f.store.get(f.id).target_worker,'muse');
});

for(const condition of ['off','no-ledger','no-reader','unverified','throws','async','consent','wrong-revision','wrong-wake','wrong-next','wrong-generation','wrong-offer','pinned','opted-out','removed-route','missing-profile','old-claim']){
  test('pickup lapse leaves placement unchanged: '+condition,t=>{
    const f=pickupMoveFixture(t,{condition});
    const revision=()=>f.store.db.prepare('SELECT revision FROM same_job_attempt_ledgers WHERE job=?').get(f.id)?.revision;
    const before=revision();
    f.tick(1000); f.store.sweepDispatchDeadlines();
    assert.ok(f.row().lapsed_at,'deadline remains observable even when no move is authorized');
    assert.equal(f.store.get(f.id).target_worker,'dot');
    assert.equal(revision(),before);
    assert.equal(f.row().closed_at,null);
  });
}
