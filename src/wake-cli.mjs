// `dalan wake` (the owner's switch, and the SessionStart hook's record) and `dalan resume-run` (the runner the bridge starts).
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { CONTINUATION_UNAVAILABLE, claudeAncestor, continuationPartsLive, continuationUnavailableReason, inspectClaudeSession, readWakeConfig, recordSession, setWake } from './wake.mjs';
import { W2_LIMITS } from './w2-effects.mjs';

/** The caps are the ledger's named constants. Counters used and remaining, and why each wake was refused, come from the bridge
 *  as `effects` in `dalan status --json` (the Store owns them). */
export function wakeStatus({configDir}) {
  const config=readWakeConfig(configDir), {continue:limits}=W2_LIMITS;
  return {enabled:continuationPartsLive()&&config.harnesses.claude?.enabled===true,qualified:continuationPartsLive(),harnesses:config.harnesses,
    caps:{per_chain:limits.chain,per_session_24h:limits.binding24h,per_owner_24h:limits.owner24h,event_window_minutes:limits.windowMs/60000}};
}

export function wakeCommand(args,{configDir,dataDir,env=process.env}) {
  const [action,...rest]=args.filter(a=>a!=='--json');
  const value=flag=>{ const i=rest.indexOf(flag); return i<0?undefined:rest[i+1]; };
  if(action==='on'||action==='off') {
    const harness=value('--harness')??'claude';
    if(action==='on'&&!continuationPartsLive())
      throw Object.assign(new Error(continuationUnavailableReason),{code:CONTINUATION_UNAVAILABLE,
        fix:['read results with: dalan inbox --all (each finished job is kept there)','run dalan wake on again after a Dalan release says automatic continuation is available']});
    setWake(configDir,harness,action==='on');
    return {...wakeStatus({configDir,dataDir}),harness,changed:action,
      note:action==='on'?'Each wake is a model turn on your own plan. Results stay in the inbox either way.':'Results stay in the inbox.'};
  }
  if(action==='status'&&!rest.length) return wakeStatus({configDir,dataDir});
  if(action==='record') {
    // Run by the Claude Code SessionStart hook. Quiet when this is not under Claude Code.
    const pid=claudeAncestor(dataDir,process.pid,env);
    if(!pid) return {recorded:false};
    const record=recordSession(dataDir,{pid,sessionId:value('--session'),transcriptPath:value('--transcript'),cwd:value('--cwd'),
      configDir:env.CLAUDE_CONFIG_DIR||undefined});
    return {recorded:true,session_id:record.session_id};
  }
  throw new Error('usage: dalan wake on|off [--harness claude] | dalan wake status [--json]');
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
 *  carrying the effect id. Anything else prints nothing and exits non-zero: the bridge records the send as uncertain. */
export async function resumeRun([harness,sessionId,effectId,prompt],{dataDir,env=process.env,timeoutMs=Math.min(Number(env.DALAN_RESUME_RUN_TIMEOUT_MS)||22000,25000),pollMs=100}) {
  if(harness!=='claude'||!sessionId||!effectId||!prompt) throw new Error('usage: dalan resume-run claude SESSION_ID EFFECT_ID PROMPT');
  const target=inspectClaudeSession({dataDir,sessionId});
  if(target.state!=='active') throw new Error(`session is ${target.state}`);
  const {cwd,config_dir:configDir,transcript_path:file}=target.record;
  const from=fs.statSync(file).size, marker=wakeMarker(effectId);
  let failed=null;
  const sawMarker=markerWatcher(file,from,marker);
  const child=spawn('claude',[`--resume=${sessionId}`,'-p',`${prompt}\n${marker}`],{detached:true,stdio:'ignore',
    cwd:cwd&&fs.existsSync(cwd)?cwd:undefined,env:{...env,...(configDir?{CLAUDE_CONFIG_DIR:configDir}:{})}});
  child.once('error',error=>{ failed=error; });
  child.once('exit',code=>{ if(code!==0) failed=new Error(`claude exited ${code}`); });
  const deadline=Date.now()+timeoutMs;
  try {
    for(;;) {
      if(sawMarker()) return {state:'delivered',session_id:sessionId,effect_id:effectId};
      if(failed) throw failed;
      if(Date.now()>=deadline) {
        // No marker: the child never delivered. Kill exactly that child's process group (it is detached, so its pgid is its pid).
        try { process.kill(-child.pid,'SIGKILL'); } catch {}
        throw new Error('the transcript did not show the wake in time');
      }
      await new Promise(resolve=>setTimeout(resolve,pollMs));
    }
  } finally { child.unref(); }
}
