// What the owner would be alerted about and has not seen (v3 W2.1: the inbox stays complete when nothing is sent).
// Read-only aggregation over rows the Store already keeps. It sends nothing and never changes the attention opt-in default.
import { progressType } from './lifecycle.mjs';
import { defaultInboxScope, streamRef, PARKED_EFFECT_IS_LATEST } from './w2-owner-inbox-stream.mjs';

/** The kinds counted as unseen, in the order `dalan status` prints them. */
export const OWNER_UNSEEN_KINDS=Object.freeze(['blocked_notes','blocked_results','open_questions','held','refused_notes']);

/** v3 is silent on how long a refused notify_owner call stays unseen: it has no read marker (its text is never stored). */
export const REFUSED_NOTE_WINDOW_MS=7*24*3600*1000;

/** The Store.cachedStatusRead key /status reads these counts through (one computation per status window). */
export const OWNER_UNSEEN_CACHE_KEY='owner_unseen';
// Counting blocked results reads every blocked report, so with a long history it is slow and is kept longer. It has its own key:
// what a person must answer or decide is quick to count and must not wait for it. Open questions are read afresh each time.
const SLOW_KINDS=Object.freeze(['blocked_results']), FRESH_KINDS=Object.freeze(['open_questions']);

/** The counts for /status, read through the kept window; computed_at is the time of the oldest part. */
export function statusUnseenCounts(db,statusRead,now=Date.now()) {
  const kept=OWNER_UNSEEN_KINDS.filter(kind=>!SLOW_KINDS.includes(kind)&&!FRESH_KINDS.includes(kind));
  const reads=[statusRead(OWNER_UNSEEN_CACHE_KEY,at=>unseenCounts(db,at,kept),{history:false}),
    statusRead(`${OWNER_UNSEEN_CACHE_KEY}_slow`,at=>unseenCounts(db,at,SLOW_KINDS))];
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
  blocked_notes:`SELECT p.request_id,p.note,p.created_at at
    FROM assignments a CROSS JOIN progress p ON p.request_id=a.request_id
    WHERE a.status NOT IN ('finished','cancelled') AND p.note LIKE '%BLOCKED:%'
      AND NOT EXISTS(SELECT 1 FROM owner_notes o WHERE o.request_id=p.request_id AND o.at>=p.created_at)
      AND NOT EXISTS(SELECT 1 FROM notifications n WHERE n.request_id=p.request_id AND n.kind IN ('blocker','t3') AND n.state='delivered' AND n.created_at>=p.created_at)`,
  // Finished with outcome blocked that the asker has not taken in (the unreceiptedResults pattern). Starts from the blocked
  // reports, which are a fraction of the finished jobs.
  blocked_results:`SELECT count(*) n,min(r.created_at) oldest FROM reports r CROSS JOIN assignments a ON a.request_id=r.request_id
    WHERE r.outcome='blocked' AND a.status='finished'
      AND NOT EXISTS(SELECT 1 FROM job_deletions j WHERE j.request_id=a.request_id)
      AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)`,
  open_questions:`SELECT count(*) n,min(q.asked_at) oldest FROM job_questions q JOIN assignments a USING(request_id)
    WHERE q.answer IS NULL AND a.status NOT IN ('finished','cancelled')`,
  // Wakes held for a stopped parent, inbox events held or parked in the active owner-inbox scope only (once per event;
  // old-generation scopes after a re-pair and non-inbox scopes never count), effects parked in the states the inbox
  // shows as parked, and follow-ups held for a result. The ? is the JSON active-scope list from activeInboxScopes.
  held:`SELECT count(*) n,min(created_at) oldest FROM notifications WHERE held_kind IS NOT NULL AND state IN ('pending','quiet')
    UNION ALL SELECT count(*),min(f) FROM (SELECT MIN(first_at) f FROM w2_inbox_dispositions WHERE disposition IN ('held','parked') AND owner_ref='bridge-local-admin' AND filter='*' AND scope_request='' AND (installation_ref||char(0)||stream_ref) IN (SELECT value FROM json_each(?)) GROUP BY event_id)
    UNION ALL SELECT count(*),min(reserved_ms) FROM w2_effects e WHERE e.owner_ref='owner' AND e.state IN ('held','rejected_before_accept','uncertain') AND ${PARKED_EFFECT_IS_LATEST}
    UNION ALL SELECT count(*),min(created_at) FROM held_followups WHERE state='held'`,
  // notify_owner calls that reached no channel. The audit row is the typed disposition (result_status says why).
  refused_notes:`SELECT count(*) n,min(at) oldest FROM t3_audit WHERE tool='notify_owner' AND result_status LIKE 'error:%' AND at>=?`,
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
  for(const row of rows) if(progressType(String(row.note??''))==='blocked') {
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
  const oldest=Object.fromEntries(OWNER_UNSEEN_KINDS.map(kind=>[kind,oldest_ms[kind]===null?null:Math.max(0,Math.round((now-oldest_ms[kind])/1000))]));
  const total=OWNER_UNSEEN_KINDS.reduce((sum,kind)=>sum+(counts[kind]??0),0);
  const ages=Object.values(oldest).filter(age=>age!==null);
  // Counted whatever the channel is. With no channel, or an alert that was suppressed, nothing was sent: the owner has not seen it.
  const reason=channel==='none'?'no_owner_thread':suppressed>0?'suppressed':'unread';
  return {counts:{...counts},total,oldest_age_seconds:ages.length?Math.max(...ages):null,reason:total>0?reason:null,kinds:OWNER_UNSEEN_KINDS,
    ...(unknown?.length?{unknown:[...unknown]}:{})};
}

/** Exact counts now (no cache). */
export function unseenAlerts(db,now=Date.now(),options={}) { return unseenView(unseenCounts(db,now),now,options); }
