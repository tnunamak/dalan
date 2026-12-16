// Wake on result: which Claude Code session asked for a job and whether it can be resumed now. Plain files in the bridge folders;
// no network, no model. How often a wake may spend the owner's plan is not decided here: the Store's W2 action ledger
// (src/w2-effects.mjs, v3:347/360) owns every permit and counter. The bridge, the MCP server, the hook and the CLI share this.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseResumeAddress, resumeRouteOf, validResumeSession } from './destinations/index.mjs';

const claudeSession=id=>validResumeSession('claude',id);
export const wakeDir=dataDir=>path.join(dataDir,'wake');
const sessionsDir=dataDir=>path.join(wakeDir(dataDir),'sessions');
export const wakeConfigFile=configDir=>path.join(configDir,'wake.json');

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
/** True while the process that was recorded is still the same process (a reused pid has a different start time). */
export function processAlive(pid,start) {
  if(!Number.isSafeInteger(pid)||pid<=0) return false;
  try { process.kill(pid,0); } catch(error) { if(error.code!=='EPERM') return false; }
  const now=processStart(pid);
  if(statFields(pid)?.[0]==='Z') return false;
  return !start||!now||String(now)===String(start);
}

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
const recordFile=(dataDir,pid)=>path.join(sessionsDir(dataDir),`${pid}.json`);
export function readRecords(dataDir) {
  let names=[];
  try { names=fs.readdirSync(sessionsDir(dataDir)); } catch { return []; }
  return names.filter(name=>/^\d+\.json$/.test(name)).map(name=>readJson(path.join(sessionsDir(dataDir),name)))
    .filter(r=>r&&r.harness==='claude'&&claudeSession(r.session_id)&&Number.isSafeInteger(r.pid));
}
function saveRecord(dataDir,record) { writePrivate(recordFile(dataDir,record.pid),JSON.stringify(record)+'\n'); return record; }

// The requester hosts the bridge knows by command name: the CLI harnesses in the client table
// (src/requester-client-profile.mjs), by the name their process runs under. Desktop apps are not named here.
const CLI_HOSTS=new Set(['claude','codex','gemini','opencode']);
const RUNTIMES=new Set(['node','bun','deno']);
const normaliseName=value=>path.basename(value??'').toLowerCase().replace(/\.(exe|cmd|bat|js|mjs|cjs)$/,'');
// Runtime argv grammar: flags that take the next argument as their value, per runtime, so that
// value is never mistaken for the entry script (and the entry after it is never skipped past).
// `--flag=value` is one token and needs no table entry. Optional-value flags (--inspect and kin)
// take no space-separated value, so the token after them is the entry. A flag in no table is
// treated the same way: where the grammar is ambiguous this fails toward inbox-only -- a following
// host name stops the ancestor walk instead of being skipped past to a Claude session that did
// not ask, at the cost of a wake that might have been kept.
const RUNTIME_VALUE_FLAGS={
  node:new Set(['-r','--require','--import','--loader','--experimental-loader','-C','--conditions',
    '--env-file','--env-file-if-exists','--title','--input-type','--cpu-prof-dir','--cpu-prof-name',
    '--cpu-prof-interval','--heap-prof-dir','--heap-prof-name','--heap-prof-interval','--diagnostic-dir',
    '--report-dir','--report-filename','--report-signal','--inspect-port','--inspect-publish-uid',
    '--max-old-space-size','--max-semi-space-size','--stack-size','--max-http-header-size',
    '--allow-fs-read','--allow-fs-write','--build-snapshot-config','--disable-proto','--disable-warning',
    '--dns-result-order','--experimental-default-type','--experimental-policy','--heapsnapshot-near-heap-limit',
    '--heapsnapshot-signal','--icu-data-dir','--openssl-config','--policy-integrity','--redirect-warnings',
    '--secure-heap','--secure-heap-min','--snapshot-blob','--test-concurrency','--test-name-pattern',
    '--test-reporter','--test-reporter-destination','--test-rerun-failures','--test-shard','--test-skip-pattern',
    '--test-timeout','--tls-cipher-list','--tls-keylog','--trace-event-categories','--trace-event-file-pattern',
    '--trace-rejections','--unhandled-rejections','--v8-pool-size','--watch-path']),
  bun:new Set(['-c','--config','--cwd','--env-file','--preload','-r','--require','--import','--conditions','-C',
    '--main-fields','--extension-order','--tsconfig-override','--define','-d','--external','--loader','--drop',
    '--target','--format','--port','--hostname','--max-http-header-size','--fetch-preconnect','--elide-lines',
    '--jsx-factory','--jsx-fragment','--jsx-import-source','--jsx-runtime']),
  deno:new Set(['-c','--config','--import-map','--lock','--cert','--env-file','--location','--log-level',
    '--seed','--v8-flags','--jobs','--filter','--ignore','--exclude','--reporter','--ext','--output','-o',
    '--target','--include']),
};
// Eval/print flags run code from the command line: there is no entry script, whatever the code names.
const RUNTIME_EVAL_FLAGS={node:new Set(['-e','--eval','-p','--print']),bun:new Set(['-e','--eval','-p','--print']),deno:new Set()};
const entryHost=(name,arg)=>{ const entry=normaliseName(arg); return CLI_HOSTS.has(entry)?entry:name; };
/** The host an argv runs as. A runtime may carry flags (and, for bun/deno only, a `run` subcommand)
 *  before the entry: `node --max-old-space-size=4096 .../codex.js`, `bun run codex` and
 *  `deno run .../gemini.js` are those hosts, not a shell to walk through. The first token left
 *  after flags and their values is the entry; if it names no known host the answer is the runtime
 *  and its arguments are never scanned, so a script argument naming a host invents nothing. */
