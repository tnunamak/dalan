import { localAlertEvent } from './diagnostic-events.mjs';
import { beginDotLivenessAlert, leaveDotLivenessAlert, skipDotLivenessAlert, settleDotLiveness } from './dot-liveness.mjs';
import { defaultPath } from './paths.mjs';
import { addressText } from './service-address.mjs';
import { terminalSafeLine } from './terminal-safe.mjs';
import { readEnv } from './env.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadRedeliveryLimits } from './store.mjs';
import { stewardHealth } from './steward-health.mjs';
import { redactSinkText, registerSecret } from './redaction.mjs';
import { classifyDisposition } from './pickup-digest.mjs';
import { pickupAlertNamed, sendAdaptivePickupAlerts } from './adaptive-pickup-alert.mjs';
import { cannotRunRepeatedly, fullDiskReports, ranCommandSince } from './worker-commands.mjs';
import { lastSignMinute, watchTick, workerRhythm } from './worker-rhythm.mjs';
import { workerResultsAlerts } from './worker-results.mjs';

function config() {
  const file=readEnv('DALAN_ALERTS_FILE')||defaultPath(os.homedir(),'.config/dot-bridge/alerts.env');
  if(!fs.existsSync(file)) return {};
  if((fs.statSync(file).mode&0o777)!==0o600) throw new Error('alerts.env must be mode 0600');
  const settings=Object.fromEntries(fs.readFileSync(file,'utf8').split('\n').filter(x=>x.includes('=')).map(x=>{const i=x.indexOf('=');return [x.slice(0,i),x.slice(i+1)];}));
  // The publisher token and topic URL are credentials the bridge holds: mask them by value everywhere.
  for(const name of ['NTFY_TOKEN','NTFY_URL','NTFY_PASSWORD']) if(settings[name]) registerSecret(settings[name]);
  return settings;
}
const notAccepted=message=>Object.assign(new Error(message),{notifyOutcome:'not_accepted'});
const MASK='[redacted secret]';
// A credential may be split across title and body ("Bearer" / value, "whsec_" / suffix).
// If scanning the joined text masks more than the separate scans, mask the title's last token and the whole body:
// whitespace before the value means no token boundary in the body can be trusted to end the credential.
const SIX_HOURS=6*60*60*1000, refusedLeads=new Set();
/** How long before the end of a subscription Dalan warns. A value that is no time in milliseconds is said once in the log, and six hours apply. */
export function warningLead(value,log=()=>{}) {
  if(value===undefined||value===null||value==='') return SIX_HOURS;
  const lead=Number(value); if(Number.isFinite(lead)&&lead>=0) return lead;
  if(!refusedLeads.has(value)) { refusedLeads.add(value); log({kind:'alert_setting_refused',setting:'ALERT_LEAD_MS',needs:'a number of milliseconds',used_ms:SIX_HOURS}); }
  return SIX_HOURS;
}

