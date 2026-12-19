import assert from 'node:assert/strict';
import {createHash,createPrivateKey,randomBytes,sign} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {migrateOwnerUseReceipts} from '../src/owner-use.mjs';
import {createW2Effects,migrateW2Effects} from '../src/w2-effects.mjs';
import {authMessage,authenticateInstallation,depairInstallation,generateReceiptKeyPair,ISOLATION,migrateW2Installation,pairInstallation} from '../src/w2-installation.mjs';
import {migrateW2OwnerPolicy,sealOwnerPolicy} from '../src/w2-owner-policy.mjs';
import {createResumeDestination,promptFor,resultDigest} from '../src/destinations/resume.mjs';
import {fakeRunner,signed} from './w2-fake-runner.mjs';
import {DELIVERY_ATTEMPTS,deliverContinuation,hostAccept,markContinuationUsed,migrateW2HostReceipt,noteResumeFetch,readBack,readStopGeneration,
  reconcileAfterRestart,recordReceipt,runnerCommand,talkToRunner} from '../src/w2-host-receipt.mjs';

const sha=v=>createHash('sha256').update(v).digest('hex');
const T0=Date.UTC(2026,11,15,3,0,0);
const SESSION='11111111-2222-4333-8444-555555555555';
const ROUTE=`resume:claude:${SESSION}`;
const STOP=sha('stop-1');
const WALL_OFFSET=2*60*60*1000; // wall runs 2 h ahead of the ledger throughout, so a swapped clock fails (R-31f)

function world(t,{quiet=[],realStore=false}={}) {
  const clock={now:T0};
  const wall=()=>clock.now+WALL_OFFSET;
  const dir=realStore?fs.mkdtempSync(path.join(os.tmpdir(),'w2-receipt-store-')):null;
  const real=dir?new Store(path.join(dir,'store.db'),{now:()=>clock.now,random:()=>0.5,capacity:2}):null;
  const db=real?.db??new DatabaseSync(':memory:');
  t.after(()=>{ db.close(); if(dir) fs.rmSync(dir,{recursive:true,force:true}); });
  if(!real) {
    for(const m of [migrateW2OwnerPolicy,migrateW2Installation,migrateW2Effects,migrateW2HostReceipt]) m(db);
    // Lightweight fixture for protocol paths that do not use Store.integrated.
    db.exec('CREATE TABLE lifecycle_events(id INTEGER PRIMARY KEY, request_id TEXT, type TEXT, at TEXT, actor TEXT)'); migrateOwnerUseReceipts(db);
  }
  const store=real??{db,transaction(fn){ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } }};
  const tx=fn=>store.transaction(fn);
  tx(()=>sealOwnerPolicy(db,{owner:'owner',timeZone:'UTC',quiet,presenceRequired:false,now:T0-1000+WALL_OFFSET}));
  const keys=generateReceiptKeyPair();
  const p=tx(()=>pairInstallation(db,{owner:'owner',harness:'claude',receiptPublicKeyPem:keys.publicKeyPem,isolation:ISOLATION.isolated,osUid:2001,now:T0-1000+WALL_OFFSET}));
  const installation={installationId:p.installationId,incarnation:p.incarnation,kid:p.kid};
  const effects=createW2Effects({db,clock:()=>clock.now,wallClock:wall,rootOf:id=>id.split('.')[0],readyOf:()=>T0-60_000});
  tx(()=>effects.bind({owner:'owner',kind:'continue',route:ROUTE,enabled:true,maxUnitCost:1}));
  const binding=()=>db.prepare("SELECT * FROM w2_bindings WHERE route=?").get(ROUTE);
  const keyFor=requestId=>'eff_'+sha(JSON.stringify(['owner',requestId,0,'evt1','continue',binding().generation])).slice(0,32);
  const row=key=>db.prepare('SELECT * FROM w2_effects WHERE effect_key=?').get(key);
  return {db,store,tx,clock,wall,wallOffset:WALL_OFFSET,keys,installation,effects,binding,keyFor,row};
}

// What the resume destination's claim does: reserve, then `sending`, in the caller's transaction.
function claimed(w,{requestId,bodyDigest,...ctx}) {
  const r=w.effects.reserve({owner:'owner',requestId,eventId:'evt1',kind:'continue',route:ROUTE,caller:'receiver',bodyDigest,cost:1,...ctx});
  if(r.state!=='reserved'||r.replayed) return {state:r.state,reason:r.reason};
  return w.effects.markSending(r.effectKey)?{state:'sending',effectKey:r.effectKey}:{state:'refused',reason:'inbox_only:window_expired'};
}

function deliver(w,runner,{requestId='req1',stop=STOP,current=STOP,prompt='Dalan result for request req1.',authorizeStart=null,authorityAtAccept}={}) {
  const bodyDigest=sha(prompt), generation=w.binding().generation;
  return deliverContinuation({store:w.store,effects:w.effects,command:{argv:['runner'],tail:[],ownerExec:'direct',env:{}},
    installation:w.installation,expectedKey:w.keyFor(requestId),generation,bodyDigest,sessionId:SESSION,stopGeneration:stop,prompt,
    currentStopGeneration:()=>current,authorizeStart,authorityAtAccept,now:()=>w.clock.now,wallNow:w.wall,talk:runner.talk,
    claim:ctx=>claimed(w,{requestId,bodyDigest,...ctx})});
}

test('a stopped session is accepted once, started once, and its signed receipt promotes the effect', async t => {
  const w=world(t), runner=fakeRunner(w);
  const out=await deliver(w,runner);
  assert.equal(out.state,'delivered'); assert.equal(runner.calls.ownerTurns,1);
  const row=w.row(w.keyFor('req1'));
  assert.equal(row.state,'turn_started'); assert.equal(row.installation_id,w.installation.installationId); assert.equal(row.stop_generation,STOP);
  assert.equal(w.db.prepare('SELECT count(*) n FROM w2_host_acceptances').get().n,1);
  assert.equal(w.db.prepare('SELECT accepted_ms FROM w2_host_acceptances').get().accepted_ms,T0,'acceptance stamps ledger time');
  assert.equal(w.db.prepare('SELECT observed_at_ms FROM w2_host_receipts').get().observed_at_ms,T0+WALL_OFFSET,'the receipt observation is wall time');
  assert.deepEqual(w.db.prepare('SELECT stage,source FROM w2_host_receipts').all().map(r=>({...r})),[{stage:'turn_started',source:'receipt'}]);
  // The same effect again never reaches the runner.
  assert.equal((await deliver(w,runner)).state,'delivered'); assert.equal(runner.calls.talks,1);
  assert.equal(w.tx(()=>markContinuationUsed(w.db,w.effects,{requestId:'req1'})),1);
  assert.equal(w.row(w.keyFor('req1')).state,'used');
  assert.equal(w.row(w.keyFor('req1')).reason,'used:owner_integrated','named for the owner use receipt, not a read');
});

