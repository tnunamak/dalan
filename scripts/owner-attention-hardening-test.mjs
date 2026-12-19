import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {attentionStatus} from '../src/owner-attention.mjs';
import {migrateW2Effects,createW2Effects} from '../src/w2-effects.mjs';
import {ownerAttention as realOwnerAttention,backfillAttentionReceipts} from '../src/owner-attention.mjs';
const ledgerFor=(db,clock)=>{
  migrateW2Effects(db);
  const effects=createW2Effects({db,clock,rootOf:id=>id,readyOf:()=>null,gates:{check:()=>null}});
  const transact=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}};
  return {effects,transact};
};
const ownerAttention=o=>{if(o.threadId)o.effects.bind({owner:'owner',kind:'attention',route:'t3:'+o.threadId,enabled:true,maxUnitCost:0});return realOwnerAttention(o);};
import {DispatchDeadlines,migrateDispatchDeadlines} from '../src/dispatch-deadlines.mjs';

const memory=t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  return db;
};
const log=()=>{};
const sanitize=(title,message)=>({title,message});
const notice=t=>{const db=memory(t);return {db,log,sanitize,stamp:()=>new Date().toISOString(),...ledgerFor(db,(()=>{let n=Date.UTC(2026,11,1);return ()=>n+=1000;})())};};

test('a definite non-send retries once when the approved route comes up, not on concurrent duplicate calls',async t=>{
  const fixture=notice(t);
  let sends=0;
  const send=async()=>{sends++;return {state:'accepted'};};
  const noRoute=ownerAttention({...fixture,threadId:null,send});
  assert.equal(await noRoute.alert('Notice','synthetic','same'),false);
  const nowRouted=ownerAttention({...fixture,threadId:'fixture-approved',send});
  await Promise.all([nowRouted.alert('Notice','synthetic','same'),nowRouted.alert('Notice','synthetic','same')]);
  assert.equal(await nowRouted.alert('Notice','synthetic','same'),true);
  assert.equal(sends,1);
});

test('unknown and off receipts never count as delivery; unresolved alert remains visible after a good send',async t=>{
  const fixture=notice(t);
  let answer={},sends=0;
  const send=async()=>{sends++;return answer;};
  const attention=ownerAttention({...fixture,threadId:'fixture-approved',send});
  assert.equal(await attention.alert('Notice','unknown','unknown'),false);
  assert.equal(await attention.alert('Notice','unknown','unknown'),false);
  assert.equal(sends,1);
  answer={off:true};
  assert.equal(await attention.alert('Notice','off','off'),false);
  answer={written:true};
  assert.equal(await attention.alert('Notice','good','good'),true);
  assert.equal(attentionStatus(fixture.db,'fixture-approved').state,'unresolved');
  assert.equal(await attention.alert('Notice','off','off'),true);
  assert.equal(await attention.alert('Notice','unknown','unknown'),false);
});

test('a noisy wake cannot open a pickup deadline without verified free capacity',t=>{
  const db=memory(t);
  migrateDispatchDeadlines(db);
  const deadlines=new DispatchDeadlines(db);
  const wake={worker:'fixture',jobs:[{request_id:'synthetic'}],wakeId:'one',at:'2026-12-01T00:00:00Z',bound:20};
  deadlines.wake({...wake,capacity:{state:'unknown',free_lanes:8}});
  assert.equal(db.prepare('SELECT count(*) n FROM pickup_deadlines').get().n,0);
  deadlines.wake({...wake,capacity:{state:'known',free_lanes:0}});
  assert.equal(db.prepare('SELECT count(*) n FROM pickup_deadlines').get().n,0);
  deadlines.wake({...wake,capacity:{state:'known',free_lanes:1}});
  assert.equal(db.prepare('SELECT count(*) n FROM pickup_deadlines').get().n,1);
});

