// What the owner would be alerted about and has not seen (v3 W2.1: the inbox stays complete when nothing is sent).
// Read-only aggregation over rows the Store already keeps. It sends nothing and never changes the attention opt-in default.
import { waitIsOverSql } from './destinations/preparation-wait.mjs';
import { decidedSql } from './consumption.mjs';
import { correctedSql } from './open-results.mjs';
import { FAILED_COMMANDS_SQL } from './same-job-attempts.mjs';
import { progressType } from './lifecycle.mjs';
import { OWNER_ACTION_NOTE_FILTER_SQL, isOwnerActionNote } from './owner-notice-truth.mjs';
import { defaultInboxScope, streamRef, PARKED_EFFECT_IS_LATEST } from './w2-owner-inbox-stream.mjs';

/** The kinds counted as unseen, in the order `dalan status` prints them. */
export const OWNER_UNSEEN_KINDS=Object.freeze(['blocked_notes','blocked_results','open_questions','held','unresolved_alerts','parked_effects','refused_notes','failed_commands','agent_messages']);

/** v3 is silent on how long a refused notify_owner call stays unseen: it has no read marker (its text is never stored). */
export const REFUSED_NOTE_WINDOW_MS=7*24*3600*1000;

/** The Store.cachedStatusRead key /status reads these counts through (one computation per status window). */
export const OWNER_UNSEEN_CACHE_KEY='owner_unseen';
// Counting blocked results reads every blocked report, so with a long history it is slow and is kept longer. It has its own key:
// what a person must answer or decide is quick to count and must not wait for it. Open questions and jobs whose command failed are read afresh each time.
export const OWNER_UNSEEN_SLOW_CACHE_KEY=`${OWNER_UNSEEN_CACHE_KEY}_slow`;
export const SLOW_KINDS=Object.freeze(['blocked_results']);
const FRESH_KINDS=Object.freeze(['open_questions','failed_commands']);

/** The counts for /status, read through the kept window; computed_at is the time of the oldest part. */
export function statusUnseenCounts(db,statusRead,now=Date.now()) {
  const kept=OWNER_UNSEEN_KINDS.filter(kind=>!SLOW_KINDS.includes(kind)&&!FRESH_KINDS.includes(kind));
  const reads=[statusRead(OWNER_UNSEEN_CACHE_KEY,at=>unseenCounts(db,at,kept),{history:false}),
    statusRead(OWNER_UNSEEN_SLOW_CACHE_KEY,at=>unseenCounts(db,at,SLOW_KINDS))];
  const parts=[...reads.map(read=>read.value),unseenCounts(db,now,FRESH_KINDS)];
  const unknown=parts.flatMap(part=>part.unknown??[]);
  const inOrder=field=>Object.fromEntries(OWNER_UNSEEN_KINDS.map(kind=>[kind,parts.find(part=>kind in part[field])[field][kind]]));
  return {value:{counts:inOrder('counts'),oldest_ms:inOrder('oldest_ms'),...(unknown.length?{unknown}:{})},
    computed_at:reads.map(read=>read.computed_at).sort()[0]};
}