test('a foreign tuple cannot close or refund the live permit; the exact installation can still accept',t=>{
  const w=world(t);
  const nonce=randomBytes(32).toString('base64url');
  const tuple={...w.installation,credential:w.tx(()=>authenticateInstallation(w.db,{...w.installation,nonce,
    signature:sign(null,authMessage({nonce,...w.installation}),createPrivateKey(w.keys.privateKeyPem)).toString('base64url'),now:w.wall()})).credential};
  const bodyDigest=sha('inert'),work=w.tx(()=>claimed(w,{...tuple,requestId:'req1',bodyDigest,sessionId:SESSION,stopGeneration:STOP}));
  assert.equal(work.state,'sending');
  const exact={...tuple,effectKey:work.effectKey,generation:w.binding().generation,bodyDigest,sessionId:SESSION,
    stopGeneration:STOP,currentStopGeneration:STOP,now:w.clock.now,wallNow:w.wall()};
  const before=w.row(work.effectKey);
  for(const material of [{bodyDigest:sha('another')},{sessionId:'another-session'},{stopGeneration:sha('other-stop')},{credential:'bad'}]){
    const declined=w.tx(()=>hostAccept(w.db,w.effects,{...exact,...material}));
    assert.equal(declined.ok,false);
    assert.deepEqual(w.row(work.effectKey),before,'refusal conveyed no negative acceptance proof');
  }
  assert.equal(w.tx(()=>hostAccept(w.db,w.effects,exact)).ok,true);
  assert.equal(w.row(work.effectKey).state,'host_accepted');
});
test('route qualification removed after sending is proved at the exact host accept before turn',async t=>{
  const w=world(t);let live=true,seen=0;
  const runner=fakeRunner(w,{before:{accept:()=>{live=false;}}});
  const out=await deliver(w,runner,{authorityAtAccept:()=>{seen++;return live?{ok:true}:{ok:false,reason:'route_unqualified'};}});
  assert.equal(seen,1);
  assert.equal(out.state,'held');
  assert.equal(runner.calls.ownerTurns,0);
  assert.equal(w.row(w.keyFor('req1')).reason,'preaccept_rejected:route_unqualified');
});
test('hostAccept and recordReceipt refuse a non-integer wall time instead of judging credentials on it (R-31c)', t => {
  const w=world(t);
  assert.throws(()=>w.tx(()=>hostAccept(w.db,w.effects,{...w.installation,credential:'x',effectKey:'eff_x',generation:1,
    bodyDigest:sha('x'),sessionId:SESSION,stopGeneration:STOP,currentStopGeneration:STOP,now:w.clock.now,wallNow:undefined})),/w2_wall_time_required/);
  assert.throws(()=>w.tx(()=>recordReceipt(w.db,w.effects,{},{now:w.clock.now,wallNow:1.5})),/w2_wall_time_required/);
});

test('quiet hours that begin between reservation and accept refuse the start; no owner turn', async t => {
  const w=world(t,{quiet:[{start:'05:05',end:'06:00'}]}); // wall 05:00 -> 05:05; the ledger's 03:05 is outside quiet hours
  const runner=fakeRunner(w,{before:{accept:()=>{ w.clock.now=T0+5*60_000; }}});
  const out=await deliver(w,runner);
  assert.equal(out.state,'held'); assert.equal(runner.calls.ownerTurns,0);
  const row=w.row(w.keyFor('req1'));
  assert.equal(row.state,'rejected_before_accept'); assert.equal(row.reason,'preaccept_rejected:quiet_hours');
  assert.equal(w.db.prepare('SELECT count(*) n FROM w2_host_acceptances').get().n,0);
});

test('a runner claiming an old incarnation is refused before any reservation', async t => {
  const w=world(t), runner=fakeRunner(w,{before:{hello:{incarnation:w.installation.incarnation+1}}});
  const out=await deliver(w,runner);
  assert.equal(out.state,'held'); assert.match(out.reason,/installation_mismatch/); assert.equal(runner.calls.ownerTurns,0);
  assert.equal(w.row(w.keyFor('req1')),undefined,'nothing reserved, nothing counted');
});

test('a re-pair between reservation and accept fences the start (incarnation_superseded)', async t => {
  const w=world(t);
  const runner=fakeRunner(w,{before:{accept:()=>w.tx(()=>pairInstallation(w.db,{owner:'owner',harness:'claude',
    receiptPublicKeyPem:generateReceiptKeyPair().publicKeyPem,isolation:ISOLATION.isolated,now:w.wall()}))}});
  const out=await deliver(w,runner);
  assert.equal(runner.calls.ownerTurns,0); assert.equal(out.state,'held');
  assert.equal(w.row(w.keyFor('req1')).reason,'preaccept_rejected:incarnation_superseded');
});

test('revoking the binding between reservation and accept refuses the start', async t => {
  const w=world(t);
  const runner=fakeRunner(w,{before:{accept:()=>w.tx(()=>w.effects.bind({owner:'owner',kind:'continue',route:ROUTE,enabled:false,maxUnitCost:1}))}});
  const out=await deliver(w,runner);
  assert.equal(runner.calls.ownerTurns,0); assert.equal(out.state,'held');
  assert.equal(w.db.prepare('SELECT reason FROM w2_effects').get().reason,'preaccept_rejected:binding_revoked');
});

test('a session someone resumed by hand (stop generation moved) is not started', async t => {
  const w=world(t), runner=fakeRunner(w);
  const out=await deliver(w,runner,{current:sha('stop-2')});
  assert.equal(out.state,'held'); assert.equal(runner.calls.ownerTurns,0);
  assert.equal(w.row(w.keyFor('req1')).reason,'preaccept_rejected:session_moved_on');
});

test('a receipt signed by another key is refused; the signed query readback settles the effect', async t => {
  const w=world(t), runner=fakeRunner(w,{receiptKeys:generateReceiptKeyPair(),queryStage:'turn_started'});
  const out=await deliver(w,runner);
  assert.equal(runner.calls.queries,1); assert.equal(out.state,'delivered');
  assert.deepEqual(w.db.prepare('SELECT stage,source FROM w2_host_receipts').all().map(r=>({...r})),[{stage:'turn_started',source:'query'}]);
});

