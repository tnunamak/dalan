// Results that nobody has said anything about. A sender that sends its next job is told how many of its own still wait and which
// ones Dalan has filed as stale since; `dalan status` counts the two apart. Pull only: nobody is woken for it.

const plural=(n,one)=>`${n} ${one}${n===1?'':'s'}`;
const HOUR=3600000, DAY=24*HOUR;
// A sender that sends several jobs at a time is still at work on the newest results.
const FRESH_MS=3*HOUR;
const NAMED=3;
const iso=ms=>new Date(ms).toISOString();
// Finished since ?, with the newest decision row of each. A bridge has an index on the time, so this reads the window only.
const RECENT=`WITH recent AS MATERIALIZED (SELECT r.request_id,r.created_at,(SELECT max(d.id) FROM decisions d WHERE d.request_id=r.request_id) decision_id
  FROM reports r WHERE r.created_at>=?)`;
const SWEPT="EXISTS(SELECT 1 FROM decisions d WHERE d.id=x.decision_id AND d.decision='stale' AND d.via='sweep')";
// A corrected result is closed: what counts is the correction.
const OPEN=`x.decision_id IS NULL AND NOT EXISTS(SELECT 1 FROM job_revisions v JOIN assignments n ON n.request_id=v.request_id
  WHERE v.prior_id=x.request_id AND n.status<>'cancelled')`;

const toldKey=consumer=>`stale_told:${consumer}`;

/** What to tell this sender with the reply to its new job, or null. A stale result is named once: the last one told is kept. */
export function openResultsNote(store,consumer,staleDays) {
  // These names stand for no one in particular: another agent would be asked about results that are not its own.
  if(!consumer||['owner-digest','unnamed-legacy'].includes(consumer)) return null;
  const {db}=store, now=store.nowMs();
  const told=Number(db.prepare('SELECT value FROM bridge_state WHERE key=?').get(toldKey(consumer))?.value??0);
  const rows=db.prepare(`${RECENT} SELECT x.request_id,x.created_at,x.decision_id FROM recent x CROSS JOIN assignments a ON a.request_id=x.request_id
    WHERE a.consumer=? AND a.status='finished' AND (${OPEN} AND x.created_at<? OR x.decision_id>? AND ${SWEPT}) ORDER BY x.created_at,x.request_id`)
    .all(iso(now-2*staleDays*DAY),consumer,iso(now-FRESH_MS),told);
  const waiting=rows.filter(row=>row.decision_id===null), stale=rows.filter(row=>row.decision_id!==null);
  if(!rows.length) return null;
  if(stale.length) db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(toldKey(consumer),String(Math.max(...stale.map(row=>row.decision_id))));
  const ids=stale.slice(0,NAMED).map(row=>row.request_id), more=stale.length-ids.length;
  const note=[
    ...(waiting.length?[`${plural(waiting.length,'earlier result')} of yours still ${waiting.length===1?'waits':'wait'} for you to read it or to say what became of it; the oldest is ${waiting[0].request_id}. The Dalan inbox lists ${waiting.length===1?'it':'them'}.`]:[]),
    ...(stale.length?[`${plural(stale.length,'result')} of yours went ${staleDays} days without a decision, so Dalan filed ${stale.length===1?'it':'them'} as stale: ${ids.join(', ')}${more?` and ${more} more`:''}. You can still decide ${stale.length===1?'it':'them'}; this is said once.`]:[]),
  ].join(' ');
  return {waiting:waiting.length,...(waiting.length?{oldest:waiting[0].request_id,oldest_finished_at:waiting[0].created_at}:{}),went_stale:stale.length,...(stale.length?{went_stale_ids:ids}:{}),note};
}

/** For `dalan status`: finished results without a decision, and apart from them those the sweep filed as stale in the same number of days. */
export function decisionCounts(db,staleDays,now=Date.now()) {
  const open=db.prepare(`${RECENT} SELECT count(*) n,min(x.created_at) oldest FROM recent x CROSS JOIN assignments a ON a.request_id=x.request_id
    WHERE a.status='finished' AND ${OPEN} AND x.created_at<?`).get(iso(now-2*staleDays*DAY),iso(now-FRESH_MS));
  const stale=db.prepare(`${RECENT} SELECT count(*) n FROM recent x JOIN decisions d ON d.id=x.decision_id
    WHERE d.decision='stale' AND d.via='sweep' AND d.at>=?`).get(iso(now-2*staleDays*DAY),iso(now-staleDays*DAY)).n;
  return {undecided:open.n,oldest_finished_at:open.oldest,filed_as_stale:stale,window_days:staleDays};
}
