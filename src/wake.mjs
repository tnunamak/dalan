// Wake on result: which Claude Code session asked for a job and whether it can be resumed now. Plain files in the bridge folders;
// no network, no model. How often a wake may spend the owner's plan is not decided here: the Store's W2 action ledger
// (src/w2-effects.mjs, v3:347/360) owns every permit and counter. The bridge, the MCP server, the hook and the CLI share this.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseResumeAddress, validResumeSession } from './destinations/index.mjs';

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
function commandName(pid) {
  try { return path.basename(fs.readFileSync(`/proc/${pid}/cmdline`,'utf8').split('\0')[0]); }
  catch { return path.basename(ps(pid,'comm')); }
}
/** True while the process that was recorded is still the same process (a reused pid has a different start time). */
export function processAlive(pid,start) {
  if(!Number.isSafeInteger(pid)||pid<=0) return false;
  try { process.kill(pid,0); } catch(error) { if(error.code!=='EPERM') return false; }
  const now=processStart(pid);
  if(statFields(pid)?.[0]==='Z') return false;
  return !start||!now||String(now)===String(start);
}

// --- session records -------------------------------------------------------------------------------------------------
const claudeHome=env=>env.CLAUDE_CONFIG_DIR||path.join(env.HOME||os.homedir(),'.claude');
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

/** The nearest ancestor that is a Claude Code process: one that has a record, else one named claude. */
export function claudeAncestor(dataDir,start=process.pid,env=process.env) {
  let named=null;
  for(let pid=parentOf(start),depth=0;pid&&pid>1&&depth<16;pid=parentOf(pid),depth++) {
    if(fs.existsSync(recordFile(dataDir,pid))) return pid;
    // Claude Code keeps its own record per process; either that or the name marks the process.
    if(!named&&(commandName(pid)==='claude'||fs.existsSync(path.join(claudeHome(env),'sessions',`${pid}.json`)))) named=pid;
  }
  return named;
}

/** Called by the SessionStart hook (through `dalan wake record`): the session this Claude Code process now runs. */
export function recordSession(dataDir,{pid,sessionId,transcriptPath=null,cwd=null,configDir=null,env=process.env,now=Date.now()}) {
  if(!Number.isSafeInteger(pid)||!claudeSession(sessionId)) throw new Error('invalid session record');
  const config=configDir||null;
  const absolute=value=>typeof value==='string'&&path.isAbsolute(value)&&value.length<4096?value:null;
  const found=config&&locateTranscript(config,sessionId);
  // A caller may only name a transcript that Claude Code itself would write: <config>/projects/**/<session>.jsonl. A cwd must exist.
  const projects=path.join(path.resolve(config||claudeHome(env)),'projects')+path.sep, named=absolute(transcriptPath);
  const insideProjects=named&&path.resolve(named).startsWith(projects)&&path.basename(named)===`${sessionId}.jsonl`;
  const isDir=value=>{ try { return fs.statSync(value).isDirectory(); } catch { return false; } };
  const transcript=(insideProjects?named:null)??found?.file??null;
  return saveRecord(dataDir,{harness:'claude',session_id:sessionId,pid,proc_start:processStart(pid),cwd:absolute(cwd)&&isDir(cwd)?cwd:null,
    config_dir:absolute(config),transcript_path:transcript,transcript_seen:!!(transcript&&fs.existsSync(transcript)),
    source:'hook',written_at:now});
}

/** The session this MCP server runs under, or null. CLAUDE_CODE_SESSION_ID comes first (the sibling consumer uses the same
 *  order); the hook record is the fallback when the variable is absent. Either way the record is refreshed so the bridge can read it. */
