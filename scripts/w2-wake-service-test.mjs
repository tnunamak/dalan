import assert from 'node:assert/strict';
import {createHash,createPrivateKey,sign} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {migrateOwnerUseReceipts} from '../src/owner-use.mjs';
import {createW2Effects,migrateW2Effects} from '../src/w2-effects.mjs';
import {migrateW2HostReceipt} from '../src/w2-host-receipt.mjs';
import {KEY_OVERLAP_MS,migrateW2Installation,verifyReceiptSignature} from '../src/w2-installation.mjs';
import {migrateW2OwnerPolicy} from '../src/w2-owner-policy.mjs';
import {createW2Wake} from '../src/w2-wake-service.mjs';
import {fakeRunner} from './w2-fake-runner.mjs';

const T0=Date.UTC(2026,11,15,3,0,0);
const SESSION='11111111-2222-4333-8444-555555555555';
const OTHER_SESSION='66666666-7777-4888-9999-000000000000';

// Tests that drive the start path pass the release switch on in their scratch store; production passes nothing (off).
// The settings-file check is stubbed to pass here (src/w2-resume-permissions.mjs has its own tests); `resume` overrides it.
function bridge(t,runnerOpts={},{autoContinuationEnabled=true,resume={}}={}) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  for(const m of [migrateW2OwnerPolicy,migrateW2Installation,migrateW2Effects,migrateW2HostReceipt]) m(db);
  db.exec('CREATE TABLE continuing_subagent_jobs(subagent_id TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE)');
  // The Store's owner-use facts that the host receipt reads (src/owner-use.mjs priorUse): only the columns it reads.
  db.exec('CREATE TABLE lifecycle_events(id INTEGER PRIMARY KEY, request_id TEXT, type TEXT, at TEXT, actor TEXT)'); migrateOwnerUseReceipts(db);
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
    ...(autoContinuationEnabled===null?{}:{autoContinuationEnabled}),
    resumeConfigs:()=>[{configDir:'/owner/.claude',home:'/owner',configExplicit:false}],checkResumeTools:()=>({ok:true,servers:['dalan']}),...resume,
    inspectSession:async id=>id===SESSION||id===OTHER_SESSION?{state:'active',record:{transcript_path:transcript,cwd:'/owner/proj',config_dir:'/owner/.claude',home:'/owner',config_explicit:false}}:{state:'unknown'}});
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
    rows.set(requestId,{request_id:requestId,status:'finished',delivery_mode:route,thread_id:null,created_at:new Date(w.clock.now+1).toISOString(),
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
  const job=async(requestId,createdAt=w.clock.now+1)=>{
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
  // A session with no binding row yet (its first job came before off/on) is not bound by that older job either.
  const fresh=`resume:claude:${OTHER_SESSION}`, freshRoute=parseDelivery(fresh), fd=await dest.for(freshRoute);
  rows.set('req_f',{request_id:'req_f',status:'finished',delivery_mode:fresh,thread_id:null,created_at:new Date(submittedBeforeOn).toISOString(),
    environment_id:null,target_worker:'w',report:{outcome:'completed',summary:'done'},parent_generation:await fd.capture(freshRoute)});
  finished('req_f','n_req_f');
  assert.equal((await fd.send({id:'n_req_f',request_id:'req_f',kind:'t3'},{started:{attempt_id:'x'}})).reason,'inbox_only:binding_disabled');
  assert.equal(db.prepare("SELECT count(*) n FROM w2_bindings WHERE route=?").get(fresh).n,0,'no binding created');
  const e=await job('req_e'); const {created_at:_,...noSubmitTime}=rows.get('req_e'); rows.set('req_e',noSubmitTime);
  assert.equal((await e.d.send(e.item,{started:{attempt_id:'x'}})).reason,'inbox_only:binding_disabled','no submit time counts as older');
  w.clock.now+=1000;
  const d=await job('req_d');
  assert.equal((await d.d.send(d.item,{started:{attempt_id:'x'}})).state,'delivered','a job submitted after wake on is woken');
  assert.equal(runner.calls.ownerTurns,2);
  assert.equal(sessionBinding().enabled,1,'derived again by the new job');
});

// P2: a woken turn has no terminal, so the owner's own settings must already allow the read the wake prompt names.
test('wake on checks each recorded Claude config on its own: one that passes is enough, none or no record refuses', async t => {
  const results={'/a/.claude':{ok:false,reason:'resume_tools_not_permitted',fix:'Add "mcp__dalan__dalan_work_recover" to permissions.allow in /a/.claude/settings.json'},
    '/b/.claude':{ok:true,servers:['dalan']}};
  let configs=[], seen=[];
  const {wake,db}=bridge(t,{},{resume:{resumeConfigs:()=>configs,checkResumeTools:c=>{ seen.push(c);return results[c.configDir]; }}});
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'});
  const master=()=>db.prepare("SELECT enabled FROM w2_bindings WHERE route='harness:claude'").get()?.enabled;
  let out=wake.on();
  assert.equal(out.ok,false); assert.equal(out.reason,'resume_tool_server_unknown'); assert.match(out.fix,/Start a Claude Code session/);
  assert.equal(master(),undefined,'nothing bound');
  configs=[{configDir:'/a/.claude',home:'/a'}];
  out=wake.on();
  assert.equal(out.ok,false); assert.equal(out.reason,'resume_tools_not_permitted'); assert.equal(out.fix,results['/a/.claude'].fix);
  assert.equal(master(),undefined,'nothing bound');
  configs=[{configDir:'/a/.claude',home:'/a'},{configDir:'/b/.claude',home:'/b'}];
  out=wake.on();
  assert.equal(out.ok,true,'a stale or unready config does not block the others');
  assert.deepEqual(out.resume_tools.map(r=>[r.config_dir,r.ok]),[['/a/.claude',false],['/b/.claude',true]]);
  assert.equal(master(),1);
  assert.ok(seen.every(c=>c.cwd===null),'wake on reads the user and managed scope only');
});

test('deliver checks the session\'s own settings (its cwd, config and home) after the switch, policy and installation', async t => {
  let verdict={ok:false,reason:'resume_tools_not_permitted'}, seen=null;
  const {wake,deliver,runner,db}=bridge(t,{},{resume:{checkResumeTools:c=>{ if(c.cwd) seen=c;return c.cwd?verdict:{ok:true}; }}});
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); wake.on();
  const held=await deliver('req1','n1');
  assert.equal(held.state,'held'); assert.equal(held.reason,'inbox_only:resume_tools_not_permitted');
  assert.deepEqual(seen,{configDir:'/owner/.claude',home:'/owner',configExplicit:false,cwd:'/owner/proj'});
  assert.equal(runner.calls.ownerTurns,0); assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,0,'nothing reserved');
  verdict={ok:true};
  assert.equal((await deliver('req2','n2')).state,'delivered');
});

