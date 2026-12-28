// Results that nobody has said anything about. A sender that sends its next job is told how many of its own still wait. Pull only: nobody is
// woken for it.

const plural=(n,one)=>`${n} ${one}${n===1?'':'s'}`;
const HOUR=3600000, DAY=24*HOUR;
// A sender that sends several jobs at a time is still at work on the newest results.
const FRESH_MS=3*HOUR;
const iso=ms=>new Date(ms).toISOString();
// A corrected result is closed: what counts is the correction. A cancelled correction never carried the work.
export const correctedSql=id=>`EXISTS(SELECT 1 FROM job_revisions v JOIN assignments n ON n.request_id=v.request_id WHERE v.prior_id=${id} AND n.status<>'cancelled')`;
// A sender that comes back after a longer time than this is not told of older jobs.
const TOLD_DAYS=30;
// It starts from the index on status and sender: reading the sender of any other job means reading past its whole text. A filing as stale by an
// older version is no decision.
const MINE=`SELECT a.request_id,r.created_at FROM assignments a CROSS JOIN reports r ON r.request_id=a.request_id
  WHERE a.status='finished' AND a.cancelled_at IS NULL AND a.consumer=? AND a.created_at>=? AND r.created_at<?
    AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=a.request_id AND NOT (d.decision='stale' AND d.via='sweep')) AND NOT ${correctedSql('a.request_id')}
    AND NOT (EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=a.request_id) AND EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND +e.type='consumed')) -- filed, and read
    AND NOT EXISTS(SELECT 1 FROM work_reads w WHERE w.request_id=a.request_id AND w.closed=1) AND NOT EXISTS(SELECT 1 FROM job_deletions x WHERE x.request_id=a.request_id)
  ORDER BY r.created_at,a.request_id`;

/** What to tell this sender with the reply to its new job, or null. */
export function openResultsNote(store,consumer) {
  // These names stand for no one in particular: another agent would be asked about results that are not its own.
  if(!consumer||['owner-digest','unnamed-legacy'].includes(consumer)) return null;
  const now=store.nowMs(), waiting=store.db.prepare(MINE).all(consumer,iso(now-TOLD_DAYS*DAY),iso(now-FRESH_MS));
  if(!waiting.length) return null;
  const one=waiting.length===1;
  return {waiting:waiting.length,oldest:waiting[0].request_id,oldest_finished_at:waiting[0].created_at,
    note:`${plural(waiting.length,'earlier result')} of yours still ${one?'waits':'wait'} for you to read it or to say what became of it; the oldest is ${waiting[0].request_id}. The Dalan inbox lists ${one?'it':'them'}.`};
}