export function currentSession({dataDir,env=process.env,cwd=process.cwd(),now=Date.now(),start=process.pid}) {
  const pid=claudeAncestor(dataDir,start);
  if(!pid) return null;
  const saved=readJson(recordFile(dataDir,pid));
  const hook=saved&&saved.pid===pid&&claudeSession(saved.session_id)&&String(saved.proc_start??'')===String(processStart(pid)??'')?saved:null;
  const fromEnv=claudeSession(env.CLAUDE_CODE_SESSION_ID);
  const sessionId=fromEnv?env.CLAUDE_CODE_SESSION_ID:hook?.session_id;
  if(!sessionId) return null;
  const same=hook&&hook.session_id===sessionId?hook:null;
  const config=same?.config_dir||claudeHome(env);
  const found=locateTranscript(config,sessionId);
  return saveRecord(dataDir,{harness:'claude',session_id:sessionId,pid,proc_start:processStart(pid),cwd:same?.cwd||cwd,
    config_dir:config,transcript_path:found?.file??same?.transcript_path??null,transcript_seen:!!(found||same?.transcript_seen),
    source:same?same.source:fromEnv?'env':'hook',written_at:now});
}

// Automatic continuation is refused until v3 W2's host receipt, installation proof and quiet hours are live (v3 Amendment 5:
// "Enabling an automatic continuation on any binding is refused until host receipt and quiet hours have ended this way").
// Until then a finished result waits in the inbox and no session is started. The parts that lift this are owned by
// the W2 continuation-parts build; they replace this constant with a check of their live gates.
export const continuationPartsLive=()=>false;
export const CONTINUATION_UNAVAILABLE='continuation_unavailable';
export const continuationUnavailableDetail='host_receipt,installation,quiet_hours_not_live (v3 Amendment 5)';
export const continuationUnavailableReason=`continuation_unavailable:${continuationUnavailableDetail}: automatic continuation is not available yet, because Dalan cannot yet prove a resumed session accepted the wake and quiet hours are not built; the result stays in your inbox`;

/** The route to put on a job: none while wake is off or unqualified; else an explicit return_to, else this session, else none. */
export function returnRoute({returnTo,configDir,dataDir,env=process.env,cwd,start,qualified=continuationPartsLive}) {
  if(!qualified()||!wakeEnabled(configDir,'claude')) return 'none';
  if(returnTo!==undefined) { if(returnTo==='none'||(returnTo.startsWith('resume:')&&parseResumeAddress(returnTo.slice(7)))) return returnTo; throw new Error('invalid return_to'); }
  const session=currentSession({dataDir,env,cwd,start});
  return session?`resume:claude:${session.session_id}`:'none';
}

// --- the inspector the bridge hands to the resume destination --------------------------------------------------------------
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
  if(!record) return {state:'unknown'};
  // One session can have a record per process: any live one means it is running, not only the newest.
  if(records.some(r=>processAlive(r.pid,r.proc_start))) return {state:'running'};
  const found=record.transcript_path&&fs.existsSync(record.transcript_path)?{file:record.transcript_path}:
    record.config_dir?locateTranscript(record.config_dir,sessionId):null;
  if(!found) {
    const readable=record.config_dir&&fs.existsSync(path.join(record.config_dir,'projects'));
    return {state:record.transcript_seen&&readable?'deleted':'unknown'};
  }
  if(found.compressed) return {state:'unknown'};
  const createdAt=firstRecordTime(found.file);
  return createdAt===null?{state:'unknown'}:{state:'active',createdAt,record:{cwd:record.cwd,config_dir:record.config_dir,transcript_path:found.file}};
}

// The submit-side test for treating a resume route as quiet: wake is on for the harness and the session was recorded here.
export const resumeIsQuiet=({configDir,dataDir,harness,sessionId})=>wakeEnabled(configDir,harness)&&
  readRecords(dataDir).some(r=>r.harness===harness&&r.session_id===sessionId);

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
  const harnessOf=row=>String(row.thread_id??'').split(':',1)[0];
  return {
    check(row) {
      if(!qualified()) return {ok:false,reason:continuationUnavailableReason};
      if(!wakeEnabled(configDir,harnessOf(row))) return {ok:false,reason:'wake on result is off for this harness'};
      return {ok:true};
    },
  };
}
