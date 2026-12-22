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
import {randomBytes} from 'node:crypto';
import {KEY_OVERLAP_MS,authMessage,authenticateInstallation,generateReceiptKeyPair,migrateW2Installation,receiptKeyId,rotateMessage,rotateReceiptKey,verifyInstallation,verifyReceiptSignature} from '../src/w2-installation.mjs';

// M-043: `wake pair` always fences with a new incarnation; the 15-minute overlap comes only from the separate key rotation,
// which the current key must sign. This rotates the fake runner's key that way and returns the reply.
function rotateRunnerKey({store,db,w}) {
  const next=generateReceiptKeyPair(), nonce=randomBytes(32).toString('base64url');
  const {installationId,incarnation,kid}=w.installation;
  const signature=sign(null,rotateMessage({nonce,installationId,incarnation,kid,newKid:receiptKeyId(next.publicKeyPem)}),createPrivateKey(w.keys.privateKeyPem)).toString('base64url');
  const reply=store.inTransaction(()=>rotateReceiptKey(db,{installationId,incarnation,kid,nonce,signature,receiptPublicKeyPem:next.publicKeyPem,now:w.clock.now}));
  if(reply.ok){ w.keys=next; w.installation={...w.installation,kid:reply.kid}; }
  return reply;
}
import {migrateW2OwnerPolicy} from '../src/w2-owner-policy.mjs';
import {CLARIFY_ROUTE,MASTER_ROUTE,WAKE_ROUTE_RECORDS,createW2Wake,isSessionBinding,productionRouteFingerprint,sessionFingerprint} from '../src/w2-wake-service.mjs';
import {routeDecision} from '../qualification/route-decision.mjs';
import {loadRouteRecords} from '../qualification/route-records.mjs';
import {writeRouteRecords} from '../src/test-support/route-records-fixture.mjs';
import {pathToFileURL} from 'node:url';
import {fakeRunner,fakeSupervisorEdition,fakeSupervisorProof} from './w2-fake-runner.mjs';
import {W24_CURRENT,W24_PARTS,ROUTE_CERT_MAX_MS,migrateW2RouteQualification,recordW24Receipt,w24Receipt} from '../src/w2-route-qualification.mjs';
import {continuationPartsLive,createWakeGate} from '../src/wake.mjs';

const T0=Date.UTC(2026,11,15,3,0,0);
const SESSION='11111111-2222-4333-8444-555555555555';
const OTHER_SESSION='66666666-7777-4888-9999-000000000000';

// Tests pass the release switch explicitly: true (default here), false for the refusal, null for the shipped default (now on).
// The settings-file check is stubbed to pass here (src/w2-resume-permissions.mjs has its own tests); `resume` overrides it.
// `w24` records a W2.4 pass for every part (v3:60), as the operator does once a W2.4 run passes; false leaves none recorded.
const recordW24=(db,parts=W24_PARTS,over={})=>{
  const row=db.prepare("SELECT 1 FROM sqlite_master WHERE name='w2_installations'").get()?db.prepare("SELECT * FROM w2_installations WHERE state='active'").get():null;
  const installation=row?{installationId:row.installation_id,incarnation:row.incarnation,isolation:row.isolation}:null;
  for(const route of installation?(over.onlyMaster?[MASTER_ROUTE]:[MASTER_ROUTE,CLARIFY_ROUTE]):[null]) {
    const scope=installation?{route,installation,fingerprint:sessionFingerprint(installation,fakeSupervisorEdition)}:undefined;
    for(const part of parts) recordW24Receipt(db,{part,evidenceRef:`fixture-w24-${installation?.installationId}-${installation?.incarnation}-${route}-${part}`,now:T0,scope,...over});
  }
};
function bridge(t,runnerOpts={},{autoContinuationEnabled=true,resume={},primeQualification=autoContinuationEnabled===true,w24=true,fixtureRouteDecision}={}) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  for(const m of [migrateW2OwnerPolicy,migrateW2Installation,migrateW2Effects,migrateW2HostReceipt]) m(db);
  db.exec('CREATE TABLE continuing_subagent_jobs(subagent_id TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE)');
  // The Store's owner-use facts that the host receipt reads (src/owner-use.mjs priorUse): only the columns it reads.
  db.exec('CREATE TABLE lifecycle_events(id INTEGER PRIMARY KEY, request_id TEXT, type TEXT, at TEXT, actor TEXT)'); migrateOwnerUseReceipts(db);
  db.exec('CREATE TABLE notifications(id TEXT PRIMARY KEY, request_id TEXT NOT NULL, created_at TEXT NOT NULL)');
  db.exec('CREATE TABLE assignments(request_id TEXT PRIMARY KEY, target_worker TEXT NOT NULL)');
  db.exec('CREATE TABLE claims(request_id TEXT PRIMARY KEY, claimant TEXT NOT NULL)'); // read for the claiming worker's write tools
  // The route-record decision is stubbed: it passes only while `w.decision` is set and only for the serving release it was set for.
  db.exec('CREATE TABLE artifacts(request_id TEXT NOT NULL, sealed INTEGER NOT NULL)');
  const w={clock:{now:T0},pushGuided:new Set(),publishGrants:new Set(),pushGrants:new Set(),writeTools:{},wallOffset:0,decision:null,hostOverride:{},releaseId:'fixture-release',decisionRelease:'fixture-release',fingerprint:{release:'fixture-release/harness',protocol:'fixture-v1',permission:'fixture-isolated'}};
  const wallClock=()=>w.clock.now+w.wallOffset;
  const authorityNow=()=>({status:'verified',L:w.clock.now,U:w.clock.now});
  const readyOf=(requestId,eventId)=>Date.parse(db.prepare('SELECT created_at FROM notifications WHERE id=? AND request_id=?').get(eventId,requestId)?.created_at);
  const store={db,nowMs:()=>w.clock.now,inTransaction(fn){ if(db.isTransaction) return fn(); db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } },
    settlement:{readClock:authorityNow},w2Effects:createW2Effects({db,clock:()=>w.clock.now,wallClock,rootOf:id=>id,readyOf}),
    // The Store's Amendment 6 grant reads (src/store.mjs): a job in `w.pushGuided` was given push guidance; `w.writeTools` maps a worker to its write tools.
    workerPushGuided:id=>w.pushGuided.has(id),outsideEffectTools:c=>w.writeTools[c.worker]??[],
    publicationAuthority:id=>w.publishGrants.has(id)?{publish_grant:{ fixture:true }}:null,
    workerPushAuthority:id=>w.pushGrants.has(id)?{worker_push_grant:{ fixture:true }}:null};
  const dir=fs.mkdtempSync(path.join(os.homedir(),'.tmp','w2svc-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const transcript=path.join(dir,'s.jsonl');
  const otherTranscript=path.join(dir,'other.jsonl');
  for(const [file,sessionId] of [[transcript,SESSION],[otherTranscript,OTHER_SESSION]])
    fs.writeFileSync(file,JSON.stringify({type:'assistant',sessionId,uuid:'last-1'})+'\n');
  const hooks=typeof runnerOpts==='function'?runnerOpts({transcript,w}):runnerOpts;
  const runner=fakeRunner(w,hooks);
  const talk=(command,args,...rest)=>{
    if(args[0]==='start') hooks.beforeStart?.();
    return runner.talk(command,args,...rest);
  };
  const wake=createW2Wake({store,clock:wallClock,talk,bridgeUid:1000,runnerFile:'/x',resumeCli:'/y',stateDir:dir,
    observeRouteFingerprint:()=>w.fingerprint,servingReleaseId:()=>w.releaseId,
    observeSessionFingerprint:inst=>({...sessionFingerprint(inst,fakeSupervisorEdition),...w.hostOverride}),
    observeSupervisor:fakeSupervisorProof(sessionFingerprint),
    routeDecide:fixtureRouteDecision??(({serving_release_id,paired_route})=>w.decision&&serving_release_id===w.decisionRelease&&paired_route==='chatgpt-dots'
      ?{qualified:true,reasons:[],receipt_refs:w.decision}:{qualified:false,reasons:['fixture: no passing receipts'],receipt_refs:[]}),
    ...(autoContinuationEnabled===null?{}:{autoContinuationEnabled}),
    resumeConfigs:()=>[{configDir:'/owner/.claude',home:'/owner',configExplicit:false}],checkResumeTools:()=>({ok:true,servers:['dalan']}),...resume,
    inspectSession:async id=>id===SESSION||id===OTHER_SESSION?{state:'active',record:{transcript_path:id===SESSION?transcript:otherTranscript,cwd:'/owner/proj',config_dir:'/owner/.claude',home:'/owner',config_explicit:false}}:{state:'unknown'}});
  const refs=n=>[{receipt_id:`fixture-r${n}`,scenario:'submit',work_id:`req_fixture_${n}`,attempt_id:`run_fixture_${n}`,evidence_ref:`fixture-ref-${n}`}];
  // These refs exist only in an isolated in-memory fixture. No real route is qualified by this test.
  const qualify=(n=1)=>{ w.decision=refs(n); };
  const pair=wake.pair;
  wake.pair=async options=>{
    const result=await pair(options);
    if(result.ok&&w24)recordW24(db);
    if(result.ok&&primeQualification) qualify();
    return result;
  };
  const finished=(requestId,eventId)=>{ db.prepare("INSERT OR IGNORE INTO assignments VALUES(?, 'dot')").run(requestId); return db.prepare('INSERT INTO notifications VALUES(?,?,?)').run(eventId,requestId,new Date(w.clock.now-1000).toISOString()); };
  const route=`resume:claude:${SESSION}`;
  // What the resume destination's claim does (src/destinations/resume.mjs): bind this session's route, reserve, then `sending`.
  const claimFor=(requestId,eventId,prompt,bindingRoute=route)=>ctx=>{
    store.w2Effects.bind({owner:'owner',kind:'continue',route:bindingRoute,enabled:true,maxUnitCost:1});
    const r=store.w2Effects.reserve({owner:'owner',requestId,eventId,kind:'continue',route:bindingRoute,caller:'receiver',
      bodyDigest:createHash('sha256').update(prompt).digest('hex'),cost:1,...ctx});
    if(r.state!=='reserved'||r.replayed) return {state:r.state,reason:r.reason};
    return store.w2Effects.markSending(r.effectKey)?{state:'sending',effectKey:r.effectKey}:{state:'refused',reason:'inbox_only:window_expired'};
  };
  const deliver=(requestId='req1',eventId='n1',kind='resume')=>{ finished(requestId,eventId);
    const prompt=`Dalan result for request ${requestId}.`;
    return wake.deliver({harness:'claude',sessionId:SESSION,prompt,effectId:JSON.stringify([requestId,eventId]),kind,route,revision:0,
      claim:claimFor(requestId,eventId,prompt),authorizeStart:()=>true}); };
  return {db,wake,runner,w,deliver,transcript,store,dir,finished,qualify,claimFor};
}

test('with no switch argument (the shipped default), wake on works once policy, installation and a qualified route are in place', async t => {
  const {wake}=bridge(t,{},{autoContinuationEnabled:null,primeQualification:true});
  assert.equal(wake.policy({timeZone:'America/Chicago',quiet:[]}).ok,true);
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.on().ok,true);
  assert.equal(wake.live().ok,true);
});

