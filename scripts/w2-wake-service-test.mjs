import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {createW2Effects,migrateW2Effects} from '../src/w2-effects.mjs';
import {migrateW2HostReceipt} from '../src/w2-host-receipt.mjs';
import {migrateW2Installation} from '../src/w2-installation.mjs';
import {migrateW2OwnerPolicy} from '../src/w2-owner-policy.mjs';
import {createW2Wake} from '../src/w2-wake-service.mjs';
import {fakeRunner} from './w2-fake-runner.mjs';

const T0=Date.UTC(2026,11,15,3,0,0);
const SESSION='11111111-2222-4333-8444-555555555555';

// Tests that drive the start path pass the release switch on in their scratch store; production passes nothing (off).
function bridge(t,runnerOpts={},{autoContinuationEnabled=true}={}) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  for(const m of [migrateW2OwnerPolicy,migrateW2Installation,migrateW2Effects,migrateW2HostReceipt]) m(db);
  db.exec('CREATE TABLE notifications(id TEXT PRIMARY KEY, request_id TEXT NOT NULL, created_at TEXT NOT NULL)');
  const w={clock:{now:T0}};
  const readyOf=(requestId,eventId)=>Date.parse(db.prepare('SELECT created_at FROM notifications WHERE id=? AND request_id=?').get(eventId,requestId)?.created_at);
  const store={db,inTransaction(fn){ if(db.isTransaction) return fn(); db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } },
    w2Effects:createW2Effects({db,clock:()=>w.clock.now,rootOf:id=>id,readyOf})};
  const dir=fs.mkdtempSync(path.join(os.homedir(),'.tmp','w2svc-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const transcript=path.join(dir,'s.jsonl');
  fs.writeFileSync(transcript,JSON.stringify({type:'assistant',uuid:'last-1'})+'\n');
  const runner=fakeRunner(w,typeof runnerOpts==='function'?runnerOpts({transcript}):runnerOpts);
  const wake=createW2Wake({store,clock:()=>w.clock.now,talk:runner.talk,bridgeUid:1000,runnerFile:'/x',resumeCli:'/y',stateDir:dir,
    ...(autoContinuationEnabled===null?{}:{autoContinuationEnabled}),inspectSession:async id=>id===SESSION?{state:'active',record:{transcript_path:transcript}}:{state:'unknown'}});
  const finished=(requestId,eventId)=>db.prepare('INSERT INTO notifications VALUES(?,?,?)').run(eventId,requestId,new Date(w.clock.now-1000).toISOString());
  const route=`resume:claude:${SESSION}`;
  // What the resume destination's claim does (src/destinations/resume.mjs): bind this session's route, reserve, then `sending`.
  const claimFor=(requestId,eventId,prompt)=>ctx=>{
    store.w2Effects.bind({owner:'owner',kind:'continue',route,enabled:true,maxUnitCost:1});
    const r=store.w2Effects.reserve({owner:'owner',requestId,eventId,kind:'continue',route,caller:'receiver',
      bodyDigest:createHash('sha256').update(prompt).digest('hex'),cost:1,...ctx});
    if(r.state!=='reserved'||r.replayed) return {state:r.state,reason:r.reason};
    return store.w2Effects.markSending(r.effectKey)?{state:'sending',effectKey:r.effectKey}:{state:'refused',reason:'inbox_only:window_expired'};
  };
  const deliver=(requestId='req1',eventId='n1',kind='resume')=>{ finished(requestId,eventId);
    const prompt=`Dalan result for request ${requestId}.`;
    return wake.deliver({harness:'claude',sessionId:SESSION,prompt,effectId:JSON.stringify([requestId,eventId]),kind,route,revision:0,
      claim:claimFor(requestId,eventId,prompt)}); };
  return {db,wake,runner,w,deliver,transcript,store,dir,finished};
}

test('with the release switch off (the shipped default), wake on, live, deliver and the claim all refuse; nothing is bound or reserved', async t => {
  const {wake,db,deliver,store}=bridge(t,{},{autoContinuationEnabled:null});
  // The switch is the first reason, before any missing policy or installation (Amendment 5 item 5 falsifier).
  assert.equal(wake.on().reason,'auto_continuation_not_enabled','no policy, no installation: still the switch first');
  assert.equal(wake.policy({timeZone:'America/Chicago',quiet:[]}).ok,true);
  assert.equal(wake.on().reason,'auto_continuation_not_enabled','policy but no installation: still the switch first');
  assert.equal(wake.policy({timeZone:'America/Chicago',quiet:[]}).ok,true);
  assert.equal((await wake.pair({isolation:'same-uid'})).ok,true,'every other part is in place');
  const on=wake.on({clarify:true});
  assert.equal(on.ok,false);
  assert.equal(on.reason,'auto_continuation_not_enabled');
  assert.match(on.fix,/inbox/);
  assert.equal(db.prepare("SELECT count(*) n FROM w2_bindings WHERE kind='continue'").get().n,0,'wake on bound nothing');
  assert.deepEqual(wake.live(),{ok:false,reason:'auto_continuation_not_enabled'});
  assert.equal(wake.status().live,false);
  assert.equal(wake.status().reason,'auto_continuation_not_enabled');
  assert.deepEqual(await deliver('req0','n0'),{state:'held',reason:'inbox_only:auto_continuation_not_enabled'});
  // A binding switched on by any other path still starts nothing: the claim re-checks the switch in its own transaction.
  store.w2Effects.bind({owner:'owner',kind:'continue',route:'harness:claude',enabled:true,maxUnitCost:1});
  assert.equal(wake.live().ok,false);
  assert.deepEqual(await deliver('req0b','n0b'),{state:'held',reason:'inbox_only:auto_continuation_not_enabled'});
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,0,'nothing was reserved');
});

