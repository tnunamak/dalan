// W2a rows on the one effect ledger: route switch (v3:452), report-text bound (v3:471), retention retire (v3:475),
// delivery attempts (v3:468) and the admission-time chain depth (v3:456). Each test fails when its rule is removed.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import * as W from '../src/w2-effects.mjs';
import {bindOwnerAttention} from '../src/owner-attention.mjs';

const T0=Date.UTC(2034,0,1,12,0,0), MIN=60000;
const digest=text=>createHash('sha256').update(text).digest('hex');
function ledger(t,{ready=()=>T0,root=id=>id}={}) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  W.migrateW2Effects(db);
  const state={now:T0};
  const effects=W.createW2Effects({db,clock:()=>state.now,rootOf:root,readyOf:ready,gates:{check:()=>null}});
  const tx=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  for(const route of ['r1','r2']) effects.bind({owner:'o',kind:'continue',route,enabled:true,maxUnitCost:10});
  let n=0;
  const reserve=(over={})=>tx(()=>effects.reserve({owner:'o',requestId:`job-${over.job??++n}`,revision:0,eventId:`ev-${over.job??n}`,kind:'continue',
    route:'r1',caller:'receiver',bodyDigest:digest('b'),cost:1,...over}));
  return {db,effects,state,tx,reserve};
}

test('W2a-27: an occurrence that has an effect row cannot be reserved through another route, binding or revision', t => {
  const {effects,reserve,db}=ledger(t);
  const first=reserve({job:1});
  assert.equal(first.state,'reserved');
  const other=reserve({job:1,route:'r2'});
  assert.deepEqual([other.state,other.reason],['refused','occurrence_route_switch_refused']);
  const unbound=reserve({job:1,route:'nobody'});
  assert.equal(unbound.reason,'occurrence_route_switch_refused');
  const revision=reserve({job:1,route:'r2',revision:1});
  assert.equal(revision.reason,'occurrence_route_switch_refused');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,1,'nothing was written for the other route');
  assert.equal(reserve({job:1}).replayed,true,'the original route still replays');
  assert.equal(effects.get(first.effectKey).state,'reserved');
});

test('W2a-27: a definite pre-accept refusal lets an alert, never a continuation, take the owner\'s new route', t => {
  const {db,effects,reserve,tx}=ledger(t);
  bindOwnerAttention(db,effects,'a1','o');
  effects.bind({owner:'o',kind:'attention',route:'t3:a2',enabled:true,maxUnitCost:0});
  const alert=over=>tx(()=>effects.reserve({owner:'o',requestId:'',eventId:'cond-1',kind:'attention',route:'t3:a1',caller:'receiver',bodyDigest:digest('b'),cost:0,...over}));
  const a=alert(); assert.equal(a.state,'reserved');
  effects.markSending(a.effectKey);
  assert.equal(alert({route:'t3:a2',revision:1}).reason,'occurrence_route_switch_refused','a sending alert never switches');
  effects.transition(a.effectKey,'sending','rejected_before_accept','not_accepted');
  assert.equal(alert({route:'t3:a2',revision:1}).reason,'occurrence_route_switch_refused','enabled is not separately selected');
  bindOwnerAttention(db,effects,'a2','o');
  assert.equal(alert({route:'t3:a2',revision:1}).state,'reserved');
  const c=reserve({job:5}); effects.markSending(c.effectKey); effects.transition(c.effectKey,'sending','rejected_before_accept','x');
  assert.equal(reserve({job:5,route:'r2',revision:1}).reason,'occurrence_route_switch_refused');
});

test('W2a-51: a start read of report text over 64 KiB delivers no bytes, holds with a typed reason and keeps the effect', t => {
  const {effects,reserve}=ledger(t);
  const read=bytes=>{ let loaded=0; const out=effects.startRead({effectKey:accepted.effectKey,reference:'r',size:bytes.length,sha256:digest(bytes),
    authorize:()=>({qualified:true}),loadBytes:()=>{ loaded++; return Buffer.from(bytes); }}); return {out,loaded}; };
  const accepted=reserve({job:1}); effects.markSending(accepted.effectKey); effects.transition(accepted.effectKey,'sending','host_accepted');
  const ok=read('x'.repeat(W.REPORT_TEXT_MAX_BYTES)); assert.equal(ok.out.state,'ready','exactly 64 KiB is allowed');
  const big=read('x'.repeat(W.REPORT_TEXT_MAX_BYTES+1));
  assert.deepEqual([big.out.state,big.out.reason,big.out.bytes],['held','inbox_only:report_too_large',undefined]);
  assert.equal(big.loaded,0,'the oversize bytes are not even loaded');
  const row=effects.get(accepted.effectKey);
  assert.deepEqual([row.state,row.reason],['host_accepted','inbox_only:report_too_large']);
  // A reference that lies about its size is held when the loaded bytes are over the bound.
  const liar=effects.startRead({effectKey:accepted.effectKey,reference:'r',size:3,sha256:digest('abc'),authorize:()=>({qualified:true}),
    loadBytes:()=>Buffer.alloc(W.REPORT_TEXT_MAX_BYTES+1)});
  assert.equal(liar.reason,'inbox_only:report_too_large'); assert.equal(liar.bytes,undefined);
});