test('a fresh owner has wake off until wake on is called', async t => {
  const {wake,db}=bridge(t,{},{autoContinuationEnabled:null,primeQualification:true});
  assert.equal(db.prepare("SELECT count(*) n FROM w2_bindings WHERE kind='continue' AND enabled=1").get().n,0,'no enabled binding');
  assert.equal(wake.live().ok,false,'not live before wake on');
  assert.equal(wake.policy({timeZone:'America/Chicago',quiet:[]}).ok,true);
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.live().ok,false,'policy and pairing alone do not turn wake on');
  assert.equal(wake.on().ok,true);
  assert.equal(wake.live().ok,true);
});

test('with the release switch passed off, wake on, live, deliver and the claim all refuse; nothing is bound or reserved', async t => {
  const {wake,db,deliver,store}=bridge(t,{},{autoContinuationEnabled:false});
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

test('unverified original conversation cannot reserve a native turn',async t=>{
  const {wake,db,runner,deliver,transcript}=bridge(t);
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.on().ok,true);
  fs.writeFileSync(transcript,JSON.stringify({type:'assistant',sessionId:OTHER_SESSION,uuid:'last-1'})+'\n');
  assert.deepEqual(await deliver('req_closed_native','event_closed_native'),
    {state:'held',reason:'inbox_only:session_stop_unknown'});
  const mismatch=await wake.deliver({harness:'claude',sessionId:SESSION,route:`resume:claude:${OTHER_SESSION}`,
    effectId:JSON.stringify(['req_closed_native','event_closed_native']),prompt:'fixture',
    claim(){assert.fail('the wrong route must never reserve a turn');}});
  assert.deepEqual(mismatch,{state:'held',reason:'inbox_only:session_identity_unverified'});
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,0);
  assert.equal(runner.calls.ownerTurns,0);
});

test('a session wake needs no route record: wake on and the start work while the route-decision module is absent', async t => {
  const {wake,db,runner,deliver,w}=bridge(t,{},{primeQualification:false,resume:{routeDecide:undefined}});
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.on().ok,true,'dalan wake on does not read a route record');
  assert.equal((await deliver('req-session','event-session')).state,'delivered');
  assert.equal(runner.calls.ownerTurns,1);
  assert.equal(wake.status().qualification.master.meaning.includes('no route record'),true);
  assert.equal(db.prepare("SELECT count(*) n FROM w2_route_certificates WHERE paired_route='host-receipt'").get().n,3,'owner switch, clarify switch and the session binding');
  void w;
});

test('a session binding whose recorded host version differs from the current one is refused with the drift reason', async t => {
  const {wake,db,runner,deliver,w}=bridge(t,{},{primeQualification:false,resume:{routeDecide:undefined}});
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.on().ok,true);
  assert.equal((await deliver('req-before','event-before')).state,'delivered');
  w.hostOverride={release:'host-receipt:successor'};
  const held=await deliver('req-after','event-after');
  assert.equal(held.reason,'inbox_only:route_unqualified');
  assert.equal(held.detail,'release_drift');
  assert.equal(wake.live().detail,'release_drift');
  w.hostOverride={protocol:'w2-host-receipt-v99'};
  assert.equal((await deliver('req-proto','event-proto')).detail,'protocol_drift');
  assert.equal(runner.calls.ownerTurns,1);
  assert.equal(db.prepare("SELECT count(*) n FROM w2_route_certificates WHERE superseded_by IS NOT NULL").get().n,0,'drift is never re-certified');
});

test('a worker route (not a session binding) still needs its route record: held with route_unqualified when the module is absent', async t => {
  const {wake,runner,w}=bridge(t,{},{primeQualification:false,resume:{routeDecide:undefined}});
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.on().ok,true);
  assert.equal(isSessionBinding('t3:thread-1'),false);
  assert.equal(isSessionBinding('harness:t3-child'),false);
  assert.equal(isSessionBinding(`resume:claude:${SESSION}`),true);
  const claim=()=>({state:'refused',reason:'must not be claimed'});
  const held=await wake.deliver({harness:'claude',sessionId:SESSION,prompt:'p',effectId:JSON.stringify(['req-w','n-w']),kind:'resume',route:'t3:thread-1',revision:0,claim});
  assert.equal(held.reason,'inbox_only:route_unqualified');
  assert.equal(runner.calls.ownerTurns,0);
  void w;
});

test('switch off is still first with a matching route certificate', async t => {
  const {wake,deliver,qualify}=bridge(t,{},{autoContinuationEnabled:false});
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  qualify();
  assert.equal(wake.on().reason,'auto_continuation_not_enabled');
  assert.equal((await deliver('req-switch-off','event-switch-off')).reason,'inbox_only:auto_continuation_not_enabled');
});