export function hostNameFromArgs(args) {
  const name=normaliseName(args[0]);
  if(!RUNTIMES.has(name)) return name;
  const valueFlags=RUNTIME_VALUE_FLAGS[name], evalFlags=RUNTIME_EVAL_FLAGS[name];
  for(let i=1;i<args.length;i++) {
    const arg=args[i];
    if(arg==='--') return i+1<args.length?entryHost(name,args[i+1]):name;
    if(arg==='-') return name; // entry is stdin
    if(name!=='node'&&arg==='run') continue; // a subcommand only for bun and deno; for node it is the script
    if(name==='deno'&&arg==='eval') return name; // code from the command line, no entry script
    if(!arg.startsWith('-')) return entryHost(name,arg);
    const flag=arg.split('=',1)[0];
    if(evalFlags.has(flag)) return name;
    if(arg.includes('=')) continue;
    if(valueFlags.has(flag)) { i++; continue; } // skip the flag's value; it is never the entry
    // An attached short-flag value (-rfoo, -efoo) rides in the same token.
    if(/^-[a-zA-Z]/.test(arg)&&arg.length>2) {
      if(evalFlags.has(arg.slice(0,2))) return name;
      continue;
    }
    // A boolean or optional-value flag: the next token may be the entry, so do not consume it.
  }
  return name;
}
function hostName(pid) { return hostNameFromArgs(commandArgs(pid)); }
/** A bridge record marks this process only when it was written for this incarnation of the pid: a record left by an
 *  exited Claude Code process must not class the process that reused its pid. */
function bridgeRecordMatches(dataDir,pid) {
  const record=readJson(recordFile(dataDir,pid));
  return !!record&&record.harness==='claude'&&record.pid===pid&&claudeSession(record.session_id)
    &&String(record.proc_start??'')===String(processStart(pid)??'');
}
/** Claude Code's own per-process session file, trusted only as far as it can be checked: a pid or process-start it
 *  carries must agree with this process. Callers check the command name first, so a file left on a reused pid never
 *  overrides a recognised non-Claude host. */
function readClaudeSessionFile(env,pid) {
  const file=path.join(claudeHome(env),'sessions',`${pid}.json`);
  if(!fs.existsSync(file)) return null;
  const record=readJson(file);
  if(!record||typeof record!=='object') return {record:null,verified:false};
  if(record.pid!==undefined&&record.pid!==pid) return null;
  // Claude Code writes procStart (the /proc start time); older names are accepted too. That number is
  // only comparable where /proc gave it: elsewhere processStart is a date string a numeric procStart
  // can never equal, so the pid check above is all that can be checked there.
  const start=record.procStart??record.proc_start??record.process_start;
  const fields=statFields(pid);
  if(!sessionFileStartMatches(start,fields)) return null;
  return {record,verified:sessionFileStartVerified(start,fields)};
}
function claudeSessionFileMatches(env,pid) { return readClaudeSessionFile(env,pid)!==null; }
/** Whether a session file's recorded start agrees with this process. `fields` is the /proc stat
 *  fields (start time at 19), or null where /proc is unavailable (macOS): there a numeric start
 *  proves nothing either way, so it does not reject the file. Exported as the unit seam for the
 *  platform this host cannot fake. */