test('W2a-33: the chain root follows follows, revises and after links; root and depth are fixed at admission and cannot change', async t => {
  const {Store}=await import('../src/store.mjs');
  const dir=mkdtempSync(join(tmpdir(),'w2-chain-')); 
  const store=new Store(join(dir,'s.db'),{now:()=>T0});
  t.after(()=>{ store.db.close(); rmSync(dir,{recursive:true,force:true}); });
  const payload=id=>({schema_version:1,request_id:id,brief:`b ${id}`,inputs:[],expected_output:'one',execution_scope:'read-only'});
  const submit=(id,{follows=null,revises=null}={})=>store.submit(payload(id),{mode:'none'},'','owner',false,null,'normal',null,payload(id),null,undefined,
    null,'host',null,null,null,null,null,null,null,null,revises,follows);
  const finish=id=>store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
  submit('job-aaaa'); finish('job-aaaa'); submit('job-bbbb',{follows:{prior_id:'job-aaaa',prior_token:'owner'}}); finish('job-bbbb'); submit('job-cccc',{revises:{prior_id:'job-bbbb',prior_token:'owner'}});
  finish('job-cccc'); submit('job-dddd',{follows:{prior_id:'job-cccc',prior_token:'owner'}});
  assert.deepEqual(['job-aaaa','job-bbbb','job-cccc','job-dddd'].map(id=>store.w2ChainRoot(id)),Array(4).fill('job-aaaa'));
  assert.deepEqual(['job-aaaa','job-bbbb','job-cccc','job-dddd'].map(id=>store.w2ChainDepth(id)),[0,1,2,3]);
  // An `after` follow-up that is still held is linked through held_followups.
  store.db.prepare("INSERT INTO held_followups(request_id,prior_id,owner_hash,submit_body,pass_result,on_failure,state,created_at) VALUES(?,?,'h','{}',0,'cancel','held','now')").run('held-1','job-dddd');
  assert.equal(store.w2ChainRoot('held-1'),'job-aaaa'); assert.equal(store.w2ChainDepth('held-1'),4);
  // Immutable: a later link or a direct write cannot move a recorded root or depth.
  assert.throws(()=>store.db.prepare("UPDATE w2_job_chain SET root_id='job-dddd',depth=0 WHERE request_id='job-dddd'").run(),/w2_job_chain_immutable/);
  assert.throws(()=>store.db.prepare("DELETE FROM w2_job_chain WHERE request_id='job-dddd'").run(),/w2_job_chain_immutable/);
  store.db.prepare('DELETE FROM job_follows WHERE request_id=?').run('job-dddd');
  assert.equal(store.w2ChainRoot('job-dddd'),'job-aaaa','a removed link row does not turn the job into a fresh root');

});

test('W2a-62: the sweep retires an expired reserved effect for good, keeps the dedup row and never moves the permit time', t => {
  const {effects,state,reserve,tx,db}=ledger(t);
  const a=reserve({job:1}), expires=effects.get(a.effectKey).expires_ms;
  state.now+=5*MIN; assert.equal(reserve({job:1}).replayed,true);
  assert.equal(effects.get(a.effectKey).expires_ms,expires,'a replay does not extend the permit time');
  assert.deepEqual(effects.retireExpired(),{retired:0,noted:0},'nothing is due yet');
  state.now=expires;
  assert.deepEqual(effects.retireExpired(),{retired:1,noted:0});
  const row=effects.get(a.effectKey);
  assert.deepEqual([row.state,row.reason],['retired','inbox_only:window_expired']);
  assert.equal(effects.markSending(a.effectKey),false,'a retired effect can never dispatch');
  for(const to of ['sending','host_accepted','reserved','held']) assert.throws(()=>effects.transition(a.effectKey,'retired',to),/w2_effect_transition_refused/);
  assert.equal(W.ALLOWED_TRANSITIONS.retired,undefined);
  for(const over of [{},{route:'r2'},{revision:1},{bodyDigest:digest('other')}]) {
    const again=reserve({job:1,...over});
    assert.deepEqual([again.state,again.reason],['refused','occurrence_retired'],'a retired occurrence is never fresh: '+JSON.stringify(over));
  }
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,1);
  assert.deepEqual(effects.retireExpired(),{retired:0,noted:0},'a second sweep changes nothing');
  void tx;
});