// v3:425 audience/key-usage separation on the one installation key: a signature made for one use (auth proof, start receipt,
// readback answer) never verifies as another.
test('a signature made for one use is refused in the others: auth proof, receipt and readback answer', async t => {
  const w=world(t), runner=fakeRunner(w,{dieAt:'after-accept'});
  await deliver(w,runner);
  const key=w.keyFor('req1'), effect=w.row(key);
  assert.equal(effect.state,'uncertain');
  const {installationId,incarnation,kid}=w.installation;
  const facts={v:1,installation_id:installationId,incarnation,kid,effect_key:key,generation:effect.generation,body_digest:effect.body_digest,
    stage:'turn_started',session_id:SESSION,acceptance_seq:w.fixtureAcceptance.get(key),execution:{kind:'host_run',run_id:'fixture-run'}};
  const receipt=signed(w.keys,kid,{...facts,session_id:SESSION,observed_at_ms:w.wall(),receipt_id:'rcpt-0000000001'});
  const answer=signed(w.keys,kid,{...facts,query_id:'qid-0000000001'});
  const nonce=randomBytes(32).toString('base64url');
  const authBytes=authMessage({nonce,installationId,incarnation,kid});
  const authProof={payload_b64:authBytes.toString('base64url'),signature:sign(null,authBytes,createPrivateKey(w.keys.privateKeyPem)).toString('base64url'),kid};
  const asReceipt=s=>w.tx(()=>recordReceipt(w.db,w.effects,s,{now:w.clock.now,wallNow:w.wall()}));
  const asAnswer=(s,queryId)=>w.tx(()=>recordReceipt(w.db,w.effects,s,{now:w.clock.now,wallNow:w.wall(),source:'query',queryId}));
  const asAuth=signature=>w.tx(()=>authenticateInstallation(w.db,{installationId,incarnation,kid,nonce,signature,now:w.wall()}));
  // An auth proof is not a receipt or an answer.
  assert.equal(asReceipt(authProof).reason,'receipt_malformed');
  assert.equal(asAnswer(authProof,'qid-0000000001').reason,'receipt_malformed');
  // A receipt or an answer is not an auth proof, even over the bridge's own nonce.
  assert.equal(asAuth(receipt.signature).reason,'receipt_signature_invalid');
  assert.equal(asAuth(answer.signature).reason,'receipt_signature_invalid');
  // A receipt is not an answer to a query, and an answer is not a receipt, nor an answer to another query.
  assert.equal(asAnswer(receipt,'qid-0000000001').reason,'query_id_mismatch');
  assert.equal(asReceipt(answer).reason,'receipt_malformed');
  assert.equal(asAnswer(answer,'qid-0000000002').reason,'query_id_mismatch');
  assert.equal(w.row(key).state,'uncertain','no cross-use signature moved the effect');
  assert.equal(w.db.prepare('SELECT count(*) n FROM w2_host_receipts').get().n,0);
  // Each signature still works for its own use.
  assert.ok(asAuth(authProof.signature).credential);
  assert.equal(asAnswer(answer,'qid-0000000001').state,'turn_started');
});

test('an accepted start with no receipt and no readback stays uncertain and is never sent again', async t => {
  const w=world(t), runner=fakeRunner(w,{dieAt:'after-accept'});
  const out=await deliver(w,runner);
  assert.equal(out.state,'uncertain'); assert.equal(w.row(w.keyFor('req1')).state,'uncertain');
  assert.equal((await deliver(w,runner)).state,'uncertain'); assert.equal(runner.calls.talks,2,'one start and one query, no resend');
  // A later readback can still settle it.
  const late=fakeRunner(w,{queryStage:'turn_started'});
  await readBack({store:w.store,effects:w.effects,command:{argv:['r'],tail:[]},row:w.row(w.keyFor('req1')),queryId:'qid-0000001',talk:late.talk,now:()=>w.clock.now,wallNow:w.wall});
  assert.equal(w.row(w.keyFor('req1')).state,'turn_started');
  assert.equal(w.tx(()=>markContinuationUsed(w.db,w.effects,{requestId:'req1'})),1);
  assert.equal(w.row(w.keyFor('req1')).reason,'used:owner_integrated;turn_started:readback');
});

test('a runner that dies before logging in returns pending with backoff once per call, keeping the real reason (M-359)', async t => {
  const w=world(t), runner=fakeRunner(w,{dieAt:'hello'});
  const first=await deliver(w,runner);
  assert.equal(first.state,'pending'); assert.equal(first.reason,'inbox_only:host_runner_died_before_reserve');
  assert.equal(first.retryInMs,5000); assert.equal(runner.calls.talks,1,'one spawn per call, no in-loop burn');
  const second=await deliver(w,runner);
  assert.equal(second.state,'pending'); assert.equal(second.retryInMs,10000); assert.equal(runner.calls.talks,2);
  const third=await deliver(w,runner);
  assert.equal(third.state,'held'); assert.equal(third.reason,'inbox_only:host_runner_died_before_reserve','real reason, not exhausted');
  assert.equal(runner.calls.talks,DELIVERY_ATTEMPTS); assert.equal(w.row(w.keyFor('req1')),undefined);
  // A stale runner state file (installation_mismatch, not_observed) keeps its reason the same way.
  const stale={talk:async()=>({final:{stage:'not_observed',reason:'installation_mismatch'},code:2})};
  const out=await deliver(w,stale,{requestId:'req2'});
  assert.equal(out.state,'pending'); assert.equal(out.reason,'inbox_only:host_installation_mismatch'); assert.ok(out.retryInMs>0);
});

// A reserved row nobody has started, as a scheduled retry leaves it: reserved through a ledger with open gates (the runner gates are not under test).
const reserveRow=(w,bodyDigest)=>{
  const open=createW2Effects({db:w.db,clock:()=>w.clock.now,wallClock:w.wall,rootOf:id=>id.split('.')[0],readyOf:()=>T0-60_000,gates:{check:()=>null}});
  return w.tx(()=>open.reserve({owner:'owner',requestId:'req1',eventId:'evt1',kind:'continue',route:ROUTE,caller:'receiver',bodyDigest,cost:1}));
};

test('R-073: with a reserved ledger row, the last failed attempt is durable and settles the row; a later call starts nothing', async t => {
  const w=world(t), runner=fakeRunner(w,{dieAt:'hello'});
  const bodyDigest=sha('Dalan result for request req1.');
  const reserved=reserveRow(w,bodyDigest);
  assert.equal(reserved.state,'reserved'); assert.equal(reserved.effectKey,w.keyFor('req1'));
  const attempts=()=>w.db.prepare('SELECT count(*) n FROM w2_attempts').get().n;
  assert.equal((await deliver(w,runner)).state,'pending'); assert.equal((await deliver(w,runner)).state,'pending');
  assert.equal(attempts(),2);
  const last=await deliver(w,runner);
  assert.equal(last.state,'held'); assert.equal(runner.calls.talks,DELIVERY_ATTEMPTS);
  assert.equal(attempts(),DELIVERY_ATTEMPTS,'the last failed attempt was written before the call returned');
  assert.deepEqual([w.row(w.keyFor('req1')).state,w.row(w.keyFor('req1')).reason],['held','inbox_only:host_runner_died_before_reserve'],'the exhausted state is persisted');
  const later=await deliver(w,runner);
  assert.equal(later.state,'held'); assert.equal(runner.calls.talks,DELIVERY_ATTEMPTS,'a later authorized call reads no attempt remaining and never reaches the runner');
});

test('R-073: attempts made before the row existed count against the same occurrence once the row is there', async t => {
  const w=world(t), runner=fakeRunner(w,{dieAt:'hello'});
  assert.equal((await deliver(w,runner)).state,'pending'); assert.equal((await deliver(w,runner)).state,'pending'); // no row yet: w2_host_attempts
  assert.equal(w.row(w.keyFor('req1')),undefined);
  const bodyDigest=sha('Dalan result for request req1.');
  assert.equal(reserveRow(w,bodyDigest).state,'reserved');
  const third=await deliver(w,runner);
  assert.equal(third.state,'held'); assert.equal(runner.calls.talks,DELIVERY_ATTEMPTS,'two earlier attempts plus this one are all three');
  assert.equal(w.row(w.keyFor('req1')).state,'held');
  assert.equal((await deliver(w,runner)).state,'held'); assert.equal(runner.calls.talks,DELIVERY_ATTEMPTS);
});