test('route drift after inspection and before runner admission is fenced in the claim transaction', async t => {
  const {wake,deliver,runner,db}=bridge(t,({w})=>({beforeStart:()=>{
    w.hostOverride={permission:'successor-mode'};
  }}));
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.on().ok,true);
  const held=await deliver('req-claim-drift','event-claim-drift');
  assert.equal(held.state,'held');
  assert.match(held.reason,/route_unqualified/);
  assert.equal(runner.calls.ownerTurns,0);
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,0);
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

// M-171, Lead ruling B: a wake is protected when the job it continues has a grant with an outside effect (push guidance or a
// write tool, Amendment 6). A same-UID installation (v3:490, visibly unqualified) is refused at host accept for such a wake.
test('a same-UID installation resumes ordinary work but is refused at accept for a job with push guidance or a write tool', async t => {
  const {wake,runner,deliver,db,w}=bridge(t,{pairUid:1000});
  wake.policy({timeZone:'UTC'}); assert.equal((await wake.pair({isolation:'same-uid'})).ok,true); assert.equal(wake.on().ok,true);
  const plain=await deliver('plain','n1');
  assert.equal(plain.state,'delivered',JSON.stringify(plain)); assert.equal(runner.calls.ownerTurns,1);
  w.pushGuided.add('pushed');
  const pushed=await deliver('pushed','n2');
  assert.equal(pushed.state,'held',JSON.stringify(pushed)); assert.equal(runner.calls.ownerTurns,1);
  assert.equal(db.prepare("SELECT reason FROM w2_effects WHERE request_id='pushed'").get().reason,'preaccept_rejected:installation_unqualified');
  w.writeTools.dot=['repo_write'];
  const tooled=await deliver('tooled','n3');
  assert.equal(tooled.state,'held'); assert.equal(runner.calls.ownerTurns,1);
  assert.equal(db.prepare("SELECT reason FROM w2_effects WHERE request_id='tooled'").get().reason,'preaccept_rejected:installation_unqualified');
});

test('R-196 refuses a same-UID wake with only publish authority', async t => {
  const {wake,runner,deliver,db,w}=bridge(t,{pairUid:1000});
  wake.policy({timeZone:'UTC'}); assert.equal((await wake.pair({isolation:'same-uid'})).ok,true); assert.equal(wake.on().ok,true);
  w.publishGrants.add('publish-only');
  const offered=await deliver('publish-only','n1');
  assert.equal(offered.state,'held',JSON.stringify(offered));
  assert.equal(runner.calls.ownerTurns,0);
  assert.equal(db.prepare("SELECT reason FROM w2_effects WHERE request_id='publish-only'").get().reason,'preaccept_rejected:installation_unqualified');
});

test('an isolated-account installation resumes a job whose grant carries an outside effect', async t => {
  const {wake,runner,deliver,w}=bridge(t);
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); wake.on();
  w.pushGuided.add('pushed');
  assert.equal((await deliver('pushed','n1')).state,'delivered'); assert.equal(runner.calls.ownerTurns,1);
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

// v3 Amendment 5 falsifier (v3:64): presence_required with only the session hook as presence must refuse wake on and every start.
test('presence_required with only the session hook refuses wake on and live; nothing is bound', async t => {
  const {wake,db}=bridge(t);
  wake.policy({timeZone:'UTC',presenceRequired:true}); await wake.pair({isolation:'isolated-account'});
  assert.equal(wake.present().ok,true,'the hook row is recorded as session presence');
  const refused=wake.on();
  assert.equal(refused.ok,false); assert.equal(refused.reason,'presence_source_unqualified');
  assert.match(refused.fix,/dalan wake policy --no-presence-required/);
  assert.doesNotMatch(refused.fix,/without --presence-required/);
  assert.equal(wake.policy({presenceRequired:false}).ok,true,'the named flag exists and a sparse reseal accepts it');
  wake.policy({presenceRequired:true});
  assert.equal(db.prepare("SELECT count(*) n FROM w2_bindings WHERE kind='continue' AND enabled=1").get().n,0);
  assert.equal(wake.live().reason,'presence_source_unqualified');
});

test('presence_required sealed after wake on holds the start even with a fresh session-hook row', async t => {
  const {wake,runner,deliver,db}=bridge(t);
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); assert.equal(wake.on().ok,true);
  wake.policy({timeZone:'UTC',presenceRequired:true}); assert.equal(wake.present().ok,true);
  const out=await deliver();
  assert.equal(out.state,'held'); assert.equal(out.reason,'inbox_only:presence_source_unqualified'); assert.equal(runner.calls.ownerTurns,0);
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,0);
});

test('an exact session certificate that drifts after the reserve cannot be refreshed into permission to start',async t=>{
  const {wake,deliver,runner,db}=bridge(t,({w})=>({before:{accept:()=>{w.hostOverride={protocol:'fixture-next-protocol'};}}}));
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); wake.on();
  const out=await deliver();
  assert.equal(out.state,'held');
  assert.equal(runner.calls.ownerTurns,0);
  assert.equal(db.prepare("SELECT reason FROM w2_effects WHERE request_id='req1'").get().reason,'preaccept_rejected:route_unqualified');
});
test('presence_required sealed between the claim and the host accept is refused at accept', async t => {
  let wake;
  const made=bridge(t,()=>({before:{accept:()=>{ wake.policy({timeZone:'UTC',presenceRequired:true}); wake.present(); }}}));
  ({wake}=made);
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); wake.on();
  const out=await made.deliver();
  assert.equal(out.state,'held'); assert.equal(made.runner.calls.ownerTurns,0);
  assert.equal(made.db.prepare('SELECT reason FROM w2_effects').get().reason,'preaccept_rejected:presence_source_unqualified');
});

test('a corrupt quiet rule refuses wake on and live as policy_invalid', async t => {
  const {wake,db}=bridge(t);
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'});
  db.prepare("UPDATE w2_owner_policy SET quiet_json='not json'").run();
  assert.equal(wake.on().reason,'policy_invalid');
  assert.equal(db.prepare("SELECT count(*) n FROM w2_bindings WHERE kind='continue' AND enabled=1").get().n,0);
  db.prepare("UPDATE w2_owner_policy SET quiet_json='[]'").run(); assert.equal(wake.on().ok,true);
  db.prepare("UPDATE w2_owner_policy SET quiet_json='[{\"start\":\"25:00\",\"end\":\"01:00\"}]'").run();
  assert.equal(wake.live().reason,'policy_invalid'); assert.equal(wake.status().live,false);
});

test('a session someone resumed by hand between reservation and accept is not resumed again', async t => {
  const {wake,deliver,runner,db}=bridge(t,({transcript})=>({before:{accept:()=>
    fs.appendFileSync(transcript,JSON.stringify({type:'user',sessionId:SESSION,uuid:'typed-by-hand'})+'\n')}}));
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
    inspectResumeSession:async({harness,sessionId,bridgeHome})=>({harness,sessionId,bridgeHome,state:'active',createdAt:T0-60_000,sessionClass:'terminal',nativeFollower:false})});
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