export function sessionFileStartMatches(start,fields) {
  if(start===undefined||start===null||!fields) return true;
  return String(start)===String(fields[19]??'');
}
/** Whether a session file's recorded start positively proves this incarnation of the pid, as
 *  opposed to merely not contradicting it. No /proc (macOS) or no recorded start is unverified:
 *  such a file may be stale on a reused pid, so it must not outrank the inherited env id (P2-3). */
export function sessionFileStartVerified(start,fields) {
  if(start===undefined||start===null||!fields) return false;
  return String(start)===String(fields[19]??'');
}
/** The session Claude Code's own per-process file names for this pid, read once (P3-5): {id,verified}
 *  when the file checks out against this process and names a valid session, else null. `verified`
 *  says whether the file's start positively matched this process (sessionFileStartVerified). */
function claudeSessionFileSession(env,pid) {
  const found=readClaudeSessionFile(env,pid);
  const id=found?.record?.sessionId??found?.record?.session_id;
  return claudeSession(id)?{id,verified:found.verified}:null;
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
    transcript_path:transcript,transcript_seen:!!(transcript&&fs.existsSync(transcript)),source:'hook',written_at:now});
}

/** The session this MCP server runs under, or null. CLAUDE_CODE_SESSION_ID comes first (the sibling consumer uses the same
 *  order) and the hook record is the fallback when the variable is absent — except that a valid hook record for the
 *  nearest Claude process naming a different session wins: a nested Claude Code process can inherit an outer
 *  session's variable, and its own record is the session that asked. Either way the record is refreshed. */
export function currentSession({dataDir,env=process.env,cwd=process.cwd(),now=Date.now(),start=process.pid}) {
  const pid=claudeAncestor(dataDir,start,env);
  if(!pid) return null;
  const saved=readJson(recordFile(dataDir,pid));
  const hook=saved&&saved.pid===pid&&claudeSession(saved.session_id)&&String(saved.proc_start??'')===String(processStart(pid)??'')?saved:null;
  const fromEnv=claudeSession(env.CLAUDE_CODE_SESSION_ID);
  // With no hook record, an inherited variable is not proof on its own: the nearest process's own
  // session file names its session, and a bridge record that puts the variable's session on a
  // different live process means the variable was inherited from that session, not this one.
  const file=hook?null:claudeSessionFileSession(env,pid);
  const fileSession=file?.id??null;
  // P3-6: a record with no start proves nothing about which incarnation holds the env session:
  // processAlive is pid-only then, so it must not count as proof the session lives elsewhere.
  const envElsewhere=fromEnv&&!hook&&readRecords(dataDir).some(r=>r.session_id===env.CLAUDE_CODE_SESSION_ID
    &&r.pid!==pid&&r.proc_start&&processAlive(r.pid,r.proc_start));
  // P2-3: the sessions file beats the inherited env id only when its start was positively
  // verified against this process. Unverified (no /proc, or no start recorded) it may be a stale
  // file on a reused pid, so the env id is kept; with no env id the file still names the session.
  const sessionId=hook&&fromEnv&&hook.session_id!==env.CLAUDE_CODE_SESSION_ID?hook.session_id
    :fileSession&&fromEnv&&fileSession!==env.CLAUDE_CODE_SESSION_ID?(file.verified?fileSession:env.CLAUDE_CODE_SESSION_ID)
    :envElsewhere?fileSession
    :fromEnv?env.CLAUDE_CODE_SESSION_ID:hook?.session_id??fileSession;
  if(!sessionId) return null;
  const same=hook&&hook.session_id===sessionId?hook:null;
  // A config folder named by CLAUDE_CONFIG_DIR, here or in the hook's record, wins. Otherwise it is the caller's ~/.claude, which
  // also repairs a record written before the caller's HOME was kept.
  const explicit=!!env.CLAUDE_CONFIG_DIR||same?.config_explicit===true;
  const config=env.CLAUDE_CONFIG_DIR||(same?.config_explicit===true?same.config_dir:claudeHome(env));
  const found=locateTranscript(config,sessionId);
  return saveRecord(dataDir,{harness:'claude',session_id:sessionId,pid,proc_start:processStart(pid),cwd:same?.cwd||cwd,
    config_dir:config,config_explicit:explicit,home:callerHome(env),
    transcript_path:found?.file??same?.transcript_path??null,transcript_seen:!!(found||same?.transcript_seen),
    source:same?same.source:fromEnv&&sessionId===env.CLAUDE_CODE_SESSION_ID?'env':fileSession?'session-file':'hook',written_at:now});
}