test('W2a-62: an unknown outcome stays unknown after expiry; only the expiry is noted', t => {
  const {effects,state,reserve,db}=ledger(t);
  const unknown=reserve({job:1}); effects.markSending(unknown.effectKey); effects.transition(unknown.effectKey,'sending','uncertain','send_unconfirmed');
  const sending=reserve({job:2}); effects.markSending(sending.effectKey);
  const accepted=reserve({job:3}); effects.markSending(accepted.effectKey); effects.transition(accepted.effectKey,'sending','host_accepted');
  state.now+=W.W2_LIMITS.continue.windowMs;
  assert.deepEqual(effects.retireExpired(),{retired:0,noted:2});
  assert.deepEqual([effects.get(unknown.effectKey).state,effects.get(unknown.effectKey).reason],['uncertain','send_unconfirmed']);
  assert.equal(effects.get(sending.effectKey).state,'sending');
  assert.equal(effects.get(accepted.effectKey).state,'host_accepted');
  assert.equal(effects.get(unknown.effectKey).expiry_noted_ms,state.now);
  const noted=state.now; state.now+=MIN; effects.retireExpired();
  assert.equal(effects.get(unknown.effectKey).expiry_noted_ms,noted,'the note is written once');
  assert.equal(effects.status('o').continue.owner_24h.used,3,'unknown outcomes keep their credit');
  assert.equal(reserve({job:1}).replayed,true,'the unknown effect still replays as itself');
  void db;
});

test('W2a-62: the bridge maintenance tick calls the sweep', async () => {
  const {readFileSync}=await import('node:fs');
  const server=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const start=server.indexOf('function maintain()'), maintain=server.slice(start,server.indexOf('\n}\n',start));
  assert.match(maintain,/store\.sweepW2Effects\(\)/);
});

test('W2a-62: a ledger table from before retired existed is upgraded in place with its rows kept', t => {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  W.migrateW2Effects(db);
  db.exec('DROP TABLE w2_effects');
  db.exec(`CREATE TABLE w2_effects(effect_key TEXT PRIMARY KEY, owner_ref TEXT NOT NULL, request_id TEXT NOT NULL, revision INTEGER NOT NULL,
    event_id TEXT NOT NULL, action_kind TEXT NOT NULL, binding_id TEXT NOT NULL, generation INTEGER NOT NULL, body_digest TEXT NOT NULL, root_ref TEXT NOT NULL,
    caller TEXT NOT NULL, installation_id TEXT, incarnation INTEGER, session_id TEXT, stop_generation TEXT, cost INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('reserved','sending','rejected_before_accept','host_accepted','turn_started','used','uncertain','held','suppressed','expired')),
    reason TEXT, ready_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL, reserved_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
    UNIQUE(owner_ref,request_id,revision,event_id,action_kind))`);
  db.prepare("INSERT INTO w2_bindings VALUES('b','o','continue','r',1,1,5,1,1)").run();
  db.prepare("INSERT INTO w2_effects VALUES('k','o','r',0,'e','continue','b',1,'d','r','receiver',NULL,NULL,NULL,NULL,1,'reserved',NULL,1,2,1,1)").run();
  W.migrateW2Effects(db);
  assert.equal(db.prepare("SELECT state FROM w2_effects WHERE effect_key='k'").get().state,'reserved');
  db.prepare("UPDATE w2_effects SET state='retired' WHERE effect_key='k'").run();
});

const reject=(effects,key)=>{ assert.equal(effects.markSending(key),true); effects.transition(key,'sending','rejected_before_accept','host_refused'); };

test('W2a-40: three attempts inside the window, retried only from a definite pre-accept refusal, with enforced backoff', t => {
  const {effects,state,reserve,tx}=ledger(t);
  const a=reserve({job:1}), key=a.effectKey;
  reject(effects,key);
  assert.deepEqual(tx(()=>effects.retry(key)),{ok:true,effectKey:key,attempt:2,nextAttemptMs:T0+W.RETRY_BACKOFF_BASE_MS.continue});
  assert.equal(effects.markSending(key),false,'the backoff time is enforced by the ledger');
  assert.equal(effects.sendRefusal(key),'retry_backoff');
  state.now+=W.RETRY_BACKOFF_BASE_MS.continue;
  reject(effects,key);
  const second=tx(()=>effects.retry(key,{retryAfterMs:60*1000}));
  assert.equal(second.attempt,3); assert.equal(second.nextAttemptMs,state.now+60*1000,'a host retry-after longer than the backoff wins');
  state.now+=60*1000-1; assert.equal(effects.markSending(key),false); state.now+=1;
  reject(effects,key);
  assert.equal(effects.get(key).state,'rejected_before_accept');
  assert.deepEqual(tx(()=>effects.retry(key)),{ok:false,reason:'retry_attempts_exhausted'},'a fourth attempt is refused');
  assert.equal(effects.get(key).state,'rejected_before_accept');
});

