// The bridge's automatic continuation (v3 W2, Amendment 5 lifted): the owner's switch, pairing, policy and presence, and the
// one start path the resume destination calls. A finished result (or a worker's question, when the owner opted in) resumes the
// stopped Claude Code session once, through the paired installation, under the effect ledger's caps and the owner's quiet hours.
// Anything that is not proven live leaves the result in the inbox.
import {createHash} from 'node:crypto';
import {W2_OWNER,w2EffectFence} from './w2-effects.mjs';
import {deliverContinuation,readStopGeneration,reconcileAfterRestart,readBack,runnerCommand,talkToRunner,markContinuationUsed}
  from './w2-host-receipt.mjs';
import {AUTO_CONTINUATION_ENABLED,AUTO_CONTINUATION_REFUSAL,assertAutoContinuationEnabled} from './w2-auto-continuation.mjs';
import {ISOLATION,clearInstallationHold,depairInstallation,describeInstallation,installationHold,pairInstallation} from './w2-installation.mjs';
import {SERVER_UNKNOWN,checkResumeTools as checkResumeToolsInSettings} from './w2-resume-permissions.mjs';
import {canonicalTimeZone,currentOwnerPolicy,recordPresence,sealOwnerPolicy} from './w2-owner-policy.mjs';

export const WAKE_HARNESS='claude';
/** The owner's switches are bindings too, so turning one off bumps its generation and fences every start not yet accepted. */
export const MASTER_ROUTE='harness:claude';
export const CLARIFY_ROUTE='harness:claude:clarify';
const sha=value=>createHash('sha256').update(value).digest('hex');
// Must equal the ledger's key derivation (src/w2-effects.mjs); reserve() refuses the start if it ever differs.
const effectKeyOf=(owner,requestId,revision,eventId,kind,generation)=>
  'eff_'+sha(JSON.stringify([owner,requestId,revision,eventId,kind,generation])).slice(0,32);