// Automatic continuation runs only through the W2 parts (v3 Amendment 5, lifted 12-14): host receipt, the paired
// installation and quiet hours (src/w2-wake-service.mjs). The parts are built, so a requester may put its session on a job once
// the owner turned wake on; the bridge then checks its Store on every start (`createWakeGate({qualified})` and
// `w2Wake.live()`), and anything not live there leaves the result in the inbox.
export const continuationPartsLive=()=>true;
export const CONTINUATION_UNAVAILABLE='continuation_unavailable';
export const continuationUnavailableDetail='w2_not_live_on_this_bridge';
export const continuationUnavailableReason=`continuation_unavailable:${continuationUnavailableDetail}: automatic continuation is not set up on this bridge (it needs a sealed owner policy, a paired installation and dalan wake on); the result stays in your inbox`;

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
export function inspectClaudeSession({dataDir,sessionId}) {
  const records=readRecords(dataDir).filter(r=>r.session_id===sessionId), record=records.sort((a,b)=>b.written_at-a.written_at)[0];
  if(!record) return {state:'unknown',sessionClass:'unknown'};
  const found=record.transcript_path&&fs.existsSync(record.transcript_path)?{file:record.transcript_path}:
    record.config_dir?locateTranscript(record.config_dir,sessionId):null;
  const sessionClass=found&&!found.compressed?sessionClassOf(found.file,record.config_dir,sessionId):'unknown';
  // nativeFollower is only the positive non-terminal proof; unknown leaves it undefined, never true.
  const nativeFollower=sessionClass==='non-terminal'?true:sessionClass==='terminal'?false:undefined;
  // One session can have a record per process: any live one means it is running, not only the newest.
  if(records.some(r=>processAlive(r.pid,r.proc_start))) return {state:'running',sessionClass,nativeFollower};
  if(!found) {
    const readable=record.config_dir&&fs.existsSync(path.join(record.config_dir,'projects'));
    return {state:record.transcript_seen&&readable?'deleted':'unknown',sessionClass,nativeFollower};
  }
  if(found.compressed) return {state:'unknown',sessionClass,nativeFollower};
  const createdAt=firstRecordTime(found.file);
  return createdAt===null?{state:'unknown',sessionClass,nativeFollower}:{state:'active',sessionClass,nativeFollower,createdAt,record:{cwd:record.cwd,config_dir:record.config_dir,config_explicit:record.config_explicit,home:record.home,transcript_path:found.file}};
}

// The submit-side test for treating a resume route as quiet. With wake off for the harness nothing can start a turn there, so the
// route is the inbox. With wake on, only a session recorded here is quiet. Wake itself is still gated at reserve time.
export const resumeIsQuiet=({configDir,dataDir,harness,sessionId})=>wakeEnabled(configDir,harness)&&
  readRecords(dataDir).some(r=>r.harness===harness&&r.session_id===sessionId);
export const returnRouteIsQuiet=({configDir,dataDir,harness,sessionId})=>!wakeEnabled(configDir,harness)||resumeIsQuiet({configDir,dataDir,harness,sessionId});

// --- the owner's switch ---------------------------------------------------------------------------------------------------
export function readWakeConfig(configDir) {
  const saved=readJson(wakeConfigFile(configDir))??{};
  return {harnesses:Object.fromEntries(Object.entries(saved.harnesses??{}).filter(([,v])=>v?.enabled===true).map(([k])=>[k,{enabled:true}]))};
}
export const wakeEnabled=(configDir,harness)=>readWakeConfig(configDir).harnesses[harness]?.enabled===true;
export function setWake(configDir,harness,enabled) {
  if(!/^[a-z][a-z0-9-]{0,31}$/.test(harness)) throw new Error('invalid harness name');
  const saved=readJson(wakeConfigFile(configDir))??{};
  const harnesses={...saved.harnesses,[harness]:{enabled:!!enabled,changed_at:new Date().toISOString()}};
  writePrivate(wakeConfigFile(configDir),JSON.stringify({...saved,harnesses},null,2)+'\n');
}

/** The wake gate the resume destination calls. It only reads the owner's switch and the interim refusal. Permits, caps, the
 *  window and every typed refusal are the Store ledger's (store.w2Effects.reserve), called by the destination. */
export function createWakeGate({configDir,qualified=continuationPartsLive}) {
  const harnessOf=row=>String(resumeRouteOf(row)??'').split(':',1)[0];
  return {
    check(row) {
      if(!qualified()) return {ok:false,reason:continuationUnavailableReason};
      if(!wakeEnabled(configDir,harnessOf(row))) return {ok:false,reason:'wake on result is off for this harness'};
      return {ok:true};
    },
  };
}