// v3:490 (W2a-50, audit ruling): nothing authenticated by the retired key works after the re-pair time plus 15 minutes.
test('W2a-50: a credential minted with the old key during the overlap dies with the key, not 15 minutes later', async t => {
  const {wake,db,w,store}=bridge(t);
  const MIN=60_000;
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  const first={installation:{...w.installation},keys:w.keys};
  w.clock.now+=1000;
  assert.equal(rotateRunnerKey({store,db,w}).ok,true);
  const T=w.clock.now, id=first.installation.installationId, inc=first.installation.incarnation, kid=first.installation.kid;
  let n=0;
  const mint=(at,old=first)=>store.inTransaction(()=>{
    const nonce=`${'n'.repeat(30)}${String(++n).padStart(4,'0')}`;
    return authenticateInstallation(db,{installationId:id,incarnation:inc,kid:old.installation.kid,nonce,now:at,
      signature:sign(null,authMessage({nonce,installationId:id,incarnation:inc,kid:old.installation.kid}),createPrivateKey(old.keys.privateKeyPem)).toString('base64url')});
  });
  const verify=(credential,at)=>store.inTransaction(()=>verifyInstallation(db,{installationId:id,incarnation:inc,credential,now:at}));
  const early=mint(T+14*MIN);
  assert.equal(early.ok,true,'at T+14 min the old key is accepted');
  assert.equal(verify(early.credential,T+14*MIN).ok,true,'and the credential it minted works at once');
  assert.ok(early.expiresAt<=T+KEY_OVERLAP_MS,'the credential does not outlast the key that minted it');
  assert.equal(mint(T+16*MIN).reason,'receipt_key_retired','at T+16 min the old key is refused');
  assert.equal(verify(early.credential,T+16*MIN).ok,false,'and so is the credential minted at T+14');
  // De-pair refuses the old key and its credential at once, inside the overlap.
  assert.equal(rotateRunnerKey({store,db,w}).ok,true);
  const T2=w.clock.now;
  const live=mint(T2+MIN,{installation:{...first.installation,kid:w.installation.kid},keys:w.keys});
  assert.equal(live.ok,true);
  assert.equal(wake.depair().ok,true);
  assert.equal(verify(live.credential,T2+MIN).ok,false,'de-pair refuses the credential at once');
  assert.equal(mint(T2+MIN,first).ok,false,'and the old key');
});

// W2a-50 (audit rule: the old key never works past rotation + 15 min): a credential from before the kid column has no kid.
test('W2a-50: a credential with no recorded key dies with the key that was current when it was issued', async t => {
  const {wake,db,w,store}=bridge(t);
  const MIN=60_000;
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  const id=w.installation.installationId, inc=w.installation.incarnation, issued=w.clock.now;
  w.clock.now+=1000;
  assert.equal(rotateRunnerKey({store,db,w}).ok,true);
  const T=w.clock.now;
  db.prepare('INSERT INTO w2_installation_credentials(credential_hash,installation_id,incarnation,issued_at_ms,expires_at_ms,revoked_at_ms,kid) VALUES(?,?,?,?,?,NULL,NULL)')
    .run(createHash('sha256').update('pre-migration').digest('hex'),id,inc,issued,T+60*MIN);
  const verify=at=>store.inTransaction(()=>verifyInstallation(db,{installationId:id,incarnation:inc,credential:'pre-migration',now:at}));
  assert.equal(verify(T+14*MIN).ok,true,'inside the overlap it still works');
  assert.equal(verify(T+16*MIN).reason,'receipt_key_retired','at rotation + 16 min it is refused');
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
    inspectResumeSession:async({harness,sessionId,bridgeHome})=>({harness,sessionId,bridgeHome,state:'active',createdAt:T0-60_000,sessionClass:'terminal',nativeFollower:false})});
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
    inspectResumeSession:async({harness,sessionId,bridgeHome})=>({harness,sessionId,bridgeHome,state:'active',createdAt:T0-60_000,sessionClass:'terminal',nativeFollower:false})});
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
  const h=await resumeHarness(t,({transcript})=>({before:{accept:()=>fs.appendFileSync(transcript,JSON.stringify({type:'user',sessionId:SESSION,uuid:`typed-${moves++}`})+'\n')}}));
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
test('W2a-50: rotating keeps the old receipt key valid for the 15 minute overlap; re-pair, de-pair and a lost machine get none', async t => {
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
  assert.equal(rotateRunnerKey({store,db,w}).ok,true);
  assert.equal(w.installation.installationId,first.installation.installationId,'the same installation');
  assert.equal(w.installation.incarnation,first.installation.incarnation,'a rotation does not fence the predecessor');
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
  // A re-pair in the same isolation is a new incarnation with no overlap (M-043): the key it replaces stops at once.
  const third={installation:{...w.installation},keys:w.keys};
  assert.equal(accepts(third).ok,true);
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(w.installation.installationId,third.installation.installationId,'the same installation');
  assert.notEqual(w.installation.incarnation,third.installation.incarnation,'a re-pair fences the predecessor');
  assert.equal(accepts(third).reason,'incarnation_superseded');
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
    inspectResumeSession:async({harness,sessionId,bridgeHome})=>({harness,sessionId,bridgeHome,state:'active',createdAt:T0-60_000,sessionClass:'terminal',nativeFollower:false})});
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


test('a slept host accepts in its still-open ledger window and sweeps an unread watch at ten ledger minutes', async t => {
  const {wake,deliver,db,store,w}=bridge(t);
  const {sweepResumeFetch,RESUME_FETCH_WINDOW_MS}=await import('../src/w2-host-receipt.mjs');
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.on().ok,true);
  w.wallOffset=8*60*60*1000;
  assert.equal((await deliver()).state,'delivered');
  const watch=()=>db.prepare('SELECT started_ms,deadline_ms,missed_ms FROM w2_resume_fetch_watch').get();
  assert.equal(watch().started_ms,T0);
  assert.equal(watch().deadline_ms,T0+RESUME_FETCH_WINDOW_MS);
  const sweep=()=>store.inTransaction(()=>sweepResumeFetch(db,{now:store.nowMs()}));
  w.clock.now+=RESUME_FETCH_WINDOW_MS-1;
  assert.equal(sweep(),0);
  w.clock.now+=1;
  assert.equal(sweep(),1);
  assert.equal(watch().missed_ms,w.clock.now);
  assert.match(wake.status().installation.qualification,/resume_no_fetch/);
});

test('wake status and reservation agree on the 24-hour cap after wall time jumps', async t => {
  const {wake,deliver,db,w}=bridge(t);
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.on().ok,true);
  for(let i=0;i<4;i++) assert.equal((await deliver(`cap-${i}`,`ev-${i}`)).state,'delivered');
  db.prepare("UPDATE w2_effects SET reserved_ms=? WHERE action_kind='continue'").run(T0-20*60*60*1000);
  w.wallOffset=8*60*60*1000;
  const binding=wake.status().ledger.continue.bindings.find(b=>b.route.startsWith('resume:'));
  assert.equal(binding.remaining_24h,0);
  assert.equal((await deliver('cap-over','ev-over')).reason,'inbox_only:budget_exhausted:binding');
});

test('reservation quiet hours follow wall time in both directions after suspend', async t => {
  for(const [quiet,expected] of [['03:00','delivered'],['11:00','held']]) {
    const {wake,deliver,db,w}=bridge(t);
    w.wallOffset=8*60*60*1000;
    wake.policy({timeZone:'UTC',quiet:[{start:quiet,end:quiet==='03:00'?'04:00':'12:00'}]});
    assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
    assert.equal(wake.on().ok,true);
    assert.equal((await deliver()).state,expected);
    if(expected==='held') assert.equal(db.prepare("SELECT reason FROM w2_effects WHERE action_kind='continue'").get().reason,'inbox_only:quiet_hours');
  }
});

