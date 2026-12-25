// The bridge's automatic continuation (v3 W2, Amendment 5 lifted): the owner's switch, pairing, policy and presence, and the
// one start path the resume destination calls. A finished result (or a worker's question, when the owner opted in) resumes the
// stopped Claude Code session once, through the paired installation, under the effect ledger's caps and the owner's quiet hours.
// Anything that is not proven live leaves the result in the inbox.
import {createHash,randomUUID} from 'node:crypto';
import {THREAD_WAIT_MS} from './requester-thread.mjs';
import {W2_OWNER,continuationCaps,t3RouteOf,w2EffectFence} from './w2-effects.mjs';
import {deliverContinuation,readStopGeneration,reconcileAfterRestart,readBack,runnerCommand,talkToRunner,markContinuationUsed,W2_HOST_RECEIPT_PROTOCOL_VERSION}
  from './w2-host-receipt.mjs';
import {AUTO_CONTINUATION_ENABLED,AUTO_CONTINUATION_REFUSAL,assertAutoContinuationEnabled} from './w2-auto-continuation.mjs';
import {ISOLATION,clearInstallationHold,depairInstallation,describeInstallation,installationHold,repairInstallation} from './w2-installation.mjs';
import {SERVER_UNKNOWN,checkResumeTools as checkResumeToolsInSettings} from './w2-resume-permissions.mjs';
import {canonicalTimeZone,currentOwnerPolicy,parseQuietIntervals,presenceSourceQualified,recordPresence,sealOwnerPolicy} from './w2-owner-policy.mjs';
import {SESSION_CERT_MEANING,SESSION_PAIRED_ROUTE,W24_RECEIPT_MISSING,decideRoute,describeRouteQualification,describeW24Receipts,isW24Refusal,migrateW2RouteQualification,qualifyRoute,qualifySessionRoute,recordW24Receipt,routeQualification,scopedW24Receipt} from './w2-route-qualification.mjs';

export const WAKE_HARNESS='claude';
/** The owner's switches are bindings too, so turning one off bumps its generation and fences every start not yet accepted. */
export const MASTER_ROUTE='harness:claude';
export const CLARIFY_ROUTE='harness:claude:clarify';
const sha=value=>createHash('sha256').update(value).digest('hex');
/** Which route record qualifies a wake route, by the job's target worker (the route-records owner's pinned mapping, audit ruling 12-15
 *  on Amendments 5 and 10). The records qualify the T3 child route (submit, end_turn, recover, clarification, restart_recovery) for that
 *  worker; they claim no activation. MASTER_ROUTE and CLARIFY_ROUTE map the same way. Any other worker has no record. */
export const WAKE_ROUTE_RECORDS=Object.freeze({
  'dot':Object.freeze({route_id:'t3-child-worker-a',paired_route:'chatgpt-dots'}),
  'muse':Object.freeze({route_id:'t3-child-worker-b',paired_route:'muse-hosted'}),
});
/** Which routes are a requester's own session wake and which are caller-by-worker routes (T3 child or worker). The owner's two
 *  switches and a per-session `resume:<harness>:<id>` route are session bindings: they take the host-receipt gate and never a route
 *  record. Every other route is a caller-by-worker route and needs its route-record decision (ruling 12-15). */
export const isSessionBinding=route=>route===MASTER_ROUTE||route===CLARIFY_ROUTE||(typeof route==='string'&&/^resume:[a-z0-9_-]+:.+/.test(route));
/** An installation ID proves a pairing, not the edition of the host runtime. */
export const sessionFingerprint=(inst,edition)=>({release:inst&&typeof edition==='string'&&edition&&edition!=='unknown'
  ?`host-receipt:${inst.installationId}:${inst.incarnation}/${edition}`:'unknown',
  protocol:`w2-host-receipt-v${W2_HOST_RECEIPT_PROTOCOL_VERSION}`,
  permission:inst?`installation:${inst.installationId}:${inst.incarnation}:active:${inst.isolation}`:'unknown'});
/** The worker route fingerprint. `servingReleaseId` is the bridge's worker release id, `metadata.release_id` of
 *  createWorkerInstructionRelease (src/worker-release-instructions.mjs), passed in as is and never recomputed here. */
export const productionRouteFingerprint=servingReleaseId=>inst=>({release:servingReleaseId,
  protocol:`w2-host-receipt-v${W2_HOST_RECEIPT_PROTOCOL_VERSION}`,
  permission:inst?`installation:${inst.installationId}:${inst.incarnation}:active:${inst.isolation}`:'unknown'});
/** The transcript's last item alone cannot tell if this session stopped or
 * is still working. Only a current enrolled supervisor on this edition can. */
export function supervisorDisposition(observed,{installation,sessionId,route,requestNonce,fingerprint,stopGeneration}={}) {
  if(!observed||!requestNonce||observed.requestNonce!==requestNonce||observed.route!==route||observed.sessionId!==sessionId||!installation||observed.installationId!==installation.installationId||
    observed.incarnation!==installation.incarnation||observed.kid!==installation.kid||!fingerprint?.release||
    fingerprint.release==='unknown'||observed.release!==fingerprint.release)
    return 'supervisor_unqualified';
  if(observed.state==='idle'||observed.state==='busy')return 'live_session_inbox_only';
  if(!['stopped','ended'].includes(observed.state)||observed.durable!==true)
    return 'supervisor_state_unknown';
  return stopGeneration&&observed.stopGeneration===stopGeneration?null:'session_moved_on';
}
/** v3:490 / R-196: classify the exact job from Store-owned grants and sealed artifacts.
 *  Same-UID hosts refuse protected or unclassifiable wakes; an ordinary wake still crosses every other gate. */