test('a send cut off before its result was written shows as unresolved and is not sent again',async t=>{
  const fixture=notice(t);
  let sends=0;
  const send=async()=>{sends++;return {accepted:true};};
  const key='attention:receipt:'+createHash('sha256').update('crashed').digest('hex');
  fixture.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)').run(key,JSON.stringify({condition:'crashed',state:'logged',at:'2026-12-01T00:00:00Z',reason:null}));
  backfillAttentionReceipts(fixture.db);
  const attention=ownerAttention({...fixture,threadId:'fixture-approved',send});
  assert.equal(await attention.alert('Notice','synthetic','crashed'),false);
  assert.equal(sends,0);
  const status=attentionStatus(fixture.db,'fixture-approved');
  assert.equal(status.state,'unresolved');
  assert.equal(status.reason,'send_unconfirmed');
});

const liveRoute='fixture-current-route';
const counterStamp=()=>{let n=0;return ()=>new Date(Date.UTC(2026,11,1,0,0,n++)).toISOString();};

test('recovery guidance distinguishes all five attention states without reading a remote channel',async t=>{
  const fixtures={...notice(t),stamp:counterStamp()};
  let calls=0;
  let answer;
  const send=async()=>{calls++;return answer;};
  const current=ownerAttention({...fixtures,threadId:liveRoute,send});
  const off=ownerAttention({...fixtures,threadId:liveRoute,available:()=>false,send});
  assert.deepEqual(ownerAttention({...fixtures,threadId:null,send}).status().recovery,
    {state:'no_route',next_step:'read_queue'});
  assert.deepEqual(off.status().recovery,{state:'inactive_route',next_step:'read_queue'});
  assert.deepEqual(current.status().recovery,{state:'unknown',next_step:'read_queue'});
  assert.equal(calls,0);
  answer={state:'queued'};
  assert.equal(await current.alert('Notice','synthetic','queued'),true);
  assert.deepEqual(current.status().recovery,{state:'reader_unverified',next_step:'read_queue'});
  answer={state:'refused'};
  assert.equal(await current.alert('Notice','synthetic','refused'),false);
  assert.deepEqual(current.status().recovery,{state:'definite_non_send',next_step:'read_queue'});
  answer={};
  assert.equal(await current.alert('Notice','synthetic','unconfirmed'),false);
  answer={state:'written'};
  assert.equal(await current.alert('Notice','synthetic','written-after-uncertainty'),true);
  assert.equal(calls,4);
  assert.deepEqual(current.status().recovery,
    {state:'ambiguous_send',next_step:'reconcile_send',reference:'unconfirmed'});
  const {at,...unconfirmed}=current.status().items[1];
  assert.ok(at);
  assert.deepEqual(unconfirmed,{condition:'unconfirmed',state:'unresolved',reason:'send_unconfirmed'});
  assert.equal(calls,4,'status did not make an additional send');
});

test('older, historically unbound and unavailable receipts cannot advise reconciliation or current acknowledgment',async t=>{
  const fixture={...notice(t),stamp:counterStamp()};
  const old=ownerAttention({...fixture,threadId:'fixture-older-route',send:async()=>({written:true})});
  await old.alert('Notice','synthetic','older-accepted');
  assert.deepEqual(attentionStatus(fixture.db,liveRoute).recovery,{state:'unknown',next_step:'read_queue'});
  const logged={condition:'older-unbound',state:'logged',at:'2026-12-01T00:01:00.000Z',reason:null};
  const insert=fixture.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)');
  insert.run('attention:receipt:'+createHash('sha256').update(logged.condition).digest('hex'),JSON.stringify(logged));
  backfillAttentionReceipts(fixture.db);
  const before=fixture.db.prepare('SELECT effect_key,state FROM w2_effects ORDER BY effect_key').all();
  fixture.effects.bind({owner:'owner',kind:'attention',route:'t3:'+liveRoute,enabled:true,maxUnitCost:0});
  fixture.db.exec('PRAGMA query_only=ON');
  const fail=()=>assert.fail('status must not contact transport, enqueue, or log');
  const current=ownerAttention({...fixture,threadId:liveRoute,log:fail,send:fail,ledger:{send:fail}});
  const status=current.status();
  assert.deepEqual(status.recovery,{state:'unknown',next_step:'read_queue'});
  assert.deepEqual(status.items[0],{condition:'older-unbound',state:'unresolved',at:logged.at,reason:'send_unconfirmed'},'a legacy logged receipt reads as an unconfirmed send');
  assert.deepEqual(fixture.db.prepare('SELECT effect_key,state FROM w2_effects ORDER BY effect_key').all(),before);
  assert.deepEqual(attentionStatus(undefined,liveRoute).recovery,{state:'unknown',next_step:'read_queue'});
});

