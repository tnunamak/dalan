// `dalan wake` (the owner's switch, and the SessionStart hook's record) and `dalan resume-run` (the runner the bridge starts).
import {parsedCommandOptions} from './cli-options.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CONTINUATION_UNAVAILABLE, claudeAncestor, continuationUnavailableReason, inspectClaudeSession, recordSession } from './wake.mjs';
import { W2_LIMITS } from './w2-effects.mjs';
import { AUTO_CONTINUATION_REFUSAL } from './w2-auto-continuation.mjs';
import {guardStockHarnessLaunch} from './harness-account-launch.mjs';
import {wakeShimPreflight} from './w2-wake-shim-preflight.mjs';
import {startsText,switchStarts} from './agent-start-cli.mjs';

/** `bridge` is the bridge's `/w2/wake/status`: whether automatic continuation is live there, and why not. The owner's switch is
 *  read only from it (v3:463: one Store owns current authorization), so status cannot disagree with the bridge. The caps are the
 *  owner's sealed policy's, else the ledger's v3:476 defaults; counters used and remaining, and why each wake was refused, are the
 *  bridge's `ledger`. */
export function wakeStatus(bridge=null) {
  const {continue:limits}=W2_LIMITS, on=bridge?.on===true, policyCaps=bridge?.policy?.caps??null;
  // Qualified means both: continuation is live on this bridge AND its installation is qualified (isolated account, v3:374).
  // A same-UID installation still wakes when on, but its status must never read as qualified.
  const live=bridge?.live===true, qualified=live&&bridge.installation?.qualified===true;
  return {enabled:live&&on,qualified,
    ...(bridge&&!live?{reason:bridge.reason??'unknown',...(bridge.detail?{detail:bridge.detail}:{})}:live&&!qualified?{reason:'installation_unqualified'}:{}),clarify:bridge?.clarify===true,
    installation:bridge?.installation??null,policy:bridge?.policy??null,ledger:bridge?.ledger??null,harnesses:on?{claude:{enabled:true}}:{},
    ...(bridge?.qualification?{qualification:bridge.qualification}:{}),...(bridge?.w24?{w24:bridge.w24}:{}),
    caps:{per_chain:policyCaps?.per_chain??limits.chain,per_session_24h:policyCaps?.per_binding_24h??limits.binding24h,
      per_owner_24h:policyCaps?.per_owner_24h??limits.owner24h,event_window_minutes:limits.windowMs/60000,
      source:policyCaps?.source??{chain:'default',binding24h:'default',owner24h:'default'}}};
}

// The release switch is off (v3 Amendment 5 item 2): its own code, not "not set up here", since no setup lifts it.
const unavailable=(reason,fix,detail)=>Object.assign(new Error(reason===AUTO_CONTINUATION_REFUSAL
  ?`${AUTO_CONTINUATION_REFUSAL}: this release does not start a session by itself`:`${continuationUnavailableReason} (${reason}${typeof detail==='string'?`:${detail}`:''})`),
  {code:reason===AUTO_CONTINUATION_REFUSAL?AUTO_CONTINUATION_REFUSAL:reason==='route_unqualified'?'route_unqualified':CONTINUATION_UNAVAILABLE,
  fix:[...(fix?[fix]:[]),'read results with: dalan inbox --all (each finished job is kept there)']});
const THREADS_USAGE='usage: dalan wake threads on [--questions] [--helpers] | off | status | limit --per-thread N --total N | never add|remove thread:ID|account:ID|model:NAME | only add|remove thread:ID|created-by:agent';
const W24_USAGE='usage: dalan wake w24 record host_receipt|installation|quiet_hours --evidence REF [--clarify] | dalan wake w24 status';
/** `dalan wake policy` cap flags and the policy cap each sets (src/w2-owner-policy.mjs POLICY_CAP_FIELDS). */
const CAP_FLAGS=Object.freeze({'--max-per-chain':'chain','--max-per-binding-24h':'binding24h','--max-per-owner-24h':'owner24h','--max-attention-per-binding-24h':'attentionBinding24h','--max-attention-per-owner-24h':'attentionOwner24h'});
const POLICY_USAGE='usage: dalan wake policy [--zone IANA_ZONE] [--quiet HH:MM-HH:MM[,...]] [--presence-required | --no-presence-required] [--max-per-chain N] [--max-per-binding-24h N] [--max-per-owner-24h N] [--max-attention-per-binding-24h N] [--max-attention-per-owner-24h N]';
function requireWakeChange(result, action) {
  if(result?.ok===true) return result;
  const code=typeof result?.reason==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(result.reason)
    ?result.reason:'bridge_refused';
  const message=action==='policy'&&code==='invalid_time_zone'?POLICY_USAGE
    :action==='policy'&&code==='invalid_cap'?'wake policy cap must be a positive whole number'
    :`wake ${action} was refused (${code})`;
  throw Object.assign(new Error(message),{code,local_code:code});
}
// "HH:MM-HH:MM,HH:MM-HH:MM" -> [{start,end}]
const quietIntervals=text=>text===undefined||text===''?[]:text.split(',').map(part=>{ const [start,end]=part.split('-'); return {start,end}; });

