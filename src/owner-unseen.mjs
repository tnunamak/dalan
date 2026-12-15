// What the owner would be alerted about and has not seen (v3 W2.1: the inbox stays complete when nothing is sent).
// Read-only aggregation over rows the Store already keeps. It sends nothing and never changes the attention opt-in default.

/** The kinds counted as unseen, in the order `dalan status` prints them. */
export const OWNER_UNSEEN_KINDS=Object.freeze(['blocked_notes','blocked_results','open_questions','held','refused_notes']);

/** v3 is silent on how long a refused notify_owner call stays unseen: it has no read marker (its text is never stored). */
export const REFUSED_NOTE_WINDOW_MS=7*24*3600*1000;

/** The Store.cachedStatusRead key /status reads these counts through (one computation per status window). */
export const OWNER_UNSEEN_CACHE_KEY='owner_unseen';

// A worker's blocked note, the way the worker tools define it: a line that starts with BLOCKED: (server.mjs progress, the same
// /^\s*BLOCKED:/im the inbox uses). LIKE is case-insensitive like that /i. Leading blanks are trimmed on the first line only.
const BLOCKED_NOTE=`(ltrim(p.note,' '||char(9,10,13)) LIKE 'BLOCKED:%' OR p.note LIKE '%'||char(10)||'BLOCKED:%')`;

// Each query returns rows of {n, oldest}: a count and the oldest time (ISO text or epoch ms) of one part. Rows are summed, so no
// query builds a row per item; parts whose times use different types stay separate rows. A missing table counts as none.
export const UNSEEN_SQL=Object.freeze({
  // A blocked note on a job still open, with no owner answer after it and no alert delivered since; one per job, at its newest
  // note. Starts from the open jobs (a few dozen) so it never reads the whole progress history.
  blocked_notes:`SELECT count(*) n,min(at) oldest FROM (SELECT p.request_id,max(p.created_at) at
    FROM assignments a CROSS JOIN progress p ON p.request_id=a.request_id
    WHERE a.status NOT IN ('finished','cancelled') AND ${BLOCKED_NOTE}
      AND NOT EXISTS(SELECT 1 FROM owner_notes o WHERE o.request_id=p.request_id AND o.at>=p.created_at)
      AND NOT EXISTS(SELECT 1 FROM notifications n WHERE n.request_id=p.request_id AND n.kind IN ('blocker','t3') AND n.state='delivered' AND n.created_at>=p.created_at)
    GROUP BY p.request_id)`,
  // Finished with outcome blocked that the asker has not taken in (the unreceiptedResults pattern). Starts from the blocked
  // reports, which are a fraction of the finished jobs.
  blocked_results:`SELECT count(*) n,min(r.created_at) oldest FROM reports r CROSS JOIN assignments a ON a.request_id=r.request_id
    WHERE r.outcome='blocked' AND a.status='finished'
      AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)`,
  open_questions:`SELECT count(*) n,min(q.asked_at) oldest FROM job_questions q JOIN assignments a USING(request_id)
    WHERE q.answer IS NULL AND a.status NOT IN ('finished','cancelled')`,
  // Wakes held for a stopped parent, inbox events held or parked (once per event, however many readers parked it), and follow-ups held for a result.
  held:`SELECT count(*) n,min(created_at) oldest FROM notifications WHERE held_kind IS NOT NULL AND state IN ('pending','quiet')
    UNION ALL SELECT count(*),min(f) FROM (SELECT MIN(first_at) f FROM w2_inbox_dispositions WHERE disposition IN ('held','parked') GROUP BY event_id)
    UNION ALL SELECT count(*),min(created_at) FROM held_followups WHERE state='held'`,
  // notify_owner calls that reached no channel. The audit row is the typed disposition (result_status says why).
  refused_notes:`SELECT count(*) n,min(at) oldest FROM t3_audit WHERE tool='notify_owner' AND result_status LIKE 'error:%' AND at>=?`,
});

const ms=value=>typeof value==='number'?value:typeof value==='string'?Date.parse(value):NaN;

/** The counts and the oldest time (epoch ms, or null) per kind, as of `now`. This is the part /status caches. */
export function unseenCounts(db,now=Date.now()) {
  const counts={},oldest_ms={};
  for(const kind of OWNER_UNSEEN_KINDS) {
    let rows=[];
    try { rows=db?.prepare(UNSEEN_SQL[kind]).all(...(kind==='refused_notes'?[new Date(now-REFUSED_NOTE_WINDOW_MS).toISOString()]:[]))??[]; } catch { rows=[]; }
    counts[kind]=rows.reduce((sum,row)=>sum+Number(row.n??0),0);
    const times=rows.filter(row=>Number(row.n)>0).map(row=>ms(row.oldest)).filter(Number.isFinite);
    oldest_ms[kind]=times.length?Math.min(...times):null;
  }
  return {counts,oldest_ms};
}

/** The status view of a counts read: ages as of `now`, and why the owner has not seen them. */
export function unseenView({counts,oldest_ms},now=Date.now(),{channel='none',suppressed=0}={}) {
  const oldest=Object.fromEntries(OWNER_UNSEEN_KINDS.map(kind=>[kind,oldest_ms[kind]===null?null:Math.max(0,Math.round((now-oldest_ms[kind])/1000))]));
  const total=OWNER_UNSEEN_KINDS.reduce((sum,kind)=>sum+counts[kind],0);
  const ages=Object.values(oldest).filter(age=>age!==null);
  // Counted whatever the channel is. With no channel, or an alert that was suppressed, nothing was sent: the owner has not seen it.
  const reason=channel==='none'?'no_owner_thread':suppressed>0?'suppressed':'unread';
  return {counts:{...counts},total,oldest_age_seconds:ages.length?Math.max(...ages):null,reason:total>0?reason:null,kinds:OWNER_UNSEEN_KINDS};
}

/** Exact counts now (no cache). */
export function unseenAlerts(db,now=Date.now(),options={}) { return unseenView(unseenCounts(db,now),now,options); }