test('a woken turn that never reads its request leaves resume_no_fetch on the effect and stops wakes until wake on', async t => {
  const {wake,deliver,runner,db,store,w}=bridge(t);
  const {noteResumeFetch,sweepResumeFetch,RESUME_FETCH_WINDOW_MS}=await import('../src/w2-host-receipt.mjs');
  const sweep=()=>store.inTransaction(()=>sweepResumeFetch(db,{now:w.clock.now}));
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); wake.on();
  assert.equal((await deliver('req1','n1')).state,'delivered');
  assert.equal((await deliver('req2','n2')).state,'delivered');
  assert.equal(noteResumeFetch(db,{requestId:'req1',now:w.clock.now}),1,'the first turn read its result');
  w.clock.now+=RESUME_FETCH_WINDOW_MS-1; assert.equal(sweep(),0,'inside the window nothing is decided');
  w.clock.now+=1; assert.equal(sweep(),1,'only the turn that read nothing');
  const effect=id=>db.prepare('SELECT state,reason FROM w2_effects WHERE request_id=?').get(id);
  assert.deepEqual({...effect('req2')},{state:'turn_started',reason:'resume_no_fetch'});
  assert.notEqual(effect('req1').reason,'resume_no_fetch');
  assert.equal(wake.status().installation.qualified,false);
  assert.match(wake.status().installation.qualification,/resume_no_fetch/);
  assert.equal(noteResumeFetch(db,{requestId:'req2',now:w.clock.now}),0,'a late read does not reopen it');
  const held=await deliver('req3','n3');
  assert.equal(held.reason,'inbox_only:resume_no_fetch'); assert.equal(runner.calls.ownerTurns,2);
  assert.equal(sweep(),0,'decided once');
  assert.equal(wake.used('req2'),1,'the owner uses the result later');
  assert.equal(effect('req2').reason,'used:owner_integrated;resume_no_fetch','the use keeps the missed fetch');
  wake.on();
  assert.equal(wake.status().installation.qualified,true,'wake on clears the hold');
  assert.equal((await deliver('req4','n4')).state,'delivered');
});

