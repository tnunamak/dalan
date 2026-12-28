import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { correctedSql } from './open-results.mjs';
import { settledSql } from './consumption.mjs';

const PREFIX='desktop_result_notice:';
const STATUS='desktop_result_notice_status';
const DELAY=60_000;
const fixedMessage=n=>`Dalan: ${n} result${n===1?'':'s'} ready. Run \`dalan inbox\`.`;
export const desktopNoticeFile=dir=>path.join(dir,'desktop-result-notices');
// When the notices were turned on, or null while they are off. Only results from then on are told: the older ones are no news.
export function desktopNoticeSince(dir) {
  try { const at=/^on (\S+)\n$/.exec(fs.readFileSync(desktopNoticeFile(dir),'utf8'))?.[1]; return Number.isFinite(Date.parse(at))?at:null; } catch { return null; }
}
export function setDesktopNotice(dir,enabled,now=Date.now) {
  if(enabled&&desktopNoticeSince(dir)) return; // turned on twice keeps the first moment, so no waiting result is dropped
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const file=desktopNoticeFile(dir), tmp=`${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp,enabled?`on ${new Date(now()).toISOString()}\n`:'off\n',{mode:0o600,flag:'wx'}); fs.renameSync(tmp,file); }
  finally { try { fs.unlinkSync(tmp); } catch {} }
}
export function desktopCommand({platform=process.platform,env=process.env,uid=process.getuid?.(),consoleUid=()=>fs.statSync('/dev/console').uid,
  executable=name=>(env.PATH||'').split(path.delimiter).some(dir=>{try {fs.accessSync(path.join(dir,name),fs.constants.X_OK);return !!dir;}catch{return false;}})}={}) {
  if(uid===0||uid==null)return {reason:'not_desktop_user'};
  if(platform==='linux') {
    if(!env.DISPLAY&&!env.WAYLAND_DISPLAY&&!env.DBUS_SESSION_BUS_ADDRESS)return {reason:'no_desktop_session'};
    return executable('notify-send')?{command:'notify-send',args:message=>['Dalan',message]}:{reason:'notifier_missing'};
  }
  if(platform==='darwin') {
    try {if(consoleUid()!==uid)return {reason:'no_desktop_session'};}catch{return {reason:'no_desktop_session'};}
    return executable('osascript')?{command:'osascript',args:message=>['-e','on run argv\n display notification (item 1 of argv) with title "Dalan"\nend run',message]}:{reason:'notifier_missing'};
  }
  return {reason:'unsupported_platform'};
}
const pendingSql=`FROM reports r JOIN assignments a USING(request_id)
 WHERE a.status='finished' AND r.created_at>=? AND NOT EXISTS(SELECT 1 FROM job_deletions j WHERE j.request_id=a.request_id)
 AND NOT ${settledSql('a')}
 AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)
 AND NOT ${correctedSql('a.request_id')}
 AND NOT EXISTS(SELECT 1 FROM bridge_state b WHERE b.key='${PREFIX}'||r.receipt_id)`;

// The bridge owns its durable state. A mark records an attempt, never a consumption or notification receipt.
// `held` is true while Dalan stops, or while an update is not confirmed: a mark written then would forbid going back to the old version.
// Mark first, then launch; a crash in between may omit a notice, but cannot duplicate it.
export function createDesktopResultNotice({db,configDir,transact,now=Date.now,discover=desktopCommand,held=()=>false,run=execFile,log=()=>{},schedule=setTimeout}) {
  let running=false, timer=null;
  const setStatus=value=>db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(STATUS,value);
  const getLast=()=>db.prepare('SELECT value FROM bridge_state WHERE key=?').get(STATUS)?.value??null;
  function status() {
    const enabled=desktopNoticeSince(configDir)!==null;
    if(!enabled)return {enabled:false,available:false,reason:'disabled'};
    try {const found=discover(); return {enabled:true,available:!!found.command,reason:found.reason??null,last_attempt:getLast()};}
    catch {return {enabled:true,available:false,reason:'state_unavailable'};}
  }
  function poll() {
    if(running||held())return;
    const since=desktopNoticeSince(configDir);
    if(since===null)return;
    try {
      const found=discover();
      if(!found.command)return;
      const count=transact(()=>{
        // Clean only our obsolete markers; the report's disappearance cannot make it newly unread.
        db.prepare(`DELETE FROM bridge_state WHERE key GLOB '${PREFIX}*' AND NOT EXISTS(SELECT 1 FROM reports r WHERE r.receipt_id=substr(bridge_state.key,?))`).run(PREFIX.length+1);
        const oldest=db.prepare('SELECT min(r.created_at) oldest '+pendingSql).get(since)?.oldest;
        if(!oldest||now()-Date.parse(oldest)<DELAY)return 0;
        const marked=db.prepare(`INSERT OR IGNORE INTO bridge_state(key,value) SELECT '${PREFIX}'||r.receipt_id,'attempted' `+pendingSql).run(since).changes;
        if(marked)setStatus('outcome_unknown');
        return Number(marked);
      });
      if(!count)return;
      running=true;
      const done=error=>{
        running=false;
        try {transact(()=>setStatus(error?'failed_or_unknown':'program_succeeded'));}catch {log({kind:'desktop_result_notice_state_unavailable'});}
      };
      try {run(found.command,found.args(fixedMessage(count)),{timeout:5000,killSignal:'SIGKILL',maxBuffer:4096,windowsHide:true},done);}
      catch(error){done(error);}
    } catch {log({kind:'desktop_result_notice_state_unavailable'});}
  }
  // The terminal receipt has already committed. This only schedules work, never runs the notifier in finish.
  function nudge() { if(timer)return; try {timer=schedule(()=>{timer=null;poll();},15_000);timer?.unref?.();}catch { /* finish cannot fail for a notice */ } }
  return {status,poll,nudge};
}