test('lb91-133: a reserved row\'s attempt is in the ledger before the runner is reached, so a crash cannot pass the cap', async t => {
  const w=world(t), runner=fakeRunner(w,{dieAt:'hello'});
  assert.equal(reserveRow(w,sha('Dalan result for request req1.')).state,'reserved');
  const attempts=()=>w.db.prepare('SELECT count(*) n FROM w2_attempts').get().n;
  assert.equal((await deliver(w,runner)).state,'pending'); assert.equal((await deliver(w,runner)).state,'pending');
  assert.equal(attempts(),2);
  // The bridge dies while the third runner is out: nothing after the spawn runs.
  let seen=null;
  await assert.rejects(deliver(w,{talk:async()=>{ seen=attempts(); throw new Error('bridge_crashed'); }}),/bridge_crashed/);
  assert.equal(seen,DELIVERY_ATTEMPTS,'the third attempt was durable before the runner was spawned');
  assert.equal(attempts(),DELIVERY_ATTEMPTS);
  const later=await deliver(w,runner);
  assert.equal(later.state,'held'); assert.equal(runner.calls.talks,2,'no fourth start after the crash');
});

test('lb91-133: two calls on one reserved row with one attempt left start one runner between them', async t => {
  const w=world(t), runner=fakeRunner(w,{dieAt:'hello'});
  assert.equal(reserveRow(w,sha('Dalan result for request req1.')).state,'reserved');
  assert.equal((await deliver(w,runner)).state,'pending'); assert.equal((await deliver(w,runner)).state,'pending');
  let release, talks=0; const gate=new Promise(r=>{ release=r; });
  const slow={talk:async()=>{ talks++; await gate; return {final:null,code:null}; }};
  const first=deliver(w,slow), second=deliver(w,slow);
  release();
  const outs=await Promise.all([first,second]);
  assert.equal(talks,1,'the second call reads the first call\'s attempt and starts nothing');
  assert.deepEqual(outs.map(o=>o.state),['held','held']);
  assert.equal(w.db.prepare('SELECT count(*) n FROM w2_attempts').get().n,DELIVERY_ATTEMPTS);
});

test('lb91-133: a started attempt on a reserved row is counted once, not as its reservation and its start', async t => {
  const w=world(t), dead=fakeRunner(w,{dieAt:'hello'});
  const prompt='Dalan result for request req1.', bodyDigest=sha(prompt), key=w.keyFor('req1');
  assert.equal(reserveRow(w,bodyDigest).state,'reserved');
  assert.equal((await deliver(w,dead)).state,'pending');
  w.clock.now=w.row(key).next_attempt_ms;
  const runner=fakeRunner(w);
  await deliverContinuation({store:w.store,effects:w.effects,command:{argv:['runner'],tail:[],ownerExec:'direct',env:{}},
    installation:w.installation,expectedKey:key,generation:w.binding().generation,bodyDigest,sessionId:SESSION,stopGeneration:STOP,prompt,
    currentStopGeneration:()=>STOP,now:()=>w.clock.now,wallNow:w.wall,talk:runner.talk,
    claim:()=>w.effects.markSending(key)?{state:'sending',effectKey:key}:{state:'refused',reason:'not_sending'}});
  assert.notEqual(w.row(key).state,'reserved','the claim moved the row on');
  assert.deepEqual(w.db.prepare('SELECT n FROM w2_attempts ORDER BY n').all().map(r=>r.n),[1,2],'one failed attempt and one started attempt');
});

test('lb91-134: attempts folded in from before the row keep the time they were made', async t => {
  const w=world(t), runner=fakeRunner(w,{dieAt:'hello'});
  assert.equal((await deliver(w,runner)).state,'pending');
  w.clock.now=T0+60_000; assert.equal((await deliver(w,runner)).state,'pending');
  w.clock.now=T0+120_000;
  assert.equal(reserveRow(w,sha('Dalan result for request req1.')).state,'reserved');
  assert.equal((await deliver(w,runner)).state,'held');
  assert.deepEqual(w.db.prepare('SELECT n,started_ms FROM w2_attempts ORDER BY n').all().map(r=>[r.n,r.started_ms]),
    [[1,T0],[2,T0+60_000],[3,T0+120_000]]);
});

test('lb91-135: an occurrence that spent its attempts before any row stays exhausted after the 15 minutes', async t => {
  const w=world(t), runner=fakeRunner(w,{dieAt:'hello'});
  for(let i=0;i<DELIVERY_ATTEMPTS;i++) await deliver(w,runner);
  assert.equal(runner.calls.talks,DELIVERY_ATTEMPTS);
  w.clock.now=T0+16*60_000;
  const later=await deliver(w,runner);
  assert.equal(later.state,'held'); assert.equal(later.reason,'inbox_only:delivery_attempts_exhausted');
  assert.equal(runner.calls.talks,DELIVERY_ATTEMPTS,'no new start once the window rolls over');
});

test('the chain cap holds the third continuation without reaching the runner owner turn', async t => {
  const w=world(t), runner=fakeRunner(w);
  assert.equal((await deliver(w,runner,{requestId:'root.a'})).state,'delivered');
  assert.equal((await deliver(w,runner,{requestId:'root.b'})).state,'delivered');
  const third=await deliver(w,runner,{requestId:'root.c'});
  assert.equal(third.state,'held'); assert.equal(third.reason,'inbox_only:budget_exhausted:chain'); assert.equal(runner.calls.ownerTurns,2);
});

test('after a bridge restart, sending is released as not accepted; host_accepted is handed to readback', t => {
  const w=world(t);
  const reserve=(requestId,credential)=>w.tx(()=>{ const r=w.effects.reserve({owner:'owner',requestId,eventId:'evt1',kind:'continue',route:ROUTE,
    caller:'receiver',bodyDigest:sha('x'),cost:1,...w.installation,credential,sessionId:SESSION,stopGeneration:STOP}); w.effects.markSending(r.effectKey); return r; });
  const cred=()=>w.tx(()=>credentialFor(w));
  const ca=cred(), a=reserve('ra',ca), cb=cred(), b=reserve('rb',cb), cc=cred();
  w.tx(()=>hostAccept(w.db,w.effects,{...w.installation,credential:cc,effectKey:b.effectKey,generation:w.binding().generation,
    bodyDigest:sha('x'),sessionId:SESSION,stopGeneration:STOP,currentStopGeneration:STOP,now:w.clock.now,wallNow:w.wall()}));
  assert.equal(w.row(b.effectKey).state,'host_accepted');
  const pending=w.tx(()=>reconcileAfterRestart(w.db,w.effects));
  assert.equal(w.row(a.effectKey).state,'rejected_before_accept'); assert.deepEqual(pending,[b.effectKey]);
});