test('wake on is refused until a policy is sealed and an installation is paired', async t => {
  const {wake}=bridge(t);
  assert.equal(wake.on().reason,'policy_missing');
  assert.equal(wake.policy({timeZone:'America/Chicago',quiet:[{start:'22:00',end:'07:00'}]}).ok,true);
  assert.equal(wake.on().reason,'installation_missing');
  assert.equal(wake.live().ok,false);
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.on().ok,true);
  assert.equal(wake.live().ok,true);
});

test('an isolated pairing from the bridge\'s own account is refused', async t => {
  const {wake,db}=bridge(t,{pairUid:1000});
  const r=await wake.pair({isolation:'isolated-account'});
  assert.equal(r.ok,false); assert.equal(r.reason,'isolation_not_a_separate_account');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_installations').get().n,0);
});

test('a same-UID pairing works and is shown as unqualified', async t => {
  const {wake}=bridge(t,{pairUid:1000});
  const r=await wake.pair({isolation:'same-uid'});
  assert.equal(r.ok,true); assert.equal(r.qualified,false); assert.match(r.qualification,/unqualified: same-UID/);
});

test('with everything live, a finished result resumes the session once; off fences the next one', async t => {
  const {wake,runner,deliver,db}=bridge(t);
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); wake.on();
  assert.equal((await deliver('req1','n1')).state,'delivered'); assert.equal(runner.calls.ownerTurns,1);
  assert.equal(db.prepare("SELECT state FROM w2_effects").get().state,'turn_started');
  assert.equal(wake.status().ledger.continue.owner_24h.used,1);
  assert.equal(wake.used('req1'),1);
  wake.off();
  const held=await deliver('req2','n2');
  assert.equal(held.state,'held'); assert.equal(held.reason,'inbox_only:wake_off'); assert.equal(runner.calls.ownerTurns,1);
});

