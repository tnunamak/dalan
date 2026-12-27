import assert from 'node:assert/strict';
import {createHash,createPrivateKey,randomBytes,sign} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {ALLOWED_TRANSITIONS,DAY_MS,HOST_RECEIPT_LIVE,displayStage,W2_LIMITS,createW2Effects,migrateW2Effects,w2EffectFence,w2Gates} from '../src/w2-effects.mjs';
import {ISOLATION,authMessage,authenticateInstallation,generateReceiptKeyPair,migrateW2Installation,pairInstallation,depairInstallation} from '../src/w2-installation.mjs';
import {migrateW2ReturnJournal} from '../src/w2-return-journal.mjs';
import {migrateW2OwnerPolicy,sealOwnerPolicy} from '../src/w2-owner-policy.mjs';
import {Store} from '../src/store.mjs';
import {formatGetSummary} from '../src/get-summary.mjs';
import {hostAccept,migrateW2HostReceipt,recordReceipt} from '../src/w2-host-receipt.mjs';
import {signed} from './w2-fake-runner.mjs';
import {migrateOwnerUseReceipts} from '../src/owner-use.mjs';

const T0=Date.UTC(2034,0,1,12,0,0), MIN=60000;
const digest=text=>createHash('sha256').update(text).digest('hex');
function ledger(t,{gates={check:()=>null},ready=()=>T0,root=id=>id}={}) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  migrateW2Effects(db);
  const state={now:T0};
  const effects=createW2Effects({db,clock:()=>state.now,rootOf:root,readyOf:ready,gates});
  const tx=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  effects.bind({owner:'o',kind:'continue',route:'resume:claude:s1',enabled:true,maxUnitCost:10});
  let n=0;
  const reserve=(over={})=>tx(()=>effects.reserve({owner:'o',requestId:`job-${over.job??++n}`,revision:0,eventId:`ev-${over.job??n}`,kind:'continue',
    route:'resume:claude:s1',caller:'receiver',bodyDigest:digest('b'),cost:1,...over}));
  return {db,effects,state,tx,reserve};
}

test('M-153: rebuilding a pre-retired w2_effects leaves child foreign keys pointing at w2_effects', t => {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE w2_bindings(binding_id TEXT PRIMARY KEY);
    INSERT INTO w2_bindings VALUES('b1');
    CREATE TABLE w2_effects(
      effect_key TEXT PRIMARY KEY, owner_ref TEXT NOT NULL, request_id TEXT NOT NULL, revision INTEGER NOT NULL,
      event_id TEXT NOT NULL, action_kind TEXT NOT NULL, binding_id TEXT NOT NULL REFERENCES w2_bindings(binding_id),
      generation INTEGER NOT NULL, body_digest TEXT NOT NULL, root_ref TEXT NOT NULL, caller TEXT NOT NULL,
      installation_id TEXT, incarnation INTEGER, session_id TEXT, stop_generation TEXT, cost INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('reserved','sending','used')), reason TEXT, ready_ms INTEGER NOT NULL,
      expires_ms INTEGER NOT NULL, reserved_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, expiry_noted_ms INTEGER,
      UNIQUE(owner_ref,request_id,revision,event_id,action_kind));
    INSERT INTO w2_effects VALUES('eff1','o','job-1',0,'ev-1','continue','b1',1,'d','job-1','receiver',NULL,NULL,NULL,NULL,1,'reserved',NULL,0,1,0,0,NULL);
    CREATE TABLE child_refs(effect_key TEXT NOT NULL REFERENCES w2_effects(effect_key));
    INSERT INTO child_refs VALUES('eff1');`);
  migrateW2Effects(db);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1,'foreign_keys restored after rebuild');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name);
  for(const name of tables)
    for(const fk of db.prepare(`SELECT "table" AS target FROM pragma_foreign_key_list(?)`).all(name))
      assert.ok(tables.includes(fk.target),`${name} foreign key names missing table ${fk.target}`);
  assert.equal(db.prepare('SELECT count(*) n FROM child_refs').get().n,1,'child row preserved');
  db.prepare("INSERT INTO child_refs VALUES('eff1')").run();
  db.prepare("UPDATE w2_effects SET state='retired' WHERE effect_key='eff1'").run();
});


test('R-188: a pre-retired w2_effects with populated w2_attempts rebuilds inside the migration transaction and commits', t => {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE w2_bindings(binding_id TEXT PRIMARY KEY);
    INSERT INTO w2_bindings VALUES('b1');
    CREATE TABLE w2_effects(
      effect_key TEXT PRIMARY KEY, owner_ref TEXT NOT NULL, request_id TEXT NOT NULL, revision INTEGER NOT NULL,
      event_id TEXT NOT NULL, action_kind TEXT NOT NULL, binding_id TEXT NOT NULL REFERENCES w2_bindings(binding_id),
      generation INTEGER NOT NULL, body_digest TEXT NOT NULL, root_ref TEXT NOT NULL, caller TEXT NOT NULL,
      installation_id TEXT, incarnation INTEGER, session_id TEXT, stop_generation TEXT, cost INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('reserved','sending','used')), reason TEXT, ready_ms INTEGER NOT NULL,
      expires_ms INTEGER NOT NULL, reserved_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, expiry_noted_ms INTEGER,
      UNIQUE(owner_ref,request_id,revision,event_id,action_kind));
    INSERT INTO w2_effects VALUES('eff1','o','job-1',0,'ev-1','continue','b1',1,'d','job-1','receiver',NULL,NULL,NULL,NULL,1,'reserved',NULL,0,1,0,0,NULL);
    CREATE TABLE w2_attempts(effect_key TEXT NOT NULL REFERENCES w2_effects(effect_key), n INTEGER NOT NULL CHECK(n>=1), binding_id TEXT NOT NULL,
      started_ms INTEGER NOT NULL, PRIMARY KEY(effect_key,n));
    INSERT INTO w2_attempts VALUES('eff1',1,'b1',0);`);
  // Store.migrate runs every step inside one transaction with foreign keys on; the deferred child-key debt of the rebuild must be paid by COMMIT.
  db.exec('BEGIN IMMEDIATE');
  migrateW2Effects(db);
  db.exec('COMMIT');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(db.prepare('SELECT count(*) n FROM w2_attempts').get().n,1,'child row preserved');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,1,'parent row preserved');
  assert.deepEqual(db.prepare('SELECT "table" target FROM pragma_foreign_key_list(\'w2_attempts\')').all().map(r=>r.target),['w2_effects']);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('w2_effects_hold','w2_effects_new')").get(),undefined,'no scratch table left');
  assert.throws(()=>db.prepare("INSERT INTO w2_attempts VALUES('missing',1,'b1',0)").run(),/FOREIGN KEY/);
});