test('a rotated or disabled binding holds an accepted effect as typed uncertainty without readback', async t=>{
  for(const restart of [true,false]) {
    const w=world(t), runner=fakeRunner(w,{queryStage:'turn_started'}), key=w.keyFor('req1');
    const interrupted={...runner,talk:async(command,args,handle)=>{
      if(args[0]==='query')return {final:null};
      await runner.talk(command,args,msg=>msg.op==='receipt'?null:handle(msg));
      return {final:null};
    }};
    // Stop after acceptance, before its first query finishes; let restart or the direct
    // readback path see an already-changed binding while the row is still host_accepted.
    let release, accepted;
    const blocked=new Promise(resolve=>{release=resolve;});
    const reached=new Promise(resolve=>{accepted=resolve;});
    const delivery=deliver(w,{...interrupted,talk:async(command,args,handle)=>{
      if(args[0]==='query') {accepted(); await blocked; return {final:null};}
      return interrupted.talk(command,args,handle);
    }});
    await reached;
    const row=w.row(key);
    assert.equal(row.state,'host_accepted');
    w.tx(()=>w.effects.bind({owner:'owner',kind:'continue',route:ROUTE,enabled:restart,maxUnitCost:restart?2:1}));
    try {
      if(restart) assert.deepEqual(w.tx(()=>reconcileAfterRestart(w.db,w.effects)),[]);
      else assert.deepEqual(await readBack({store:w.store,effects:w.effects,command:{},row,queryId:'changed-binding-query',
        talk:()=>assert.fail('changed binding must not query'),now:()=>w.clock.now,wallNow:w.wall}),
        {ok:false,reason:'receipt_binding_changed'});
      assert.deepEqual([w.row(key).state,w.row(key).reason],['uncertain','uncertain:readback_receipt_binding_changed']);
      assert.equal(runner.calls.ownerTurns,1);
    } finally { release(); await delivery; }
  }
});

test('restart queries an accepted resume whose reply and first readback were lost, never a second turn',async t=>{
  const w=world(t), runner=fakeRunner(w,{queryStage:'turn_started'});
  const key=w.keyFor('req1'), home='/fixture/readback-home', item={request_id:'req1',id:'evt1',kind:'t3'};
  const report={outcome:'completed',summary:'Original fixture',result:'Original inbox result'};
  const row={request_id:item.request_id,delivery_mode:ROUTE,revision:0,status:'finished',report,environment_id:'fixture-env',target_worker:'dot',
    parent_generation:JSON.stringify({harness:'claude',session_id:SESSION,bridge_home:home,offered_at:T0})};
  const original=JSON.stringify(report);
  const plain=promptFor(item,row), last=plain.lastIndexOf('\n');
  const prompt=`${plain.slice(0,last)}\nResult digest: sha256:${resultDigest(row)}${plain.slice(last)}`;
  const restarted=createResumeDestination({store:{db:w.db,get:()=>row},resumeBridgeHome:home,
    runResume:()=>assert.fail('receipt readback cannot start a session')});
  const loseResponses={...runner,talk:async(command,args,handle)=>{
    if(args[0]==='query') return {final:null};
    await runner.talk(command,args,msg=>msg.op==='receipt'?null:handle(msg));
    return {final:null};
  }};
  assert.equal((await deliver(w,loseResponses,{prompt})).state,'uncertain');
  assert.equal(runner.calls.ownerTurns,1);
  assert.deepEqual(w.tx(()=>reconcileAfterRestart(w.db,w.effects)),[key]);
  assert.equal((await restarted.reconcilePositiveAck(item,row)).state,'ambiguous');
  const read=await readBack({store:w.store,effects:w.effects,command:{},row:w.row(key),queryId:'restart-fixture-query',
    talk:runner.talk,now:()=>w.clock.now,wallNow:w.wall});
  assert.equal(read.ok,true);
  assert.equal(w.row(key).state,'turn_started');
  assert.equal((await restarted.reconcilePositiveAck(item,row)).state,'confirmed');
  report.result='Different result bytes';
  assert.equal((await restarted.reconcilePositiveAck(item,row)).state,'ambiguous');
  report.result='Original inbox result';
  assert.equal(JSON.stringify(report),original);
  w.tx(()=>w.effects.bind({owner:'owner',kind:'continue',route:ROUTE,enabled:false,maxUnitCost:1}));
  assert.equal((await restarted.reconcilePositiveAck(item,row)).state,'ambiguous');
  assert.equal(runner.calls.ownerTurns,1);
  assert.deepEqual(w.tx(()=>reconcileAfterRestart(w.db,w.effects)),[]);
});

test('a same-UID installation continues ordinary work but not protected work', async t => {
  const w=world(t);
  const keys=generateReceiptKeyPair();
  const p=w.tx(()=>pairInstallation(w.db,{owner:'owner',harness:'claude',receiptPublicKeyPem:keys.publicKeyPem,isolation:ISOLATION.sameUid,now:T0-500+WALL_OFFSET}));
  w.keys=keys; w.installation={installationId:p.installationId,incarnation:p.incarnation,kid:p.kid};
  const runner=fakeRunner(w);
  const plain=await deliver(w,runner,{requestId:'plain'}); assert.equal(plain.state,'delivered',JSON.stringify(plain)+JSON.stringify(w.row(w.keyFor('plain'))));
  const prompt='protected one', bodyDigest=sha(prompt);
  const out=await deliverContinuation({store:w.store,effects:w.effects,command:{argv:['r'],tail:[],ownerExec:'direct',env:{}},
    installation:w.installation,expectedKey:w.keyFor('prot'),generation:w.binding().generation,bodyDigest,sessionId:SESSION,
    stopGeneration:STOP,prompt,currentStopGeneration:()=>STOP,protectedWork:true,now:()=>w.clock.now,wallNow:w.wall,talk:runner.talk,
    claim:ctx=>claimed(w,{requestId:'prot',bodyDigest,...ctx})});
  assert.equal(out.state,'held'); assert.equal(w.row(w.keyFor('prot')).reason,'preaccept_rejected:installation_unqualified');
  assert.equal(runner.calls.ownerTurns,1);
});