// v3:468 (W2a-40): a pre-accept refusal is the only thing that may be tried again, and only inside the cap of 3.
async function resumeHarness(t,runnerOpts) {
  const {wake,runner,db,store,dir,w,finished,transcript}=bridge(t,runnerOpts);
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); wake.on();
  const {createDestinations,parseDelivery}=await import('../src/destinations/index.mjs');
  const rows=new Map(), acks=new Set();
  const dest=createDestinations({store:{...store,get:id=>rows.get(id),paused:()=>false,deliveryAttemptIsCurrent:()=>true,
    transaction:fn=>store.inTransaction(fn),holdDelivery(){},quietDelivery(){},heldDeliveries:()=>[],retireHeld(){}},
    ackLedger:{key:(...p)=>JSON.stringify(p),has:k=>acks.has(k),record:k=>acks.add(k)},resumeBridgeHome:dir,now:()=>w.clock.now,
    wakeGate:{check:()=>({ok:true})},runResume:args=>wake.deliver(args),runnerClaims:true,
    resumeCommands:{claude:[process.execPath,'/opt/dalan/bin/dalan.mjs','resume-run','claude','{session_id}','{effect_id}','{prompt}']},
    inspectResumeSession:async({harness,sessionId,bridgeHome})=>({harness,sessionId,bridgeHome,state:'active',createdAt:T0-60_000})});
  const route=`resume:claude:${SESSION}`, d=await dest.for(parseDelivery(route));
  rows.set('req_r',{request_id:'req_r',status:'finished',delivery_mode:route,thread_id:null,created_at:new Date(w.clock.now+1).toISOString(),
    environment_id:null,target_worker:'w',report:{outcome:'completed',summary:'done'},parent_generation:await d.capture(parseDelivery(route))});
  finished('req_r','n_req_r'); w.clock.now+=1000;
  const item={id:'n_req_r',request_id:'req_r',kind:'t3'};
  const send=()=>d.send(item,{started:{attempt_id:'x'}});
  const effect=()=>({...db.prepare("SELECT state,reason FROM w2_effects WHERE request_id='req_r'").get()});
  const attempts=()=>db.prepare('SELECT count(*) n FROM w2_attempts').get().n;
  return {send,effect,attempts,runner,w,db,transcript};
}