test('a worker question starts a turn only when the owner opted into clarification turns', async t => {
  const {wake,runner,deliver}=bridge(t);
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); wake.on();
  const q=await deliver('req1','q1','blocker');
  assert.equal(q.state,'held'); assert.equal(q.reason,'inbox_only:clarify_off'); assert.equal(runner.calls.ownerTurns,0);
  wake.on({clarify:true});
  assert.equal((await deliver('req1','q2','blocker')).state,'delivered'); assert.equal(runner.calls.ownerTurns,1);
});

test('quiet hours in the owner\'s zone hold the start; the result stays in the inbox', async t => {
  const {wake,runner,deliver,db}=bridge(t);
  wake.policy({timeZone:'America/Chicago',quiet:[{start:'20:00',end:'23:00'}]}); // T0 is 21:00 in Chicago
  await wake.pair({isolation:'isolated-account'}); wake.on();
  const out=await deliver();
  assert.equal(out.state,'held'); assert.equal(runner.calls.ownerTurns,0);
  assert.equal(db.prepare('SELECT reason FROM w2_effects').get().reason,'inbox_only:quiet_hours');
});

test('a session someone resumed by hand between reservation and accept is not resumed again', async t => {
  const {wake,deliver,runner,db}=bridge(t,({transcript})=>({before:{accept:()=>
    fs.appendFileSync(transcript,JSON.stringify({type:'user',uuid:'typed-by-hand'})+'\n')}}));
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); wake.on();
  const out=await deliver();
  assert.equal(out.state,'held'); assert.equal(runner.calls.ownerTurns,0);
  assert.equal(db.prepare('SELECT reason FROM w2_effects').get().reason,'preaccept_rejected:session_moved_on');
});

test('through the real resume destination the installation claims the start once, and wake off stops the next', async t => {
  const {wake,runner,db,store,dir,w,finished}=bridge(t);
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); wake.on();
  const {createDestinations,parseDelivery}=await import('../src/destinations/index.mjs');
  const rows=new Map(), acks=new Set();
  const dest=createDestinations({store:{...store,get:id=>rows.get(id),paused:()=>false,deliveryAttemptIsCurrent:()=>true,
    transaction:fn=>store.inTransaction(fn),holdDelivery(){},quietDelivery(){},heldDeliveries:()=>[],retireHeld(){}},
    ackLedger:{key:(...p)=>JSON.stringify(p),has:k=>acks.has(k),record:k=>acks.add(k)},resumeBridgeHome:dir,now:()=>w.clock.now,
    wakeGate:{check:()=>({ok:true})},runResume:args=>wake.deliver(args),runnerClaims:true,
    resumeCommands:{claude:[process.execPath,'/opt/dalan/bin/dalan.mjs','resume-run','claude','{session_id}','{effect_id}','{prompt}']},
    inspectResumeSession:async({harness,sessionId,bridgeHome})=>({harness,sessionId,bridgeHome,state:'active',createdAt:T0-60_000})});
  const route=`resume:claude:${SESSION}`;
  const job=async requestId=>{
    const d=await dest.for(parseDelivery(route));
    rows.set(requestId,{request_id:requestId,status:'finished',delivery_mode:route,thread_id:null,
      environment_id:null,target_worker:'w',report:{outcome:'completed',summary:'done'},parent_generation:await d.capture(parseDelivery(route))});
    finished(requestId,`n_${requestId}`);
    return {d,item:{id:`n_${requestId}`,request_id:requestId,kind:'t3'}};
  };
  const a=await job('req_a');
  assert.equal((await a.d.send(a.item,{started:{attempt_id:'x'}})).state,'delivered');
  assert.equal(runner.calls.ownerTurns,1);
  assert.equal(db.prepare('SELECT state FROM w2_effects WHERE request_id=?').get('req_a').state,'turn_started');
  assert.equal((await a.d.send(a.item,{started:{attempt_id:'x'}})).state,'delivered','a replay is read from the acknowledgment');
  assert.equal(runner.calls.ownerTurns,1,'never a second turn');
  wake.off();
  const b=await job('req_b');
  const held=await b.d.send(b.item,{started:{attempt_id:'x'}});
  assert.equal(held.state,'suppressed'); assert.equal(held.reason,'inbox_only:wake_off'); assert.equal(runner.calls.ownerTurns,1);
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects WHERE request_id=?').get('req_b').n,0,'nothing reserved');
});