test('no binding is no write; a disabled binding is the same (default zero)', t => {
  const {db,effects,tx}=ledger(t);
  const r=tx(()=>effects.reserve({owner:'o',requestId:'job-x',eventId:'ev-x',kind:'continue',route:'resume:claude:none',caller:'receiver',bodyDigest:digest('b'),cost:1}));
  assert.deepEqual([r.state,r.reason],['inbox_only','inbox_only:no_binding']);
  effects.bind({owner:'o',kind:'continue',route:'resume:claude:s1',enabled:false,maxUnitCost:10});
  const d=tx(()=>effects.reserve({owner:'o',requestId:'job-y',eventId:'ev-y',kind:'continue',route:'resume:claude:s1',caller:'receiver',bodyDigest:digest('b'),cost:1}));
  assert.equal(d.state,'inbox_only');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,0);
});

test('reserve outside a transaction throws', t => {
  const {effects}=ledger(t);
  assert.throws(()=>effects.reserve({owner:'o',requestId:'j',eventId:'e',kind:'continue',route:'resume:claude:s1',caller:'receiver',bodyDigest:digest('b'),cost:1}),/w2_transaction_required/);
});

test('third continue in one rooted chain is refused; the chain root comes from the Store, not the caller', t => {
  const {reserve}=ledger(t,{root:()=>'root-job'});
  assert.equal(reserve().state,'reserved'); assert.equal(reserve().state,'reserved');
  const third=reserve(); assert.deepEqual([third.state,third.reason],['suppressed','inbox_only:budget_exhausted:chain']);
});

test('fifth per binding in 24 h and ninth per owner are refused; the 24 h window rolls', t => {
  const {effects,state,reserve}=ledger(t);
  for(let i=0;i<4;i++) assert.equal(reserve().state,'reserved');
  const fifth=reserve(); assert.deepEqual([fifth.state,fifth.reason],['suppressed','inbox_only:budget_exhausted:binding']);
  effects.bind({owner:'o',kind:'continue',route:'resume:claude:s2',enabled:true,maxUnitCost:10});
  for(let i=0;i<4;i++) assert.equal(reserve({route:'resume:claude:s2'}).state,'reserved');
  effects.bind({owner:'o',kind:'continue',route:'resume:claude:s3',enabled:true,maxUnitCost:10});
  const ninth=reserve({route:'resume:claude:s3'}); assert.deepEqual([ninth.state,ninth.reason],['suppressed','inbox_only:budget_exhausted:owner']);
  state.now+=DAY_MS+1;
  // Window for a fresh event: readiness is the clock.
  assert.equal(reserve({job:'late'}).state,'held','the old event is past its 15 minute window');
});

test('the window is 15 minutes from durable readiness and does not reset on reconnect', t => {
  let ready=T0;
  const {state,reserve}=ledger(t,{ready:()=>ready});
  state.now=T0+W2_LIMITS.continue.windowMs-1;
  assert.equal(reserve({job:'a'}).state,'reserved');
  state.now=T0+W2_LIMITS.continue.windowMs;
  const late=reserve({job:'b'}); assert.deepEqual([late.state,late.reason],['held','inbox_only:window_expired']);
  const again=reserve({job:'b'}); assert.equal(again.replayed,true, 'a reconnect replays the same disposition'); assert.equal(again.reason,'inbox_only:window_expired');
  ready=null;
  const unknown=reserve({job:'c'}); assert.equal(unknown.reason,'inbox_only:not_ready');
});

test('a held or suppressed disposition never counts against a cap', t => {
  const {reserve}=ledger(t,{ready:()=>null});
  for(let i=0;i<10;i++) assert.equal(reserve().state,'held');
});

test('unknown or unbounded cost is inbox only', t => {
  const {effects,reserve}=ledger(t);
  assert.equal(reserve({cost:11}).reason,'inbox_only:cost_unbounded');
  effects.bind({owner:'o',kind:'continue',route:'resume:claude:s1',enabled:true,maxUnitCost:0});
  assert.equal(reserve({cost:0}).reason,'inbox_only:cost_unbounded');
});

test('a replay of the same effect is counted once; the same root with another digest or generation is refused', t => {
  const {db,effects,reserve}=ledger(t);
  const first=reserve({job:1}), replay=reserve({job:1});
  assert.equal(replay.replayed,true); assert.equal(replay.effectKey,first.effectKey);
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,1);
  const other=reserve({job:1,bodyDigest:digest('other')}); assert.deepEqual([other.state,other.reason],['refused','occurrence_conflict']);
  effects.bind({owner:'o',kind:'continue',route:'resume:claude:s1',enabled:true,maxUnitCost:9}); // generation 2
  assert.equal(reserve({job:1}).reason,'occurrence_conflict','generation is in the key, not the uniqueness root');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,1);
});

test('native and receiver are two callers of one reserve: only the first acquires', t => {
  const {reserve}=ledger(t);
  assert.equal(reserve({job:1,caller:'native'}).state,'reserved');
  const receiver=reserve({job:1,caller:'receiver'}); assert.deepEqual([receiver.state,receiver.reason],['refused','occurrence_taken_by_other_caller']);
  assert.equal(reserve({job:1,caller:'native'}).replayed,true);
});

test('markSending is durable before invocation; uncertain keeps its credit; rejected_before_accept releases it', t => {
  const {effects,reserve}=ledger(t,{root:()=>'root'});
  const a=reserve({job:1}), b=reserve({job:2});
  assert.equal(effects.markSending(a.effectKey),true); assert.equal(effects.get(a.effectKey).state,'sending');
  assert.equal(effects.markSending(a.effectKey),false,'only reserved can start sending');
  assert.equal(effects.transition(a.effectKey,'sending','uncertain','host_silent'),true);
  assert.equal(reserve({job:3}).reason,'inbox_only:budget_exhausted:chain','uncertain keeps its credit');
  effects.markSending(b.effectKey);
  assert.equal(effects.transition(b.effectKey,'sending','rejected_before_accept','host_said_no'),true);
  assert.equal(reserve({job:5}).state,'reserved','an authoritative pre-accept negative releases the credit');
});

test('a reservation past its window cannot start sending and becomes expired', t => {
  const {effects,state,reserve}=ledger(t);
  const c=reserve({job:4}); state.now+=W2_LIMITS.continue.windowMs;
  assert.equal(effects.markSending(c.effectKey),false); assert.equal(effects.get(c.effectKey).state,'retired');
});