// Each query returns rows of {n, oldest}: a count and the oldest time (ISO text or epoch ms) of one part. Rows are summed, so no
// query builds a row per item; parts whose times use different types stay separate rows. A missing table counts as none.
// blocked_notes is the one exception: it returns the few candidate notes of open jobs (see blockedNoteRows).
export const UNSEEN_SQL=Object.freeze({
  // A blocked note on a job still open, with no owner answer after it and no alert delivered since. Starts from the open jobs (a few
  // dozen) so it never reads the whole progress history. LIKE '%BLOCKED:%' (case-insensitive) only narrows the candidates: whether
  // a note is blocked is decided in unseenCounts by progressType, the same rule blocker forwarding uses (/^\s*BLOCKED:/im).
  // The runner's notice that no work is visible yet asks the owner nothing, so it is not one of them.
  blocked_notes:`SELECT p.request_id,p.note,p.created_at at
    FROM assignments a CROSS JOIN progress p ON p.request_id=a.request_id
    WHERE a.status NOT IN ('finished','cancelled') AND p.note LIKE '%BLOCKED:%' AND ${OWNER_ACTION_NOTE_FILTER_SQL}
      AND NOT EXISTS(SELECT 1 FROM owner_notes o WHERE o.request_id=p.request_id AND o.at>=p.created_at)
      AND NOT EXISTS(SELECT 1 FROM notifications n WHERE n.request_id=p.request_id AND n.kind IN ('blocker','t3') AND n.state='delivered' AND n.created_at>=p.created_at)`,
  // Finished with outcome blocked that the asker has not taken in (the unreceiptedResults pattern). Starts from the blocked
  // reports, which are a fraction of the finished jobs. One that was filed as stale has a count of its own.
  blocked_results:`SELECT count(*) n,min(r.created_at) oldest FROM reports r CROSS JOIN assignments a ON a.request_id=r.request_id
    WHERE r.outcome='blocked' AND a.status='finished'
      AND NOT EXISTS(SELECT 1 FROM job_deletions j WHERE j.request_id=a.request_id)
      AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=a.request_id)
      AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)
      AND NOT ${correctedSql('a.request_id')}`,
  open_questions:`SELECT count(*) n,min(q.asked_at) oldest FROM job_questions q JOIN assignments a USING(request_id)
    WHERE q.answer IS NULL AND a.status NOT IN ('finished','cancelled')`,
  // Held jobs only: the current owner inbox's unsettled result-check jobs, plus held follow-ups, each job once.
  held:`SELECT count(*) n,min(f) oldest FROM (SELECT request_id,min(f) f FROM (
      SELECT request_id,min(first_at) f FROM w2_inbox_dispositions d
      WHERE disposition IN ('held','parked') AND owner_ref='bridge-local-admin' AND filter='*' AND scope_request='' AND (installation_ref||char(0)||stream_ref) IN (SELECT value FROM json_each(?))
        AND EXISTS(SELECT 1 FROM reports r CROSS JOIN delegated_result_obligations o ON o.report_id=r.receipt_id WHERE r.request_id=d.request_id AND (o.kind='verification' AND o.state='open' OR o.kind='landing' AND o.state='unresolved')) GROUP BY request_id
      UNION ALL SELECT request_id,min(unixepoch(created_at)*1000) FROM held_followups WHERE state='held' GROUP BY request_id
    ) GROUP BY request_id)`,
  // Alerts that could not be sent. The key of an alert names its condition and the start of the episode, for example
  // alert:dispatch_deadline:fern:2026-01-01T00:00:00.000Z (a growth notice adds :growth:N). Only an episode recorded as ended, or a
  // later one, proves that the alert is over. An alert about a message whose delivery is unknown is over when its job is decided or
  // cancelled; one about offered jobs, when that worker has claimed a job since;
  // one about a message or follow-up that could not go out, when that no longer waits. Every other alert stays; none leaves by age.
  unresolved_alerts:`WITH alert AS MATERIALIZED (SELECT e.reserved_ms,e.event_id,CASE WHEN instr(e.event_id,':growth:')>0 THEN substr(e.event_id,1,instr(e.event_id,':growth:')-1) ELSE e.event_id END key
      FROM w2_effects e WHERE e.owner_ref='owner' AND e.action_kind='attention' AND e.state IN ('held','rejected_before_accept','uncertain') AND ${PARKED_EFFECT_IS_LATEST}
        AND e.event_id NOT GLOB 'notify:*:batch-*' /* counted as agent_messages */),
    episode AS (SELECT reserved_ms,event_id,substr(key,-24) started,CASE WHEN julianday(substr(key,-24)) IS NULL THEN NULL
      WHEN key GLOB 'alert:attention:*' THEN substr(key,17,length(key)-41) WHEN key GLOB 'alert:dispatch_deadline:*' THEN substr(key,7,length(key)-31) END condition FROM alert)
    SELECT count(*) n,min(reserved_ms) oldest FROM episode p WHERE NOT EXISTS(SELECT 1 FROM alert_episodes a WHERE a.condition=p.condition AND (a.active=0 OR a.started_at>p.started))
      AND NOT (p.event_id GLOB 'alert:uncertain:*' AND EXISTS(SELECT 1 FROM notifications n JOIN assignments a ON a.request_id=n.request_id
        WHERE n.id=substr(p.event_id,17) AND (a.status='cancelled' OR ${decidedSql('n.request_id')})))
      AND NOT ${waitIsOverSql('p.event_id')}
      AND NOT (p.event_id GLOB 'claim-offer-stalled:*:*' AND COALESCE((SELECT c.claimed_at FROM claims c
        WHERE CAST(c.worker AS TEXT)=substr(p.event_id,21,length(p.event_id)-57) ORDER BY c.claimed_at DESC LIMIT 1),'')>strftime('%Y-%m-%dT%H:%M:%fZ',p.reserved_ms/1000.0,'unixepoch'))`,
  parked_effects:`SELECT count(*) n,min(reserved_ms) oldest FROM w2_effects e WHERE e.owner_ref='owner' AND e.action_kind<>'attention' AND e.state IN ('held','rejected_before_accept','uncertain') AND ${PARKED_EFFECT_IS_LATEST}`,
  // notify_owner calls that reached no channel. The audit row is the typed disposition (result_status says why).
  refused_notes:`SELECT count(*) n,min(at) oldest FROM t3_audit WHERE tool='notify_owner' AND result_status LIKE 'error:%' AND at>=?`,
  // Not a blocked note: no worker wrote it. Counted also once its sender was told, for it waits until a person acts.
  failed_commands:FAILED_COMMANDS_SQL,
  // What agents wrote to the owner that no delivery brought. Listed in the inbox, with the delivered ones.
  agent_messages:"SELECT count(*) n,min(created_at) oldest FROM agent_messages WHERE read_at IS NULL AND state<>'delivered'",
});

