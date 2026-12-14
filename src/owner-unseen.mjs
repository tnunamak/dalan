// What the owner would be alerted about and has not seen (v3 W2.1: the inbox stays complete when nothing is sent).
// Read-only aggregation over rows the Store already keeps. It sends nothing and never changes the attention opt-in default.

/** The kinds counted as unseen, in the order `dalan status` prints them. */
export const OWNER_UNSEEN_KINDS=Object.freeze(['blocked_notes','blocked_results','open_questions','held','refused_notes']);

/** v3 is silent on how long a refused notify_owner call stays unseen: it has no read marker (its text is never stored). */
export const REFUSED_NOTE_WINDOW_MS=7*24*3600*1000;

// A missing table (a minimal database) counts as none. Each query returns [{n,oldest}] with `oldest` an ISO time or epoch ms.
const QUERIES={
  // A worker's BLOCKED: progress note on a job still open, with no owner answer after it and no alert delivered since.
  blocked_notes:`SELECT p.request_id,max(p.created_at) at FROM progress p JOIN assignments a USING(request_id)
    WHERE a.status NOT IN ('finished','cancelled') AND p.note LIKE '%BLOCKED:%'
      AND NOT EXISTS(SELECT 1 FROM owner_notes o WHERE o.request_id=p.request_id AND o.at>=p.created_at)
      AND NOT EXISTS(SELECT 1 FROM notifications n WHERE n.request_id=p.request_id AND n.kind IN ('blocker','t3') AND n.state='delivered' AND n.created_at>=p.created_at)
    GROUP BY p.request_id`,
  // Finished with outcome blocked that the asker has not taken in (the unreceiptedResults pattern).
  blocked_results:`SELECT a.request_id,r.created_at at FROM assignments a JOIN reports r USING(request_id)
    WHERE a.status='finished' AND r.outcome='blocked'
      AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)`,
  open_questions:`SELECT q.request_id||':'||q.question_id id,q.asked_at at FROM job_questions q JOIN assignments a USING(request_id)
    WHERE q.answer IS NULL AND a.status NOT IN ('finished','cancelled')`,
  // Wakes held for a stopped parent, inbox events held or parked (once per event, however many readers parked it), and follow-ups held for a result.
  held:`SELECT id,created_at at FROM notifications WHERE held_kind IS NOT NULL AND state IN ('pending','quiet')
    UNION ALL SELECT event_id,MIN(first_at) FROM w2_inbox_dispositions WHERE disposition IN ('held','parked') GROUP BY event_id
    UNION ALL SELECT request_id,created_at FROM held_followups WHERE state='held'`,
  // notify_owner calls that reached no channel. The audit row is the typed disposition (result_status says why).
  refused_notes:`SELECT call_id,at FROM t3_audit WHERE tool='notify_owner' AND result_status LIKE 'error:%' AND at>=?`,
};

export function unseenAlerts(db,now=Date.now(),{channel='none',suppressed=0}={}) {
  const counts={},oldest={};
  for(const kind of OWNER_UNSEEN_KINDS) {
    let rows=[];
    try { rows=db?.prepare(QUERIES[kind]).all(...(kind==='refused_notes'?[new Date(now-REFUSED_NOTE_WINDOW_MS).toISOString()]:[]))??[]; } catch { rows=[]; }
    counts[kind]=rows.length;
    const times=rows.map(row=>typeof row.at==='number'?row.at:Date.parse(row.at)).filter(Number.isFinite);
    oldest[kind]=times.length?Math.max(0,Math.round((now-Math.min(...times))/1000)):null;
  }
  const total=OWNER_UNSEEN_KINDS.reduce((sum,kind)=>sum+counts[kind],0);
  const ages=Object.values(oldest).filter(age=>age!==null);
  // Counted whatever the channel is. With no channel, or an alert that was suppressed, nothing was sent: the owner has not seen it.
  const reason=channel==='none'?'no_owner_thread':suppressed>0?'suppressed':'unread';
  return {counts,total,oldest_age_seconds:ages.length?Math.max(...ages):null,reason:total>0?reason:null,kinds:OWNER_UNSEEN_KINDS};
}
