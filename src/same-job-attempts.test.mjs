import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {Store,loadRedeliveryLimits} from './store.mjs';
import {lifecycleTypes} from './lifecycle.mjs';
import {recordGrant} from './same-job-attempts.mjs';
import {formatGetSummary} from './get-summary.mjs';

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
  raw.exec('DROP TABLE same_job_attempt_ledgers');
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
  f.submit('job_new'); f.claim('job_new');
  assert.equal(f.store.get('job_new').attempts.list.length,1);
  assert.equal('attempts' in f.store.get('job_old'),false,'the old job keeps its legacy read');
});