test('refused transitions throw; no edge leaves uncertain to a retry', t => {
  const {effects,reserve}=ledger(t);
  const a=reserve({job:1});
  assert.throws(()=>effects.transition(a.effectKey,'reserved','used'),/w2_effect_transition_refused/);
  assert.throws(()=>effects.transition(a.effectKey,'uncertain','reserved'),/w2_effect_transition_refused/);
  assert.throws(()=>effects.transition(a.effectKey,'uncertain','sending'),/w2_effect_transition_refused/);
  assert.equal(effects.transition(a.effectKey,'sending','host_accepted'),false,'compare-and-set: not in that state');
  for(const [from,to] of Object.entries(ALLOWED_TRANSITIONS).flatMap(([f,ts])=>ts.map(x=>[f,x]))) assert.doesNotThrow(()=>effects.transition('none',from,to));
});

test('attention reserves forty routine places across threads and leaves ten for critical alerts', t => {
  const {effects,tx}=ledger(t);
  for(const route of ['t3:thread-a','t3:thread-b']) effects.bind({owner:'o',kind:'attention',route,enabled:true,maxUnitCost:0});
  const alert=(n,route,routine)=>tx(()=>effects.reserve({owner:'o',requestId:'job-'+n,eventId:'alert-'+n,kind:'attention',route,caller:'receiver',bodyDigest:digest('x'),cost:0,routine}));
  for(let i=0;i<40;i++) assert.equal(alert(i,i%2?'t3:thread-a':'t3:thread-b',true).state,'reserved');
  assert.equal(alert(40,'t3:thread-a',true).reason,'suppressed:attention_cap_routine');
  for(let i=41;i<=50;i++) assert.equal(alert(i,'t3:thread-b',false).state,'reserved');
  assert.equal(alert(51,'t3:thread-a',false).reason,'suppressed:attention_cap_owner');
});

test('missed deadlines take at most five of the last ten places, and worker notes have places of their own', t => {
  const {effects,tx}=ledger(t);
  for(const route of ['t3:thread-a','t3:thread-b','t3-notes:thread-a']) effects.bind({owner:'o',kind:'attention',route,enabled:true,maxUnitCost:0});
  let n=0;
  const alert=(options={},route='t3:thread-a')=>{n+=1;return tx(()=>effects.reserve({owner:'o',requestId:'job-'+n,eventId:'alert-'+n,kind:'attention',route,caller:'receiver',bodyDigest:digest('x'),cost:0,...options}));};
  const note=()=>alert({},'t3-notes:thread-a');
  assert.equal(note().state,'reserved','a note is sent while there is room for routine alerts');
  for(let i=0;i<40;i++) assert.equal(alert({routine:true}).state,'reserved','the note took no place of an alert');
  assert.equal(note().state,'reserved','a day of alerts holds no note back');
  for(let i=0;i<5;i++) assert.equal(alert({deadline:true},i%2?'t3:thread-a':'t3:thread-b').state,'reserved');
  assert.equal(alert({deadline:true},'t3:thread-b').reason,'suppressed:attention_cap_deadline');
  for(let i=0;i<5;i++) assert.equal(alert().state,'reserved','five places are left for other faults');
  assert.equal(alert().reason,'suppressed:attention_cap_owner');
});