test('a pending receipt on the current route exposes only an already-visible local reference',async t=>{
  const fixture={...notice(t),stamp:counterStamp()};
  let settle;
  const owner=ownerAttention({...fixture,threadId:liveRoute,send:()=>new Promise(resolve=>{settle=resolve;})});
  const pending=owner.alert('Notice','synthetic','local:pending-session');
  const status=owner.status();
  assert.deepEqual(status.recovery,{state:'ambiguous_send',next_step:'reconcile_send',reference:'local:pending-session'});
  assert.equal(status.items[0].condition,status.recovery.reference);
  assert.equal(Object.hasOwn(status.items[0],'route_binding'),false);
  assert.equal(JSON.stringify(status).includes(liveRoute),false);
  settle({state:'written'});
  await pending;
  assert.deepEqual(owner.status().recovery,{state:'reader_unverified',next_step:'read_queue'});
});

const pause=()=>{let resolve;const done=new Promise(r=>{resolve=r;});return {done,resolve};};

test('owner attention returns uncertain when a late positive cannot change the durable effect',async t=>{
  const fixture=notice(t), entered=pause(), release=pause();
  let sends=0;
  const attention=ownerAttention({...fixture,threadId:'fixture-approved',send:async()=>{
    sends++; entered.resolve(); await release.done; return {state:'accepted'};
  }});
  const pending=attention.alertResult('Notice','synthetic body','late-attention');
  await entered.done;
  const {effect_key:key}=fixture.db.prepare("SELECT effect_key FROM w2_effects WHERE state='sending'").get();
  assert.equal(fixture.effects.transition(key,'sending','uncertain','fixture-recovery'),true);
  release.resolve();
  assert.deepEqual(await pending,{ok:false,disposition:'uncertain'});
  assert.equal(fixture.effects.get(key).state,'uncertain');
  assert.equal(await attention.alert('Notice','synthetic body','late-attention'),false);
  assert.equal(sends,1);
});