// `autoContinuationEnabled` is the release switch of src/w2-auto-continuation.mjs. Production passes nothing, so every
// start path refuses while it is false; only a test's scratch store passes true to drive the start path.
// `resumeConfigs()` lists the Claude Code configs the session records name; `checkResumeTools` reads their settings files.
export function createW2Wake({store,clock=Date.now,inspectSession,runnerFile,resumeCli,stateDir,talk=talkToRunner,
  bridgeUid=typeof process.getuid==='function'?process.getuid():null,autoContinuationEnabled=AUTO_CONTINUATION_ENABLED,
  resumeConfigs=()=>[],checkResumeTools=checkResumeToolsInSettings}) {
  const switchOn=autoContinuationEnabled===true;
  const db=store.db, tx=fn=>store.inTransaction(fn), effects=store.w2Effects;
  const binding=route=>db.prepare("SELECT * FROM w2_bindings WHERE owner_ref=? AND kind='continue' AND route=?").get(W2_OWNER,route);
  const enabled=route=>binding(route)?.enabled===1;
  const installation=()=>{
    const row=db.prepare("SELECT * FROM w2_installations WHERE owner_ref=? AND harness=? AND state='active'").get(W2_OWNER,WAKE_HARNESS);
    if(!row) return null;
    const key=db.prepare(`SELECT kid FROM w2_installation_keys WHERE installation_id=? AND incarnation=? AND retired_at_ms IS NULL
      ORDER BY valid_from_ms DESC LIMIT 1`).get(row.installation_id,row.incarnation);
    return key?{installationId:row.installation_id,incarnation:row.incarnation,kid:key.kid,isolation:row.isolation}:null;
  };
  const command=isolation=>runnerCommand({isolation,runnerFile,stateDir,resumeCli});

  /** Every part this needs, read without writing. `ok` is the single answer to "is automatic continuation live here". */
  function live() {
    if(!switchOn) return {ok:false,reason:AUTO_CONTINUATION_REFUSAL};
    const policy=currentOwnerPolicy(db,W2_OWNER);
    if(!policy||!canonicalTimeZone(policy.timeZone)) return {ok:false,reason:'policy_missing'};
    const inst=installation();
    if(!inst) return {ok:false,reason:'installation_missing'};
    if(!enabled(MASTER_ROUTE)) return {ok:false,reason:'wake_off'};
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
        result=tx(()=>pairInstallation(db,{owner:W2_OWNER,harness:WAKE_HARNESS,receiptPublicKeyPem:message.receipt_public_key_pem,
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
    if(!inst) return {ok:true,already:true};
    return tx(()=>depairInstallation(db,{installationId:inst.installationId,now:clock(),fence:(d,args)=>w2EffectFence(d,{...args,now:store.nowMs()})}));
  }

  function policy({timeZone,quiet,presenceRequired}) {
    return tx(()=>sealOwnerPolicy(db,{owner:W2_OWNER,timeZone,quiet,presenceRequired,now:clock()}));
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
    if(!installation()) return {ok:false,reason:'installation_missing',fix:'dalan wake pair --isolation isolated-account'};
    // A woken turn has no terminal, so its settings must already allow the read the wake prompt names. Each recorded Claude
    // config is checked on its own (user and managed scope); one that passes is enough here, and deliver checks each session.
    const resumeTools=resumeConfigs().map(c=>({config_dir:c.configDir,...checkResumeTools({...c,cwd:null})}));
    if(!resumeTools.some(r=>r.ok)) return {ok:false,reason:resumeTools[0]?.reason??SERVER_UNKNOWN,
      fix:resumeTools[0]?.fix??'Start a Claude Code session with Dalan once, then run dalan wake on again.',resume_tools:resumeTools};
    tx(()=>{
      effects.bind({owner:W2_OWNER,kind:'continue',route:MASTER_ROUTE,enabled:true,maxUnitCost:1});
      effects.bind({owner:W2_OWNER,kind:'continue',route:CLARIFY_ROUTE,enabled:clarify===true,maxUnitCost:1});
      clearInstallationHold(db,{installationId:installation().installationId});
    });
    return {ok:true,...status(),resume_tools:resumeTools};
  }

  /** `dalan wake off`: every binding off in one transaction. Each bump fences starts that are reserved but not yet accepted. */
  function off() {
    tx(()=>{
      for(const row of db.prepare("SELECT route FROM w2_bindings WHERE owner_ref=? AND kind='continue' AND enabled=1").all(W2_OWNER))
        effects.bind({owner:W2_OWNER,kind:'continue',route:row.route,enabled:false,maxUnitCost:1});
    });
    return {ok:true,...status()};
  }

  function status() {
    const inst=describeInstallation(db,{owner:W2_OWNER,harness:WAKE_HARNESS});
    const p=currentOwnerPolicy(db,W2_OWNER), l=live();
    return {live:l.ok,...(l.ok?{}:{reason:l.reason}),on:enabled(MASTER_ROUTE),clarify:enabled(CLARIFY_ROUTE),installation:inst,
      policy:p?{generation:p.generation,time_zone:p.timeZone,quiet:p.quiet,presence_required:p.presenceRequired}:null,
      ledger:effects.status(W2_OWNER)};
  }

  /** The resume destination's runner (it passes `runnerClaims`). `effectId` is the destination's [request_id, item id];
   *  `claim(ctx)` is its reserve + `sending` + attempt marker for this exact session route. Returns {state:'delivered'} only
   *  when the Store holds a verified turn_started receipt. */
  async function deliver({harness,sessionId,prompt,effectId,kind='resume',route,revision=0,claim}) {
    const l=live();
    if(!l.ok||harness!==WAKE_HARNESS) return {state:'held',reason:`inbox_only:${l.reason??'harness'}`};
    // The single interim refusal (W2b): lifted only by the release switch, never by the live W2 parts. live() above
    // already refuses while the switch is off; this call keeps the start path on the one shared refusal.
    try { assertAutoContinuationEnabled(null,{kind},{enabled:switchOn}); }
    catch { return {state:'held',reason:'inbox_only:auto_continuation_not_enabled'}; }
    if(kind==='blocker'&&!enabled(CLARIFY_ROUTE)) return {state:'held',reason:'inbox_only:clarify_off'};
    let requestId, eventId;
    try { [requestId,eventId]=JSON.parse(effectId); } catch { return {state:'held',reason:'inbox_only:effect_invalid'}; }
    if(typeof claim!=='function'||typeof route!=='string') return {state:'held',reason:'inbox_only:claim_unavailable'};
    const target=await inspectSession(sessionId);
    const transcript=target?.state==='active'?target.record?.transcript_path:null;
    const stopGeneration=transcript?readStopGeneration(sessionId,transcript):null;
    if(!stopGeneration) return {state:'held',reason:'inbox_only:session_stop_unknown'};
    // After the switch, policy and installation: a held installation, then this session's own settings files.
    const hold=installationHold(db,l.installation.installationId);
    if(hold) return {state:'held',reason:`inbox_only:${hold.reason}`};
    const rec=target.record;
    if(typeof rec.cwd!=='string') return {state:'held',reason:'inbox_only:resume_tool_server_unknown'};
    const tools=checkResumeTools({configDir:rec.config_dir,home:rec.home,configExplicit:rec.config_explicit!==false,cwd:rec.cwd});
    if(!tools.ok) return {state:'held',reason:`inbox_only:${tools.reason}`};
    // The claim binds the route enabled at unit cost 1; the key names the generation that bind leaves.
    const b=binding(route);
    const generation=!b?1:b.enabled===1&&b.max_unit_cost===1?b.generation:b.generation+1;
    const expectedKey=effectKeyOf(W2_OWNER,requestId,revision,eventId,'continue',generation);
    return deliverContinuation({store:{db,transaction:tx},effects,command:command(l.installation.isolation),installation:l.installation,
      expectedKey,generation,bodyDigest:sha(prompt),sessionId,stopGeneration,prompt,now:()=>store.nowMs(),wallNow:clock,talk,
      currentStopGeneration:()=>readStopGeneration(sessionId,transcript),
      // Read the owner's switches in the claim's own transaction, so `dalan wake off` cannot race past this start.
      claim:ctx=>{
        if(!switchOn) return {state:'refused',reason:`inbox_only:${AUTO_CONTINUATION_REFUSAL}`};
        if(!enabled(MASTER_ROUTE)) return {state:'refused',reason:'inbox_only:wake_off'};
        if(kind==='blocker'&&!enabled(CLARIFY_ROUTE)) return {state:'refused',reason:'inbox_only:clarify_off'};
        return claim(ctx);
      }});
  }

  /** At bridge start: release starts no runner can still accept, then read back accepted starts that have no receipt. */
  async function reconcile() {
    const pending=tx(()=>reconcileAfterRestart(db,effects,{now:store.nowMs()}));
    const inst=installation();
    for(const key of pending) {
      const row=effects.get(key);
      if(inst&&row) await readBack({store:{db,transaction:tx},effects,command:command(inst.isolation),row,
        queryId:sha(`${key}:${clock()}`).slice(0,32),talk,now:()=>store.nowMs(),wallNow:clock});
    }
    return pending.length;
  }

  const used=requestId=>tx(()=>markContinuationUsed(db,effects,{requestId}));
  return {live,pair,depair,policy,present,on,off,status,deliver,reconcile,used,effects};
}