test('W2a-40: a pre-accept refusal is retried through the resume destination, counted, and a 4th attempt is refused', async t => {
  let moves=0;
  const h=await resumeHarness(t,({transcript})=>({before:{accept:()=>fs.appendFileSync(transcript,JSON.stringify({type:'user',uuid:`typed-${moves++}`})+'\n')}}));
  const first=await h.send();
  assert.equal(first.state,'pending'); assert.equal(first.reason,'delivery rejected before accept; retry scheduled');
  assert.equal(h.effect().state,'reserved'); assert.equal(h.attempts(),1);
  assert.equal((await h.send()).reason,'delivery retry backoff','no send before the bounded backoff has passed');
  assert.equal(h.attempts(),1);
  h.w.clock.now+=60_000;
  assert.equal((await h.send()).state,'pending'); assert.equal(h.attempts(),2,'the second send is a counted attempt');
  h.w.clock.now+=60_000;
  const last=await h.send();
  assert.equal(last.state,'suppressed'); assert.equal(last.reason,'inbox_only:retry_attempts_exhausted');
  assert.equal(h.attempts(),3);
  assert.equal(h.effect().state,'rejected_before_accept');
  h.w.clock.now+=60_000;
  const fourth=await h.send();
  assert.notEqual(fourth.state,'delivered'); assert.equal(h.attempts(),3,'a 4th attempt is refused');
  assert.equal(h.runner.calls.ownerTurns,0);
});

test('W2a-40: an unknown acceptance is never retried', async t => {
  const h=await resumeHarness(t,{owner:'uncertain'});
  const first=await h.send();
  assert.equal(first.state,'uncertain'); assert.equal(h.effect().state,'uncertain');
  h.w.clock.now+=600_000;
  const again=await h.send();
  assert.equal(again.state,'uncertain'); assert.equal(h.runner.calls.ownerTurns,1,'no second turn'); assert.equal(h.attempts(),1);
});

// v3:374 (W2a-50, audit ruling): one declared verification-overlap window (max 15 minutes) for a re-pair, never after a revocation.
test('W2a-50: re-pairing keeps the old receipt key valid for the 15 minute overlap; de-pair and a lost machine get none', async t => {
  const {wake,db,w,store}=bridge(t);
  const payload=Buffer.from('a receipt payload');
  const accepts=(old,at=w.clock.now)=>store.inTransaction(()=>verifyReceiptSignature(db,{installationId:old.installation.installationId,
    incarnation:old.installation.incarnation,kid:old.installation.kid,payload,
    signature:sign(null,payload,createPrivateKey(old.keys.privateKeyPem)).toString('base64url'),now:at}));
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  const first={installation:{...w.installation},keys:w.keys};
  assert.equal(accepts(first).ok,true,'the first key verifies');
  w.clock.now+=1000;
  const repaired=await wake.pair({isolation:'isolated-account'});
  assert.equal(repaired.ok,true);
  assert.equal(w.installation.installationId,first.installation.installationId,'the same installation');
  assert.equal(w.installation.incarnation,first.installation.incarnation,'a re-pair does not fence the predecessor');
  assert.notEqual(w.installation.kid,first.installation.kid);
  const second={installation:{...w.installation},keys:w.keys};
  assert.equal(accepts(second).ok,true,'the new key verifies at once');
  assert.equal(accepts(first).ok,true,'the old key still verifies inside the overlap');
  assert.equal(accepts(first,w.clock.now+KEY_OVERLAP_MS-1).ok,true);
  assert.equal(accepts(first,w.clock.now+KEY_OVERLAP_MS).reason,'receipt_key_retired','and stops at the end of it');
  assert.equal(accepts(second,w.clock.now+KEY_OVERLAP_MS).ok,true);
  // De-pair: the old key is refused at once, overlap or not.
  assert.equal(wake.depair().ok,true);
  assert.equal(accepts(first).reason,'installation_revoked');
  assert.equal(accepts(second).reason,'installation_revoked');
  // A lost machine is a de-pair then a fresh pair: the earlier installation's keys never come back.
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.notEqual(w.installation.installationId,second.installation.installationId);
  assert.equal(accepts(first).reason,'installation_revoked');
  assert.equal(accepts(second).reason,'installation_revoked');
});