test('depair fences reserved ledger rows with ledger time and revokes the installation with wall time', async t => {
  const {wake,deliver,db,w}=bridge(t);
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.on().ok,true);
  assert.equal((await deliver()).state,'delivered');
  // Stand in for a second effect that has reserved but not entered sending.
  db.prepare("UPDATE w2_effects SET state='reserved' WHERE request_id='req1'").run();
  w.wallOffset=8*60*60*1000;
  assert.equal(wake.depair().ok,true);
  const row=db.prepare("SELECT state,updated_ms FROM w2_effects WHERE request_id='req1'").get();
  assert.deepEqual({...row},{state:'held',updated_ms:T0});
  assert.equal(db.prepare('SELECT revoked_at_ms FROM w2_installations').get().revoked_at_ms,T0+w.wallOffset);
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

test('W2b-48: a worker route is qualified per target worker, from the pinned route-record mapping', async t => {
  assert.deepEqual(WAKE_ROUTE_RECORDS.dot,{route_id:'t3-child-worker-a',paired_route:'chatgpt-dots'});
  assert.deepEqual(WAKE_ROUTE_RECORDS.muse,{route_id:'t3-child-worker-b',paired_route:'muse-hosted'});
  assert.equal(WAKE_ROUTE_RECORDS.other,undefined);
  const {wake,db,runner,qualify,w}=bridge(t,{},{primeQualification:false});
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  qualify();
  assert.equal(wake.on().ok,true);
  const send=(worker,id)=>{ db.prepare('INSERT INTO assignments VALUES(?,?)').run(`req-${id}`,worker); db.prepare('INSERT INTO notifications VALUES(?,?,?)').run(`n-${id}`,`req-${id}`,new Date(w.clock.now-1000).toISOString());
    return wake.deliver({harness:'claude',sessionId:SESSION,prompt:'p',effectId:JSON.stringify([`req-${id}`,`n-${id}`]),kind:'resume',route:'t3:thread-1',revision:0,claim:()=>({state:'refused',reason:'inbox_only:test_stop'})}); };
  // The stub passes only the 'dot' pairing: a job for 'muse' or another worker never borrows it.
  for(const [worker,detail] of [['muse','no_certificate'],['elsewhere','no_route_record']]) {
    const held=await send(worker,worker);
    assert.equal(held.reason,'inbox_only:route_unqualified');
    assert.equal(held.detail,detail);
  }
  assert.equal((await send('dot','dot')).reason,'inbox_only:test_stop','a qualified worker route reaches the claim');
  assert.equal(runner.calls.ownerTurns,0);
});

test('two different exact fixture route pairings reach their own signed wake receipt; one cannot borrow the other', async t => {
  const recordsDir=fs.mkdtempSync(path.join(os.tmpdir(),'fixture-route-records-'));
  t.after(()=>fs.rmSync(recordsDir,{recursive:true,force:true}));
  const recordsFor=partners=>loadRouteRecords(pathToFileURL(writeRouteRecords(path.join(recordsDir,partners.join('-')),
    {callers:partners,requesters:partners})+'/'));
  const dot='t3-child-worker-a', muse='t3-child-worker-b';
  let records=recordsFor([dot]);
  const decision=input=>routeDecision({...input,records});
  const {wake,db,runner,w,store,claimFor}=bridge(t,{},{fixtureRouteDecision:decision,primeQualification:false});
  w.releaseId='a'.repeat(64); w.fingerprint={...w.fingerprint,release:w.releaseId};
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.on().ok,true);
  const send=(worker,requestId,session,route)=>{
    const eventId='event-'+requestId, prompt='fixture '+requestId;
    db.prepare('INSERT OR IGNORE INTO assignments VALUES(?,?)').run(requestId,worker);
    db.prepare('INSERT OR IGNORE INTO notifications VALUES(?,?,?)').run(eventId,requestId,new Date(w.clock.now-1000).toISOString());
    return wake.deliver({harness:'claude',sessionId:session,prompt,effectId:JSON.stringify([requestId,eventId]),route,
      claim:claimFor(requestId,eventId,prompt,route),authorizeStart:()=>true});
  };
  const a='t3:fixture-thread-a', b='t3:fixture-thread-b';
  { const out=await send('dot','req-host-a',SESSION,a); assert.equal(out.state,'delivered',JSON.stringify(out)); }
  assert.equal((await send('muse','req-host-b',OTHER_SESSION,b)).reason,'inbox_only:route_unqualified');
  assert.equal(store.w2Effects.jobAccounting('owner','req-host-b'),null,'no fictional debit without a reservation');
  records=recordsFor([dot,muse]);
  { const out=await send('muse','req-host-b',OTHER_SESSION,b); assert.equal(out.state,'delivered',JSON.stringify(out)); }
  assert.equal(runner.calls.ownerTurns,2,'exactly two in-process fixture turns');
  const rows=db.prepare(`SELECT e.request_id,b.route,e.session_id,e.state FROM w2_effects e
    JOIN w2_bindings b USING(binding_id) ORDER BY e.request_id`).all().map(x=>({...x}));
  assert.deepEqual(rows,[
    {request_id:'req-host-a',route:a,session_id:SESSION,state:'turn_started'},
    {request_id:'req-host-b',route:b,session_id:OTHER_SESSION,state:'turn_started'},
  ]);
  assert.equal(store.w2Effects.jobAccounting('owner','req-host-b').charged_cap.continue.reserved_cost_units,1);
});

test('W2b-48: the worker release id is the server\'s worker_release.release_id, passed as is; a changed id is release_drift', async t => {
  const first='a'.repeat(64), second='b'.repeat(64);
  const {wake,db,qualify,w}=bridge(t,{},{primeQualification:false});
  w.releaseId=first; w.decisionRelease=first; w.fingerprint={...w.fingerprint,release:first};
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  qualify();
  assert.equal(wake.on().ok,true);
  const send=id=>{ db.prepare('INSERT INTO assignments VALUES(?,?)').run(`req-${id}`,'dot'); db.prepare('INSERT INTO notifications VALUES(?,?,?)').run(`n-${id}`,`req-${id}`,new Date(w.clock.now-1000).toISOString());
    return wake.deliver({harness:'claude',sessionId:SESSION,prompt:'p',effectId:JSON.stringify([`req-${id}`,`n-${id}`]),kind:'resume',route:'t3:thread-1',revision:0,
      claim:()=>({state:'refused',reason:'inbox_only:test_stop'})}); };
  // The decision answers only for the id the server gave: the exact id reaches it, nothing is derived from the package version.
  assert.equal((await send('one')).reason,'inbox_only:test_stop');
  w.releaseId=second; w.fingerprint={...w.fingerprint,release:second};
  const drifted=await send('two');
  assert.equal(drifted.reason,'inbox_only:route_unqualified');
  assert.equal(drifted.detail,'release_drift');
});

test('W2b-48: the production fingerprint observer reads the given worker release id and the paired installation',()=>{
  const release='c'.repeat(64);
  const observe=productionRouteFingerprint(release);
  const inst={installationId:'inst-1',incarnation:1,isolation:'isolated-account'};
  const seen=observe(inst,'harness:claude');
  assert.equal(seen.release,release,'not recomputed');
  assert.match(seen.protocol,/^w2-host-receipt-v\d+$/);
  assert.match(seen.permission,/inst-1:1:active:isolated-account/);
  assert.notEqual(observe({...inst,incarnation:2}).permission,seen.permission,'a re-pair is a permission change');
  assert.notEqual(observe({...inst,isolation:'same-uid'}).permission,seen.permission);
  assert.equal(observe(null).permission,'unknown','no paired installation fails closed');
  assert.equal(sessionFingerprint(inst).release,'unknown');
  assert.equal(sessionFingerprint(inst,fakeSupervisorEdition).release,'host-receipt:inst-1:1/'+fakeSupervisorEdition);
});