/** `dalan wake on|off|status|pair|depair|policy|present|w24|record`. Everything but `record` asks the bridge, which holds the
 *  owner's switch, policy and paired installation in its Store. `request(path,method,body)` reaches the owner routes. */
export async function wakeCommand(args,{dataDir,env=process.env,request}) {
  const parsed=parsedCommandOptions('wake',args);
  parsed.assertRequiredValues();
  const [action,...rest]=parsed.tokens.filter(token=>token!=='--json');
  const value=flag=>parsed.has(flag)?parsed.value(flag):undefined;
  const onlyJson=parsed.unknown.length===0&&parsed.controls.every(flag=>flag==='--json');
  const ask=(path,method='POST',body={})=>request(`/w2/wake/${path}`,method,method==='GET'?null:body);
  if(action==='threads') {
    // Agents in T3 Code threads (src/thread-messages.mjs): the switch, whom Dalan never starts, and the only ones it starts.
    const [,sub='status',change,target]=parsed.positionals, flags={on:['--questions','--helpers'],limit:['--per-thread','--total']}[sub]??[];
    const extra=parsed.unknown.length>0||parsed.controls.some(flag=>flag!=='--json'&&!flags.includes(flag));
    const list=sub==='never'||sub==='only', rule=/^(thread|account|model):(.+)$|^(created-by):(agent)$/.exec(target??'')?.filter(part=>part!==undefined);
    if(extra||!(['on','off','status','limit'].includes(sub)&&change===undefined||list&&['add','remove'].includes(change)&&rule&&(rule[1]==='thread'||(rule[1]==='created-by')===(sub==='only')))||parsed.positionals.length>4) throw new Error(THREADS_USAGE);
    if(sub==='status') return ask('threads','GET');
    const number=flag=>value(flag)===undefined?{}:{[flag==='--total'?'total':'per_thread']:/^\d{1,6}$/.test(value(flag))?Number(value(flag)):null}; // null is refused
    const result=await ask('threads','POST',sub==='limit'?{limit:{...number('--per-thread'),...number('--total')}}:list?{rule:{list:sub,kind:rule[1],id:rule[2],add:change==='add'}}:{on:sub==='on',questions:parsed.has('--questions'),helpers:parsed.has('--helpers')});
    if(result?.ok!==true) throw Object.assign(new Error(`wake threads ${sub} was refused (${result?.reason??'bridge_refused'})`),{code:result?.reason??'bridge_refused',local_code:result?.reason??'bridge_refused',fix:result?.fix?[result.fix]:[]});
    // An entry that names nobody excludes nobody, so the owner hears it at once. It is kept: an account can get its first thread later.
    if(change!=='add') return result;
    if(result.in_t3===false) return {...result,warning:`T3 lists no ${rule[1]==='thread'?`thread ${rule[2]}`:rule[1]==='created-by'?'thread that an agent started':`thread on the ${rule[1]} ${rule[2]}`} now (it leaves archived threads out). The entry is kept, but if it has a typing mistake it ${sub==='only'?'lets nobody through':'excludes nothing'}. Names are compared exactly, with capital letters.`};
    if(result.in_t3===null) return {...result,warning:`T3 did not answer, so Dalan could not check that ${rule[1]} ${rule[2]} exists. The entry is kept.`};
    return result;
  }
  // One switch for every client (src/agent-calls.mjs). `--harness claude` is the older way that resumes only Claude Code.
  if((action==='on'||action==='off')&&!parsed.has('--harness')&&!parsed.has('--clarify')) {
    if(parsed.unknown.length||parsed.positionals.length!==1||parsed.controls.some(flag=>!['--json','--user-said-yes'].includes(flag))) throw new Error('usage: dalan wake on [--user-said-yes] | dalan wake off');
    const state=await switchStarts(action==='on',{request,saidYes:parsed.has('--user-said-yes')});
    return {changed:action,starts:state.wake,note:startsText(state)};
  }
  if(action==='on'||action==='off') {
    const harness=value('--harness')??'claude';
    if(harness!=='claude') throw new Error('only --harness claude can be woken');
    if(action==='on') {
      // Named first: with a stale program the bridge refuses, and only this line says what to do.
      if(wakeStatus(await ask('status','GET')).installation?.isolation==='isolated-account') wakeShimPreflight({home:env.HOME});
      const result=await ask('on','POST',{clarify:parsed.has('--clarify')});
      if(!result?.ok) throw unavailable(result?.reason??'bridge_refused',result?.fix,result?.detail);
    } else await ask('off');
    const status=wakeStatus(await ask('status','GET'));
    return {...status,harness,changed:action,
      note:action==='on'?'Each wake is a model turn on your own plan. Results stay in the inbox either way.':'Results stay in the inbox.'};
  }
  if(action==='status'&&onlyJson&&parsed.positionals.length===1) {
    let starts={}; try { const state=await request('/owner-agents','GET',null); starts={starts:state.wake,note:startsText(state)}; } catch { /* an older bridge */ }
    return {...wakeStatus(await ask('status','GET')),...starts};
  }
  if(action==='pair') {
    const isolation=value('--isolation')??'isolated-account';
    if(isolation==='isolated-account') wakeShimPreflight({home:env.HOME});
    return requireWakeChange(await ask('pair','POST',{isolation}),'pair');
  }
  if(action==='depair') return ask('depair');
  if(action==='policy') {
    const zone=value('--zone');
    const hasQuiet=parsed.has('--quiet'), requirePresence=parsed.has('--presence-required'), noPresence=parsed.has('--no-presence-required');
    if((parsed.has('--zone')&&!zone)||(hasQuiet&&value('--quiet')===undefined)||(requirePresence&&noPresence)) throw new Error(POLICY_USAGE);
    // Omitted cap fields retain their previously sealed values.
    const caps={};
    for(const [flag,cap] of Object.entries(CAP_FLAGS)) {
      if(!parsed.has(flag)) continue;
      const text=value(flag);
      if(typeof text!=='string'||!/^[1-9][0-9]{0,8}$/.test(text))
        throw Object.assign(new Error(`invalid_cap: ${flag} needs a positive whole number, got ${text===undefined?'nothing':JSON.stringify(text)}`),{code:'invalid_cap',local_code:'invalid_cap',fix:[POLICY_USAGE]});
      caps[cap]=Number(text);
    }
    if(!zone&&!hasQuiet&&!requirePresence&&!noPresence&&!Object.keys(caps).length) throw new Error(POLICY_USAGE);
    const result=await ask('policy','POST',{...(zone?{time_zone:zone}:{}),...(hasQuiet?{quiet:quietIntervals(value('--quiet'))}:{}),
      ...(requirePresence||noPresence?{presence_required:requirePresence}:{}),...(Object.keys(caps).length?{caps}:{})});
    return requireWakeChange(result,'policy');
  }
  if(action==='w24') {
    // The owner records a passing W2.4 run for one part; the bridge binds it to its running release and host-receipt protocol.
    const [sub,part]=rest;
    if(sub==='status'&&onlyJson&&parsed.positionals.length===2) return ask('w24','GET');
    const evidence=value('--evidence');
    if(sub!=='record'||!part||part.startsWith('--')||!evidence) throw new Error(W24_USAGE);
    const result=await ask('w24','POST',{part,evidence_ref:evidence,...(parsed.has('--clarify')?{route:'harness:claude:clarify'}:{})});
    if(!result?.ok) throw Object.assign(new Error(`${result?.reason??'bridge_refused'}: ${result?.detail??'the bridge did not record the W2.4 pass'}`),{code:result?.reason??'bridge_refused'});
    return result;
  }
  if(action==='present') {
    // Session hook only, not proof of human presence. Never fails the prompt.
    try { return await ask('present','POST',{surface:'user-prompt-hook'}); } catch { return {ok:false,reason:'bridge_unavailable'}; }
  }
  if(action==='record') {
    // Run by the Claude Code SessionStart hook. Quiet when this is not under Claude Code.
    const pid=claudeAncestor(dataDir,process.pid,env);
    if(!pid) return {recorded:false};
    const record=recordSession(dataDir,{pid,sessionId:value('--session'),transcriptPath:value('--transcript'),cwd:value('--cwd'),
      configDir:env.CLAUDE_CONFIG_DIR||undefined});
    return {recorded:true,session_id:record.session_id};
  }
  throw new Error('usage: dalan wake on [--user-said-yes]|off|status|pair [--isolation isolated-account|same-uid]|depair|policy --zone Z [--quiet HH:MM-HH:MM]|present|threads on|off|status|limit|never|only|w24 record PART --evidence REF|w24 status');
}