test('W2a-40: a retried row stays fenced: no start without a fence or with the old one, and its own claim starts', t => {
  const {effects,state,reserve,tx}=ledger(t);
  const a=reserve({job:1,fenced:true}), key=a.effectKey;
  assert.equal(typeof a.fence,'string');
  assert.equal(effects.markSending(key,{fence:a.fence}),true);
  effects.transition(key,'sending','rejected_before_accept','host_refused');
  tx(()=>effects.retry(key));
  state.now+=W.RETRY_BACKOFF_BASE_MS.continue;
  assert.equal(effects.sendRefusal(key),'fence_required','no fence, after the backoff, is refused');
  assert.equal(effects.markSending(key),false);
  assert.equal(effects.markSending(key,{fence:a.fence}),false,'the old fence does not start the retried attempt');
  const claim=reserve({job:1,fenced:true});
  assert.equal(typeof claim.fence,'string'); assert.notEqual(claim.fence,a.fence);
  assert.equal(reserve({job:1,fenced:true}).fence,undefined,'a later replay gets no fence');
  assert.equal(effects.markSending(key,{fence:claim.fence}),true,'the retried attempt starts with its own fresh fence');
});

test('W2a-40: even a forced reserved row cannot start a fourth attempt, and backoff is exponential and bounded', t => {
  const {db,effects,state,reserve,tx}=ledger(t);
  const key=reserve({job:1}).effectKey;
  for(let i=0;i<3;i++) { effects.markSending(key); db.prepare("UPDATE w2_effects SET state='reserved',next_attempt_ms=NULL WHERE effect_key=?").run(key); }
  assert.equal(effects.markSending(key),false); assert.equal(effects.sendRefusal(key),'retry_attempts_exhausted');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_attempts WHERE effect_key=?').get(key).n,3);
  assert.deepEqual([1,2,3,4,5,10].map(n=>W.retryBackoffMs(n)),[5000,10000,20000,40000,80000,W.RETRY_BACKOFF_MAX_MS]);
  void state; void tx;
});

test('W2a-40: no retry after unknown acceptance, from any state but a definite refusal', t => {
  const {effects,state,reserve,tx}=ledger(t);
  const sending=reserve({job:1}); effects.markSending(sending.effectKey);
  assert.equal(tx(()=>effects.retry(sending.effectKey)).reason,'retry_after_unknown_acceptance');
  effects.transition(sending.effectKey,'sending','uncertain','send_unconfirmed');
  assert.equal(tx(()=>effects.retry(sending.effectKey)).reason,'retry_after_unknown_acceptance');
  assert.equal(reserve({job:1,revision:1}).reason,'retry_after_unknown_acceptance','a new revision is a retry too');
  const accepted=reserve({job:2}); effects.markSending(accepted.effectKey); effects.transition(accepted.effectKey,'sending','host_accepted');
  assert.equal(tx(()=>effects.retry(accepted.effectKey)).reason,'retry_not_after_rejection');
  const fresh=reserve({job:3});
  assert.equal(tx(()=>effects.retry(fresh.effectKey)).reason,'retry_not_after_rejection');
  state.now+=W.W2_LIMITS.continue.windowMs;
  assert.equal(tx(()=>effects.retry(sending.effectKey)).reason,'retry_after_unknown_acceptance','a lapsed window does not turn unknown into a retry');
  assert.equal(effects.get(sending.effectKey).state,'uncertain');
});

test('W2a-40: no retry past the window, or when backoff or retry-after would land past it', t => {
  const {effects,state,reserve,tx}=ledger(t);
  const a=reserve({job:1}); reject(effects,a.effectKey);
  assert.equal(tx(()=>effects.retry(a.effectKey,{retryAfterMs:W.W2_LIMITS.continue.windowMs})).reason,'retry_window_expired');
  state.now+=W.W2_LIMITS.continue.windowMs;
  assert.equal(tx(()=>effects.retry(a.effectKey)).reason,'retry_window_expired');
  assert.equal(effects.get(a.effectKey).state,'rejected_before_accept');
});