// v3:434: a continuation only through an explicitly enabled binding. `wake off` disables this session's binding; `wake on` later
// enables the owner's switch. A job the session submitted before that `wake on` stays in the inbox and does not re-enable the
// binding; only a job submitted after it derives the binding again.
test('after wake off then on, an older job of a session bound before off is not woken; a job submitted after on is', async t => {
  const {wake,runner,db,store,dir,w,finished}=bridge(t);
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); wake.on();
  const {createDestinations,parseDelivery}=await import('../src/destinations/index.mjs');
  const rows=new Map(), acks=new Set();
  const dest=createDestinations({store:{...store,get:id=>rows.get(id),paused:()=>false,deliveryAttemptIsCurrent:()=>true,
    transaction:fn=>store.inTransaction(fn),holdDelivery(){},quietDelivery(){},heldDeliveries:()=>[],retireHeld(){}},
    ackLedger:{key:(...p)=>JSON.stringify(p),has:k=>acks.has(k),record:k=>acks.add(k)},resumeBridgeHome:dir,now:()=>w.clock.now,
    wakeGate:{check:()=>({ok:true})},runResume:args=>wake.deliver(args),runnerClaims:true,
    resumeCommands:{claude:[process.execPath,'/opt/dalan/bin/dalan.mjs','resume-run','claude','{session_id}','{effect_id}','{prompt}']},
    inspectResumeSession:async({harness,sessionId,bridgeHome})=>({harness,sessionId,bridgeHome,state:'active',createdAt:T0-60_000})});
  const route=`resume:claude:${SESSION}`;
  const job=async(requestId,createdAt=w.clock.now)=>{
    const d=await dest.for(parseDelivery(route));
    rows.set(requestId,{request_id:requestId,status:'finished',delivery_mode:route,thread_id:null,created_at:new Date(createdAt).toISOString(),
      environment_id:null,target_worker:'w',report:{outcome:'completed',summary:'done'},parent_generation:await d.capture(parseDelivery(route))});
    finished(requestId,`n_${requestId}`);
    return {d,item:{id:`n_${requestId}`,request_id:requestId,kind:'t3'}};
  };
  const a=await job('req_a');
  assert.equal((await a.d.send(a.item,{started:{attempt_id:'x'}})).state,'delivered');
  wake.off(); const submittedBeforeOn=w.clock.now; w.clock.now+=1000; wake.on();
  const sessionBinding=()=>db.prepare("SELECT enabled,generation FROM w2_bindings WHERE kind='continue' AND route=?").get(route);
  const before=sessionBinding(); assert.equal(before.enabled,0);
  const c=await job('req_c',submittedBeforeOn);
  const out=await c.d.send(c.item,{started:{attempt_id:'x'}});
  assert.notEqual(out.state,'delivered'); assert.equal(out.reason,'inbox_only:binding_disabled');
  assert.equal(runner.calls.ownerTurns,1,'no second turn');
  assert.deepEqual(sessionBinding(),before,'the claim did not re-enable the binding');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects WHERE request_id=?').get('req_c').n,0,'nothing reserved');
  const e=await job('req_e'); const {created_at:_,...noSubmitTime}=rows.get('req_e'); rows.set('req_e',noSubmitTime);
  assert.equal((await e.d.send(e.item,{started:{attempt_id:'x'}})).reason,'inbox_only:binding_disabled','no submit time counts as older');
  w.clock.now+=1000;
  const d=await job('req_d');
  assert.equal((await d.d.send(d.item,{started:{attempt_id:'x'}})).state,'delivered','a job submitted after wake on is woken');
  assert.equal(runner.calls.ownerTurns,2);
  assert.equal(sessionBinding().enabled,1,'derived again by the new job');
});