test('the original notify callback cannot settle a successor reservation with the same clock',async t=>{
  const fs=await import('node:fs'), os=await import('node:os'), path=await import('node:path');
  const {NotifyLedger}=await import('../src/notify-ledger.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'notify-attempt-fixture-'));
  const file=path.join(dir,'notify.db');
  fs.closeSync(fs.openSync(file,'wx',0o600));
  const legacy=new DatabaseSync(file);
  const legacyKey=createHash('sha256').update(JSON.stringify(['fixture-worker','caller','old-key'])).digest('hex');
  legacy.exec("CREATE TABLE sent(key_sha256 TEXT PRIMARY KEY,result_json TEXT,state TEXT NOT NULL DEFAULT 'delivered',sent_at INTEGER NOT NULL,reconcile_evidence TEXT) WITHOUT ROWID");
  legacy.prepare("INSERT INTO sent VALUES(?,'{}','pending',7,NULL)").run(legacyKey);
  legacy.close();
  const original=new NotifyLedger(file), other=new NotifyLedger(file);
  t.after(()=>{original.close();other.close();fs.rmSync(dir,{recursive:true,force:true});});
  t.mock.method(Date,'now',()=>12345);
  assert.deepEqual(original.pending(),[{key_sha256:legacyKey,reserved_at:7,attempt_id:null}]);
  other.reconcile({key_sha256:legacyKey,attempt_id:null,outcome:'sent',evidence:'synthetic legacy fixture observation'});
  assert.deepEqual(await original.send('fixture-worker','synthetic','old-key',()=>assert.fail('must replay the migrated result')),{notified:true});
  const entered=pause(), release=pause(), enteredNext=pause(), releaseNext=pause();
  let hash;
  const first=original.send('fixture-worker','synthetic','same-key',async key=>{
    hash=key;entered.resolve();await release.done;return true;
  });
  await entered.done;
  const durable=other.pending()[0];
  assert.equal(durable.key_sha256,hash);
  other.reconcile({key_sha256:hash,attempt_id:durable.attempt_id,outcome:'unsent',evidence:'synthetic fixture observation'});
  const successor=other.send('fixture-worker','synthetic','same-key',async key=>{
    assert.equal(key,hash);enteredNext.resolve();await releaseNext.done;return true;
  });
  await enteredNext.done;
  const current=other.pending()[0];
  assert.notEqual(current.attempt_id,durable.attempt_id);
  release.resolve();
  try {
    await assert.rejects(first,{code:'notification_attempt_conflict',notifyOutcome:'uncertain'});
    assert.deepEqual(other.pending(),[current],'the late result must not settle the successor');
  } finally { releaseNext.resolve(); await successor.catch(()=>{}); }
  assert.deepEqual(await successor,{notified:true});
  assert.deepEqual(await original.send('fixture-worker','synthetic','same-key',()=>assert.fail('must replay durable result')),{notified:true});
});

test('operator readback settles only the observed pending attempt at the same timestamp',async t=>{
  const fs=await import('node:fs'), os=await import('node:os'), path=await import('node:path');
  const {NotifyLedger}=await import('../src/notify-ledger.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'notify-operator-fixture-'));
  const file=path.join(dir,'notify.db');
  const sender=new NotifyLedger(file), operator=new NotifyLedger(file);
  t.after(()=>{sender.close();operator.close();fs.rmSync(dir,{recursive:true,force:true});});
  t.mock.method(Date,'now',()=>12345);
  const noProof=()=>{throw new Error('synthetic unknown')};
  const send=()=>sender.send('fixture-worker','synthetic','operator-key',noProof);
  await assert.rejects(send(),/synthetic unknown/);
  const first=operator.pending()[0];
  // Read the authoritative IDs on both revisions even on the old implementation,
  // so the red assertion isolates the settlement predicate, not projection.
  const stored=()=>operator.db.prepare('SELECT attempt_id,state,sent_at FROM sent WHERE key_sha256=?').get(first.key_sha256);
  const before=stored();
  operator.reconcile({key_sha256:first.key_sha256,attempt_id:before.attempt_id,outcome:'unsent',evidence:'fixture first observation'});
  await assert.rejects(send(),/synthetic unknown/);
  const successor=stored();
  assert.notEqual(successor.attempt_id,before.attempt_id);
  assert.equal(successor.sent_at,before.sent_at);
  assert.throws(()=>operator.reconcile({key_sha256:first.key_sha256,attempt_id:before.attempt_id,
    outcome:'unsent',evidence:'fixture old observation'}),/pending attempt changed/);
  assert.throws(()=>operator.reconcile({key_sha256:first.key_sha256,outcome:'sent',evidence:'fixture missing attempt'}),/invalid notification reconciliation/);
  assert.throws(()=>operator.reconcile({key_sha256:first.key_sha256,attempt_id:null,outcome:'unsent',evidence:'fixture legacy observation'}),/pending attempt changed/);
  assert.deepEqual(stored(),successor);
  const current=operator.pending()[0];
  assert.equal(current.attempt_id,successor.attempt_id);
  assert.equal(operator.reconcile({...current,outcome:'sent',evidence:'fixture exact observation'}).state,'delivered');
  assert.deepEqual(await sender.send('fixture-worker','synthetic','operator-key',()=>assert.fail('must replay result')),{notified:true});
});