export function sanitizeAlertFields(rawTitle,rawMessage) {
  let title=redactSinkText(String(rawTitle).replace(/[\r\n]+/g,' ')),message=redactSinkText(rawMessage);
  const separate=`${title} ${message}`;
  const split=['',' '].some(glue=>redactSinkText(`${String(rawTitle).replace(/[\r\n]+/g,' ')}${glue}${rawMessage}`)!==(glue?separate:`${title}${message}`));
  if(split) {
    title=title.replace(/\S*$/,MASK);
    message=MASK;
  }
  return {title,message};
}
// Keep the encoded header below ntfy's 1 KiB title limit, and the message
// within its default text limit rather than turning it into an attachment.
const TITLE_BYTES=512, MESSAGE_BYTES=4096, ENCODED_WORD_BYTES=45;
function boundedUtf8(text,limit) {
  if(Buffer.byteLength(text)<=limit)return text;
  let bytes=Buffer.byteLength('…'),end=0;
  for(const char of text) {
    bytes+=Buffer.byteLength(char);
    if(bytes>limit)break;
    end+=char.length;
  }
  return text.slice(0,end)+'…';
}
function alertTitleHeader(title) {
  const line=boundedUtf8(title.replace(/[\u0000-\u001f\u007f-\u009f]/g,' '),TITLE_BYTES);
  if(/^[\x20-\x7e]*$/.test(line))return line;
  // RFC 2047 words are limited to 75 characters. Split on UTF-8 character
  // boundaries so decoding adjacent words restores the original title.
  const words=[];
  let chunk='',bytes=0;
  const word=()=>`=?UTF-8?B?${Buffer.from(chunk,'utf8').toString('base64')}?=`;
  for(const char of line) {
    const size=Buffer.byteLength(char);
    if(bytes+size>ENCODED_WORD_BYTES) {words.push(word());chunk='';bytes=0;}
    chunk+=char;
    bytes+=size;
  }
  if(chunk)words.push(word());
  return words.join(' ');
}
const loggedWithoutPublisher=new Set();
function logAlert(log,fields,key,hasPublisher) {
  if(!hasPublisher&&key) {
    if(loggedWithoutPublisher.has(key)) return;
    loggedWithoutPublisher.add(key);
    if(loggedWithoutPublisher.size>1024) loggedWithoutPublisher.delete(loggedWithoutPublisher.values().next().value);
  }
  log(localAlertEvent(fields.message));
}
async function emit(rawTitle,rawMessage,log,settings,options={}) {
  // A local log is useful evidence but never proof of owner delivery.
  const {title,message}=sanitizeAlertFields(rawTitle,rawMessage);
  const publisher=Boolean(settings.NTFY_URL);
  if(!options.skipLog)logAlert(log,{title,message},options.idempotencyKey,publisher);
  if(options.requirePublisher&&!publisher) throw notAccepted('no owner alert channel configured');
  if(options.logOnly||!publisher) return false;
  const headers={Title:alertTitleHeader(title),'Content-Type':'text/plain; charset=utf-8'};
  if(options.idempotencyKey) headers['X-Idempotency-Key']=options.idempotencyKey;
  if(settings.NTFY_TOKEN) headers.Authorization=`Bearer ${settings.NTFY_TOKEN}`;
  else if(settings.NTFY_USERNAME&&settings.NTFY_PASSWORD)
    headers.Authorization='Basic '+Buffer.from(settings.NTFY_USERNAME+':'+settings.NTFY_PASSWORD).toString('base64');
  const response=await fetch(settings.NTFY_URL,{method:'POST',headers,body:boundedUtf8(message,MESSAGE_BYTES),signal:AbortSignal.timeout(5000)});
  try {
    if(!response.ok) {
      const message=`ntfy HTTP ${response.status}`;
      if(response.status>=400&&response.status<500) throw notAccepted(message);
      throw new Error(message);
    }
    return true;
  } finally {
    // The HTTP status determines delivery even if closing the unused body fails.
    try { await response.body?.cancel(); } catch { /* the response may already be closed */ }
  }
}
export async function publishAlert(title,message,log,options={}) { return emit(title,message,log,config(),options); }
export function ownerAlertChannel() {
  try { return config().NTFY_URL?'ntfy':'none'; }
  catch { return 'unavailable'; }
}
const minutes=ms=>Math.round(ms/60000);
// Transient worker pauses are normal; page only after 30 minutes on the trusted OS clock.
const ALERT_ATTENTION_DELAY_MS=30*60_000;
// Nothing opens a closed address by itself. The wait only covers a provider that is just starting.
const ADDRESS_ATTENTION_DELAY_MS=2*60_000;
export function redactNote(text) {
  // Known values, strong formats and credential fields only: commit hashes and long identifiers stay readable.
  return terminalSafeLine(redactSinkText(String(text)).replace(/\s+/g,' ').trim());
}
// A local log never marks a break notice sent.
async function breakAlerts(store,send,limits) {
  store.pruneWorkerCalls();
  const workers=store.workers.workers;
  if(workers.has('dot')) store.inferBreak(limits);
  for(const b of store.breakAlertsDue()) {
    const scoped=b.id<0, named=scoped||workers.size>1;
    const key=scoped?`alert:scoped-break:${b.worker}:${b.id}`:`alert:break:${b.id}:${b.since}`;
    if(!b.until&&!b.attention_published_at) {
      // The owner already read that this worker stopped: one stop, one message.
      if(b.source!=='owner'&&silenceWasSaid(store,b.worker)) continue;
      if(!store.hasQueuedFor([b.worker])) {store.observeBreakAlert(b.id,null);continue;}
      const first=b.alert_first_observed_at??store.stamp();
      if(!b.alert_first_observed_at)store.observeBreakAlert(b.id,first);
      if(store.nowMs()-Date.parse(first)<ALERT_ATTENTION_DELAY_MS||!Number.isFinite(Date.parse(first)))continue;
      // An inferred break is silence, not evidence: it is reported and holds nothing until the owner confirms it.
      const worker=named?`worker ${b.worker}`:'the worker', selector=named?` --worker ${b.worker}`:'';
      const effect=b.source==='owner'?`Re-wakes are limited to one probe every ${minutes(limits.breakProbeMs??1800000)} min; the queue stays intact.`:`Not confirmed, so nothing is held; if the worker client reports a usage limit, confirm with dalan break${selector} --reason TEXT.`;
      const published=await send('Dalan attention',`worker_break: ${worker} ${b.source==='owner'?'is':'may be'} on a usage break since ${b.since} (${b.source}): ${redactNote(b.reason).slice(0,200)}. ${effect} Inspect with dalan breaks${selector}.`,`${key}:start`);
      if(published)store.markBreakAlert(b.id,'start');
    }
    if(b.until&&b.attention_published_at&&!b.end_alerted_at) {
      const published=await send('Dalan recovered',`worker_break resolved: ${named?`worker ${b.worker} `:''}ended ${b.until} by ${b.end_source} after ${minutes(Date.parse(b.until)-Date.parse(b.since))} min`,`${key}:end`);
      if(published)store.markBreakAlert(b.id,'end');
    }
  }
}
// Two lapses after a one-lapse page qualify; small shifts in a large episode do not.
const DISPATCH_LAPSE_GROWTH_FRACTION=0.5;
async function dispatchDeadlineAlerts(store,status,send) {
  for(const [worker,view] of Object.entries(status.by_worker??{})) {
    const condition='dispatch_deadline:'+worker;
    const growthKey=condition+':page_count';
    const writeGrowth=state=>store.db.prepare(`INSERT INTO bridge_state(key,value) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(growthKey,JSON.stringify({...state,of:'start'}));
    const old=store.db.prepare('SELECT active,started_at,attention_sent_at FROM alert_episodes WHERE condition=?').get(condition);
    const now=store.stamp();
    const count=view.start?.lapsed??0;
    if(!count) {
      if(old?.active)store.inTransaction(()=>{
        store.db.prepare('UPDATE alert_episodes SET active=0,last_change_at=? WHERE condition=?').run(now,condition);
        store.db.prepare('DELETE FROM bridge_state WHERE key=?').run(growthKey);
      });
      continue;
    }
    const started=old?.active?old.started_at:now;
    if(!old?.active)store.db.prepare(`INSERT INTO alert_episodes(condition,active,started_at,last_change_at,attention_sent_at)
      VALUES(?,1,?,?,NULL) ON CONFLICT(condition) DO UPDATE SET active=1,started_at=excluded.started_at,
      last_change_at=excluded.last_change_at,attention_sent_at=NULL`).run(condition,started,now);
    if(old?.active&&old.attention_sent_at) {
      let growth;
      try {growth=JSON.parse(store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(growthKey)?.value??'null');} catch {}
      // Existing episodes have no previous count, or one that held missed pickups too. Learn it without re-paging.
      if(growth?.of!=='start'||growth.started!==started||!Number.isSafeInteger(growth.sent)||growth.sent<1) {
        if(store.deadlines.lapsedStarts(worker).length)writeGrowth({started,sent:count});
        continue;
      }
      const increase=Math.max(1,Math.ceil(growth.sent*DISPATCH_LAPSE_GROWTH_FRACTION));
      if(count<growth.sent+increase)continue;
      // Keep the original false-page guard. Freeze the observed count for retries;
      // the episode can shrink and still qualify relative to the previous page.
      if(!store.deadlines.lapsedStarts(worker).length)continue;
      const pending=growth.pending??count;
      if(growth.pending===undefined)writeGrowth({...growth,pending});
      if(await send('Dalan attention',`${worker}: this lapse reached ${pending} missed start deadlines, up from the previous alert at ${growth.sent}. Inspect with dalan status --json for the current count.`,
        `alert:${condition}:${started}:growth:${growth.sent}`,{routine:false,deadline:true})) {
        writeGrowth({started,sent:pending});
      }
      continue;
    }
    const items=store.deadlines.lapsedStarts(worker);
    if(!items.length)continue;
    const details=items.map(row=>`${row.request_id} (${minutes(Date.parse(now)-Date.parse(row.opened_at))} min)`).join(', ');
    if(await send('Dalan attention',`${worker}: ${count} missed start deadline(s): ${details}${count>items.length?` (+${count-items.length} more)`:''}.`,
      `alert:${condition}:${started}`,{routine:false,deadline:true}))store.inTransaction(()=>{ // a fault, but never all of the places kept for faults
        const changed=store.db.prepare('UPDATE alert_episodes SET attention_sent_at=? WHERE condition=? AND started_at=? AND active=1').run(store.stamp(),condition,started).changes;
        if(changed)writeGrowth({started,sent:count});
      });
  }
}
// A job the steward ended for good and only the owner can take further (steward-health.mjs#cleanRefused). The pass lists it once, so it
// pages at once (no 30-minute episode), for good: the alert_episodes row for steward_refused:<job> remembers that it was sent. The first
// jobs get a page each; when one pass ends many, the others share pages that name them all.
const STEWARD_REFUSED_PAGES=4, STEWARD_REFUSED_NAMED=20;
async function stewardRefusedAlerts(store,steward,send) {
  const told=job=>store.db.prepare('SELECT attention_sent_at FROM alert_episodes WHERE condition=?').get(`steward_refused:${job}`)?.attention_sent_at;
  const remember=job=>store.db.prepare('INSERT INTO alert_episodes(condition,active,started_at,last_change_at,attention_sent_at) VALUES(?,0,NULL,?,?) ON CONFLICT(condition) DO UPDATE SET attention_sent_at=excluded.attention_sent_at').run(`steward_refused:${job}`,store.stamp(),store.stamp());
  const refused=steward.refused??[], single=refused.length>STEWARD_REFUSED_PAGES+1?STEWARD_REFUSED_PAGES:refused.length;
  for(const {object:job,reason} of refused.slice(0,single)) {
    if(told(job))continue;
    const why=reason==='check_failed'?'its owner host checks failed':'no passed owner host check is recorded for it';
    const text=reason==='candidate_root_ancestor_untrusted'
      ?'a folder above Dalan’s home is writable by its group or others, so the owner check could not start. Run dalan doctor to find the folder and the command to repair it, then submit the work again.'
      :reason==='github_files_changed'
      ?`its patch changes files under .github or an action.yml, which decide what runs on GitHub. Run dalan get ${job} and review it; then publish it yourself with dalan materialize ${job} --dir DIR, or apply it with dalan apply ${job} --dir DIR.`
      :`${why}. Run dalan get ${job}; ${process.platform==='darwin'?'owner host checks need Linux, so':'turn on owner checks with dalan checks enable OWNER/REPO and submit the work again, or'} apply it yourself with dalan apply ${job} --dir DIR.`;
    const published=await send('Dalan attention',`steward_publication_refused: the steward will not publish job ${job}: ${text}`,`alert:steward-refused:${job}`);
    if(published)remember(job);
  }
  const rest=refused.slice(single).map(item=>item.object).filter(job=>!told(job));
  for(let at=0;at<rest.length;at+=STEWARD_REFUSED_NAMED) {
    const named=rest.slice(at,at+STEWARD_REFUSED_NAMED);
    if(await send('Dalan attention',`steward_publication_refused: the steward will not publish ${named.length===1?'one more job, whose patch stays':`${named.length} more jobs, whose patches stay`} with Dalan: ${named.join(', ')}. Run dalan get ID for each one; dalan apply ID --dir DIR applies its patch.`,`alert:steward-refused:${named[0]}`))
      store.inTransaction(()=>named.forEach(remember));
  }
}
// A saved continuation is not a hand-back and must stay allowed. Three
// consecutive saved turns without distinct sealed work warrant an owner
// observation, not a new limit. A job that only reads hands in a report and
// never a patch, so its notes are its progress: only implementation jobs count. Checkpoint text is private: report only
// the existing job reference, the count, and when its last note was saved.
const NOTES_ONLY_TURNS=3;
const NOTES_ONLY_ALERT='notes_only_continuations:';
const NOTES_ARTIFACT_EPOCH='notes_only_artifact_epoch:';

function notesOnlyView(db,id) {
  const completed=db.prepare("SELECT epoch,worker,checkpoint_seq,continued_with_checkpoint FROM finish_continuations WHERE request_id=? AND state='continued' ORDER BY epoch").all(id);
  const checkpoints=db.prepare('SELECT seq,epoch,worker,accepted_at,artifact_refs FROM work_checkpoints WHERE request_id=? ORDER BY seq').all(id);
  // Use the same content identity as the continuation checkpoint (digest and
  // size). Merely sealing an identical artifact under a fresh id is not new
  // work. Checkpoint references remain evidence after artifact retention.
  // A row that does not say when or what (an origin from before that column
  // existed) is no evidence of a turn; it must not silence the job for ever.
  const firstSeen=new Map();
  const noteArtifact=(epoch,sha256,size)=>{
    if(!Number.isSafeInteger(epoch)||epoch<1||typeof sha256!=='string'||!/^[a-f0-9]{64}$/.test(sha256)||!Number.isSafeInteger(size)||size<0) return;
    const key=JSON.stringify([sha256,size]);
    firstSeen.set(key,Math.min(epoch,firstSeen.get(key)??epoch));
  };
  for(const row of db.prepare("SELECT origin_epoch,sha256,size FROM artifacts WHERE request_id=? AND sealed=1 AND kind IN ('patch','upload','set-aside-patch')").all(id))
    noteArtifact(row.origin_epoch,row.sha256,row.size);
  for(const row of checkpoints) {
    let refs;
    try {refs=JSON.parse(row.artifact_refs);} catch{continue;}
    if(Array.isArray(refs))for(const ref of refs)noteArtifact(row.epoch,ref?.sha256,ref?.size);
  }
  // This is alert bookkeeping, not an authorization or continuation fact.
  // Remember observed sealed work so an expired artifact row cannot turn
  // a previously productive run back into a notes-only turn.
  const name=NOTES_ARTIFACT_EPOCH+id;
  const prior=db.prepare('SELECT value FROM alert_cursors WHERE name=?').get(name)?.value??0;
  if(!Number.isSafeInteger(prior)||prior<0)return null;
  let productive=prior;
  for(const epoch of firstSeen.values())productive=Math.max(productive,epoch);
  if(productive>prior)db.prepare('INSERT INTO alert_cursors(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=max(value,excluded.value)').run(name,productive);
  let count=0,last=null;
  for(const row of completed) {
    if(row.epoch<=productive||row.continued_with_checkpoint!==1) {count=0;last=null;continue;}
    // A turn between these that lapsed or only asked saved nothing either.
    count++;last=row;
  }
  if(count<NOTES_ONLY_TURNS||!last)return null;
  const saved=checkpoints.findLast(row=>row.epoch===last.epoch&&row.worker===last.worker&&row.seq>last.checkpoint_seq);
  if(!saved||!Number.isFinite(Date.parse(saved.accepted_at)))return null;
  return {count,savedAt:new Date(Date.parse(saved.accepted_at)).toISOString()};
}

// The original job-bound alert route already enforces daily and per-chain
// caps, pause, stable occurrence replay, and unknown-send handling. Use it,
// not a second transport or a new grouping/delivery policy.
export async function notesOnlyContinuationAlerts(store,send) {
  const {db}=store;
  const jobs=db.prepare(`SELECT a.request_id FROM assignments a
    WHERE a.status IN ('queued','claimed') AND a.cancelled_at IS NULL AND (a.valid_until IS NULL OR a.valid_until>?)
    AND json_extract(a.payload,'$.execution_scope')='implementation'
    AND NOT EXISTS(SELECT 1 FROM job_deletions d WHERE d.request_id=a.request_id)
    AND NOT EXISTS(SELECT 1 FROM alert_episodes e WHERE e.condition=?||a.request_id AND e.attention_sent_at IS NOT NULL)
    AND (SELECT count(*) FROM finish_continuations f WHERE f.request_id=a.request_id AND f.state='continued' AND f.continued_with_checkpoint=1)>=?
    ORDER BY a.request_id`).all(store.stamp(),NOTES_ONLY_ALERT,NOTES_ONLY_TURNS);
  for(const {request_id:id} of jobs) {
    if(!db.prepare(`SELECT 1 FROM assignments a WHERE request_id=? AND status IN ('queued','claimed') AND cancelled_at IS NULL
      AND (valid_until IS NULL OR valid_until>?) AND NOT EXISTS(SELECT 1 FROM job_deletions d WHERE d.request_id=a.request_id)`).get(id,store.stamp()))continue;
    const view=notesOnlyView(db,id);
    if(!view)continue;
    const shown=terminalSafeLine(id),condition=NOTES_ONLY_ALERT+id;
    const text=`Job ${shown} has had ${view.count} continuations without saving a new patch or file. Last saved in those turns: a progress note at ${view.savedAt}. Dalan has not stopped the job for this. Inspect it with dalan get ${shown} and decide whether to let it continue or split the work.`;
    if(await send('Dalan attention',text,`alert:${condition}`,{requestId:id}))
      db.prepare('INSERT INTO alert_episodes(condition,active,started_at,last_change_at,attention_sent_at) VALUES(?,0,NULL,?,?) ON CONFLICT(condition) DO UPDATE SET attention_sent_at=excluded.attention_sent_at').run(condition,store.stamp(),store.stamp());
  }
}
// A worker that stops asking for jobs tells nobody, and a new job for it waits unseen. Two measures say that it stopped:
// - it asks by itself all the time (a call for jobs in at least 20 of the 60 minutes before its last call) and is silent for 20 minutes;
// - it is silent for longer than its own pauses usually are (worker-rhythm.mjs), whether Dalan wakes it or it comes once an hour.
// Once open, only a new call ends it: the record of the calls is pruned after two days, and that must not read as a return.
const WORKER_SILENT='worker_silent:', SILENT_AFTER_MS=15*60_000, REGULAR_MINUTES=20;
// The computer may just have woken from sleep: give the worker this long to call before the message goes out.
const SILENT_ATTENTION_DELAY_MS=5*60_000;
const openEpisodes=(store,prefix)=>new Map(store.db.prepare("SELECT condition,started_at,attention_sent_at FROM alert_episodes WHERE active=1 AND substr(condition,1,?)=?").all(prefix.length,prefix).map(row=>[row.condition,row]));
const silenceWasSaid=(store,worker)=>!!store.db.prepare('SELECT 1 FROM alert_episodes WHERE condition=? AND active=1 AND attention_sent_at IS NOT NULL').get(WORKER_SILENT+worker);
// The one step for the owner, from what Dalan has seen of this worker. It never sees the app where a worker runs, and says so.
function wayBack(store,worker,mode,signMs) {
  const [full]=fullDiskReports(store.db,worker,signMs,1);
  if(full&&!ranCommandSince(store.db,worker,full)) return 'Its last report said that its computer has no space left: free space there, or start that computer again.';
  if(mode.evidenced_mode==='push') return 'Dalan wakes this worker, and it no longer answers. Open the app where it runs, refresh its connection to Dalan there, and write "Take the next Dalan job."';
  return 'It comes by itself, so Dalan cannot wake it and does not know why it stopped. If it runs in a chat, that chat must be open: open it and write "Take the next Dalan job." If a timer or a program starts it, start that again.';
}
// A worker that Dalan wakes has no reason to call while nothing waits. So its silence starts at the first job that waits for it, or the
// first wake that was sent, after its last sign; null when there was neither.
function firstUnanswered(store,worker,signEndMs) {
  const woken=store.db.prepare(`SELECT min(at) at FROM (SELECT (SELECT min(COALESCE(n.attempt_started_at,n.created_at)) FROM notifications n
    WHERE n.subscription_id=s.id AND n.state='delivered' AND n.wake_kind IN ('submit','rewake','owner_note') AND COALESCE(n.attempt_started_at,n.created_at)>=?) at
    FROM subscriptions s WHERE s.worker=?)`).get(new Date(signEndMs).toISOString(),worker).at;
  const since=[woken,store.waitingSince(worker)].filter(Boolean).map(at=>Date.parse(at));
  return since.length?Math.min(...since):null;
}
function workerSilentConditions(store,status) {
  const conditions={}, now=store.nowMs(), watchedSince=watchTick(store.db,now), open=openEpisodes(store,WORKER_SILENT);
  for(const [worker,view] of Object.entries(status.by_worker??{})) {
    // A worker that was removed, or whose access ended, keeps its history in the status.
    if(!store.workers.workers.has(worker)||store.db.prepare('SELECT ended_at FROM relationships WHERE counterpart_ref=? ORDER BY rowid DESC LIMIT 1').get(worker)?.ended_at) continue;
    const name=WORKER_SILENT+worker, started=open.get(name)?.started_at, mode=view.wake_mode;
    const last=store.db.prepare('SELECT max(last_call_at) at FROM worker_activity WHERE worker=?').get(worker).at;
    // A limit of 0 places is how the owner switches a worker off.
    const off=store.db.prepare('SELECT cap_k FROM w1_pools WHERE pool=?').get(worker)?.cap_k===0;
    const asks=!!last&&!mode.runner&&mode.declared_mode!=='manual'&&!off;
    const sign=asks?lastSignMinute(store.db,worker):null, back=!!started&&sign!==null&&(sign+1)*60_000>Date.parse(started);
    // A break that Dalan inferred from the same silence is no reason to wait, unless its own message already went out.
    const inferred=store.activeBreak(worker), hold=!!status.paused||!!inferred&&(inferred.source==='owner'||!!inferred.attention_published_at);
    // A worker with a job in its hands may work without a call; the limits of its claim watch over that.
    const quiet=asks&&!started&&!hold&&!(view.active_claims>0);
    const constant=()=>{
      if(mode.evidenced_mode==='push'||now-Date.parse(last)<SILENT_AFTER_MS) return false;
      const minute=Math.floor(Date.parse(last)/60_000);
      return store.db.prepare("SELECT count(DISTINCT minute) n FROM worker_calls WHERE worker=? AND tool='list_pending' AND minute>? AND minute<=?").get(worker,minute-60,minute).n>=REGULAR_MINUTES;
    };
    const longerThanUsual=()=>{
      const rhythm=sign===null?null:workerRhythm(store.db,worker,now);
      const over=since=>now-Math.max(since,watchedSince)>=rhythm.limit*60_000-SILENT_ATTENTION_DELAY_MS;
      if(!rhythm||!over(sign*60_000)) return false;
      if(mode.evidenced_mode!=='push') return true;
      const unanswered=firstUnanswered(store,worker,(sign+1)*60_000);
      return unanswered!==null&&over(Math.max(unanswered,sign*60_000));
    };
    conditions[name]={active:asks&&(started?!back:quiet&&(constant()||longerThanUsual())),delayMs:SILENT_ATTENTION_DELAY_MS,hold,unsaid:!back,
      message:()=>{
        const at=sign===null?last:new Date(Math.max(sign*60_000,Math.min(Date.parse(last),sign*60_000+59_999))).toISOString(), usual=workerRhythm(store.db,worker,now)?.usual;
        return `worker_silent: worker ${worker} asked Dalan for jobs regularly and stopped. Its last call was ${minutes(now-Date.parse(at))} min ago, at ${at}.${usual?` Usually it is quiet for ${usual} min at most.`:''} A new job for it waits until it asks again. ${wayBack(store,worker,mode,Date.parse(at)+60_000)}`;
      }};
  }
  // The episode of any other worker ends without a word: nobody came back.
  for(const name of open.keys()) conditions[name]??={active:false,unsaid:true};
  return conditions;
}
// A worker that asks for jobs but whose computer is full takes them and hands them back empty. One report can be a passing shortage,
// so two reports at least 10 minutes apart say it. Only a command that ran ends it, and then only after an hour without a new report:
// a computer that is full, works once and is full again is one state and one message.
const WORKER_CANNOT_WORK='worker_cannot_work:';
function workerCannotWorkConditions(store,status) {
  const conditions={}, open=openEpisodes(store,WORKER_CANNOT_WORK);
  for(const [worker,view] of Object.entries(status.by_worker??{})) {
    if(!store.workers.workers.has(worker)) continue;
    const name=WORKER_CANNOT_WORK+worker, since=open.get(name)?.started_at, [newest]=fullDiskReports(store.db,worker,store.nowMs(),1);
    const active=since?!!newest||!ranCommandSince(store.db,worker,since):!!view.cannot_run_commands&&cannotRunRepeatedly(store.db,worker,store.nowMs());
    conditions[name]={active,delayMs:0,hold:!!status.paused,
      message:()=>`worker_cannot_work: worker ${worker} asks for jobs, but its computer has no space left, so no command runs there. It said so at least twice${newest?`, last at ${newest}`:''}. Jobs that only read or write code still work. Free space on that computer or start it again: in a chat, open the chat and ask for a new computer.`};
  }
  // The worker was removed: nothing came back.
  for(const name of open.keys()) conditions[name]??={active:false,unsaid:true};
  return conditions;
}
// One condition for each job: such a job can stay blocked for days, and must not hide the next one.
// Many can come at once after an outage, so they take only the places for routine alerts and leave the others for real faults.
const DELIVERY_BLOCKS_JOB='delivery_blocks_job:';
function deliveryBlocksJobConditions(store) {
  const conditions={};
  for(const id of store.jobsBlockedByUncertainDelivery()) conditions[DELIVERY_BLOCKS_JOB+id]={active:true,routine:true,
    message:()=>`delivery_blocks_job: no worker can take queued job ${id}, because an earlier run sent a message whose arrival is unknown. Run dalan reconcile ${id}: it frees the job when it finds that the message arrived. When it does not, send that work again as a new job.`};
  const open=store.db.prepare('SELECT condition FROM alert_episodes WHERE active=1 AND substr(condition,1,?)=?').all(DELIVERY_BLOCKS_JOB.length,DELIVERY_BLOCKS_JOB);
  for(const {condition} of open) conditions[condition]??={active:false,routine:true};
  return conditions;
}
export async function sendDotLivenessAlert(store,liveness,policy,sendResult,log) {
  let attempt;
  try {
    // Recheck and take the exact reservation in one writer transaction, before calling the sink.
    attempt=store.inTransaction(()=>{
      const {ready,capacity}=store.dotLivenessSnapshot(store.deadlineEligibility(),policy);
      const reason=capacity.state!=='known'?'capacity_unknown_before_alert':
        !(capacity.free_lanes>0)?'no_free_lane_before_alert':
        !ready.has(liveness.request_id)?'not_ready_before_alert':null;
      if(reason){
        skipDotLivenessAlert(store,liveness,reason);
        return false;
      }
      // The alert for each worker ran first in this pass. One wait gets one alert.
      if(pickupAlertNamed(store,'dot',liveness.request_id)){
        leaveDotLivenessAlert(store.db,liveness);
        return false;
      }
      return beginDotLivenessAlert(store.db,liveness);
    });
  } catch {
    log({kind:'dot_liveness_alert_recheck_failed'});
    // No sink call has started. Close this observation episode instead of claiming an unconfirmed send.
    store.inTransaction(()=>skipDotLivenessAlert(store,liveness,'observation_failed_before_alert'));
    return;
  }
  if(!attempt)return;
  let accepted=false, refused=false;
  try {
    const result=await sendResult('Dalan attention',
      `dot_pickup_stall: job ${liveness.request_id} remained ready with a free Dot lane in successive samples over ${minutes(liveness.observed_ms)} min. Continuity between samples is unknown. See the requester inbox or dalan status --json.`,
      `alert:dot_liveness:${liveness.id}`,{routine:true});
    accepted=result.ok;
    // Retry only a definite non-send. A caller without a delivery receipt can say only 'unconfirmed'.
    refused=result.disposition!=='unconfirmed'&&classifyDisposition(result)==='retry';
    // This key cannot send again. Start over only after observing another full wait.
    if(result.disposition==='refused:retry_attempts_exhausted')
      store.db.prepare("UPDATE worker_liveness SET alert_state='rejected',closed_ms=?,closure='attempts_exhausted' WHERE id=? AND closed_ms IS NULL AND alert_state='unconfirmed'")
        .run(store.nowMs(),liveness.id);
  } catch { log({kind:'dot_liveness_alert_unconfirmed'}); }
  finally { settleDotLiveness(store.db,liveness.id,accepted,refused); }
}

const activeChecks=new WeakMap();
/** `recoveryPoint` is the state of the automatic backup check (service-recovery-point.mjs), or null for a bridge without one. */
export function checkAlerts(store,log,ownerAttention,{recoveryPoint=null,publicAddress=null,home=null}={}) {
  if(activeChecks.has(store)) return activeChecks.get(store);
  const run=checkAlertsNow(store,log,ownerAttention,recoveryPoint,publicAddress,home).finally(()=>activeChecks.delete(store));
  activeChecks.set(store,run);
  return run;
}
async function checkAlertsNow(store,log,ownerAttention,recoveryPoint,publicAddress,home) {
  ownerAttention?.beginGroupPass?.();
  const limits=loadRedeliveryLimits();
  // Optional ntfy page settings cannot block recording deadlines or using the approved T3 route.
  let settings={};try {settings=config();} catch {log({kind:'alert_settings_unavailable'});}
  const send=ownerAttention?.alert??((title,message,key)=>{logAlert(log,sanitizeAlertFields(title,message),key,false);return false;});
  // Each worker's part is undone alone: a fault here costs only this worker's clock, never the other alerts.
  const pickupFault=(error_class,worker)=>log({kind:'pickup_alert_error',...(worker?{worker}:{}),error_class});
  try {
    for(const worker of store.workers.workers.keys()) try {store.openLostChannelDeadlines(worker);} catch {pickupFault('lost_channel_clock',worker);}
  } catch {pickupFault('lost_channel_clock');}
  let liveness=null;
  try {liveness=store.sweepDispatchDeadlines(limits.dotLivenessLadder??null,worker=>pickupFault('deadline_sweep',worker));} catch {pickupFault('deadline_sweep');}
  // Pickup alerts run first, so an earlier throwing alert cannot starve them, and their own fault stops no other alert.
  const sendResult=ownerAttention?.alertResult??(ownerAttention?.alert
    ?async(...args)=>{const ok=await ownerAttention.alert(...args);return {ok,disposition:ok?'host_accepted':'unconfirmed'};}
    :async(title,message,key)=>{logAlert(log,sanitizeAlertFields(title,message),key,false);return {ok:false,disposition:'no_channel'};});
  try {await sendAdaptivePickupAlerts(store,limits,sendResult,log);} catch(error) {log({kind:'pickup_alert_error',error_class:String(error?.code).startsWith('ERR_SQLITE')?'database_fault':'attention_unconfirmed'});}
  if(liveness)await sendDotLivenessAlert(store,liveness,limits.dotLivenessLadder,sendResult,log);
  // W4: a settlement fault holds one job for repair; tell the operator once per fault (incident id, repair class, no job content).
  const faults=store.settlement.unalertedFaults();
  if(faults.length) {
    const message=`settlement_fault: ${faults.length} job(s) could not be ended cleanly and are held for repair: ${faults.map(f=>`${f.request_id??`${f.kind} ${f.obligation_id}`} (${f.repair_class}, ${f.incident_id})`).join(', ')}. Other jobs are not affected.`;
    if(await send('Dalan attention',message,`alert:settlement_fault:${faults[0].incident_id}`)) store.settlement.markFaultsAlerted(faults.map(f=>f.incident_id));
  }
  // W1-20 (v3 W1.2): a job held because its stop is unproved keeps a lane charged; tell the owner once per hold episode.
  // Ids and reasons only (no job content). The mark is set only when the notice was delivered.
  // The key names the episode (held_at is reset on every reopen), so an owner channel that replays a delivered key never
  // swallows the notice of a later episode of the same claim. A cancel reason ('cancelled: <the requester's words>') is shown
  // as 'cancelled' only; the bridge's own expiry evidence (tool counts, last error) is kept.
  for(const h of store.unalertedStopUnprovedHolds()) {
    const reason=String(h.reason??'');
    const why=[reason.startsWith('cancelled:')?'cancelled':reason,h.fence_refused].filter(Boolean).join(': ');
    const message=`held_stop_unproved: job ${h.request_id} (worker ${h.worker}, epoch ${h.epoch}) is held and keeps its lane: ${why}. It is freed when the host shows the run stopped, or when you retire the charge${h.review_id?` (review ${h.review_id}; dalan retire list, then dalan retire decide ${h.review_id} --generation N)`:' (dalan retire list)'}.`;
    const notice=await sendResult('Dalan attention',message,`alert:held_stop_unproved:${h.request_id}:${h.claim_id}:${h.epoch}:${h.held_at}`,
      {groupKind:'held_stop_unproved'});
    if(notice.ok)store.markStopUnprovedHoldsAlerted([h]);
    else if(notice.disposition!=='collected')store.deferStopUnprovedHoldAlert(h);
  }
  // R-13b: a queued legacy job stranded by the cutover will never be granted; tell the owner once per job (ids only).
  // The alert_episodes row remembers delivery; a declined send defers the retry, as held_stop_unproved does.
  store.deleteStaleStrandedRetryRows();
  const strandedJobs=store.strandedLegacyJobs(100,{unalertedOnly:true});
  for(const job of strandedJobs) {
    const condition=`legacy_stranded:${job.request_id}`;
    if(store.db.prepare('SELECT attention_sent_at FROM alert_episodes WHERE condition=?').get(condition)?.attention_sent_at)continue;
    const retryKey=`legacy_stranded_alert_retry:${job.request_id}`;
    const retryAfter=Number(store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(retryKey)?.value??0);
    if(retryAfter>store.nowMs())continue;
    const message=`legacy_stranded: job ${job.request_id} was queued before the cutover with no named consumer, so it will never be granted. Cancel it, or resubmit it with a named consumer.`;
    const notice=await sendResult('Dalan attention',message,`alert:legacy_stranded:${job.request_id}`,{groupKind:'legacy_stranded'});
    if(notice.ok) {
      store.db.prepare('INSERT INTO alert_episodes(condition,active,started_at,last_change_at,attention_sent_at) VALUES(?,0,NULL,?,?) ON CONFLICT(condition) DO UPDATE SET attention_sent_at=excluded.attention_sent_at').run(condition,store.stamp(),store.stamp());
      store.db.prepare('DELETE FROM bridge_state WHERE key=?').run(retryKey);
    } else if(notice.disposition!=='collected')store.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(retryKey,String(store.nowMs()+600000));
  }
  // W4: each open settlement incident's notice, acknowledgement reminder (5 min) and backup escalation (15 min) (src/w4-clock.mjs).
  for(const n of store.settlement.pendingIncidentNotices())
    if(await send(n.title,n.message,n.key)) store.settlement.markIncidentNotice(n.incident_id,n.stage,n.monitor);
  // A message whose arrival is unknown asks nothing of the owner, so it is a line here and in the status (uncertain_terminal_deliveries).
  for(const {notification_id} of store.unloggedUncertainDeliveries()) {
    log({kind:'alert',alert_class:'uncertain_delivery'});
    store.uncertainDeliveryLogged(notification_id);
  }
  await breakAlerts(store,send,limits);
  // Episodes opened under the old condition name continue under the current one.
  store.db.prepare("UPDATE OR IGNORE alert_episodes SET condition='skipped_by_worker' WHERE condition='skipped_by_dot'").run();
  // A lost wake-up channel has no alert of its own any more (adaptive-pickup-alert.mjs names it). An open one ends without a word.
  store.db.prepare("UPDATE alert_episodes SET active=0,started_at=NULL,last_change_at=?,attention_sent_at=NULL WHERE active=1 AND condition GLOB 'worker_push_missing:*'").run(store.stamp());
  await store.refreshStatusReads();
  const status=store.status({limits}),lead=warningLead(settings.ALERT_LEAD_MS,log);
  await dispatchDeadlineAlerts(store,status,send);
  const live=status, classes=live.queue_classes, queued=status.counts.find(x=>x.status==='queued')?.count||0;
  const slots=`${live.claimed_outer_count} of ${live.max_claimed_outer_assignments} slots claimed`;
  const expiresAt=status.subscription.expires_at?Date.parse(status.subscription.expires_at):null;
  // Estimated limits are metrics: reaching one pages once and holds nothing.
  const over=store.overEstimate(limits);
  const denied=status.claim_denied??{count:0,request_ids:[]};
  let steward;try {steward=stewardHealth({nowMs:store.nowMs()});} catch {steward={enabled:false,errors:[],refused:[]};}
  const stewardFix=`Check systemctl --user status ${steward.timer} and run dalan steward status.`;
  const firstError=steward.errors[0];
  const conditions={
    claim_denied:{active:denied.count>0,message:()=>`claim_denied: the worker reported a claim denial for ${denied.count} queued assignment(s): ${denied.request_ids.join(', ')}.${denied.capacity_hold_until?` A bridge re-wake hold is active (at most until ${denied.capacity_hold_until}).`:''} Inspect with dalan get ID.`},
    skipped_by_worker:{active:status.skipped_by_worker.count>0,message:()=>`skipped_by_worker: the worker listed but did not claim ${status.skipped_by_worker.count} queued assignment(s) despite free lanes: ${status.skipped_by_worker.request_ids.join(', ')}. They now list after their peers; cancel and re-issue, or take the work yourself.`},
    usage_over_estimate:{routine:true,active:over.length>0,message:()=>`usage_over_estimate: ${over.map(o=>`${o.name} ${o.used}/${o.limit}${o.learned!==undefined?` (configured ${o.configured}, learned ${o.learned} from break ${o.break_id}${o.learned<o.limit?', floored':''})`:''}`).join('; ')}. Estimates only; the bridge holds no work for them. Inspect with dalan learned.`},
    subscription_lapse:{active:status.subscriptions_active>0&&expiresAt&&expiresAt-store.nowMs()<=lead},
    subscription_inactive:{active:status.subscriptions_active===0},
    callback_auth:{active:status.subscription.auth_failures>=3},
    pause_suspected:{active:classes.pause_suspected>0&&queued>0,message:()=>`pause_suspected: no worker tool call for ${minutes(live.worker_silence_ms??live.oldest_unclaimed_event_2xx_age_ms??0)} min while ${queued} assignments are queued (${slots}). Pause cause unconfirmed.`},
    stale_claims:{active:live.stale_claims.count>0,message:()=>`stale_claims: ${live.stale_claims.count} claimed assignment(s) with no progress or job-specific tool activity observed for up to ${minutes(live.stale_claims.max_idle_ms)} min (${slots}). Inactivity alone does not show that a lease expired or that another claimant can take over. Inspect with dalan claims.`},
    unclaimed_queued:{active:(live.unclaimed_after_reannounce?.count??0)>0,message:()=>`unclaimed_queued: ${live.unclaimed_after_reannounce.count} queued assignments outlived the ${minutes(limits.rewakeWindowMs)} min re-wake window without a claim (oldest queued ${minutes(live.unclaimed_after_reannounce.oldest_age_ms??0)} min, ${slots}). They are re-woken at most every ${minutes(limits.rewakeStaleMs??1200000)} min; the bridge does not cancel or park them. Inspect with dalan status --json.`},
    steward_stale:{active:steward.enabled&&steward.stale,message:()=>`steward_stale: the steward schedule is on but ${steward.last_pass_at?`its last pass finished ${minutes((steward.age_seconds??0)*1000)} min ago`:'no pass has finished yet'}, so finished patches are not being published and failing pull requests are not being repaired. ${stewardFix}`},
    steward_failing:{active:steward.enabled&&steward.failing,message:()=>`steward_failing: the last steward pass finished with an error${firstError?`: ${redactNote(firstError.object?`${firstError.object}: ${firstError.message}`:firstError.message??'unknown').slice(0,200)}`:''}. ${stewardFix}`},
    transport_failing:{active:classes.transport_failing>0,message:()=>`transport_failing: ${classes.transport_failing} queued assignments never had an event accepted (oldest unclaimed age ${minutes(live.oldest_queue_age_ms??0)} min).`}
  };
  // While a check runs, for example after a restart, nothing is known yet: an open episode stays open.
  // A check that a restart ended has its own condition: a check that really fails after it is then still told.
  if(['held','verified','not_required'].includes(recoveryPoint?.state)) {
    // Only a proved backup is good news: a check that then really fails must not first read as "recovered".
    conditions.backup_check_interrupted={active:recoveryPoint.state==='held'&&recoveryPoint.interrupted===true,unsaid:recoveryPoint.state==='held',
      message:()=>'backup_check_interrupted: Dalan has not finished a backup check since it was restarted. It tries again by itself; dalan status says when.'};
    if(!recoveryPoint.interrupted) conditions.backup_unproved={active:recoveryPoint.state==='held',
      message:()=>`backup_unproved: Dalan has no backup that it has proved it can restore. ${recoveryPoint.message??''}`.trim()};
  }
  // Unknown (just started, or the provider cannot be asked) neither opens nor ends an episode.
  if(publicAddress) conditions.public_address_closed={active:publicAddress.state!=='open',delayMs:ADDRESS_ATTENTION_DELAY_MS,
    message:()=>`public_address_closed: ${addressText(publicAddress,home)}`};
  Object.assign(conditions,workerSilentConditions(store,status),workerCannotWorkConditions(store,status),deliveryBlocksJobConditions(store));
  for(const [name,{active,message,delayMs=ALERT_ATTENTION_DELAY_MS,hold=false,unsaid=false,routine=false}] of Object.entries(conditions)) {
    const old=store.db.prepare('SELECT active,started_at,attention_sent_at FROM alert_episodes WHERE condition=?').get(name);
    const now=store.stamp();
    if(active) {
      const started=old?.active&&old.started_at?old.started_at:now;
      if(!old?.active||!old.started_at)store.db.prepare('INSERT INTO alert_episodes(condition,active,started_at,last_change_at,attention_sent_at) VALUES(?,1,?,?,NULL) ON CONFLICT(condition) DO UPDATE SET active=1,started_at=excluded.started_at,last_change_at=excluded.last_change_at,attention_sent_at=NULL').run(name,started,now);
      if(store.nowMs()-Date.parse(started)>=delayMs&&!old?.attention_sent_at&&!hold) {
        // The episode start is stored before publishing; use it to reproduce the same key after any retry or restart.
        const idempotencyKey=`alert:attention:${name}:${started}`;
        const published=await send('Dalan attention',message?message():`${name}: inspect dalan status --json`,idempotencyKey,{routine,...(name.includes(':')?{groupKind:name.split(':')[0]}:{})});
        if(published)store.db.prepare('UPDATE alert_episodes SET attention_sent_at=? WHERE condition=? AND active=1 AND attention_sent_at IS NULL').run(store.stamp(),name);
      }
    } else if(old?.active) {
      // The end of a routine alert is no news and takes none of the day's places.
      if(old.attention_sent_at&&!unsaid&&!routine) {
        const idempotencyKey=`alert:recovery:${name}:${old.started_at??old.attention_sent_at}`;
        // Close the episode unless the recovered message did not go out, as far as Dalan can tell: an uncertain send may have
        // arrived, and keeping the episode open would swallow every later occurrence of the condition.
        const recovered=await sendResult('Dalan recovered',`${name} resolved`,idempotencyKey);
        if(classifyDisposition(recovered)==='retry')continue;
      }
      store.db.prepare('UPDATE alert_episodes SET active=0,started_at=NULL,last_change_at=?,attention_sent_at=NULL WHERE condition=?').run(now,name);
    }
  }
  await stewardRefusedAlerts(store,steward,send);
  try { await workerResultsAlerts(store,send); } catch { log({kind:'worker_results_alert_error'}); }
  try { await notesOnlyContinuationAlerts(store,send); } catch { log({kind:'notes_only_continuation_alert_error'}); }
  const denials=store.denialNotes();
  if(denials.matches.length) {
    // This diagnostic is journal-only; content remains on the original authenticated job read.
    log({kind:'alert',alert_class:'denial_mentioned',matched_count:denials.matches.length});
  }
  store.ackDenialNotes(denials);
  await unreadMessageAlerts(store,send);
  await ownerAttention?.flushGroups?.();
}

const UNREAD_MESSAGES='worker_unread_messages:';
// One alert for a worker that has fallen behind, however many messages wait. It holds until the worker has read all of them; only then can
// the next one be news. The status already gives a sanitized, bounded preview, and only the same owner route receives it.
async function unreadMessageAlerts(store,send) {
  const behind=new Map();
  for(const warning of store.ownerUnreadMessageWarnings?.()??[]) behind.set(warning.worker,[...behind.get(warning.worker)??[],warning]);
  const open=openEpisodes(store,UNREAD_MESSAGES), now=store.stamp();
  for(const condition of open.keys()) if(!behind.has(condition.slice(UNREAD_MESSAGES.length)))
    store.db.prepare('UPDATE alert_episodes SET active=0,last_change_at=?,attention_sent_at=NULL WHERE condition=?').run(now,condition);
  for(const [worker,rows] of behind) {
    const condition=UNREAD_MESSAGES+worker, old=open.get(condition), started=old?.started_at??now;
    if(old?.attention_sent_at) continue;
    if(!old) store.db.prepare(`INSERT INTO alert_episodes(condition,active,started_at,last_change_at,attention_sent_at) VALUES(?,1,?,?,NULL)
      ON CONFLICT(condition) DO UPDATE SET active=1,started_at=excluded.started_at,last_change_at=excluded.last_change_at,attention_sent_at=NULL`).run(condition,started,now);
    // The store gives them oldest first.
    const words=rows.length===1?`${worker} has not read a message since ${rows[0].created_at}: ${rows[0].preview}`
      :`${worker} has not read ${rows.length} messages, the oldest from ${rows[0].created_at}. List them: dalan status --all`;
    if(await send('Dalan attention',`worker_unread_message: ${words}`,`alert:${condition}:${started}`,{groupKind:'worker_unread_message',routine:true}))
      store.db.prepare('UPDATE alert_episodes SET attention_sent_at=? WHERE condition=? AND active=1').run(store.stamp(),condition);
  }
}
