// Wake on result: which Claude Code session asked for a job, whether it can be resumed now, and how often a wake may spend the
// owner's plan. Plain files in the bridge folders; no network, no model. The bridge, the MCP server, the hook and the CLI share it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const sessionPattern=/^[A-Za-z0-9._:%-]{8,128}$/;
export const wakeDir=dataDir=>path.join(dataDir,'wake');
const sessionsDir=dataDir=>path.join(wakeDir(dataDir),'sessions');
export const wakeConfigFile=configDir=>path.join(configDir,'wake.json');
export const defaultCaps=Object.freeze({chain:2,binding:6,owner:12,windowMs:24*3600*1000});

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
    .filter(r=>r&&r.harness==='claude'&&sessionPattern.test(r.session_id)&&Number.isSafeInteger(r.pid));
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
export function recordSession(dataDir,{pid,sessionId,transcriptPath=null,cwd=null,configDir=null,now=Date.now()}) {
  if(!Number.isSafeInteger(pid)||!sessionPattern.test(sessionId)) throw new Error('invalid session record');
  const config=configDir||null;
  const absolute=value=>typeof value==='string'&&path.isAbsolute(value)&&value.length<4096?value:null;
  const found=config&&locateTranscript(config,sessionId);
  const transcript=absolute(transcriptPath)??found?.file??null;
  return saveRecord(dataDir,{harness:'claude',session_id:sessionId,pid,proc_start:processStart(pid),cwd:absolute(cwd),
    config_dir:absolute(config),transcript_path:transcript,transcript_seen:!!(transcript&&fs.existsSync(transcript)),
    source:'hook',written_at:now});
}

/** The session this MCP server runs under, or null. CLAUDE_CODE_SESSION_ID comes first (the sibling consumer uses the same
 *  order); the hook record is the fallback when the variable is absent. Either way the record is refreshed so the bridge can read it. */