test('W2a-40: one route cannot spend more than its fair share of retries', t => {
  const {effects,state,reserve,tx}=ledger(t);
  const keys=[1,2,3,4].map(job=>reserve({job}).effectKey);
  for(const key of keys) reject(effects,key);
  state.now+=W.RETRY_BACKOFF_BASE_MS.continue;
  for(const key of keys.slice(0,W.ROUTE_RETRIES_PER_WINDOW)) {
    assert.equal(tx(()=>effects.retry(key)).ok,true); state.now+=W.RETRY_BACKOFF_BASE_MS.continue; assert.equal(effects.markSending(key),true);
  }
  assert.equal(tx(()=>effects.retry(keys[3])).reason,'retry_route_limit');
  state.now+=W.W2_LIMITS.continue.windowMs;
});

test('W2a-40: a new revision is a retry: it needs the refusal, the backoff and attempts left, and never extends the permit time', t => {
  const {effects,state,reserve}=ledger(t);
  const a=reserve({job:1}); reject(effects,a.effectKey);
  assert.equal(reserve({job:1,revision:1}).reason,'retry_backoff');
  state.now+=W.RETRY_BACKOFF_BASE_MS.continue;
  const r1=reserve({job:1,revision:1});
  assert.equal(r1.state,'reserved'); assert.equal(r1.expiresMs,effects.get(a.effectKey).expires_ms,'the permit time is inherited, not renewed');
  reject(effects,r1.effectKey); state.now+=W.RETRY_BACKOFF_BASE_MS.continue*2;
  const r2=reserve({job:1,revision:2}); assert.equal(r2.state,'reserved'); reject(effects,r2.effectKey);
  state.now+=W.RETRY_BACKOFF_BASE_MS.continue*4;
  assert.equal(reserve({job:1,revision:3}).reason,'retry_attempts_exhausted','attempts are counted across revisions');
});

test('W2a-33: a job submitted from a session Dalan woke is charged to the waking chain, not a fresh root', async t => {
  const {Store}=await import('../src/store.mjs');
  const dir=mkdtempSync(join(tmpdir(),'w2-woken-'));
  const store=new Store(join(dir,'s.db'),{now:()=>T0});
  t.after(()=>{ store.db.close(); rmSync(dir,{recursive:true,force:true}); });
  const payload=id=>({schema_version:1,request_id:id,brief:`b ${id}`,inputs:[],expected_output:'one',execution_scope:'read-only'});
  store.submit(payload('job-wake'),{mode:'none'},'','owner',false,null,'normal',null,payload('job-wake'),null,undefined,null,'host');
  const db=store.db;
  // The wake of session sess-a for job-wake: a continue effect on route resume:claude:sess-a.
  const seed=(key,state,route='resume:claude:sess-a')=>{
    store.transaction(()=>store.w2Effects.bind({owner:'owner',kind:'continue',route,enabled:true,maxUnitCost:1}));
    const binding=db.prepare('SELECT binding_id FROM w2_bindings WHERE route=?').get(route).binding_id;
    db.prepare(`INSERT INTO w2_effects(effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,body_digest,root_ref,caller,cost,state,
      ready_ms,expires_ms,reserved_ms,updated_ms) VALUES(?,'owner','job-wake',0,?,'continue',?,1,?,'job-wake','receiver',1,?,?,?,?,?)`)
      .run(key,`ev-${key}`,binding,digest(key),state,T0,T0+15*MIN,T0,T0);
  };
  const record=(id,consumer,now)=>{ store.transaction(()=>W.recordJobChain(db,{requestId:id,consumer,now})); return [store.w2ChainRoot(id),store.w2ChainDepth(id)]; };
  seed('k-held','held','resume:claude:sess-held');
  assert.deepEqual(record('job-from-s0','session:claude:sess-held',T0+MIN),['job-from-s0',0],'a wake that never started gives no parent');
  seed('k1','host_accepted');
  assert.deepEqual(record('job-from-s1','session:claude:sess-a',T0+10*MIN),['job-wake',1],'the woken session cannot open a fresh chain');
  assert.deepEqual(record('job-from-s2','session:claude:sess-b',T0+10*MIN),['job-from-s2',0],'another session is not charged');
  assert.deepEqual(record('job-owner','owner-digest',T0+10*MIN),['job-owner',0],'a non-session consumer is not charged');
  assert.deepEqual(record('job-late','session:claude:sess-a',T0+W.WOKEN_SESSION_DESCENDANT_MS+MIN),['job-late',0],'past the window the session starts fresh');
});