test('a missed deadline still gets through when the owner allows one alert a day', t => {
  const {db,effects,tx}=ledger(t);
  migrateW2OwnerPolicy(db);
  assert.equal(tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',caps:{attentionBinding24h:1,attentionOwner24h:1},now:T0})).ok,true);
  effects.bind({owner:'o',kind:'attention',route:'t3:thread-a',enabled:true,maxUnitCost:0});
  assert.equal(tx(()=>effects.reserve({owner:'o',requestId:'job-1',eventId:'alert-1',kind:'attention',route:'t3:thread-a',caller:'receiver',bodyDigest:digest('x'),cost:0,deadline:true})).state,'reserved');
});

test('attention owner policy names binding and owner caps independently of continuation', t => {
  const {db,effects,tx}=ledger(t);
  migrateW2OwnerPolicy(db);
  assert.equal(tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',caps:{attentionBinding24h:7,attentionOwner24h:9},now:T0})).ok,true);
  assert.equal(effects.status('o').attention.owner_24h.limit,9);
  assert.equal(effects.status('o').attention.binding_limit_24h,7);
  assert.equal(effects.status('o').continue.owner_24h.limit,W2_LIMITS.continue.owner24h);
  assert.equal(effects.status('o').attention.caps_source.owner24h,'policy');
});

test('attention policy is immediate and persists across a new ledger on the same database', t => {
  const {db,effects,tx}=ledger(t);
  migrateW2OwnerPolicy(db);
  assert.equal(effects.status('o').attention.owner_24h.limit,50);
  assert.equal(effects.status('o').attention.caps_source.owner24h,'default');
  assert.equal(tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',caps:{attentionBinding24h:2,attentionOwner24h:3},now:T0})).ok,true);
  for(const route of ['t3:thread-a','t3:thread-b']) effects.bind({owner:'o',kind:'attention',route,enabled:true,maxUnitCost:0});
  const alert=(ledger,n,route,routine)=>tx(()=>ledger.reserve({owner:'o',requestId:'job-'+n,eventId:'alert-'+n,kind:'attention',route,caller:'receiver',bodyDigest:digest('x'),cost:0,routine}));
  assert.equal(alert(effects,1,'t3:thread-a',true).state,'reserved');
  assert.equal(alert(effects,2,'t3:thread-a',true).reason,'suppressed:attention_cap_routine');
  const reopened=createW2Effects({db,clock:()=>T0,rootOf:id=>id,readyOf:()=>T0,gates:{check:()=>null}});
  assert.equal(reopened.status('o').attention.owner_24h.limit,3);
  assert.equal(alert(reopened,3,'t3:thread-a',false).state,'reserved');
  assert.equal(alert(reopened,4,'t3:thread-b',false).state,'reserved');
  assert.equal(alert(reopened,5,'t3:thread-b',false).reason,'suppressed:attention_cap_owner');
});

test('attention: 3rd in a chain, 51st per binding and 51st per owner are suppressed with typed reasons', t => {
  const {effects,state,tx}=ledger(t);
  effects.bind({owner:'o',kind:'attention',route:'t3:thread-a',enabled:true,maxUnitCost:0});
  effects.bind({owner:'o',kind:'attention',route:'t3:thread-b',enabled:true,maxUnitCost:0});
  let n=0;
  const alert=(route,requestId)=>tx(()=>effects.reserve({owner:'o',requestId,eventId:`alert-${++n}`,kind:'attention',route,caller:'receiver',bodyDigest:digest('x'),cost:0}));
  assert.equal(alert('t3:thread-a','chain-1').state,'reserved'); assert.equal(alert('t3:thread-a','chain-1').state,'reserved');
  assert.equal(alert('t3:thread-a','chain-1').reason,'suppressed:attention_cap_chain');
  for(let i=0;i<48;i++) assert.equal(alert('t3:thread-a',`chain-b${i}`).state,'reserved');
  assert.equal(alert('t3:thread-a','chain-new').reason,'suppressed:attention_cap_binding');
  assert.equal(alert('t3:thread-b','chain-last').reason,'suppressed:attention_cap_owner');
  effects.bind({owner:'o',kind:'attention',route:'t3:thread-c',enabled:true,maxUnitCost:0});
  assert.equal(alert('t3:thread-c','chain-owner').reason,'suppressed:attention_cap_owner');
  // job-less alerts root on the condition key and do not touch the continuation counters
  assert.equal(effects.status('o',state.now).continue.owner_24h.used,0);
  state.now+=DAY_MS+1; assert.equal(alert('t3:thread-b','chain-after').state,'reserved');
});

test('the default gates require an explicit wall clock; custom gates may omit it (R-30a)', t => {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  migrateW2Effects(db);
  assert.throws(()=>createW2Effects({db,clock:()=>T0,rootOf:id=>id,readyOf:()=>T0}),/w2_clocks_required/);
  assert.throws(()=>createW2Effects({db,clock:()=>T0,rootOf:id=>id,readyOf:()=>T0,gates:w2Gates}),/w2_clocks_required/);
  assert.ok(createW2Effects({db,clock:()=>T0,rootOf:id=>id,readyOf:()=>T0,gates:{check:()=>null}}));
  // R-34: wrapping the default gates must not dodge the refusal (spread, prototype, or reusing its check).
  for(const gates of [{...w2Gates},Object.assign({},w2Gates),Object.create(w2Gates),{check:w2Gates.check}]) {
    assert.throws(()=>createW2Effects({db,clock:()=>T0,rootOf:id=>id,readyOf:()=>T0,gates}),/w2_clocks_required/);
    assert.ok(createW2Effects({db,clock:()=>T0,wallClock:()=>T0,rootOf:id=>id,readyOf:()=>T0,gates}));
  }
});

test('real gates: policy, installation and incarnation refuse continuation with typed reasons; attention only honours quiet hours', t => {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  migrateW2Effects(db); migrateW2OwnerPolicy(db); migrateW2Installation(db);
  const state={now:T0};
  const WALL=T0+3*60*MIN; // wall 15:00 UTC while the ledger reads 12:00: quiet hours/credentials must follow WALL (R-30a)
  const effects=createW2Effects({db,clock:()=>state.now,wallClock:()=>WALL,rootOf:id=>id,readyOf:()=>T0,gates:w2Gates});
  const tx=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  effects.bind({owner:'o',kind:'continue',route:'resume:claude:s1',enabled:true,maxUnitCost:5});
  effects.bind({owner:'o',kind:'attention',route:'t3:thread',enabled:true,maxUnitCost:0});
  let n=0;
  const cont=(extra={})=>tx(()=>effects.reserve({owner:'o',requestId:`j${++n}`,eventId:`e${n}`,kind:'continue',route:'resume:claude:s1',caller:'receiver',bodyDigest:digest('b'),cost:1,...extra}));
  const attn=()=>tx(()=>effects.reserve({owner:'o',requestId:'',eventId:`a${++n}`,kind:'attention',route:'t3:thread',caller:'receiver',bodyDigest:digest('b'),cost:0}));
  assert.equal(cont().reason,'inbox_only:policy_missing');
  assert.equal(attn().state,'reserved','attention is not gated on the continuation policy being sealed');
  tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',now:WALL}));
  assert.equal(cont().reason,'inbox_only:installation_missing');
  const keys=generateReceiptKeyPair();
  const pair=tx(()=>pairInstallation(db,{owner:'o',harness:'claude',receiptPublicKeyPem:keys.publicKeyPem,isolation:ISOLATION.isolated,osUid:1,now:WALL,fence:(db,args)=>w2EffectFence(db,{...args,now:state.now})}));
  const login=tx(()=>{ const nonce=randomBytes(32).toString('base64url'), {installationId,kid}=pair;
    return authenticateInstallation(db,{installationId,incarnation:1,kid,nonce,now:WALL,
      signature:sign(null,authMessage({nonce,installationId,incarnation:1,kid}),createPrivateKey(keys.privateKeyPem)).toString('base64url')}); });
  assert.equal(login.ok,true);
  const good={installationId:pair.installationId,incarnation:1,credential:login.credential};
  assert.equal(cont({...good,credential:'wrong'}).reason,'inbox_only:credential_invalid');
  assert.equal(cont({...good,incarnation:2}).reason,'inbox_only:incarnation_superseded');
  const ok=cont(good); assert.equal(ok.state,'reserved');
  // quiet hours on wall time: wall 15:00 UTC inside [14:00,16:00); the ledger's 12:00 is outside it
  tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',quiet:[{start:'14:00',end:'16:00'}],now:WALL}));
  assert.equal(cont(good).reason,'inbox_only:quiet_hours');
  assert.equal(attn().reason,'inbox_only:quiet_hours','attention honours quiet hours');
  // re-pair fences the unaccepted reservation and keeps a sending one counted as uncertain
  // a reseal changes only the fields it names (R-166), so clearing quiet hours must say so
  tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',quiet:[],now:WALL}));
  const sending=cont(good); effects.markSending(sending.effectKey);
  const second=cont(good); assert.equal(second.state,'reserved');
  db.prepare('UPDATE w2_effects SET installation_id=?,incarnation=1 WHERE effect_key IN (?,?,?)').run(pair.installationId,ok.effectKey,sending.effectKey,second.effectKey);
  state.now=T0+5000; // ledger advances a little; the re-pair's own now is wall time, the fence must stamp ledger time (R-30b)
  tx(()=>pairInstallation(db,{owner:'o',harness:'claude',receiptPublicKeyPem:generateReceiptKeyPair().publicKeyPem,isolation:ISOLATION.isolated,osUid:1,now:WALL+1,fence:(db,args)=>w2EffectFence(db,{...args,now:state.now})}));
  assert.deepEqual([effects.get(ok.effectKey).state,effects.get(ok.effectKey).reason],['held','inbox_only:installation_fenced']);
  assert.equal(effects.get(second.effectKey).state,'held');
  assert.equal(effects.get(ok.effectKey).updated_ms,T0+5000,'the fence stamps ledger time, not the wall time pair was called with');
  assert.equal(effects.get(sending.effectKey).updated_ms,T0+5000);
  assert.equal(effects.get(sending.effectKey).state,'uncertain');
  tx(()=>depairInstallation(db,{installationId:pair.installationId,now:WALL+2,fence:(db,args)=>w2EffectFence(db,{...args,now:state.now})}));
});

test('startRead withholds after a digest, size or authority change and never returns old bytes', t => {
  const {effects,state,reserve}=ledger(t);
  const a=reserve({job:1}); effects.markSending(a.effectKey); effects.transition(a.effectKey,'sending','host_accepted');
  const bytes=Buffer.from('exact body'), good={effectKey:a.effectKey,reference:'ref',size:bytes.length,sha256:digest('exact body'),authorize:()=>({qualified:true}),loadBytes:()=>bytes};
  assert.equal(effects.startRead(good).state,'ready');
  assert.equal(effects.startRead({...good,loadBytes:()=>Buffer.from('changed!!!')}).reason,'reference_changed');
  assert.equal(effects.startRead({...good,size:3}).reason,'reference_changed');
  assert.equal(effects.startRead({...good,authorize:()=>({qualified:false})}).reason,'authority_changed');
  assert.equal(effects.startRead({...good,loadBytes:()=>{ throw new Error('gone'); }}).reason,'reference_unavailable');
  state.now+=W2_LIMITS.continue.windowMs;
  assert.equal(effects.startRead(good).reason,'window_expired');
});

test('status reports counters and the last dispositions, typed reasons included', t => {
  const {effects,state,reserve}=ledger(t,{root:()=>'root'});
  reserve({job:1}); reserve({job:2}); reserve({job:3});
  const s=effects.status('o',state.now);
  assert.equal(s.continue.owner_24h.used,2); assert.equal(s.continue.owner_24h.remaining,6);
  assert.equal(s.continue.bindings[0].remaining_24h,2);
  assert.equal(s.recent[0].reason,'inbox_only:budget_exhausted:chain');
  assert.equal(s.recent[0].ledger_updated_ms,state.now,'recent times are labelled ledger time (R-31e)');
  assert.equal('at' in s.recent[0],false,'no ISO wall rendering of a ledger stamp');
});

test('the Store derives the chain root and the readiness time itself', async t => {
  const {Store}=await import('../src/store.mjs');
  const root=mkdtempSync(join(tmpdir(),'w2-effects-store-'));
  const store=new Store(join(root,'store.sqlite'),{now:()=>T0});
  t.after(()=>{ store.db.close(); rmSync(root,{recursive:true,force:true}); });
  assert.equal(store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('w2_effects','w2_bindings')").get().n,2);
  store.db.exec('PRAGMA foreign_keys=OFF');
  const at=new Date(T0-5*MIN).toISOString();
  store.db.prepare('INSERT INTO job_follows(request_id,prior_id,at) VALUES(?,?,?)').run('job-c','job-b',at);
  store.db.prepare('INSERT INTO job_revisions(request_id,prior_id,input_revision,at) VALUES(?,?,?,?)').run('job-b','job-a',null,at);
  assert.equal(store.w2ChainRoot('job-c'),'job-a'); assert.equal(store.w2ChainRoot('job-a'),'job-a');
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,state,created_at) VALUES('n_1','resume','job-c','pending',?)").run(at);
  assert.equal(store.w2EventReadyMs('job-c','n_1'),T0-5*MIN); assert.equal(store.w2EventReadyMs('job-c','missing'),null);
  store.db.prepare("INSERT INTO continuing_events(request_id,kind,at,source) VALUES('job-c','completed',?,'live')").run(at);
  const seq=store.db.prepare('SELECT max(seq) s FROM continuing_events').get().s;
  const eventId='event_'+createHash('sha256').update(JSON.stringify(['job-c',seq])).digest('hex');
  assert.equal(store.w2EventReadyMs('job-c',eventId),T0-5*MIN);
  store.w2Effects.bind({owner:'o',kind:'continue',route:'resume:claude:s1',enabled:true,maxUnitCost:5});
  const bodyDigest=digest('b');
  const r=store.transaction(()=>store.w2Effects.reserve({owner:'o',requestId:'job-c',eventId:'n_1',kind:'continue',route:'resume:claude:s1',caller:'receiver',bodyDigest,cost:1,installationId:null}));
  assert.equal(r.reason,'inbox_only:policy_missing','the real gates are wired into the Store accessor');
  assert.equal(store.w2Effects.get(r.effectKey).root_ref,'job-a');
  assert.equal(store.w2Effects.get(r.effectKey).ready_ms,T0-5*MIN);
});

test('a bridge restart neither repeats a wake nor resets its caps (V2 P6/T14, v3:56)', t => {
  const dir=mkdtempSync(join(tmpdir(),'w2-effects-restart-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'ledger.sqlite');
  const open=()=>{
    const db=new DatabaseSync(file); migrateW2Effects(db);
    const effects=createW2Effects({db,clock:()=>T0,rootOf:()=>'root-1',readyOf:()=>T0,gates:{check:()=>null}});
    const tx=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
    const reserve=(job,over={})=>tx(()=>effects.reserve({owner:'o',requestId:job,revision:0,eventId:`ev-${job}`,kind:'continue',
      route:'resume:claude:s1',caller:'receiver',bodyDigest:digest('b'),cost:1,...over}));
    return {db,effects,reserve};
  };
  let b=open();
  b.effects.bind({owner:'o',kind:'continue',route:'resume:claude:s1',enabled:true,maxUnitCost:10});
  const first=b.reserve('job-1');
  assert.equal(first.state,'reserved');
  assert.equal(b.effects.markSending(first.effectKey),true);
  assert.equal(b.reserve('job-2').state,'reserved');
  b.db.close();
  b=open(); t.after(()=>b.db.close());
  const again=b.reserve('job-1');
  assert.equal(again.replayed,true,'the same wake after a restart is the same effect, not a second start');
  assert.equal(again.effectKey,first.effectKey);
  assert.equal(b.effects.get(first.effectKey).state,'sending','a restart does not roll the effect back to reserved');
  assert.notEqual(b.reserve('job-1',{caller:'native'}).state,'reserved','the other caller cannot start it after a restart either');
  const third=b.reserve('job-3');
  assert.equal(third.state,'suppressed','the per-chain cap of 2 survives the restart');
  assert.match(third.reason,/budget_exhausted:chain/);
  assert.equal(b.db.prepare("SELECT count(*) n FROM w2_effects WHERE state IN ('reserved','sending')").get().n,2);
});

test('an attention alert never shows host_accepted or turn_started: only a continue has a signed host receipt (W2a-63)', t => {
  const {effects,state,tx,reserve}=ledger(t,{root:id=>id});
  effects.bind({owner:'o',kind:'attention',route:'t3:thread-a',enabled:true,maxUnitCost:0});
  const alert=tx(()=>effects.reserve({owner:'o',requestId:'job-alert',eventId:'alert-1',kind:'attention',route:'t3:thread-a',caller:'receiver',bodyDigest:digest('x'),cost:0}));
  const cont=reserve({job:9});
  for(const r of [alert,cont]) { assert.equal(effects.markSending(r.effectKey),true); assert.equal(effects.transition(r.effectKey,'sending','host_accepted'),true); }
  const recent=effects.status('o',state.now).recent;
  assert.equal(recent.find(r=>r.kind==='attention').state,'sent_unconfirmed','a T3 send outcome is not a host receipt');
  assert.equal(recent.find(r=>r.kind==='continue').state,'host_accepted','a continue still shows the live stage');
});

test('a job sealed native_followed never gets a receiver continuation, on any binding (v3:356, W2a-26)', t => {
  const {db,reserve}=ledger(t);
  db.exec('CREATE TABLE assignments(request_id TEXT PRIMARY KEY, owner_hash TEXT)');
  migrateW2ReturnJournal(db);
  for(const id of ['job-native','job-plain']) db.prepare('INSERT INTO assignments(request_id) VALUES(?)').run(id);
  db.prepare("INSERT INTO w2_return_binding(request_id,seconds,minimum_seconds,mode) VALUES('job-native',3600,3600,'native_followed')").run();
  db.prepare("INSERT INTO w2_return_binding(request_id,seconds,minimum_seconds,mode) VALUES('job-plain',3600,3600,'inbox_only')").run();
  const native=reserve({job:'native',requestId:'job-native'});
  assert.deepEqual([native.state,native.reason],['inbox_only','inbox_only:native_followed_exclusive']);
  assert.equal(db.prepare("SELECT count(*) n FROM w2_effects WHERE request_id='job-native'").get().n,0,'nothing was written');
  assert.equal(reserve({job:'plain',requestId:'job-plain'}).state,'reserved','an inbox_only job is unaffected');
});

test('the owner display shows host_accepted and turn_started only while host receipt is live (W2a-63)', t => {
  const {effects,state,reserve}=ledger(t,{root:id=>id});
  const a=reserve({job:1}), b=reserve({job:2}), c=reserve({job:3});
  for(const r of [a,b,c]) assert.equal(effects.markSending(r.effectKey),true);
  assert.equal(effects.transition(a.effectKey,'sending','host_accepted'),true);
  assert.equal(effects.transition(b.effectKey,'sending','host_accepted'),true);
  assert.equal(effects.transition(b.effectKey,'host_accepted','turn_started'),true);
  assert.equal(effects.get(b.effectKey).state,'turn_started','the ledger keeps its real state');
  // Host receipt is live in this release (signed turn_started receipts verified by the bridge), so the display claims the stages.
  assert.equal(HOST_RECEIPT_LIVE,true);
  const recent=effects.status('o',state.now).recent;
  assert.equal(recent.filter(r=>r.state==='host_accepted').length,1);
  assert.equal(recent.filter(r=>r.state==='turn_started').length,1);
  assert.equal(recent.find(r=>r.state==='sending')!==undefined,true,'other stages show as they are');
  // With the switch off the same states are shown as unconfirmed, never claimed.
  for(const stage of ['host_accepted','turn_started']) assert.equal(displayStage(stage,false),'sent_unconfirmed');
  assert.equal(displayStage('sending',false),'sending');
});

test('one clock rule: gates judge wall time, the ledger clock judges the effect, and a fence needs its ledger time named', t => {
  // The host slept: wall time jumped far past the ledger clock. Policy and
  // installation checks must see the wall time; the reservation window and
  // caps must still be judged on the ledger clock, so this reserve succeeds
  // inside its ledger window while the gate is handed the jumped wall time.
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  migrateW2Effects(db);
  const wall=T0+7*DAY_MS;
  let seen=null;
  const effects=createW2Effects({db,clock:()=>T0,wallClock:()=>wall,rootOf:id=>id,readyOf:()=>T0,
    gates:{check:(db,args)=>{ seen=args; return null; }}});
  const tx=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  effects.bind({owner:'o',kind:'continue',route:'resume:claude:s1',enabled:true,maxUnitCost:10});
  const r=tx(()=>effects.reserve({owner:'o',requestId:'job-slept',revision:0,eventId:'ev-slept',kind:'continue',
    route:'resume:claude:s1',caller:'receiver',bodyDigest:digest('b'),cost:1}));
  assert.equal(r.state,'reserved','the ledger window is still open after the wall-clock jump');
  assert.equal(seen.wallNow,wall,'the gate is handed wall time, not the ledger clock');
  assert.equal(seen.now,undefined,'the gate is not handed the ledger clock as its time');
  // A fence stamps ledger time, so the caller must name it: no silent
  // fall-back to the wall clock (Date.now) when it is omitted.
  assert.throws(()=>tx(()=>w2EffectFence(db,{installationId:'inst-1',incarnation:1})),/w2_ledger_time_required/);
});

test('a route starts at most ROUTE_RETRIES_PER_WINDOW retries in the window, even when all were scheduled together (M-083)', t => {
  const {db,effects,state,tx,reserve}=ledger(t);
  const keys=[];
  for(let job=1;job<=4;job++) {
    const r=reserve({job}); assert.equal(r.state,'reserved'); keys.push(r.effectKey);
    assert.equal(effects.markSending(r.effectKey),true);
    assert.equal(effects.transition(r.effectKey,'sending','rejected_before_accept','preaccept_rejected:host'),true);
  }
  // Each schedule sees zero started retries, so all four retries are scheduled together.
  for(const key of keys) assert.equal(tx(()=>effects.retry(key)).ok,true);
  state.now+=5000; // the retry backoff
  const fences=keys.map((key,i)=>reserve({job:i+1,fenced:true}).fence);
  for(let i=0;i<3;i++) assert.equal(effects.markSending(keys[i],{fence:fences[i]}),true);
  assert.equal(effects.markSending(keys[3],{fence:fences[3]}),false,'the fourth retry start in the window is refused');
  // R-075: the refused start is a typed held disposition, not a row left reserved and still counted against the budgets.
  assert.deepEqual([effects.get(keys[3]).state,effects.get(keys[3]).reason],['held','inbox_only:retry_route_limit']);
  assert.equal(effects.get(keys[3]).next_attempt_ms,null);
  assert.equal(effects.markSending(keys[3],{fence:fences[3]}),false,'a held row never starts');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_attempts WHERE n>=2').get().n,3);
});

test('owner wake accounting reads only the exact job ledger and does not refund unknown acceptance', t => {
  const {effects,tx,reserve,state}=ledger(t);
  const debit=reserve({requestId:'job-fixture',eventId:'event-a',cost:2});
  assert.equal(effects.markSending(debit.effectKey),true);
  effects.transition(debit.effectKey,'sending','uncertain','lost_reply');
  assert.equal(reserve({requestId:'job-fixture',eventId:'event-a',cost:2}).replayed,true);
  state.now++;
  reserve({requestId:'job-fixture',eventId:'event-b',cost:11});
  state.now++;
  reserve({requestId:'job-fixture',eventId:'event-c',cost:11});
  tx(()=>effects.reserve({owner:'o',requestId:'another-job',eventId:'other',kind:'continue',route:'resume:claude:s1',
    caller:'receiver',bodyDigest:digest('b'),cost:11}));
  assert.deepEqual(effects.jobAccounting('o','job-fixture'),{
    last_held:{kind:'continue',state:'held',reason:'inbox_only:cost_unbounded',recorded_at_ms:state.now},
    charged_cap:{continue:{effects:1,reserved_cost_units:2},attention:{effects:0}},
  });
  assert.equal(effects.jobAccounting('another-owner','job-fixture'),null);
  assert.equal(effects.jobAccounting('o','nonexistent-job'),null);
});

test('a recorded zero charge is distinct from missing accounting; only definite negative releases the observed charge', t => {
  const {effects,reserve}=ledger(t);
  const debit=reserve({requestId:'job-fixture',eventId:'event-a'});
  assert.equal(effects.markSending(debit.effectKey),true);
  effects.transition(debit.effectKey,'sending','rejected_before_accept','definite_refusal');
  assert.deepEqual(effects.jobAccounting('o','job-fixture'),{
    last_held:null,charged_cap:{continue:{effects:0,reserved_cost_units:0},attention:{effects:0}},
  });
});


test('the owner job projection shows a durable wake hold with no invented charge', t => {
  const dir=mkdtempSync(join(tmpdir(),'job-wake-accounting-'));
  const store=new Store(join(dir,'state.db'));
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const id='fixture-owner-wake', other='fixture-unrelated-job';
  for(const request_id of [id,other]) store.submit({schema_version:1,request_id,brief:'inert',inputs:[],
    execution_scope:'read-only'}, {mode:'none'}, null, 'fake-owner', false);
  store.lifecycle(id,'wake_held','system','parent_stopped',null,{scope:'wake:inert',outcome:'unknown'});
  const at=Date.parse(store.db.prepare("SELECT at FROM lifecycle_events WHERE request_id=? AND type='wake_held'").get(id).at);
  const result=store.ownerWakeAccounting(id);
  assert.deepEqual(result,{last_held:{kind:'wake',state:'held',reason:'parent_stopped',recorded_at_ms:at},charged_cap:null});
  assert.deepEqual(store.ownerWakeAccounting(other),{last_held:null,charged_cap:null});
  assert.match(formatGetSummary({wake_accounting:result},{id,cli:'dalan'}),/Last wake hold: parent_stopped/);
  assert.doesNotMatch(formatGetSummary({wake_accounting:result},{id,cli:'dalan'}),/Wake cap charges/);
});

test('a T3 command ACK is transport acceptance, not an observed host start',t=>{
  const {effects,tx,reserve,state}=ledger(t);
  const route='t3:fixture-thread';
  effects.bind({owner:'o',kind:'continue',route,enabled:true,maxUnitCost:1});
  const r=reserve({requestId:'fixture-acked',route});
  assert.equal(effects.markSending(r.effectKey),true);
  tx(()=>effects.transition(r.effectKey,'sending','host_accepted','host_accepted:t3'));
  const view=effects.status('o',state.now).recent[0];
  assert.equal(view.state,'sent_unconfirmed');
  assert.equal(view.reason,'transport_accepted:t3');
  assert.equal(view.observations,undefined);
});

// P2-5/P2-6 fixture: one paired installation (incarnation 1) with a credential, the real gates, and one effect taken
// to host_accepted exactly as the runner path does (reserve, sending, hostAccept).
function pairedLedger(t) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  migrateW2Effects(db); migrateW2OwnerPolicy(db); migrateW2Installation(db); migrateW2HostReceipt(db);
  db.exec('CREATE TABLE lifecycle_events(id INTEGER PRIMARY KEY, request_id TEXT, type TEXT, at TEXT, actor TEXT)'); migrateOwnerUseReceipts(db);
  const effects=createW2Effects({db,clock:()=>T0,wallClock:()=>T0,rootOf:id=>id,readyOf:()=>T0,gates:w2Gates});
  const tx=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  effects.bind({owner:'o',kind:'continue',route:'resume:claude:s1',enabled:true,maxUnitCost:5});
  tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',now:T0}));
  const pairWith=keys=>tx(()=>pairInstallation(db,{owner:'o',harness:'claude',receiptPublicKeyPem:keys.publicKeyPem,
    isolation:ISOLATION.isolated,osUid:1,now:T0,fence:(d,args)=>w2EffectFence(d,{...args,now:T0})}));
  const login=(pair,keys)=>tx(()=>{ const nonce=randomBytes(32).toString('base64url');
    return authenticateInstallation(db,{installationId:pair.installationId,incarnation:pair.incarnation,kid:pair.kid,nonce,now:T0,
      signature:sign(null,authMessage({nonce,installationId:pair.installationId,incarnation:pair.incarnation,kid:pair.kid}),
        createPrivateKey(keys.privateKeyPem)).toString('base64url')}); });
  const keys=generateReceiptKeyPair(), pair=pairWith(keys), credential=login(pair,keys).credential;
  const ctx={installationId:pair.installationId,incarnation:pair.incarnation,credential,sessionId:'s1',stopGeneration:digest('stop')};
  const reserve=(requestId,over={})=>tx(()=>effects.reserve({owner:'o',requestId,eventId:`ev-${requestId}`,kind:'continue',
    route:'resume:claude:s1',caller:'receiver',bodyDigest:digest('b'),cost:1,...ctx,...over}));
  const accept=requestId=>{
    const r=reserve(requestId); assert.equal(r.state,'reserved',JSON.stringify(r));
    assert.equal(effects.markSending(r.effectKey),true);
    const row=effects.get(r.effectKey);
    const out=tx(()=>hostAccept(db,effects,{...ctx,effectKey:r.effectKey,generation:row.generation,bodyDigest:row.body_digest,
      currentStopGeneration:digest('stop'),now:T0,wallNow:T0}));
    assert.equal(out.ok,true,JSON.stringify(out));
    return {key:r.effectKey,row:effects.get(r.effectKey),acceptanceSeq:out.acceptance_seq};
  };
  const receipt=(keys,kid,facts)=>tx(()=>recordReceipt(db,effects,signed(keys,kid,facts),{now:T0,wallNow:T0}));
  return {db,effects,tx,pairWith,login,keys,pair,credential,ctx,reserve,accept,receipt};
}

// P2-5 (build-plan slice 4): a receiver restored from an old checkpoint (old incarnation, key and credential) after a
// successor was paired can neither reserve a new start nor acknowledge the accepted one; the successor can, and the
// accepted occurrence is not duplicated.
test('a restored receiver cannot reserve or acknowledge after a successor was paired', t => {
  const {db,effects,tx,pairWith,login,keys,pair,ctx,reserve,accept,receipt}=pairedLedger(t);
  const {key,row,acceptanceSeq}=accept('job-accepted');
  const facts={v:1,installation_id:pair.installationId,incarnation:1,kid:pair.kid,effect_key:key,generation:row.generation,
    body_digest:row.body_digest,session_id:'s1',acceptance_seq:acceptanceSeq,observed_at_ms:T0};
  // The successor pairs: incarnation 2, a new key, the predecessor fenced in the same transaction.
  const successorKeys=generateReceiptKeyPair(), successor=pairWith(successorKeys);
  assert.equal(successor.incarnation,2);
  // Restored receiver: its old credential no longer reserves.
  const stale=reserve('job-stale');
  assert.deepEqual([stale.state,stale.reason],['held','inbox_only:incarnation_superseded']);
  assert.equal(db.prepare("SELECT count(*) n FROM w2_effects WHERE request_id='job-stale' AND state IN ('reserved','sending')").get().n,0,'no permit from the stale restore');
  // Nor can it acknowledge: a turn_started receipt signed with the old key is refused and promotes nothing.
  const ack=receipt(keys,pair.kid,{...facts,stage:'turn_started',receipt_id:'rcpt-restored-1',execution:{kind:'host_run',run_id:'fixture-run'}});
  assert.equal(ack.ok,false); assert.equal(ack.reason,'incarnation_superseded');
  assert.equal(effects.get(key).state,'host_accepted','the accepted occurrence is unchanged, not duplicated or promoted');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_host_receipts').get().n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM w2_host_acceptances').get().n,1);
  // The successor, with its own credential, reserves normally.
  const fresh=reserve('job-successor',{installationId:successor.installationId,incarnation:2,
    credential:login(successor,successorKeys).credential});
  assert.equal(fresh.state,'reserved');
});

// P2-6 (build-plan slice 4): signed readback promotes only the exact accepted effect at a genuine stage. A foreign
// key, a wrong generation/body/session, a replayed receipt id carrying a stronger stage, a query answer for another
// query, and receiver storage all leave the effect where it was; the exact turn_started receipt promotes it once.
test('signed readback cannot promote a foreign or weaker stage', t => {
  const {db,effects,tx,keys,pair,accept,receipt}=pairedLedger(t);
  const {key,row,acceptanceSeq}=accept('job-readback');
  const facts={v:1,installation_id:pair.installationId,incarnation:1,kid:pair.kid,effect_key:key,generation:row.generation,
    body_digest:row.body_digest,session_id:'s1',acceptance_seq:acceptanceSeq,observed_at_ms:T0};
  const turn={...facts,stage:'turn_started',execution:{kind:'host_run',run_id:'fixture-run'}};
  // Foreign key: the signature does not verify under the paired key.
  assert.equal(receipt(generateReceiptKeyPair(),pair.kid,{...turn,receipt_id:'rcpt-foreign-1'}).reason,'receipt_signature_invalid');
  // Foreign facts under the true key: old generation, other body, other session, no acceptance.
  assert.equal(receipt(keys,pair.kid,{...turn,receipt_id:'rcpt-foreign-2',generation:row.generation+1}).reason,'receipt_effect_mismatch');
  assert.equal(receipt(keys,pair.kid,{...turn,receipt_id:'rcpt-foreign-3',body_digest:digest('other')}).reason,'receipt_effect_mismatch');
  assert.equal(receipt(keys,pair.kid,{...turn,receipt_id:'rcpt-foreign-4',session_id:'other'}).reason,'receipt_session_mismatch');
  assert.equal(receipt(keys,pair.kid,{...turn,receipt_id:'rcpt-foreign-5',acceptance_seq:acceptanceSeq+1}).reason,'receipt_acceptance_mismatch');
  // A query answer is not a receipt, and not an answer to a different query (direction/nonce separation).
  const answer=signed(keys,pair.kid,{...turn,query_id:'qid-0000000001'});
  assert.equal(tx(()=>recordReceipt(db,effects,answer,{now:T0,wallNow:T0})).reason,'receipt_malformed');
  assert.equal(tx(()=>recordReceipt(db,effects,answer,{now:T0,wallNow:T0,source:'query',queryId:'qid-0000000002'})).reason,'query_id_mismatch');
  // Weaker stage: receiver storage is recorded but is not a host accept or a run.
  assert.equal(receipt(keys,pair.kid,{...facts,stage:'receiver_stored',receipt_id:'rcpt-stored-1'}).ok,true);
  assert.equal(effects.get(key).state,'host_accepted','storage does not promote');
  // The stored receipt id cannot be replayed carrying the stronger stage.
  assert.equal(receipt(keys,pair.kid,{...turn,receipt_id:'rcpt-stored-1'}).reason,'receipt_replay_mismatch');
  assert.equal(effects.get(key).state,'host_accepted');
  // turn_started without host-run execution evidence is input storage dressed up: refused.
  assert.equal(receipt(keys,pair.kid,{...facts,stage:'turn_started',receipt_id:'rcpt-foreign-6'}).reason,'receipt_execution_unproven');
  // The exact signed turn_started promotes once; its replay is the same receipt, not a second promotion.
  assert.equal(receipt(keys,pair.kid,{...turn,receipt_id:'rcpt-exact-1'}).state,'turn_started');
  assert.equal(receipt(keys,pair.kid,{...turn,receipt_id:'rcpt-exact-1'}).replayed,true);
  assert.equal(effects.get(key).state,'turn_started');
});