// M-340, v3 Amendment 5 items 2 and 5 (v3:60, v3:63): the release switch may be on (v3:62), but each binding is refused until host
// receipt, installation and incarnation, and quiet hours are live for its route and a W2.4 pass is recorded for them.
const hostCerts=db=>db.prepare("SELECT count(*) n FROM w2_route_certificates WHERE paired_route='host-receipt'").get().n;
test('with no W2.4 pass recorded, wake on refuses with a typed reason, no start happens and no session certificate is issued', async t => {
  const {wake,db,store,deliver,runner}=bridge(t,{},{w24:false});
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  const on=wake.on();
  assert.deepEqual([on.ok,on.reason,on.detail],[false,'route_unqualified','w24_receipt_missing']);
  assert.match(on.fix,/W2\.4/);
  assert.equal(db.prepare("SELECT count(*) n FROM w2_bindings WHERE kind='continue' AND enabled=1").get().n,0,'wake on bound nothing');
  assert.equal(hostCerts(db),0,'no session certificate without a W2.4 receipt');
  assert.deepEqual([wake.live().ok,wake.status().qualification.master.detail],[false,'w24_receipt_missing'],'status names the missing W2.4 pass');
  // A switch turned on by any other path still starts nothing: deliver and the destination gate refuse this binding.
  store.w2Effects.bind({owner:'owner',kind:'continue',route:MASTER_ROUTE,enabled:true,maxUnitCost:1});
  const route=`resume:claude:${SESSION}`;
  const gate=createWakeGate({wakeOn:wake.isOn,parts:wake.parts}).check({delivery_mode:route});
  assert.equal(gate.ok,false); assert.match(gate.reason,/w24_receipt_missing/);
  assert.deepEqual(await deliver('req-w24','n-w24'),{state:'held',reason:'inbox_only:route_unqualified',detail:'w24_receipt_missing'});
  assert.equal(runner.calls.ownerTurns,0,'no automatic start');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,0,'nothing was reserved');
  // Two of the three parts recorded is still no pass.
  recordW24(db,['host_receipt','installation']);
  assert.equal(wake.on().detail,'w24_receipt_missing');
  assert.equal(hostCerts(db),0);
  recordW24(db,['quiet_hours']);
  assert.equal(wake.on().ok,true,'every part recorded: wake on proceeds');
  assert.equal(createWakeGate({wakeOn:wake.isOn,parts:wake.parts}).check({delivery_mode:route}).ok,true);
  assert.equal((await deliver('req-w24b','n-w24b')).state,'delivered');
  assert.equal(runner.calls.ownerTurns,1);
  const evidence=db.prepare("SELECT evidence_receipt_id e FROM w2_route_certificates WHERE paired_route='host-receipt' AND superseded_by IS NULL").all().map(r=>r.e);
  assert.ok(evidence.length>0&&evidence.every(e=>/;w24:[0-9a-f]{64}$/.test(e)),'each session certificate names the W2.4 pass it rests on');
});

test('a session certificate is not honoured once no W2.4 pass is recorded, as on a bridge whose certificates predate the rule', async t => {
  const {wake,db,deliver,runner}=bridge(t);
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'});
  assert.equal(wake.on().ok,true);
  assert.equal((await deliver('req-pre','n-pre')).state,'delivered');
  db.exec('DELETE FROM w2_w24_binding_receipts');
  assert.ok(hostCerts(db)>0,'the earlier certificates are still stored');
  assert.deepEqual(await deliver('req-pre2','n-pre2'),{state:'held',reason:'inbox_only:route_unqualified',detail:'w24_receipt_missing'});
  assert.equal(runner.calls.ownerTurns,1,'no second start');
  assert.equal(wake.live().ok,false);
});

// M-510 (v3:60, W2.4 P3 at v3:527): the owner records each W2.4 pass through the wake service (`dalan wake w24 record`), bound to
// the running release and host-receipt protocol. A pass recorded under another release or protocol does not count.
test('W2.4 passes recorded through the wake service open the gate, bind to the running versions and show in status', async t => {
  const {wake,db,deliver,runner}=bridge(t,{},{w24:false});
  wake.policy({timeZone:'UTC'}); assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  const route=`resume:claude:${SESSION}`;
  assert.deepEqual(wake.status().w24.parts.map(p=>[p.part,p.counts,p.reason]),W24_PARTS.map(part=>[part,false,'w24_receipt_missing']));
  const bad=wake.w24Record({part:'presence',evidenceRef:'run-1'});
  assert.deepEqual([bad.ok,bad.reason],[false,'w24_record_invalid'],'only the three W2.4 parts can be recorded');
  assert.equal(wake.w24Record({part:'host_receipt',evidenceRef:''}).ok,false,'a record names its run');
  for(const part of W24_PARTS) assert.equal(wake.w24Record({part,evidenceRef:`w24-run-${part}`}).ok,true);
  const status=wake.status().w24;
  assert.deepEqual([status.ok,status.release_version,status.protocol_version],[true,W24_CURRENT.release,W24_CURRENT.protocol]);
  assert.deepEqual(status.parts.map(p=>[p.part,p.evidence_ref,p.counts,p.release_version,p.protocol_version]),
    W24_PARTS.map(part=>[part,`w24-run-${part}`,true,W24_CURRENT.release,W24_CURRENT.protocol]));
  assert.equal(wake.on().ok,true,'every part recorded through the service: wake on proceeds');
  assert.deepEqual(continuationPartsLive(route,wake.parts),{ok:true});
  assert.equal((await deliver('req-w24r','n-w24r')).state,'delivered');
  // A pass recorded under another release, as after an upgrade, is stale: the binding refuses and names why.
  recordW24(db,['installation'],{evidenceRef:'old-run-master-only',release:'0.0.1-other',onlyMaster:true});
  assert.deepEqual(continuationPartsLive(route,wake.parts),{ok:false,reason:'host_receipt_not_live',detail:'w24_receipt_stale_release'});
  assert.equal(wake.parts.w24_receipt(route).reason,'w24_receipt_stale_release');
  assert.match(createWakeGate({wakeOn:wake.isOn,parts:wake.parts}).check({delivery_mode:route}).reason,/w24_receipt_stale_release/);
  assert.deepEqual(await deliver('req-w24s','n-w24s'),{state:'held',reason:'inbox_only:route_unqualified',detail:'w24_receipt_stale_release'});
  const stale=wake.on();
  assert.deepEqual([stale.ok,stale.detail],[false,'w24_receipt_stale_release']); assert.match(stale.fix,/dalan wake w24 record/);
  const row=wake.status().w24.parts.find(p=>p.part==='installation');
  assert.deepEqual([row.counts,row.reason,row.release_version],[false,'w24_receipt_stale_release','0.0.1-other']);
  // So is one recorded under another host-receipt protocol.
  recordW24(db,['installation'],{evidenceRef:'proto-run-master-only',protocol:'w2-host-receipt-v0',onlyMaster:true});
  assert.deepEqual(continuationPartsLive(route,wake.parts),{ok:false,reason:'host_receipt_not_live',detail:'w24_receipt_stale_protocol'});
  assert.equal(runner.calls.ownerTurns,1,'no start on a stale pass');
  // Recording the part again under the running versions restores the gate.
  assert.equal(wake.w24Record({part:'installation',evidenceRef:'new-run'}).ok,true);
  assert.deepEqual(continuationPartsLive(route,wake.parts),{ok:true});
});

test('a W2.4 row written before passes were version-bound migrates once and counts as stale', t => {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  db.exec(`CREATE TABLE w2_w24_receipts(part TEXT PRIMARY KEY CHECK(part IN ('host_receipt','installation','quiet_hours')),
    evidence_ref TEXT NOT NULL CHECK(length(evidence_ref) BETWEEN 1 AND 512), recorded_at_ms INTEGER NOT NULL)`);
  for(const part of W24_PARTS) db.prepare('INSERT INTO w2_w24_receipts VALUES (?,?,?)').run(part,`hand-${part}`,T0);
  migrateW2RouteQualification(db); migrateW2RouteQualification(db);
  const columns=db.prepare("SELECT name FROM pragma_table_info('w2_w24_receipts')").all().map(c=>c.name);
  assert.deepEqual(columns.filter(c=>c.endsWith('_version')),['release_version','protocol_version'],'each column added once');
  recordW24(db,['host_receipt','quiet_hours']);
  const row=db.prepare("SELECT release_version r,protocol_version p FROM w2_w24_receipts WHERE part='installation'").get();
  assert.deepEqual({...row},{r:'',p:''});
  assert.deepEqual(w24Receipt(db),{ok:false,reason:'w24_receipt_stale_release',stale:['installation']});
});