export function jobGrantCarriesOutsideEffect(store,requestId) {
  try {
    if(typeof store?.workerPushGuided!=='function'||typeof store?.outsideEffectTools!=='function'
      ||typeof store?.publicationAuthority!=='function'||typeof store?.workerPushAuthority!=='function') return true;
    const job=store.db.prepare('SELECT target_worker w FROM assignments WHERE request_id=?').get(requestId);
    if(!job) return true;
    if(store.workerPushGuided(requestId)) return true;
    const publication=store.publicationAuthority(requestId),push=store.workerPushAuthority(requestId);
    if(publication?.publish_grant!=null||push?.worker_push_grant!=null) return true;
    if(store.db.prepare('SELECT 1 FROM artifacts WHERE request_id=? AND sealed=1 LIMIT 1').get(requestId)) return true;
    const workers=new Set([job.w,store.db.prepare('SELECT claimant w FROM claims WHERE request_id=?').get(requestId)?.w]
      .filter(w=>typeof w==='string'));
    return [...workers].some(worker=>store.outsideEffectTools({worker,request_id:requestId}).length>0);
  } catch { return true; }
}
/** Ledger states in which an earlier attempt of an occurrence may already have reached its host. */
const STARTED_STATES=['sending','host_accepted','turn_started','used','uncertain'];
const typed=reason=>/^(inbox_only|suppressed):/.test(reason??'')?reason:`inbox_only:${reason??'refused'}`;
// Must equal the ledger's key derivation (src/w2-effects.mjs); reserve() refuses the start if it ever differs.
const effectKeyOf=(owner,requestId,revision,eventId,kind,generation)=>
  'eff_'+sha(JSON.stringify([owner,requestId,revision,eventId,kind,generation])).slice(0,32);

