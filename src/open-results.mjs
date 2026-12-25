// Results that nobody has said anything about. A sender that sends its next job is told how many of its own still wait and which
// ones Dalan has filed as stale since; `dalan status` counts the two apart. Pull only: nobody is woken for it.

const plural=(n,one)=>`${n} ${one}${n===1?'':'s'}`;
const HOUR=3600000, DAY=24*HOUR;
// A sender that sends several jobs at a time is still at work on the newest results.
const FRESH_MS=3*HOUR;
const NAMED=3;
const iso=ms=>new Date(ms).toISOString();
// A corrected result is closed: what counts is the correction. A cancelled correction never carried the work.
export const correctedSql=id=>`EXISTS(SELECT 1 FROM job_revisions v JOIN assignments n ON n.request_id=v.request_id WHERE v.prior_id=${id} AND n.status<>'cancelled')`;
// A sender that comes back after a longer time than this is not told of older jobs.
const TOLD_DAYS=30;
// One sender's finished jobs since ? that have no decision, or whose last one is a filing by the sweep after ?. It starts from
// the index on status and sender: reading the sender of any other job means reading past its whole text.
const MINE=`SELECT a.request_id,r.created_at,d.id decision_id FROM assignments a
  LEFT JOIN decisions d ON d.id=(SELECT max(e.id) FROM decisions e WHERE e.request_id=a.request_id)
  CROSS JOIN reports r ON r.request_id=a.request_id
  WHERE a.status='finished' AND a.cancelled_at IS NULL AND a.consumer=? AND a.created_at>=?
    AND (d.id IS NULL AND r.created_at<? OR d.id>? AND d.decision='stale' AND d.via='sweep') AND NOT ${correctedSql('a.request_id')}
  ORDER BY r.created_at,a.request_id`;

const toldKey=consumer=>`stale_told:${consumer}`;

/** What to tell this sender with the reply to its new job, or null. A stale result is named once: the
 * last one told is kept. If that reply is lost, it is not named again. */
export function openResultsNote(store,consumer,staleDays) {
  // These names stand for no one in particular: another agent would be asked about results that are not its own.
  if(!consumer||['owner-digest','unnamed-legacy'].includes(consumer)) return null;
  const {db}=store, now=store.nowMs();
  const told=Number(db.prepare('SELECT value FROM bridge_state WHERE key=?').get(toldKey(consumer))?.value??0);
  const rows=db.prepare(MINE).all(consumer,iso(now-TOLD_DAYS*DAY),iso(now-FRESH_MS),told);
  const waiting=rows.filter(row=>row.decision_id===null), stale=rows.filter(row=>row.decision_id!==null);
  if(!rows.length) return null;
  if(stale.length) db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(toldKey(consumer),String(Math.max(...stale.map(row=>row.decision_id))));
  const ids=stale.slice(0,NAMED).map(row=>row.request_id), more=stale.length-ids.length;
  const note=[
    ...(waiting.length?[`${plural(waiting.length,'earlier result')} of yours still ${waiting.length===1?'waits':'wait'} for you to read it or to say what became of it; the oldest is ${waiting[0].request_id}. The Dalan inbox lists ${waiting.length===1?'it':'them'}.`]:[]),
    ...(stale.length?[`${plural(stale.length,'result')} of yours went more than ${staleDays} days without a decision, so Dalan filed ${stale.length===1?'it':'them'} as stale: ${ids.join(', ')}${more?` and ${more} more`:''}. You can still decide ${stale.length===1?'it':'them'}; this is said once.`]:[]),
  ].join(' ');
  return {waiting:waiting.length,...(waiting.length?{oldest:waiting[0].request_id,oldest_finished_at:waiting[0].created_at}:{}),went_stale:stale.length,...(stale.length?{went_stale_ids:ids}:{}),note};
}

/** For `dalan status`: finished results without a decision, and apart from them those the sweep filed as stale in the same number of days. */
export function decisionCounts(db,staleDays,now=Date.now()) {
  // A bridge has an index on the time of a report, so this reads the window only.
  const open=db.prepare(`WITH recent AS MATERIALIZED (SELECT r.request_id,r.created_at FROM reports r
      WHERE r.created_at>=? AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=r.request_id))
    SELECT count(*) FILTER (WHERE x.created_at<?) n,min(x.created_at) FILTER (WHERE x.created_at<?) oldest,
      count(*) FILTER (WHERE x.created_at<? AND a.consumer<>'unnamed-legacy' AND NOT EXISTS(SELECT 1 FROM job_deletions j WHERE j.request_id=a.request_id) AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)) unread,
      count(*) FILTER (WHERE x.created_at>=? AND a.consumer<>'unnamed-legacy' AND NOT EXISTS(SELECT 1 FROM job_deletions j WHERE j.request_id=a.request_id) AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)) fresh_unread
    FROM recent x CROSS JOIN assignments a ON a.request_id=x.request_id
    WHERE a.status='finished' AND NOT ${correctedSql('x.request_id')}`).get(iso(now-2*staleDays*DAY),...Array(4).fill(iso(now-FRESH_MS)));
  // By the time of the filing: the result itself can be much older.
  const stale=db.prepare(`SELECT count(*) n FROM decisions f WHERE f.at>=? AND f.decision='stale' AND f.via='sweep'
    AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=f.request_id AND d.id>f.id) AND NOT ${correctedSql('f.request_id')}`).get(iso(now-staleDays*DAY)).n;
  return {undecided:open.n,unread:open.unread,fresh_unread:open.fresh_unread,oldest_finished_at:open.oldest,filed_as_stale:stale,window_days:staleDays};
}