test('the per-binding gate names the first part that is not live for the route, and a missing or throwing part is not live', async t => {
  const live={ok:true}, all={host_receipt:()=>live,installation:()=>live,quiet_hours:()=>live,presence:()=>live,w24_receipt:()=>live};
  const route=`resume:claude:${SESSION}`;
  assert.deepEqual(continuationPartsLive(route,all),{ok:true});
  for(const [part,reason] of [['host_receipt','host_receipt_not_live'],['installation','installation_not_live'],['quiet_hours','quiet_hours_not_live'],['presence','presence_source_unqualified'],['w24_receipt','w24_receipt_missing']]) {
    assert.deepEqual(continuationPartsLive(route,{...all,[part]:()=>({ok:false,reason:'fixture'})}),{ok:false,reason,detail:'fixture'});
    assert.equal(continuationPartsLive(route,{...all,[part]:undefined}).reason,reason,`${part} with no reader`);
    assert.equal(continuationPartsLive(route,{...all,[part]:()=>{ throw new Error('boom'); }}).reason,reason,`${part} that throws`);
  }
  assert.equal(continuationPartsLive(route).ok,false,'no parts: nothing is live');
  assert.equal(continuationPartsLive(null,all).reason,'binding_unknown');
  // Against the Store: a quiet rule that no longer parses makes the binding's quiet hours not live, and the gate holds the start.
  const {wake,db}=bridge(t);
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); assert.equal(wake.on().ok,true);
  assert.deepEqual(continuationPartsLive(route,wake.parts),{ok:true});
  db.prepare("UPDATE w2_owner_policy SET quiet_json='not json'").run();
  assert.deepEqual(continuationPartsLive(route,wake.parts),{ok:false,reason:'quiet_hours_not_live',detail:'policy_invalid'});
  assert.match(createWakeGate({wakeOn:wake.isOn,parts:wake.parts}).check({delivery_mode:route}).reason,/quiet_hours_not_live:policy_invalid/);
  db.prepare("UPDATE w2_owner_policy SET quiet_json='[]'").run();
  // Presence required with only the session hook as its source is refused for the binding too (v3:60).
  wake.policy({timeZone:'UTC',presenceRequired:true});
  assert.deepEqual(continuationPartsLive(route,wake.parts),{ok:false,reason:'presence_source_unqualified',detail:'presence_source_unqualified'});
  wake.policy({timeZone:'UTC',presenceRequired:false}); // R-166: a reseal keeps omitted fields, so name the change.
  assert.deepEqual(continuationPartsLive(route,wake.parts),{ok:true});
  wake.depair();
  assert.equal(continuationPartsLive(route,wake.parts).ok,false,'no paired installation: not live');
});

// R-156 (v3:61, 64): the T3 start gate takes the same live parts as a resume wake, and depair takes the owner's switches off with it.
test('R-156 a T3 start is refused after depair, with a held installation, and with a route that drifted', async t => {
  const {wake,db,w,finished}=bridge(t);
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.on().ok,true);
  w.clock.now+=1000;
  const claim=(n)=>{ finished(`req-t3-${n}`,`n-t3-${n}`);
    return wake.claimThread({requestId:`req-t3-${n}`,eventId:`n-t3-${n}`,threadId:'thread-0001',kind:'t3',bodyDigest:createHash('sha256').update(`d${n}`).digest('hex'),submittedAt:new Date(w.clock.now).toISOString()}); };
  assert.equal(claim(1).state,'sending','live: the start is claimed');
  // The installation's host release drifted since wake on: not live for the route, so no turn starts.
  w.hostOverride={release:'host-receipt:successor'};
  const drifted=claim(2);
  assert.deepEqual([drifted.state,drifted.reason],['refused','inbox_only:route_unqualified']);
  w.hostOverride={};
  // A held installation refuses.
  db.prepare('INSERT INTO w2_installation_holds VALUES((SELECT installation_id FROM w2_installations),?,?,?)').run('fixture_hold','fixture-effect',w.clock.now);
  const held=claim(3);
  assert.deepEqual([held.state,held.reason],['refused','inbox_only:fixture_hold']);
  db.prepare('DELETE FROM w2_installation_holds').run();
  assert.equal(claim(4).state,'sending','cleared hold: live again');
  // De-pair: the master switch and the thread's own binding go off with the pairing.
  assert.equal(wake.depair().ok,true);
  assert.equal(db.prepare("SELECT count(*) n FROM w2_bindings WHERE kind='continue' AND enabled=1").get().n,0);
  const gone=claim(5);
  assert.deepEqual([gone.state,gone.reason],['refused','inbox_only:wake_off']);
});

// lb91-142: claimThread reads the same gate as deliver's claim: a blocker needs a qualified clarification route, and the job's
// target worker needs a route record. Both refuse before the thread route is bound or reserved.
test('lb91-142 a T3 start is refused for a blocker with an unqualified clarify route and for a worker with no route record', async t => {
  const {wake,db,w,finished}=bridge(t);
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.on({clarify:true}).ok,true);
  w.clock.now+=1000;
  const claim=(n,kind,worker)=>{ finished(`req-q-${n}`,`n-q-${n}`);
    if(worker) db.prepare('UPDATE assignments SET target_worker=? WHERE request_id=?').run(worker,`req-q-${n}`);
    return wake.claimThread({requestId:`req-q-${n}`,eventId:`n-q-${n}`,threadId:'thread-0001',kind,bodyDigest:createHash('sha256').update(`q${n}`).digest('hex'),submittedAt:new Date(w.clock.now).toISOString()}); };
  const boundRows=()=>db.prepare("SELECT count(*) n FROM w2_bindings WHERE route LIKE 't3:%'").get().n;
  // A job whose target worker has no route record.
  const stranger=claim(1,'t3','stranger');
  assert.deepEqual([stranger.state,stranger.reason,stranger.detail],['refused','inbox_only:route_unqualified','no_route_record']);
  assert.equal(boundRows(),0,'refused before binding the thread route');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,0,'and before reserving');
  // A blocker whose clarify certificate drifted from the host values it was issued under (an expired one with no drift renews).
  const cert=db.prepare('SELECT fingerprint_json FROM w2_route_certificates WHERE route=? AND superseded_by IS NULL').get(CLARIFY_ROUTE);
  assert.ok(cert,'the clarify switch holds a certificate');
  db.prepare('UPDATE w2_route_certificates SET fingerprint_json=? WHERE route=?').run(JSON.stringify({...JSON.parse(cert.fingerprint_json),permission:'older-mode'}),CLARIFY_ROUTE);
  const blocked=claim(2,'blocker');
  assert.deepEqual([blocked.state,blocked.reason],['refused','inbox_only:route_unqualified']);
  assert.equal(boundRows(),0,'a blocker refused at the clarify route binds nothing');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,0);
  // The same expired certificate does not touch a plain result, which needs only the master route.
  assert.equal(claim(3,'t3').state,'sending');
});

// R-160: markSending's refusal carries its own cause, so a retired window reads window_expired and not not_reserved.
test('R-160 startSending names why a start was refused: window_expired is not reported as not_reserved', async t => {
  const {wake,w,finished,store}=bridge(t);
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(wake.on().ok,true);
  w.clock.now+=1000;
  finished('req-sw','n-sw');
  const effects=store.w2Effects, route='t3:thread-0001';
  const r=store.inTransaction(()=>{
    effects.bind({owner:'owner',kind:'continue',route,enabled:true,maxUnitCost:1});
    return effects.reserve({owner:'owner',requestId:'req-sw',revision:0,eventId:'n-sw',kind:'continue',route,caller:'receiver',bodyDigest:createHash('sha256').update('x').digest('hex'),cost:1,fenced:true});
  });
  assert.equal(r.state,'reserved',JSON.stringify(r));
  w.clock.now+=60*60*1000;
  assert.deepEqual(effects.startSending(r.effectKey,{fence:r.fence}),{ok:false,reason:'window_expired'});
  assert.equal(effects.markSending(r.effectKey,{fence:r.fence}),false);
  assert.deepEqual(effects.startSending(r.effectKey,{fence:r.fence}),{ok:false,reason:'not_reserved'},'the row was retired by the first refusal');
});