const text=content=>typeof content==='string'?content:Array.isArray(content)?content.map(part=>part?.text??'').join('\n'):'';
export const wakeMarker=effectId=>`[dalan wake ${effectId}]`;
// Reads only the bytes appended since the last poll. Whole lines are consumed; a partial last line waits for its newline.
export function markerWatcher(file,from,marker) {
  let offset=from, pending=Buffer.alloc(0);
  const has=line=>{ try { const row=JSON.parse(line); return row.type==='user'&&text(row.message?.content).includes(marker); } catch { return false; } };
  return ()=>{
    try { const fd=fs.openSync(file,'r'); try {
      const size=fs.fstatSync(fd).size;
      if(size>offset) { const chunk=Buffer.alloc(size-offset); fs.readSync(fd,chunk,0,chunk.length,offset); offset=size; pending=Buffer.concat([pending,chunk]); }
    } finally { fs.closeSync(fd); } } catch { return false; }
    const end=pending.lastIndexOf(10), whole=pending.subarray(0,end+1), rest=pending.subarray(end+1);
    pending=Buffer.from(rest);
    return whole.toString('utf8').split('\n').some(has)||has(rest.toString('utf8'));
  };
}
/** True when the transcript, from byte `from`, has a user record carrying the marker. The host-receipt build calls this. */
export const userRecordWith=(file,from,marker)=>markerWatcher(file,from,marker)();