test('native stop generation requires the exact conversation on its latest record', t => {
  const dir=fs.mkdtempSync(path.join(os.homedir(),'.tmp','w2hr-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'s.jsonl');
  const append=record=>fs.appendFileSync(file,JSON.stringify(record)+'\n');
  append({type:'user',sessionId:SESSION,uuid:'u1'});
  append({type:'assistant',sessionId:SESSION,uuid:'u2'});
  assert.equal(readStopGeneration(SESSION,file),sha(`${SESSION}\nu2`));
  assert.equal(readStopGeneration('66666666-7777-4888-9999-000000000000',file),null);
  append({type:'assistant',uuid:'unbound'});
  assert.equal(readStopGeneration(SESSION,file),null,'no older record can identify the latest unidentified turn');
  append({type:'user',sessionId:SESSION,uuid:'u3'});
  assert.equal(readStopGeneration(SESSION,file),sha(`${SESSION}\nu3`));
  fs.appendFileSync(file,'{"type":"assistant"');
  assert.equal(readStopGeneration(SESSION,file),null,'an incomplete footer cannot prove the current stop');
  assert.equal(readStopGeneration(SESSION,path.join(dir,'missing.jsonl')),null);
});

function credentialFor(w) {
  const {installationId,incarnation,kid}=w.installation, nonce=randomBytes(32).toString('base64url');
  const signature=sign(null,authMessage({nonce,installationId,incarnation,kid}),createPrivateKey(w.keys.privateKeyPem)).toString('base64url');
  return authenticateInstallation(w.db,{installationId,incarnation,kid,nonce,signature,now:w.wall()}).credential;
}

// The runner starts with only PATH and the command's own env, so the woken turn must be told which bridge home holds the
// session record. Without it, `dalan resume-run` falls back to the recorded default home and finds no such session.
test('a same-UID runner passes the bridge home on to the turn it starts',async()=>{
  const command=runnerCommand({isolation:'same-uid',runnerFile:'/b/src/w2-wake-runner.mjs',stateDir:'/b/state',
    resumeCli:'/b/bin/dalan.mjs',home:'/home/owner/.tmp/second-bridge'});
  assert.deepEqual(command.env,{DALAN_RESUME_RUN_CLI:'/b/bin/dalan.mjs',DALAN_HOME:'/home/owner/.tmp/second-bridge'});
  let spawnedEnv=null;
  const spawnImpl=(_cmd,_args,options)=>{ spawnedEnv=options.env; throw new Error('not started'); };
  await talkToRunner(command,['start'],()=>null,{spawnImpl});
  assert.equal(spawnedEnv.DALAN_HOME,'/home/owner/.tmp/second-bridge');
  assert.equal(spawnedEnv.DALAN_RESUME_RUN_CLI,'/b/bin/dalan.mjs');
  // As createW2Wake builds it (no home given), under a service unit that sets only HOME: the bridge home is that HOME.
  const saved={HOME:process.env.HOME,DALAN_HOME:process.env.DALAN_HOME};
  try {
    process.env.HOME='/home/owner/.local/share/service-bridge'; delete process.env.DALAN_HOME;
    assert.equal(runnerCommand({isolation:'same-uid',runnerFile:'r',stateDir:'s',resumeCli:'c'}).env.DALAN_HOME,'/home/owner/.local/share/service-bridge');
  } finally { for(const [k,v] of Object.entries(saved)) { if(v===undefined) delete process.env[k]; else process.env[k]=v; } }
  // The isolated runner's root-owned helper sets its own home; nothing from this bridge reaches it.
  assert.deepEqual(runnerCommand({isolation:'isolated-account',home:'/anything'}).env,{});
});

// The fetch watch opens when the signed turn_started receipt arrives. A fast turn can read its request before that.
test('a read after the reservation but before the receipt closes the fetch watch as it opens; an older read does not', async t => {
  const watch=w=>w.db.prepare('SELECT fetched_ms FROM w2_resume_fetch_watch WHERE request_id=?').get('req1');
  let w=world(t);
  const fast=fakeRunner(w,{before:{receipt:()=>noteResumeFetch(w.db,{requestId:'req1',now:w.clock.now})}});
  assert.equal((await deliver(w,fast)).state,'delivered');
  assert.equal(watch(w).fetched_ms,T0,'the read before the watch opened counts');
  w=world(t);
  w.db.prepare('INSERT INTO w2_resume_reads VALUES(?,?)').run('req1',T0-1);
  assert.equal((await deliver(w,fakeRunner(w))).state,'delivered');
  assert.equal(watch(w).fetched_ms,null,'a read from before this wake was reserved does not count');
});

// v3:476: the owner use receipt (Store.integrated) can land before the turn's host receipt. markContinuationUsed then finds
// nothing at turn_started; the receipt that writes turn_started must finish the job.
const integrate=(w,requestId)=>{
  w.db.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor) VALUES(?,'integrated',?,'fix-loop')").run(requestId,new Date(w.clock.now).toISOString());
  return markContinuationUsed(w.db,w.effects,{requestId});
};
test('an owner use recorded before the turn_started receipt makes the turn used when the receipt arrives, with no fetch watch', async t => {
  const w=world(t); let marked=null;
  const runner=fakeRunner(w,{before:{receipt:()=>{ marked=w.tx(()=>integrate(w,'req1')); }}});
  assert.equal((await deliver(w,runner)).state,'delivered');
  assert.equal(marked,0,'at integrate time the effect was host_accepted: nothing to mark then');
  assert.deepEqual({...w.row(w.keyFor('req1'))}.state,'used');
  assert.equal(w.row(w.keyFor('req1')).reason,'used:owner_integrated');
  assert.equal(w.db.prepare('SELECT count(*) n FROM w2_resume_fetch_watch').get().n,0,'a used turn opens no fetch watch');
});

test('the real Store owner use before the host receipt promotes the exact effect without leaving a watch', async t => {
  const w=world(t,{realStore:true}), id='req1';
  w.store.submit({schema_version:1,request_id:id,brief:'inert owner-use fixture',inputs:[],expected_output:'one result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  let use=null;
  const runner=fakeRunner(w,{before:{receipt:()=>{
    assert.equal(w.row(w.keyFor(id)).state,'host_accepted');
    use=w.store.integrated(id,'fixture owner accepted result',{revision:'a'.repeat(40),receipt:'fixture@result'});
    assert.equal(w.row(w.keyFor(id)).state,'host_accepted','nothing has started yet');
  }}});
  assert.equal((await deliver(w,runner,{requestId:id})).state,'delivered');
  assert.equal(use?.duplicate,false);
  assert.equal(w.db.prepare('SELECT type FROM lifecycle_events WHERE request_id=? AND type=?').get(id,'integrated').type,'integrated');
  assert.equal(w.db.prepare('SELECT revision FROM owner_use_receipts WHERE request_id=?').get(id).revision,'a'.repeat(40));
  const effect=w.row(w.keyFor(id));
  assert.equal(effect.state,'used'); assert.equal(effect.reason,'used:owner_integrated');
  assert.equal(w.db.prepare('SELECT count(*) n FROM w2_resume_fetch_watch WHERE request_id=? AND fetched_ms IS NULL AND missed_ms IS NULL').get(id).n,0);
});

test('an owner use recorded while the start was uncertain makes the turn used when the readback settles it', async t => {
  const w=world(t);
  assert.equal((await deliver(w,fakeRunner(w,{dieAt:'after-accept'}))).state,'uncertain');
  assert.equal(w.tx(()=>integrate(w,'req1')),0);
  const late=fakeRunner(w,{queryStage:'turn_started'});
  await readBack({store:w.store,effects:w.effects,command:{argv:['r'],tail:[]},row:w.row(w.keyFor('req1')),queryId:'qid-0000002',talk:late.talk,now:()=>w.clock.now,wallNow:w.wall});
  assert.equal(w.row(w.keyFor('req1')).state,'used');
});

test('a past-due fetch watch without an effect still closes and holds the installation', async t => {
  const {sweepResumeFetch,RESUME_FETCH_WINDOW_MS}=await import('../src/w2-host-receipt.mjs');
  const {describeInstallation}=await import('../src/w2-installation.mjs');
  const w=world(t), key=w.keyFor('req1');
  assert.equal((await deliver(w,fakeRunner(w))).state,'delivered');
  // Simulate an orphan left by a repair or retention issue, not an owner override.
  w.db.exec('PRAGMA foreign_keys=OFF');
  try { w.db.prepare('DELETE FROM w2_effects WHERE effect_key=?').run(key); }
  finally { w.db.exec('PRAGMA foreign_keys=ON'); }
  const now=T0+RESUME_FETCH_WINDOW_MS;
  assert.equal(w.tx(()=>sweepResumeFetch(w.db,{now})),1);
  assert.equal(w.db.prepare('SELECT missed_ms FROM w2_resume_fetch_watch WHERE effect_key=?').get(key).missed_ms,now);
  assert.equal(describeInstallation(w.db,{owner:'owner',harness:'claude'}).hold?.reason,'resume_no_fetch');
  assert.equal(w.tx(()=>sweepResumeFetch(w.db,{now})),0,'the orphan is settled only once');
});

test('a watch without an effect does not hold again once the owner turned wake on after its deadline', async t => {
  const {sweepResumeFetch,RESUME_FETCH_WINDOW_MS}=await import('../src/w2-host-receipt.mjs');
  const {describeInstallation}=await import('../src/w2-installation.mjs');
  const w=world(t), key=w.keyFor('req1');
  assert.equal((await deliver(w,fakeRunner(w))).state,'delivered');
  w.db.exec('PRAGMA foreign_keys=OFF');
  try { w.db.prepare('DELETE FROM w2_effects WHERE effect_key=?').run(key); }
  finally { w.db.exec('PRAGMA foreign_keys=ON'); }
  const {deadline_ms:deadline}=w.db.prepare('SELECT deadline_ms FROM w2_resume_fetch_watch WHERE effect_key=?').get(key);
  // The sweep ran late (bridge down); the owner turned wake off and on after the deadline, before it ran.
  w.clock.now=deadline+1; w.tx(()=>w.effects.bind({owner:'owner',kind:'continue',route:'harness:claude',enabled:true,maxUnitCost:1}));
  const now=T0+RESUME_FETCH_WINDOW_MS+60_000;
  assert.equal(w.tx(()=>sweepResumeFetch(w.db,{now})),1);
  assert.notEqual(w.db.prepare('SELECT missed_ms FROM w2_resume_fetch_watch WHERE effect_key=?').get(key).missed_ms,null);
  assert.equal(describeInstallation(w.db,{owner:'owner',harness:'claude'}).hold??null,null,'the owner already decided after it');
});

// The host's wall clock jumps forward when it resumes from sleep; the effect ledger's clock does not. Whether a turn came
// before the owner's latest off-then-on is read from the ledger alone (reserved_ms against the master's updated_ms).
test('a missed fetch from a wake reserved before wake off then on does not hold again, even when the receipt time is far ahead', async t => {
  const {sweepResumeFetch,RESUME_FETCH_WINDOW_MS}=await import('../src/w2-host-receipt.mjs');
  const {describeInstallation}=await import('../src/w2-installation.mjs');
  const DAY=86_400_000, w=world(t);
  w.tx(()=>w.effects.bind({owner:'owner',kind:'continue',route:'harness:claude',enabled:true,maxUnitCost:1}));
  assert.equal((await deliver(w,fakeRunner(w))).state,'delivered');
  // The receipt arrived after the host slept a day: the watch's wall-clock start and deadline are a day ahead.
  w.db.prepare('UPDATE w2_resume_fetch_watch SET started_ms=started_ms+?,deadline_ms=deadline_ms+?').run(DAY,DAY);
  w.clock.now+=1000; w.tx(()=>w.effects.bind({owner:'owner',kind:'continue',route:'harness:claude',enabled:false,maxUnitCost:1}));
  w.clock.now+=1000; w.tx(()=>w.effects.bind({owner:'owner',kind:'continue',route:'harness:claude',enabled:true,maxUnitCost:1}));
  assert.equal(w.tx(()=>sweepResumeFetch(w.db,{now:T0+DAY+RESUME_FETCH_WINDOW_MS})),1);
  assert.equal(w.row(w.keyFor('req1')).reason,'resume_no_fetch');
  assert.equal(describeInstallation(w.db,{owner:'owner',harness:'claude'}).hold,undefined,'the owner switched wake on after that wake was reserved');
});

test('scope revoked between authenticated reservation and fake host acceptance starts no turn',async t=>{
  const w=world(t);let current=true;
  const runner=fakeRunner(w,{before:{accept:()=>{current=false;}}});
  const out=await deliver(w,runner,{authorizeStart:()=>current});
  assert.equal(out.state,'held');
  assert.equal(w.row(w.keyFor('req1')).reason,'preaccept_rejected:binding_changed');
  assert.equal(w.db.prepare('SELECT count(*) n FROM w2_host_acceptances').get().n,0);
  assert.equal(runner.calls.ownerTurns,0);
});

test('revoked owner route does not query a paired runner or accept a late old receipt',async t=>{
  const w=world(t);
  await deliver(w,fakeRunner(w,{dieAt:'after-accept'}));
  const row=w.row(w.keyFor('req1'));
  w.tx(()=>w.effects.bind({owner:'owner',kind:'continue',route:ROUTE,enabled:false,maxUnitCost:1}));
  const late=fakeRunner(w,{queryStage:'turn_started'});
  const answer=await readBack({store:w.store,effects:w.effects,command:{argv:['fixture'],tail:[]},row,
    queryId:'qid-0000001',talk:late.talk,now:()=>w.clock.now,wallNow:w.wall});
  // The accepted effect is held as typed uncertainty (fxl-doc-readback-restart), never queried or resent.
  assert.deepEqual(answer,{ok:false,reason:'receipt_binding_changed'});
  assert.equal(w.row(row.effect_key).state,'uncertain');
  assert.equal(late.calls.queries,0);
  assert.equal(w.db.prepare('SELECT count(*) n FROM w2_host_receipts').get().n,0);
});

test('binding change during local query does not promote old start evidence',async t=>{
  const w=world(t);
  await deliver(w,fakeRunner(w,{dieAt:'after-accept'}));
  const row=w.row(w.keyFor('req1'));
  const late=fakeRunner(w,{queryStage:'turn_started'});
  const result=await readBack({store:w.store,effects:w.effects,command:{argv:['fixture'],tail:[]},row,queryId:'qid-0000002',
    talk:async(...args)=>{
      const answer=await late.talk(...args);
      w.tx(()=>w.effects.bind({owner:'owner',kind:'continue',route:ROUTE,enabled:false,maxUnitCost:1}));
      return answer;
    },now:()=>w.clock.now,wallNow:w.wall});
  assert.equal(late.calls.queries,1);
  assert.deepEqual(result,{ok:false,reason:'binding_revoked'});
  assert.equal(w.db.prepare('SELECT count(*) n FROM w2_host_receipts').get().n,0);
});


test('de-pair fences native readback before invocation and local answers cannot outlive the query',async t=>{
  const w=world(t);
  await deliver(w,fakeRunner(w,{dieAt:'after-accept'}));
  const row=w.row(w.keyFor('req1'));
  const late=fakeRunner(w,{queryStage:'turn_started'});
  const read=async talk=>readBack({store:w.store,effects:w.effects,command:{argv:['fixture'],tail:[]},row,queryId:'qid-0000003',
    talk,now:()=>w.clock.now,wallNow:w.wall});
  assert.deepEqual(await read(async(...args)=>{
    const answer=await late.talk(...args);
    w.clock.now+=60000;
    return answer;
  }),{ok:false,reason:'query_window_expired'});
  w.tx(()=>depairInstallation(w.db,{installationId:w.installation.installationId,now:w.wall()}));
  assert.deepEqual(await read(late.talk),{ok:false,reason:'installation_revoked'});
  assert.equal(late.calls.queries,1);
  assert.equal(w.db.prepare('SELECT count(*) n FROM w2_host_receipts').get().n,0);
});

test('a paired fixture observation must match the original session and establish more than input storage',async t=>{
  const w=world(t);
  const runner=fakeRunner(w,{dieAt:'after-accept'});
  await deliver(w,runner);
  const key=w.keyFor('req1'), effect=w.row(key);
  const acceptance=w.db.prepare('SELECT acceptance_seq FROM w2_host_acceptances WHERE effect_key=?').get(key).acceptance_seq;
  const {installationId,incarnation,kid}=w.installation;
  const facts={v:1,installation_id:installationId,incarnation,kid,effect_key:key,generation:effect.generation,body_digest:effect.body_digest,
    session_id:SESSION,acceptance_seq:acceptance,observed_at_ms:w.wall()};
  const write=payload=>w.tx(()=>recordReceipt(w.db,w.effects,signed(w.keys,kid,payload),{now:w.clock.now,wallNow:w.wall(),expectedEffectKey:key}));
  assert.equal(write({...facts,receipt_id:'fixture-wrong-session',session_id:'fixture-other-session',
    stage:'turn_started',execution:{kind:'host_run',run_id:'fixture-run'}}).reason,'receipt_session_mismatch');
  assert.equal(write({...facts,receipt_id:'fixture-input-only',stage:'turn_started'}).reason,'receipt_execution_unproven');
  assert.equal(write({...facts,receipt_id:'fixture-storage-state',stage:'receiver_stored'}).ok,true);
  assert.equal(w.row(key).state,'uncertain','storage says nothing about execution');
  assert.equal(w.db.prepare('SELECT count(*) n FROM w2_resume_fetch_watch').get().n,0);
  const observed=()=>w.effects.status('owner',w.clock.now).recent.find(x=>x.request_id==='req1').observations;
  assert.equal(observed().receiver_input_stored_verified_ledger_ms,T0);
  assert.equal(observed().matching_turn_verified_ledger_ms,null);
  assert.equal(observed().explicit_owner_use_recorded,false);
  assert.equal(write({...facts,receipt_id:'fixture-correct-run',stage:'turn_started',
    execution:{kind:'host_run',run_id:'fixture-run'}}).state,'turn_started');
  assert.equal(observed().matching_turn_verified_ledger_ms,T0);
  w.tx(()=>noteResumeFetch(w.db,{requestId:'req1',now:T0+1}));
  assert.equal(observed().owner_read_observed_ledger_ms,T0+1);
  assert.equal(observed().explicit_owner_use_recorded,false,'owner read is not use');
  w.tx(()=>markContinuationUsed(w.db,w.effects,{requestId:'req1'}));
  assert.equal(observed().explicit_owner_use_recorded,true);
});

test('receipt readback keeps exact query scope and deadline, and never reroutes a weaker host observation',async t=>{
  const w=world(t);
  await deliver(w,fakeRunner(w,{queryStage:'host_accepted',dieAt:'after-accept'}));
  const key=w.keyFor('req1');
  assert.equal(w.row(key).state,'host_accepted','an exact host acceptance read is not an unknown or a started turn');
  const row=w.row(key);
  const fixture=fakeRunner(w,{queryStage:'turn_started'});
  const read=(queryId,talk)=>readBack({store:w.store,effects:w.effects,command:{argv:['r'],tail:[]},row,queryId,talk,
    now:()=>w.clock.now,wallNow:w.wall});
  const wrong=await read('fixture-query-foreign',(_,args)=>{
    const received=args.slice();
    received[2]='eff_fixture_other';
    return fixture.talk(null,received);
  });
  assert.equal(wrong.reason,'receipt_effect_mismatch');
  const expired=await read('fixture-query-expired',async (...args)=>{
    const reply=await fixture.talk(...args);
    w.clock.now+=60_000;
    return reply;
  });
  assert.equal(expired.reason,'query_window_expired');
  assert.notEqual(w.row(key).state,'turn_started');
  assert.equal(w.db.prepare("SELECT count(*) n FROM w2_host_receipts WHERE stage='turn_started'").get().n,0);
});

test('a changed observation cannot reuse a signed receipt ID',async t=>{
  const w=world(t);
  await deliver(w,fakeRunner(w,{dieAt:'after-accept'}));
  const key=w.keyFor('req1'), row=w.row(key);
  const {installationId,incarnation,kid}=w.installation;
  const facts={v:1,installation_id:installationId,incarnation,kid,effect_key:key,generation:row.generation,body_digest:row.body_digest,
    session_id:SESSION,acceptance_seq:w.fixtureAcceptance.get(key),observed_at_ms:w.wall(),receipt_id:'fixture-one-receipt'};
  const write=value=>w.tx(()=>recordReceipt(w.db,w.effects,signed(w.keys,kid,value),{now:w.clock.now,wallNow:w.wall(),expectedEffectKey:key}));
  assert.equal(write({...facts,stage:'receiver_stored'}).ok,true);
  assert.equal(write({...facts,stage:'receiver_stored'}).replayed,true);
  assert.equal(write({...facts,stage:'turn_started',execution:{kind:'host_run',run_id:'fixture-run'}}).reason,'receipt_replay_mismatch');
  assert.equal(w.row(key).state,'uncertain');
});

test('an unavailable consent recheck fails closed at fake host acceptance',async t=>{
  const w=world(t);
  const runner=fakeRunner(w);
  let calls=0;
  const out=await deliver(w,runner,{authorizeStart:()=>{calls++;throw new Error('synthetic authority unavailable');}});
  assert.equal(calls,1,'the host boundary must recheck consent');
  assert.equal(out.state,'held');
  assert.equal(w.row(w.keyFor('req1')).reason,'preaccept_rejected:binding_changed');
  assert.equal(w.db.prepare('SELECT count(*) n FROM w2_host_acceptances').get().n,0);
  assert.equal(runner.calls.ownerTurns,0);
});
