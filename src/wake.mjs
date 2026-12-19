// Wake on result: which Claude Code session asked for a job and whether it can be resumed now. Plain files in the bridge folders;
// no network, no model. How often a wake may spend the owner's plan is not decided here: the Store's W2 action ledger
// (src/w2-effects.mjs, v3:347/360) owns every permit and counter. The bridge, the MCP server, the hook and the CLI share this.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseResumeAddress, resumeRouteOf, validResumeSession } from './destinations/index.mjs';

const claudeSession=id=>validResumeSession('claude',id);
export const wakeDir=dataDir=>path.join(dataDir,'wake');
const sessionsDir=dataDir=>path.join(wakeDir(dataDir),'sessions');

function writePrivate(file,text) {
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const tmp=`${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp,text,{mode:0o600});
  fs.renameSync(tmp,file);
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file,'utf8')); } catch { return null; } }

// --- processes -------------------------------------------------------------------------------------------------------
function ps(pid,field) {
  try { return execFileSync('ps',['-o',`${field}=`,'-p',String(pid)],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim(); } catch { return ''; }
}
function statFields(pid) {
  try {
    const text=fs.readFileSync(`/proc/${pid}/stat`,'utf8');
    return text.slice(text.lastIndexOf(')')+2).split(' '); // state is field 0, ppid 1, start time 19
  } catch { return null; }
}
export function parentOf(pid) {
  const fields=statFields(pid);
  const value=Number(fields?fields[1]:ps(pid,'ppid'));
  return Number.isSafeInteger(value)&&value>0?value:null;
}
export function processStart(pid) {
  const fields=statFields(pid);
  return fields?fields[19]:ps(pid,'lstart')||null;
}
function commandArgs(pid) {
  try { return fs.readFileSync(`/proc/${pid}/cmdline`,'utf8').split('\0').filter(Boolean); }
  catch { const comm=ps(pid,'comm'); return comm?[comm]:[]; }
}
function commandName(pid) { return path.basename(commandArgs(pid)[0]??''); }
const knownStart=value=>value!==null&&value!==undefined&&String(value)!=='';
/** A live PID is not proof that the recorded session owns it. */
export function processRecordState(start,observed,{alive=true,zombie=false}={}) {
  if(!alive||zombie) return 'stopped';
  if(!knownStart(start)||!knownStart(observed)) return 'unknown';
  return String(start)===String(observed)?'running':'stopped';
}
function recordedProcessState(pid,start) {
  if(!Number.isSafeInteger(pid)||pid<=0) return 'stopped';
  try { process.kill(pid,0); } catch(error) { if(error.code!=='EPERM') return 'stopped'; }
  return processRecordState(start,processStart(pid),{zombie:statFields(pid)?.[0]==='Z'});
}
// Generic process cleanup may conservatively treat unknown liveness as live.
// Session routing below requires positive proof of the recorded identity.
export function processAlive(pid,start) { return recordedProcessState(pid,start)!=='stopped'; }

// --- session records -------------------------------------------------------------------------------------------------
// The HOME of the Claude Code process that called us. bin/dalan.mjs swaps HOME for the bridge home and keeps the caller's in
// DALAN_CALLER_HOME; that value counts only while HOME is the swapped one, so a stale inherited value never wins.
export const callerHome=env=>env.DALAN_CALLER_HOME&&env.DALAN_HOME&&env.HOME&&path.resolve(env.HOME)===path.resolve(env.DALAN_HOME)?
  env.DALAN_CALLER_HOME:env.HOME||os.homedir();
// Its config folder. A session started without CLAUDE_CONFIG_DIR keeps its transcripts under the caller's ~/.claude.
const claudeHome=env=>env.CLAUDE_CONFIG_DIR||path.join(callerHome(env),'.claude');
/** Find the transcript of a session under a Claude Code config folder. Returns {file,compressed} or null. */
export function locateTranscript(configDir,sessionId) {
  try {
    for(const project of fs.readdirSync(path.join(configDir,'projects'))) {
      for(const [name,compressed] of [[`${sessionId}.jsonl`,false],[`${sessionId}.jsonl.zst`,true]]) {
        const file=path.join(configDir,'projects',project,name);
        if(fs.existsSync(file)) return {file,compressed};
      }
    }
  } catch {}
  return null;
}
// Absence is stronger than locateTranscript's null (which includes I/O failures).
// Check only this exact name in each accessible project; an uncertain entry keeps the wake held.
function transcriptAbsenceKnown(configDir,sessionId) {
  if(!configDir)return false;
  try {
    const root=path.join(configDir,'projects');
    for(const project of fs.readdirSync(root,{withFileTypes:true})) {
      if(project.isSymbolicLink())return false;
      if(!project.isDirectory())continue;
      const names=fs.readdirSync(path.join(root,project.name));
      if(names.includes(`${sessionId}.jsonl`)||names.includes(`${sessionId}.jsonl.zst`))return false;
    }
    return true;
  } catch { return false; }
}
// The hook alone owns the original per-PID record. Readers can add observations
// without replacing it; each derived record names the exact hook bytes it read.
const recordFile=(dataDir,pid)=>path.join(sessionsDir(dataDir),`${pid}.json`);
const derivedFile=(dataDir,pid)=>path.join(sessionsDir(dataDir),`${pid}.derived.json`);
const validRecord=(record,pid)=>record?.harness==='claude'&&record.pid===pid&&claudeSession(record.session_id);
function readHookSnapshot(dataDir,pid) {
  let bytes;
  try { bytes=fs.readFileSync(recordFile(dataDir,pid)); }
  catch(error) { return {key:error.code==='ENOENT'?null:undefined,record:null}; }
  try {
    const record=JSON.parse(bytes);
    return {key:createHash('sha256').update(bytes).digest('hex'),record:validRecord(record,pid)?record:null};
  } catch { return {key:undefined,record:null}; }
}
// Keep positive transcript observations separate from the replaceable refresh.
// The exact filename binds the observation to its process, session, config and
// hook bytes. Superseded evidence cannot shadow or be adopted by a newer hook.
const hasHookGeneration=record=>typeof record?.hook_generation==='string'&&/^[a-f0-9]{32}$/.test(record.hook_generation);
function transcriptEvidenceFile(dataDir,hook,record) {
  if(hook.key===undefined||!record||!knownStart(record.proc_start)||!record.config_dir)return null;
  if(hook.key!==null&&(!hasHookGeneration(hook.record)||hook.record.session_id!==record.session_id||
    processRecordState(hook.record.proc_start,record.proc_start)!=='running'))return null;
  const key=createHash('sha256').update(JSON.stringify([
    record.pid,String(record.proc_start),record.session_id,record.config_dir,hook.key,
  ])).digest('hex');
  return path.join(sessionsDir(dataDir),'transcript-evidence',key);
}
const unknownTranscriptEvidence=record=>({...record,transcript_seen:false,transcript_evidence:'unknown'});
function transcriptMarkerState(evidence) {
  try {
    const stat=fs.lstatSync(evidence);
    return stat.isFile()&&stat.size===0?'present':'unknown';
  } catch(error) { return error.code==='ENOENT'?'absent':'unknown'; }
}
function withTranscriptEvidence(dataDir,hook,record) {
  if(!record||record.transcript_seen)return record;
  const evidence=transcriptEvidenceFile(dataDir,hook,record);
  if(!evidence)return record;
  const state=transcriptMarkerState(evidence);
  return state==='present'?{...record,transcript_seen:true}:state==='unknown'?unknownTranscriptEvidence(record):record;
}
function rememberTranscript(evidence) {
  // Creation of this empty, private marker is the only transition; a stale
  // writer cannot replace positive evidence with a negative observation.
  try {
    fs.mkdirSync(path.dirname(evidence),{recursive:true,mode:0o700});
    fs.writeFileSync(evidence,'',{flag:'wx',mode:0o600});
  } catch(error) { if(error.code!=='EEXIST')return false; }
  return transcriptMarkerState(evidence)==='present';
}
function readRecordSnapshot(dataDir,pid) {
  // Reading the hook second makes any already-committed replacement invalidate old derived data.
  const derived=readJson(derivedFile(dataDir,pid)), hook=readHookSnapshot(dataDir,pid);
  let record=hook.key!==undefined&&derived?.from===hook.key&&validRecord(derived.record,pid)
    ?derived.record:hook.record;
  if(record&&record!==hook.record) {
    const primary=hook.record?.session_id===record.session_id&&hook.record.config_dir===record.config_dir
      &&processRecordState(hook.record.proc_start,record.proc_start)==='running'?hook.record:null;
    // A projection is not historical proof. Pre-generation marker names could
    // have bound two byte-identical hooks, and even modern derived booleans
    // must not hide an unreadable witness. The original hook can attest itself.
    record={...record,transcript_seen:!!primary?.transcript_seen};
    if(hook.record&&!hasHookGeneration(hook.record))record.transcript_path=primary?.transcript_path??null;
  }
  return {key:hook.key,authority:hook.record,record:withTranscriptEvidence(dataDir,hook,record)};
}
export function readRecords(dataDir) {
  let names=[];
  try { names=fs.readdirSync(sessionsDir(dataDir)); } catch { return []; }
  const pids=new Set(names.map(name=>/^(\d+)(?:\.derived)?\.json$/.exec(name)?.[1]).filter(Boolean).map(Number).filter(Number.isSafeInteger));
  return [...pids].map(pid=>readRecordSnapshot(dataDir,pid).record).filter(Boolean);
}
function saveRecord(dataDir,record) { writePrivate(recordFile(dataDir,record.pid),JSON.stringify(record)+'\n'); return record; }

// The requester hosts the bridge knows by command name: the CLI harnesses in the client table
// (src/requester-client-profile.mjs), by the name their process runs under. Desktop apps are not named here.
const CLI_HOSTS=new Set(['claude','codex','gemini','opencode']);
const RUNTIMES=new Set(['node','bun','deno']);
const normaliseName=value=>path.basename(value??'').toLowerCase().replace(/\.(exe|cmd|bat|js|mjs|cjs)$/,'');
/** The host a process runs as, by command name. A harness shipped as a JS entry runs under a runtime
 *  (`node .../codex.js`), so when argv[0] is a runtime, argv[1]'s basename is classified the same way. */
function hostName(pid) {
  const args=commandArgs(pid), name=normaliseName(args[0]);
  if(RUNTIMES.has(name)&&args[1]) { const entry=normaliseName(args[1]); if(CLI_HOSTS.has(entry)) return entry; }
  return name;
}
/** A bridge record marks this process only when it was written for this incarnation of the pid: a record left by an
 *  exited Claude Code process must not class the process that reused its pid. */
function bridgeRecordMatches(dataDir,pid) {
  const {record}=readRecordSnapshot(dataDir,pid);
  return !!record
    &&processRecordState(record.proc_start,processStart(pid))==='running';
}
/** Claude Code's own per-process session file, trusted only as far as it can be checked: a pid or process-start it
 *  carries must agree with this process. Callers check the command name first, so a file left on a reused pid never
 *  overrides a recognised non-Claude host. */
function claudeSessionFileMatches(env,pid) {
  const file=path.join(claudeHome(env),'sessions',`${pid}.json`);
  if(!fs.existsSync(file)) return false;
  const record=readJson(file);
  if(!record||typeof record!=='object') return false;
  if(record.pid!==undefined&&record.pid!==pid) return false;
  // Claude Code writes procStart (the /proc start time, the same value processStart reads); older names are accepted too.
  const start=record.procStart??record.proc_start??record.process_start;
  return processRecordState(start,processStart(pid))==='running';
}

/** The nearest ancestor that is a requester host, of any kind, or null. The walk stops there: a host started from
 *  another host's terminal is the session that asked, so a Claude Code session above it must not take its results.
 *  A Claude Code process is marked by a bridge record, by Claude Code's own per-process session file, or by name;
 *  another CLI harness is marked by name. Shells and other processes between are walked through. */
function nearestHost(dataDir,start=process.pid,env=process.env) {
  for(let pid=parentOf(start),depth=0;pid&&pid>1&&depth<16;pid=parentOf(pid),depth++) {
    // The command name decides first: a recognised non-Claude host wins over any per-pid file, which may be stale
    // from an exited Claude Code process whose pid this process reused.
    const name=hostName(pid);
    if(CLI_HOSTS.has(name)) return {pid,harness:name};
    if(bridgeRecordMatches(dataDir,pid)) return {pid,harness:'claude'};
    // Claude Code keeps its own record per process; checked as far as its contents allow.
    if(claudeSessionFileMatches(env,pid)) return {pid,harness:'claude'};
  }
  return null;
}

/** The nearest host ancestor when it is a Claude Code process, else null: when another host asked, there is no
 *  Claude session to record or resume, however far up a Claude Code process sits. */
export function claudeAncestor(dataDir,start=process.pid,env=process.env) {
  const host=nearestHost(dataDir,start,env);
  return host?.harness==='claude'?host.pid:null;
}

/** Called by the SessionStart hook (through `dalan wake record`): the session this Claude Code process now runs. */
export function recordSession(dataDir,{pid,sessionId,transcriptPath=null,cwd=null,configDir=null,env=process.env,now=Date.now()}) {
  if(!Number.isSafeInteger(pid)||!claudeSession(sessionId)) throw new Error('invalid session record');
  const config=configDir||claudeHome(env), explicit=!!configDir;
  const absolute=value=>typeof value==='string'&&path.isAbsolute(value)&&value.length<4096?value:null;
  const found=config&&locateTranscript(config,sessionId);
  // A caller may only name a transcript that Claude Code itself would write: <config>/projects/**/<session>.jsonl. A cwd must exist.
  const projects=path.join(path.resolve(config||claudeHome(env)),'projects')+path.sep, named=absolute(transcriptPath);
  const insideProjects=named&&path.resolve(named).startsWith(projects)&&path.basename(named)===`${sessionId}.jsonl`;
  const isDir=value=>{ try { return fs.statSync(value).isDirectory(); } catch { return false; } };
  const transcript=(insideProjects?named:null)??found?.file??null;
  return saveRecord(dataDir,{harness:'claude',session_id:sessionId,pid,proc_start:processStart(pid),cwd:absolute(cwd)&&isDir(cwd)?cwd:null,
    config_dir:absolute(config),config_explicit:explicit,home:absolute(callerHome(env)),
    transcript_path:transcript,transcript_seen:!!(transcript&&fs.existsSync(transcript)),source:'hook',written_at:now,
    hook_generation:randomBytes(16).toString('hex')});
}

/** The session this MCP server runs under, or null. CLAUDE_CODE_SESSION_ID comes first (the sibling consumer uses the same
 *  order) and the hook record is the fallback when the variable is absent — except that a valid hook record for the
 *  nearest Claude process naming a different session wins: a nested Claude Code process can inherit an outer
 *  session's variable, and its own record is the session that asked. Either way the record is refreshed. */
export function currentSession({dataDir,env=process.env,cwd=process.cwd(),now=Date.now(),start=process.pid}) {
  const pid=claudeAncestor(dataDir,start,env);
  if(!pid) return null;
  const {key,authority,record:saved}=readRecordSnapshot(dataDir,pid), procStart=processStart(pid);
  const fromEnv=claudeSession(env.CLAUDE_CODE_SESSION_ID);
  // R-32-P2: a record is tied to this incarnation of the pid only when the process start can be read and matches. With no
  // process table to read it from (no /proc, no ps), a record left by an exited Claude Code process on a reused pid looks
  // the same. A recognized current host can still use the environment, but never inherit stale record metadata.
  const hook=saved&&saved.harness==='claude'&&saved.pid===pid&&claudeSession(saved.session_id)
    &&processRecordState(saved.proc_start,procStart)==='running'?saved:null;
  const sessionId=hook&&fromEnv&&hook.session_id!==env.CLAUDE_CODE_SESSION_ID?hook.session_id
    :fromEnv?env.CLAUDE_CODE_SESSION_ID:hook?.session_id;
  if(!sessionId) return null;
  const same=hook&&hook.session_id===sessionId?hook:null;
  // A matching hook owns fields it actually observed. A refresh can repair
  // missing legacy fields and add transcript observations, not replace the
  // hook's config, cwd or home with potentially inherited caller values.
  const primary=authority?.source==='hook'&&authority.session_id===sessionId
    &&processRecordState(authority.proc_start,procStart)==='running'?authority:null;
  const hookConfig=typeof primary?.config_explicit==='boolean'?primary.config_dir:null;
  const explicit=hookConfig?primary.config_explicit:!!env.CLAUDE_CONFIG_DIR||same?.config_explicit===true;
  const config=hookConfig||env.CLAUDE_CONFIG_DIR||(same?.config_explicit===true?same.config_dir:claudeHome(env));
  const found=locateTranscript(config,sessionId);
  const sameConfig=same?.config_dir===config?same:null;
  const primaryConfig=primary?.config_dir===config?primary:null;
  const derived={harness:'claude',session_id:sessionId,pid,proc_start:procStart,cwd:primary?.cwd||same?.cwd||cwd,
    config_dir:config,config_explicit:explicit,home:primary?.home||callerHome(env),
    transcript_path:primaryConfig?.transcript_path??found?.file??sameConfig?.transcript_path??null,transcript_seen:!!(found||primaryConfig?.transcript_seen||sameConfig?.transcript_seen),
    source:same?same.source:fromEnv?'env':'hook',written_at:now};
  const hookSnapshot={key,record:authority};
  const evidence=transcriptEvidenceFile(dataDir,hookSnapshot,derived);
  let result=derived;
  if(evidence&&!primaryConfig?.transcript_seen) {
    const state=transcriptMarkerState(evidence);
    if(state==='unknown'||(state==='absent'&&found&&
        processRecordState(procStart,processStart(pid))==='running'&&!rememberTranscript(evidence))) {
      result=unknownTranscriptEvidence(derived);
    }
  }
  if(key!==undefined&&result.transcript_evidence!=='unknown')
    writePrivate(derivedFile(dataDir,pid),JSON.stringify({from:key,record:derived})+'\n');
  const latest=readHookSnapshot(dataDir,pid);
  if(latest.key===key) return withTranscriptEvidence(dataDir,latest,result);
  // Do not return the stale projection if SessionStart committed during this refresh.
  return latest.record&&processRecordState(latest.record.proc_start,procStart)==='running'
    ?withTranscriptEvidence(dataDir,latest,latest.record):null;
}

// The per-binding gate of automatic continuation (v3 Amendment 5 item 2, v3:60; falsifier v3:63). A binding's route may start a turn
// only while host receipt, the paired installation and its incarnation, and quiet hours are live for that route, and a W2.4 pass
// is recorded for them. Item 2 also refuses while presence is required and the only presence source is the unqualified session
// hook. The bridge's Store answers each part (`parts` of src/w2-wake-service.mjs); a part with no answer, or one that
// throws, is not live. The release switch (src/w2-auto-continuation.mjs, v3:62) is a separate gate and never lifts this one.
export const CONTINUATION_PARTS=Object.freeze({host_receipt:'host_receipt_not_live',installation:'installation_not_live',
  quiet_hours:'quiet_hours_not_live',presence:'presence_source_unqualified',w24_receipt:'w24_receipt_missing'});
export function continuationPartsLive(binding,parts=null) {
  const route=typeof binding==='string'?binding:binding?.route;
  if(typeof route!=='string'||!route) return {ok:false,reason:'binding_unknown'};
  for(const [part,reason] of Object.entries(CONTINUATION_PARTS)) {
    let answer=null;
    try { answer=typeof parts?.[part]==='function'?parts[part](route):null; } catch { answer=null; }
    if(answer?.ok!==true) return {ok:false,reason,...(typeof answer?.reason==='string'?{detail:answer.detail??answer.reason}:{})};
  }
  return {ok:true};
}
export const CONTINUATION_UNAVAILABLE='continuation_unavailable';
export const continuationUnavailableDetail='w2_not_live_on_this_bridge';
export const continuationUnavailableReason=`continuation_unavailable:${continuationUnavailableDetail}: automatic continuation is not set up on this bridge (it needs a sealed owner policy, a paired installation, a recorded W2.4 pass and dalan wake on); the result stays in your inbox`;

// Where a result belongs is separate from whether Dalan may start a turn there. The binding is always recorded; the W2 gates
// (owner switch, policy, installation, quiet hours, caps) decide at reserve time and leave a refused wake in the inbox.
export const RETURN_BINDING_NO_SESSION='no_calling_session';
export const RETURN_BINDING_OPTED_OUT='caller_opted_out';
export const RETURN_BINDING_NOT_A_SESSION='consumer_not_a_session';
export const RETURN_BINDING_NOT_RESUMABLE='session_not_resumable';
export const RETURN_BINDING_WAITING='caller_is_waiting';
export const RETURN_BINDING_W2='w2_inbox_return';
export const RETURN_BINDING_REASONS=Object.freeze([RETURN_BINDING_NO_SESSION,RETURN_BINDING_OPTED_OUT,RETURN_BINDING_NOT_A_SESSION,
  RETURN_BINDING_NOT_RESUMABLE,RETURN_BINDING_WAITING,RETURN_BINDING_W2,'native_follower_exclusive']);

/** The default binding of a submit that names no destination: the session its consumer names (session:<harness>:<id> becomes
 *  resume:<harness>:<id>). Anything else has no binding and says why. A caller that reads the result in the same call is not
 *  bound (it would be woken for a result it already has), and a W2 inbox return keeps the inbox-only route it asked for. */
export function defaultReturnBinding({consumer=null,callerWaiting=false,w2Return=false}={}) {
  if(w2Return) return {route:null,reason:RETURN_BINDING_W2};
  if(callerWaiting) return {route:null,reason:RETURN_BINDING_WAITING};
  if(typeof consumer!=='string'||!consumer) return {route:null,reason:RETURN_BINDING_NO_SESSION};
  const named=/^session:([a-z][a-z0-9-]{0,31}):(.+)$/.exec(consumer);
  if(!named) return {route:null,reason:RETURN_BINDING_NOT_A_SESSION};
  return parseResumeAddress(`${named[1]}:${named[2]}`)?{route:`resume:${named[1]}:${named[2]}`}:{route:null,reason:RETURN_BINDING_NOT_RESUMABLE};
}

/** What a submit receipt says about where the result belongs: the recorded route, or why there is none, and that the result
 *  waits in the inbox for its consumer either way. Never a silent none. */
export const returnBindingReceipt=({delivery,consumer,reason})=>({
  route:!delivery||delivery==='none'?null:delivery,
  ...(!delivery||delivery==='none'?{reason:reason??RETURN_BINDING_OPTED_OUT}:{}),
  result_waits:{inbox:true,consumer:consumer??null},
});

/** Whether an exact result route can ever start an automatic turn; other routes keep the result in the inbox. */
export function wakeRouteDecision(route,{dataDir}) {
  if(typeof route!=='string'||!route.startsWith('resume:'))return {route,mode:null};
  const target=parseResumeAddress(route.slice(7));
  if(target?.harness!=='claude')return {route:'none',mode:'inbox_only',reason:'session_not_resumable'};
  const inspected=inspectClaudeSession({dataDir,sessionId:target.sessionId});
  if(inspected.sessionClass==='terminal')return {route,mode:null};
  return inspected.sessionClass==='non-terminal'
    ?{route:'none',mode:'native_followed',reason:'native_follower_exclusive'}
    :{route:'none',mode:'inbox_only',reason:'session_not_resumable'};
}

/** A recognized terminal session may be bound even with wake off; all other automatic return routes stay in the inbox. */
export function callerWakeDecision({returnTo,dataDir,env=process.env,cwd,start}) {
  if(returnTo!==undefined&&returnTo!=='none'&&!(returnTo.startsWith('resume:')&&parseResumeAddress(returnTo.slice(7))))throw new Error('invalid return_to');
  // Refresh a record only using the actual calling session, never an explicit target supplied by the caller.
  const session=returnTo==='none'?null:currentSession({dataDir,env,cwd,start});
  if(returnTo===undefined&&!session) {
    // No session of our own: when the nearest host is another harness, the job is inbox-only and the receipt says
    // why, the same reason an uninspectable route gets. No host at all keeps the caller's no-session reason.
    const host=nearestHost(dataDir,start,env);
    if(host&&host.harness!=='claude') return {route:'none',mode:'inbox_only',reason:RETURN_BINDING_NOT_RESUMABLE};
  }
  const route=returnTo??(session?`resume:claude:${session.session_id}`:'none');
  return wakeRouteDecision(route,{dataDir});
}
export function returnRoute(options) {return callerWakeDecision(options).route;}

// --- the inspector the bridge hands to the resume destination --------------------------------------------------------------
/** The first transcript record that names an entrypoint is the launch declaration, not later resumed turns or submit-time
 *  environment. Claude Code writes metadata records first (custom-title, session-owner, queue-operation) that carry none;
 *  a user or assistant record without one fails closed. */
// Three-state session class (W2cont P2-3): 'terminal' (first entrypoint is cli), 'non-terminal' (a host positively
// follows it: first entrypoint is something else), or 'unknown' (cannot tell: no transcript, compressed, unreadable,
// or no entrypoint within the window). Unknown is not native-followed; it is simply not resumable.
function sessionClassOf(file,configDir,sessionId) {
  let fd;
  try {
    const projects=fs.realpathSync(path.join(configDir,'projects'));
    const real=fs.realpathSync(file);
    if(!real.startsWith(projects+path.sep)||path.basename(real)!==`${sessionId}.jsonl`)return 'unknown';
    fd=fs.openSync(real,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    if(!fs.fstatSync(fd).isFile())return 'unknown';
    const buffer=Buffer.alloc(1<<16),length=fs.readSync(fd,buffer,0,buffer.length,0);
    const lines=buffer.toString('utf8',0,length).split('\n');
    // A last line cut off by the 64 KiB window is not read.
    if(length===buffer.length)lines.pop();
    for(const line of lines) {
      let row; try { row=JSON.parse(line); } catch { continue; }
      if(!row||typeof row!=='object') continue;
      if(Object.hasOwn(row,'entrypoint')) return row.entrypoint==='cli'?'terminal':typeof row.entrypoint==='string'?'non-terminal':'unknown'; // W2cont-R14: a null/non-string entrypoint proves nothing
      // A conversation record without an entrypoint has no launch declaration: cannot tell, fail closed as unknown.
      if(row.type==='user'||row.type==='assistant') return 'unknown';
    }
    return 'unknown';
  } catch {return 'unknown';} finally {if(fd!==undefined)fs.closeSync(fd);}
}
function firstRecordTime(file) {
  let fd;
  try {
    fd=fs.openSync(file,'r');
    const buffer=Buffer.alloc(1<<16), length=fs.readSync(fd,buffer,0,buffer.length,0);
    for(const line of buffer.toString('utf8',0,length).split('\n')) {
      try { const time=Date.parse(JSON.parse(line).timestamp); if(Number.isFinite(time)) return time; } catch {}
    }
  } catch {} finally { if(fd!==undefined) fs.closeSync(fd); }
  return null;
}
/** active: the process that held the session has exited and its transcript can be resumed.
 *  deleted: a record for exactly this session says its transcript existed, and it is gone from the whole config folder.
 *  running, unknown: keep the wake pending. Only a positive match of a deletion may end it. */
export function inspectClaudeSession({dataDir,sessionId,sessionRecords=readRecords,observe=recordedProcessState}) {
  const records=sessionRecords(dataDir).filter(r=>r.session_id===sessionId), record=records.sort((a,b)=>b.written_at-a.written_at)[0];
  if(!record) return {state:'unknown',sessionClass:'unknown'};
  const found=record.transcript_path&&fs.existsSync(record.transcript_path)?{file:record.transcript_path}:
    record.config_dir?locateTranscript(record.config_dir,sessionId):null;
  const sessionClass=found&&!found.compressed?sessionClassOf(found.file,record.config_dir,sessionId):'unknown';
  // nativeFollower is only the positive non-terminal proof; unknown leaves it undefined, never true.
  const nativeFollower=sessionClass==='non-terminal'?true:sessionClass==='terminal'?false:undefined;
  // One session can have a record per process: any live one means it is running, not only the newest.
  const processes=records.map(r=>observe(r.pid,r.proc_start));
  if(processes.includes('running')) return {state:'running',sessionClass,nativeFollower};
  // Missing proof is neither a running session nor permission to start one.
  if(processes.includes('unknown')||record.transcript_evidence==='unknown') return {state:'unknown',sessionClass,nativeFollower};
  if(!found) return {state:record.transcript_seen&&transcriptAbsenceKnown(record.config_dir,sessionId)?'deleted':'unknown',sessionClass,nativeFollower};
  if(found.compressed) return {state:'unknown',sessionClass,nativeFollower};
  const createdAt=firstRecordTime(found.file);
  return createdAt===null?{state:'unknown',sessionClass,nativeFollower}:{state:'active',sessionClass,nativeFollower,createdAt,record:{cwd:record.cwd,config_dir:record.config_dir,config_explicit:record.config_explicit,home:record.home,transcript_path:found.file}};
}

// The submit-side test for treating a resume route as quiet. With wake confirmed off for the harness nothing can start a turn there,
// so the route is the inbox. With wake on, only a session recorded here is quiet. Wake itself is still gated at reserve time.
// `wakeOn(harness)` is the owner's switch as the bridge Store holds it (v3:463: one Store owns current authorization); no file copy.
// The read has three answers: true (on), false (confirmed off) and null (could not be read, or no authority was given). The wake gate
// starts only on true; the quiet test calls a route quiet on confirmed off, never on null (R-065).
const readSwitch=(wakeOn,harness)=>{ try { if(typeof wakeOn!=='function') return null; const on=wakeOn(harness); return on===true?true:on===false?false:null; } catch { return null; } };
const switchOn=(wakeOn,harness)=>readSwitch(wakeOn,harness)===true;
export const resumeIsQuiet=({wakeOn,dataDir,harness,sessionId})=>switchOn(wakeOn,harness)&&
  readRecords(dataDir).some(r=>r.harness===harness&&r.session_id===sessionId);
export const returnRouteIsQuiet=({wakeOn,dataDir,harness,sessionId})=>{
  const on=readSwitch(wakeOn,harness);
  return on===null?false:on===false||resumeIsQuiet({wakeOn:()=>true,dataDir,harness,sessionId});
};

/** The wake gate the resume destination calls: the owner's switch in the Store, then the per-binding gate for the row's route.
 *  Permits, caps, the window and every typed refusal are the Store ledger's (store.w2Effects.reserve), called by the destination. */
export function createWakeGate({wakeOn,parts}) {
  return {
    check(row) {
      const address=resumeRouteOf(row), harness=String(address??'').split(':',1)[0];
      if(!switchOn(wakeOn,harness)) return {ok:false,reason:'wake on result is off for this harness'};
      const live=continuationPartsLive(address?`resume:${address}`:null,parts);
      if(!live.ok) return {ok:false,reason:`${continuationUnavailableReason} (${live.reason}${live.detail?`:${live.detail}`:''})`};
      return {ok:true};
    },
  };
}