/** Resume the recorded session with the prompt, then print a delivered receipt only when the transcript shows a new user record
 *  carrying the effect id. This receipt means stored input only, not an observed turn or model execution.
 *  Anything else prints nothing and exits non-zero: the bridge records the send as uncertain. */
export async function resumeRun([harness,sessionId,effectId,prompt],{dataDir,env=process.env,timeoutMs=Math.min(Number(env.DALAN_RESUME_RUN_TIMEOUT_MS)||22000,25000),pollMs=100}) {
  if(harness!=='claude'||!sessionId||!effectId||!prompt) throw new Error('usage: dalan resume-run claude SESSION_ID EFFECT_ID PROMPT');
  guardStockHarnessLaunch({dataDir,effectId,harness});
  const target=inspectClaudeSession({dataDir,sessionId});
  if(target.nativeFollower!==false) throw new Error('only sessions started at a Claude terminal can be woken; the result stays in the inbox');
  if(target.state!=='active') throw new Error(`session is ${target.state}`);
  const {cwd,config_dir:configDir,config_explicit:explicit,home,transcript_path:file}=target.record;
  // Start claude as the session was started. CLAUDE_CONFIG_DIR only if the session named one (a record from before the flag
  // did): an explicit value changes where Claude Code reads its login (on macOS a different Keychain entry). Otherwise the
  // session's own HOME, with CLAUDE_CONFIG_DIR removed.
  // Either way the turn gets the session's own HOME, so its tools (git, gh, ssh) see the owner's files, not the bridge home.
  const named=explicit!==false&&configDir, {CLAUDE_CONFIG_DIR:_inherited,...base}=env;
  // The wake prompt names dalan_work_recover, which only the full tool list shows. The session's own servers inherit this.
  const childEnv={...base,DALAN_TOOLS:'full',...(home&&path.isAbsolute(home)?{HOME:home}:{}),...(named?{CLAUDE_CONFIG_DIR:configDir}:{})};
  const from=fs.statSync(file).size, marker=wakeMarker(effectId);
  let failed=null, exited=false;
  const sawMarker=markerWatcher(file,from,marker);
  guardStockHarnessLaunch({dataDir,effectId,harness});
  const child=spawn('claude',[`--resume=${sessionId}`,'-p',`${prompt}\n${marker}`],{detached:true,stdio:'ignore',
    cwd:cwd&&fs.existsSync(cwd)?cwd:undefined,env:childEnv});
  child.once('error',error=>{ failed=error; });
  child.once('exit',code=>{ exited=true; if(code!==0) failed=new Error(`claude exited ${code}`); });
  const deadline=Date.now()+timeoutMs;
  try {
    for(;;) {
      // Read after the exit is seen, too: a child writes its transcript before it exits.
      if(sawMarker()) return {state:'delivered',session_id:sessionId,effect_id:effectId};
      if(failed) throw failed;
      // An exit with no marker will never show one: uncertain at once, and the gone child's process group is not touched.
      if(exited) throw new Error('claude exited and the transcript did not show the wake');
      if(Date.now()>=deadline) {
        // No marker: the child never delivered. Kill exactly that child's process group (it is detached, so its pgid is its pid).
        try { process.kill(-child.pid,'SIGKILL'); } catch {}
        throw new Error('the transcript did not show the wake in time');
      }
      await new Promise(resolve=>setTimeout(resolve,pollMs));
    }
  } finally { child.unref(); }
}