const ms=value=>typeof value==='number'?value:typeof value==='string'?Date.parse(value):NaN;
const missingTable=error=>/no such table/i.test(String(error?.message));

/** The active owner installations whose inbox scope counts as held (src/w2-owner-inbox-stream.mjs scope rules). */
export const ACTIVE_INBOX_SCOPES_SQL="SELECT installation_id,incarnation FROM w2_installations WHERE owner_ref='owner' AND state='active'";
// JSON list of "installation\0stream_ref" for the one scope the inbox page reads with no installation named (defaultInboxScope:
// the single active installation, else the constant bridge-local generation-1 scope), so status and the inbox agree.
function activeInboxScopes(db) {
  let rows=[];
  try { rows=db.prepare(ACTIVE_INBOX_SCOPES_SQL).all(); } catch(error) { if(!missingTable(error)) throw error; }
  const scope=defaultInboxScope(rows);
  return JSON.stringify([`${scope.installation}\0${streamRef(scope.generation)}`]);
}

// One {n, oldest} row per job with a blocked note: the job counts once, at its newest blocked note.
function blockedNoteRows(rows) {
  const newest=new Map();
  for(const row of rows) if(isOwnerActionNote(row.note)&&progressType(String(row.note??''))==='blocked') {
    const at=ms(row.at);
    if(!newest.has(row.request_id)||at>newest.get(row.request_id)) newest.set(row.request_id,at);
  }
  return newest.size?[{n:newest.size,oldest:Math.min(...newest.values())}]:[];
}

/**
 * The counts and the oldest time (epoch ms, or null) per kind, as of `now`. This is the part /status caches. A missing table (a
 * minimal database) counts as none; any other failure makes that kind's count null (unknown) and lists it in `unknown`, so a
 * failed read is never shown, or cached, as zero.
 */
export function unseenCounts(db,now=Date.now(),kinds=OWNER_UNSEEN_KINDS) {
  const counts={},oldest_ms={},unknown=[];
  for(const kind of kinds) {
    let rows;
    try { rows=db.prepare(UNSEEN_SQL[kind]).all(...(kind==='refused_notes'?[new Date(now-REFUSED_NOTE_WINDOW_MS).toISOString()]:kind==='held'?[activeInboxScopes(db)]:[])); }
    catch(error) {
      if(!db||missingTable(error)) rows=[];
      else { counts[kind]=null; oldest_ms[kind]=null; unknown.push(kind); continue; }
    }
    if(kind==='blocked_notes') rows=blockedNoteRows(rows);
    counts[kind]=rows.reduce((sum,row)=>sum+Number(row.n??0),0);
    const times=rows.filter(row=>Number(row.n)>0).map(row=>ms(row.oldest)).filter(Number.isFinite);
    oldest_ms[kind]=times.length?Math.min(...times):null;
  }
  return {counts,oldest_ms,...(unknown.length?{unknown}:{})};
}

/** The status view of a counts read: ages as of `now`, and why the owner has not seen them. */
export function unseenView({counts,oldest_ms,unknown},now=Date.now(),{channel='none',suppressed=0}={}) {
  const oldest=Object.fromEntries(OWNER_UNSEEN_KINDS.map(kind=>[kind,!Number.isFinite(oldest_ms[kind])?null:Math.max(0,Math.round((now-oldest_ms[kind])/1000))]));
  const total=OWNER_UNSEEN_KINDS.reduce((sum,kind)=>sum+(counts[kind]??0),0);
  const ages=Object.values(oldest).filter(age=>age!==null);
  // Counted whatever the channel is. With no channel, or an alert that was suppressed, nothing was sent: the owner has not seen it.
  const reason=channel==='none'?'no_owner_thread':suppressed>0?'suppressed':'unread';
  return {counts:{...counts},total,oldest_age_seconds:ages.length?Math.max(...ages):null,reason:total>0?reason:null,kinds:OWNER_UNSEEN_KINDS,
    ...(unknown?.length?{unknown:[...unknown]}:{})};
}

/** Exact counts now (no cache). */
export function unseenAlerts(db,now=Date.now(),options={}) { return unseenView(unseenCounts(db,now),now,options); }