// `autoContinuationEnabled` is the release switch of src/w2-auto-continuation.mjs. Production passes nothing, so every
// start path refuses while it is false; only a test's scratch store passes true to drive the start path.
// `resumeConfigs()` lists the Claude Code configs the session records name; `checkResumeTools` reads their settings files.
/** The serving release id a service was given, read now: a string or a function returning one; anything else is 'unknown'. */
const servingReleaseOf=source=>{
  try { const value=typeof source==='function'?source():source; return typeof value==='string'&&value?value:'unknown'; }
  catch { return 'unknown'; }
};
export function createW2Wake({store,clock=Date.now,inspectSession,runnerFile,resumeCli,stateDir,talk=talkToRunner,
  bridgeUid=typeof process.getuid==='function'?process.getuid():null,autoContinuationEnabled=AUTO_CONTINUATION_ENABLED,
  resumeConfigs=()=>[],checkResumeTools=checkResumeToolsInSettings,routeDecide,servingReleaseId=null,observeSessionFingerprint=inst=>sessionFingerprint(inst),observeSupervisor=null,
  // The production observer for worker routes: the serving worker release id, the host receipt protocol, and the paired
  // installation's id, incarnation, state and isolation. No paired installation reads 'unknown' (fails closed).
  observeRouteFingerprint=(inst,route)=>productionRouteFingerprint(servingReleaseOf(servingReleaseId))(inst,route),
  protectedWake=requestId=>jobGrantCarriesOutsideEffect(store,requestId),checkHarnessAccount=()=>{},threadRoute=()=>null}) {
  // `servingReleaseId` is a string or a function returning it, read at each check: the server builds the worker release after this.
  const releaseId=()=>servingReleaseOf(servingReleaseId);
  const switchOn=autoContinuationEnabled===true;
  const db=store.db, tx=fn=>store.inTransaction(fn), effects=store.w2Effects;
  migrateW2RouteQualification(db);
  /** One wake route for one target worker: the route-record decision (cached as a certificate) must pass for that worker's record.
   *  Without a worker (the owner's switch, status) a route is qualified when any mapped worker is; deliver and the claim name the job's worker. */
  const qualification=(route,inst,describe=false,worker=null,readOnly=false)=>{
    // The current runner attests its pairing and turn, not its harness version or permission mode.
    // Do not manufacture a fingerprint or substitute wall time for the Store's one authority clock.
    let now, fingerprint, w24Fingerprint;
    const session=isSessionBinding(route);
    try {
      now=store.settlement?.readClock?.();
      fingerprint=inst?(session?observeSessionFingerprint:observeRouteFingerprint)(inst,route):null;
      w24Fingerprint=fingerprint;
      if(session&&fingerprint&&servingReleaseId!==null) {
        const catalog=releaseId();
        // A host-receipt certificate cannot qualify a different serving catalog.
        // Include the observed catalog in the existing release dimension, not in the pairing credential.
        fingerprint={...fingerprint,release:catalog==='unknown'||!fingerprint.release||fingerprint.release==='unknown'
          ?'unknown':'catalog-bound:'+sha(JSON.stringify([fingerprint.release,catalog]))};
      }
    }
    catch { now=null; fingerprint=null; }
    const clockFields=()=>({current_time_source:now?.status==='verified'?'settlement.clock':'wall_clock_unverified',
      clock_state:now?.status??'unavailable',...(now?.reason?{clock_reason:now.reason}:{})});
    if(session) {
      const input={route,installation:inst,fingerprint,w24Fingerprint,now,qualificationRoute:route===CLARIFY_ROUTE?CLARIFY_ROUTE:MASTER_ROUTE};
      if(!describe&&!readOnly) return qualifySessionRoute(db,input);
      const scoped={...input,paired_route:SESSION_PAIRED_ROUTE};
      if(!describe) return routeQualification(db,scoped,{readOnly:true});
      if(!readOnly) qualifySessionRoute(db,input);
      const status=describeRouteQualification(db,scoped,{readOnly:true});
      return {...status,...(status.meaning?{meaning:SESSION_CERT_MEANING}:{}),...clockFields()};
    }
    const one=name=>{
      const record=Object.hasOwn(WAKE_ROUTE_RECORDS,name)?WAKE_ROUTE_RECORDS[name]:null;
      if(!record) return {ok:false,reason:'route_unqualified',detail:'no_route_record'};
      // One certificate per wake route and worker: the pairing is the record's, so a worker never borrows another's.
      const input={route:`${route}@${name}`,record_route_id:record.route_id,installation:inst,paired_route:record.paired_route,
        serving_release_id:releaseId(),fingerprint,now};
      if(!describe) return readOnly?routeQualification(db,input):qualifyRoute(db,{...input,decide:routeDecide});
      const status=describeRouteQualification(db,input);
      return status.ok?status:{...status,decision:(({qualified,reasons})=>({qualified,reasons}))(decideRoute({route_id:record.route_id,paired_route:record.paired_route,serving_release_id:releaseId()},routeDecide))};
    };
    const names=worker===null?Object.keys(WAKE_ROUTE_RECORDS):[worker];
    const results=names.map(one);
    const result=results.find(r=>r.ok)??results[0];
    return describe?{...result,...clockFields()}:result;
  };
  const targetWorkerOf=requestId=>{ try { return db.prepare('SELECT target_worker FROM assignments WHERE request_id=?').get(requestId)?.target_worker??null; } catch { return null; } };
  const binding=route=>db.prepare("SELECT * FROM w2_bindings WHERE owner_ref=? AND kind='continue' AND route=?").get(W2_OWNER,route);
  const enabled=route=>binding(route)?.enabled===1;
  const installation=()=>{
    const row=db.prepare("SELECT * FROM w2_installations WHERE owner_ref=? AND harness=? AND state='active'").get(W2_OWNER,WAKE_HARNESS);
    if(!row) return null;
    const key=db.prepare(`SELECT kid FROM w2_installation_keys WHERE installation_id=? AND incarnation=? AND retired_at_ms IS NULL
      ORDER BY valid_from_ms DESC LIMIT 1`).get(row.installation_id,row.incarnation);
    return key?{installationId:row.installation_id,incarnation:row.incarnation,kid:key.kid,isolation:row.isolation}:null;
  };
  // A historical start counts only with current, already-issued qualification
  // for its exact session, against this owner's active, usable Claude installation.
  // Neither an owner status read nor a missing certificate can issue a certificate.
  function currentResumeTurnReadback() {
    try {
      const inst=installation();
      if(!inst||installationHold(db,inst.installationId)||!qualification(MASTER_ROUTE,inst,false,null,true).ok) return false;
      const receipts=db.prepare("SELECT DISTINCT b.route,e.session_id FROM w2_host_receipts r "
        +"JOIN w2_effects e ON e.effect_key=r.effect_key AND e.installation_id=r.installation_id AND e.incarnation=r.incarnation "
        +"JOIN w2_bindings b ON b.binding_id=e.binding_id AND b.owner_ref=e.owner_ref AND b.kind=e.action_kind "
        +"WHERE r.installation_id=? AND r.incarnation=? AND r.stage='turn_started' "
        +"AND e.owner_ref=? AND e.action_kind='continue' AND e.state IN ('turn_started','used') "
        +"AND b.route='resume:'||?||':'||e.session_id");
      for(const row of receipts.iterate(inst.installationId,inst.incarnation,W2_OWNER,WAKE_HARNESS))
        if(qualification(row.route,inst,false,null,true).ok) return true;
    } catch { /* Missing or unreadable evidence is notification only. */ }
    return false;
  }
  const command=isolation=>runnerCommand({isolation,runnerFile,stateDir,resumeCli});
  /** The owner's switch for a harness, read from the Store binding: the one copy admission, the wake gate and status read (v3:463). */
  const isOn=harness=>harness===WAKE_HARNESS&&enabled(MASTER_ROUTE);
  /** What continuationPartsLive (src/wake.mjs) reads for one binding's route (v3:60): each part answers {ok} or {ok:false,reason}. */
  const parts=Object.freeze({
    host_receipt:route=>{ const inst=installation(); return inst?qualification(route,inst):{ok:false,reason:'installation_missing'}; },
    installation:()=>{
      const inst=installation();
      if(!inst) return {ok:false,reason:'installation_missing'};
      const hold=installationHold(db,inst.installationId);
      return hold?{ok:false,reason:hold.reason}:{ok:true};
    },
    quiet_hours:()=>{
      const p=currentOwnerPolicy(db,W2_OWNER);
      if(!p||!canonicalTimeZone(p.timeZone)) return {ok:false,reason:'policy_missing'};
      return parseQuietIntervals(p.quiet)?{ok:true}:{ok:false,reason:'policy_invalid'};
    },
    presence:()=>{
      const p=currentOwnerPolicy(db,W2_OWNER);
      return p&&presenceSourceQualified(p)?{ok:true}:{ok:false,reason:p?'presence_source_unqualified':'policy_missing'};
    },
    w24_receipt:(route=MASTER_ROUTE)=>readW24(route),
  });

  /** Every part this needs, read without writing. `ok` is the single answer to "is automatic continuation live here". */
  function live({qualificationRequired=true,readOnly=false}={}) {
    if(!switchOn) return {ok:false,reason:AUTO_CONTINUATION_REFUSAL};
    const policy=currentOwnerPolicy(db,W2_OWNER);
    if(!policy||!canonicalTimeZone(policy.timeZone)) return {ok:false,reason:'policy_missing'};
    if(!parseQuietIntervals(policy.quiet)) return {ok:false,reason:'policy_invalid'};
    if(!presenceSourceQualified(policy)) return {ok:false,reason:'presence_source_unqualified'};
    const inst=installation();
    if(!inst) return {ok:false,reason:'installation_missing'};
    if(!enabled(MASTER_ROUTE)) return {ok:false,reason:'wake_off'};
    if(qualificationRequired) {
      const qualified=qualification(MASTER_ROUTE,inst,false,null,readOnly);
      if(!qualified.ok) return qualified;
    }
    return {ok:true,installation:inst,policy};
  }

  /** Pair (or re-pair) the installation: the runner makes its own key in its own account and sends only the public half. */
  async function pair({isolation}) {
    if(!Object.values(ISOLATION).includes(isolation)) throw new Error('isolation must be isolated-account or same-uid');
    let result=null;
    const {final}=await talk(command(isolation),['pair','--harness',WAKE_HARNESS,'--isolation',isolation],message=>{
      if(message.op!=='pair_request'||result) return {op:'refused',reason:'unexpected_message'};
      if(isolation===ISOLATION.isolated&&(!Number.isSafeInteger(message.os_uid)||message.os_uid===bridgeUid))
        return {op:'refused',reason:(result={ok:false,reason:'isolation_not_a_separate_account'}).reason};
      try {
        result=tx(()=>repairInstallation(db,{owner:W2_OWNER,harness:WAKE_HARNESS,receiptPublicKeyPem:message.receipt_public_key_pem,
          isolation,osUid:message.os_uid,now:clock(),fence:(d,args)=>w2EffectFence(d,{...args,now:store.nowMs()})}));
      } catch(error) { result={ok:false,reason:error.code??error.message}; }
      return result.ok?{op:'paired',installation_id:result.installationId,incarnation:result.incarnation,kid:result.kid}
        :{op:'refused',reason:result.reason};
    },{timeoutMs:30000});
    if(!result?.ok) return {ok:false,reason:result?.reason??final?.error??'runner_unavailable'};
    if(final?.installation_id!==result.installationId) return {ok:false,reason:'runner_did_not_save_state',installation_id:result.installationId};
    return {ok:true,...describeInstallation(db,{owner:W2_OWNER,harness:WAKE_HARNESS})};
  }

  function depair() {
    const inst=installation();
    return tx(()=>{
      // Even with no (usable) installation — already unpaired, or a held/missing key — the continue
      // bindings must go off, or a later claimThread could still find them enabled (R-156).
      let result={ok:true,already:true};
      if(inst) {
        result=depairInstallation(db,{installationId:inst.installationId,now:clock(),fence:(d,args)=>w2EffectFence(d,{...args,now:store.nowMs()})});
        if(!result.ok) return result;
      }
      // The owner's switches and every thread binding go off with the pairing, so no start (a T3 one too) outlives it.
      for(const row of db.prepare("SELECT route FROM w2_bindings WHERE owner_ref=? AND kind='continue' AND enabled=1").all(W2_OWNER))
        effects.bind({owner:W2_OWNER,kind:'continue',route:row.route,enabled:false,maxUnitCost:1});
      return result;
    });
  }

  /** `caps` (chain, binding24h, owner24h) are the owner's continuation budget pools (v3:476); an omitted field keeps its previous sealed value. */
  function policy({timeZone,quiet,presenceRequired,caps}) {
    return tx(()=>sealOwnerPolicy(db,{owner:W2_OWNER,timeZone,quiet,presenceRequired,...(caps===undefined?{}:{caps}),now:clock()}));
  }

  function present({surface='user-prompt-hook'}={}) {
    const p=currentOwnerPolicy(db,W2_OWNER);
    if(!p) return {ok:false,reason:'policy_missing'};
    return tx(()=>recordPresence(db,{owner:W2_OWNER,policyGeneration:p.generation,surface,now:clock()}));
  }

  /** `dalan wake on`: refused unless the policy is sealed with a valid zone and an installation is paired (v3 Amendment 5). */
  function on({clarify=false}={}) {
    // Amendment 5 item 2: refused while the release switch is off, whatever else is live; nothing is bound.
    if(!switchOn) return {ok:false,reason:AUTO_CONTINUATION_REFUSAL,
      fix:'This release does not start a session by itself. Results and questions wait in the inbox: run dalan inbox.'};
    const p=currentOwnerPolicy(db,W2_OWNER);
    if(!p||!canonicalTimeZone(p.timeZone)) return {ok:false,reason:'policy_missing',fix:'dalan wake policy --zone America/Chicago [--quiet 22:00-07:00]'};
    if(!parseQuietIntervals(p.quiet)) return {ok:false,reason:'policy_invalid',fix:'Seal the policy again: dalan wake policy --zone America/Chicago [--quiet 22:00-07:00]'};
    // Amendment 5 item 2: the session hook is session presence, not human presence, and no qualified source exists yet.
    if(!presenceSourceQualified(p)) return {ok:false,reason:'presence_source_unqualified',
      fix:'Only the session hook reports presence, and it does not prove a human is there. Seal the policy again with dalan wake policy --no-presence-required to use wake.'};
    const inst=installation();
    if(!inst) return {ok:false,reason:'installation_missing',fix:'dalan wake pair --isolation isolated-account'};
    if(typeof observeSupervisor!=='function') return {ok:false,reason:'supervisor_unqualified',
      fix:'This installation has no qualified live supervisor observation. Results and questions stay in the inbox.'};
    // A woken turn has no terminal, so its settings must already allow the read the wake prompt names. Each recorded Claude
    // config is checked on its own (user and managed scope); one that passes is enough here, and deliver checks each session.
    const resumeTools=resumeConfigs().map(c=>({config_dir:c.configDir,...checkResumeTools({...c,cwd:null})}));
    if(!resumeTools.some(r=>r.ok)) return {ok:false,reason:resumeTools[0]?.reason??SERVER_UNKNOWN,
      fix:resumeTools[0]?.fix??'Start a Claude Code session with Dalan once, then run dalan wake on again.',resume_tools:resumeTools};
    const result=tx(()=>{
      for(const route of clarify?[MASTER_ROUTE,CLARIFY_ROUTE]:[MASTER_ROUTE]) {
        const checked=qualification(route,inst);
        // v3:60: no counting W2.4 pass for host receipt, installation and quiet hours refuses every binding by that reason.
        if(!checked.ok) return {...checked,fix:checked.detail===W24_RECEIPT_MISSING
          ?'No W2.4 pass is recorded on this bridge for host receipt, installation and quiet hours. Record each with dalan wake w24 record PART --evidence REF. Results and questions wait in the inbox: run dalan inbox.'
          :isW24Refusal(checked.detail)
          ?'The W2.4 pass is unscoped, expired, changed, or from another version. Record fresh evidence for this exact route with dalan wake w24 record PART --evidence REF [--clarify]. Results and questions wait in the inbox: run dalan inbox.'
          :'This exact route is not qualified. Results and questions wait in the inbox: run dalan inbox.'};
      }
      effects.bind({owner:W2_OWNER,kind:'continue',route:MASTER_ROUTE,enabled:true,maxUnitCost:1});
      effects.bind({owner:W2_OWNER,kind:'continue',route:CLARIFY_ROUTE,enabled:clarify===true,maxUnitCost:1});
      clearInstallationHold(db,{installationId:inst.installationId});
      return {ok:true};
    });
    return result.ok?{ok:true,...status(),resume_tools:resumeTools}:{...result,resume_tools:resumeTools};
  }

  /** `dalan wake off`: every binding off in one transaction. Each bump fences starts that are reserved but not yet accepted. */
  function off() {
    tx(()=>{
      for(const row of db.prepare("SELECT route FROM w2_bindings WHERE owner_ref=? AND kind='continue' AND enabled=1").all(W2_OWNER))
        effects.bind({owner:W2_OWNER,kind:'continue',route:row.route,enabled:false,maxUnitCost:1});
    });
    return {ok:true,...status()};
  }

  function scopedW24(route) {
    const inst=installation();
    const now=store.settlement?.readClock?.();
    const effective=route===CLARIFY_ROUTE?CLARIFY_ROUTE:MASTER_ROUTE;
    return {scope:{route:effective,installation:inst,fingerprint:inst?observeSessionFingerprint(inst,effective):null},now};
  }
  function readW24(route) {
    try { const {scope,now}=scopedW24(route); return scopedW24Receipt(db,scope,now,undefined,{readOnly:true}); }
    catch { return {ok:false,reason:'w24_record_invalid'}; }
  }
  /** An owner records a passed run for the current installed route. */
  function w24Record({part,evidenceRef,route=MASTER_ROUTE}={}) {
    if(![MASTER_ROUTE,CLARIFY_ROUTE].includes(route))return {ok:false,reason:'w24_record_invalid',detail:'Name the exact master or clarification route.'};
    try {
      const {scope,now}=scopedW24(route);
      if(!scope.installation)return {ok:false,reason:'installation_missing'};
      if(now?.status!=='verified')return {ok:false,reason:'time_unknown'};
      const w24=tx(()=>recordW24Receipt(db,{part,evidenceRef,scope,now:now.L}));
      return {ok:true,recorded:w24.parts.find(p=>p.part===part),w24};
    } catch(error) { return {ok:false,reason:error.code??'w24_record_invalid',detail:error.message}; }
  }
  const w24Status=()=>{ const legacy=describeW24Receipts(db,undefined,{readOnly:true}); return {...readW24(MASTER_ROUTE),release_version:legacy.release_version,protocol_version:legacy.protocol_version,clarify:readW24(CLARIFY_ROUTE),legacy_unscoped:legacy}; };

  /** The continuation caps in force: the sealed policy's, else the v3:476 defaults; `source` names which, per cap. */
  const capsView=()=>{ const c=continuationCaps(db,W2_OWNER); return {per_chain:c.chain,per_binding_24h:c.binding24h,per_owner_24h:c.owner24h,source:c.source}; };

  function status() {
    const inst=describeInstallation(db,{owner:W2_OWNER,harness:WAKE_HARNESS});
    const p=currentOwnerPolicy(db,W2_OWNER), l=live({readOnly:true});
    return {live:l.ok,...(l.ok?{}:{reason:l.reason,...(l.detail?{detail:l.detail}:{})}),on:enabled(MASTER_ROUTE),clarify:enabled(CLARIFY_ROUTE),installation:inst,
      ...(switchOn?{qualification:{master:qualification(MASTER_ROUTE,installation(),true),clarify:qualification(CLARIFY_ROUTE,installation(),true)}}:{}),
      policy:p?{generation:p.generation,time_zone:p.timeZone,quiet:p.quiet,presence_required:p.presenceRequired,caps:capsView()}:null,
      w24:w24Status(),ledger:effects.status(W2_OWNER)};
  }

  /** The resume destination's runner (it passes `runnerClaims`). `effectId` is the destination's [request_id, item id];
   *  `claim(ctx)` is its reserve + `sending` + attempt marker for this exact session route. Returns {state:'delivered'} only
   *  when the Store holds a verified turn_started receipt. */
  async function deliver({harness,sessionId,prompt,effectId,kind='resume',route,revision=0,claim,authorizeStart}) {
    const l=live({qualificationRequired:false});
    if(!l.ok||harness!==WAKE_HARNESS) return {state:'held',reason:`inbox_only:${l.reason??'harness'}`};
    // The single interim refusal (W2b): lifted only by the release switch, never by the live W2 parts. live() above
    // already refuses while the switch is off; this call keeps the start path on the one shared refusal.
    try { assertAutoContinuationEnabled({kind},{enabled:switchOn}); }
    catch { return {state:'held',reason:'inbox_only:auto_continuation_not_enabled'}; }
    if(kind==='blocker'&&!enabled(CLARIFY_ROUTE)) return {state:'held',reason:'inbox_only:clarify_off'};
    let requestId, eventId;
    try { [requestId,eventId]=JSON.parse(effectId); } catch { return {state:'held',reason:'inbox_only:effect_invalid'}; }
    if(typeof claim!=='function'||typeof route!=='string') return {state:'held',reason:'inbox_only:claim_unavailable'};
    if(route.startsWith('resume:')&&route!==`resume:${harness}:${sessionId}`)
      return {state:'held',reason:'inbox_only:session_identity_unverified'};
    const accountRefusal=()=>{
      try { checkHarnessAccount({harness,effectId}); return null; }
      catch(error) { return typed(error.code??'harness_account_unqualified'); }
    };
    const accountHeld=accountRefusal();
    if(accountHeld)return {state:'held',reason:accountHeld};

    const target=await inspectSession(sessionId);
    const transcript=target?.state==='active'?target.record?.transcript_path:null;
    const stopGeneration=transcript?readStopGeneration(sessionId,transcript):null;
    if(!stopGeneration) return {state:'held',reason:'inbox_only:session_stop_unknown'};
    const qualificationRoute=kind==='blocker'?CLARIFY_ROUTE:MASTER_ROUTE;
    // After the switch, policy and installation: a held installation, then this session's own settings files.
    const hold=installationHold(db,l.installation.installationId);
    if(hold) return {state:'held',reason:`inbox_only:${hold.reason}`};
    const rec=target.record;
    if(typeof rec.cwd!=='string') return {state:'held',reason:'inbox_only:resume_tool_server_unknown'};
    const tools=checkResumeTools({configDir:rec.config_dir,home:rec.home,configExplicit:rec.config_explicit!==false,cwd:rec.cwd});
    if(!tools.ok) return {state:'held',reason:`inbox_only:${tools.reason}`};
    // The owner's switches and this session's binding are session routes (host receipt); any other route is a worker route (route record).
    const requiredRoutes=new Set([MASTER_ROUTE,qualificationRoute,route]);
    const catalogAtStart=releaseId();
    const jobWorker=targetWorkerOf(requestId)??'', certificates=new Map();
    for(const checked of requiredRoutes) {
      const qualified=qualification(checked,l.installation,false,jobWorker);
      if(!qualified.ok) return {state:'held',reason:'inbox_only:route_unqualified',detail:qualified.detail};
      certificates.set(checked,qualified.certificate.certificate_id);
    }
    let supervisorProblem;
    try {
      const fingerprint=observeSessionFingerprint(l.installation,qualificationRoute);
      const requestNonce=randomUUID();
      const observed=await observeSupervisor({sessionId,installation:l.installation,route,stopGeneration,requestNonce});
      supervisorProblem=supervisorDisposition(observed,{sessionId,installation:l.installation,route,requestNonce,fingerprint,stopGeneration});
    } catch { supervisorProblem='supervisor_unqualified'; }
    if(supervisorProblem)return {state:'held',reason:typed(supervisorProblem)};
    // The claim binds the route enabled at unit cost 1; the key names the generation that bind leaves.
    const b=binding(route);
    const generation=!b?1:b.enabled===1&&b.max_unit_cost===1?b.generation:b.generation+1;
    const expectedKey=effectKeyOf(W2_OWNER,requestId,revision,eventId,'continue',generation);
    let admitted=null;
    return deliverContinuation({protectedWork:protectedWake(requestId)===true,store:{db,transaction:tx},effects,command:command(l.installation.isolation),installation:l.installation,
      expectedKey,generation,bodyDigest:sha(prompt),sessionId,stopGeneration,prompt,now:()=>store.nowMs(),wallNow:clock,talk,
      currentStopGeneration:()=>readStopGeneration(sessionId,transcript),
      authorizeStart:()=>enabled(MASTER_ROUTE)&&(kind!=='blocker'||enabled(CLARIFY_ROUTE))&&
        (targetWorkerOf(requestId)??'')===jobWorker&&authorizeStart?.()===true,
      checkRoute:()=>{
        if(!switchOn||!enabled(MASTER_ROUTE))return {ok:false,reason:'wake_off'};
        if(kind==='blocker'&&!enabled(CLARIFY_ROUTE))return {ok:false,reason:'clarify_off'};
        // Optional fixture/legacy bindings may not expose a catalog marker. Never
        // treat a formerly known marker that disappeared as a matching catalog.
        if(catalogAtStart!==releaseId())return {ok:false,reason:'route_catalog_changed'};
        const current=installation();
        if(!current||current.installationId!==l.installation.installationId||current.incarnation!==l.installation.incarnation)
          return {ok:false,reason:'route_unqualified'};
        if(installationHold(db,current.installationId)||targetWorkerOf(requestId)!==jobWorker)
          return {ok:false,reason:'route_unqualified'};
        return {ok:[...requiredRoutes].every(checked=>{
          const observed=qualification(checked,current,false,jobWorker,true);
          return observed.ok&&observed.certificate.certificate_id===certificates.get(checked);
        })};
      },
      authorityAtAccept:()=>{
        const fresh=installation(), policy=currentOwnerPolicy(db,W2_OWNER);
        if(!admitted||!fresh||fresh.installationId!==l.installation.installationId||fresh.incarnation!==l.installation.incarnation||
          installationHold(db,fresh.installationId))return {ok:false,reason:'route_unqualified'};
        if(policy?.generation!==admitted.policy)return {ok:false,reason:'policy_changed'};
        for(const [name,exact] of admitted.routes) {
          const current=qualification(name,fresh,false,jobWorker,true);
          if(!current.ok||current.certificate?.certificate_id!==exact||binding(name)?.generation!==admitted.bindings.get(name))
            return {ok:false,reason:'route_unqualified'};
        }
        return {ok:true};
      },
      // Read the owner's switches in the claim's own transaction, so `dalan wake off` cannot race past this start.
      claim:ctx=>{
        if(!switchOn) return {state:'refused',reason:`inbox_only:${AUTO_CONTINUATION_REFUSAL}`};
        if(!enabled(MASTER_ROUTE)) return {state:'refused',reason:'inbox_only:wake_off'};
        if(kind==='blocker'&&!enabled(CLARIFY_ROUTE)) return {state:'refused',reason:'inbox_only:clarify_off'};
        const accountHeld=accountRefusal();
        if(accountHeld)return {state:'refused',reason:accountHeld};
        const fresh=installation();
        if(!fresh||fresh.installationId!==l.installation.installationId||fresh.incarnation!==l.installation.incarnation)
          return {state:'refused',reason:'inbox_only:route_unqualified',detail:'other_pairing'};
        const proofs=new Map(),policy=currentOwnerPolicy(db,W2_OWNER);
        for(const checked of requiredRoutes) {
          const current=qualification(checked,fresh,false,jobWorker);
          if(!current.ok||!current.certificate?.certificate_id) return {state:'refused',reason:'inbox_only:route_unqualified',detail:current.detail};
          proofs.set(checked,current.certificate.certificate_id);
        }
        if(store.w2OccurrenceCurrent?.(requestId,eventId)===false)
          return {state:'refused',reason:'inbox_only:occurrence_no_longer_current'};
        const result=claim(ctx);
        if(result?.state==='sending')admitted={routes:proofs,bindings:new Map([...proofs.keys()].map(r=>[r,binding(r)?.generation])),policy:policy?.generation};
        return result;
      }});
  }

  /** The T3 destination's start gate (v3:61, 64). A T3 result or worker question starts a turn in the requester's thread, so it
   *  takes the same release switch, owner switch (and clarification switch for a question), quiet hours, presence and ledger caps
   *  as a resume wake, in one transaction that also makes the effect `sending` before T3 is called. The thread's binding
   *  `t3:<thread>` is derived as a session's is (src/destinations/resume.mjs reserveWake): enabled only by a job submitted after
   *  the latest `dalan wake on`, never re-enabled by an older one. Returns {state:'sending',effectKey}, {state:'pending',reason,retryInMs}
   *  while a scheduled retry waits, {state:'uncertain'} when an earlier attempt may have reached T3, or {state:'refused',reason}
   *  with a typed `inbox_only:` reason. */
  function claimThread({requestId,eventId,threadId,kind,revision=0,bodyDigest,submittedAt}) {
    try { assertAutoContinuationEnabled({kind:'t3'},{enabled:switchOn}); }
    catch { return {state:'refused',reason:`inbox_only:${AUTO_CONTINUATION_REFUSAL}`}; }
    const route=t3RouteOf(threadId);
    const thread=threadRoute(requestId,kind); // thread-messages.mjs tells this thread
    if(thread==='waits') return {state:'pending',reason:'its T3 thread is told first',retryInMs:THREAD_WAIT_MS};
    if(thread!==null) return {state:'refused',reason:'inbox_only:thread_message'};
    return tx(()=>{
      if(!enabled(MASTER_ROUTE)) return {state:'refused',reason:'inbox_only:wake_off'};
      if(kind==='blocker'&&!enabled(CLARIFY_ROUTE)) return {state:'refused',reason:'inbox_only:clarify_off'};
      // v3:64: the same live parts as a resume wake, read in this transaction: policy, presence, the master route's host receipt and
      // W2.4 receipt, and a held installation. No installation (unpaired, or a held/missing key) refuses: fail closed (R-156).
      const inst=installation();
      if(!inst) return {state:'refused',reason:typed('installation_missing')};
      const l=live();
      if(!l.ok) return {state:'refused',reason:typed(l.reason)};
      const hold=installationHold(db,inst.installationId);
      if(hold) return {state:'refused',reason:typed(hold.reason)};
      // Same gate as deliver's claim, read in this transaction and before any binding or reservation: the owner's switch route, the
      // clarification route for a blocker, and this exact thread route qualified for the job's target worker.
      for(const checked of new Set([MASTER_ROUTE,kind==='blocker'?CLARIFY_ROUTE:MASTER_ROUTE])) {
        const qualified=qualification(checked,inst,false,null);
        if(!qualified.ok) return {state:'refused',reason:'inbox_only:route_unqualified',detail:qualified.detail};
      }
      if(store.w2OccurrenceCurrent?.(requestId,eventId)===false)
        return {state:'refused',reason:'inbox_only:occurrence_no_longer_current'};
      const jobWorker=targetWorkerOf(requestId)??'';
      const qualified=qualification(route,inst,false,jobWorker);
      if(!qualified.ok) return {state:'refused',reason:'inbox_only:route_unqualified',detail:qualified.detail};
      if(binding(route)?.enabled!==1) {
        const submitted=Date.parse(submittedAt??'');
        if(!(Number.isFinite(submitted)&&submitted>binding(MASTER_ROUTE).updated_ms)) return {state:'refused',reason:'inbox_only:binding_disabled'};
        effects.bind({owner:W2_OWNER,kind:'continue',route,enabled:true,maxUnitCost:1});
      }
      // A retry the ledger scheduled waits for its time; claiming early would spend the one fresh fence it gets.
      const last=db.prepare("SELECT state,next_attempt_ms FROM w2_effects WHERE owner_ref=? AND request_id=? AND event_id=? AND action_kind='continue' ORDER BY revision DESC LIMIT 1")
        .get(W2_OWNER,requestId,eventId);
      if(last?.state==='reserved'&&last.next_attempt_ms!==null&&store.nowMs()<last.next_attempt_ms)
        return {state:'pending',reason:'delivery retry backoff',retryInMs:last.next_attempt_ms-store.nowMs()};
      const out=effects.reserve({owner:W2_OWNER,requestId,revision,eventId,kind:'continue',route,caller:'receiver',bodyDigest,cost:1,fenced:true});
      if(out.replayed&&STARTED_STATES.includes(out.state)) return {state:'uncertain'};
      if(out.state!=='reserved') return {state:'refused',reason:typed(out.reason)};
      const started=effects.startSending(out.effectKey,{fence:out.fence});
      if(!started.ok) return {state:'refused',reason:typed(started.reason)};
      return {state:'sending',effectKey:out.effectKey};
    });
  }

  /** After the T3 call for a claimed start: 'accepted' (T3 took the command), 'rejected' (a typed failure before dispatch, so
   *  nothing reached T3) or 'unknown'. A rejected start is tried again only as the ledger allows (v3:468: 3 attempts, backoff,
   *  window, route share); with retry false it is only recorded. Returns {ok,retry,retryInMs} (retryInMs: the ledger's backoff before
   *  the next try) or {ok:false,reason}. */
  function settleThread(effectKey,outcome,{retry=true}={}) {
    return tx(()=>{
      if(outcome==='accepted') return {ok:effects.transition(effectKey,'sending','host_accepted','host_accepted:t3')};
      if(outcome==='rejected') {
        if(!effects.transition(effectKey,'sending','rejected_before_accept','preaccept_rejected:t3_pre_dispatch')) return {ok:false,reason:'inbox_only:effect_changed'};
        if(!retry) return {ok:true,rejectionSettled:true,retry:false};
        const again=effects.retry(effectKey,{needCredential:false});
        return again.ok?{ok:true,rejectionSettled:true,retry:true,retryInMs:Math.max(0,again.nextAttemptMs-store.nowMs())}:{ok:false,rejectionSettled:true,reason:typed(again.reason)};
      }
      return {ok:effects.transition(effectKey,'sending','uncertain','uncertain:t3_send_unconfirmed')};
    });
  }

  /** An exact durable T3 ACK repairs transport acceptance, never turn start. No retry or new authority. */
  function settleAcknowledgedThread({effectKey,legacy=false,requestId,eventId,threadId,revision,bodyDigest}) {
    return tx(()=>{
      const route=t3RouteOf(threadId), current=binding(route);
      // Legacy ACKs have no effect link or revision. Do not guess between competing revisions.
      const prior=legacy&&effectKey==null?db.prepare(`SELECT * FROM w2_effects
        WHERE owner_ref=? AND request_id=? AND event_id=? AND action_kind='continue' LIMIT 2`).all(W2_OWNER,requestId,eventId):[];
      const row=effectKey?effects.get(effectKey):prior.length===1?prior[0]:null;
      if(!row||!current||current.enabled!==1||row.owner_ref!==W2_OWNER||row.action_kind!=='continue'||row.caller!=='receiver'||
        row.binding_id!==current.binding_id||row.generation!==current.generation||row.request_id!==requestId||
        row.event_id!==eventId||row.revision!==revision||row.body_digest!==bodyDigest||
        !['sending','uncertain'].includes(row.state)) return {ok:true,repaired:false};
      const repaired=effects.transition(row.effect_key,row.state,'host_accepted','host_accepted:t3_ack_replay');
      return {ok:repaired,repaired};
    });
  }

  /** At bridge start: release starts no runner can still accept, then read back accepted starts that have no receipt. */
  async function reconcile() {
    const pending=tx(()=>reconcileAfterRestart(db,effects));
    const inst=installation();
    for(const key of pending) {
      const row=effects.get(key);
      if(inst&&row&&row.installation_id===inst.installationId&&row.incarnation===inst.incarnation) await readBack({store:{db,transaction:tx},effects,command:command(inst.isolation),row,
        queryId:sha(`${key}:${clock()}`).slice(0,32),talk,now:()=>store.nowMs(),wallNow:clock});
    }
    return pending.length;
  }

  const used=requestId=>tx(()=>markContinuationUsed(db,effects,{requestId}));
  return {live,currentResumeTurnReadback,isOn,parts,pair,depair,policy,present,on,off,status,w24Record,w24Status,deliver,claimThread,settleThread,settleAcknowledgedThread,reconcile,used,effects};
}