export function currentSession({dataDir,env=process.env,cwd=process.cwd(),now=Date.now(),start=process.pid}) {
  const pid=claudeAncestor(dataDir,start);
  if(!pid) return null;
  const saved=readJson(recordFile(dataDir,pid));
  const hook=saved&&saved.pid===pid&&sessionPattern.test(saved.session_id)&&String(saved.proc_start??'')===String(processStart(pid)??'')?saved:null;
  const fromEnv=sessionPattern.test(env.CLAUDE_CODE_SESSION_ID??'');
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
  if(returnTo!==undefined) return returnTo;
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
  const record=readRecords(dataDir).filter(r=>r.session_id===sessionId).sort((a,b)=>b.written_at-a.written_at)[0];
  if(!record) return {state:'unknown'};
  if(processAlive(record.pid,record.proc_start)) return {state:'running'};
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

// --- the owner's switch and caps --------------------------------------------------------------------------------------------
export function readWakeConfig(configDir) {
  const saved=readJson(wakeConfigFile(configDir))??{};
  const caps={...defaultCaps};
  for(const key of Object.keys(defaultCaps)) if(Number.isSafeInteger(saved.caps?.[key])&&saved.caps[key]>=0) caps[key]=saved.caps[key];
  return {harnesses:Object.fromEntries(Object.entries(saved.harnesses??{}).filter(([,v])=>v?.enabled===true).map(([k])=>[k,{enabled:true}])),caps};
}
export const wakeEnabled=(configDir,harness)=>readWakeConfig(configDir).harnesses[harness]?.enabled===true;
export function setWake(configDir,harness,enabled) {
  if(!/^[a-z][a-z0-9-]{0,31}$/.test(harness)) throw new Error('invalid harness name');
  const saved=readJson(wakeConfigFile(configDir))??{};
  const harnesses={...saved.harnesses,[harness]:{enabled:!!enabled,changed_at:new Date().toISOString()}};
  writePrivate(wakeConfigFile(configDir),JSON.stringify({...saved,harnesses},null,2)+'\n');
}

const logFile=dataDir=>path.join(wakeDir(dataDir),'log.jsonl');
export function readWakeLog(dataDir) {
  try { return fs.readFileSync(logFile(dataDir),'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l)); } catch { return []; }
}
const appendLog=(dataDir,entry)=>{
  fs.mkdirSync(wakeDir(dataDir),{recursive:true,mode:0o700});
  fs.appendFileSync(logFile(dataDir),JSON.stringify(entry)+'\n',{mode:0o600});
};
/** The newest wake and how it ended, for `dalan status`. */
export function lastWake(dataDir) {
  const log=readWakeLog(dataDir), last=log.filter(e=>e.kind==='wake').at(-1);
  if(!last) return null;
  const outcome=log.filter(e=>e.kind==='outcome'&&e.effect===last.effect).at(-1);
  return {at:new Date(last.at).toISOString(),request_id:last.request_id,session:last.session,outcome:outcome?.state??'sent'};
}
export function recordWakeOutcome(dataDir,effect,state,now=Date.now()) { appendLog(dataDir,{kind:'outcome',effect,state,at:now}); }

/** Chain root: follow the job back through the jobs it follows or revises. */
export function chainRoot(get,row) {
  let current=row;
  for(let i=0;i<32;i++) {
    const prior=current?.follows?.request_id??current?.revises?.request_id;
    if(!prior) break;
    try { current=get(prior); } catch { break; }
    if(!current) break;
    row=current;
  }
  return row.request_id;
}

// --- one effect per result ------------------------------------------------------------------------------------------------
const permitFile=(dataDir,requestId)=>path.join(wakeDir(dataDir),'permits',createHash('sha256').update(requestId).digest('hex'));
/** One permit per job. The resume send and a native MCP Tasks follower each try to take it; the first wins and the other
 *  does nothing. Taking it again as the same holder is allowed. */
export function takePermit(dataDir,requestId,holder) {
  const file=permitFile(dataDir,requestId);
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  try { fs.writeFileSync(file,JSON.stringify({holder,at:Date.now()})+'\n',{flag:'wx',mode:0o600}); return {ok:true}; }
  catch(error) { if(error.code!=='EEXIST') throw error; }
  const held=readJson(file)?.holder;
  return held===holder?{ok:true}:{ok:false,holder:held??'unknown'};
}
export function permitHolder(dataDir,requestId) { return readJson(permitFile(dataDir,requestId))?.holder??null; }

/** The wake gate the resume destination calls. check() only reads. claim() runs once, right before the send: it counts the wake
 *  against the caps and takes the permit. A wake that is sent but unconfirmed still counts. */
export function createWakeGate({dataDir,configDir,get,now=Date.now,qualified=continuationPartsLive}) {
  const harnessOf=row=>String(row.thread_id??'').split(':',1)[0];
  const sessionOf=row=>String(row.thread_id??'').slice(harnessOf(row).length+1);
  const effectOf=item=>JSON.stringify([item.request_id,item.id]);
  function capReason(row) {
    const {caps}=config(), since=now()-caps.windowMs;
    const wakes=readWakeLog(dataDir).filter(e=>e.kind==='wake'&&e.at>=since), chain=chainRoot(get,row);
    const tests=[['chain',wakes.filter(e=>e.chain===chain).length,'per chain'],
      ['binding',wakes.filter(e=>e.session===sessionOf(row)).length,'per session'],['owner',wakes.length,'per owner']];
    for(const [key,count,label] of tests) if(count>=caps[key]) return `wake cap reached: ${caps[key]} ${label} in 24 h; the result stays in the inbox`;
    return null;
  }
  const config=()=>readWakeConfig(configDir);
  const taken=row=>{ const holder=permitHolder(dataDir,row.request_id); return holder&&holder!=='resume'?holder:null; };
  return {
    check(row) {
      if(!qualified()) return {ok:false,reason:continuationUnavailableReason};
      if(!wakeEnabled(configDir,harnessOf(row))) return {ok:false,reason:'wake on result is off for this harness'};
      const holder=taken(row);
      if(holder) return {ok:false,retire:true,reason:`result already taken by ${holder}`};
      const reason=capReason(row);
      return reason?{ok:false,reason}:{ok:true};
    },
    claim(row,item) {
      if(!qualified()) return {ok:false,reason:continuationUnavailableReason};
      const effect=effectOf(item);
      const holder=taken(row);
      if(holder) return {ok:false,retire:true,reason:`result already taken by ${holder}`};
      const counted=readWakeLog(dataDir).some(e=>e.kind==='wake'&&e.effect===effect);
      if(!counted) {
        const reason=capReason(row);
        if(reason) return {ok:false,reason};
      }
      const permit=takePermit(dataDir,row.request_id,'resume');
      if(!permit.ok) return {ok:false,retire:true,reason:`result already taken by ${permit.holder}`};
      if(!counted) appendLog(dataDir,{kind:'wake',effect,request_id:row.request_id,chain:chainRoot(get,row),session:sessionOf(row),at:now()});
      return {ok:true,effect};
    },
    done:(effect,state)=>recordWakeOutcome(dataDir,effect,state,now()),
  };
}