test('F31: rotation and catalog drift between reservation and host acceptance keep the original turn unstarted',async t=>{
  let b, rotation;
  b=bridge(t,{before:{accept(){
    rotation=rotateRunnerKey(b);
    b.w.releaseId='different-fixture-catalog';
  }}});
  assert.equal(b.wake.policy({timeZone:'America/Chicago',quiet:[]}).ok,true);
  assert.equal((await b.wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(b.wake.on().ok,true);
  const attempt=await b.deliver('fixture-f31-old-result','fixture-f31-notice');
  assert.equal(rotation?.ok,true);
  assert.equal(attempt.state,'held');
  assert.match(attempt.reason,/route_catalog_changed/);
  assert.equal(b.runner.calls.ownerTurns,0);
  assert.equal(b.db.prepare('SELECT count(*) n FROM w2_host_acceptances').get().n,0);
  const next=await b.deliver('fixture-f31-next-result','fixture-f31-next-notice');
  assert.deepEqual(next,{state:'held',reason:'inbox_only:route_unqualified',detail:'release_drift'});
  assert.equal(b.runner.calls.ownerTurns,0);
});

test('F31: missing qualification at host acceptance cannot be reissued by a reserved attempt',async t=>{
  let b;
  b=bridge(t,{before:{accept(){b.db.prepare('DELETE FROM w2_route_certificates WHERE route=?').run(MASTER_ROUTE);}}});
  assert.equal(b.wake.policy({timeZone:'America/Chicago',quiet:[]}).ok,true);
  assert.equal((await b.wake.pair({isolation:'isolated-account'})).ok,true);
  assert.equal(b.wake.on().ok,true);
  const attempt=await b.deliver('fixture-f31-missing-cert','fixture-f31-missing-notice');
  assert.equal(attempt.state,'held');
  assert.match(attempt.reason,/route_unqualified/);
  assert.equal(b.runner.calls.ownerTurns,0);
  assert.equal(b.db.prepare('SELECT count(*) n FROM w2_route_certificates WHERE route=?').get(MASTER_ROUTE).n,0);
});

test('unknown supervisor support is not enabled, and stale, idle or busy readback reserves nothing',async t=>{
  await t.test('no installed reader',async t=>{
    const {wake,db}=bridge(t,{},{resume:{observeSupervisor:null}});
    wake.policy({timeZone:'UTC'});
    assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
    assert.equal(wake.on().reason,'supervisor_unqualified');
    assert.equal(db.prepare('SELECT count(*) n FROM w2_bindings WHERE enabled=1').get().n,0);
  });
  for(const [extra,reason] of [[{release:'another-edition'},'supervisor_unqualified'],
    [{requestNonce:'previous-observation'},'supervisor_unqualified'],[{incarnation:42},'supervisor_unqualified'],
    [{state:'idle'},'live_session_inbox_only'],[{state:'busy'},'live_session_inbox_only'],
    [{state:'ended',durable:false},'supervisor_state_unknown'],[{stopGeneration:'old-generation'},'session_moved_on']])
    await t.test(JSON.stringify(extra),async t=>{
      const {wake,db,runner,deliver}=bridge(t,{},{resume:{observeSupervisor:fakeSupervisorProof(sessionFingerprint,extra)}});
      wake.policy({timeZone:'UTC'});
      assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
      assert.equal(wake.on().ok,true);
      assert.deepEqual(await deliver('req-supervisor','n-supervisor'),{state:'held',reason:'inbox_only:'+reason});
      assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,0);
      assert.equal(runner.calls.ownerTurns,0);
    });
});

test('a route that expires after reserve cannot reach authenticated host acceptance',async t=>{
  const {wake,db,runner,deliver,w}=bridge(t,({w})=>({before:{accept:()=>{w.clock.now+=200;}}}));
  wake.policy({timeZone:'UTC'});
  assert.equal((await wake.pair({isolation:'isolated-account'})).ok,true);
  w.clock.now=T0+ROUTE_CERT_MAX_MS-100;
  assert.equal(wake.on().ok,true);
  const held=await deliver('req-route-expired','n-route-expired');
  assert.equal(held.state,'held');
  assert.equal(runner.calls.ownerTurns,0);
  assert.equal(db.prepare('SELECT count(*) n FROM w2_host_acceptances').get().n,0);
  const state=db.prepare("SELECT state FROM w2_effects WHERE request_id='req-route-expired'").get();
  assert.equal(state.state,'rejected_before_accept');
});

// P2-2 (build-plan slice 4): the queued wake carries only a reference, digest and size. Through the real resume
// destination, the wake service and the runner, a reference whose bytes changed after queueing, or whose authority was
// superseded before the start, is refused at the claim's start read: no host turn, no acceptance, the poisoned effect
// parked held, and an unrelated job still proceeds. The prompt the runner is handed is the reference only: it never
// carries the result summary.
test('start-time fetch through the wake service refuses a corrupted or superseded reference: no turn, poison parked, unrelated job proceeds', async t => {
  const rows=new Map(); let armed=null, capturedPrompt=null;
  const {wake,runner,db,store,dir,w,finished}=bridge(t,()=>({beforeStart:()=>{ if(armed){ const id=armed; armed=null; rows.get(id).revised_by='successor'; } }}));
  wake.policy({timeZone:'UTC'}); await wake.pair({isolation:'isolated-account'}); wake.on();
  const {createDestinations,parseDelivery}=await import('../src/destinations/index.mjs');
  const acks=new Set();
  const dest=createDestinations({store:{...store,get:id=>rows.get(id),paused:()=>false,deliveryAttemptIsCurrent:()=>true,
    transaction:fn=>store.inTransaction(fn),holdDelivery(){},quietDelivery(){},heldDeliveries:()=>[],retireHeld(){}},
    ackLedger:{key:(...p)=>JSON.stringify(p),has:k=>acks.has(k),record:k=>acks.add(k)},resumeBridgeHome:dir,now:()=>w.clock.now,
    wakeGate:{check:()=>({ok:true})},runResume:args=>{ capturedPrompt=args.prompt; return wake.deliver(args); },runnerClaims:true,
    // The stored reference bytes as read at start: exact for every job except the corrupted one.
    readWakeBytes:item=>Buffer.from(item.request_id==='req_corrupt'
      ? capturedPrompt.replace('result ready','result readX') : capturedPrompt),
    resumeCommands:{claude:[process.execPath,'/opt/dalan/bin/dalan.mjs','resume-run','claude','{session_id}','{effect_id}','{prompt}']},
    inspectResumeSession:async({harness,sessionId,bridgeHome})=>({harness,sessionId,bridgeHome,state:'active',createdAt:T0-60_000,sessionClass:'terminal',nativeFollower:false})});
  const route=`resume:claude:${SESSION}`;
  const job=async requestId=>{
    const d=await dest.for(parseDelivery(route));
    rows.set(requestId,{request_id:requestId,status:'finished',delivery_mode:route,thread_id:null,created_at:new Date(w.clock.now+1).toISOString(),
      environment_id:null,target_worker:'w',report:{outcome:'completed',summary:'POISON-OWNER-RETURN'},parent_generation:await d.capture(parseDelivery(route))});
    finished(requestId,`n_${requestId}`);
    return {d,item:{id:`n_${requestId}`,request_id:requestId,kind:'t3'}};
  };
  for(const [requestId,reason] of [['req_corrupt','inbox_only:reference_changed'],['req_superseded','inbox_only:superseded']]) {
    const {d,item}=await job(requestId);
    if(requestId==='req_superseded') armed=requestId; // authority changes after queueing, before the runner's claim
    const out=await d.send(item,{started:{attempt_id:'x'}});
    assert.deepEqual([out.state,out.reason],['suppressed',reason],requestId);
    assert.ok(!capturedPrompt.includes('POISON-OWNER-RETURN'),'the runner signal carries no owner return data');
    const row=db.prepare('SELECT state,reason FROM w2_effects WHERE request_id=?').get(requestId);
    assert.deepEqual([row.state,row.reason],['held',reason],'the poisoned effect is parked, not retried or started');
  }
  assert.equal(runner.calls.ownerTurns,0,'zero body reached a host turn');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_host_acceptances').get().n,0,'no acceptance was recorded');
  const good=await job('req_unrelated');
  assert.equal((await good.d.send(good.item,{started:{attempt_id:'x'}})).state,'delivered','an unrelated job proceeds past the parked poison');
  assert.equal(runner.calls.ownerTurns,1);
  assert.equal(db.prepare("SELECT count(*) n FROM w2_effects WHERE state='held'").get().n,2,'both poisoned effects stay parked');
});