// v3:434: a continuation only for an explicitly enabled exact requester binding. A job submitted before the first `wake on`
// was never enabled, so it stays in the inbox and creates no binding; the session's next job, after on, is woken.
test('a job submitted before the first wake on stays in the inbox; one submitted after it wakes the session', async t => {
  const {wake,runner,db,store,dir,w,finished}=bridge(t);
  const {createDestinations,parseDelivery}=await import('../src/destinations/index.mjs');
  const rows=new Map(), acks=new Set();
  const dest=createDestinations({store:{...store,get:id=>rows.get(id),paused:()=>false,deliveryAttemptIsCurrent:()=>true,
    transaction:fn=>store.inTransaction(fn),holdDelivery(){},quietDelivery(){},heldDeliveries:()=>[],retireHeld(){}},
    ackLedger:{key:(...p)=>JSON.stringify(p),has:k=>acks.has(k),record:k=>acks.add(k)},resumeBridgeHome:dir,now:()=>w.clock.now,
    wakeGate:{check:()=>({ok:true})},runResume:args=>wake.deliver(args),runnerClaims:true,
    resumeCommands:{claude:[process.execPath,'/opt/dalan/bin/dalan.mjs','resume-run','claude','{session_id}','{effect_id}','{prompt}']},
    inspectResumeSession:async({harness,sessionId,bridgeHome})=>({harness,sessionId,bridgeHome,state:'active',createdAt:T0-60_000})});
  const route=`resume:claude:${SESSION}`;
  const job=async(requestId,createdAt)=>{
    const d=await dest.for(parseDelivery(route));
    rows.set(requestId,{request_id:requestId,status:'finished',delivery_mode:route,thread_id:null,created_at:new Date(createdAt).toISOString(),
      environment_id:null,target_worker:'w',report:{outcome:'completed',summary:'done'},parent_generation:await d.capture(parseDelivery(route))});
    finished(requestId,`n_${requestId}`);
    return {d,item:{id:`n_${requestId}`,request_id:requestId,kind:'t3'}};
  };
  const early=await job('req_early',w.clock.now);
  w.clock.now+=1000;
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); wake.on();
  const out=await early.d.send(early.item,{started:{attempt_id:'x'}});
  assert.equal(out.reason,'inbox_only:binding_disabled'); assert.equal(runner.calls.ownerTurns,0);
  assert.equal(db.prepare('SELECT count(*) n FROM w2_bindings WHERE route=?').get(route).n,0,'no binding created');
  w.clock.now+=1000;
  const later=await job('req_later',w.clock.now);
  assert.equal((await later.d.send(later.item,{started:{attempt_id:'x'}})).state,'delivered');
  assert.equal(runner.calls.ownerTurns,1);
});

test('the fetch watch reads the same switch that wake on writes (OWNER_SWITCH_ROUTE is MASTER_ROUTE)', async () => {
  const {OWNER_SWITCH_ROUTE}=await import('../src/w2-host-receipt.mjs');
  const {MASTER_ROUTE}=await import('../src/w2-wake-service.mjs');
  assert.equal(OWNER_SWITCH_ROUTE,MASTER_ROUTE);
});

test('a missed fetch from a turn started before wake off then on records its reason but does not hold again', async t => {
  const {wake,deliver,db,store,w}=bridge(t);
  const {sweepResumeFetch,RESUME_FETCH_WINDOW_MS}=await import('../src/w2-host-receipt.mjs');
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); wake.on();
  assert.equal((await deliver('req1','n1')).state,'delivered');
  w.clock.now+=1000; wake.off(); w.clock.now+=1000; wake.on();
  w.clock.now+=RESUME_FETCH_WINDOW_MS;
  assert.equal(store.inTransaction(()=>sweepResumeFetch(db,{now:w.clock.now})),1);
  assert.equal(db.prepare('SELECT reason FROM w2_effects WHERE request_id=?').get('req1').reason,'resume_no_fetch');
  assert.equal(wake.status().installation.qualified,true,'the owner switched wake on after that turn started');
});
